import type { ViewContext } from './chatViews';

type Member = { userId: string; displayName: string | null; avatarUrl: string | null };
type Roster = { members: Member[]; capped: boolean };
export type RosterState = { kind: 'loading' } | { kind: 'unavailable' } | { kind: 'ready'; roster: Roster };
type Session = { isCurrent: () => boolean; readGroupMembers: (scope: ViewContext, current: () => boolean) => Promise<unknown> };
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const sameScope = (a: ViewContext | null, b: ViewContext | null) => a === b || !!(a && b
  && a.actorId === b.actorId && a.companyId === b.companyId && a.roomId === b.roomId && a.membershipInstanceId === b.membershipInstanceId);

function safeAvatar(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
export function decodeGroupRoster(data: any, scope: ViewContext): Roster | null {
  if (data?.success !== true || !sameScope(data.scope ?? null, scope) || !Array.isArray(data.members)
    || data.members.length < 1 || data.members.length > 101 || typeof data.capped !== 'boolean'
    || (data.capped && data.members.length !== 101) || data.members[0]?.userId !== scope.actorId) return null;
  const ids = new Set<string>();
  const members: Member[] = [];
  for (const row of data.members) {
    if (!row || !uuid(row.userId) || ids.has(row.userId)
      || !(row.displayName === null || typeof row.displayName === 'string')
      || !(row.avatarUrl === null || typeof row.avatarUrl === 'string')) return null;
    ids.add(row.userId);
    members.push({ userId: row.userId, displayName: row.displayName, avatarUrl: safeAvatar(row.avatarUrl) });
  }
  return { members, capped: data.capped };
}

export function createGroupRoster(session: Session, publish: (state: RosterState | null) => void,
  eligible: (value: boolean) => void) {
  let scope: ViewContext | null = null, visit: object | null = null, stopped = false, pending: object | null = null;
  const close = () => { if (visit) { visit = null; publish(null); } };
  return {
    accept(next: ViewContext | null) {
      if (stopped || sameScope(scope,next)) return;
      close(); scope = next;
      eligible(Boolean(next));
    },
    close,
    read() {
      if (!scope || stopped || (pending && pending === visit) || !session.isCurrent()) return;
      const exact = scope;
      const token = {};
      visit = token;
      const current = () => !stopped && exact === scope && visit === token && session.isCurrent();
      pending = token; publish({ kind: 'loading' });
      void (async () => {
        try {
          const data = await session.readGroupMembers(exact,current);
          if (!current()) return;
          const roster = decodeGroupRoster(data,exact);
          publish(roster ? { kind: 'ready', roster } : { kind: 'unavailable' });
        } catch {
          if (current()) publish({ kind: 'unavailable' });
        } finally { if (pending === token) pending = null; }
      })();
    },
    dispose() { stopped = true; visit = null; scope = null; },
  };
}
