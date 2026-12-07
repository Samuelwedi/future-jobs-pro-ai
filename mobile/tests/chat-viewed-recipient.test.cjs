const {test}=require('node:test'),assert=require('node:assert/strict');
const {createMobileViewedRecipient:controller,mobileSharedViewedPairs:clips}=require('./helpers/load-viewed-consent.cjs').recipient;
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'ordinary',membershipInstanceId:id(3)};
const grant=id(10), p1={id:id(20),viewVersion:id(21)},p2={id:id(22),viewVersion:id(23)};
const asRow=p=>({id:p.id,view_version:p.viewVersion,sender_id:id(5),message:'hi',attachment_id:null});
const tick=()=>new Promise(setImmediate);
function fixture(){
 let t=0,active=true,session=true;
 const check=[],calls=[],c=controller({
  isCurrent:()=>session,
  directViewedConsent:(scope,change,current)=>new Promise((resolve,reject)=>check.push({scope,change,current,resolve,reject})),
  sharedViewedRecipient:(scope,grant,rows,write,current)=>new Promise((resolve,reject)=>calls.push({scope,grant,rows,write,current,resolve,reject})),
 },()=>t,()=>active);
 const f={c,check,calls,active:value=>active=value,session:value=>session=value,now:value=>t=value,
   sample:(value,pairs=[p1])=>{t=value;c.sample(pairs);},
   async ready(rows=[asRow(p1)]){c.accept(scope,rows);f.consent(check.at(-1));await tick();},
   consent(call,extras={}){call.resolve({success:true,scope:call.scope,grantId:grant,paused:false,enabledAt:'2026-12-01T00:00:00Z',...extras});},
   eligibility(call,eligibleIds){call.resolve({success:true,scope:call.scope,eligibleIds});},
   dwell(from=0,pairs=[p1],ms=1000){for(let i=from;i<=from+ms;i+=100)f.sample(i,pairs);},
 };return f;
}
test('clipping intersects list and window; partial, malformed, duplicate and over-limit rows do not qualify',()=>{
 const box=(x,y,width,height)=>({x,y,width,height});
 const rows=[{pair:p1,rect:box(2,2,8,8)},{pair:p2,rect:box(65,2,20,8)},
   {pair:{id:id(24),viewVersion:id(25)},rect:box(2,2,Infinity,8)},
   ...Array.from({length:60},(_,i)=>({pair:{id:id(100+i),viewVersion:id(200+i)},rect:box(3,3,5,5)}))];
 const picked=clips(rows,box(0,0,100,100),box(0,0,75,75));
 assert.equal(picked.length,50);assert.equal(picked[0].id,p1.id);assert.equal(picked.some(p=>p.id===p2.id),false);
 assert.equal(clips(rows,box(0,0,0,100),box(0,0,75,75)).length,0);
});
test('positive exact consent, prospective eligibility, fresh second and exact subset are all required',async()=>{
 const f=fixture();await f.ready([asRow(p1),asRow(p2)]);
 f.dwell(0,[p1,p2],900);assert.equal(f.calls.length,0);
 f.sample(1000,[p1,p2]);assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].grant,grant);assert.equal(f.calls[0].write,false);
 f.eligibility(f.calls[0],[p2.id]);await tick();
 assert.equal(f.calls[1].write,true);assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1].rows)),[p2]);
 f.calls[1].resolve({success:true});await tick();f.dwell(1100,[p1,p2],1200);assert.equal(f.calls.length,2);
});
test('no receipt from own, media, unconfirmed history or stale version rows',async()=>{
 const f=fixture();await f.ready([{...asRow(p1),sender_id:scope.actorId},{...asRow(p2),attachment_id:id(30)}]);
 f.dwell(0,[p1,p2]);assert.equal(f.calls.length,0);
 f.c.accept(scope,[{...asRow(p1),view_version:id(100)}]);await tick();f.dwell(1100,[p1]);assert.equal(f.calls.length,0);
});
test('separate setting and qualifying visibility: missing/paused/malformed grant does not read eligibility',async()=>{
 for(const extras of [{grantId:null,enabledAt:null},{paused:true},{grantId:'bad'},{scope:{...scope,actorId:id(6)}}]){
   const f=fixture();f.c.accept(scope,[asRow(p1)]);f.consent(f.check[0],extras);await tick();
   f.dwell();assert.equal(f.calls.length,0);
 }
});
test('loss and reappearance before eligibility returns cannot recycle prior dwell',async()=>{
 const f=fixture();await f.ready();f.dwell();
 const eligibility=f.calls[0];assert.equal(eligibility.current(),true);
 f.sample(1100,[]);f.sample(1200,[p1]);assert.equal(eligibility.current(),false);
 f.eligibility(eligibility,[p1.id]);await tick();assert.equal(f.calls.length,1);
});
test('stale or backward measure, long JS gaps, and explicit interrupts retire evidence',async()=>{
 const f=fixture();await f.ready();f.dwell();const eligibility=f.calls[0];
 f.now(1230);assert.equal(eligibility.current(),false);
 f.sample(1300);f.sample(1200);f.sample(1800);f.sample(1900);f.sample(2000);
 f.active(false);f.c.interrupt();f.eligibility(eligibility,[p1.id]);await tick();
 f.active(true);f.dwell(2100);assert.equal(f.calls.length,1);
});
test('stale auth, account or membership cannot complete old eligibility check',async()=>{
 const f=fixture();await f.ready();f.dwell();const eligibility=f.calls[0];
 f.session(false);assert.equal(eligibility.current(),false);f.session(true);
 f.c.accept({...scope,membershipInstanceId:id(30)},[asRow(p1)]);assert.equal(eligibility.current(),false);
 f.eligibility(eligibility,[p1.id]);await tick();assert.equal(f.calls.length,1);
});
test('malformed positives cannot publish and uncertain POST is not replayed in the same visit',async()=>{
 const f=fixture();await f.ready();f.dwell();
 f.eligibility(f.calls[0],[p1.id,p1.id]);await tick();assert.equal(f.calls.length,1);
 f.dwell(1100,[p1],1200);
 f.eligibility(f.calls[1],[p1.id]);await tick();assert.equal(f.calls[2].write,true);
 f.calls[2].reject(Error('uncertain'));await tick();
 f.dwell(2400,[p1],1800);assert.equal(f.calls.length,3);
});
test('transport uses exact no-redirect POSTs with immutable scoped grant and rows',async()=>{
 const {requestMobileViewedRecipient:request}=require('./helpers/load-viewed-consent.cjs').request;
 for(const write of [false,true]){
   const rows=[{...p1},{...p2}],sent=[];
   const input={apiBase:'https://test.example.invalid/api',token:'test-only',scope,owner:{id:scope.actorId,companyId:scope.companyId},
     roomId:scope.roomId,grantId:grant,rows,write,current:()=>true,beforeDispatch:async()=>{rows[0].viewVersion=id(99);rows.length=1;},
     fetch:async(url,init)=>{sent.push({url,init});return {ok:true,status:200,redirected:false,url,headers:{get:()=> 'application/json'},json:async()=>({success:true})};}};
   await request(input);
   assert.equal(sent.length,1);assert.equal(sent[0].init.method,'POST');assert.equal(sent[0].init.redirect,'error');
   assert.equal(sent[0].init.credentials,'omit');assert.deepEqual(JSON.parse(sent[0].init.body).messages,[p1,p2]);
   assert.equal(JSON.parse(sent[0].init.body).grantId,grant);
   assert.equal(new URL(sent[0].url).pathname,'/api/chat/room/ordinary/'+(write?'viewed-receipts':'viewed-eligibility'));
   assert.equal(new URL(sent[0].url).search,'');
   await assert.rejects(request({...input,grantId:'invalid'}));
   await assert.rejects(request({...input,write:'false'}));
   assert.equal(sent.length,1);
 }
});
