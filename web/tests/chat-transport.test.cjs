const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const sourceRoot=path.join(__dirname,'../src');
const user={id:'owner',companyId:'company',role:'employee'};
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function fixture(sharedValues){
 const values=sharedValues||{token:'token',user:JSON.stringify(user)}, listeners={},calls=[],redirects=[],queue=[];
 const storage={getItem:key=>values[key]??null,setItem:(key,value)=>{values[key]=value;},removeItem:key=>{delete values[key];}};
 const context={AbortController,URLSearchParams,localStorage:storage,navigator:{onLine:true},Event:class{constructor(type){this.type=type;}},CustomEvent:class{constructor(type,extra){this.type=type;Object.assign(this,extra);}},window:{setTimeout:()=>1,clearTimeout:()=>{},location:{origin:'https://example.test',pathname:'/chat/room',assign:path=>redirects.push(path)},addEventListener:(key,fn)=>(listeners[key]??=[]).push(fn),dispatchEvent:event=>{for(const callback of listeners[event.type]||[])callback(event);}},fetch:async(url,init)=>{calls.push({url,init});assert.ok(queue.length,'unexpected fetch');return queue.shift()(url,init);}};
 const modules={};
 function load(name){if(modules[name])return modules[name];const exports={};let source=fs.readFileSync(path.join(sourceRoot,'services',name+'.ts'),'utf8').replaceAll('import.meta.env','({})');const output=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInNewContext(output,{...context,exports,require:p=>load(p.replace('./',''))});return modules[name]=exports;}
 const auth=load('authSession'),chat=load('chatSession'),api=load('api').api;
 let active=true;const owner=chat.readChatOwner(), session=chat.openChatSession('support-ticket-room',owner,()=>active);
 return {values,storage,listeners,calls,redirects,queue,context,auth,chat,api,owner,session,deactivate:()=>{active=false;}};
}
function response(status=200,body={success:true}){return {ok:status>=200&&status<300,status,headers:{get:()=> 'application/json'},json:async()=>body,text:async()=>JSON.stringify(body),blob:async()=>({type:'image/png'})};}
test('legacy support transport freezes original room and credentials without generic uploads or retries',async()=>{const f=fixture();f.queue.push(async()=>response());await f.session.sendSupportMessage('hello');assert.equal(f.calls.length,1);assert.equal(f.calls[0].init.headers.Authorization,'Bearer token');assert.deepEqual(JSON.parse(f.calls[0].init.body),{roomId:'support-ticket-room',message:'hello'});assert.equal(f.calls[0].init.cache,'no-store');});
test('same-tab direct replacement, logout, company and role changes prevent dispatch',async()=>{for(const change of ['token','logout','id','companyId','role']){const f=fixture();if(change==='token')f.storage.setItem('token','other');else if(change==='logout')f.auth.clearAuthSession();else f.storage.setItem('user',JSON.stringify({...user,[change]:'other'}));await assert.rejects(f.session.sendSupportMessage('hello'),e=>e.code==='CHAT_STALE');assert.equal(f.calls.length,0);}});
test('shared app auth writer fences same-token and same-tab A to B to A login generations',async()=>{for(const mode of ['same','aba','logout']){const f=fixture();if(mode==='aba')f.auth.setAuthSession('other',{...user,id:'other'});if(mode==='logout')f.auth.clearAuthSession();f.auth.setAuthSession('token',user);assert.equal(f.session.isCurrent(),false);await assert.rejects(f.session.upload('attachments',{}),e=>e.code==='CHAT_STALE');assert.equal(f.calls.length,0);const next=f.chat.openChatSession('support-ticket-room',f.chat.readChatOwner(),()=>true);assert.equal(next.isCurrent(),true);}});
test('another-tab transient token replacement invalidates even after storage returned to original',()=>{const f=fixture();const event={type:'storage',storageArea:f.storage,key:'token',oldValue:'token',newValue:'other'};f.context.window.dispatchEvent(event);assert.equal(f.values.token,'token');assert.equal(f.session.isCurrent(),false);});
test('non-auth storage events and same-identity profile refresh do not invalidate a chat',()=>{const f=fixture();f.context.window.dispatchEvent({type:'storage',storageArea:f.storage,key:'theme'});f.auth.updateAuthUser({...user,firstName:'Updated'});assert.equal(f.session.isCurrent(),true);f.auth.updateAuthUser({...user,role:'manager'});assert.equal(f.session.isCurrent(),false);});
test('account change or foreground invalidation during headers and body suppresses every response',async()=>{for(const phase of ['headers','body'])for(const mutate of ['auth','view']){const f=fixture(),d=deferred();f.queue.push(()=>phase==='headers'?d.promise:Promise.resolve({...response(),json:()=>d.promise}));const request=f.session.sendSupportMessage('hello');await Promise.resolve();mutate==='auth'?f.auth.setAuthSession('other',{...user,id:'other'}):f.deactivate();d.resolve(phase==='headers'?response():{success:true});await assert.rejects(request,e=>e.code==='CHAT_STALE');assert.equal(f.calls.length,1);assert.deepEqual(f.redirects,[]);}});
test('multipart HTTP 400, 5xx and lost replies stay uncertain; text validation 400 is known non-send',async()=>{for(const kind of ['text','attachments','photo'])for(const status of [400,500]){const f=fixture();f.queue.push(async()=>response(status,{message:'server result'}));await assert.rejects(kind==='text'?f.session.sendSupportMessage('hello'):f.session.upload(kind,{}),e=>e.code===(kind==='text'&&status===400?'CHAT_NOT_SENT':'CHAT_UNCERTAIN'));assert.equal(f.calls.length,1);}const f=fixture();f.queue.push(async()=>{throw Error('network');});await assert.rejects(f.session.sendSupportMessage('hello'),/network/);assert.equal(f.calls.length,1);});
test('offline support sends and uploads do not make a request or queue anything',async()=>{const f=fixture();f.context.navigator.onLine=false;await assert.rejects(f.session.sendSupportMessage('hello'),e=>e.code==='CHAT_NOT_SENT');await assert.rejects(f.session.upload('attachments',{}),e=>e.code==='CHAT_NOT_SENT');assert.equal(f.calls.length,0);});
test('late chat access-denied response never logs out another account',async()=>{for(const status of [401,403,404]){const f=fixture(),d=deferred();f.queue.push(()=>d.promise);const pending=f.session.readMessages();f.auth.setAuthSession('new-token',{...user,id:'new'});d.resolve(response(status));await assert.rejects(pending,e=>e.code==='CHAT_STALE');assert.equal(f.values.token,'new-token');assert.deepEqual(f.redirects,[]);}});
test('current chat access denial is explicit without global logout side effects',async()=>{const f=fixture();f.queue.push(async()=>response(403));await assert.rejects(f.session.readMessages(),e=>e.code==='CHAT_ACCESS_CHANGED');assert.equal(f.values.token,'token');assert.deepEqual(f.redirects,[]);});
test('media reads use original owner and reject changed-account blobs',async()=>{const f=fixture(),d=deferred();f.queue.push(async()=>({...response(),blob:()=>d.promise}));const request=f.session.download('file/id');await Promise.resolve();await Promise.resolve();f.auth.setAuthSession('other',{...user,id:'other'});d.resolve({type:'image/png'});await assert.rejects(request,e=>e.code==='CHAT_STALE');assert.match(f.calls[0].url,/file%2Fid\/content$/);assert.equal(f.calls[0].init.headers.Authorization,'Bearer token');});
test('all generic API 401 and 402 responses are fenced to their captured auth generation',async()=>{for(const method of ['get','upload','download'])for(const status of [401,402])for(const aba of [false,true]){const f=fixture(),d=deferred();f.queue.push(()=>d.promise);const request=f.api[method]('/test',{});f.auth.setAuthSession('other',{...user,id:'other'});if(aba)f.auth.setAuthSession('token',user);d.resolve(response(status));await assert.rejects(request);assert.equal(f.values.token,aba?'token':'other');assert.deepEqual(f.redirects,[]);}});
test('current generic API 401 still clears credentials and redirects; 402 still opens billing recovery',async()=>{for(const status of [401,402]){const f=fixture();f.queue.push(async()=>response(status));await assert.rejects(f.api.get('/test'));assert.deepEqual(f.redirects,[status===401?'/login':'/payment-required']);assert.equal(f.values.token,status===401?undefined:'token');assert.equal(f.session.isCurrent(),status!==401);}});
test('late auth/profile update cannot overwrite a newer login',()=>{const f=fixture(),guard=f.auth.captureAuthSession();f.auth.setAuthSession('other',{...user,id:'other'});assert.equal(f.auth.updateAuthUser(user,guard.isCurrent),false);assert.equal(f.auth.clearAuthSession(guard.isCurrent),false);assert.equal(JSON.parse(f.values.user).id,'other');});
test('all app credential/identity writes use the shared auth revision helper',()=>{const files=[];const walk=dir=>{for(const name of fs.readdirSync(dir)){const file=path.join(dir,name);if(fs.statSync(file).isDirectory())walk(file);else if(/\.tsx?$/.test(name))files.push(file);}};walk(sourceRoot);for(const file of files){if(file.endsWith('/authSession.ts'))continue;const source=fs.readFileSync(file,'utf8');assert.doesNotMatch(source,/localStorage\.(?:setItem|removeItem)\(\s*['"](?:token|user)['"]|localStorage\.clear\(/,file);}});

test('two tabs reject app-owned ABA before any storage event is delivered',async()=>{for(const kind of ['login','logout','identity']){const a=fixture(),b=fixture(a.values),pending=deferred();a.queue.push(()=>pending.promise);const request=a.api.get('/test');if(kind==='login'){b.auth.setAuthSession('other',{...user,id:'other'});b.auth.setAuthSession('token',user);}else if(kind==='logout'){b.auth.clearAuthSession();b.auth.setAuthSession('token',user);}else{b.auth.updateAuthUser({...user,role:'manager'});b.auth.updateAuthUser(user);}assert.equal(a.session.isCurrent(),false);pending.resolve(response(401));await assert.rejects(request);assert.equal(a.values.token,'token');assert.deepEqual(a.redirects,[]);}});
test('cross-tab profile-only events preserve current chat and drafts; transient role changes still invalidate',()=>{const f=fixture(),oldValue=JSON.stringify(user),newValue=JSON.stringify({...user,firstName:'Updated'});f.storage.setItem('user',newValue);f.context.window.dispatchEvent({type:'storage',storageArea:f.storage,key:'user',oldValue,newValue});assert.equal(f.session.isCurrent(),true);f.context.window.dispatchEvent({type:'storage',storageArea:f.storage,key:'user',oldValue:newValue,newValue:JSON.stringify({...user,role:'manager'})});assert.equal(f.session.isCurrent(),false);});
test('generation storage quota failure cannot prevent logout or current API 401 cleanup',async()=>{for(const viaApi of [true,false]){const f=fixture(),setItem=f.storage.setItem;let announces=0;f.context.window.addEventListener('auth-session-changed',()=>announces++);f.storage.setItem=(key,value)=>{if(key==='auth-generation')throw Error('quota exceeded');setItem(key,value);};if(viaApi){f.queue.push(async()=>response(401));await assert.rejects(f.api.get('/test'));assert.deepEqual(f.redirects,['/login']);}else assert.equal(f.auth.clearAuthSession(),true);assert.equal(f.values.token,undefined);assert.equal(f.values.user,undefined);assert.equal(f.session.isCurrent(),false);assert.equal(announces,1);}});
test('login and identity changes fail closed before credential changes if generation cannot persist',()=>{for(const operation of ['login','identity']){const f=fixture(),setItem=f.storage.setItem;f.storage.setItem=(key,value)=>{if(key==='auth-generation')throw Error('quota exceeded');setItem(key,value);};assert.throws(()=>operation==='login'?f.auth.setAuthSession('other',{...user,id:'other'}):f.auth.updateAuthUser({...user,role:'manager'}),/quota/);assert.equal(f.values.token,'token');assert.deepEqual(JSON.parse(f.values.user),user);}});
test('chat timeout aborts once and never classifies an aborted write as known non-send or retries it',async()=>{const f=fixture();let timeout,cleared=0;f.context.window.setTimeout=fn=>{timeout=fn;return 1;};f.context.window.clearTimeout=()=>cleared++;f.queue.push((_url,init)=>new Promise((_,reject)=>{init.signal.addEventListener('abort',()=>reject(Object.assign(Error('timeout'),{name:'AbortError'})));}));const request=f.session.sendSupportMessage('hello');timeout();await assert.rejects(request,e=>e.name==='AbortError'&&e.code!=='CHAT_NOT_SENT');assert.equal(f.calls.length,1);assert.equal(cleared,1);});

test('history reads preserve legacy route and encode opaque before cursor only when opted in',async()=>{
 const f=fixture();f.queue.push(async()=>response(),async()=>response());await f.session.readMessages();await f.session.readMessages({limit:200,before:'v1.a+/=?#'});assert.match(f.calls[0].url,/\/api\/chat\/room\/support-ticket-room$/);assert.match(f.calls[1].url,/\?limit=200&before=v1.a%2B%2F%3D%3F%23$/);assert.equal(f.calls[1].init.headers.Authorization,'Bearer token');
});
test('history cursor invalid is explicit, preserves account and is not mistaken for access denial',async()=>{
 const f=fixture();f.queue.push(async()=>response(400,{code:'CHAT_CURSOR_INVALID',refreshRequired:true}));await assert.rejects(f.session.readMessages({limit:200,before:'expired'}),e=>e.code==='CHAT_CURSOR_INVALID'&&e.refreshRequired===true);assert.equal(f.values.token,'token');assert.deepEqual(f.redirects,[]);assert.equal(f.calls.length,1);
});
test('paginated body completion and cursor errors remain fenced across auth ABA and unmount',async()=>{
 for(const type of ['aba','unmount'])for(const status of [200,400]){const f=fixture(),body=deferred();f.queue.push(async()=>({...response(status),json:()=>body.promise}));const pending=f.session.readMessages({limit:200,before:'opaque'});await Promise.resolve();await Promise.resolve();if(type==='aba'){f.auth.setAuthSession('other',{...user,id:'other'});f.auth.setAuthSession('token',user);}else f.deactivate();body.resolve(status===200?{success:true,messages:[],hasMore:false,nextCursor:null}:{code:'CHAT_CURSOR_INVALID',refreshRequired:true});await assert.rejects(pending,e=>e.code==='CHAT_STALE');assert.equal(f.calls.length,1);}
});

test('ordinary text cannot call the explicit legacy support transport',async()=>{const f=fixture();const session=f.chat.openChatSession('ordinary-room',f.owner,()=>true);await assert.rejects(session.sendSupportMessage('hello'),e=>e.code==='CHAT_NOT_SENT');assert.equal(f.calls.length,0);});

test('sender profile read is room and auth scoped, no-store and refuses redirects',async()=>{
 const f=fixture();const session=f.chat.openChatSession('private/room',f.owner,()=>true);
 const scope={actorId:f.owner.id,companyId:f.owner.companyId,roomId:'private/room',membershipInstanceId:'incarnation'};
 f.queue.push(async()=>response());await session.readSenderPresentations(scope,['one','two'],()=>true);
 const call=f.calls[0];assert.match(call.url,/private%2Froom\/sender-presentations\?/);
 assert.equal(new URL(call.url,'https://example.test').searchParams.get('senderIds'),'one,two');
 assert.equal(call.init.redirect,'error');assert.equal(call.init.cache,'no-store');
 await assert.rejects(session.readSenderPresentations({...scope,roomId:'other'},['one'],()=>true),e=>e.code==='CHAT_PRESENTATION_PAUSED');
 await assert.rejects(f.session.readSenderPresentations({...scope,roomId:'support-ticket-room'},['one'],()=>true),e=>e.code==='CHAT_PRESENTATION_PAUSED');
 let ok=true;const pending=deferred();f.queue.push(()=>pending.promise);const late=session.readSenderPresentations(scope,['one'],()=>ok);
 ok=false;pending.resolve(response());await assert.rejects(late,e=>e.code==='CHAT_STALE');
 assert.equal(f.calls.length,2);
});

test('legacy history fallback strips both private scope and sender profile capability',async()=>{
 const f=fixture();const session=f.chat.openChatSession('private-room',f.owner,()=>true);
 f.queue.push(async()=>response(400,{code:'CHAT_QUERY_INVALID'}),async()=>response(200,
   {success:true,viewContext:{},senderPresentationAvailable:true,directTextViewedAvailable:true,directTextViewedSettingsAvailable:true,messages:[{id:'a',view_version:'private'}]}));
 const data=await session.readMessages({views:true});
 assert.equal(data.viewContext,undefined);assert.equal(data.senderPresentationAvailable,undefined);assert.equal(data.directTextViewedAvailable,undefined);assert.equal(data.directTextViewedSettingsAvailable,undefined);
 assert.equal(data.messages[0].view_version,undefined);
 assert.equal(f.calls.length,2);
});

test('read receipt setting uses original auth and grant stays in an explicit mutation body',async()=>{
 const f=fixture(),session=f.chat.openChatSession('private/room',f.owner,()=>true);
 const context={actorId:f.owner.id,companyId:f.owner.companyId,roomId:'private/room',membershipInstanceId:'current-member'};
 const grant='00000000-0000-4000-a000-000000000099';
 f.queue.push(async()=>response(),async()=>response());
 await session.directViewedConsent(context,null,()=>true);
 await session.directViewedConsent(context,{enabled:false,expectedGrantId:grant},()=>true);
 assert.match(f.calls[0].url,/private%2Froom\/viewed-consent\?/);
 assert.equal(new URL(f.calls[0].url,'https://example.test').searchParams.get('membershipInstanceId'),'current-member');
 assert.match(f.calls[1].url,/private%2Froom\/viewed-consent$/);assert.equal(f.calls[1].init.method,'POST');
 assert.deepEqual(JSON.parse(f.calls[1].init.body),{expectedActorId:f.owner.id,expectedCompanyId:f.owner.companyId,membershipInstanceId:'current-member',enabled:false,expectedGrantId:grant});
 assert.ok(f.calls.every(c=>c.init.redirect==='error'&&c.init.cache==='no-store'&&c.init.headers.Authorization==='Bearer token'));
 await assert.rejects(session.directViewedConsent({...context,companyId:'other'},null,()=>true));
 await assert.rejects(session.directViewedConsent(context,null,()=>false));
 assert.equal(f.calls.length,2);
 const pending=deferred();f.queue.push(()=>pending.promise);
 const call=session.directViewedConsent(context,null,()=>true);
 f.auth.setAuthSession('other',{...user,id:'other'});f.auth.setAuthSession('token',user);pending.resolve(response());
 await assert.rejects(call,e=>e.code==='CHAT_STALE');assert.equal(f.calls.length,3);
});

test('sender read receipts use a bounded read-only scoped request without a consent grant',async()=>{
 const f=fixture(),session=f.chat.openChatSession('private/room',f.owner,()=>true);
 const context={actorId:f.owner.id,companyId:f.owner.companyId,roomId:'private/room',membershipInstanceId:'current-member'};
 const pairs=[{id:'some-message',viewVersion:'exact-version'}];
 await assert.rejects(session.readSharedViewed({...context,roomId:'wrong'},pairs,()=>true));
 await assert.rejects(session.readSharedViewed(context,Array(51).fill(pairs[0]),()=>true));
 await assert.rejects(session.readSharedViewed(context,pairs,()=>false));
 assert.equal(f.calls.length,0);
 f.queue.push(async()=>response());
 await session.readSharedViewed(context,pairs,()=>true);
 const {url,init}=f.calls[0];
 assert.match(url,/private%2Froom\/viewed-receipts\?/);
 assert.equal(new URL(url,'https://example.test').searchParams.get('messages'),'some-message:exact-version');
 assert.equal(init.body,undefined);assert.equal(init.method,undefined);assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');
 assert.doesNotMatch(url,/grant/i);
});

test('recipient receipt checks and writes require an exact scoped guard with grants in POST bodies',async()=>{
 const f=fixture(),session=f.chat.openChatSession('private/room',f.owner,()=>true);
 const scope={actorId:f.owner.id,companyId:f.owner.companyId,roomId:'private/room',membershipInstanceId:'current-member'};
 const messages=[{id:'message',viewVersion:'exact-version'}],grantId='synthetic-grant';
 await assert.rejects(session.sharedViewedRecipient(scope,grantId,messages,false,()=>false));
 await assert.rejects(session.sharedViewedRecipient({...scope,companyId:'other'},grantId,messages,true,()=>true));
 assert.equal(f.calls.length,0);
 for(const write of [false,true]){
  f.queue.push(async()=>response());
  await session.sharedViewedRecipient(scope,grantId,messages,write,()=>true);
  const {url,init}=f.calls.at(-1);
  assert.ok(url.endsWith(write?'/viewed-receipts':'/viewed-eligibility'));
  assert.ok(!url.includes(grantId));assert.equal(init.method,'POST');assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');
  assert.deepEqual(JSON.parse(init.body),{expectedActorId:f.owner.id,expectedCompanyId:f.owner.companyId,membershipInstanceId:'current-member',grantId,messages});
 }
});
