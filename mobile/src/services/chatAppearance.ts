import AsyncStorage from '@react-native-async-storage/async-storage';

export const chatPalettes = {
  midnight: { label: 'Default', background: '#0A0A0A', incoming: '#1A1A1A', outgoing: '#164E63', accent: '#67E8F9' },
  ocean: { label: 'Ocean', background: '#071521', incoming: '#142A3B', outgoing: '#19466B', accent: '#93C5FD' },
  forest: { label: 'Forest', background: '#091910', incoming: '#173325', outgoing: '#205238', accent: '#86EFAC' },
} as const;
export type ChatAppearance = keyof typeof chatPalettes;
type Owner = { id: string; companyId: string };
export const validChatAppearance = (value: unknown): value is ChatAppearance =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(chatPalettes, value);
const storageKey = (owner: Owner) => {
  if (!owner.id || !owner.companyId) throw new Error('An account is required.');
  return `chat-appearance:v1:${JSON.stringify([owner.companyId, owner.id])}`;
};
// Serialize preference writes across room/account remounts. No chat content is stored.
let writes: Promise<void> = Promise.resolve();
export async function readChatAppearance(owner: Owner): Promise<ChatAppearance> {
  const key = storageKey(owner);
  await writes;
  const saved = await AsyncStorage.getItem(key);
  return validChatAppearance(saved) ? saved : 'midnight';
}
export function saveChatAppearance(owner: Owner, value: ChatAppearance, current: () => boolean): Promise<boolean> {
  const key = storageKey(owner);
  if (!validChatAppearance(value)) return Promise.reject(new Error('Invalid chat appearance.'));
  const result = writes.then(async () => {
    if (!current()) return false;
    await AsyncStorage.setItem(key, value);
    return current();
  });
  writes = result.then(() => {}, () => {});
  return result;
}
