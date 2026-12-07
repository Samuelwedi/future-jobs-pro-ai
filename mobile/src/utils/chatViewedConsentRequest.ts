import type { ViewContext, ViewedMessage } from './chatViews';

type Change = Readonly<{ enabled: boolean; expectedGrantId: string | null }>;
type ConsentInit = {
  method: 'GET' | 'POST'; redirect: 'error'; credentials: 'omit'; headers: Record<string, string>;
  signal: AbortSignal; body?: string;
};
type ConsentResponse = { ok: boolean; status: number; url: string; redirected: boolean;
  headers: { get(name: string): string | null }; json(): Promise<unknown> };
type ConsentFetch = (url: string, init: ConsentInit) => Promise<ConsentResponse>;
const scopeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// Narrow, canonical config and room path grammar. Do not depend on the
// different native/Web URL polyfill normalization rules for admission.
const canonicalAPI = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\/api$/;
const safeRoom = /^[a-zA-Z0-9_-]{1,200}$/;
const unavailable = () => new Error('Read-receipt setting was not confirmed.');

// The caller must pass the explicit expo/fetch implementation, not global React Native
// fetch or Axios. Bind beforeDispatch to the same SecureStore/account guard as chat.
type ScopeOptions = {
  apiBase: string; token: string; scope: ViewContext; owner: { id: string; companyId: string };
  roomId: string; current: () => boolean; beforeDispatch: () => Promise<void>;
  fetch: ConsentFetch; timeoutMs?: number;
};
export function requestMobileViewedConsent(options: ScopeOptions & { change: Change | null }): Promise<unknown> {
  return scopedReadReceiptRequest(options, {kind:'consent',change:options.change});
}
export function requestMobileViewedSender(options: ScopeOptions & { rows: readonly ViewedMessage[] }): Promise<unknown> {
  return scopedReadReceiptRequest(options, {kind:'sender',rows:options.rows});
}
export function requestMobileViewedRecipient(options: ScopeOptions & {grantId:string;rows:readonly ViewedMessage[];write:boolean}): Promise<unknown> {
  return scopedReadReceiptRequest(options, {kind:'recipient',rows:options.rows,grantId:options.grantId,write:options.write});
}
async function scopedReadReceiptRequest(options: ScopeOptions, intent:
  {kind:'consent';change: Change | null} | {kind:'sender';rows:readonly ViewedMessage[]}
  | {kind:'recipient';rows:readonly ViewedMessage[];grantId:string;write:boolean}): Promise<unknown> {
  const { apiBase, token, scope, owner, roomId, current, beforeDispatch, fetch } = options;
  const change = intent.kind==='consent' ? intent.change : null;
  if (!current() || scope.actorId !== owner.id || scope.companyId !== owner.companyId || scope.roomId !== roomId
    || !scopeId.test(owner.id) || !scopeId.test(owner.companyId) || !scopeId.test(scope.membershipInstanceId)
    || !safeRoom.test(roomId) || roomId.startsWith('support-ticket-')
    || !canonicalAPI.test(apiBase) || /\s/.test(apiBase + roomId)
    || !token || /\s/.test(token)
    || (change !== null && (typeof change.enabled !== 'boolean'
      || (change.enabled ? change.expectedGrantId !== null : !change.expectedGrantId || !scopeId.test(change.expectedGrantId))))) {
    throw unavailable();
  }
  let messages: string | undefined;
  let exact:ViewedMessage[]|undefined;
  if (intent.kind!=='consent') {
    if (intent.kind==='recipient' && (typeof intent.grantId!=='string' || intent.grantId.length!==36
      || !scopeId.test(intent.grantId) || typeof intent.write!=='boolean')) throw unavailable();
    const ids = new Set<string>();
    if (!intent.rows.length || intent.rows.length > 50) throw unavailable();
    exact = Array.from(intent.rows, row => {
      if (!row || typeof row.id !== 'string' || typeof row.viewVersion !== 'string'
        || !scopeId.test(row.id) || !scopeId.test(row.viewVersion) || /\s/.test(row.id + row.viewVersion)
        || ids.has(row.id)) throw unavailable();
      ids.add(row.id);
      return {id:row.id,viewVersion:row.viewVersion};
    });
    if (intent.kind==='sender') messages = exact.map(row=>row.id+':'+row.viewVersion).join(',');
  }
  const fields = { expectedActorId: owner.id, expectedCompanyId: owner.companyId, membershipInstanceId: scope.membershipInstanceId };
  const endpoint = intent.kind==='consent' ? 'viewed-consent'
    : intent.kind==='sender' || intent.write ? 'viewed-receipts' : 'viewed-eligibility';
  const path = apiBase + '/chat/room/' + encodeURIComponent(roomId) + '/' + endpoint;
  const body = intent.kind==='recipient' ? JSON.stringify({...fields,grantId:intent.grantId,messages:exact})
    : change ? JSON.stringify({...fields,enabled:change.enabled,expectedGrantId:change.expectedGrantId}) : undefined;
  const url = body!==undefined ? path : path + '?' + Object.entries(messages ? {...fields,messages} : fields)
    .map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stillCurrent = () => { if (controller.signal.aborted || !current()) throw unavailable(); };
  try {
    // End-to-end timeout includes storage and body parsing. A late storage
    // result cannot dispatch after this screen visit has timed out.
    return await Promise.race([
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, options.timeoutMs ?? 6000); }),
      (async () => {
        await beforeDispatch();
        stillCurrent();
        const response = await fetch(url, {
          method: body!==undefined ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', signal: controller.signal,
          headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-store', Accept: 'application/json',
            ...(body!==undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body } : {}),
        });
        stillCurrent();
        if (response.ok !== true || response.status !== 200 || response.redirected !== false || response.url !== url
          || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw unavailable();
        const result = await response.json();
        stillCurrent();
        return result;
      })(),
    ]);
  } catch { throw unavailable(); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
