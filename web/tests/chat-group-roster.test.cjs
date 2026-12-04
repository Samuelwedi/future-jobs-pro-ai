const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ts = require('typescript');
const root = path.join(__dirname,'..');
const src=filename=>fs.readFileSync(path.join(root,'src',filename),'utf8');
const exportsObject={};
vm.runInNewContext(ts.transpileModule(src('services/chatGroupRoster.ts'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText,{exports:exportsObject,URL});
const {createGroupRoster,decodeGroupRoster}=exportsObject;
const id = n => '00000000-0000-4000-a000-' + String(n).padStart(12,'0');
const scope={roomId:'group',actorId:id(1),companyId:id(2),membershipInstanceId:id(3)};
const response=(value='Alias',claim=scope,avatarUrl='https://example.invalid/image')=>({
  success:true,scope:claim,capped:false,members:[{userId:id(1),displayName:null,avatarUrl:null},
    {userId:id(4),displayName:value,avatarUrl,email:'not copied'}]
});
const tick=()=>new Promise(setImmediate);
function setup(){
  const calls=[],states=[],eligible=[];let current=true;
  const controller=createGroupRoster({isCurrent:()=>current,
    readGroupMembers:(scope,guard)=>new Promise((resolve,reject)=>calls.push({scope,guard,resolve,reject}))},
    state=>states.push(state),value=>eligible.push(value));
  return {calls,states,eligible,controller,end(){current=false;}};
}
test('valid roster retains only display identity and rejects foreign scope, repeat IDs and invalid capped lists',()=>{
  assert.equal(decodeGroupRoster(response(),scope).members[1].displayName,'Alias');
  assert.equal(decodeGroupRoster(response(),scope).members[1].email,undefined);
  assert.equal(decodeGroupRoster(response('Alias',scope,'https://u:p@example.invalid/img'),scope).members[1].avatarUrl,null);
  assert.equal(decodeGroupRoster(response('Alias',scope,'javascript:globalThis.bad'),scope).members[1].avatarUrl,null);
  for(const k of ['actorId','companyId','roomId','membershipInstanceId']) assert.equal(decodeGroupRoster(response('Alias',{...scope,[k]:id(8)}),scope),null);
  const dup=response();dup.members[1].userId=id(1);assert.equal(decodeGroupRoster(dup,scope),null);
  assert.equal(decodeGroupRoster({...response(),capped:true},scope),null);
});
test('no request until open; duplicate clicks coalesce; close and reopen discard stale responses',async()=>{
  const f=setup();f.controller.read();assert.equal(f.calls.length,0);
  f.controller.accept(scope);assert.equal(f.eligible.at(-1),true);assert.equal(f.calls.length,0);
  f.controller.read();f.controller.read();assert.equal(f.calls.length,1);
  f.controller.close();assert.equal(f.states.at(-1),null);assert.equal(f.calls[0].guard(),false);
  f.controller.read();assert.equal(f.calls.length,2);
  f.calls[1].resolve(response('Current'));await tick();f.calls[0].resolve(response('Obsolete'));await tick();
  assert.equal(f.states.at(-1).roster.members[1].displayName,'Current');
  f.controller.read();f.calls[2].reject(new Error('offline'));await tick();assert.equal(f.states.at(-1).kind,'unavailable');
});
test('rejoin, capability loss and expired session retire the panel and fence old replies',async()=>{
  const f=setup();f.controller.accept(scope);f.controller.read();
  const updated={...scope,membershipInstanceId:id(5)};f.controller.accept(updated);
  f.calls[0].resolve(response());await tick();assert.equal(f.states.at(-1),null);
  f.controller.read();assert.equal(f.calls[1].scope.membershipInstanceId,id(5));
  f.controller.accept(null);assert.equal(f.eligible.at(-1),false);assert.equal(f.calls[1].guard(),false);
  f.calls[1].resolve(response('Old',updated));await tick();assert.equal(f.states.at(-1),null);
  f.controller.accept(updated);f.controller.read();f.end();f.controller.dispose();
  assert.equal(f.calls[2].guard(),false);
});
test('chat header requires same live session, authenticated history capability and a confirmed group',()=>{
  const file=src('pages/Chat.tsx');
  assert.match(file,/groupRoster\?\.accept\(data\.groupMemberPresentationAvailable === true \? next : null\)/);
  assert.match(file,/rosterAccess\?\.isCurrent\(\) && rosterAccess === sessionRef\.current/);
  assert.match(file,/showRoster && room\?\.is_group === true/);
});
