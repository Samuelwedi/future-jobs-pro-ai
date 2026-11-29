const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const compiled=new Map();
function moduleAt(name,deps){if(!compiled.has(name))compiled.set(name,ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/services',name+'.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText);const c={exports:{},require:key=>{if(!(key in deps))throw Error(key);return deps[key];},console};vm.runInNewContext(compiled.get(name),c);return c.exports;}
function fixture(){
 const storage=new Map(),files=new Map([['file:///recorder/source.m4a',{size:12}]]),server=new Map(),calls=[],events=[];
 const session={token:'token',revision:0,ownerId:'owner',companyId:'company'};
 let online=true,revision=0,hook=async()=>{},writeHook=async()=>{},afterWriteHook=async()=>{},deleteFail=false,requestOverride;
 async function event(name){events.push(name);await hook(name,events.length);}
 const disk={documentDirectory:'file:///documents/',makeDirectoryAsync:async()=>event('mkdir'),getInfoAsync:async uri=>{calls.push(['stat',uri]);const result=files.has(uri)?{exists:true,isDirectory:false,...files.get(uri)}:{exists:false};await event('stat');return result;},copyAsync:async({from,to})=>{calls.push(['copy',from,to]);if(!files.has(from))throw Error('missing source');files.set(to,{...files.get(from)});await event('copy');},deleteAsync:async uri=>{calls.push(['delete',uri]);if(deleteFail)throw Error('cleanup failed');files.delete(uri);await event('delete');}};
 const local={getItem:async key=>{const value=storage.get(key)||null;await event('read');return value;},setItem:async(key,value)=>{await writeHook(key,value);storage.set(key,value);await event('write');await afterWriteHook(key,value);}};
 const api={assertVoiceSession:s=>{if(s.revision!==revision||s.token!=='token')throw Error('Account changed');},requestVoiceReceipt:async(s,key,file)=>{
  calls.push([file?'post':'status',key,file]);
  if(file){const records=JSON.parse(storage.get(`voice-receipts-v1:${JSON.stringify([s.ownerId,s.companyId])}`));const saved=records.find(r=>r.requestKey===key);assert.equal(saved.phase,'submitted');assert.ok(files.has(file.uri));assert.notEqual(file.uri,'file:///recorder/source.m4a');
   server.set(key,{status:200,data:{success:true,requestKey:key,state:'completed',retryAllowed:false,voiceNoteId:'note',audioUrl:'https://example.test/audio',transcript:'',transcriptionStatus:file.mode==='audio-only'?'skipped':'completed',receiptIdentity:{actorId:s.ownerId,companyId:s.companyId,projectId:file.projectId,timeEntryId:file.timeEntryId,mode:file.mode}}});}
  await event(file?'post':'status');if(requestOverride)return requestOverride(s,key,file);
  return server.get(key)||{status:404,data:{state:'missing'}};
 }};
 const f={storage,files,server,calls,events,session,source:'file:///recorder/source.m4a',set online(v){online=v},set revision(v){revision=v},set hook(v){hook=v},set writeHook(v){writeHook=v},set afterWriteHook(v){afterWriteHook=v},set deleteFail(v){deleteFail=v},set request(v){requestOverride=v},reload(){f.store=moduleAt('voiceReceiptStore',{'@react-native-async-storage/async-storage':{default:local},'expo-file-system/legacy':disk});f.service=moduleAt('voiceReceiptUpload',{'expo-file-system/legacy':disk,'./api':{api},'./offlineService':{checkOnlineStatus:async()=>{await event('online');return online;}},'./voiceReceiptStore':f.store});},pending:(project='project',shift=null,owner='owner',company='company')=>f.store.getPendingVoice(owner,company,project,shift),count:type=>calls.filter(x=>x[0]===type).length,start:(mode='audio-only',shift=null,current=()=>true)=>f.service.startVoiceUpload(session,'project',shift,mode,f.source,current),recover:(shift=null,current=()=>true)=>f.service.recoverVoiceUpload(session,'project',shift,current)};f.reload();return f;
}
test('durable copy and submitted marker precede POST; both modes and nullable shifts finish even with empty transcript',async()=>{
 for(const mode of ['audio-only','audio-transcribed'])for(const shift of [null,'shift']){const f=fixture(),result=await f.start(mode,shift);assert.equal(result.state,'completed');assert.equal(result.response.transcript,'');assert.equal(f.count('post'),1);assert.equal(await f.pending('project',shift),undefined);assert.equal(f.files.size,1);assert.ok(f.files.has(f.source));const payload=f.calls.find(c=>c[0]==='post')[2];assert.equal(payload.mode,mode);assert.equal(payload.timeEntryId,shift);assert.equal(payload.name,'voice.m4a');assert.equal(payload.mimeType,'audio/mp4');assert.equal(payload.projectId,'project');assert.ok(f.events.indexOf('write')<f.events.indexOf('post'));}
});
test('offline preparation survives restart and only explicit recovery sends retained original mode/target',async()=>{const f=fixture();f.online=false;assert.equal((await f.start('audio-transcribed','shift')).state,'prepared');assert.equal(f.count('post'),0);f.reload();assert.equal((await f.recover('shift')).state,'prepared');assert.equal(f.count('post'),0);f.online=true;assert.equal((await f.recover('shift')).state,'completed');assert.equal(f.calls.find(c=>c[0]==='post')[2].mode,'audio-transcribed');});
test('lost response restarts status-only even without local file',async()=>{const f=fixture();f.request=async()=>{throw Error('lost response');};assert.equal((await f.start()).state,'pending');const record=await f.pending();assert.equal(record.phase,'submitted');f.files.delete(record.fileUri);f.reload();f.request=undefined;const stats=f.count('stat');assert.equal((await f.recover()).state,'completed');assert.equal(f.count('stat'),stats);assert.equal(f.count('post'),1);assert.equal(f.count('status'),1);});
test('404, 410, 202, server errors and transport errors preserve submitted receipt and never repost',async()=>{
 for(const response of [{status:404,data:{state:'missing'}},{status:410,data:{state:'unavailable'}},{status:202,data:{state:'processing'}},{status:202,data:{state:'uncertain'}},{status:500,data:{}},null]){const f=fixture();f.request=async()=>{if(!response)throw Error('timeout');return response;};assert.equal((await f.start()).state,'pending');f.reload();for(let n=0;n<2;n++)assert.equal((await f.recover()).state,'pending');assert.equal(f.count('post'),1);assert.equal(f.count('status'),2);assert.equal(f.count('delete'),0);assert.ok(await f.pending());}
});
test('every identity and strict acknowledgment field must match before cleanup',async()=>{
 const changes=[['status',201],['success',false],['requestKey','wrong'],['state','processing'],['retryAllowed',true],['voiceNoteId',''],['audioUrl',''],['transcriptionStatus','pending'],...['actorId','companyId','projectId','timeEntryId','mode'].map(k=>['identity:'+k,'other'])];
 for(const mode of ['audio-only','audio-transcribed'])for(const [field,value] of changes){const f=fixture();f.request=async(_s,key)=>{const result=JSON.parse(JSON.stringify(f.server.get(key)));if(field==='status')result.status=value;else if(field.startsWith('identity:'))result.data.receiptIdentity[field.slice(9)]=value;else result.data[field]=value;return result;};assert.equal((await f.start(mode)).state,'pending',field);assert.equal((await f.recover()).state,'pending',field);assert.equal(f.count('post'),1);assert.equal(f.count('delete'),0);assert.ok(await f.pending());}
 for(const mode of ['audio-only','audio-transcribed']){const f=fixture();f.request=async(_s,key)=>{const r=f.server.get(key);return {...r,data:{...r.data,transcriptionStatus:mode==='audio-only'?'completed':'skipped'}};};assert.equal((await f.start(mode)).state,'pending');assert.equal(f.count('delete'),0);}
});
test('submitted-marker write failure prevents POST and preserves prepared copy',async()=>{const f=fixture();f.writeHook=async(_key,value)=>{if(value.includes('submitted'))throw Error('write failed');};await assert.rejects(f.start(),/write failed/);assert.equal(f.count('post'),0);assert.equal((await f.pending()).phase,'prepared');assert.equal(f.files.size,2);});
test('uncertain persistence acknowledgment retains copied audio and recoverable written index',async()=>{
 for(const phase of ['prepared','submitted']){const f=fixture();f.afterWriteHook=async(_key,value)=>{if(value.includes(phase))throw Error('lost disk acknowledgment');};await assert.rejects(f.start(),/lost disk/);assert.equal(f.count('post'),0);const record=await f.pending();assert.equal(record.phase,phase);assert.ok(f.files.has(record.fileUri));assert.equal(f.count('delete'),0);f.afterWriteHook=async()=>{};f.reload();if(phase==='submitted'){assert.equal((await f.recover()).state,'pending');assert.equal(f.count('post'),0);assert.equal(f.count('status'),1);}else assert.equal((await f.recover()).state,'completed');}
 const f=fixture();f.writeHook=async()=>{throw Error('disk failed before write');};await assert.rejects(f.start(),/disk failed/);assert.equal(f.files.size,2);assert.equal(f.count('delete'),0);assert.equal(f.count('post'),0);
});
test('cleanup and final-index write failures retain submitted status-only recovery',async()=>{
 for(const failure of ['delete','write']){const f=fixture();if(failure==='delete')f.deleteFail=true;else f.writeHook=async(_key,value)=>{if(value==='[]')throw Error('cleanup write failed');};await assert.rejects(f.start(),/cleanup/);assert.equal((await f.pending()).phase,'submitted');f.deleteFail=false;f.writeHook=async()=>{};f.reload();assert.equal((await f.recover()).state,'completed');assert.equal(f.count('post'),1);assert.equal(f.count('status'),1);assert.ok(f.files.has(f.source));}
});
test('all successful-flow await boundaries fence auth revision and focus changes',async()=>{
 const baseline=fixture();await baseline.start();const boundaries=baseline.events.length;
 for(const kind of ['account','focus'])for(let at=1;at<=boundaries;at++){const f=fixture();let current=true,hit=false,postsAtChange=0;f.hook=async(_name,n)=>{if(n===at){hit=true;postsAtChange=f.count('post');if(kind==='account')f.revision=1;else current=false;}};await assert.rejects(f.start('audio-only',null,()=>current),/changed/,`${kind} boundary ${at}`);assert.ok(hit);assert.equal(f.count('post'),postsAtChange);assert.ok(f.files.has(f.source));assert.ok(f.calls.filter(c=>c[0]==='delete').every(c=>c[1]!==f.source));}
});
test('status recovery awaits also fence auth revision and focus changes',async()=>{
 for(const kind of ['account','focus'])for(const event of ['read','online','status','delete','write']){const f=fixture();f.request=async()=>{throw Error('lost');};await f.start();f.request=undefined;let current=true,changed=false;f.hook=async name=>{if(name===event&&!changed){changed=true;if(kind==='account')f.revision=1;else current=false;}};await assert.rejects(f.recover(null,()=>current),/changed/);assert.ok(changed);assert.equal(f.count('post'),1);assert.ok(f.files.has(f.source));}
});
test('duplicate flights reject and pending receipt prevents recording replacement',async()=>{const f=fixture();f.request=async()=>({status:202,data:{state:'processing'}});const first=f.start();assert.throws(()=>f.start(),/already being checked/);await first;assert.equal(f.count('post'),1);await assert.rejects(f.start('audio-transcribed'),/Check the saved/);assert.equal(f.count('copy'),1);assert.equal(f.count('post'),1);});
test('owner, company, project, and null/non-null shift are isolated',async()=>{const f=fixture();f.online=false;await f.start();assert.equal(await f.pending('other'),undefined);assert.equal(await f.pending('project','shift'),undefined);assert.equal(await f.pending('project',null,'other'),undefined);assert.equal(await f.pending('project',null,'owner','other'),undefined);await f.start('audio-transcribed','shift');assert.equal((await f.pending('project','shift')).mode,'audio-transcribed');assert.equal((await f.pending()).mode,'audio-only');await assert.rejects(f.service.recoverVoiceUpload(f.session,'other',null,()=>true),/unavailable/);assert.equal(f.count('delete'),0);});
test('corrupt records, duplicate keys/targets, and source or other-account paths cannot be read, overwritten or erased',async()=>{
 for(const mutation of ['json','array','duplicate','target','source','other','mode','metadata']){const f=fixture();f.online=false;await f.start();const [key,raw]=[...f.storage.entries()][0],records=JSON.parse(raw);if(mutation==='duplicate')records.push({...records[0]});if(mutation==='target')records.push({...records[0],requestKey:'voice-another-stable-key',fileUri:records[0].fileUri.replace(records[0].requestKey,'voice-another-stable-key')});if(mutation==='source')records[0].fileUri=f.source;if(mutation==='other')records[0].fileUri=records[0].fileUri.replace('owner','other');if(mutation==='mode')records[0].mode='transcript';if(mutation==='metadata')records[0].fileInfo.name='changed.m4a';const corrupted=mutation==='json'?'{':mutation==='array'?'{}':JSON.stringify(records);f.storage.set(key,corrupted);await assert.rejects(f.recover(),/could not be read/);await assert.rejects(f.start(),/could not be read/);assert.equal(f.storage.get(key),corrupted);assert.equal(f.count('delete'),0);assert.ok(f.files.has(f.source));}
});
test('preparation snapshots caller metadata and rejects invalid files without deleting the source',async()=>{
 const f=fixture(),record={requestKey:'voice-stable-request-key',ownerId:'owner',companyId:'company',projectId:'project',timeEntryId:null,mode:'audio-only',fileInfo:{name:'voice.m4a',mimeType:'audio/mp4'}};const pending=f.store.prepareVoice(record,f.source,()=>{});record.mode='audio-transcribed';record.projectId='other';record.fileInfo.name='changed';const saved=await pending;assert.equal(saved.mode,'audio-only');assert.equal(saved.projectId,'project');assert.equal(saved.fileInfo.name,'voice.m4a');
 for(const info of [{size:0},{size:101*1024*1024},{size:NaN},{size:12,isDirectory:true}]){const g=fixture();g.files.set(g.source,info);await assert.rejects(g.start(),/nonempty recording/);assert.equal(g.count('post'),0);assert.equal(g.files.size,1);assert.ok(g.files.has(g.source));assert.equal(await g.pending(),undefined);}
});
test('prepared recovery refuses missing local file and never marks submitted',async()=>{const f=fixture();f.online=false;await f.start();const saved=await f.pending();f.files.delete(saved.fileUri);f.online=true;f.reload();await assert.rejects(f.recover(),/unavailable or invalid/);assert.equal(f.count('post'),0);assert.equal(f.count('status'),0);assert.equal((await f.pending()).phase,'prepared');});

test('replacement-screen reads wait for an in-progress durable index write',async()=>{
 const f=fixture();f.online=false;let release,entered=false,readFinished=false;
 f.writeHook=async()=>{entered=true;await new Promise(resolve=>release=resolve);};
 const prepare=f.start();while(!entered)await new Promise(resolve=>setImmediate(resolve));
 const read=f.pending().then(record=>{readFinished=true;return record;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(readFinished,false);
 release();assert.equal((await prepare).state,'prepared');assert.equal((await read).phase,'prepared');assert.equal(f.count('post'),0);
});
test('durable preparation callback clears source fallback before ambiguous final cleanup or focus loss',async()=>{
 for(const failure of ['write-acknowledgment','focus']){
  const f=fixture();let sourceRetry=f.source,current=true,prepared=false;
  f.afterWriteHook=async(_key,value)=>{if(value==='[]'){if(failure==='focus')current=false;else throw Error('final write acknowledgment lost');}};
  await assert.rejects(f.service.startVoiceUpload(f.session,'project',null,'audio-only',f.source,()=>current,()=>{prepared=true;sourceRetry=null;}),/changed|acknowledgment/);
  assert.equal(prepared,true);assert.equal(sourceRetry,null);assert.equal(await f.pending(),undefined);assert.equal(f.count('post'),1);assert.ok(f.files.has(f.source));
 }
});

test('explicit local draft never checks connectivity or sends, and survives restart before explicit send',async()=>{
 for(const online of [true,false]){
  const f=fixture(); f.online=online;
  const draft=await f.service.saveVoiceDraft(f.session,'project','shift','audio-transcribed',f.source,()=>true);
  assert.equal(draft.state,'prepared');assert.equal(draft.receipt.phase,'prepared');
  assert.equal(f.count('post'),0);assert.equal(f.count('status'),0);assert.equal(f.events.includes('online'),false);
  f.reload();
  const saved=await f.pending('project','shift');assert.equal(saved.requestKey,draft.receipt.requestKey);
  assert.equal(saved.mode,'audio-transcribed');assert.ok(f.files.has(saved.fileUri));assert.equal(f.count('post'),0);
  f.online=true;assert.equal((await f.recover('shift')).state,'completed');
  assert.equal(f.count('post'),1);assert.equal(f.calls.find(x=>x[0]==='post')[1],saved.requestKey);
 }
});

test('local draft refuses account changes and never sends a duplicate or a different target',async()=>{
 const f=fixture();
 const first=f.service.saveVoiceDraft(f.session,'project',null,'audio-only',f.source,()=>true);
 assert.throws(()=>f.service.saveVoiceDraft(f.session,'project',null,'audio-only',f.source,()=>true),/already being checked/);
 await first;assert.equal(await f.pending('other'),undefined);
 await assert.rejects(f.service.saveVoiceDraft(f.session,'project',null,'audio-only',f.source,()=>true),/Check the saved/);
 f.revision=1;
 assert.throws(()=>f.service.saveVoiceDraft(f.session,'other',null,'audio-only',f.source,()=>true),/Account changed/);
 assert.equal(f.count('post'),0);assert.equal(f.count('copy'),1);
});

test('transcription checks actual staged bytes before submit, then explicit audio-only rekeys locally and sends only on next tap',async()=>{
 const edge=fixture();edge.files.set(edge.source,{size:25_000_000});
 assert.equal((await edge.start('audio-transcribed')).state,'completed');assert.equal(edge.count('post'),1);
 const f=fixture();f.files.set(f.source,{size:12});
 f.hook=async name=>{if(name==='copy'){const copied=f.calls.find(c=>c[0]==='copy');f.files.set(copied[2],{size:25_000_001});}};
 await assert.rejects(f.start('audio-transcribed'),/over 25 MB/);
 f.hook=async()=>{};f.reload();
 const original=await f.pending();assert.equal(original.phase,'prepared');
 await assert.rejects(f.recover(),/over 25 MB/);
 assert.equal(f.count('post'),0);assert.equal(f.count('status'),0);
 const updated=await f.service.keepSavedVoiceAudioOnly(f.session,original,()=>true);
 assert.equal(updated.phase,'prepared');assert.equal(updated.mode,'audio-only');assert.notEqual(updated.requestKey,original.requestKey);
 assert.equal(f.files.get(updated.fileUri).size,25_000_001);
 assert.equal(f.count('post'),0);assert.equal(f.count('status'),0);
 f.reload();assert.equal((await f.recover()).state,'completed');
 assert.equal(f.count('post'),1);assert.equal(f.calls.find(c=>c[0]==='post')[1],updated.requestKey);
});

test('mode conversion cannot operate on submitted receipts, including from a stale prepared screen',async()=>{
 const f=fixture();f.online=false;
 await f.start('audio-transcribed');
 const stale=await f.pending();
 f.online=true;f.request=async()=>{throw Error('ambiguous network');};
 assert.equal((await f.recover()).state,'pending');
 for(const receipt of [stale, await f.pending()]){
  await assert.rejects(f.service.keepSavedVoiceAudioOnly(f.session,receipt,()=>true),/unsent/);
 }
 f.reload();assert.equal((await f.recover()).state,'pending');assert.equal(f.count('post'),1);assert.equal(f.count('status'),1);
});

test('lost local conversion acknowledgement preserves original and replacement without sending',async()=>{
 const f=fixture();f.online=false;await f.start('audio-transcribed');
 const original=await f.pending();
 f.afterWriteHook=async()=>{throw Error('lost conversion ack');};
 await assert.rejects(f.service.keepSavedVoiceAudioOnly(f.session,original,()=>true),/lost conversion ack/);
 f.reload();const current=await f.pending();assert.equal(current.mode,'audio-only');
 assert.ok(f.files.has(current.fileUri));assert.ok(f.files.has(original.fileUri));assert.equal(f.count('post'),0);
});
