const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),ts=require('typescript');
const root=path.join(__dirname,'../src');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
const pair=n=>({id:id(n),viewVersion:id(n+1000)});
const tick=()=>new Promise(setImmediate);
function fixture(){
 const timers=new Map(),calls=[],states=[];let timer=0,rows=[],active=true;
 const m={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root,'services/chatViewedSender.ts'),'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
 }).outputText,{exports:m,window:{setTimeout:(fn,ms)=>{timers.set(++timer,{fn,ms});return timer;},clearTimeout:t=>timers.delete(t)}});
 const controller=m.createWebViewedSender({isCurrent:()=>active,
  readSharedViewed:(scope,pairs,guard)=>new Promise((resolve,reject)=>calls.push({scope,pairs,guard,resolve,reject}))},s=>states.push(s),()=>rows);
 return {controller,calls,states,set:(...value)=>{rows=value;},run:(ms=150)=>{for(const [i,t] of [...timers])if(t.ms===ms){timers.delete(i);t.fn();}},logout:()=>{active=false;}};
}
const confirm=(call,...viewedIds)=>call.resolve({success:true,scope:call.scope,viewedIds});
test('only fresh positive exact pairs are displayed and empty/error/expiry retire them',async()=>{
 const f=fixture();f.set(pair(10),pair(20));
 f.controller.accept(null);f.run();assert.equal(f.calls.length,0);
 f.controller.accept(scope);f.run();confirm(f.calls[0],id(20));await tick();
 assert.equal(f.states.at(-1).size,1);assert.equal(f.states.at(-1).get(id(20)),pair(20).viewVersion);
 f.controller.accept(scope);f.run();confirm(f.calls[1]);await tick();assert.equal(f.states.at(-1).size,0);
 f.controller.accept(scope);f.run();confirm(f.calls[2],id(10));await tick();
 f.run(12000);assert.equal(f.states.at(-1),null);
 f.controller.accept(scope);f.run();f.calls[3].reject(Error('unavailable'));await tick();assert.equal(f.states.at(-1),null);
});
test('malformed, duplicated, unrequested or another membership positives never publish',async()=>{
 const f=fixture();f.set(pair(10),pair(20));
 for(const body of [{viewedIds:[id(50)]},{viewedIds:[id(10),id(10)]},{scope:{...scope,membershipInstanceId:id(77)},viewedIds:[id(10)]},{viewedIds:null}]) {
  f.controller.accept(scope);f.run();f.calls.at(-1).resolve({success:true,scope,...body});await tick();assert.equal(f.states.at(-1),null);
 }
});
test('viewport ABA retires an old response without parallel calls in one active scope',async()=>{
 const f=fixture();f.set(pair(10));f.controller.accept(scope);f.run();
 f.set(pair(20));f.controller.schedule();f.run();
 f.set(pair(10));f.controller.schedule();f.run();
 assert.equal(f.calls[0].guard(),false);assert.equal(f.calls.length,1);
 confirm(f.calls[0],id(10));await tick();assert.equal(f.states.at(-1),null);
 f.run();assert.equal(f.calls.length,2);confirm(f.calls[1],id(10));await tick();
 assert.equal(f.states.at(-1).get(id(10)),pair(10).viewVersion);
});
test('pause, exact membership replacement and logout fence sender results',async()=>{
 const f=fixture();f.set(...Array.from({length:51},(_,i)=>pair(100+i)));
 f.controller.accept(scope);f.run();assert.equal(f.calls[0].pairs.length,50);
 f.controller.accept(null);assert.equal(f.calls[0].guard(),false);assert.equal(f.states.at(-1),null);
 f.controller.accept({...scope,membershipInstanceId:id(99)});f.run();confirm(f.calls[0],id(100));await tick();assert.equal(f.states.at(-1),null);
 f.logout();confirm(f.calls[1],id(100));await tick();assert.equal(f.states.at(-1),null);
 f.controller.dispose();
});
test('web sender label is exact-version, independent of Delivered and admits no preview pause fallback',()=>{
 const chat=fs.readFileSync(path.join(root,'pages/Chat.tsx'),'utf8');
 assert.match(chat,/viewedSender\?\.accept\(data\.directTextViewedAvailable === true \? next : null\)/);
 assert.match(chat,/isMine && msg.attachment_id === null && msg.view_version && currentViewed\?\.get\(msg.id\) === msg.view_version/);
 assert.match(chat,/Delivered ·/);
});
