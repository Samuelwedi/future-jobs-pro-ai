import { readViewContext, type ViewContext, type ViewOwner } from './chatViews';

export type SenderPresentation = Readonly<{ displayName: string | null; avatarUrl: string | null }>;
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

export function senderPresentationScope(data: any, owner: ViewOwner, roomId: string): ViewContext | null {
  return data?.success === true && data.senderPresentationAvailable === true && !roomId.startsWith('support-ticket-')
    ? readViewContext(data.viewContext, owner, roomId) : null;
}

export function senderPresentationIds(rows: readonly { sender_id?: unknown }[], visible: readonly unknown[], self: string) {
  const ids = new Set<string>();
  const add = (id: unknown) => { if (ids.size < 100 && id !== self && uuid(id)) ids.add(id); };
  const loaded = new Set(rows.map(row => row.sender_id));
  visible.forEach(id => { if (loaded.has(id)) add(id); });
  for (let i = rows.length - 1; i >= 0 && ids.size < 100; i--) add(rows[i]?.sender_id);
  return [...ids].sort();
}

export function decodeSenderPresentations(data: any, scope: ViewContext, ids: readonly string[]): Map<string, SenderPresentation> | null {
  const returned = readViewContext(data?.scope, { id: scope.actorId, companyId: scope.companyId }, scope.roomId);
  if (data?.success !== true || returned?.membershipInstanceId !== scope.membershipInstanceId
    || !Array.isArray(data.presentations) || data.presentations.length > ids.length) return null;
  const allowed = new Set(ids);
  const result = new Map<string, SenderPresentation>();
  for (const entry of data.presentations) {
    if (!entry || !allowed.delete(entry.senderId)
      || !(entry.displayName === null || typeof entry.displayName === 'string')
      || !(entry.avatarUrl === null || typeof entry.avatarUrl === 'string')) return null;
    result.set(entry.senderId, { displayName: entry.displayName, avatarUrl: entry.avatarUrl });
  }
  return result;
}
