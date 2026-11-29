import * as FileSystem from 'expo-file-system/legacy';
import { api, type VoiceSession } from './api';
import { checkOnlineStatus } from './offlineService';
import { getPendingVoice, prepareVoice, markVoiceSubmitted, completeVoice, replacePreparedVoiceMode, type VoiceReceipt, type VoiceMode } from './voiceReceiptStore';
export { getPendingVoice } from './voiceReceiptStore';
export type { VoiceReceipt, VoiceMode } from './voiceReceiptStore';
export type VoiceOutcome = { state: 'completed'; response: any } | { state: 'prepared' | 'pending'; receipt: VoiceReceipt };
const flights = new Map<string, Promise<unknown>>();
const identity = (session: VoiceSession, projectId: string, timeEntryId: string | null) => JSON.stringify([session.ownerId, session.companyId, projectId, timeEntryId]);
function assertSession(session: VoiceSession, current: () => boolean) {
  api.assertVoiceSession(session);
  if (!current()) throw new Error('Recording screen changed. Reopen the original project and shift.');
}
function flight<T>(session: VoiceSession, projectId: string, timeEntryId: string | null, current: () => boolean, work: () => Promise<T>) {
  assertSession(session, current);
  const id = identity(session, projectId, timeEntryId);
  // Do not hand a new screen/session an old operation's completion.
  if (flights.has(id)) throw new Error('This recording is already being checked. Please check its status shortly.');
  const task = work().finally(() => flights.delete(id)); flights.set(id, task); return task;
}
const newVoiceKey = () => `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
function prepareStored(session: VoiceSession, projectId: string, timeEntryId: string | null, mode: VoiceMode, sourceUri: string, current: () => boolean) {
  return prepareVoice({ requestKey: newVoiceKey(),
    ownerId: session.ownerId, companyId: session.companyId, projectId, timeEntryId, mode,
    fileInfo: { name: 'voice.m4a', mimeType: 'audio/mp4' } }, sourceUri, () => assertSession(session, current));
}
/** Keep the completed note on this device; only explicit saved-note recovery can send it. */
export function saveVoiceDraft(session: VoiceSession, projectId: string, timeEntryId: string | null, mode: VoiceMode, sourceUri: string, current: () => boolean) {
  return flight(session, projectId, timeEntryId, current, async () => {
    const receipt = await prepareStored(session, projectId, timeEntryId, mode, sourceUri, current);
    assertSession(session, current);
    return { state: 'prepared' as const, receipt };
  });
}
export function startVoiceUpload(session: VoiceSession, projectId: string, timeEntryId: string | null, mode: VoiceMode, sourceUri: string, current: () => boolean, onPrepared: (receipt: VoiceReceipt) => void = () => undefined) {
  return flight(session, projectId, timeEntryId, current, async () => {
    const record = await prepareStored(session, projectId, timeEntryId, mode, sourceUri, current);
    // The screen must relinquish the original-source retry before dispatch. Final
    // cleanup can remove this index even if its acknowledgment is subsequently lost.
    onPrepared(record);
    return continueStored(session, record, current);
  });
}
export function recoverVoiceUpload(session: VoiceSession, projectId: string, timeEntryId: string | null, current: () => boolean) {
  return flight(session, projectId, timeEntryId, current, async () => {
    const record = await getPendingVoice(session.ownerId, session.companyId, projectId, timeEntryId);
    assertSession(session, current);
    if (!record) throw new Error('Saved recording is unavailable.');
    return continueStored(session, record, current);
  });
}
/** Explicit local-only conversion; a new key binds the new mode to the same saved bytes. */
export function keepSavedVoiceAudioOnly(session: VoiceSession, receipt: VoiceReceipt, current: () => boolean) {
  if (receipt.ownerId !== session.ownerId || receipt.companyId !== session.companyId) throw new Error('Account changed. Reopen this recording.');
  return flight(session, receipt.projectId, receipt.timeEntryId, current, () =>
    replacePreparedVoiceMode(receipt, newVoiceKey(), () => assertSession(session, current)));
}
async function continueStored(session: VoiceSession, receipt: VoiceReceipt, current: () => boolean): Promise<VoiceOutcome> {
  assertSession(session, current);
  const online = await checkOnlineStatus(); assertSession(session, current);
  if (!online) return { state: receipt.phase === 'prepared' ? 'prepared' : 'pending', receipt };
  let result;
  if (receipt.phase === 'prepared') {
    const info = await FileSystem.getInfoAsync(receipt.fileUri); assertSession(session, current);
    if (!info.exists || info.isDirectory || !Number.isFinite(info.size) || info.size <= 0 || info.size > 100 * 1024 * 1024) {
      throw new Error('Saved recording file is unavailable or invalid. It has not been submitted.');
    }
    // Match the project transcription service. Never move an oversized original to submitted.
    if (receipt.mode === 'audio-transcribed' && info.size > 25_000_000) {
      throw new Error('This recording is over 25 MB and has not been sent. Choose Keep audio only to keep it without transcription.');
    }
    receipt = await markVoiceSubmitted(receipt, () => assertSession(session, current));
    assertSession(session, current);
    try {
      result = await api.requestVoiceReceipt(session, receipt.requestKey, { uri: receipt.fileUri, ...receipt.fileInfo,
        projectId: receipt.projectId, timeEntryId: receipt.timeEntryId, mode: receipt.mode }, current);
    } catch {
      assertSession(session, current); return { state: 'pending', receipt };
    }
  } else {
    // Submitted recovery never reads the file or repeats POST, even after 404/410.
    try { result = await api.requestVoiceReceipt(session, receipt.requestKey, undefined, current); }
    catch { assertSession(session, current); return { state: 'pending', receipt }; }
  }
  assertSession(session, current);
  const data = result.data, verified = data?.receiptIdentity;
  if (result.status === 200 && data?.success === true && data.state === 'completed' && data.retryAllowed === false
    && data.requestKey === receipt.requestKey && typeof data.voiceNoteId === 'string' && !!data.voiceNoteId
    && verified?.actorId === receipt.ownerId && verified.companyId === receipt.companyId
    && verified.projectId === receipt.projectId && verified.timeEntryId === receipt.timeEntryId && verified.mode === receipt.mode
    && typeof data.audioUrl === 'string' && !!data.audioUrl
    && data.transcriptionStatus === (receipt.mode === 'audio-only' ? 'skipped' : 'completed')) {
    await completeVoice(receipt, () => assertSession(session, current));
    assertSession(session, current);
    return { state: 'completed', response: data };
  }
  return { state: 'pending', receipt };
}
