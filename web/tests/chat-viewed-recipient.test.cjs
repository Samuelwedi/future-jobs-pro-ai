const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const exportsFixture={};
const id=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const scope={actorId:id(1),companyId:id(2),roomId:'direct',membershipInstanceId:id(3)}, grant=id(4), peer=id(5);
const pair=n=>({id:id(n),viewVersion:id(n+1000)});
const row=(n,fields={})=>({id:id(n),view_version:id(n+1000),sender_id:peer,attachment_id:null,message:'Synthetic text',...fields});
const source=fs.readFileSync(path.join(__dirname,'../src/services/chatViewedRecipient.ts'),'utf8');
const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const tick=()=>new Promise(setImmediate);
function fixture(){
 let now=0,n=0,view=[],active=true;
 const frames=new Map(),consents=[],requests=[],e={};
 const window={requestAnimationFrame:fn=>{frames.set(++n,fn);return n},cancelAnimationFrame:key=>frames.delete(key)};
 vm.runInNewContext(js,{exports:e,window,performance:{now:()=>now}});
 const c=e.createWebViewedRecipient({isCurrent:()=>active,
  directViewedConsent:(scope,change,guard)=>new Promise((resolve,reject)=>consents.push({scope,change,guard,resolve,reject})),
  sharedViewedRecipient:(scope,grantId,pairs,write,guard)=>new Promise((resolve,reject)=>requests.push({scope,grantId,pairs,write,guard,resolve,reject})),
 },()=>view,()=>active);
 function advance(ms){const stop=now+ms;while(now<stop){now=Math.min(stop,now+100);for(const [key,fn] of [...frames]){frames.delete(key);fn(now)}}}
 return {c,consents,requests,visible:(...p)=>{view=p},advance,active:v=>{active=v},
  acceptConsent:(value=grant,paused=false)=>{const call=consents.at(-1);call.resolve({success:true,scope:call.scope,grantId:value,enabledAt:value?new Date(0).toISOString():null,paused});}};
}
function positive(call,ids){call.resolve({success:true,scope:call.scope,eligibleIds:ids});}
test('one full second after current consent and exact accepted non-attachment text, then eligible-only write',async()=>{
 const f=fixture();
 f.visible(pair(10),pair(11),pair(12),pair(13),pair(14));
 f.c.accept(scope,[row(10),row(11),row(12,{sender_id:scope.actorId}),row(13,{attachment_id:id(33)})]);
 f.advance(1000);assert.equal(f.requests.length,0);
 f.acceptConsent();await tick();
 f.advance(1000);assert.equal(f.requests.length,0);
 f.advance(100);assert.equal(f.requests.length,1);assert.equal(f.requests[0].write,false);
 assert.equal(f.requests[0].grantId,grant);
 assert.deepEqual(Array.from(f.requests[0].pairs,p=>p.id),[id(10),id(11)]);
 positive(f.requests[0],[id(11)]);await tick();
 assert.equal(f.requests.length,2);assert.equal(f.requests[1].write,true);
 assert.deepEqual(Array.from(f.requests[1].pairs,p=>p.id),[id(11)]);
 f.requests[1].reject(Error('uncertain'));await tick();
 f.advance(1500);assert.equal(f.requests.length,2);
});
test('scroll/view interruption and a changed version block a pending result even after a same-key return',async()=>{
 const f=fixture();f.visible(pair(10));f.c.accept(scope,[row(10)]);f.acceptConsent();await tick();f.advance(1100);
 const prior=f.requests[0];f.c.breakContinuity();f.advance(300);assert.equal(prior.guard(),false);
 positive(prior,[id(10)]);await tick();assert.equal(f.requests.length,1);
 f.advance(800);assert.equal(f.requests.length,2);
 f.c.accept(scope,[row(10,{view_version:id(2000)})]);assert.equal(f.requests[1].guard(),false);
 positive(f.requests[1],[id(10)]);await tick();assert.equal(f.requests.length,2);
});
test('pause, chooser interruption, and stale grant or unavailable consent never write',async()=>{
 const f=fixture();f.visible(pair(10));f.c.accept(scope,[row(10)]);const old=f.consents[0];f.c.accept(null);
 assert.equal(old.guard(),false);f.acceptConsent();await tick();f.advance(2000);assert.equal(f.requests.length,0);
 f.c.accept(scope,[row(10)]);f.acceptConsent(grant,true);await tick();f.advance(1500);assert.equal(f.requests.length,0);
 f.c.accept(scope,[row(10)]);f.acceptConsent();await tick();f.advance(1100);
 f.c.interrupt();f.active(false);positive(f.requests[0],[id(10)]);await tick();assert.equal(f.requests.length,1);
 f.active(true);f.c.refresh();f.acceptConsent(null);await tick();f.advance(2000);assert.equal(f.requests.length,1);
});
test('geometry excludes clipped or covered bubbles',()=>{
 const e={},r=(left,top,right,bottom)=>({left,top,right,bottom,width:right-left,height:bottom-top});
 const el=(n,bounds)=>({dataset:{chatSharedViewedId:id(n),chatSharedViewedVersion:pair(n).viewVersion},
 getBoundingClientRect:()=>bounds, contains:target=>target?.inside===n});
 const nodes=[el(10,r(4,0,48,12)),el(11,r(4,18,48,33)),el(12,r(4,38,48,50))];
 const root={getBoundingClientRect:()=>r(0,10,60,60),querySelectorAll:()=>nodes};
 const document={visibilityState:'visible',hasFocus:()=>true,elementFromPoint:(_x,y)=>({inside:y<34?999:12})};
 vm.runInNewContext(js,{exports:e,window:{innerWidth:90,innerHeight:80},document});
 assert.deepEqual(Array.from(e.webVisibleViewedPairs(root),p=>p.id),[id(12)]);
 document.visibilityState='hidden';assert.equal(e.webVisibleViewedPairs(root).length,0);
});
