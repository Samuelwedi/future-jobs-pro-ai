import type { ViewContext } from './chatViews';

type Change = { enabled:boolean; expectedGrantId:string|null };
export type ConsentState = { kind:'loading'|'saving'|'unavailable' } | { kind:'ready'; enabled:boolean; paused:boolean };
type Session = { isCurrent:()=>boolean; directViewedConsent:(scope:ViewContext,change:Change|null,guard:()=>boolean)=>Promise<unknown> };
const same = (a:ViewContext|null,b:ViewContext|null) => a===b || Boolean(a && b && a.actorId===b.actorId
  && a.companyId===b.companyId && a.roomId===b.roomId && a.membershipInstanceId===b.membershipInstanceId);
const validGrant = (value:unknown): value is string => typeof value==='string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

// Settings only. This controller neither establishes a view nor shares receipts.
export function createMobileViewedConsent(session:Session, publish:(state:ConsentState|null)=>void, eligible:(value:boolean)=>void) {
  let scope:ViewContext|null=null, visit:object|null=null, busy:{write:boolean}|null=null, stopped=false;
  let verified:string|null|undefined;
  let paused=false;
  let modeRevision=0;
  let historySharingAvailable=false;
  const close=()=>{visit=null;busy=null;verified=undefined;publish(null);};
  function request(change:Change|null) {
    if (!scope || !visit || stopped || busy || !session.isCurrent()) return;
    const exact=scope, panel=visit, operation={write:change!==null, modeRevision};
    const current=()=>!stopped && busy===operation && scope===exact && visit===panel && session.isCurrent();
    verified=undefined;
    busy=operation;
    publish({kind:change?'saving':'loading'});
    void (async()=>{
      try {
        const data=await session.directViewedConsent(exact,change,current) as {
          success?:boolean; scope?:ViewContext; grantId?:unknown; enabledAt?:unknown; paused?:unknown;
        };
        if (!current()) return;
        if (operation.write && operation.modeRevision!==modeRevision) return;
        const grant=data?.grantId;
        const wellFormed=grant===null ? data.enabledAt===null : validGrant(grant)
          && typeof data.enabledAt==='string' && Number.isFinite(Date.parse(data.enabledAt));
        if (data?.success!==true || !same(data.scope??null,exact) || !wellFormed || typeof data.paused!=='boolean'
          || (change && (change.enabled !== (grant!==null)))) throw Error('Unconfirmed setting');
        verified=grant as string|null;
        paused=data.paused || !historySharingAvailable;
        publish({kind:'ready',enabled:verified!==null,paused});
      } catch {
        // A transport error may follow a committed change. Only a new read
        // may restore the controls; never send a second mutation automatically.
        if (current() && (!operation.write || operation.modeRevision===modeRevision)) publish({kind:'unavailable'});
      } finally {
        if (busy===operation) {
          const reconcile = operation.write && operation.modeRevision!==modeRevision && current();
          busy=null;
          // A pause can arrive while a user-initiated mutation is already in
          // flight. Recheck using a read only; never replay a mutation.
          if (reconcile) request(null);
        }
      }
    })();
  }
  return {
    accept(next:ViewContext|null, sharingAvailable:boolean) {
      if (stopped) return;
      const modeChanged=sharingAvailable!==historySharingAvailable;
      historySharingAvailable=sharingAvailable;
      if (modeChanged) modeRevision++;
      if (same(scope,next)) {
        if (modeChanged && visit && !busy?.write) {
          busy=null; // retire the old response before checking the current setting
          request(null);
        }
        return;
      }
      close();scope=next;eligible(Boolean(scope));
    },
    open() {if (scope && !visit && !stopped && session.isCurrent()) {visit={};request(null);}},
    close,
    refresh() {request(null);},
    change(enabled:boolean) {
      if (verified===undefined || (enabled && paused) || enabled===(verified!==null)) return;
      request({enabled,expectedGrantId:verified});
    },
    dispose() {stopped=true;scope=null;visit=null;busy=null;verified=undefined;},
  };
}
