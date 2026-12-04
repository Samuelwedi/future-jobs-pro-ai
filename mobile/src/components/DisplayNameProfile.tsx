import React, { useCallback, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Network from 'expo-network';
import { useLang } from '../context/LanguageContext';
import { api } from '../services/api';
import { normalizeDisplayName, openMobileDisplayProfile, type DisplayProfile } from '../services/displayProfile';

type Session = ReturnType<typeof openMobileDisplayProfile>;
type Attempt = { name: string | null; revision: string | null; conflict: boolean };
export default function DisplayNameProfile({ ownerId, companyId, isLogoutPending }: {
  ownerId: string; companyId: string; isLogoutPending: () => boolean;
}) {
  const { t } = useLang();
  const owner = JSON.stringify([ownerId, companyId]);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const logoutFence = useRef(isLogoutPending);
  logoutFence.current = isLogoutPending;
  const visitRef = useRef<object | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const profileRef = useRef<DisplayProfile | null>(null);
  const busyRef = useRef(false);
  const initialRetry = useRef<(() => void) | null>(null);
  const [retryVisible, setRetryVisible] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const draftRef = useRef('');
  const attemptRef = useRef<Attempt | null>(null);
  const [profile, setProfile] = useState<DisplayProfile | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [readBack, setReadBack] = useState(false);
  const [status, setStatus] = useState('');
  const replaceProfile = (value: DisplayProfile | null) => { profileRef.current = value; setProfile(value); };
  const updateDraft = (value: string) => { draftRef.current = value; setDraft(value); };
  const setAttempt = (value: Attempt | null) => { attemptRef.current = value; setReadBack(Boolean(value)); };

  useFocusEffect(useCallback(() => {
    const visit = {};
    const guard = api.captureSessionGuard();
    const current = () => visitRef.current === visit && ownerRef.current === owner && guard() && !logoutFence.current();
    visitRef.current = visit;
    sessionRef.current = null;
    initialRetry.current = null; setRetryVisible(false); setRetrying(false);
    let disposeRead = () => {};
    replaceProfile(null); updateDraft(''); setStatus(''); setAttempt(null);
    busyRef.current = false; setBusy(false);
    void api.captureAttachmentSession(ownerId, companyId).then(attached => {
      if (!current()) return;
      const session = openMobileDisplayProfile(api, attached, current);
      sessionRef.current = session;
      // Recover only the first read. Save and post-save read-back stay deliberate.
      let pending = false, once = true, canRetry = false, knownPreview = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
      const loadInitial = async () => {
        if (!session.current() || pending || profileRef.current) return;
        stopTimer();
        pending = true; setRetrying(true);
        const result = await session.read();
        pending = false;
        if (!session.current()) return;
        setRetrying(false);
        if (result.kind === 'profile') {
          canRetry = false; setRetryVisible(false);
          replaceProfile(result.profile); updateDraft(result.profile.displayName ?? '');
          return;
        }
        canRetry = result.kind === 'unavailable' || result.kind === 'preview-unavailable';
        knownPreview ||= result.kind === 'preview-unavailable';
        setRetryVisible(canRetry && knownPreview);
        if (canRetry && once) {
          once = false;
          timer = setTimeout(() => void loadInitial(), 1500);
        }
      };
      const retry = () => { if (canRetry) void loadInitial(); };
      initialRetry.current = retry;
      const connection = Network.addNetworkStateListener(state => {
        if (state.isConnected && state.isInternetReachable !== false) retry();
      });
      disposeRead = () => { stopTimer(); connection.remove(); };
      void loadInitial();
    }).catch(() => {});
    return () => {
      disposeRead();
      if (visitRef.current === visit) { visitRef.current = null; sessionRef.current = null; initialRetry.current = null; }
    };
  }, [owner, ownerId, companyId]));

  const save = async (clear: boolean) => {
    const session = sessionRef.current, before = profileRef.current;
    if (!session?.current() || !before || busyRef.current || attemptRef.current) return;
    const name = clear ? null : normalizeDisplayName(draftRef.current);
    if (!clear && name === null) { setStatus('Enter a display name of 1 to 60 characters.'); return; }
    if (before.displayName === name) return;
    busyRef.current = true; setBusy(true); setStatus('');
    try {
      const result = await session.write(name,before.revision);
      if (!session.current()) return;
      if (result.kind === 'profile') {
        replaceProfile(result.profile); updateDraft(result.profile.displayName ?? '');
        setStatus(name === null ? 'Using your profile name.' : 'Display name saved.');
      } else if (result.kind === 'offline' || result.kind === 'invalid') {
        setStatus(result.kind === 'offline' ? 'Connect to the internet to save. Nothing was queued.'
          : 'This display name is not valid. Edit it and try again.');
      } else if (result.kind !== 'stale') {
        setAttempt({ name, revision: before.revision, conflict: result.kind === 'conflict' });
        setStatus(result.kind === 'conflict' ? 'Your display name changed elsewhere. Check the current name before saving again.'
          : 'Save not confirmed. Check the current name before trying again.');
      }
    } finally { if (session.current()) { busyRef.current = false; setBusy(false); } }
  };

  const check = async () => {
    const session = sessionRef.current, pending = attemptRef.current;
    if (!session?.current() || !pending || busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const result = await session.read();
      if (!session.current()) return;
      if (result.kind !== 'profile') { setStatus('Could not check the current name. Nothing was sent again.'); return; }
      const matched = !pending.conflict && result.profile.displayName === pending.name
        && result.profile.revision !== null && result.profile.revision !== pending.revision;
      replaceProfile(result.profile); setAttempt(null);
      if (matched) {
        updateDraft(result.profile.displayName ?? ''); setStatus('The current display name matches your change.');
      } else setStatus('Current name checked. Your draft is still here.');
    } finally { if (session.current()) { busyRef.current = false; setBusy(false); } }
  };

  if (!sessionRef.current?.current()) return null;
  const action = (label: string, disabled: boolean, press: () => void) =>
    <TouchableOpacity accessibilityRole="button" accessibilityState={{disabled}} disabled={disabled}
      style={[styles.button, disabled && styles.disabled]} onPress={press}>
      <Text style={styles.buttonText}>{t(label)}</Text>
    </TouchableOpacity>;
  if (!profile) return retryVisible ? <View style={styles.card}>
    <Text accessibilityLiveRegion="polite" style={styles.copy}>{t('Could not load your display name.')}</Text>
    {action('Retry loading display name', retrying, () => initialRetry.current?.())}
  </View> : null;
  const normalized = normalizeDisplayName(draft);
  return <View style={styles.card}>
    <Text accessibilityRole="header" style={styles.title}>{t('Display name')}</Text>
    <Text style={styles.copy}>{t('Use a different name in supported areas such as chat. Your payroll and account names stay the same.')}</Text>
    <Text style={styles.copy}>{t('Current display name: {name}',{name:profile.displayName ?? t('Using your profile name.')})}</Text>
    <TextInput style={styles.input} accessibilityLabel={t('Display name')} placeholder={t('Enter a display name')}
      placeholderTextColor="#A7B4C0" value={draft} editable={!busy && !readBack}
      onChangeText={updateDraft} maxLength={256} returnKeyType="done" />
    {readBack ? action('Check current name',busy,()=>void check()) : <>
      {action('Save display name',busy || !draft || (normalized !== null && normalized === profile.displayName),()=>void save(false))}
      {action('Use profile name',busy || profile.displayName === null,()=>void save(true))}
    </>}
    {status ? <Text accessibilityLiveRegion="polite" style={styles.copy}>{t(status)}</Text> : null}
  </View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor:'#17212A', borderRadius:16, marginBottom:16, padding:16, gap:8 },
  title: { color:'#FFF', fontSize:19, fontWeight:'700' },
  copy: { color:'#BCCCD8', fontSize:14 },
  input: { backgroundColor:'#101820', color:'#FFF', minHeight:48, borderColor:'#536779', borderWidth:1, borderRadius:8, padding:10 },
  button: { minHeight:44, justifyContent:'center', alignItems:'center', borderColor:'#4397AB', borderWidth:1, borderRadius:8, padding:8 },
  buttonText: { color:'#8FE6F6', textAlign:'center', fontWeight:'700' },
  disabled: { opacity:.5 },
});
