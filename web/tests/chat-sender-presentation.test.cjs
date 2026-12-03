const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function load(name, requireFn, window = {}) {
  const file = path.join(__dirname, '../src/services/', name + '.ts');
  const output = ts.transpileModule(fs.readFileSync(file,'utf8'), {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={};vm.runInNewContext(output,{exports,require:requireFn,window});return exports;
}
const uuid = n => '00000000-0000-4000-a000-' + String(n).padStart(12,'0');
const [actorId,companyId,membershipInstanceId,senderId] = [1,2,3,4].map(uuid);
const scope = {actorId,companyId,membershipInstanceId,roomId:'ordinary'};
const snapshot = (displayName,avatarUrl=null,stamp=scope) => ({success:true,scope:stamp,presentations:[{senderId,displayName,avatarUrl}]});
const service = window => load('chatSenderPresentation', () => load('chatViews'), window);
const flush=()=>new Promise(setImmediate);

test('sender cap includes old messages actually in the scrolled viewport',()=>{
  const {webSenderIds}=service();
  const rows=Array.from({length:140},(_,i)=>({sender_id:uuid(i+5)}));
  rows.unshift({sender_id:actorId},{sender_id:senderId});
  const root={getBoundingClientRect:()=>({top:20,bottom:80}),querySelectorAll:()=>rows.map((r,i)=>({
    dataset:{chatSender:r.sender_id},getBoundingClientRect:()=>({top:i*24,bottom:(i+1)*24,height:24}),
  }))};
  const ids=webSenderIds(rows,root,actorId);
  assert.equal(ids.length,100);assert.ok(ids.includes(senderId));assert.ok(!ids.includes(actorId));
  assert.ok(!webSenderIds(rows,null,actorId).includes(senderId));
});

test('presence, explicit clear, and denied/unknown scope remain distinct',()=>{
  const {decodeWebSenderPresentations:decode}=service();
  const current=decode(snapshot(null),scope,[senderId,uuid(99)]);
  assert.equal(current.has(senderId),true);assert.equal(current.get(senderId).displayName,null);assert.equal(current.get(senderId).avatarUrl,null);
  assert.equal(current.has(uuid(99)),false);
  assert.equal(decode(snapshot('different',null,{...scope,companyId:uuid(50)}),scope,[senderId]),null);
  assert.equal(decode(snapshot('different'),scope,[uuid(50)]),null);
  const dup=snapshot('new');dup.presentations.push(dup.presentations[0]);assert.equal(decode(dup,scope,[senderId,uuid(50)]),null);
});

function fixture(){
 const calls=[], updates=[], timers=new Map();let seq=0,current=true;
 const timer=(fn,repeat)=>{timers.set(++seq,{fn,repeat});return seq;};
 const {createWebSenderPresentation}=service({setTimeout:fn=>timer(fn,false),setInterval:fn=>timer(fn,true),
   clearTimeout:id=>timers.delete(id),clearInterval:id=>timers.delete(id)});
 const f={calls,updates,ids:[senderId],end:()=>{current=false;},tick:(repeat=false)=>{
   for(const [id,t] of [...timers])if(t.repeat===repeat){if(!repeat)timers.delete(id);t.fn();}
 }};
 f.controller=createWebSenderPresentation({session:{isCurrent:()=>current,
   readSenderPresentations:(scope,ids,guard)=>new Promise((resolve,reject)=>calls.push({scope,ids,guard,resolve,reject}))},
   candidates:()=>f.ids,publish:rows=>updates.push(rows)});
 return f;
}

test('same capability does not re-fetch each poll; scroll coalesces and foreground refresh updates old metadata',async()=>{
 const f=fixture();f.controller.schedule();f.tick();assert.equal(f.calls.length,0);
 f.controller.accept(scope);f.tick();assert.equal(f.calls.length,1);
 f.controller.accept({...scope});f.controller.schedule();f.tick();
 f.ids=[senderId,uuid(7)];for(let i=0;i<8;i++){f.controller.schedule();f.tick();}
 assert.equal(f.calls.length,1);
 f.calls[0].resolve(snapshot('New'));await flush();
 assert.equal(f.calls.length,2);assert.equal(f.updates.at(-1).get(senderId).displayName,'New');
 f.calls[1].resolve(snapshot('Current','https://example.invalid/new.jpg'));await flush();
 f.tick(true);f.calls[2].resolve(snapshot('Fallback',null));await flush();
 assert.equal(f.updates.at(-1).get(senderId).displayName,'Fallback');assert.equal(f.updates.at(-1).get(senderId).avatarUrl,null);
});

test('capability withdrawal, changed membership and an expired view fence late replies and never restore stale profiles',async()=>{
 const f=fixture();f.controller.accept(scope);f.tick();
 const replaced={...scope,membershipInstanceId:uuid(30)};
 f.controller.accept(null);assert.equal(f.calls[0].guard(),false);
 f.controller.accept(replaced);f.tick();f.calls[0].resolve(snapshot('old'));await flush();
 assert.equal(f.updates.at(-1),null);assert.equal(f.calls[1].scope.membershipInstanceId,replaced.membershipInstanceId);
 f.calls[1].resolve(snapshot('new',null,replaced));await flush();assert.equal(f.updates.at(-1).get(senderId).displayName,'new');
 f.tick(true);f.calls[2].reject(Error('not authorized'));await flush();assert.equal(f.updates.at(-1),null);
 f.tick(true);f.end();assert.equal(f.calls[3].guard(),false);
 f.calls[3].resolve(snapshot('late',null,replaced));await flush();assert.equal(f.updates.at(-1),null);
 f.controller.dispose();
});
