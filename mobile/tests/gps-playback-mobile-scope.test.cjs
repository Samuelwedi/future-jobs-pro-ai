const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = ts.createSourceFile('GPSPlaybackScreen.tsx', fs.readFileSync(require('path').join(__dirname, '../src/screens/GPSPlaybackScreen.tsx'),'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const vars = new Map();
let lifecycle;
function visit(n) {
  if (ts.isVariableDeclaration(n)) vars.set(n.name.getText(source), n);
  if (ts.isCallExpression(n) && n.expression.getText(source) === 'useFocusEffect') lifecycle = n.arguments[0].arguments[0];
  ts.forEachChild(n,visit);
}
visit(source);
const flush = () => new Promise(r=>setImmediate(r));
function fixture() {
  let auth=1, timer=0, cursor=57, speed=1, playing=true, rev=0;
  const timers=new Map(), requests=[];
  const c={scopeRef:{current:null},request:{current:0},playbackInterval:{current:null},focused:true,result:null,
    EMPTY_POINTS:[], scope:null, roster:null, map:null, currentIndex:57, playbackSpeed:1, isPlaying:true,
    speedOptions:[0.5,1,2,4], animateToPoint() {}, useCallback: x=>x,
    Haptics:{impactAsync(){},ImpactFeedbackStyle:{Light:'fixture'}},
    setCurrentIndex(x){cursor=typeof x==='function'?x(cursor):x;},setPlaybackSpeed(v){speed=v;},
    setIsPlaying(x){playing=x;},setMapRegion(x){c.map=x;},setResult(x){c.result=x;},
    setRoster(x){c.roster=x;},setRevision(fn){rev=fn(rev);},setSelectedTimeEntryId(){},initialTimeEntryId:undefined,
    navigation:{goBack(){}},
    setInterval(cb,delay){timers.set(++timer,{cb,delay});return timer;},clearInterval(id){timers.delete(id);},
    api:{captureSessionGuard(){const expected=auth;return ()=>auth===expected;},
      get(path){return new Promise((resolve,reject)=>requests.push({path,resolve,reject}));}},
  };
  const deps=['clearPlaybackTimer','resetSelection','startPlayback','pausePlayback','changeSpeed','leaveTrail'];
  const get=name=>vars.get(name).initializer.getText(source);
  const js=ts.transpileModule(deps.map(n=>'const '+vars.get(n).getText(source)+';').join('\n')+
   `\nresponse=()=>{const view=${get('view')}; return {view,history:${get('history')},points:${get('points')}}};\nstart=${lifecycle.getText(source)};\ntimerActions={startPlayback,pausePlayback,changeSpeed,leaveTrail};`,
   {compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText;
  vm.runInNewContext(js,c);
  for(const key of ['view','points'])Object.defineProperty(c,key,{get(){return c.response()[key];}});
  return {c,requests,timers,...c.timerActions,select({worker='',entry}){c.scopeRef.current=c.scope={selectedTimeEntryId:entry,selectedUserId:worker,revision:rev};},
    start(){return c.start();},history(i,label){requests[i].resolve({history:[label]});requests[i+1].resolve({employees:[]});},
    revoke(){auth++;}, snapshot(){return {speed,cursor,playing};},render(){c.playbackSpeed=speed;c.isPlaying=playing;c.currentIndex=cursor;}}
}
const pointsA=[{latitude:51,longitude:-114},{latitude:51.1,longitude:-114.1}];
const pointsB=[{latitude:-33,longitude:151},{latitude:-33.1,longitude:151.1}];
test('B cannot show A cards or clear B loading in either completion order',async()=>{
  for(const aFirst of [true,false]){
    const f=fixture();f.select({worker:'A'});const cleanup=f.start();f.select({worker:'B'});
    assert.equal(f.c.response().history.length,0);cleanup();f.start();
    if(aFirst){f.history(0,'A');await flush();assert.equal(f.c.response().view,null);}
    f.history(2,'B');await flush();assert.equal(f.c.response().history[0],'B');
    if(!aFirst){f.history(0,'A');await flush();assert.equal(f.c.response().history[0],'B');}
  }
});
test('leaving playing A clears queued ticks; B begins stopped, centered, and 2x uses 500ms',async()=>{
  const f=fixture();f.select({entry:'A'});const stop=f.start();f.requests[0].resolve({trail:{points:pointsA}});await flush();
  f.render();f.startPlayback();f.render();const stale=[...f.timers.values()][0].cb;
  f.changeSpeed();assert.equal(f.snapshot().speed,2);assert.equal(f.timers.size,1);assert.equal([...f.timers.values()][0].delay,500);
  f.leaveTrail();stop();f.select({entry:'B'});f.start();stale();assert.equal(f.timers.size,0);
  assert.equal(f.c.response().view,null);f.requests[1].resolve({trail:{points:pointsB}});await flush();
  assert.equal(f.c.response().points,pointsB);assert.equal(f.c.map.latitude,-33);
  assert.deepEqual(f.snapshot(),{speed:2,cursor:0,playing:false});
});
test('old route success/errors after scope or auth invalidation do not publish; current failure is retryable',async()=>{
  for(const fail of [false,true]){
    const f=fixture();f.select({entry:'A'});const stop=f.start();f.select({entry:'B'});stop();const stopB=f.start();
    if(fail)f.requests[0].reject(Error('old failure'));else f.requests[0].resolve({trail:{points:pointsA}});
    await flush();assert.equal(f.c.response().view,null);
    f.requests[1].reject(Error('current failure'));await flush();assert.equal(f.c.response().view.kind,'error');
    stopB();f.select({entry:'B'});f.start();f.revoke();
    f.requests[2].resolve({trail:{points:pointsB}});await flush();assert.equal(f.c.response().view,null);
  }
});
