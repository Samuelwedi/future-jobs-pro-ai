import type { ViewContext, ViewedMessage } from './chatViews';

type Row = { id?: unknown; view_version?: unknown; sender_id?: unknown; attachment_id?: unknown; message?: unknown };
type Rect = { x: number; y: number; width: number; height: number };
type Sample = { pair: ViewedMessage; rect: Rect };
type Session = {
  isCurrent(): boolean;
  directViewedConsent(scope: ViewContext, change: null, current: () => boolean): Promise<unknown>;
  sharedViewedRecipient(scope: ViewContext, grant: string, rows: readonly ViewedMessage[], write: boolean,
    current: () => boolean): Promise<unknown>;
};
const uuid = (value: unknown): value is string => typeof value === 'string' && value.length === 36
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const same = (a: ViewContext | null, b: ViewContext | null) => a === b || Boolean(a && b
  && a.actorId === b.actorId && a.companyId === b.companyId && a.roomId === b.roomId
  && a.membershipInstanceId === b.membershipInstanceId);
const keyOf = (pair: ViewedMessage) => pair.id + ':' + pair.viewVersion;
const maxSampleGap = 220;

const grantTtl = 10000;
const maxRemembered = 1000;
const validRect = (rect: Rect) => [rect.x,rect.y,rect.width,rect.height,rect.x+rect.width,rect.y+rect.height].every(Number.isFinite)
  && rect.width >= 2 && rect.height >= 2;

// Receives fresh native measurements only, not callbacks that merely say a
// FlatList key is viewable. The caller supplies the current visible window and
// clip (including keyboard/modal handling) in the same coordinate system.
export function mobileSharedViewedPairs(rows: readonly Sample[], viewport: Rect, window: Rect): ViewedMessage[] {
  if (!validRect(viewport) || !validRect(window)) return [];
  const left=Math.max(viewport.x,window.x), top=Math.max(viewport.y,window.y);
  const right=Math.min(viewport.x+viewport.width,window.x+window.width);
  const bottom=Math.min(viewport.y+viewport.height,window.y+window.height);
  const result: ViewedMessage[] = [], seen = new Set<string>();
  for (const {pair,rect} of rows) {
    if (result.length===50) break;
    if (!uuid(pair.id) || !uuid(pair.viewVersion) || seen.has(pair.id) || !validRect(rect)
      || rect.x<left || rect.y<top || rect.x+rect.width>right || rect.y+rect.height>bottom) continue;
    seen.add(pair.id); result.push({id:pair.id,viewVersion:pair.viewVersion});
  }
  return result;
}

export function createMobileViewedRecipient(session: Session, clock: () => number, foreground: () => boolean, measurementBudget = 0,
  stillRendered: (pair:ViewedMessage) => boolean = () => true) {
  const dwellMs = 1000 + Math.max(0,measurementBudget);
  let scope: ViewContext | null = null, grant: string | null = null, disposed=false;
  let epoch=0, highest=-1, sampled=-1, grantAt=-1, retryAt=-1;
  let job: object | null = null, consentJob: object | null = null, overflow=false;
  const accepted=new Map<string,string>(), starts=new Map<string,number>();
  const attempted=new Set<string>(), omitted=new Set<string>();
  const allowed=()=>!disposed && !!scope && session.isCurrent() && foreground();
  const resetSample=()=>{epoch++;sampled=-1;starts.clear();job=null;};
  const clearGrant=()=>{grant=null;grantAt=-1;retryAt=-1;consentJob=null;omitted.clear();resetSample();};
  const readClock=()=>{
    let t:number;
    try { t=clock(); } catch { t=NaN; }
    if (!Number.isFinite(t) || t<0 || t<highest) {resetSample();return null;}
    highest=t;
    return t;
  };
  function refreshGrant() {
    if (!scope || !allowed() || consentJob) return;
    const requestScope=scope, check={};
    consentJob=check;
    const current=()=>allowed()&&scope===requestScope&&consentJob===check;
    void (async()=>{
      try {
        const state=await session.directViewedConsent(requestScope,null,current) as {
          success?:boolean;scope?:ViewContext;grantId?:unknown;paused?:unknown;enabledAt?:unknown;
        };
        if (!current()) return;
        const now=readClock();
        if (now===null) {clearGrant();return;}
        const next=state?.success===true&&same(state.scope??null,requestScope)&&state.paused===false
          &&uuid(state.grantId)&&typeof state.enabledAt==='string'&&Number.isFinite(Date.parse(state.enabledAt))
          ? state.grantId : null;
        if (!next || next!==grant || grantAt<0 || now-grantAt>grantTtl) {resetSample();omitted.clear();}
        grant=next;grantAt=next?now:-1;
      } catch { if (current()) clearGrant(); }
      finally { if (consentJob===check) consentJob=null; }
    })();
  }
  function send(pairs: ViewedMessage[], decisionTime: number) {
    if (!scope || !grant || job || overflow) return;
    const requestScope=scope, exactGrant=grant, token={}, revision=epoch;
    job=token;
    const stillCurrent=(rows: readonly ViewedMessage[])=>{
      if (!allowed() || scope!==requestScope || grant!==exactGrant || job!==token || epoch!==revision) return false;
      const now=readClock();
      return now!==null && now-grantAt<=grantTtl && sampled>=decisionTime && now-sampled<=maxSampleGap
        && rows.every(pair=>stillRendered(pair) && accepted.get(pair.id)===pair.viewVersion
          && (starts.get(keyOf(pair))??Infinity)<=decisionTime-dwellMs);
    };
    const current=()=>stillCurrent(pairs);
    void (async()=>{
      try {
        const response=await session.sharedViewedRecipient(requestScope,exactGrant,pairs,false,current) as {
          success?:boolean;scope?:ViewContext;eligibleIds?:unknown[];
        };
        if (!current()) return;
        const ids=response?.eligibleIds, asked=new Set(pairs.map(pair=>pair.id)), positive=new Set<string>();
        if (response?.success!==true || !same(response.scope??null,requestScope) || !Array.isArray(ids) || ids.length>asked.size)
          throw Error('Invalid eligibility result');
        for (const id of ids) {
          if (typeof id!=='string' || !asked.has(id) || positive.has(id)) throw Error('Invalid eligible message');
          positive.add(id);
        }
        const exact=pairs.filter(pair=>positive.has(pair.id));
        const rejected=pairs.filter(pair=>!positive.has(pair.id));
        if (omitted.size+rejected.length>maxRemembered) {overflow=true;return;}
        for (const pair of rejected) omitted.add(keyOf(pair));
        if (!exact.length || !current()) return;
        if (attempted.size+exact.length>maxRemembered) {overflow=true;return;}
        // Never replay a write after an ambiguous completion in this visit.
        for (const pair of exact) attempted.add(exactGrant+':'+keyOf(pair));
        await session.sharedViewedRecipient(requestScope,exactGrant,exact,true,current);
      } catch {
        if (current()) {retryAt=highest+1000;resetSample();}
      } finally {if (job===token) job=null;}
    })();
  }
  return {
    accept(next: ViewContext | null, rows: readonly Row[] = [], eager = true) {
      if (disposed) return;
      if (!same(scope,next)) {accepted.clear();clearGrant();scope=next?{...next}:null;}
      if (!scope || !session.isCurrent()) return;
      for (const row of rows) if (uuid(row.id)) {
        if (row.attachment_id===null&&typeof row.message==='string'&&row.message.trim()&&uuid(row.view_version)
          && uuid(row.sender_id)&&row.sender_id!==scope.actorId) accepted.set(row.id,row.view_version);
        else accepted.delete(row.id);
      }
      while (accepted.size>maxRemembered) accepted.delete(accepted.keys().next().value!);
      // Old-version or removed rows cannot retain dwell in place.
      for (const key of starts.keys()) {
        const [id,version]=key.split(':');
        if (accepted.get(id)!==version) starts.delete(key);
      }
      if (eager) refreshGrant();
    },
    sample(pairs: readonly ViewedMessage[]) {
      if (!allowed() || !grant || overflow) {resetSample();return;}
      const t=readClock();
      if (t===null) return;
      if (t-grantAt>grantTtl) {clearGrant();refreshGrant();return;}
      if (sampled>=0 && t-sampled>maxSampleGap) resetSample();
      sampled=t;
      const keys=new Set<string>(), admitted:ViewedMessage[]=[];
      for (const pair of pairs) {
        if (keys.size>=50) break;
        const key=keyOf(pair);
        if (!stillRendered(pair) || accepted.get(pair.id)!==pair.viewVersion || keys.has(key)) continue;
        keys.add(key); admitted.push({id:pair.id,viewVersion:pair.viewVersion});
      }
      for (const key of starts.keys()) if (!keys.has(key)) starts.delete(key);
      for (const key of keys) if (!starts.has(key)) starts.set(key,t);
      if (!job && t>=retryAt) {
        const exact=admitted.filter(pair=>t-(starts.get(keyOf(pair))??t)>=dwellMs
          && !attempted.has(grant+':'+keyOf(pair)) && !omitted.has(keyOf(pair)));
        if (exact.length) send(exact,t);
      }
    },
    breakContinuity:resetSample,
    interrupt:clearGrant,
    refreshGrant,
    hasGrant:()=>grant!==null,
    dispose(){disposed=true;scope=null;clearGrant();accepted.clear();attempted.clear();},
  };
}
