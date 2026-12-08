import { fetch } from 'expo/fetch';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { api, API_URL } from './api';

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const directFile = new RegExp(`^/chat/attachments/${uuid}/content$`, 'i');
const latestBytes = 25 * 1024 * 1024;
const transferIdleMs = 30_000;
const localRetentionMs = 60 * 60_000;
// Leave headroom below the common 255-byte filename component limit.
const cacheNameBytes = 240;

function clipUtf8(value: string, maxBytes: number) {
  let result = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    maxBytes -= character.length === 2 ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (maxBytes < 0) break;
    result += character;
  }
  return result;
}

export const canOfferChatFileExport = (path: string) => directFile.test(path);
export function exportFilename(value: string | null, fallback: string) {
  const utf8 = value?.match(/(?:^|;)\s*filename\*=UTF-8''([^;]+)/i)?.[1]?.trim();
  const quoted = value?.match(/(?:^|;)\s*filename="([^"]+)"/i)?.[1];
  let name = quoted || fallback;
  if (utf8) {
    try { name = decodeURIComponent(utf8); } catch { /* Use safe fallback. */ }
  }
  const safe = (name.split(/[\\/]/).pop() || '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, '_')
    .replace(/[\uD800-\uDFFF]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!safe) return 'attachment';
  if (clipUtf8(safe, cacheNameBytes) === safe) return safe;
  const suffix = /\.[a-z0-9]{1,10}$/i.exec(safe)?.[0] ?? '';
  const stem = suffix ? safe.slice(0, -suffix.length) : safe;
  const shortened = clipUtf8(stem, cacheNameBytes - suffix.length).replace(/[. ]+$/g, '');
  return (shortened || 'attachment') + suffix;
}

type ExportPhase = 'downloading' | 'opening';
export async function exportAttachmentToDevice(
  path: string, suggestedName: string, current: () => boolean,
  report: (phase: ExportPhase, percent?: number) => void, dialogTitle: string, signal: AbortSignal,
) {
  if (!directFile.test(path) || !current() || signal.aborted) return;
  const transfer = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const clearIdle = () => { if (idle !== undefined) clearTimeout(idle); idle = undefined; };
  const watchProgress = () => {
    clearIdle();
    idle = setTimeout(() => { stalled = true; transfer.abort(); }, transferIdleMs);
  };
  const stopTransfer = () => transfer.abort();
  const check = () => {
    if (stalled) throw new Error('Attachment download stalled');
    if (!current() || signal.aborted) throw new Error('Attachment view changed');
  };
  const origin = new URL(API_URL);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash)
    throw new Error('Attachment origin is unavailable');
  let folder: Directory | undefined;
  let handedOff = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let output: ReturnType<File['open']> | undefined;
  signal.addEventListener('abort', stopTransfer, { once: true });
  try {
    if (!await Sharing.isAvailableAsync()) throw new Error('Device save is unavailable');
    check();
    const token = await api.getToken();
    check();
    if (!token) throw new Error('Sign in before saving this file');
    report('downloading');
    check();
    watchProgress();
    // Fetch only the app API's existing authenticated routes, never a message URL.
    // Expo SDK 55 fetch checks redirect:'error' in its native clients.
    const result = await fetch(API_URL + path, {
      redirect: 'error', credentials: 'omit', signal: transfer.signal, headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-store' },
    });
    reader = result.body?.getReader();
    check();
    watchProgress();
    const mime = (result.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    // The server reports the revalidated decoded size from the attachment record.
    // HTTP Content-Length can describe a differently encoded wire representation.
    const length = result.headers.get('x-chat-attachment-bytes');
    const expected = length !== null && /^[1-9][0-9]*$/.test(length) ? Number(length) : NaN;
    if (result.status !== 200 || !reader || !/^(?:image|video|audio|application|text)\/[a-z0-9.+-]+$/.test(mime) ||
        /^(?:text\/html|(?:application|text)\/(?:xml|javascript|xhtml\+xml)|image\/svg\+xml)$/.test(mime) ||
        /(?:^|[+/])json$/.test(mime) ||
        !Number.isSafeInteger(expected) || expected > latestBytes)
      throw new Error('The attachment was not returned as a file');

    const cache = new Directory(Paths.cache, 'attachment-device-exports');
    cache.create({ idempotent: true });
    // An OS consumer can read after the chooser resolves; keep handed-off bytes
    // briefly in private cache and reclaim on a later invocation. Not app data.
    try {
      const stale = Date.now() - localRetentionMs;
      for (const entry of cache.list()) {
        const stamp = /^(\d{13})-[a-z0-9]+$/.exec(entry.name);
        if (entry instanceof Directory && stamp && Number(stamp[1]) < stale) entry.delete();
      }
    } catch { /* Best-effort only; the OS also reclaims cache. */ }
    folder = new Directory(cache, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    folder.create();
    const file = new File(folder, exportFilename(result.headers.get('content-disposition'), suggestedName));
    file.create();
    output = file.open();
    let count = 0;
    let lastProgress = 0;
    while (true) {
      const part = await reader.read();
      check();
      if (part.done) break;
      if (!part.value.byteLength) continue;
      count += part.value.byteLength;
      if (count > expected) throw new Error('Invalid attachment length');
      output.writeBytes(part.value);
      watchProgress();
      {
        const percent = Math.min(99, Math.floor(100 * count / expected));
        if (percent >= lastProgress + 5) { lastProgress = percent; report('downloading', percent); }
      }
    }
    clearIdle();
    output.close();
    output = undefined;
    if (count !== expected || file.size !== count) throw new Error('Incomplete attachment download');
    check();
    report('opening');
    check();
    await Sharing.shareAsync(file.uri, { mimeType: mime, dialogTitle });
    handedOff = true;
    // Choosing or dismissing the sheet is not a verified save receipt.
  } catch (error) {
    if (stalled) throw new Error('Attachment download stalled');
    throw error;
  } finally {
    clearIdle();
    signal.removeEventListener('abort', stopTransfer);
    try { output?.close(); } catch { /* Continue cleanup. */ }
    if (reader) {
      try {
        const cancelled = reader.cancel();
        if (transfer.signal.aborted) void cancelled.catch(() => {});
        else await cancelled;
      } catch { /* Already closed or failed. */ }
      try { reader.releaseLock(); } catch { /* Continue cache cleanup. */ }
    }
    if (!handedOff) try { folder?.delete(); } catch { /* No file intentionally retained on failure. */ }
  }
}
