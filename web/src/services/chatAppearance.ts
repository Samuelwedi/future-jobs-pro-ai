export const CHAT_APPEARANCES = {
  default: { label: 'Default', bubble: '#00D4FF', incoming: '#1A1A1A', background: '#0B1016', accent: '#67E8F9' },
  ocean: { label: 'Ocean', bubble: '#BAE6FD', incoming: '#142A3B', background: '#071521', accent: '#93C5FD' },
  forest: { label: 'Forest', bubble: '#BBF7D0', incoming: '#173325', background: '#091910', accent: '#86EFAC' },
} as const;
export type ChatAppearance = keyof typeof CHAT_APPEARANCES;
type Owner = { id: string; companyId: string };
export const isChatAppearance = (value: unknown): value is ChatAppearance =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(CHAT_APPEARANCES, value);
export const appearanceKey = (owner: Owner) => `futureJobs.chatAppearance.v1:${JSON.stringify([owner.companyId, owner.id])}`;
export function readChatAppearance(owner: Owner): ChatAppearance {
  if (!owner.id || !owner.companyId) return 'default';
  try { const value = localStorage.getItem(appearanceKey(owner)); return isChatAppearance(value) ? value : 'default'; }
  catch { return 'default'; }
}
export function saveChatAppearance(owner: Owner, value: unknown, current: () => boolean): boolean {
  if (!isChatAppearance(value) || !owner.id || !owner.companyId || !current()) return false;
  try { localStorage.setItem(appearanceKey(owner), value); return true; } catch { return false; }
}
