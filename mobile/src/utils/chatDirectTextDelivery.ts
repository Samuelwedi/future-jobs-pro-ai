import type { ViewContext, ViewedMessage } from './chatViews';

type Row = {id?:unknown;view_version?:unknown;sender_id?:unknown;attachment_id?:unknown;message?:unknown};
type Session = {isCurrent:()=>boolean;directTextDelivery:(scope:ViewContext,rows:readonly ViewedMessage[],write:boolean,guard:()=>boolean)=>Promise<unknown>};
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const same = (a:ViewContext|null,b:ViewContext|null) => a===b || !!(a&&b&&a.actorId===b.actorId&&a.companyId===b.companyId
  &&a.roomId===b.roomId&&a.membershipInstanceId===b.membershipInstanceId);
function confirmed(data:any,scope:ViewContext,pairs:readonly ViewedMessage[],write:boolean) {
  const ids = write ? data?.acknowledgedIds : data?.deliveredIds;
  if (data?.success!==true || !same(data.scope,scope) || !Array.isArray(ids)
    || (write ? ids.length!==pairs.length : ids.length>pairs.length)) return null;
  const expected=new Set(pairs.map(row=>row.id));
  return ids.every(id=>expected.delete(id)) ? ids as string[] : null;
}
export function mobileVisibleDeliveryPairs(rows: ReadonlyMap<string,Row>, ids: readonly string[], self:string): ViewedMessage[] {
  const result:ViewedMessage[]=[], seen=new Set<string>();
  for (const id of ids) {
    if(result.length>=50) break;
    const row=rows.get(id);
    if (!seen.has(id) && uuid(id) && row?.id===id && row.sender_id===self
      && row.attachment_id===null && typeof row.message==='string' && row.message.trim() && uuid(row.view_version)) {
      seen.add(id);
      result.push({id,viewVersion:row.view_version});
    }
  }
  return result;
}
export function createMobileDirectTextDelivery(session:Session,
  publish:(matched:ReadonlyMap<string,string>|null)=>void, capability:(active:boolean)=>void, visible:()=>ViewedMessage[]=()=>[]) {
  let scope:ViewContext|null=null, stopped=false, active=false, epoch=0;
  let queued:{scope:ViewContext;incoming:ViewedMessage[];outgoing:ViewedMessage[]}|null=null;
  let latestOutgoing: ViewedMessage[]=[];
  let senderKey='', scheduled:ReturnType<typeof setTimeout>|null=null;
  const key=(pairs:readonly ViewedMessage[])=>pairs.map(p=>p.id+':'+p.viewVersion).join(',');
  const clearSchedule=()=>{ if(scheduled!==null) clearTimeout(scheduled); scheduled=null; };
  const selected=(fallback:ViewedMessage[])=>{const rows=visible().slice(0,50);return rows.length ? rows : fallback;};
  const acked=new Map<string,string>(), delivered=new Map<string,string>();
  const drain=async()=>{
    if (stopped || active || !queued || !session.isCurrent()) return;
    const job=queued, requestEpoch=epoch; queued=null; active=true;
    const current=()=>!stopped && epoch===requestEpoch && scope===job.scope && session.isCurrent();
    try {
      // Native has no unconditional history poll. Drain a validated full page
      // in at most two quiet requests; never retry a failure in this job.
      const pending=job.incoming.filter(pair=>acked.get(pair.id)!==pair.viewVersion);
      for (let i=0;i<pending.length && current();i+=100) {
        const submit=pending.slice(i,i+100);
        try {
          const result=await session.directTextDelivery(job.scope,submit,true,current);
          if (!current() || !confirmed(result,job.scope,submit,true)) break;
          for (const pair of submit) acked.set(pair.id,pair.viewVersion);
          while(acked.size>1000) acked.delete(acked.keys().next().value!);
        } catch { break; /* No persistent queue or inferred acknowledgement. */ }
      }
      if (!current()) return;
      const outgoing=selected(job.outgoing);
      senderKey=key(outgoing);
      if (outgoing.length) {
        try {
          const result=await session.directTextDelivery(job.scope,outgoing,false,current);
          if (!current()) return;
          const ids=confirmed(result,job.scope,outgoing,false);
          // A peer membership can change without changing the sender's own
          // scope. Never carry forward positive rows not checked in this read.
          delivered.clear();
          if (ids) {
            const positive=new Set(ids);
            for (const pair of outgoing) if (positive.has(pair.id)) delivered.set(pair.id,pair.viewVersion);
          }
          publish(new Map(delivered));
        } catch { if(current()) { delivered.clear(); publish(null); } }
      } else if (current()) { delivered.clear(); publish(null); }
    } finally { active=false; if(queued) void drain(); }
  };
  return {
    accept(next:ViewContext|null,rows:readonly Row[]=[]) {
      if(stopped || !session.isCurrent()) return;
      if(!same(scope,next)) {
        clearSchedule(); senderKey='';
        epoch++; scope=next ? {...next} : null; queued=null; latestOutgoing=[]; acked.clear(); delivered.clear(); publish(null); capability(Boolean(next));
      }
      if(!scope || rows.length > 200) return;
      const incoming:ViewedMessage[]=[],outgoing:ViewedMessage[]=[];
      for(const row of rows) {
        // This does not confirm downloading an attachment or viewing the text.
        if(row.attachment_id!==null || typeof row.message!=='string' || !row.message.trim()
          || !uuid(row.id) || !uuid(row.view_version) || !uuid(row.sender_id)) continue;
        (row.sender_id===scope.actorId ? outgoing : incoming).push({id:row.id,viewVersion:row.view_version});
      }
      // Keep the full accepted page; cap writes only after skipping exact versions already acked.
      latestOutgoing=outgoing.slice(-50);
      queued={scope,incoming,outgoing:latestOutgoing};
      void drain();
    },
    refreshSenders() {
      if (stopped || active || queued || !scope || !session.isCurrent()) return;
      if (!selected(latestOutgoing).length) return;
      queued={scope,incoming:[],outgoing:latestOutgoing};
      void drain();
    },
    scheduleVisible() {
      if (stopped || scheduled!==null || !scope || !session.isCurrent()) return;
      scheduled=setTimeout(()=>{
        scheduled=null;
        if (stopped || queued || !scope || !session.isCurrent()) return;
        if (key(selected(latestOutgoing))===senderKey) return;
        queued={scope,incoming:[],outgoing:latestOutgoing};
        void drain();
      },150);
    },
    pause() { clearSchedule(); senderKey=''; epoch++; scope=null; queued=null; latestOutgoing=[]; acked.clear(); delivered.clear(); publish(null); capability(false); },
    dispose() { clearSchedule(); epoch++; stopped=true; scope=null; queued=null; latestOutgoing=[]; acked.clear(); delivered.clear(); },
  };
}
