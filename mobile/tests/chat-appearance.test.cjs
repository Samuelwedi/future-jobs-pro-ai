const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm'), ts=require('typescript');
const source=fs.readFileSync(require.resolve('../src/services/chatAppearance.ts'),'utf8');
const screen=fs.readFileSync(require.resolve('../src/screens/ChatScreen.tsx'),'utf8');
const dictionary=fs.readFileSync(require.resolve('../src/services/screenTranslations.ts'),'utf8');
const owner={id:'worker',companyId:'tenant'};
const other={id:'worker',companyId:'other'};
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
function fixture({set}={}){
 const records=new Map(); const calls=[]; const exports={};
 const storage={getItem:async key=>records.get(key)??null,setItem:async (key,value)=>{
   calls.push([key,value]); if(set) await set(key,value); records.set(key,value);
 }};
 vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,esModuleInterop:true,target:ts.ScriptTarget.ES2022}}).outputText,
   {exports,require:key=>{assert.equal(key,'@react-native-async-storage/async-storage');return storage;}});
 return {...exports,records,calls};
}
test('named palettes persist only the preference per company and account',async()=>{
 const m=fixture();
 assert.equal(await m.readChatAppearance(owner),'midnight');
 assert.equal(await m.saveChatAppearance(owner,'ocean',()=>true),true);
 assert.equal(await m.readChatAppearance(owner),'ocean');
 assert.equal(await m.readChatAppearance(other),'midnight');
 assert.equal(await m.readChatAppearance({...owner,id:'other'}),'midnight');
 assert.deepEqual([...m.records],[['chat-appearance:v1:["tenant","worker"]','ocean']]);
});
test('stale queued save never dispatches; a dispatched save never updates a stale UI',async()=>{
 const gate=defer(), m=fixture({set:()=>gate.promise});
 let current=true;
 const one=m.saveChatAppearance(owner,'ocean',()=>current);
 await Promise.resolve();
 const two=m.saveChatAppearance(owner,'forest',()=>current);
 current=false; gate.resolve();
 assert.deepEqual(await Promise.all([one,two]),[false,false]);
 assert.equal(m.calls.length,1);
 assert.equal(await m.readChatAppearance(owner),'ocean');
});
test('a failed write neither applies nor blocks later operations',async()=>{
 let fail=true;
 const m=fixture({set:()=>{if(fail)throw new Error('disk');}});
 await assert.rejects(m.saveChatAppearance(owner,'forest',()=>true),/disk/);
 assert.equal(await m.readChatAppearance(owner),'midnight');
 fail=false;
 assert.equal(await m.saveChatAppearance(owner,'forest',()=>true),true);
 assert.equal(await m.readChatAppearance(owner),'forest');
 m.records.set(m.calls[0][0],'__proto__');
 assert.equal(await m.readChatAppearance(owner),'midnight');
 await assert.rejects(m.saveChatAppearance(owner,'__proto__',()=>true),/Invalid/);
 await assert.rejects(m.readChatAppearance({id:'',companyId:'tenant'}),/account/);
});
test('screen applies palettes to stable list rows, displays accessible opt-in settings and translates choices',()=>{
 assert.match(screen,/key=\{scope\}/);
 assert.match(screen,/appearanceLifetime\.current === lifetime && isCurrent\(\)/);
 assert.match(screen,/extraData=\{listPresentation\}/); assert.match(screen,/\{ appearance, senderRows: senderPresentation.rows, deliveryRows, viewedRows \}/);
 assert.match(screen,/isMine \? palette\.outgoing : palette\.incoming/);
 assert.match(screen,/accessibilityRole="radiogroup"/);
 for(const label of ['Chat appearance (this device)','Default','Ocean','Forest','Chat appearance could not be loaded.','Chat appearance could not be saved. Try again.'])
   assert.ok(dictionary.includes(JSON.stringify(label)));
});
