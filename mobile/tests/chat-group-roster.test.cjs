const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ts = require('typescript');
const root = path.join(__dirname,'..');
const src=filename=>fs.readFileSync(path.join(root,'src',filename),'utf8');
const exportsObject={};
vm.runInNewContext(ts.transpileModule(src('utils/chatGroupRoster.ts'),{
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
test('native panel closes in background and only opens on a confirmed current group',()=>{
  const file=src('screens/ChatScreen.tsx');
  assert.match(file,/groupRoster\?\.accept\(!changed && data\?\.groupMemberPresentationAvailable === true \? presentation : null\)/);
  assert.match(file,/else \{\s*pauseDelivery\(\);\s*groupRoster\?\.close\(\)/);
  assert.match(file,/showRoster && room\?\.is_group === true/);
});
test('real native chat lifecycle admits current group history, reads on demand and drops data on background', async()=>{
  const {fixture, message, settle, deferred}=require('./helpers/chat-lifecycle.cjs');
  const f=fixture(), states=[], access=[];
  const accepted={...scope,roomId:'room'};
  f.c.createGroupRoster=createGroupRoster;
  f.c.senderPresentationScope=value=>value.viewContext ?? null;
  f.c.user={id:scope.actorId,companyId:scope.companyId,role:'employee'};
  f.c.setRosterAccess=value=>access.push(value);
  f.c.setRosterSnapshot=value=>states.push(value);
  const pending=deferred();let guard, reads=0;
  f.session.readGroupMembers=(_scope,current)=>{guard=current;reads++;return pending.promise;};
  await f.start();
  f.reads[0].resolve({success:true,messages:[message('sample',{company_id:scope.companyId})],
    hasMore:false,nextCursor:null,viewContext:accepted,groupMemberPresentationAvailable:true});
  await settle();
  assert.equal(access.at(-1),f.session);
  assert.equal(reads,0);
  f.c.rosterRef.current.read();assert.equal(reads,1);
  f.foreground('background');assert.equal(guard(),false);
  pending.resolve(response('old',accepted));await settle();
  assert.equal(states.at(-1),null);
  f.cleanup();assert.equal(f.c.rosterRef.current,null);
});
