import { API_BASE } from './api';
import { captureAuthSession } from './authSession';
import { chatOwnerKey, readChatOwner, type ChatOwner } from './chatSession';

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const ownDisplayNameChanged='own-display-name-changed';
export function refreshOwnDisplayNameElsewhere() {
  // In-memory invalidation only, never dispatch the name, token or revision.
  window.dispatchEvent(new window.Event(ownDisplayNameChanged));
}
export type DisplayProfile = Readonly<{ displayName: string | null; revision: string | null }>;
type Outcome = { kind: 'profile'; profile: DisplayProfile } | { kind: 'unavailable' | 'preview-unavailable' | 'disabled' | 'invalid' | 'conflict' | 'unknown' | 'stale' };

export function normalizeDisplayName(raw: string) {
  if (raw.length > 256 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Cf}]/u.test(raw.replace(/[\u200c\u200d]/g, ''))) return null;
  const value = raw.normalize('NFC').replace(/\p{Zs}+/gu, ' ').trim();
  return /[\p{L}\p{N}\p{S}]/u.test(value) && Array.from(value).length <= 60 ? value : null;
}

function confirmed(data: any): DisplayProfile | null {
  const row = data?.profile;
  if (data?.success !== true || !row || !(row.revision === null || uuid(row.revision))
    || !(row.displayName === null || (row.revision !== null && typeof row.displayName === 'string'
      && normalizeDisplayName(row.displayName) === row.displayName))) return null;
  return { displayName: row.displayName, revision: row.revision };
}

export function openWebDisplayProfile(owner: ChatOwner, mounted: () => boolean) {
  const auth = captureAuthSession();
  const key = chatOwnerKey(owner);
  const current = () => mounted() && auth.isCurrent() && chatOwnerKey(readChatOwner()) === key;
  const scope = { expectedActorId: owner.id, expectedCompanyId: owner.companyId };
  const path = `${API_BASE}/api/users/me/display-profile`;
  const query = new URLSearchParams(scope).toString();
  type Write = { displayName: string | null; expectedRevision: string | null };
  const request = async (change?: Write): Promise<Outcome> => {
    if (!current() || !uuid(owner.id) || !uuid(owner.companyId)) return { kind: 'stale' };
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const url = change ? path : `${path}?${query}`;
      const response = await fetch(url, {
        method: change ? 'PUT' : 'GET', redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { Authorization: `Bearer ${owner.token}`, ...(change ? { 'Content-Type': 'application/json' } : {}) },
        ...(change ? { body: JSON.stringify({ ...scope, ...change }) } : {}),
      });
      if (!current()) return { kind: 'stale' };
      const body = await response.json().catch(() => null);
      if (!current()) return { kind: 'stale' };
      if (!change && response.status === 404) return { kind: 'disabled' };
      if (!change && response.status === 503 && body?.code === 'DISPLAY_PROFILE_UNAVAILABLE') return { kind: 'preview-unavailable' };
      if (change && response.status === 409 && body?.code === 'DISPLAY_PROFILE_STALE') return { kind: 'conflict' };
      if (change && response.status === 400 && body?.code === 'DISPLAY_PROFILE_INVALID') return { kind: 'invalid' };
      const profile = response.ok ? confirmed(body) : null;
      // A changed value must advance its revision. A no-op is not sent by the
      // editor, and a malformed success must never imply the user's save worked.
      if (profile && (!change || (profile.displayName === change.displayName
        && profile.revision !== null && profile.revision !== change.expectedRevision))) return { kind: 'profile', profile };
      return { kind: change ? 'unknown' : 'unavailable' };
    } catch {
      return { kind: !current() ? 'stale' : change ? 'unknown' : 'unavailable' };
    } finally { window.clearTimeout(timer); }
  };
  return { current, read: () => request(),
    write: (displayName: string | null, expectedRevision: string | null): Promise<Outcome> => {
      if (!(expectedRevision === null || uuid(expectedRevision))
        || !(displayName === null || normalizeDisplayName(displayName) === displayName)) return Promise.resolve({ kind: 'invalid' });
      return request({ displayName, expectedRevision });
    },
  };
}
