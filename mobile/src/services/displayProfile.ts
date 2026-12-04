import type { AttachmentSession } from './api';

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export type DisplayProfile = Readonly<{ displayName: string | null; revision: string | null }>;
export type DisplayChange = Readonly<{ displayName: string | null; expectedRevision: string | null }>;
type Outcome = { kind: 'profile'; profile: DisplayProfile }
  | { kind: 'disabled' | 'preview-unavailable' | 'unavailable' | 'invalid' | 'conflict' | 'offline' | 'unknown' | 'stale' };
type Transport = {
  sendOwnDisplayProfile(session: AttachmentSession, current: () => boolean, change?: DisplayChange):
    Promise<{ status: number; data: unknown }>;
};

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

export function openMobileDisplayProfile(api: Transport, session: AttachmentSession, current: () => boolean) {
  const request = async (change?: DisplayChange): Promise<Outcome> => {
    if (!current() || !uuid(session.ownerId) || !uuid(session.companyId)) return { kind: 'stale' };
    try {
      const { status, data } = await api.sendOwnDisplayProfile(session, current, change);
      if (!current()) return { kind: 'stale' };
      const code = (data as { code?: unknown } | null)?.code;
      if (!change && status === 404) return { kind: 'disabled' };
      if (!change && status === 503 && code === 'DISPLAY_PROFILE_UNAVAILABLE') return { kind: 'preview-unavailable' };
      if (change && status === 409 && code === 'DISPLAY_PROFILE_STALE') return { kind: 'conflict' };
      if (change && status === 400 && code === 'DISPLAY_PROFILE_INVALID') return { kind: 'invalid' };
      const profile = status >= 200 && status < 300 ? confirmed(data) : null;
      if (profile && (!change || (profile.displayName === change.displayName
        && profile.revision !== null && profile.revision !== change.expectedRevision))) return { kind: 'profile', profile };
      return { kind: change ? 'unknown' : 'unavailable' };
    } catch (error: any) {
      return { kind: !current() ? 'stale' : change && error?.code === 'DISPLAY_PROFILE_OFFLINE' ? 'offline'
        : change ? 'unknown' : 'unavailable' };
    }
  };
  return { current, read: () => request(),
    write: (displayName: string | null, expectedRevision: string | null): Promise<Outcome> => {
      if (!(expectedRevision === null || uuid(expectedRevision))
        || !(displayName === null || normalizeDisplayName(displayName) === displayName)) return Promise.resolve({ kind: 'invalid' });
      return request({ displayName, expectedRevision });
    },
  };
}
