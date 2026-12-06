const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), vm=require('node:vm'), ts=require('typescript');
const root=process.env.WEB_CHAT_SOURCE_ROOT||path.join(__dirname,'..');
const historyExports={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/services/chatHistory.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,{exports:historyExports});
const source=fs.readFileSync(path.join(root,'src/pages/Chat.tsx'),'utf8');
const ast=ts.createSourceFile('Chat.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function evaluate(code,c){return vm.runInNewContext(ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,c);}
function handler(name,c){let found;function visit(n){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)===name)found=n.initializer;ts.forEachChild(n,visit);}visit(ast);assert.ok(found,name);return evaluate('result = '+found.getText(ast),c);}
function effect(fragment,c){let found;function visit(n){if(ts.isCallExpression(n)&&n.expression.getText(ast)==='useEffect'&&n.arguments[0]?.getText(ast).includes(fragment))found=n.arguments[0];ts.forEachChild(n,visit);}visit(ast);assert.ok(found,fragment);return evaluate('result = '+found.getText(ast),c);}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const flush=()=>new Promise(setImmediate);
const message=(id='saved',extra={})=>({id,room_id:'room',company_id:'company',sender_id:'owner',message:'hello',created_at:'2026-11-11T12:00:00Z',...extra});
function fixture(){
 const pending=deferred(),events=[],listeners={},docListeners={},intervals=[];
 const c={isSupport:false,viewsRef:{current:null},privateMembership:{current:null},parseViewHistory:()=>null,setViewCount:()=>{},input:'hello',sending:false,uploading:false,roomId:'room',token:'token',user:{id:'owner',companyId:'company',role:'employee',token:'token'},room:{can_edit_photo:true},pageActive:{current:true},mounted:{current:true},foreground:{current:{active:true,epoch:0}},sendLock:{current:null},mediaLock:{current:null},mediaUncertainRef:{current:false},draft:{current:{text:'hello',revision:1}},uncertainTexts:{current:new Set()},uncertainMessages:[],sessionRef:{current:null},denied:{current:false},messagesEndRef:{current:null},auth:true,scope:true,events,messages:[],API_BASE:'https://example.test',WS_URL:'https://example.test',FormData:class{append(){}},listeners,docListeners,intervals};
 c.state={};c.createHistoryController=historyExports.createHistoryController;c.historyState={current:historyExports.createHistoryState()};c.historyRef={current:null};c.setHistory=value=>{c.history=value;};
 c.isCurrent=()=>c.mounted.current&&c.auth&&c.scope&&!c.denied.current;
 c.makeSession=()=>{const epoch=c.foreground.current.epoch;return {token:'token',isCurrent:()=>c.isCurrent()&&c.foreground.current.active&&c.foreground.current.epoch===epoch,sendSupportMessage:()=>{events.push('send');return pending.promise;},upload:()=>{events.push('upload');return pending.promise;}};};
 c.sessionRef.current=c.makeSession();c.acquireSession=()=>c.sessionRef.current;
 c.fetch=()=>{events.push('send');return pending.promise.then(data=>({ok:true,json:async()=>data}));};
 for(const [name,key] of [['setSending','sending'],['setUploading','uploading'],['setError','error'],['setSendStatus','status'],['setInput','input'],['setUncertainMessages','uncertainMessages'],['setMediaUncertain','mediaUncertain'],['setReady','ready'],['setConnected','connected'],['setLoading','loading'],['setViewEpoch','viewEpoch'],['setRoom','room'],['setSelectedFile','selectedFile']])c[name]=v=>{const next=typeof v==='function'?v(c[key]):v;c.state[key]=next;if(!['sending','uploading'].includes(key))c[key]=next;events.push([name,next]);};
 c.setMessages=v=>{c.messages=typeof v==='function'?v(c.messages):v;events.push(['messages',c.messages]);};
 c.mergeMessages=incoming=>{const byId=new Map(c.messages.map(m=>[m.id,m]));incoming.forEach(m=>byId.set(m.id,m));c.setMessages([...byId.values()]);};
 c.window={setInterval:(fn)=>{intervals.push(fn);return intervals.length;},clearInterval:()=>{},setTimeout:fn=>{c.scroll=fn;},addEventListener:(key,fn)=>(listeners[key]??=[]).push(fn),removeEventListener:(key,fn)=>{listeners[key]=(listeners[key]||[]).filter(x=>x!==fn);}};
 c.document={visibilityState:'visible',hasFocus:()=>true,addEventListener:(key,fn)=>(docListeners[key]??=[]).push(fn),removeEventListener:(key,fn)=>{docListeners[key]=(docListeners[key]||[]).filter(x=>x!==fn);}};
 for(const name of ['validMessage']){const node=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name);if(node)evaluate(node.getText(ast),c);}
 for(const name of ['changeInput','markUncertain','accessChanged'])if(source.includes('const '+name))c[name]=handler(name,c);
 return {c,pending};
}
test('two same-turn legacy support send actions dispatch exactly once before React rerenders',async()=>{const {c,pending}=fixture(),send=handler('sendSupportMessage',c),first=send(),second=send();assert.equal(c.events.filter(x=>x==='send').length,1);pending.resolve({success:true,message:message()});await Promise.all([first,second]);assert.equal(c.input,'');});
test('legacy support acknowledgement preserves the newer draft, including original words retyped',async()=>{for(const text of ['new draft','hello']){const {c,pending}=fixture(),first=handler('sendSupportMessage',c)();c.input=text;c.draft.current={text,revision:3};pending.resolve({success:true,message:message()});await first;assert.equal(c.input,text);}});
test('late legacy support send success or failure cannot change a replaced account, room, session, or unmounted view',async()=>{for(const change of ['auth','scope','mounted','focus'])for(const fail of [true,false]){const {c,pending}=fixture(),first=handler('sendSupportMessage',c)();if(change==='mounted')c.mounted.current=false;else if(change==='focus')c.foreground.current.epoch++;else c[change]=false;const before=c.events.length;fail?pending.reject(Error('timeout')):pending.resolve({success:true,message:message()});await first;assert.equal(c.events.length,before);assert.equal(c.input,'hello');}});
test('unknown legacy support send preserves draft and synchronously prevents same-text resend',async()=>{const {c,pending}=fixture(),send=handler('sendSupportMessage',c),first=send();pending.reject(Error('lost reply'));await first;assert.equal(c.input,'hello');assert.deepEqual([...c.uncertainTexts.current],['hello']);c.uncertainMessages=[];await send();assert.equal(c.events.filter(x=>x==='send').length,1);assert.equal(c.status,'');});
test('known non-send remains retryable and does not claim recipient delivery',async()=>{const {c,pending}=fixture(),send=handler('sendSupportMessage',c),first=send();pending.reject(Object.assign(Error('offline'),{code:'CHAT_NOT_SENT'}));await first;assert.equal(c.uncertainTexts.current.size,0);assert.equal(c.input,'hello');assert.match(c.status,/Not sent.*Nothing was queued/);await send();assert.equal(c.events.filter(x=>x==='send').length,2);});
test('malformed and mismatched acknowledgements stay uncertain',async()=>{for(const result of [{},{success:false,message:message()},{success:true,message:message('x',{room_id:'other'})},{success:true,message:message('x',{company_id:'other'})},{success:true,message:message('x',{sender_id:'other'})},{success:true,message:message('x',{message:'different'})},{success:true,message:message('x',{created_at:'invalid'})}]){const {c,pending}=fixture(),first=handler('sendSupportMessage',c)();pending.resolve(result);await first;assert.equal(c.messages.length,0);assert.equal(c.input,'hello');assert.equal(c.uncertainTexts.current.has('hello'),true);}});
test('access denial clears private conversation and disables old handlers',async()=>{const {c,pending}=fixture(),send=handler('sendSupportMessage',c),first=send();c.messages=[message()];pending.reject(Object.assign(Error('Forbidden'),{code:'CHAT_ACCESS_CHANGED'}));await first;assert.equal(c.messages.length,0);assert.equal(c.input,'');assert.equal(c.denied.current,true);assert.equal(c.ready,false);await send();assert.equal(c.events.filter(x=>x==='send').length,1);assert.match(c.error,/access.*changed/);});
test('file and group-photo uploads lock synchronously and reject late results',async()=>{for(const photo of [false,true])for(const fail of [true,false]){const {c,pending}=fixture(),upload=handler('uploadFile',c),first=upload({size:1},photo),second=upload({size:1},photo);assert.equal(c.events.filter(x=>x==='upload').length,1);c.scope=false;const before=c.events.length;fail?pending.reject(Error('late')):pending.resolve({success:true,avatar_url:'photo',message:message('saved',{attachment_id:'a'})});await Promise.all([first,second]);assert.equal(c.events.length,before);}});
test('unknown and wrong-kind upload replies prevent immediate repeated selection',async()=>{for(const photo of [false,true])for(const response of ['lost','malformed']){const {c,pending}=fixture(),upload=handler('uploadFile',c),first=upload({size:1},photo);response==='lost'?pending.reject(Error('timeout')):pending.resolve({success:true,message:message(),avatar_url:''});await first;assert.equal(c.mediaUncertainRef.current,true);c.mediaUncertain=false;await upload({size:1},photo);assert.equal(c.events.filter(x=>x==='upload').length,1);assert.equal(c.messages.length,0);}});
test('oversized media and unauthorized group photo are rejected before dispatch',async()=>{for(const photo of [false,true]){const {c}=fixture(),upload=handler('uploadFile',c);await upload({size:26*1024*1024},photo);assert.equal(c.events.includes('upload'),false);assert.equal(c.mediaLock.current,null);}const {c}=fixture();c.room={can_edit_photo:false};await handler('uploadFile',c)({size:1},true);assert.equal(c.events.length,0);});
test('foreground loss marks in-flight writes uncertain; resume never retries or lets stale finally unlock a newer send',async()=>{
 const {c,pending}=fixture(),cleanup=effect('const suspend',c)();c.sessionRef.current=c.makeSession();const send=handler('sendSupportMessage',c),first=send();
 c.mediaLock.current=c.sessionRef.current;c.listeners.blur[0]();assert.equal(c.foreground.current.active,false);assert.equal(c.uncertainTexts.current.has('hello'),true);assert.equal(c.mediaUncertainRef.current,true);assert.equal(c.sendLock.current,null);assert.equal(c.sessionRef.current,null);
 c.listeners.focus[0]();assert.equal(c.foreground.current.active,true);assert.equal(c.events.filter(x=>x==='send').length,1);
 const next=deferred();c.sessionRef.current={...c.makeSession(),sendSupportMessage:()=>{c.events.push('send');return next.promise;}};c.changeInput('new draft');const second=send(),newLock=c.sendLock.current;
 pending.resolve({success:true,message:message()});await first;assert.equal(c.sendLock.current,newLock);assert.equal(c.state.sending,true);assert.equal(c.messages.length,0);
 next.resolve({success:true,message:message('new',{message:'new draft'})});await second;assert.equal(c.state.sending,false);assert.equal(c.messages.length,1);cleanup();assert.equal(c.mounted.current,false);
});
test('history, polling, focus, reconnect and socket callbacks are scoped, deduplicated and read-only',async()=>{
 const {c}=fixture(),history=[],rooms=[],callbacks={};let joins=0,disconnects=0,joinAck;
 c.deliveryController={current:null};c.webVisibleDeliveryPairs=()=>[];
 c.createWebDirectTextDelivery=()=>({accept(){},dispose(){}});
 c.viewedRecipientRef={current:null};c.createWebViewedRecipient=()=>({accept(){},dispose(){}});
 c.viewedSenderRef={current:null};c.createWebViewedSender=()=>({accept(){},dispose(){}});
 c.viewedConsentRef={current:null};c.viewedScopes=[];c.createWebViewedConsent=()=>({accept:scope=>c.viewedScopes.push(scope),dispose(){}});
 c.rosterRef={current:null};c.createGroupRoster=()=>({accept(){},dispose(){}});
 c.senderController={current:null};c.createWebSenderPresentation=()=>({accept(){},dispose(){}});
 c.openChatSession=(_room,_owner,current)=>({...c.makeSession(),isCurrent:()=>current()&&c.auth,readMessages:()=>{const d=deferred();history.push(d);return d.promise;},readRoom:()=>{const d=deferred();rooms.push(d);return d.promise;}});
 c.io=(_url,options)=>{assert.deepEqual([...options.transports],['websocket','polling']);return {on:(key,fn)=>callbacks[key]=fn,emit:(key,_room,ack)=>{if(key==='join-room'){joins++;joinAck=ack;}},disconnect:()=>disconnects++};};
 const cleanup=effect('const fetchMessages',c)();assert.equal(history.length,1);assert.equal(rooms.length,1);
 callbacks.connect();assert.equal(joins,1);assert.notEqual(c.connected,true);joinAck({success:true});assert.equal(c.connected,true);assert.equal(history.length,1);
 callbacks['new-message'](message('new'));callbacks['new-message'](message('foreign',{room_id:'other'}));history[0].resolve({success:true,messages:[message('old')],hasMore:false,nextCursor:null});await flush();assert.equal(c.messages.length,2);
 c.intervals[0]();c.listeners.focus[0]();c.docListeners.visibilitychange[0]();assert.equal(history.length,2);
 callbacks['new-message'](message('new'));assert.equal(c.messages.length,2);
 rooms[0].resolve({success:true,room:{id:'room',can_edit_photo:true}});await flush();assert.equal(c.room.can_edit_photo,true);
 cleanup();const before=c.events.length;joinAck({success:true});callbacks.disconnect();callbacks.connect_error(Error('old'));callbacks['new-message'](message('late'));c.scroll?.();history.slice(1).forEach(d=>d.resolve({success:true,messages:[message('late')],hasMore:false,nextCursor:null}));await flush();assert.equal(c.events.length,before);assert.equal(disconnects,1);assert.equal(c.sessionRef.current,null);assert.equal(c.events.includes('send'),false);
});
test('web view is keyed by owner, token, room and auth epoch; IME/repeat Enter is not sent',()=>{assert.match(source,/JSON.stringify\(\[chatOwnerKey\(owner\), roomId, authEpoch\]\)/);assert.match(source,/<OwnedChat key=\{scope\}/);assert.match(source,/!e.nativeEvent.isComposing && !e.repeat/);assert.doesNotMatch(source,/api\.upload\(|api\.download\(|Message was not delivered/);assert.match(source,/Nothing will retry automatically/);});
test('file picker returning focus before React effects can still dispatch exactly once',async()=>{
 const {c,pending}=fixture();c.foreground.current={active:false,epoch:1};c.sessionRef.current=null;
 c.openChatSession=(_room,_owner,current)=>({...c.makeSession(),isCurrent:()=>current()&&c.auth});c.acquireSession=handler('acquireSession',c);c.uploadFile=handler('uploadFile',c);
 const select=handler('selectFile',c);select({size:1,name:'document.pdf'});select({size:1,name:'document.pdf'});assert.equal(c.events.filter(x=>x==='upload').length,1);assert.equal(c.foreground.current.active,true);
 pending.resolve({success:true,message:message('saved',{attachment_id:'a'})});await flush();assert.equal(c.messages.length,1);
});
test('file picker change before focus preserves a visible selection and focus never uploads it automatically',()=>{
 const {c}=fixture();c.document.hasFocus=()=>false;c.uploadFile=()=>{throw Error('unexpected upload');};const select=handler('selectFile',c),file={size:1,name:'document.pdf'};select(file);assert.equal(c.selectedFile.file,file);
 effect('const suspend',c)();c.document.hasFocus=()=>true;c.listeners.focus[0]();assert.equal(c.selectedFile.file,file);assert.equal(c.events.includes('upload'),false);
 c.scope=false;select({size:1,name:'other.pdf'});assert.equal(c.selectedFile.file,file);
});
test('foreground lifecycle survives StrictMode effect cleanup and replay',()=>{const {c}=fixture(),setup=effect('const suspend',c),cleanup=setup();cleanup();assert.equal(c.foreground.current.active,false);const second=setup();assert.equal(c.foreground.current.active,true);assert.equal(c.mounted.current,true);second();});

test('pagehide blocks stale UI admission and focus resume until pageshow, without breaking picker focus',()=>{
 const {c}=fixture();c.acquireSession=handler('acquireSession',c);c.openChatSession=(_room,_owner,current)=>({...c.makeSession(),isCurrent:()=>current()&&c.auth});
 const cleanup=effect('const suspend',c)();c.listeners.pagehide[0]();assert.equal(c.pageActive.current,false);assert.equal(c.foreground.current.active,false);
 c.listeners.focus[0]();assert.equal(c.foreground.current.active,false);assert.equal(c.acquireSession(),null);
 c.listeners.pageshow[0]();assert.equal(c.pageActive.current,true);assert.equal(c.foreground.current.active,true);assert.ok(c.acquireSession());cleanup();
});
