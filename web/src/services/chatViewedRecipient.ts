import type { ViewContext, ViewPair } from './chatViews';

type Message = {id?:unknown;view_version?:unknown;sender_id?:unknown;attachment_id?:unknown;message?:unknown};
type Session = {
  isCurrent:()=>boolean;
  directViewedConsent:(scope:ViewContext,change:null,guard:()=>boolean)=>Promise<unknown>;
  sharedViewedRecipient:(scope:ViewContext,grantId:string,pairs:readonly ViewPair[],write:boolean,guard:()=>boolean)=>Promise<unknown>;
};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const same=(a:ViewContext|null,b:ViewContext|null)=>a===b||Boolean(a&&b&&a.actorId===b.actorId
  && a.companyId===b.companyId&&a.roomId===b.roomId&&a.membershipInstanceId===b.membershipInstanceId);
const keyOf=({id,viewVersion}:ViewPair)=>id+':'+viewVersion;

export function webVisibleViewedPairs(root:HTMLElement|null):ViewPair[] {
  if(!root||document.visibilityState!=='visible'||!document.hasFocus())return [];
  const r=root.getBoundingClientRect(), vv=window.visualViewport;
  const x1=Math.max(r.left,vv?.offsetLeft??0), y1=Math.max(r.top,vv?.offsetTop??0);
  const x2=Math.min(r.right,vv?vv.offsetLeft+vv.width:window.innerWidth);
  const y2=Math.min(r.bottom,vv?vv.offsetTop+vv.height:window.innerHeight);
  if(!(x2>x1&&y2>y1))return [];
  const elements=root.querySelectorAll<HTMLElement>('[data-chat-shared-viewed-version]');
  let lo=0,hi=elements.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(elements[mid].getBoundingClientRect().bottom<=y1)lo=mid+1;else hi=mid;}
  const pairs:ViewPair[]=[];
  for(let i=lo;i<elements.length&&pairs.length<50;i++){
    const el=elements[i], b=el.getBoundingClientRect();
    if(b.top>=y2)break;
    if(b.width<2||b.height<2||b.left<x1||b.right>x2||b.top<y1||b.bottom>y2)continue;
    const {chatSharedViewedId:id,chatSharedViewedVersion:viewVersion}=el.dataset;
    if(!uuid(id)||!uuid(viewVersion))continue;
    // Reject covered bubbles, including a drawer or modal in front of chat.
    // Hit-test inside the rounded corners of the message bubble.
    const dx=b.width/5, dy=b.height/5;
    const points=[[b.left+dx,b.top+dy],[b.right-dx,b.top+dy],[b.left+dx,b.bottom-dy],
      [b.right-dx,b.bottom-dy],[(b.left+b.right)/2,(b.top+b.bottom)/2]];
    if(points.every(([x,y])=>el.contains(document.elementFromPoint(x,y))))pairs.push({id,viewVersion});
  }
  return pairs;
}

export function createWebViewedRecipient(session:Session,visible:()=>ViewPair[],active:()=>boolean) {
  let scope:ViewContext|null=null, grantId:string|null=null, stopped=false, consentPending:object|null=null;
  let job:object|null=null, visibilityEpoch=0, frame:number|null=null,lastFrame=0,lastSample=0;
  let grantChecked=0, retryAfter=0;
  const accepted=new Map<string,string>(), started=new Map<string,number>(), attempted=new Set<string>(), omitted=new Set<string>();
  const allowed=()=>!stopped&&Boolean(scope)&&session.isCurrent()&&active();
  const resetDwell=()=>{visibilityEpoch++;started.clear();lastFrame=0;lastSample=0;};
  const clearGrant=()=>{grantId=null;grantChecked=0;retryAfter=0;consentPending=null;job=null;resetDwell();};
  const clearScope=()=>{clearGrant();accepted.clear();omitted.clear();};
  const pairsNow=()=>visible().filter(p=>accepted.get(p.id)===p.viewVersion).slice(0,50);

  function checkConsent(){
    if(!allowed()||!scope||consentPending)return;
    const s=scope, check={};consentPending=check;
    const current=()=>allowed()&&scope===s&&consentPending===check;
    void (async()=>{
      try{
        const data=await session.directViewedConsent(s,null,current) as {success?:boolean;scope?:ViewContext;grantId?:unknown;enabledAt?:unknown;paused?:unknown};
        if(!current())return;
        const exact=data?.success===true&&same(data.scope??null,s)&&data.paused===false
          && uuid(data.grantId)&&typeof data.enabledAt==='string'&&Number.isFinite(Date.parse(data.enabledAt))?data.grantId:null;
        if(exact!==grantId){job=null;resetDwell();omitted.clear();}
        grantId=exact;grantChecked=exact?performance.now():0;
        ensureFrame();
      }catch{if(current())clearGrant();}
      finally{if(consentPending===check)consentPending=null;}
    })();
  }
  function send(pairs:ViewPair[], time:number){
    if(!scope||!grantId||job)return;
    const s=scope,g=grantId, token={}, epoch=visibilityEpoch;job=token;
    const valid=()=>allowed()&&scope===s&&grantId===g&&job===token&&visibilityEpoch===epoch
      && performance.now()-grantChecked<=10000;
    const stillVisible=()=>new Set(pairsNow().filter(p=>time-(started.get(keyOf(p))??Infinity)>=1000).map(keyOf));
    const current=()=>{if(!valid())return false;const keys=stillVisible();return pairs.every(p=>keys.has(keyOf(p)));};
    void (async()=>{
      try {
        const data=await session.sharedViewedRecipient(s,g,pairs,false,current) as {success?:boolean;scope?:ViewContext;eligibleIds?:unknown[]};
        if(!current())return;
        if(data?.success!==true||!same(data.scope??null,s)||!Array.isArray(data.eligibleIds)) throw Error('Unexpected receipt capability');
        const requested=new Set(pairs.map(p=>p.id)), positive=new Set<string>();
        for(const id of data.eligibleIds){
          if(typeof id!=='string'||!requested.has(id)||positive.has(id))throw Error('Unexpected eligible row');
          positive.add(id);
        }
        const exact=pairs.filter(p=>positive.has(p.id));
        for(const p of pairs)if(!positive.has(p.id)&&omitted.size<1000)omitted.add(keyOf(p));
        if(!exact.length||!current()||attempted.size+exact.length>1000)return;
        // Do not replay an uncertain write in this room visit.
        exact.forEach(p=>attempted.add(g+':'+keyOf(p)));
        await session.sharedViewedRecipient(s,g,exact,true,current);
      }catch {if(valid()){retryAfter=performance.now()+1000;resetDwell();}}
      finally {if(job===token)job=null;}
    })();
  }
  function sample(t:number){
    frame=null;
    if(!allowed()||!grantId||t-grantChecked>10000){resetDwell();return;}
    if(lastFrame&&t-lastFrame>250)resetDwell();
    lastFrame=t;
    if(!lastSample||t-lastSample>=85){
      lastSample=t;
      const pairs=pairsNow();
      const keys=new Set(pairs.map(keyOf));
      for(const key of started.keys())if(!keys.has(key))started.delete(key);
      for(const key of keys)if(!started.has(key))started.set(key,t);
      if(!job&&t>=retryAfter&&attempted.size<1000){
        const done=pairs.filter(p=>t-(started.get(keyOf(p))??t)>=1000
          && !attempted.has(grantId+':'+keyOf(p))&&!omitted.has(keyOf(p)));
        if(done.length)send(done,t);
      }
    }
    ensureFrame();
  }
  function ensureFrame(){if(frame===null&&allowed()&&grantId)frame=window.requestAnimationFrame(sample);}
  return {
    accept(next:ViewContext|null,rows:readonly Message[]=[]){
      if(stopped)return;
      if(!same(scope,next)){clearScope();scope=next?{...next}:null;}
      if(!scope)return;
      for(const row of rows)if(uuid(row.id)){
        if(row.attachment_id===null&&typeof row.message==='string'&&row.message.trim()&&uuid(row.view_version)
          && uuid(row.sender_id)&&row.sender_id!==scope.actorId)accepted.set(row.id,row.view_version);
        else accepted.delete(row.id);
      }
      while(accepted.size>1000)accepted.delete(accepted.keys().next().value!);
      checkConsent();ensureFrame();
    },
    interrupt(){clearGrant();},
    breakContinuity(){resetDwell();},
    refresh(){checkConsent();},
    dispose(){stopped=true;scope=null;clearScope();attempted.clear();if(frame!==null)window.cancelAnimationFrame(frame);frame=null;},
  };
}
