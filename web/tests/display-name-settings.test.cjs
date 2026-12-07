const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const id = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const owner = { id:id(1), companyId:id(2), role:'employee', token:'original' };
const profile = (displayName,revision) => ({ profile:{displayName,revision},success:true });
const deferred = () => {
  let resolve,reject;const promise=new Promise((y,n)=>{resolve=y;reject=n;});return {resolve,reject,promise};
};
const flush = () => new Promise(setImmediate);
function load(file, modules, globals = {}) {
  const source=fs.readFileSync(path.join(__dirname,'../src',file),'utf8');
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={}; vm.runInNewContext(compiled,{exports,require:key=>modules[key],URLSearchParams,AbortController,...globals});return exports;
}

function fixture() {
  const requests=[], listeners=new Map();
  let currentOwner = owner, generation = 1;
  const readChatOwner=()=>currentOwner;
  const captureAuthSession=()=>{const initial=generation;return {isCurrent:()=>generation===initial};};
  const window = {Event,dispatchEvent:ev=>listeners.get(ev.type)?.(ev),setTimeout:()=>1,clearTimeout(){},addEventListener:(event,fn)=>listeners.set(event,fn),removeEventListener:event=>listeners.delete(event)};
  const auth = { readChatOwner, chatOwnerKey:item=>JSON.stringify(item) };
  const service = load('services/displayProfile.ts',{'./authSession':{captureAuthSession},'./api':{API_BASE:'https://api.example.invalid'},'./chatSession':auth},{
    window,fetch:(url,init)=>{const d=deferred();requests.push({url,init,...d});return d.promise;},
  });
  const finish=(r,status,body)=>r.resolve({status,ok:status>=200&&status<300,json:async()=>body});
  return {service,auth,window,requests,finish,online:()=>listeners.get('online')?.(),swap(next){generation++;currentOwner=next;listeners.get('auth-session-changed')?.();}};
}
test('client matches backend normalization and does not accept blanks, input controls or malformed Unicode',()=>{
  const {normalizeDisplayName:n}=fixture().service;
  assert.equal(n('  Jose\u0301\u00a0🏗️  '),'José 🏗️');
  for(const value of [' ','--','\u202eAlex','A\ud800','A\nB','a'.repeat(61)])assert.equal(n(value),null);
  assert.equal(n('😊'.repeat(60)),'😊'.repeat(60));
});
test('immutable owner scope and validated response; no use of legal profile endpoint or generic queue',async()=>{
  const f=fixture(), session=f.service.openWebDisplayProfile(owner,()=>true);
  const pending=session.read(), r=f.requests[0], url=new URL(r.url);
  assert.equal(url.pathname,'/api/users/me/display-profile');
  assert.deepEqual(Object.fromEntries(url.searchParams),{expectedActorId:owner.id,expectedCompanyId:owner.companyId});
  assert.equal(r.init.cache,'no-store');assert.equal(r.init.redirect,'error');assert.equal(r.init.headers.Authorization,'Bearer original');
  f.finish(r,200,profile(null,null));assert.equal((await pending).kind,'profile');
  const put=session.write('My name',null), w=f.requests[1];
  assert.deepEqual(JSON.parse(w.init.body),{expectedActorId:owner.id,expectedCompanyId:owner.companyId,displayName:'My name',expectedRevision:null});
  f.finish(w,200,profile('My name',id(4)));assert.equal((await put).profile.revision,id(4));
  const malformed=session.write(null,id(4));f.finish(f.requests[2],200,profile(null,id(4)));assert.equal((await malformed).kind,'unknown');
});
test('missing feature is hidden; stale revision, ambiguous response, and auth replacement are not reported as saved',async()=>{
  const f=fixture(),session=f.service.openWebDisplayProfile(owner,()=>true);
  let read=session.read();f.finish(f.requests[0],404,{});assert.equal((await read).kind,'disabled');
  let write=session.write('Name',null);f.finish(f.requests[1],409,{code:'DISPLAY_PROFILE_STALE'});assert.equal((await write).kind,'conflict');
  write=session.write('Name',null);f.finish(f.requests[2],503,{code:'DISPLAY_PROFILE_READ_BACK'});assert.equal((await write).kind,'unknown');
  write=session.write('Name',null);const challenge=deferred();f.requests[3].resolve({status:200,ok:true,json:()=>challenge.promise});
  f.swap({...owner,token:'different'});f.swap(owner);challenge.resolve(profile('Name',id(4)));assert.equal((await write).kind,'stale');
  assert.equal((await session.read()).kind,'stale');assert.equal(f.requests.length,4);
});

function componentFixture() {
 const f=fixture(), timers=new Map(); let serial=0;
 const globals={window:f.window,setTimeout:fn=>{timers.set(++serial,fn);return serial;},clearTimeout:id=>timers.delete(id)};
 let i, layout, cleanup;
 const slots=[];
 const react = {
   useRef(current) { return slots[i++] ??= {current}; },
   useState(initial) { const slot=slots[i++] ??= {value:initial};return [slot.value,value=>{slot.value=typeof value==='function'?value(slot.value):value;}]; },
   useLayoutEffect(fn) { if(!cleanup)layout=fn; },
 };
 const mui=Object.fromEntries(['Alert','Box','Button','Stack','TextField','Typography'].map(k=>[k,k]));
 const jsx=(type,props)=>({type,props});
 const component=load('components/DisplayNameSettings.tsx',{'react':react,'@mui/material':mui,'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'Fragment'},
   '../services/chatSession':f.auth,'../services/displayProfile':f.service},globals).default;
 f.render=()=>{i=0;const result=component();if(layout){cleanup=layout();layout=null;}return result;};
 const collect=(node,query,out)=>{if(Array.isArray(node)){node.forEach(n=>collect(n,query,out));return;}if(!node?.props)return;if(query(node))out.push(node);collect(node.props.children,query,out);collect(node.props.action,query,out);};
 f.find=(predicate)=>{const out=[];collect(f.render(),predicate,out);return out[0]?.props;};
 f.button=name=>f.find(n=>n.type==='Button'&&n.props.children===name);
 f.input=()=>f.find(n=>n.type==='TextField');
 f.alert=()=>f.find(n=>n.type==='Alert');
 f.tick=()=>{const each=[...timers.values()];timers.clear();each.forEach(fn=>fn());};
 f.render();return f;
}

test('actual settings editor locks double tap, never retries ambiguous writes, and confirms through read-back',async()=>{
 const f=componentFixture();assert.equal(f.render(),null);
 f.finish(f.requests[0],200,profile(null,null));await flush();
 f.input().onChange({target:{value:'New name'}});
 const save=f.button('Save display name');save.onClick();save.onClick();assert.equal(f.requests.length,2);
 f.requests[1].reject(Error('response lost'));await flush();
 assert.match(f.alert().children,/not confirmed/);assert.equal(f.input().disabled,true);
 f.button('Check current name').onClick();assert.equal(f.requests[2].init.method,'GET');
 f.finish(f.requests[2],200,profile('New name',id(7)));await flush();
 assert.equal(f.alert().severity,'success');assert.match(f.alert().children,/matches your change/);
 f.button('Use profile name').onClick();assert.equal(JSON.parse(f.requests[3].init.body).displayName,null);
 f.finish(f.requests[3],200,profile(null,id(8)));await flush();assert.equal(f.input().value,'');
 assert.equal(f.button('Use profile name').disabled,true);
});

test('a conflict keeps the draft, checks rather than overwrites, and needs a fresh deliberate save',async()=>{
 const f=componentFixture();f.finish(f.requests[0],200,profile('Before',id(4)));await flush();
 f.input().onChange({target:{value:'My draft'}});
 f.button('Save display name').onClick();f.finish(f.requests[1],409,{code:'DISPLAY_PROFILE_STALE'});await flush();
 f.button('Check current name').onClick();f.finish(f.requests[2],200,profile('Other tab',id(5)));await flush();
 assert.equal(f.input().value,'My draft');assert.equal(f.requests.length,3);
 f.button('Save display name').onClick();assert.equal(JSON.parse(f.requests[3].init.body).expectedRevision,id(5));
 f.swap({...owner,id:id(33)});assert.equal(f.render(),null);
 f.finish(f.requests[3],200,profile('My draft',id(6)));await flush();assert.equal(f.render(),null);
 f.finish(f.requests[4],404,{});await flush();assert.equal(f.render(),null);
});

test('503 retries in place via GET only and coalesces reconnect and clicks',async()=>{
 const f=componentFixture();
 f.finish(f.requests[0],503,{code:'DISPLAY_PROFILE_UNAVAILABLE'});await flush();
 assert.equal(f.input(),undefined);
 const retry=f.button('Retry loading display name');assert.ok(retry);
 retry.onClick();retry.onClick();f.online();f.tick();
 assert.equal(f.requests.length,2);assert.ok(f.requests.every(r=>r.init.method==='GET'));
 f.finish(f.requests[1],200,profile('Restored',id(4)));await flush();
 assert.equal(f.input().value,'Restored');assert.equal(f.button('Retry loading display name'),undefined);
});

test('offline entry retries once on timer, and recovers later on reconnect',async()=>{
 const f=componentFixture();f.requests[0].reject(Error('offline'));await flush();
 assert.equal(f.render(),null);
 f.tick();assert.equal(f.requests.length,2);
 f.requests[1].reject(Error('offline'));await flush();
 f.tick();assert.equal(f.requests.length,2);
 f.online();assert.equal(f.requests.length,3);
 f.finish(f.requests[2],200,profile('Restored',id(4)));await flush();
 assert.equal(f.input().value,'Restored');assert.ok(f.requests.every(r=>r.init.method==='GET'));
});

test('company switch fences late retry; disabled is hidden and never tries again',async()=>{
 const f=componentFixture();
 f.finish(f.requests[0],503,{code:'DISPLAY_PROFILE_UNAVAILABLE'});await flush();f.tick();
 f.swap({...owner,companyId:id(55)});
 f.finish(f.requests[1],200,profile('Previous company',id(4)));await flush();
 assert.equal(f.render(),null);
 f.finish(f.requests[2],404,{code:'DISPLAY_PROFILE_DISABLED'});await flush();
 f.tick();f.online();assert.equal(f.render(),null);assert.equal(f.requests.length,3);
});
