import type { ViewContext, ViewedMessage } from './chatViews';

type SenderSession = {isCurrent:()=>boolean;readSharedViewed:(scope:ViewContext,rows:readonly ViewedMessage[],guard:()=>boolean)=>Promise<unknown>};
const same=(a:ViewContext|null,b:ViewContext|null)=>a===b || Boolean(a&&b&&a.actorId===b.actorId
  && a.companyId===b.companyId&&a.roomId===b.roomId&&a.membershipInstanceId===b.membershipInstanceId);
const keyOf=(pairs:readonly ViewedMessage[])=>pairs.map(pair=>pair.id+':'+pair.viewVersion).join(',');

export function createMobileViewedSender(session:SenderSession,publish:(matches:ReadonlyMap<string,string>|null)=>void,
  visible:()=>ViewedMessage[]) {
  let scope:ViewContext|null=null, stopped=false, lastKey='', forceRead=false;
  let viewportKey='', viewportEpoch=0;
  let scheduled:ReturnType<typeof setTimeout>|null=null, expires:ReturnType<typeof setTimeout>|null=null, pending:object|null=null;
  const clearExpiry=()=>{if(expires!==null) clearTimeout(expires);expires=null;};
  const clear=()=>{clearExpiry();publish(null);};
  const retire=()=>{
    if(scheduled!==null) clearTimeout(scheduled);
    scheduled=null;pending=null;lastKey='';viewportKey='';viewportEpoch++;forceRead=false;clear();
  };
  const pairsNow=()=>visible().slice(0,50);
  function schedule(force=false) {
    if(stopped||!scope||!session.isCurrent()) return;
    forceRead ||= force;
    const currentKey=keyOf(pairsNow());
    if(currentKey!==viewportKey) {
      viewportKey=currentKey;viewportEpoch++;lastKey='';forceRead=true;clear();
    }
    if(scheduled!==null) return;
    scheduled=setTimeout(()=>{
      scheduled=null;
      if(stopped||!scope||!session.isCurrent()) return;
      const pairs=pairsNow(), key=keyOf(pairs);
      if(key!==viewportKey) {viewportKey=key;viewportEpoch++;lastKey='';forceRead=true;clear();}
      if(pending) return;
      if(!pairs.length) {lastKey='';forceRead=false;clear();return;}
      if(!forceRead && key===lastKey) return;
      forceRead=false;
      const checkScope=scope, job={}, epoch=viewportEpoch;
      if(key!==lastKey) clear();
      lastKey=key;pending=job;
      const current=()=>!stopped && scope===checkScope && pending===job && viewportEpoch===epoch && session.isCurrent() && keyOf(pairsNow())===key;
      void (async()=>{
        try {
          const data=await session.readSharedViewed(checkScope,pairs,current) as {
            success?:boolean;scope?:ViewContext;viewedIds?:unknown[];
          };
          if(!current()) return;
          const ids=data?.viewedIds;
          const requested=new Map(pairs.map(pair=>[pair.id,pair.viewVersion]));
          const matched=new Map<string,string>();
          if(data?.success!==true || !same(data.scope??null,checkScope) || !Array.isArray(ids)
            || ids.length>requested.size) {clear();return;}
          for(const id of ids) {
            if(typeof id!=='string'||!requested.has(id)||matched.has(id)) {clear();return;}
            matched.set(id,requested.get(id)!);
          }
          // Never carry affirmative rows from another window or unchecked read.
          clearExpiry();publish(matched);
          if(matched.size) expires=setTimeout(clear,12000);
        } catch { if(current()) clear(); }
        finally {
          if(pending===job) {
            pending=null;
            if(keyOf(pairsNow())!==key) {lastKey='';clear();forceRead=true;}
            if(forceRead) schedule();
          }
        }
      })();
    },150);
  }
  return {
    accept(next:ViewContext|null) {
      if(stopped||(next!==null&&!session.isCurrent())) return;
      if(!same(scope,next)) {retire();scope=next?{...next}:null;}
      if(scope) schedule(true);
    },
    schedule:()=>schedule(),
    refresh:()=>schedule(true),
    dispose(){stopped=true;scope=null;retire();},
  };
}
