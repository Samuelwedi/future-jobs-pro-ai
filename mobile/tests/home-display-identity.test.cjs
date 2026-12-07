const {test}=require('node:test'),assert=require('node:assert/strict');
const ts=require('typescript'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function load(file,modules={}) {
 const source=fs.readFileSync(path.join(__dirname,'../src',file),'utf8');
 const exports={};
 vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
  {exports,URL,require:key=>modules[key]});
 return exports;
}
const {homeIdentity}=load('utils/homeIdentity.ts'), profile=load('services/displayProfile.ts');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const a={id:id(1),companyId:id(10),role:'employee'}, b={id:id(2),companyId:id(11),role:'manager'};
const tick=()=>new Promise(setImmediate);
const result=(displayName,revision=id(30))=>({status:200,data:{success:true,profile:{displayName,revision}}});

test('Home uses exact alias and canonical avatar as presentation only; defaults preserve initials',()=>{
 const row=Object.freeze({firstName:'Legal',lastName:'Example',profilePic:'https://images.example.test/profile.png'});
 const view=homeIdentity(row,'José 🧰');
 assert.equal(view.name,'José 🧰');assert.equal(view.initials,'J🧰');assert.equal(view.avatar,row.profilePic);
 assert.equal(row.firstName,'Legal');assert.equal(row.lastName,'Example');
 assert.equal(homeIdentity(row,null).name,'Legal');assert.equal(homeIdentity(row,null).initials,'LE');
 for (const profilePic of [null,'https://x.test\\foo','https://user:pass@x.test/logo','http://x.test/','file:///private','https://x.test/#track']) {
   assert.equal(homeIdentity({...row,profilePic},'Alias').avatar,null);
 }
});
function fixture(){
 let slot=0,owner=a,effect,cleanup,vars,revision=1,logout=false,listener;
 const requests=[],seen=[];
 const react={useRef(current){return seen[slot++]??={current};},
  useState(value){const x=seen[slot++]??={value};return [x.value,next=>{x.value=next;}];},
  useCallback(fn,deps){if(!vars||JSON.stringify(deps)!==vars){vars=JSON.stringify(deps);effect=fn;}return fn;}};
 const AppState={currentState:'active',addEventListener(_,fn){listener=fn;return {remove(){if(listener===fn)listener=undefined;}};}};
 const api={
  captureSessionGuard(){const fixed=revision;return()=>fixed===revision;},
  captureAttachmentSession:async(ownerId,companyId)=>({ownerId,companyId}),
  sendOwnDisplayProfile(session,guard,change){return new Promise((resolve,reject)=>requests.push({session,guard,change,resolve,reject}));},
 };
 const {useOwnDisplayName}=load('hooks/useOwnDisplayName.ts',{react,'react-native':{AppState},'@react-navigation/native':{useFocusEffect(){}},
   '../services/api':{api},'../services/displayProfile':profile});
 const f={requests,
  render(){slot=0;const shown=useOwnDisplayName(owner,()=>logout);if(effect){cleanup?.();cleanup=effect();effect=undefined;}return shown;},
  app(state){AppState.currentState=state;listener?.(state);},
  switch(next){owner=next;revision++;f.render();},
  stop(){cleanup?.();},logout(){logout=true;revision++;},
 };
 f.render();return f;
}
test('actual home hook reads only and retires a previous focus, account, and foreground generation',async()=>{
 const f=fixture();await tick();assert.equal(f.requests.length,1);assert.equal(f.requests[0].change,undefined);
 f.requests[0].resolve(result('First'));await tick();assert.equal(f.render().displayName,'First');
 f.render().refreshDisplayName();await tick();assert.equal(f.render().displayName,null);
 f.app('background');assert.equal(f.requests[1].guard(),false);
 f.app('active');await tick();assert.equal(f.requests.length,3);
 f.requests[1].resolve(result('Stale same user'));await tick();assert.equal(f.render().displayName,null);
 f.switch(b);await tick();assert.equal(f.requests[2].guard(),false);
 f.requests[2].resolve(result('Old account'));f.requests[3].resolve(result('Other alias'));await tick();
 assert.equal(f.render().displayName,'Other alias');assert.equal(f.requests[3].session.ownerId,b.id);
 f.switch(a);await tick();assert.equal(f.render().displayName,null);
 f.logout();f.requests[4].resolve(result('After logout'));await tick();assert.equal(f.render().displayName,null);f.stop();
});
test('failed, disabled and explicit cleared name never resurrect an earlier name',async()=>{
 const f=fixture();await tick();f.requests[0].resolve(result('Before'));await tick();
 f.render().refreshDisplayName();await tick();f.requests[1].resolve({status:404,data:{}});await tick();
 assert.equal(f.render().displayName,null);
 f.render().refreshDisplayName();await tick();f.requests[2].resolve(result(null));await tick();
 assert.equal(f.render().displayName,null);f.stop();
});
test('rendered Home wires scoped name to greeting and canonical photo to avatar, not clock state',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/screens/HomeScreen.tsx'),'utf8');
 assert.match(source,/useOwnDisplayName\(user,isLogoutPending\)/);
 assert.match(source,/greeting', \{ firstName: identity\.name \}/);
 assert.match(source,/source=\{\{uri:identity\.avatar\}\}/);
 assert.match(source,/clockBusy\} onPress=\{\(\) => \{ void loadActiveEntry\(\); void refreshLocation\(\); \}\}/);
});
