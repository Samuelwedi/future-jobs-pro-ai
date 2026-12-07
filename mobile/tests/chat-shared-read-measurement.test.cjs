const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const recipient=require('./helpers/load-viewed-consent.cjs').recipient;
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const row={id:id(10),view_version:id(11),sender_id:id(5),attachment_id:null,message:'hello'};
const rect=[0,0,100,100], inside=[0,2,100,35], clipped=[0,90,100,25];
function fixture() {
  const byId=new Map([[row.id,row]]), interests=[], pending=new Map();
  let clock=0,  listenerMap=new Map(), active=true, enabled=true, keyboardVisible=false, grant=true, interval;
  let timers=0, calls=[];
  const record={
    interrupt:()=>calls.push('interrupt'),
    breakContinuity:()=>calls.push('break'),
    refreshGrant:()=>calls.push('poll'),
    hasGrant:()=>grant,
    sample:pairs=>calls.push(pairs.map(p=>p.id).join(',')),
  };
  const onEvent=(name,fn)=>{listenerMap.set(name,fn);return {remove:()=>listenerMap.delete(name)};};
  const app={currentState:'active',addEventListener:onEvent};
  const rn={AppState:app,Keyboard:{isVisible:()=>keyboardVisible,addListener:onEvent},useWindowDimensions:()=>({width:100,height:100,scale:1})};
  const effects=[];
  const exports={};
  const file=fs.readFileSync(path.join(__dirname,'../src/hooks/useSharedChatReadMeasurements.ts'),'utf8');
  vm.runInNewContext(ts.transpileModule(file,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,{
    exports,performance:{now:()=>clock},
    require:(name)=>{
      if(name==='react')return {useRef:current=>({current}),useLayoutEffect:fn=>effects.push(fn),useEffect:fn=>effects.push(fn)};
      if(name==='react-native')return rn;
      if(name==='../utils/chatViewedRecipient')return recipient;
      throw Error('Unexpected import '+name);
    },
    setInterval(fn,ms){interval={fn,ms};return 1;},clearInterval(){interval=null;},
    setTimeout(fn,ms){pending.set(++timers,fn);return timers;},clearTimeout(key){pending.delete(key);},
  });
  const gate=exports.useSharedChatReadMeasurements({actor:id(1),current:()=>active,enabled:()=>enabled,
    recorder:()=>record,rendered:()=>byId,hints:()=>[]});
  const clean=effects.map(fn=>fn()).filter(Boolean);
  const view=(name)=>({measureInWindow:cb=>interests.push([name,cb])});
  gate.viewport.current=view('list');gate.layout();
  gate.rowRef(row)(view('row'));
  return {gate,view,byId,interests, calls, app,
    next(){clock+=interval.ms;interval.fn();return interests.splice(0);},
    expire(){for(const fn of [...pending.values()])fn();},
    event(name){listenerMap.get(name)?.();},
    enable:value=>enabled=value,setGrant:value=>grant=value, setKeyboard:value=>keyboardVisible=value,
    setOwnerCurrent:value=>active=value,reset(){calls.length=0;},dispose(){clean.forEach(fn=>fn());},
  };
}
function answer(batch,list=rect,bubble=inside) {
 assert.deepEqual(batch.map(([name])=>name),['list','row']);
 batch[0][1](...list);batch[1][1](...bubble);
}
test('stationary mounted rows are freshly measured after blur/focus without a viewability event',()=>{
 const f=fixture();f.reset();
 answer(f.next());assert.deepEqual(f.calls,['poll',row.id]);
 f.app.currentState='background';f.event('change');assert.deepEqual(f.next(),[]);
 f.app.currentState='active';f.event('change');answer(f.next(),rect,clipped);
 assert.deepEqual(f.calls,['poll',row.id,'interrupt','interrupt','poll','']);
 f.dispose();
});
test('scroll, layout, window control and owner changes invalidate a measurement already measuring',()=>{
 for(const invalidate of [f=>f.gate.breakContinuity(),f=>f.gate.layout(),f=>f.event('blur'),f=>f.gate.input(true),f=>f.gate.cover('modal',true),
   f=>f.setKeyboard(true),f=>f.setOwnerCurrent(false),f=>f.enable(false)]) {
   const f=fixture();f.reset();const batch=f.next();invalidate(f);answer(batch);
   assert.ok(!f.calls.includes(row.id));f.dispose();
 }
});
test('expired callbacks cannot create dwell, and retries use new geometry',()=>{
 const f=fixture();f.reset();const stale=f.next();assert.deepEqual(f.next(),[]);f.expire();
 const current=f.next();answer(stale);assert.deepEqual(f.calls,['poll','break']);
 answer(current,rect,clipped);assert.deepEqual(f.calls,['poll','break','']);f.dispose();
});
test('retiring a ref or replacing the exact rendered version suppresses the old measurement',()=>{
 const f=fixture();const measuring=f.next(),next={...row,view_version:id(12)};
 f.byId.set(row.id,next);answer(measuring);assert.ok(!f.calls.includes(row.id));
 assert.deepEqual(f.next(),[]);f.gate.rowRef(next)(f.view('row'));f.gate.rowRef(row)(null);
 answer(f.next());assert.equal(f.calls.at(-1),row.id);f.dispose();
});
test('disabled history or no verified consent does not measure',()=>{
 const f=fixture();f.reset();f.enable(false);assert.deepEqual(f.next(),[]);assert.deepEqual(f.calls,[]);
 f.enable(true);f.setGrant(false);assert.deepEqual(f.next(),[]);assert.deepEqual(f.calls,['poll']);f.dispose();
});
