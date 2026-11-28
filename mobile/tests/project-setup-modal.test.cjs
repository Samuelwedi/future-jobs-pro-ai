const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const compile = name => ts.transpileModule(fs.readFileSync(path.join(__dirname, name), 'utf8'), {compilerOptions:{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const source = compile('../src/components/ProjectSetupModal.tsx');
const wait = () => new Promise(r => setImmediate(r));
const blank = {deadline_date:null,work_expectations:null};
const id = {id:'u',role:'manager',companyId:'c'};
function fixture() {
  const f = {current:true, closed:0, reads:0, saves:[], open:0, respond:async()=>blank, save:async(_, x)=>x};
  let pos = 0, tree, initialEffect, cleanup; const hooks = [];
  const react = {
    createElement:(kind, props, ...children)=>({kind,props:props||{},children:children.flat(Infinity)}),
    useState:(init)=>{const i=pos++;if(!(i in hooks)) hooks[i]=init;return [hooks[i],x=>hooks[i]=x];},
    useRef:(initial)=>{const i=pos++;return hooks[i]??(hooks[i]={current:initial});},
    useEffect:(fn)=>{if(!initialEffect) initialEffect=fn;}, Fragment:'Fragment',
  };
  const rn = {StyleSheet:{create:x=>x}}; for(const name of ['ActivityIndicator','ScrollView','Text','TextInput','TouchableOpacity','View']) rn[name]=name;
  const ctx = {exports:{},require(name){
    if(name==='react') return {...react,default:react};
    if(name==='react-native') return rn;
    if(name==='../context/LanguageContext') return {useLang:()=>({t:x=>x})};
    if(name==='./AdaptiveModal') return {AdaptiveModal:'Modal'};
    if(name==='../services/api') return {api:{openProjectSetup:async(project, owner, current)=>{
      assert.equal(project,'project'); assert.equal(owner,id); f.open++;
      return {isCurrent:current,read:()=>{f.reads++;return f.respond();},save:(...args)=>{f.saves.push(args);return f.save(...args);}};
    }}};
    throw new Error(name);
  }};
  vm.runInNewContext(source,ctx);
  const props = {project:{id:'project',name:'Site A'},owner:id,isCurrent:()=>f.current,onClose:()=>{f.closed++;f.current=false;}};
  const flatten = v => v && typeof v==='object' ? [v,...v.children.flatMap(flatten)] : [];
  const getText = v => v && typeof v==='object' ? v.children.map(getText).join(' ') : typeof v==='string'?v:'';
  const render = () => {pos=0;tree=ctx.exports.ProjectSetupModal(props);return flatten(tree);};
  Object.assign(f,{parse:ctx.exports.parseSetupDate,render, mount:()=>{render();cleanup=initialEffect();}, unmount:()=>cleanup(),
    field:label=>render().find(n=>n.kind==='TextInput'&&n.props.accessibilityLabel.includes(label)),
    button:label=>render().find(n=>n.kind==='TouchableOpacity'&&getText(n)===label),text:()=>{render();return getText(tree);}});
  return f;
}
test('date-only validation is calendar-strict and clearing is deliberate',()=>{
  const {parse}=fixture();
  assert.equal(parse(' 2028-02-29 '),'2028-02-29');assert.equal(parse(''),null);
  for(const date of ['2026-02-29','1900-02-29','0000-01-01','2026-01-00','2026-13-01','2026-1-01']) assert.throws(()=>parse(date),/Invalid date/);
});
test('manager modal loads, rejects invalid dates, and confirms only one explicit settings save',async()=>{
  const f=fixture(); f.respond=async()=>({deadline_date:'2028-02-29',work_expectations:'  Keep original  '});
  f.mount();await wait();assert.equal(f.reads,1);
  f.field('deadline').props.onChangeText('2028-02-30');
  await f.button('Save settings').props.onPress();assert.match(f.text(),/valid date/);assert.equal(f.saves.length,0);
  f.field('deadline').props.onChangeText('');
  let finish;f.save=()=>new Promise(r=>{finish=r;});
  const press=f.button('Save settings').props.onPress;
  const save=press();await press();
  f.button('Close').props.onPress();assert.equal(f.closed,0);
  assert.equal(f.saves.length,1);assert.equal(f.saves[0][1].deadline_date,null);
  assert.equal(f.saves[0][1].work_expectations,'  Keep original  ');
  finish({deadline_date:null,work_expectations:'  Keep original  '});await save;
  assert.match(f.text(),/Project settings saved/);assert.equal(f.button('Save settings').props.disabled,true);
});
test('ambiguous or conflicting write locks fields until deliberate reload; it never resends',async()=>{
  for(const code of ['PROJECT_SETUP_CONFLICT','PROJECT_SETUP_UNCERTAIN']){
    const f=fixture();f.mount();await wait();
    f.field('expectations').props.onChangeText('Run the test');
    f.save=async()=>{throw {code};};
    const oldSave=f.button('Save settings').props.onPress;
    await oldSave();await oldSave();assert.equal(f.saves.length,1);assert.equal(f.reads,1);
    assert.equal(f.field('expectations').props.editable,false);
    assert.match(f.text(),/Reloading replaces your edits/);
    f.respond=async()=>({deadline_date:null,work_expectations:'Current server value'});
    const reload=f.button('Load current values').props.onPress;reload();reload();await wait();
    assert.equal(f.reads,2);assert.equal(f.saves.length,1);
    assert.equal(f.field('expectations').props.value,'Current server value');
  }
});
test('route/owner loss and unmount suppress late success or sensitive read display',async()=>{
  const f=fixture();f.mount();await wait();f.field('expectations').props.onChangeText('Draft');
  let finish;f.save=()=>new Promise(r=>{finish=r;});
  const save=f.button('Save settings').props.onPress();f.current=false;finish(blank);await save;
  assert.doesNotMatch(f.text(),/Project settings saved/);
  const g=fixture();let load;g.respond=()=>new Promise(r=>{load=r;});
  g.mount();await wait();g.unmount();load({deadline_date:null,work_expectations:'stale sensitive value'});await wait();
  assert.doesNotMatch(g.text(),/stale sensitive value/);assert.equal(g.field('expectations'),undefined);
});
