const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'../src/screens/ProjectHubScreen.tsx'),'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j});return{promise,resolve,reject}};
function harness(){const slots=[],effects=[],calls=[],nav=[];let cursor=0;const state={user:{id:'u',companyId:'c',role:'manager'},revision:0,authenticated:true,writes:0,focused:true,params:{projectId:'p',ownerId:'u',companyId:'c'},project:true,archived:false};
const react={createElement:(type,props,...children)=>({type,props:{...props,children}}),useState(initial){const i=cursor++;if(!slots[i])slots[i]={value:typeof initial==='function'?initial():initial};return[slots[i].value,v=>{state.writes++;slots[i].value=typeof v==='function'?v(slots[i].value):v}]},useRef(value){const i=cursor++;if(!slots[i])slots[i]={current:value};return slots[i]},useMemo(fn,deps){const i=cursor++,old=slots[i];if(!old||deps.some((d,j)=>d!==old.deps[j]))slots[i]={deps,value:fn()};return slots[i].value},useCallback(fn,deps){return react.useMemo(()=>fn,deps)},useEffect(fn,deps){const i=cursor++,old=slots[i];if(!old||deps.some((d,j)=>d!==old.deps[j])){slots[i]={deps,cleanup:old?.cleanup};effects.push(()=>{slots[i].cleanup?.();slots[i].cleanup=fn()})}}};
const api={async getProjectFiles(){return {data:{success:true,attachments:[{id:'only',project_id:'p',company_id:'c',file_name:'Project contract',file_url:'https://fixture.invalid/file'}]},isSessionCurrent:()=>true};},captureSessionGuard(){const n=state.revision,available=state.authenticated;return()=>available&&state.authenticated&&state.revision===n},async readProjectHub(url,owner,current){assert.equal(current(),true);calls.push(url);if(state.read)return state.read(url,owner,current);if(url.startsWith('/projects'))return state.project?{success:true,context:{actorId:'u',companyId:'c',projectId:'p'},project:{id:'p',name:'Authorized project',archived:state.archived}}:{success:false};if(url.startsWith('/voice/'))return{success:true,notes:[{id:'mine',project_id:'p',company_id:'c',user_id:'u',transcript:'My note'},{id:'theirs',project_id:'p',company_id:'c',user_id:'other',transcript:'Other note'}]};if(url.includes('/months'))return{success:true,months:['2026-11']};if(url.startsWith('/reports')){const q=new URL('https://fixture.invalid'+url).searchParams;return{success:true,project:{id:'p'},dateRange:{start:q.get('startDate'),end:q.get('endDate')},summary:{totalHours:8,averageComplianceScore:99,readinessScore:100},workforce:[]}}throw Error(url)}};
const rn={};for(const type of ['ActivityIndicator','ScrollView','Text','TextInput','TouchableOpacity','View'])rn[type]=type;
const helper={exports:{}};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/utils/projectHubDate.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,helper);
const c={exports:{},console,require:n=>{if(n==='react')return{...react,default:react};if(n==='react-native')return rn;if(n==='react-native-safe-area-context')return{useSafeAreaInsets:()=>({top:0,bottom:0})};if(n==='@react-navigation/native')return{useIsFocused:()=>state.focused,useNavigation:()=>({navigate:(...a)=>nav.push(a),goBack(){}}),useRoute:()=>({params:state.params}),useFocusEffect:fn=>react.useEffect(fn,[fn])};if(n.includes('AuthContext'))return{useAuth:()=>({user:state.user,isAuthenticated:true,isLoading:false,isLogoutPending:()=>false})};if(n.includes('LanguageContext'))return{useLang:()=>({t:x=>x})};if(n.includes('/api'))return{api};if(n.includes('projectHubDate'))return helper.exports;if(n.includes('ProjectRosterModal'))return{ProjectRosterModal:'ProjectRosterModal'};if(n.includes('projectFiles'))return{readProjectFiles:r=>r.attachments.map(x=>({id:x.id,name:x.file_name}))};throw Error(n)}};
vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{jsx:ts.JsxEmit.React,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,c);
return{state,calls,nav,render(){cursor=0;return c.exports.default()},async flush(){while(effects.length)effects.shift()();for(let i=0;i<10;i++)await Promise.resolve()}}}
function nodes(tree){if(Array.isArray(tree))return tree.flatMap(nodes);if(!tree||typeof tree!=='object')return[];return[tree,...nodes(tree.props?.children)]}
const text=tree=>nodes(tree).filter(n=>n.type==='Text').flatMap(n=>n.props.children).filter(x=>typeof x!=='object').join(' ');
const button=(tree,label)=>nodes(tree).find(n=>n.type==='TouchableOpacity'&&n.props.accessibilityLabel===label);
async function ready(){const h=harness();h.render();await h.flush();return h}

const tabs=tree=>nodes(tree).filter(n=>n.props.accessibilityRole==='tab');
const tab=(tree,label)=>tabs(tree).find(n=>text(n).trim()===label);
test('real Hub render exposes six selectable named tabs, restricted Team, project-only Files, own Voice',async()=>{
 const h=await ready();const initial=h.render();
 assert.deepEqual(tabs(initial).map(n=>text(n).trim()),['Schedule','Team','Photos','Voice Notes','Files','Hours']);
 await tab(initial,'Team').props.onPress();
 let t=h.render(); assert.equal(tab(t,'Team').props.accessibilityState.selected,true);
 button(t,'Project team').props.onPress();
 assert.ok(nodes(h.render()).find(n=>n.type==='ProjectRosterModal'));
 await tab(h.render(),'Files').props.onPress(); await h.flush(); t=h.render();
 assert.match(text(t),/Project contract/);assert.doesNotMatch(text(t),/fixture.invalid/);
 button(t,'Open project files').props.onPress();assert.equal(h.nav[0][0],'ProjectFiles');
 await tab(t,'Voice Notes').props.onPress();await h.flush();t=h.render();
 assert.match(text(t),/My note/);assert.doesNotMatch(text(t),/Other note/);
 assert.equal(h.calls[0],'/projects/p/hub-overview');
});
test('inactive scoped response, role or archived restrictions and tail responses are fail-closed',async()=>{
 const h=await ready(),held=deferred();
 h.state.read=()=>held.promise;
 const pending=tab(h.render(),'Voice Notes').props.onPress();
 h.state.revision++;
 h.render();
 held.resolve({success:true,notes:[{id:'v',project_id:'p',company_id:'c',user_id:'u',transcript:'Old private transcript'}]});
 await pending;await h.flush();
 assert.doesNotMatch(text(h.render()),/Old private transcript/);
 const work=harness();work.state.archived=true;work.state.user.role='worker';
 work.render();await work.flush();
 await tab(work.render(),'Team').props.onPress();assert.equal(button(work.render(),'Project team'),undefined);
 await tab(work.render(),'Voice Notes').props.onPress();assert.equal(button(work.render(),'Voice Note'),undefined);
 const count=work.calls.length;await tab(work.render(),'Hours').props.onPress();
 assert.equal(work.calls.length,count);
});
