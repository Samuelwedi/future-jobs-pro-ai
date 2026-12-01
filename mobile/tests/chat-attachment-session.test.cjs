const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'../src/components/MediaAttachment.tsx'),'utf8');
const ast=ts.createSourceFile('MediaAttachment.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function handler(name,c){let value;function visit(n){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)===name)value=n.initializer;ts.forEachChild(n,visit);}visit(ast);assert.ok(value,name);return vm.runInNewContext(ts.transpileModule('result = '+value.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,c);}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function setup(){const c={alive:{current:true},local:{current:''},downloading:{current:false},sharing:{current:false},uri:'',name:'file.pdf',mime:'application/pdf',path:'/chat/attachments/abc/content',API_URL:'https://example.test',t:s=>s,auth:true,events:[],api:{getToken:async()=> 'token'},FileSystem:{cacheDirectory:'file:///cache/'},Sharing:{}};
 c.showViewer=value=>c.setOpen(value);
 c.current=()=>c.alive.current&&c.auth;c.setOpen=value=>c.events.push(['open',value]);c.setUri=value=>{c.uri=value;c.events.push(['uri',value]);};c.setError=value=>c.events.push(['error',value]);c.setBusy=value=>c.events.push(['busy',value]);
 c.FileSystem.deleteAsync=async uri=>c.events.push(['delete',uri]);c.FileSystem.downloadAsync=async()=>{c.events.push(['download']);return {status:200,headers:{'Content-Type':'application/pdf'}};};c.Sharing.isAvailableAsync=async()=>true;c.Sharing.shareAsync=async()=>c.events.push(['share']);return c;
}
test('cached chat attachments cannot open after synchronous session replacement',async()=>{const c=setup();c.uri='file:///cached.pdf';c.auth=false;await handler('load',c)();assert.equal(c.events.length,0);});
test('token lookup and download completions are session-fenced before download or opening',async()=>{for(const stage of ['token','download']){const c=setup(),wait=deferred();if(stage==='token')c.api.getToken=()=>wait.promise;else c.FileSystem.downloadAsync=()=>{c.events.push(['download']);return wait.promise;};const pending=handler('load',c)();await new Promise(setImmediate);c.auth=false;wait.resolve(stage==='token'?'token':{status:200,headers:{'Content-Type':'application/pdf'}});await pending;assert.equal(c.events.filter(x=>x[0]==='download').length,stage==='download'?1:0);assert.equal(c.events.some(x=>['uri','open'].includes(x[0])),false);assert.equal(c.events.some(x=>x[0]==='delete'),stage==='download');}});
test('session changes or unmounts during share availability prevent opening the OS share chooser',async()=>{for(const change of ['auth','unmount']){const c=setup(),wait=deferred();c.uri='file:///cached.pdf';c.Sharing.isAvailableAsync=()=>wait.promise;const share=handler('share',c),first=share();await share();if(change==='auth')c.auth=false;else c.alive.current=false;const before=c.events.length;wait.resolve(true);await first;assert.equal(c.events.length,before);assert.equal(c.sharing.current,false);}});
test('shared file opens once with a current session and suppresses late errors after account change',async()=>{const c=setup();c.uri='file:///cached.pdf';let calls=0;const wait=deferred();c.Sharing.shareAsync=()=>{calls++;return wait.promise;};const share=handler('share',c),first=share();await new Promise(setImmediate);await share();assert.equal(calls,1);c.auth=false;wait.reject(Error('late'));await first;assert.equal(c.events.length,0);});
test('chat supplies session fence and viewer masks stale modal content while leaving support prop optional',()=>{const chat=fs.readFileSync(path.join(__dirname,'../src/screens/ChatScreen.tsx'),'utf8');assert.match(chat,/<MediaAttachment sessionCurrent=\{isCurrent\}/);assert.match(source,/sessionCurrent\?:\(\)=>boolean/);assert.match(source,/visible=\{open&&current\(\)\}/);});

function renderAttachment(route, { scoped = true } = {}) {
  const cells = [];
  let index = 0, authorized = true, tree;
  const element = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() });
  const hook = value => { const slot = index++; if (!(slot in cells)) cells[slot] = value; return slot; };
  const react = {
    createElement: element, useEffect: () => {},
    useRef: value => cells[hook({ current: value })],
    useState: value => { const slot = hook(value); return [cells[slot], v => { cells[slot] = v; }]; }
  };
  const Save = () => {}, Modal = () => {};
  const calls = [];
  const libraries = {
    react: { ...react, default: react },
    'react-native': Object.fromEntries(['View','Text','TouchableOpacity','Image','ScrollView','ActivityIndicator'].map(name => [name,name])),
    '../context/LanguageContext': { useLang: () => ({ t: (key, opts) => key.replace('{name}', opts?.name ?? '') }) },
    './AdaptiveModal': { AdaptiveModal: Modal },
    './SaveMediaFile': { default: Save },
    '../services/attachmentDeviceExport': { canOfferChatFileExport: p => /^\/chat\/attachments\/[a-f0-9-]{36}\/content$/.test(p) },
    '../services/api': { API_URL: 'https://example.test', api: { getToken: async () => 'session' } },
    'expo-file-system/legacy': { cacheDirectory: 'file:///cache/', downloadAsync: async () => ({ status: 200, headers: { 'Content-Type': 'application/pdf' } }), deleteAsync: async () => {} },
    'expo-sharing': { isAvailableAsync: async () => true, shareAsync: async (...args) => calls.push(args) },
  };
  const context = { exports: {}, require: id => libraries[id] || {} };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: 1, target: 9, jsx: ts.JsxEmit.React } }).outputText, context);
  const draw = () => {
    index = 0;
    tree = context.exports.default({ path: route, name: 'Équipe finale.pdf', mime: 'application/pdf', sessionCurrent: scoped ? () => authorized : undefined });
  };
  draw();
  const search = (predicate, root = tree) => {
    const found = [];
    const walk = node => { if (!node || typeof node !== 'object') return; if (predicate(node)) found.push(node); node.children.forEach(walk); };
    walk(root);
    return found;
  };
  const getByLabel = (name, root) => search(n => n.type === 'TouchableOpacity' &&
    (n.props.accessibilityLabel === name || n.children.some(c => c?.children?.includes(name))), root)[0];
  const save = root => search(n => n.type === Save, root);
  const modal = () => search(n => n.type === Modal)[0];
  const open = async () => { getByLabel('View Équipe finale.pdf').props.onPress(); await new Promise(setImmediate); draw(); };
  return { draw, save, open, modal, getByLabel, calls, revoke: () => { authorized = false; } };
}

const fixtureId = '923edcd9-af56-4100-a64c-892ea8cf3746';
test('ordinary chat viewer offers one guarded original-name exporter and invalidates earlier visits immediately', async () => {
  const f = renderAttachment('/chat/attachments/' + fixtureId + '/content');
  assert.equal(f.save().length, 1);
  const row = f.save()[0].props.current;
  assert.equal(row(), true);
  await f.open();
  assert.equal(row(), false);
  assert.equal(f.save().length, 1);
  const inside = f.save(f.modal())[0].props;
  assert.equal(inside.name, 'Équipe finale.pdf');
  assert.equal(inside.light, true);
  assert.equal(inside.current(), true);
  assert.equal(f.getByLabel('Open or save', f.modal()), undefined);
  f.modal().props.onRequestClose();
  assert.equal(inside.current(), false);
  f.draw();
  await f.open();
  assert.equal(inside.current(), false);
  const newer = f.save(f.modal())[0].props.current;
  assert.equal(newer(), true);
  f.revoke();
  assert.equal(newer(), false);
  assert.equal(f.calls.length, 0);
});

test('support and task evidence keep the existing chooser and do not use the ordinary chat exporter', async () => {
  for (const route of ['/support/attachments/' + fixtureId + '/content',
    '/tasks/' + fixtureId + '/evidence/' + fixtureId + '/content']) {
    const f = renderAttachment(route, { scoped: route.startsWith('/support/') });
    await f.open();
    assert.equal(f.save().length, 0);
    f.getByLabel('Open or save', f.modal()).props.onPress();
    await new Promise(setImmediate);
    assert.equal(f.calls.length, 1);
  }
});
