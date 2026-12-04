const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),ts=require('typescript');
const root=path.join(__dirname,'../src');
const exported={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root,'services/chatDirectTextDelivery.ts'),'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText,{exports:exported});
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)};
const pair=n=>({id:id(n),view_version:id(n+1000),sender_id:id(7),message:'Text',attachment_id:null});
const own=n=>({...pair(n),sender_id:scope.actorId});
const tick=()=>new Promise(setImmediate);
const response=(call,ids)=>({success:true,scope:call.scope,[call.write?'acknowledgedIds':'deliveredIds']:ids??call.rows.map(r=>r.id)});
function fixture(){
 const calls=[],updates=[],caps=[];let current=true;
 const session={isCurrent:()=>current,directTextDelivery:(scope,rows,write,guard)=>new Promise((resolve,reject)=>calls.push({scope,rows,write,guard,resolve,reject}))};
 return {calls,updates,caps,controller:exported.createWebDirectTextDelivery(session,v=>updates.push(v),v=>caps.push(v)),end(){current=false;}};
}
test('only authenticated accepted text rows send positive acknowledgements; no attachment or sender acknowledgement',async()=>{
 const f=fixture();f.controller.accept(null,[pair(20)]);assert.equal(f.calls.length,0);
 f.controller.accept(scope,[pair(20),{...pair(21),attachment_id:id(16)},own(22),{...pair(23),attachment_id:undefined}]);
 assert.equal(f.caps.at(-1),true);assert.equal(f.calls[0].write,true);
 assert.deepEqual(Array.from(f.calls[0].rows,row=>row.id),[id(20)]);
 f.calls[0].resolve(response(f.calls[0]));await tick();assert.equal(f.calls[1].write,false);
 assert.deepEqual(Array.from(f.calls[1].rows,row=>row.id),[id(22)]);
 f.calls[1].resolve(response(f.calls[1]));await tick();assert.equal(f.updates.at(-1).get(id(22)),id(1022));
 f.controller.accept(scope,[pair(20),own(22)]);assert.equal(f.calls[2].write,false,'successful same version not re-acknowledged');
 f.calls[2].resolve(response(f.calls[2],[]));await tick();assert.equal(f.updates.at(-1).size,0);
});
for (const count of [101, 200]) test(`repeated unchanged history drains all ${count} incoming texts within the request cap`,async()=>{
 const f=fixture(),rows=Array.from({length:count},(_,i)=>pair(100+i));
 const expected=rows.map(row=>row.id).sort(),writes=[];
 for (const size of [100,count-100]) {
  const index=f.calls.length;
  f.controller.accept(scope,rows);
  assert.equal(f.calls.length,index+1,'unacknowledged older rows still get a batch on the next poll');
  const call=f.calls[index];
  assert.equal(call.write,true);
  assert.equal(call.rows.length,size);
  for (const {id,viewVersion} of call.rows) {
   assert.equal(viewVersion,rows.find(row=>row.id===id)?.view_version);
   writes.push(id);
  }
  call.resolve(response(call));await tick();
 }
 f.controller.accept(scope,rows);await tick();
 assert.equal(f.calls.length,2,'no new writes after both exact batches succeed');
 assert.deepEqual(writes.sort(),expected);
});
test('failed acknowledgements are not claimed, malformed peer statuses are never displayed',async()=>{
 const f=fixture();f.controller.accept(scope,[pair(20),own(22)]);
 f.calls[0].reject(Error('response lost'));await tick();
 f.calls[1].resolve(response(f.calls[1],[id(20)]));await tick();assert.equal(f.updates.at(-1).size,0);
 f.controller.accept(scope,[{...pair(20),view_version:id(39)}]);
 assert.equal(f.calls[2].rows[0].viewVersion,id(39));f.calls[2].resolve(response(f.calls[2]));await tick();
});
test('capability loss and membership change fence in-flight replies, including stale queued pages',async()=>{
 const f=fixture();f.controller.accept(scope,[own(22)]);f.controller.accept(scope,[own(23)]);
 f.controller.accept(null);assert.equal(f.calls[0].guard(),false);assert.equal(f.caps.at(-1),false);
 const next={...scope,membershipInstanceId:id(9)};f.controller.accept(next,[own(24)]);
 f.calls[0].resolve(response(f.calls[0]));await tick();assert.equal(f.updates.at(-1),null);
 assert.equal(f.calls[1].scope.membershipInstanceId,id(9));
 f.end();f.calls[1].resolve(response(f.calls[1]));await tick();assert.equal(f.updates.at(-1),null);
});
test('display uses positive exact-version sender result and continues to call private view state separately',()=>{
 const source=fs.readFileSync(path.join(root,'pages/Chat.tsx'),'utf8');
 assert.match(source,/data.directTextDeliveryAvailable === true \? next : null, data.messages/);
 assert.match(source,/isMine && msg.attachment_id === null && msg.view_version && currentDelivery\?\.get\(msg.id\) === msg.view_version/);
 assert.match(source,/It does not mean they read it/);
});
