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
}).outputText,{exports:exportsObject,URL,setTimeout,clearTimeout});
function makeTimers(){
  let next=0;const jobs=new Map();
  return {jobs,schedule:(fn,ms)=>{jobs.set(++next,{fn,ms});return next;},cancel:id=>jobs.delete(id),
    fire(){const [id,entry]=jobs.entries().next().value;jobs.delete(id);entry.fn();}};
}
const {createGroupRoster,decodeGroupRoster}=exportsObject;
const id = n => '00000000-0000-4000-a000-' + String(n).padStart(12,'0');
const scope={roomId:'group',actorId:id(1),companyId:id(2),membershipInstanceId:id(3)};
const response=(value='Alias',claim=scope,avatarUrl='https://example.invalid/image')=>({
  success:true,scope:claim,capped:false,members:[{userId:id(1),displayName:null,avatarUrl:null},
    {userId:id(4),displayName:value,avatarUrl,email:'not copied'}]
});
const tick=()=>new Promise(setImmediate);
function setup(){
  const calls=[],states=[],eligible=[],clock=makeTimers();let current=true;
  const controller=createGroupRoster({isCurrent:()=>current,
    readGroupMembers:(scope,guard)=>new Promise((resolve,reject)=>calls.push({scope,guard,resolve,reject}))},
    state=>states.push(state),value=>eligible.push(value),clock);
  return {calls,states,eligible,controller,clock,end(){current=false;}};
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
test('open roster quietly accepts a peer’s changed name and photo without manual refresh',async()=>{
  const f=setup();f.controller.accept(scope);assert.equal(f.clock.jobs.size,0);
  f.controller.read();assert.equal(f.clock.jobs.size,0);
  f.calls[0].resolve(response('Morgan',scope,'https://example.invalid/old'));await tick();
  const before=f.states.at(-1);assert.equal(before.roster.members[1].displayName,'Morgan');
  assert.equal([...f.clock.jobs.values()][0].ms,20000);
  for(let i=0;i<3;i++)f.controller.accept({...scope});
  assert.equal(f.calls.length,1);assert.equal(f.clock.jobs.size,1);
  f.clock.fire();assert.equal(f.calls.length,2);assert.equal(f.states.at(-1),before);
  f.controller.read();assert.equal(f.calls.length,2);assert.equal(f.clock.jobs.size,0);
  f.calls[1].resolve(response('Riley',scope,'https://example.invalid/new'));await tick();
  assert.equal(f.states.at(-1).roster.members[1].displayName,'Riley');
  assert.equal(f.states.at(-1).roster.members[1].avatarUrl,'https://example.invalid/new');
  const count=f.states.length;f.clock.fire();f.calls[2].resolve(response('Riley',scope,'https://example.invalid/new'));await tick();
  assert.equal(f.states.length,count);assert.equal(f.clock.jobs.size,1);
  f.controller.read();assert.equal(f.calls.length,4);assert.equal(f.clock.jobs.size,0);
  f.calls[3].resolve(response('Riley',scope,'https://example.invalid/new'));await tick();
  assert.equal(f.clock.jobs.size,1);f.controller.close();assert.equal(f.clock.jobs.size,0);
});
test('background, room/account changes and removed membership cannot reuse an automatic refresh',async()=>{
  for(const field of ['actorId','companyId','roomId','membershipInstanceId']){
    const f=setup();f.controller.accept(scope);f.controller.read();f.calls[0].resolve(response());await tick();
    f.clock.fire();assert.equal(f.calls.length,2);
    const replacement={...scope,[field]:id(9)};f.controller.accept(replacement);f.controller.accept(scope);
    assert.equal(f.calls[1].guard(),false);f.controller.read();
    f.calls[1].resolve(response('Old'));await tick();
    assert.equal(f.states.at(-1).kind,'loading');
    f.calls[2].resolve(response('Current'));await tick();
    assert.equal(f.states.at(-1).roster.members[1].displayName,'Current');
    f.end();f.clock.fire();assert.equal(f.calls.length,3);f.controller.dispose();
    assert.equal(f.clock.jobs.size,0);
  }
});
test('failed or invalid automatic refresh clears previous identity and stops until retry',async()=>{
  for(const reject of [false,true]){
    const f=setup();f.controller.accept(scope);f.controller.read();f.calls[0].resolve(response());await tick();
    f.clock.fire();
    if(reject)f.calls[1].reject(new Error('no access'));else f.calls[1].resolve(response('Obsolete',{...scope,roomId:'other'}));
    await tick();assert.equal(f.states.at(-1).kind,'unavailable');assert.equal(f.clock.jobs.size,0);
    f.controller.read();assert.equal(f.calls.length,3);assert.equal(f.states.at(-1).kind,'loading');
    f.controller.dispose();
  }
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

test('mounted native chat refreshes an already open peer roster, then stops on app exit',async()=>{
  const {fixture, message, settle, deferred}=require('./helpers/chat-lifecycle.cjs');
  const f=fixture(),clock=makeTimers(),states=[],requests=[];
  const accepted={...scope,roomId:'room'};
  f.c.createGroupRoster=(...args)=>createGroupRoster(...args,clock);
  f.c.senderPresentationScope=value=>value.viewContext ?? null;
  f.c.user={id:scope.actorId,companyId:scope.companyId,role:'employee'};
  f.c.setRosterAccess=()=>{};f.c.setRosterSnapshot=value=>states.push(value?.value??null);
  f.session.readGroupMembers=(exact,guard)=>{
    assert.deepEqual(exact,accepted);const request={...deferred(),guard};requests.push(request);return request.promise;
  };
  await f.start();
  f.reads[0].resolve({success:true,messages:[message('sample',{company_id:scope.companyId})],
    hasMore:false,nextCursor:null,viewContext:accepted,groupMemberPresentationAvailable:true});
  await settle();assert.equal(requests.length,0);
  f.c.rosterRef.current.read();requests[0].resolve(response('Morgan',accepted,'https://example.invalid/old'));
  await settle();assert.equal(states.at(-1).roster.members[1].displayName,'Morgan');
  clock.fire();requests[1].resolve(response('Riley',accepted,'https://example.invalid/new'));
  await settle();assert.equal(states.at(-1).roster.members[1].displayName,'Riley');
  assert.equal(states.at(-1).roster.members[1].avatarUrl,'https://example.invalid/new');
  assert.equal(clock.jobs.size,1);f.foreground('background');
  assert.equal(clock.jobs.size,0);assert.equal(states.at(-1),null);
  f.cleanup();assert.equal(requests.length,2);
});
