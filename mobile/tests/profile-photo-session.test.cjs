const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm'), ts=require('typescript');
const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/services/api.ts'),'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},
}).outputText;
const setup=()=>{
 const f={owner:{id:'fixture-user',companyId:'fixture-tenant'},calls:[],queue:[],online:async()=>true,
  respond:async()=>({data:{success:true,profilePic:'https://example.invalid/new.jpg'}}),current:true};
 let intercept;
 const send=async (url, body, cfg)=>{
  const outgoing=await intercept({...cfg,headers:{...cfg.headers}});
  f.calls.push({url,body,outgoing});
  return f.respond();
 };
 const client={interceptors:{request:{use(fn){intercept=fn;}},response:{use(){}}},
  post:send,get:(url,cfg)=>send(url,null,cfg)};
 const exports={};
 class Form {append(key,value){this[key]=value;}}
 vm.runInNewContext(code,{exports,FormData:Form,__DEV__:false,process:{env:{}},console,require(n){
  if(n==='axios')return {__esModule:true,default:{create:()=>client}};
  if(n==='expo-secure-store')return {getItemAsync:async()=>JSON.stringify(f.owner)};
  if(n==='react-native')return {Platform:{OS:'android'}};
  if(n==='./offlineService')return {checkOnlineStatus:()=>f.online(),queueAction:x=>f.queue.push(x)};
  if(['expo-file-system/legacy','../utils/uploadMetadata'].includes(n))return {};
  throw Error(n);
 }});
 f.api=exports.api;f.api.token='fixture-token';
 f.session=()=>f.api.captureAttachmentSession(f.owner.id,f.owner.companyId);
 f.send=(session)=>f.api.saveProfilePhoto(session,'file:///private.jpg',()=>f.current);
 return f;
};
test('uses one owner-scoped JPEG upload, returns only confirmed readback and never queues',async()=>{
 const f=setup(),s=await f.session();
 assert.equal(await f.send(s),'https://example.invalid/new.jpg');
 const c=f.calls[0];assert.equal(c.url,'/users/profile-pic');
 assert.equal(c.body.photo.uri,'file:///private.jpg');assert.equal(c.body.photo.type,'image/jpeg');
 assert.equal(c.outgoing.headers.Authorization,'Bearer fixture-token');
 assert.equal(c.outgoing.fenceUnauthorizedToCurrent,true);
 for(const data of [{success:false,profilePic:'https://example.invalid/avatar'},{success:true,profilePic:'file:///invalid'}]){
  f.respond=async()=>({data});await assert.rejects(f.send(s),/not confirmed/);
 }
 assert.equal(f.queue.length,0);
});
test('offline, stale view, different owner and relogin with the same token stop before network',async()=>{
 const f=setup(),s=await f.session();
 f.online=async()=>false;await assert.rejects(f.send(s),/Connect/);
 f.current=false;await assert.rejects(f.send(s),/screen changed/);
 f.current=true;f.online=async()=>{f.owner={...f.owner,companyId:'another'};return true;};
 await assert.rejects(f.send(s),/Account changed/);
 f.owner.companyId=s.companyId;f.api.authRevision++;
 await assert.rejects(f.send(s),/Account changed/);
 assert.equal(f.calls.length,0);assert.equal(f.queue.length,0);
});
test('late upload or profile read result after leaving cannot return to the next view',async()=>{
 for(const read of [true,false]){
  const f=setup(),s=await f.session();
  f.respond=async()=>{f.current=false;return {data:{success:true,profilePic:'https://example.invalid/previous.jpg'}};};
  await assert.rejects(read?f.api.readOwnProfile(s,()=>f.current):f.send(s),/screen changed/);
  assert.equal(f.calls.length,1);
 }
});
