import type { ViewContext, ViewPair } from './chatViews';

type Row = {id?:unknown;view_version?:unknown;sender_id?:unknown;attachment_id?:unknown;message?:unknown};
type Session = {isCurrent:()=>boolean;directTextDelivery:(scope:ViewContext,rows:readonly ViewPair[],write:boolean,guard:()=>boolean)=>Promise<unknown>};
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const same = (a:ViewContext|null,b:ViewContext|null) => a===b || !!(a&&b&&a.actorId===b.actorId&&a.companyId===b.companyId
  &&a.roomId===b.roomId&&a.membershipInstanceId===b.membershipInstanceId);
function confirmed(data:any,scope:ViewContext,pairs:readonly ViewPair[],write:boolean) {
  const ids = write ? data?.acknowledgedIds : data?.deliveredIds;
  if (data?.success!==true || !same(data.scope,scope) || !Array.isArray(ids)
    || (write ? ids.length!==pairs.length : ids.length>pairs.length)) return null;
  const expected=new Set(pairs.map(row=>row.id));
  return ids.every(id=>expected.delete(id)) ? ids as string[] : null;
}
export function webVisibleDeliveryPairs(root: HTMLElement | null): ViewPair[] {
  if (!root) return [];
  const {top,bottom}=root.getBoundingClientRect();
  if (!(bottom>top)) return [];
  const elements=root.querySelectorAll<HTMLElement>('[data-chat-direct-text]');
  // Message DOM order is chronological and vertical; skip offscreen history.
  let lo=0, hi=elements.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1;
    if (elements[mid].getBoundingClientRect().bottom<=top) lo=mid+1;
    else hi=mid;
  }
  const rows:ViewPair[]=[], seen=new Set<string>();
  for(let i=lo;i<elements.length && rows.length<50;i++) {
    const element=elements[i], bounds=element.getBoundingClientRect();
    if(bounds.top>=bottom) break;
    const {messageId:id,chatDirectText:viewVersion}=element.dataset;
    if(bounds.bottom>top && bounds.height>0 && uuid(id) && uuid(viewVersion) && !seen.has(id)) {
      seen.add(id); rows.push({id,viewVersion});
    }
  }
  return rows;
}

export function createWebDirectTextDelivery(session:Session,
  publish:(matched:ReadonlyMap<string,string>|null)=>void, capability:(active:boolean)=>void, visible:()=>ViewPair[]=()=>[]) {
  let scope:ViewContext|null=null, stopped=false, active=false;
  let queued:{scope:ViewContext;incoming:ViewPair[];outgoing:ViewPair[]}|null=null;
  let senderKey='', scheduled:number|null=null;
  const key=(pairs:readonly ViewPair[])=>pairs.map(p=>p.id+':'+p.viewVersion).join(',');
  const clearSchedule=()=>{ if(scheduled!==null) window.clearTimeout(scheduled); scheduled=null; };
  const acked=new Map<string,string>(), delivered=new Map<string,string>();
  const drain=async()=>{
    if (stopped || active || !queued || !session.isCurrent()) return;
    const job=queued; queued=null; active=true;
    const current=()=>!stopped && scope===job.scope && session.isCurrent();
    try {
      const submit=job.incoming.filter(pair=>acked.get(pair.id)!==pair.viewVersion).slice(-100);
      if (submit.length && current()) {
        try {
          const result=await session.directTextDelivery(job.scope,submit,true,current);
          if (current()&&confirmed(result,job.scope,submit,true)) {
            for (const pair of submit) acked.set(pair.id,pair.viewVersion);
            while(acked.size>1000) acked.delete(acked.keys().next().value!);
          }
        } catch { /* No persistent queue or inferred acknowledgement. */ }
      }
      // Re-evaluate after any receiver write; a new viewport may now have
      // older visible text while the most recent history page is unchanged.
      const visibleRows=current() ? visible().slice(0,50) : [];
      const outgoing=visibleRows.length ? visibleRows : job.outgoing;
      senderKey=key(outgoing);
      if (outgoing.length && current()) {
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
        scope=next ? {...next} : null; queued=null; acked.clear(); delivered.clear(); publish(null); capability(Boolean(next));
      }
      if(!scope) return;
      const incoming:ViewPair[]=[],outgoing:ViewPair[]=[];
      for(const row of rows) {
        // This does not confirm downloading an attachment or viewing the text.
        if(row.attachment_id!==null || typeof row.message!=='string' || !row.message.trim()
          || !uuid(row.id) || !uuid(row.view_version) || !uuid(row.sender_id)) continue;
        (row.sender_id===scope.actorId ? outgoing : incoming).push({id:row.id,viewVersion:row.view_version});
      }
      // Keep the full accepted page; cap writes only after skipping exact versions already acked.
      queued={scope,incoming,outgoing:outgoing.slice(-50)};
      void drain();
    },
    schedule() {
      if (!scope || stopped || scheduled!==null || !session.isCurrent()) return;
      scheduled=window.setTimeout(() => {
        scheduled=null;
        if (!scope || stopped || !session.isCurrent() || queued) return;
        const rows=visible().slice(0,50);
        if (!rows.length || key(rows)===senderKey) return;
        queued={scope,incoming:[],outgoing:rows};
        void drain();
      },150);
    },
    dispose() { stopped=true; scope=null; queued=null; clearSchedule(); acked.clear(); delivered.clear(); },
  };
}
