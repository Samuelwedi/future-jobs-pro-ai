const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
function load(file, modules={}) {
 const input=fs.readFileSync(path.join(__dirname,'../src',file),'utf8');
 const {outputText}=ts.transpileModule(input,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}});
 const exports={};vm.runInNewContext(outputText,{exports,require:key=>modules[key]});return exports;
}
const service=load('services/displayProfile.ts');
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const attachment={ownerId:id(1),companyId:id(2),token:'synthetic',revision:1};
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const reply=(displayName,revision)=>({status:200,data:{success:true,profile:{displayName,revision}}});
const flush=()=>new Promise(setImmediate);

test('native transport validates Unicode, explicit tombstone, changed revision, and stale completion',async()=>{
 assert.equal(service.normalizeDisplayName(' Jose\u0301\u00a0👩🏽‍💻 '),'José 👩🏽‍💻');
 for(const text of ['  ','\u202eAlex','A\nB','a'.repeat(61),'A\ud800'])assert.equal(service.normalizeDisplayName(text),null);
 const sent=[];let current=true;
 const api={sendOwnDisplayProfile:(_session,guard,change)=>{const d=deferred();sent.push({guard,change,...d});return d.promise;}};
 const session=service.openMobileDisplayProfile(api,attachment,()=>current);
 let op=session.read();sent[0].resolve({status:404,data:{code:'DISPLAY_PROFILE_DISABLED'}});assert.equal((await op).kind,'disabled');
 op=session.write('New',id(5));sent[1].resolve(reply('New',id(5)));assert.equal((await op).kind,'unknown');
 op=session.write(null,id(5));sent[2].resolve(reply(null,id(6)));assert.equal((await op).profile.displayName,null);
 op=session.write('New',id(6));current=false;assert.equal(sent[3].guard(),false);sent[3].resolve(reply('New',id(7)));assert.equal((await op).kind,'stale');
 assert.equal((await session.read()).kind,'stale');assert.equal(sent.length,4);
});

function componentFixture(){
 let i,layout,cleanup,auth=true,logout=false;
 const slots=[], requests=[];
 const api={captureSessionGuard:()=>()=>auth,captureAttachmentSession:async()=>attachment,
  sendOwnDisplayProfile:(_attached,guard,change)=>{const d=deferred();requests.push({guard,change,...d});return d.promise;}};
 const react={ useRef(current){return slots[i++]??={current};},useState(value){const slot=slots[i++]??={value};return [slot.value,next=>{slot.value=next;}];},useCallback(fn){return fn;} };
 const navigation={useFocusEffect(fn){if(!cleanup)layout=fn;}};
 const rn={StyleSheet:{create:a=>a},Text:'Text',TextInput:'TextInput',TouchableOpacity:'TouchableOpacity',View:'View'};
 const jsx=(type,props)=>({type,props});
 const component=load('components/DisplayNameProfile.tsx',{react,'@react-navigation/native':navigation,'react-native':rn,
  'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'Fragment'},'../services/api':{api},'../services/displayProfile':service,
  '../context/LanguageContext':{useLang:()=>({t:key=>key})}}).default;
 const f={requests, render(){i=0;const result=component({ownerId:attachment.ownerId,companyId:attachment.companyId,isLogoutPending:()=>logout});if(layout){cleanup=layout();layout=null;}return result;},
   blur(){cleanup?.();},logout(){logout=true;auth=false;}};
 function find(node,predicate){
  if(Array.isArray(node)){for(const n of node){const match=find(n,predicate);if(match)return match;}return;}
  if(!node?.props)return;if(predicate(node))return node.props;return find(node.props.children,predicate);
 }
 f.input=()=>find(f.render(),n=>n.type==='TextInput');
 f.button=text=>find(f.render(),n=>n.type==='TouchableOpacity'&&n.props.children.props.children===text);
 f.status=()=>find(f.render(),n=>n.props.accessibilityLiveRegion==='polite')?.children;
 f.render();return f;
}

test('actual mobile editor treats an uncertain save as read-back only, locks double taps and explicitly clears',async()=>{
 const f=componentFixture();await flush();assert.equal(f.render(),null);
 f.requests[0].resolve(reply(null,null));await flush();
 f.input().onChangeText('My alias');const control=f.button('Save display name');
 control.onPress();control.onPress();assert.equal(f.requests.length,2);
 f.requests[1].reject(Error('lost response'));await flush();assert.match(f.status(),/not confirmed/);
 assert.equal(f.input().editable,false);f.button('Check current name').onPress();assert.equal(f.requests[2].change,undefined);
 f.requests[2].resolve(reply('My alias',id(5)));await flush();assert.match(f.status(),/matches your change/);
 f.button('Use profile name').onPress();assert.equal(f.requests[3].change.displayName,null);
 f.requests[3].resolve(reply(null,id(6)));await flush();assert.equal(f.input().value,'');
});

test('conflict preserves draft; read-back does not write; blur and logout fence late replies',async()=>{
 const f=componentFixture();await flush();f.requests[0].resolve(reply('Before',id(4)));await flush();
 f.input().onChangeText('My draft');f.button('Save display name').onPress();
 f.requests[1].resolve({status:409,data:{code:'DISPLAY_PROFILE_STALE'}});await flush();
 f.button('Check current name').onPress();f.requests[2].resolve(reply('Other device',id(5)));await flush();
 assert.equal(f.input().value,'My draft');assert.equal(f.requests.length,3);
 f.button('Save display name').onPress();assert.equal(f.requests[3].change.expectedRevision,id(5));
 f.blur();f.logout();assert.equal(f.requests[3].guard(),false);
 f.requests[3].resolve(reply('My draft',id(6)));await flush();assert.equal(f.render(),null);
});

test('profile mounts editor without replacing the legal field and new controls have ES/FR copy',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/screens/ProfileScreen.tsx'),'utf8');
 assert.match(source,/<DisplayNameProfile key=\{owner\}/);assert.match(source,/api.put\('\/users\/profile',/);
 const {screenCopy}=load('services/screenTranslations.ts');
 for(const key of ['Display name','Save display name','Use profile name','Check current name','Current display name: {name}'])assert.equal(screenCopy[key]?.length,2);
});
