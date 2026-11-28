const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const source=fs.readFileSync(require.resolve('../src/services/chatAppearance.ts'),'utf8');
const screen=fs.readFileSync(require.resolve('../src/pages/Chat.tsx'),'utf8');
const owner={id:'worker',companyId:'tenant'};
function fixture({failRead=false,failWrite=false}={}){
 const records=new Map(),exports={};const localStorage={
  getItem:key=>{if(failRead)throw Error('denied'); return records.get(key)??null;},
  setItem:(key,value)=>{if(failWrite)throw Error('quota');records.set(key,value);},
 };
 vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
  {exports,localStorage});
 return {...exports,records};
}
test('same-browser appearance persists exact owner and tenant only',()=>{
 const m=fixture();
 assert.equal(m.readChatAppearance(owner),'default');
 assert.equal(m.saveChatAppearance(owner,'forest',()=>true),true);
 assert.equal(m.readChatAppearance(owner),'forest');
 assert.equal(m.readChatAppearance({...owner,id:'other'}),'default');
 assert.equal(m.readChatAppearance({...owner,companyId:'other'}),'default');
 assert.deepEqual([...m.records],[[m.appearanceKey(owner),'forest']]);
});
test('storage failures, stale accounts and untrusted palette values are safe',()=>{
 const m=fixture({failRead:true,failWrite:true});
 assert.equal(m.readChatAppearance(owner),'default');
 assert.equal(m.saveChatAppearance(owner,'forest',()=>true),false);
 const n=fixture();
 assert.equal(n.saveChatAppearance(owner,'forest',()=>false),false);
 assert.equal(n.saveChatAppearance(owner,'__proto__',()=>true),false);
 assert.equal(n.saveChatAppearance({...owner,companyId:''},'ocean',()=>true),false);
 assert.equal(n.records.size,0);
});
test('browser keeps auth-keyed view and observes only its own preference key',()=>{
 assert.match(screen,/key=\{scope\}/);
 assert.match(screen,/event\.key === null \|\| event\.key === appearanceKey\(user\)/);
 assert.match(screen,/saveChatAppearance\(user, value, isCurrent\)/);
 assert.match(screen,/aria-pressed=\{appearance === value\}/);
 assert.match(screen,/bgcolor: isMine \? palette\.bubble : palette\.incoming/);
});
