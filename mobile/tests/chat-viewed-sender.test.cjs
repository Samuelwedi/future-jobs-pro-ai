const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),ts=require('typescript');
const root=path.join(__dirname,'../src');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
const pair=n=>({id:id(n),viewVersion:id(n+1000)});
const tick=()=>new Promise(setImmediate);
function fixture(){
 const timers=new Map(),calls=[],states=[];let timer=0,rows=[],active=true;
 const m={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root,'utils/chatViewedSender.ts'),'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
 }).outputText,{exports:m,setTimeout:(fn,ms)=>{timers.set(++timer,{fn,ms});return timer;},clearTimeout:t=>timers.delete(t)});
 const controller=m.createMobileViewedSender({isCurrent:()=>active,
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

test('background or account loss clears positives even though the session is no longer current',async()=>{
 const f=fixture();f.set(pair(11));f.controller.accept(scope);f.run();
 confirm(f.calls[0],id(11));await tick();assert.equal(f.states.at(-1).size,1);
 f.logout();f.controller.accept(null);assert.equal(f.states.at(-1),null);
});
test('mobile lookup issues only GET and copies bounded exact pairs',async()=>{
 const {requestMobileViewedSender}=require('./helpers/load-viewed-consent.cjs').request;
 const valid=[pair(10),pair(11)],sent=[];
 const input={apiBase:'https://test.example.invalid/api',token:'only-fixture',scope,owner:{id:scope.actorId,companyId:scope.companyId},
   roomId:scope.roomId,rows:valid,current:()=>true,beforeDispatch:async()=>{valid.splice(0,valid.length);},
   fetch:async(url,init)=>{sent.push({url,init});return {ok:true,status:200,redirected:false,url,headers:{get:()=> 'application/json'},json:async()=>({success:true})};}};
 await requestMobileViewedSender(input);
 assert.equal(sent.length,1);assert.equal(sent[0].init.method,'GET');assert.equal(sent[0].init.redirect,'error');
 assert.equal(sent[0].init.body,undefined);
 assert.equal(new URL(sent[0].url).pathname,'/api/chat/room/direct/viewed-receipts');
 assert.equal(new URL(sent[0].url).searchParams.get('messages'),[pair(10),pair(11)].map(x=>x.id+':'+x.viewVersion).join(','));
 for(const rows of [[],[pair(10),pair(10)],[{...pair(11),viewVersion:'invalid'}],Array.from({length:51},(_,i)=>pair(i+100))]){
   await assert.rejects(requestMobileViewedSender({...input,rows}));
 }
 assert.equal(sent.length,1);
});
test('mobile sender UI reads only active ordinary exact positives, independent of delivery',()=>{
 const chat=fs.readFileSync(path.join(root,'screens/ChatScreen.tsx'),'utf8');
 assert.match(chat,/setViewedSenderScope\(!changed && fromCurrentVisit && data.success === true && data.directTextViewedAvailable === true/);
 assert.match(chat,/isMine && item.attachment_id === null && typeof item.view_version === 'string'\s+&& viewedRows\?\.get\(item.id\) === item.view_version/);
 assert.match(chat,/readByPeer \? .*Read.* : delivered \? .*Delivered/);
});
test('actual history lifecycle starts sender lookup only when active, retires it on pause and rejects late result',async()=>{
 const {fixture,settle,deferred}=require('./helpers/chat-lifecycle.cjs');
 const f=fixture(), calls=[];
 f.c.user={id:scope.actorId,companyId:scope.companyId,role:'employee'};
 f.c.mobileVisibleDeliveryPairs=()=>[pair(10)];
 f.c.setViewedSenderSnapshot=value=>{f.c.senderSnapshot=value;};
 f.session.readSharedViewed=(scope,rows,guard)=>{const job=deferred();calls.push({...job,scope,rows,guard});return job.promise;};
 const history=(enable)=>({success:true,hasMore:false,nextCursor:null,messages:[],directTextViewedAvailable:enable,
   directTextViewedSettingsAvailable:true,viewContext:{...scope,roomId:'room'}});
 try {
   await f.start();f.reads[0].resolve(history(false));await settle();assert.equal(calls.length,0);
   f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history(true));await settle();
   const until=Date.now()+1500;while(calls.length===0 && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,15));
   assert.equal(calls.length,1);
   const [request]=calls;assert.equal(request.rows[0].id,id(10));
   f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history(false));await settle();
   assert.equal(request.guard(),false);confirm(request,id(10));await settle();assert.equal(f.c.senderSnapshot,null);
 } finally {f.cleanup();}
});
