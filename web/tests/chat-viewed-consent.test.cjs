const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),ts=require('typescript');
const root=path.join(__dirname,'../src');
const exported={};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root,'services/chatViewedConsent.ts'),'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText,{exports:exported});
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
const tick=()=>new Promise(setImmediate);
function fixture() {
 const updates=[],availability=[],calls=[];
 let live=true;
 const controller=exported.createWebViewedConsent({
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
 c.accept(scope);assert.equal(calls.length,0);assert.equal(availability.at(-1),true);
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
 c.accept(scope); c.open();answer(calls[0],null);await tick();
 c.change(true);calls[1].reject(Error('response lost'));await tick();
 assert.equal(updates.at(-1).kind,'unavailable');c.change(true);c.change(false);assert.equal(calls.length,2);
 c.refresh();assert.equal(calls[2].change,null);answer(calls[2],id(15));
 await tick();assert.equal(updates.at(-1).enabled,true);
});
test('stale membership, grant replacement, close, and account loss cannot publish old state',async()=>{
 const {controller:c,updates,calls,end}=fixture();
 c.accept(scope);c.open();
 c.accept(null);assert.equal(calls[0].guard(),false);
 const revised={...scope,membershipInstanceId:id(9)};
 c.accept(revised);c.open();
 answer(calls[0],id(11));await tick();assert.equal(updates.at(-1).kind,'loading');
 answer(calls[1],id(13),{scope});await tick();assert.equal(updates.at(-1).kind,'unavailable');
 c.refresh();c.close();assert.equal(calls[2].guard(),false);
 answer(calls[2],null);await tick();assert.equal(updates.at(-1),null);
 c.open();end();answer(calls[3],id(51));await tick();assert.equal(updates.at(-1).kind,'loading');
 c.dispose();assert.equal(calls[3].guard(),false);
});
test('UI is authenticated history gated, ordinary one-to-one only, and exposes no automatic sharing',()=>{
 const chat=fs.readFileSync(path.join(root,'pages/Chat.tsx'),'utf8');
 assert.match(chat,/viewedConsentController\?\.accept\(data\.directTextViewedSettingsAvailable === true \? next : null, data\.directTextViewedAvailable === true\)/);
 assert.match(chat,/showViewedConsent && room\?\.is_group === false/);
 assert.match(chat,/onClick=\{\(\)=>viewedConsentRef\.current\?\.change\(!viewedConsent\.enabled\)\}/);
 assert.match(chat,/Turning it off removes the read receipts/);
 assert.doesNotMatch(chat,/viewed-receipts|viewed-eligibility/);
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
