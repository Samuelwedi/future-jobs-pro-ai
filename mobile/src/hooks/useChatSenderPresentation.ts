import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type ViewToken } from 'react-native';
import type { ViewContext } from '../utils/chatViews';
import { decodeSenderPresentations, senderPresentationIds, type SenderPresentation } from '../utils/chatSenderPresentation';

type Session = {
  isCurrent: () => boolean;
  readSenderPresentations: (scope: ViewContext, ids: readonly string[], current: () => boolean) => Promise<any>;
};
type ScopeStamp = { scope: ViewContext; visit: number; session: Session };
const empty = new Map<string, SenderPresentation>();

export function useChatSenderPresentation(
  rows: readonly { sender_id?: unknown }[],
  ownerId: string,
  current: () => boolean,
  sessionForRoom: () => Session | null,
) {
  const eligible = useRef<ViewContext | null>(null);
  const [scope, setScope] = useState<ViewContext | null>(null);
  const liveVisit = useRef(0);
  const [visit, setVisit] = useState(0);
  const foreground = useRef(AppState.currentState === 'active');
  const [visible, setVisible] = useState<readonly unknown[]>([]);
  const [snapshot, setSnapshot] = useState<{ stamp: ScopeStamp; rows: Map<string, SenderPresentation> } | null>(null);
  // Scroll and history changes may supersede a batch, but never make
  // overlapping network calls. Keep just the current deferred refresh.
  const pending = useRef(false);
  const queued = useRef<(() => void) | null>(null);
  const candidateKey = useMemo(() => scope ? senderPresentationIds(rows, visible, ownerId).join(',') : '', [scope, rows, visible, ownerId]);
  const latest = useRef({ current, sessionForRoom, candidateKey });
  latest.current = { current, sessionForRoom, candidateKey };

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      const active = state === 'active';
      if (foreground.current === active) return;
      foreground.current = active;
      setVisit(++liveVisit.current);
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!scope || !candidateKey || !foreground.current) return;
    const session = latest.current.sessionForRoom();
    if (!session) return;
    const ids = candidateKey.split(',');
    const stamp = { scope, visit, session };
    let active = true;

    const allowed = () => active && foreground.current && liveVisit.current === visit && eligible.current === scope
      && latest.current.current() && latest.current.candidateKey === candidateKey
      && latest.current.sessionForRoom() === session && session.isCurrent();
    const refresh = async () => {
      if (!allowed()) return;
      if (pending.current) { queued.current = refresh; return; }
      pending.current = true;
      try {
        const data = await session.readSenderPresentations(scope, ids, allowed);
        if (!allowed()) return;
        const decoded = decodeSenderPresentations(data, scope, ids);
        setSnapshot(decoded ? { stamp, rows: decoded } : null);
      } catch {
        // No fallback request or mutation. Drop the private overlay when its
        // capability or current membership cannot be confirmed.
        if (allowed()) setSnapshot(null);
      } finally {
        pending.current = false;
        const next = queued.current;
        queued.current = null;
        if (next) void next();
      }
    };
    const start = setTimeout(() => void refresh(), 150);
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { active = false; if (queued.current === refresh) queued.current = null; clearTimeout(start); clearInterval(timer); };
  }, [scope, visit, candidateKey]);

  return {
    accept(next: ViewContext | null) {
      const previous = eligible.current;
      if ((!previous && !next) || (previous && next && previous.actorId === next.actorId
        && previous.companyId === next.companyId && previous.roomId === next.roomId
        && previous.membershipInstanceId === next.membershipInstanceId)) return;
      eligible.current = next;
      setScope(next);
      setSnapshot(null);
    },
    viewable(items: ViewToken[]) {
      const ids = items.filter(token => token.isViewable).map(token => token.item?.sender_id);
      setVisible(previous => previous.length === ids.length && previous.every((id, i) => id === ids[i]) ? previous : ids);
    },
    rows: snapshot?.stamp.scope === eligible.current && snapshot?.stamp.visit === liveVisit.current
      && foreground.current && current() && sessionForRoom() === snapshot.stamp.session
      && snapshot.stamp.session.isCurrent() ? snapshot.rows : empty,
  };
}
