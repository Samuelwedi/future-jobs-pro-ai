const {test}=require('node:test'),assert=require('node:assert/strict');
const ts=require('typescript'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function load(file,imports={},globals={}) {
 const input=fs.readFileSync(path.join(__dirname,'../src',file),'utf8'),exports={};
 vm.runInNewContext(ts.transpileModule(input,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
   {exports,URL,URLSearchParams,AbortController,require:key=>imports[key],...globals});
 return exports;
}
const utils=load('services/shellIdentity.ts');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const user={id:id(5),companyId:id(8),role:'manager',firstName:'Legal',lastName:'Name',profilePic:'https://example.test/photo'};
const other={...user,id:id(6),companyId:id(9),firstName:'Other',lastName:'Person',profilePic:null};
const tick=()=>new Promise(setImmediate);
function fixture() {
 let data=user,credential='synthetic-a',revision=1,pathname='/dashboard',i=0,cleanup,effect,previous;
 const calls=[],slots=[];
 const localStorage={getItem:key=>key==='user'?JSON.stringify(data):key==='token'?credential:null};
 const browserEvents=new Map(),documentEvents=new Map();
 const events=(registry)=>({addEventListener:(name,fn)=>registry.set(name,fn),removeEventListener:(name,fn)=>{if(registry.get(name)===fn)registry.delete(name);}});
 const window={...events(browserEvents),Event,dispatchEvent:(e)=>browserEvents.get(e.type)?.(e),setTimeout:()=>1,clearTimeout(){}};
 const document={...events(documentEvents),visibilityState:'visible'};
 const auth={captureAuthSession(){const generation=revision;return {isCurrent:()=>generation===revision};}};
 const scope={readChatOwner:()=>data&&credential?{id:data.id,companyId:data.companyId,role:data.role,token:credential}:null,chatOwnerKey:o=>JSON.stringify(o)};
 const display=load('services/displayProfile.ts',{'./authSession':auth,'./chatSession':scope,'./api':{API_BASE:'https://app.example.test'}},{
   window,fetch:(url,init)=>new Promise(resolve=>calls.push({url,init,resolve})),
 });
 const react={useState(value){const x=slots[i++]??={value};return [x.value,next=>{x.value=typeof next==='function'?next(x.value):next;}];},
   useEffect(fn,[dep]){if(dep!==previous){effect=fn;previous=dep;}}};
 const {useOwnShellIdentity}=load('hooks/useOwnShellIdentity.ts',{react,'../services/authSession':auth,'../services/chatSession':scope,
   '../services/displayProfile':display,'../services/shellIdentity':utils},{window,document,localStorage});
 const f={calls,
  show(){i=0;const shown=useOwnShellIdentity(pathname);if(effect){cleanup?.();cleanup=effect();effect=undefined;}return shown;},
  auth(next,token){data=next;credential=token;revision++;window.dispatchEvent(new Event('auth-session-changed'));},
  photo(uri){data={...data,profilePic:uri};window.dispatchEvent(new Event('auth-user-updated'));},
  switchPath(next){pathname=next;f.show();},
  state(value){document.visibilityState=value;documentEvents.get('visibilitychange')?.();},
  signal:display.refreshOwnDisplayNameElsewhere,stop(){cleanup?.();},
  reply(index,name,status=200){calls[index].resolve({status,ok:status===200,json:async()=>({success:status===200,profile:{displayName:name,revision:id(50)}})});},
 };
 f.show();return f;
}
test('own web identity uses scoped GET for alias and canonical auth photo, never editing legal data',async()=>{
 const f=fixture();const [read]=f.calls;
 assert.equal(read.init.method,'GET');assert.equal(read.init.redirect,'error');
 assert.match(read.url,/expectedActorId=/);assert.match(read.url,/expectedCompanyId=/);
 f.reply(0,'Public Alias');await tick();assert.equal(f.show().name,'Public Alias');
 assert.equal(f.show().avatar,user.profilePic);assert.equal(f.show().initials,'PA');
 f.photo('https://example.test/new-profile');assert.equal(f.show().avatar,'https://example.test/new-profile');assert.equal(f.calls.length,1);
 f.signal();assert.equal(f.calls.length,2);f.reply(1,'Saved Name');await tick();assert.equal(f.show().name,'Saved Name');
 f.signal();f.reply(2,null);await tick();assert.equal(f.show().name,'Legal Name');f.stop();
});
test('route, same identity relogin, tab background and cross-company switches retire in-flight results',async()=>{
 const f=fixture();f.switchPath('/settings');
 f.auth(other,'synthetic-b');f.auth(user,'synthetic-a');f.state('hidden');
 f.reply(0,'Initial stale');f.reply(1,'Previous route');f.reply(2,'Other stale');f.reply(3,'Previous window');
 await tick();assert.equal(f.show().name,'Legal Name');
 f.state('visible');f.reply(4,'Current');await tick();assert.equal(f.show().name,'Current');
 f.auth(other,'synthetic-b');assert.equal(f.show().name,'Other Person');assert.equal(f.show().avatar,undefined);
 f.reply(5,null,404);await tick();assert.equal(f.show().name,'Other Person');
 f.auth(null,null);assert.equal(f.show().name,'');assert.equal(f.show().avatar,undefined);f.stop();
});
test('web shell consumes exact presentation without changing permissions or legal profile operations',()=>{
 const src=fs.readFileSync(path.join(__dirname,'../src/components/Layout.tsx'),'utf8');
 assert.match(src,/useOwnShellIdentity\(location.pathname\)/);assert.match(src,/Avatar src=\{identity.avatar\}/);
 assert.match(src,/Profile<\/Typography>[\s\S]{0,150}identity.name/);
 assert.match(src,/const canManage=.*user\?\.role/);
 for(const profilePic of ['/a','https://u:p@example.test/p','https://x.test/p#hash','data:image/png;base64,aaa','http://example.test/photo']){
  assert.equal(utils.shellIdentity({...user,profilePic},'Nick').avatar,undefined);
 }
});
