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

// At most one automatic request per 20 seconds after a successful read.
const refreshMs = 20_000;
type Timers = { schedule: (task: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancel: (id: ReturnType<typeof setTimeout>) => void };
const timersByDefault: Timers = { schedule: (task, delay) => setTimeout(task, delay), cancel: id => clearTimeout(id) };

const sameRoster = (a: Roster | null, b: Roster) => !!a && a.capped === b.capped && a.members.length === b.members.length
  && a.members.every((row, index) => {
    const next = b.members[index];
    return row.userId === next.userId && row.displayName === next.displayName && row.avatarUrl === next.avatarUrl;
  });

export function createGroupRoster(session: Session, publish: (state: RosterState | null) => void,
  eligible: (value: boolean) => void, timers = timersByDefault) {
  let scope: ViewContext | null = null, visit: object | null = null, stopped = false, pending: object | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null, shown: Roster | null = null;
  const cancelTimer = () => { if (timer !== null) { timers.cancel(timer); timer = null; } };
  const close = () => {
    cancelTimer();
    shown = null;
    if (visit) { visit = null; publish(null); }
  };
  const read = (automatic: boolean) => {
    if (!scope || stopped || (pending && pending === visit) || !session.isCurrent() || (automatic && !visit)) return;
    cancelTimer();
    const exact = scope;
    const token = {};
    visit = token;
    const current = () => !stopped && exact === scope && visit === token && session.isCurrent();
    pending = token;
    if (!shown) publish({ kind: 'loading' });
    const unavailable = () => { shown = null; publish({ kind: 'unavailable' }); };
    void (async () => {
      try {
        const data = await session.readGroupMembers(exact,current);
        if (!current()) return;
        const roster = decodeGroupRoster(data,exact);
        if (!roster) { unavailable(); return; }
        if (!sameRoster(shown,roster)) { shown = roster; publish({ kind: 'ready', roster }); }
        if (current()) timer = timers.schedule(() => {
          if (!current()) return;
          timer = null;
          read(true);
        }, refreshMs);
      } catch {
        // Don't keep showing stale identities after a denial or unknown result.
        if (current()) unavailable();
      } finally { if (pending === token) pending = null; }
    })();
  };
  return {
    accept(next: ViewContext | null) {
      if (stopped || sameScope(scope,next)) return;
      close(); scope = next;
      eligible(Boolean(next));
    },
    close,
    read() { read(false); },
    dispose() { stopped = true; cancelTimer(); visit = null; scope = null; shown = null; },
  };
}
