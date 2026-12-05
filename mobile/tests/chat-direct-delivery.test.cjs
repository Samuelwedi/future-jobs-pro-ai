const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const {fixture,settle,message,source}=require('./helpers/chat-lifecycle.cjs');
const schedule=new Map();let timerId=0;
const flushTimers=()=>{for(const [id,callback] of [...schedule]) {schedule.delete(id);callback();}};
function load(name) {
 const context={exports:{},setTimeout:fn=>{schedule.set(++timerId,fn);return timerId;},clearTimeout:id=>schedule.delete(id)};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/utils',name+'.ts'),'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
 }).outputText,context);
 return context.exports;
}
const {createMobileDirectTextDelivery,mobileVisibleDeliveryPairs}=load('chatDirectTextDelivery');
const {readViewContext}=load('chatViews');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'room',membershipInstanceId:id(3)};
const row=n=>({id:id(n),view_version:id(n+1000),sender_id:id(7),message:'text',attachment_id:null});
const own=(n,actor=scope.actorId)=>({...row(n),sender_id:actor});
function transport(calls) {
 return (scope,pairs,write,guard)=>new Promise((resolve,reject)=>calls.push({scope,pairs,write,guard,resolve,reject}));
}
const answer=(call,ids=Array.from(call.pairs,p=>p.id))=>call.resolve({success:true,scope:call.scope,[call.write?'acknowledgedIds':'deliveredIds']:ids});
for (const count of [101,200]) test(`native drains a full ${count}-row accepted page without waiting for another refresh`,async()=>{
 const calls=[],updates=[];
 const controller=createMobileDirectTextDelivery({isCurrent:()=>true,directTextDelivery:transport(calls)},rows=>updates.push(rows),()=>{});
 const rows=Array.from({length:count},(_,i)=>row(20+i));
 controller.accept(scope,rows);
 assert.equal(calls[0].pairs.length,100);answer(calls[0]);await settle();
 assert.equal(calls[1].pairs.length,count-100);answer(calls[1]);await settle();
 assert.deepEqual(calls.flatMap(c=>Array.from(c.pairs,p=>[p.id,p.viewVersion])),rows.map(r=>[r.id,r.view_version]));
 controller.accept(scope,rows);await settle();assert.equal(calls.length,2);
});
test('only positive exact sender pairs are shown; recheck is read-only and replaces invalidated evidence',async()=>{
 const calls=[],updates=[];
 const controller=createMobileDirectTextDelivery({isCurrent:()=>true,directTextDelivery:transport(calls)},rows=>updates.push(rows),()=>{});
 controller.accept(scope,[own(23),{...row(24),attachment_id:id(15)},{...row(25),message:''}]);
 assert.equal(calls.length,1);assert.equal(calls[0].write,false);
 answer(calls[0]);await settle();assert.equal(updates.at(-1).get(id(23)),id(1023));
 controller.refreshSenders();answer(calls[1],[]);await settle();
 assert.equal(updates.at(-1).size,0);
 controller.refreshSenders();answer(calls[2],[id(999)]);await settle();
 assert.equal(updates.at(-1).size,0);assert.equal(calls.every(c=>!c.write),true);
});
test('a failed batch is not inferred or retried; foreground retirement fences both queued and late results',async()=>{
 const calls=[],updates=[];
 const controller=createMobileDirectTextDelivery({isCurrent:()=>true,directTextDelivery:transport(calls)},rows=>updates.push(rows),()=>{});
 const rows=Array.from({length:101},(_,i)=>row(20+i));
 controller.accept(scope,rows);calls[0].reject(Error('offline'));await settle();assert.equal(calls.length,1);
 controller.accept(scope,[own(23)]);controller.accept(scope,[row(90)]);
 controller.pause();assert.equal(calls[1].guard(),false);
 controller.accept(scope,[own(35)]);answer(calls[1]);await settle();assert.equal(updates.at(-1),null);
 assert.deepEqual(Array.from(calls[2].pairs,p=>p.id),[id(35)]);controller.dispose();answer(calls[2]);await settle();
 assert.equal(updates.at(-1),null);assert.equal(calls.length,3);
});
test('real screen admits only fresh foreground accepted history, not sockets, display-profile flag or the previous visit',async()=>{
 const f=fixture(),c=f.c,calls=[],updates=[],timers=new Set();
 c.createMobileDirectTextDelivery=createMobileDirectTextDelivery;c.mobileVisibleDeliveryPairs=mobileVisibleDeliveryPairs;c.readViewContext=readViewContext;c.setDeliverySnapshot=value=>updates.push(value);
 c.setInterval=fn=>{timers.add(fn);return fn;};c.clearInterval=fn=>timers.delete(fn);
 f.session.directTextDelivery=transport(calls);
 const exact={...scope,actorId:c.user.id,companyId:c.user.companyId};
 const history=(rows,marker=true)=>({success:true,hasMore:false,nextCursor:null,viewContext:exact,directTextDeliveryAvailable:marker,messages:rows});
 const toHistory=r=>message(r.id,{...r,company_id:c.user.companyId});
 await f.start();
 f.foreground('background');f.foreground('active');
 f.reads[0].resolve(history([toHistory(row(22))]));await settle();
 assert.equal(calls.length,0,'old foreground visit must not authorize the preview');
 f.reads[1].resolve(history([toHistory(own(23,c.user.id))]));await settle();
 // The production controller admits UUID identities; the standard fixture uses an
 // illustrative non-UUID account, so supply a valid incoming sender for its POST.
 assert.equal(calls.length,0);
 await f.join();f.fire('new-message',toHistory(row(24)));assert.equal(calls.length,0);
 f.reads[2].resolve(history([toHistory(row(24))]));await settle();
 assert.equal(calls.length,1);assert.equal(calls[0].write,true);assert.equal(timers.size,1);
 f.foreground('background');assert.equal(timers.size,0);assert.equal(calls[0].guard(),false);
 answer(calls[0]);await settle();assert.equal(updates.at(-1),null);f.cleanup();
});
test('an exact accepted page can hydrate only matching versionless socket text',()=>{
 const f=fixture(),text=message(id(20),{message:'same',view_version:null,attachment_id:null});
 const history={...text,view_version:id(91)};
 assert.equal(f.c.mergeMessages([history],[text],true)[0].view_version,id(91));
 for(const unrelated of [{message:'different'},{attachment_id:id(81)},{view_version:id(92)}]) {
  const live={...text,...unrelated};
  assert.equal(f.c.mergeMessages([history],[live],true)[0].view_version,live.view_version);
 }
 f.cleanup();
});

test('51 recent rows cannot replace the two visible older confirmed rows on the next latest page',async()=>{
 const calls=[],updates=[];
 const recent=Array.from({length:51},(_,i)=>own(200+i)),older=[own(17),own(18)];
 const loaded=new Map([...recent,...older].map(r=>[r.id,r]));
 let visible=[];
 const controller=createMobileDirectTextDelivery({isCurrent:()=>true,directTextDelivery:transport(calls)},
  rows=>updates.push(rows),()=>{},()=>mobileVisibleDeliveryPairs(loaded,visible,scope.actorId));
 controller.accept(scope,recent);
 assert.equal(calls[0].pairs.length,50);answer(calls[0]);await settle();
 visible=older.map(r=>r.id);
 controller.accept(scope,older);answer(calls[1]);await settle();
 controller.refreshSenders();answer(calls[2]);await settle();
 controller.accept(scope,recent);answer(calls[3]);await settle();
 assert.deepEqual(calls.map(c=>c.pairs.length),[50,2,2,2]);
 assert.deepEqual(Array.from(updates.at(-1).keys()),visible);
 loaded.set(older[0].id,{...older[0],view_version:id(999)});
 controller.scheduleVisible();controller.scheduleVisible();flushTimers();
 assert.equal(calls.length,5);
 assert.equal(calls[4].pairs[0].viewVersion,id(999));
 answer(calls[4],[]);await settle();
 assert.equal(updates.at(-1).size,0,'revalidation failure/peer loss cannot retain unchecked positives');
 controller.pause();controller.scheduleVisible();flushTimers();assert.equal(calls.length,5);
 controller.dispose();
});
test('native clipped rows use a separate current-own exact selection; private dwell config remains intact',()=>{
 const samples=[own(100),row(101),{...own(102),attachment_id:id(907)},{...own(103),view_version:'stale'},
  ...Array.from({length:60},(_,i)=>own(200+i))];
 const rows=new Map(samples.map(r=>[r.id,r]));
 const pairs=mobileVisibleDeliveryPairs(rows,[id(777),id(100),id(100),...samples.slice(1).map(r=>r.id)],scope.actorId);
 assert.equal(pairs.length,50);
 assert.equal(pairs[0].id,id(100));
 assert.deepEqual(Array.from(pairs.slice(1),p=>p.id),Array.from({length:49},(_,i)=>id(200+i)));
 assert.match(source,/viewabilityConfig: views\.viewabilityConfig/);
 assert.match(source,/itemVisiblePercentThreshold: 1/);
 assert.match(source,/viewabilityConfigCallbackPairs=\{viewabilityConfigCallbackPairs\}/);
});
