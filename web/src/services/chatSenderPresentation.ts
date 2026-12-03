import { parseViewContext, type ViewContext } from './chatViews';

type Presentation = Readonly<{ displayName: string | null; avatarUrl: string | null }>;
type SenderRow = { sender_id?: unknown };
type Session = { isCurrent: () => boolean; readSenderPresentations: (scope: ViewContext, ids: readonly string[], current: () => boolean) => Promise<any> };
export type ChatSenderRows = ReadonlyMap<string, Presentation>;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function webSenderIds(rows: readonly SenderRow[], root: HTMLElement | null, self: string): string[] {
  const ids = new Set<string>();
  const add = (id: unknown) => { if (typeof id === 'string' && id !== self && UUID.test(id)) ids.add(id); };
  // Every marked element is a current rendered message. Stop checking selected
  // rows below the viewport; DOM order matches history order.
  if (root) {
    const viewport = root.getBoundingClientRect();
    const visibleRows = root.querySelectorAll<HTMLElement>('[data-chat-sender]');
    let lo = 0, hi = visibleRows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (visibleRows[mid].getBoundingClientRect().bottom <= viewport.top) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < visibleRows.length; i++) {
      const row = visibleRows[i];
      const bounds = row.getBoundingClientRect();
      if (bounds.top >= viewport.bottom || ids.size >= 100) break;
      if (bounds.bottom > viewport.top && bounds.height > 0) add(row.dataset.chatSender);
    }
  }
  for (let i = rows.length - 1; i >= 0 && ids.size < 100; i--) add(rows[i]?.sender_id);
  return [...ids].sort();
}

export function decodeWebSenderPresentations(data: any, scope: ViewContext, ids: readonly string[]): ChatSenderRows | null {
  const returned = parseViewContext(data?.scope, { id: scope.actorId, companyId: scope.companyId, role: '', token: '' }, scope.roomId);
  if (data?.success !== true || returned?.membershipInstanceId !== scope.membershipInstanceId
    || !Array.isArray(data.presentations) || data.presentations.length > ids.length) return null;
  const allowed = new Set(ids);
  const result = new Map<string, Presentation>();
  for (const entry of data.presentations) {
    if (!entry || !allowed.delete(entry.senderId)
      || !(entry.displayName === null || typeof entry.displayName === 'string')
      || !(entry.avatarUrl === null || typeof entry.avatarUrl === 'string')) return null;
    result.set(entry.senderId, { displayName: entry.displayName, avatarUrl: entry.avatarUrl });
  }
  return result;
}

export function createWebSenderPresentation(options: {
  session: Session;
  candidates: () => readonly string[];
  publish: (rows: ChatSenderRows | null) => void;
}) {
  let scope: ViewContext | null = null;
  let stopped = false, busy = false, again = false, forceAgain = false;
  let timeout: number | null = null, interval: number | null = null;
  let lastKey: string | null = null;

  const read = async (force: boolean) => {
    if (!scope || stopped || !options.session.isCurrent()) return;
    if (busy) { again = true; forceAgain ||= force; return; }
    const captured = scope;
    const ids = options.candidates();
    const key = ids.join(',');
    if (!ids.length || (!force && key === lastKey)) return;
    const current = () => !stopped && captured === scope && options.session.isCurrent();
    busy = true;
    lastKey = key;
    try {
      const data = await options.session.readSenderPresentations(captured, ids, current);
      if (current()) options.publish(decodeWebSenderPresentations(data, captured, ids));
    } catch {
      // A failed optional profile read is not a failed conversation or write.
      if (current()) options.publish(null);
    } finally {
      busy = false;
      if (again) {
        const refresh = forceAgain;
        again = false; forceAgain = false;
        void read(refresh);
      }
    }
  };
  const schedule = () => {
    if (!scope || stopped || timeout !== null || !options.session.isCurrent()) return;
    timeout = window.setTimeout(() => { timeout = null; void read(false); }, 150);
  };
  const stopTimers = () => {
    if (timeout !== null) window.clearTimeout(timeout);
    if (interval !== null) window.clearInterval(interval);
    timeout = null; interval = null;
  };
  return {
    accept(next: ViewContext | null) {
      if (stopped || (!scope && !next) || (scope && next && scope.actorId === next.actorId
        && scope.companyId === next.companyId && scope.roomId === next.roomId
        && scope.membershipInstanceId === next.membershipInstanceId)) return;
      scope = next;
      lastKey = null;
      stopTimers();
      options.publish(null);
      if (!scope) return;
      schedule();
      interval = window.setInterval(() => void read(true), 30_000);
    },
    schedule,
    dispose() { stopped = true; scope = null; stopTimers(); },
  };
}
