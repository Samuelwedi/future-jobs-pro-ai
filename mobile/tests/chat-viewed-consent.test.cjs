const {test}=require('node:test');
const assert=require('node:assert/strict');
const exported=require('./helpers/load-viewed-consent.cjs').controller;
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
const tick=()=>new Promise(setImmediate);
function fixture() {
 const updates=[],availability=[],calls=[];
 let live=true;
 const controller=exported.createMobileViewedConsent({
  isCurrent:()=>live,
  directViewedConsent:(scope,change,guard)=>new Promise((resolve,reject)=>calls.push({scope,change,guard,resolve,reject}))
 },v=>updates.push(v),v=>availability.push(v));
 return {updates,availability,calls,controller,end(){live=false;}};
}
function answer(call,grantId,fields={}) {
 call.resolve({success:true,scope:call.scope,grantId,enabledAt:grantId===null?null:new Date(0).toISOString(),paused:false,...fields});
}
test('only explicit gestures change the verified setting and use the exact grant',async()=>{
 const {controller:c,updates,availability,calls}=fixture();
 c.open();c.change(true);assert.equal(calls.length,0);
 c.accept(scope,true);assert.equal(calls.length,0);assert.equal(availability.at(-1),true);
 c.open();c.change(true);assert.equal(calls.length,1);assert.equal(calls[0].change,null);
 answer(calls[0],null);await tick();assert.equal(updates.at(-1).enabled,false);
 c.change(true);c.change(true);assert.equal(calls.length,2);assert.equal(calls[1].change.enabled,true);
 assert.equal(calls[1].change.expectedGrantId,null);
 answer(calls[1],id(12));await tick();assert.equal(updates.at(-1).enabled,true);
 assert.equal(updates.at(-1).grantId,undefined,'private grant does not enter UI state');
 c.change(false);assert.equal(calls[2].change.enabled,false);assert.equal(calls[2].change.expectedGrantId,id(12));
 answer(calls[2],null);await tick();assert.equal(updates.at(-1).enabled,false);
});
test('an ambiguous change needs a fresh read and does not retry a write',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,true); c.open();answer(calls[0],null);await tick();
 c.change(true);calls[1].reject(Error('response lost'));await tick();
 assert.equal(updates.at(-1).kind,'unavailable');c.change(true);c.change(false);assert.equal(calls.length,2);
 c.refresh();assert.equal(calls[2].change,null);answer(calls[2],id(15));
 await tick();assert.equal(updates.at(-1).enabled,true);
});
test('stale membership, grant replacement, close, and account loss cannot publish old state',async()=>{
 const {controller:c,updates,calls,end}=fixture();
 c.accept(scope,true);c.open();
 c.accept(null,false);assert.equal(calls[0].guard(),false);
 const revised={...scope,membershipInstanceId:id(9)};
 c.accept(revised,true);c.open();
 answer(calls[0],id(11));await tick();assert.equal(updates.at(-1).kind,'loading');
 answer(calls[1],id(13),{scope});await tick();assert.equal(updates.at(-1).kind,'unavailable');
 c.refresh();c.close();assert.equal(calls[2].guard(),false);
 answer(calls[2],null);await tick();assert.equal(updates.at(-1),null);
 c.open();end();answer(calls[3],id(51));await tick();assert.equal(updates.at(-1).kind,'loading');
 c.dispose();assert.equal(calls[3].guard(),false);
});
test('sharing pause retires a pending response and offers only exact opt-out',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,true);c.open();
 c.accept(scope,false);
 assert.equal(calls[0].guard(),false);
 answer(calls[0],null);answer(calls[1],id(17),{paused:true});await tick();
 assert.equal(updates.at(-1).enabled,true);assert.equal(updates.at(-1).paused,true);
 c.change(false);assert.equal(calls[2].change.expectedGrantId,id(17));
 answer(calls[2],null,{paused:true});await tick();c.change(true);
 assert.equal(updates.at(-1).enabled,false);assert.equal(calls.length,3);
 c.accept(scope,true);answer(calls[3],null,{paused:false});await tick();
 c.change(true);assert.equal(calls.length,5);assert.equal(calls[4].change.expectedGrantId,null);
});

test('resume never enables sharing on a stale scope, and closed native panel cannot publish',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,true);c.open();answer(calls[0],null);await tick();
 c.change(true);c.close();c.accept(null,false);
 assert.equal(calls[1].guard(),false);answer(calls[1],id(9));await tick();
 c.accept(scope,false);c.open();answer(calls[2],null);await tick();
 assert.equal(updates.at(-1).paused,true);
 c.change(true);assert.equal(calls.length,3);
});
test('a server pause during an in-flight mutation triggers a new read but never retries the write',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,false);c.open();answer(calls[0],id(17),{paused:true});await tick();
 c.change(false);assert.equal(calls[1].change.expectedGrantId,id(17));
 c.accept(scope,true);calls[1].reject(Error('response lost'));await tick();
 assert.equal(calls.length,3);assert.equal(calls[2].change,null);
 answer(calls[2],null);await tick();assert.equal(updates.at(-1).enabled,false);
});
test('an in-flight write result cannot briefly restore older controls after a mode change',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,true);c.open();answer(calls[0],null);await tick();
 c.change(true);c.accept(scope,false);
 const saved=updates.length;answer(calls[1],id(17));await tick();
 assert.deepEqual(updates.slice(saved).map(value=>({...value})),[{kind:'loading'}]);
 assert.equal(calls[2].change,null);
 answer(calls[2],id(17),{paused:true});await tick();
 assert.deepEqual({...updates.at(-1)},{kind:'ready',enabled:true,paused:true});
});
test('invalid or incomplete consent cannot enable a mutation',async()=>{
 const {controller:c,updates,calls}=fixture();
 c.accept(scope,true);c.open();answer(calls[0],id(3),{enabledAt:'not-a-date'});await tick();
 assert.deepEqual({...updates.at(-1)},{kind:'unavailable'});
 c.change(false);c.change(true);assert.equal(calls.length,1);
 c.refresh();answer(calls[1],null,{paused:'false'});await tick();
 assert.deepEqual({...updates.at(-1)},{kind:'unavailable'});
});
