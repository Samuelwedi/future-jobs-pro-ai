const {test}=require('node:test');
const assert=require('node:assert/strict');
const {requestMobileViewedConsent:request}=require('./helpers/load-viewed-consent.cjs').request;
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
function fixture() {
 let live=true;
 const calls=[], result={success:true};
 const options={apiBase:'https://private.invalid/api',token:'fixture-only',scope,owner:{id:id(1),companyId:id(2)},roomId:'direct',
   change:null,current:()=>live,beforeDispatch:async()=>{},
   fetch:async(url,init)=>{calls.push({url,init});return {url,ok:true,status:200,redirected:false,
     headers:{get:()=> 'application/json; charset=utf-8'},json:async()=>result};}};
 return {options,calls,result,leave:()=>{live=false;}};
}
test('quiet GET sends one exact scoped request, no cookies, redirect-follow, or body',async()=>{
 const f=fixture();assert.equal(await request(f.options),f.result);
 assert.equal(f.calls.length,1);
 const [{url,init}]=f.calls;
 assert.equal(init.method,'GET');assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');
 assert.equal(init.headers['Cache-Control'],'no-store');assert.equal(init.body,undefined);
 assert.equal(new URL(url).pathname,'/api/chat/room/direct/viewed-consent');
 assert.deepEqual(Object.fromEntries(new URL(url).searchParams),{expectedActorId:id(1),expectedCompanyId:id(2),membershipInstanceId:id(3)});
});
test('explicit revoke sends exact previous grant once; mutation must not use query',async()=>{
 const f=fixture();f.options.change={enabled:false,expectedGrantId:id(4)};
 await request(f.options);
 const [{url,init}]=f.calls;
 assert.equal(new URL(url).search,'');assert.equal(init.method,'POST');
 assert.deepEqual(JSON.parse(init.body),{expectedActorId:id(1),expectedCompanyId:id(2),membershipInstanceId:id(3),enabled:false,expectedGrantId:id(4)});
});
test('wrong owner, membership, control state, support room or ingress cannot dispatch',async()=>{
 for (const overrides of [
   {owner:{id:id(99),companyId:id(2)}},{scope:{...scope,membershipInstanceId:'invalid'}},
   {roomId:'support-ticket-example',scope:{...scope,roomId:'support-ticket-example'}},
   {roomId:'..',scope:{...scope,roomId:'..'}},{apiBase:'http://private.invalid/api'},
   {apiBase:'https://someone@private.invalid/api'},{apiBase:'https://private.invalid/api?unexpected'},
   {change:{enabled:true,expectedGrantId:id(4)}},{change:{enabled:false,expectedGrantId:null}},
 ]) { const f=fixture();await assert.rejects(request({...f.options,...overrides}));assert.equal(f.calls.length,0); }
});
test('a room visit retired during the secure storage check cannot dispatch',async()=>{
 const f=fixture();f.options.beforeDispatch=async()=>f.leave();
 await assert.rejects(request(f.options));assert.equal(f.calls.length,0);
});
test('a timed-out storage check cannot dispatch later',async()=>{
 const f=fixture();let release;
 f.options.beforeDispatch=()=>new Promise(resolve=>{release=resolve;});
 await assert.rejects(request({...f.options,timeoutMs:10}));
 release();await new Promise(setImmediate);assert.equal(f.calls.length,0);
});
test('ignored redirect mode, non-JSON, wrong final URL and failures cannot publish or retry',async()=>{
 for(const bad of [{status:307},{redirected:true},{url:'https://other.invalid'},{headers:{get:()=> 'text/html'}},{status:403}]){
   const f=fixture();const fetch=f.options.fetch, change={enabled:true,expectedGrantId:null};
   f.options.fetch=async(...args)=>({...await fetch(...args),...bad,json:async()=>assert.fail('must not parse body')});
   await assert.rejects(request({...f.options,change}));assert.equal(f.calls.length,1);
 }
});
test('no stale scope result after parse; a stalled body aborts and is not retried',async()=>{
 const f=fixture();const fetch=f.options.fetch;
 f.options.fetch=async(...args)=>({...await fetch(...args),json:async()=>{f.leave();return f.result;}});
 await assert.rejects(request(f.options));assert.equal(f.calls.length,1);
 const g=fixture(),fetch2=g.options.fetch;
 g.options.fetch=async(...args)=>({...await fetch2(...args),json:()=>new Promise(()=>{})});
 await assert.rejects(request({...g.options,timeoutMs:10}));
 assert.equal(g.calls.length,1);assert.equal(g.calls[0].init.signal.aborted,true);
});
