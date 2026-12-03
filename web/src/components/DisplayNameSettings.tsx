import React, { useLayoutEffect, useRef, useState } from 'react';
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import { readChatOwner } from '../services/chatSession';
import { normalizeDisplayName, openWebDisplayProfile, type DisplayProfile } from '../services/displayProfile';

type ProfileSession = ReturnType<typeof openWebDisplayProfile>;
type Attempt = { name: string | null; revision: string | null; conflict: boolean };
export default function DisplayNameSettings() {
  const sessionRef = useRef<ProfileSession | null>(null);
  const busyRef = useRef(false);
  const profileRef = useRef<DisplayProfile | null>(null);
  const attemptRef = useRef<Attempt | null>(null);
  const draftRef = useRef('');
  const [profile, setProfile] = useState<DisplayProfile | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [readBack, setReadBack] = useState(false);
  const [status, setStatus] = useState<{ severity: 'info' | 'error' | 'success'; text: string } | null>(null);

  const updateDraft = (value: string) => { draftRef.current = value; setDraft(value); };
  const replaceProfile = (value: DisplayProfile | null) => { profileRef.current = value; setProfile(value); };
  const setAttempt = (value: Attempt | null) => { attemptRef.current = value; setReadBack(Boolean(value)); };

  useLayoutEffect(() => {
    let active = true;
    const load = () => {
      sessionRef.current = null;
      replaceProfile(null); updateDraft(''); setStatus(null); setAttempt(null);
      busyRef.current = false; setBusy(false);
      const owner = readChatOwner();
      if (!active || !owner) return;
      const session = openWebDisplayProfile(owner, () => active && sessionRef.current === session);
      sessionRef.current = session;
      void session.read().then(result => {
        if (!session.current() || result.kind !== 'profile') return;
        replaceProfile(result.profile);
        updateDraft(result.profile.displayName ?? '');
      });
    };
    const onStorage = (event: StorageEvent) => { if (event.key === null || !sessionRef.current?.current()) load(); };
    const onAuth = () => { if (!sessionRef.current?.current()) load(); };
    window.addEventListener('auth-session-changed', onAuth);
    window.addEventListener('storage', onStorage);
    load();
    return () => {
      active = false; sessionRef.current = null;
      window.removeEventListener('auth-session-changed', onAuth);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const save = async (clear = false) => {
    const session = sessionRef.current, before = profileRef.current;
    if (!session?.current() || !before || busyRef.current || attemptRef.current) return;
    const name = clear ? null : normalizeDisplayName(draftRef.current);
    if (!clear && name === null) {
      setStatus({ severity: 'error', text: 'Enter a display name of 1 to 60 characters, or use “Use profile name” to clear it.' });
      return;
    }
    if (name === before.displayName) return;
    busyRef.current = true; setBusy(true); setStatus(null);
    try {
      const result = await session.write(name, before.revision);
      if (!session.current()) return;
      if (result.kind === 'profile') {
        replaceProfile(result.profile);
        updateDraft(result.profile.displayName ?? '');
        setStatus({ severity: 'success', text: name ? 'Display name saved.' : 'Using your profile name.' });
      } else if (result.kind === 'invalid') {
        setStatus({ severity: 'error', text: 'This display name is not valid. Edit it and try again.' });
      } else if (result.kind !== 'stale') {
        setAttempt({ name, revision: before.revision, conflict: result.kind === 'conflict' });
        setStatus({ severity: 'info', text: result.kind === 'conflict'
          ? 'The display name changed elsewhere. Check the current name before saving again.'
          : 'The save was not confirmed. Check the current name before trying again.' });
      }
    } finally {
      if (session.current()) { busyRef.current = false; setBusy(false); }
    }
  };

  const check = async () => {
    const session = sessionRef.current, pending = attemptRef.current;
    if (!session?.current() || !pending || busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const result = await session.read();
      if (!session.current()) return;
      if (result.kind !== 'profile') {
        setStatus({ severity: 'error', text: 'The current name could not be checked. Nothing was sent again.' });
        return;
      }
      const confirmed = !pending.conflict && result.profile.displayName === pending.name
        && result.profile.revision !== null && result.profile.revision !== pending.revision;
      replaceProfile(result.profile);
      setAttempt(null);
      if (confirmed) {
        updateDraft(result.profile.displayName ?? '');
        setStatus({ severity: 'success', text: 'The current display name matches your change.' });
      } else {
        setStatus({ severity: 'info', text: 'Current name checked. Your draft is still here; nothing was sent again.' });
      }
    } finally { if (session.current()) { busyRef.current = false; setBusy(false); } }
  };

  if (!profile || !sessionRef.current?.current()) return null;
  return (
    <Box component="section" aria-label="Display name" sx={{ mt: 3, pt: 3, borderTop: '1px solid #444' }}>
      <Typography color="white" component="h2" variant="h6">Display name</Typography>
      <Typography sx={{ color: '#CCC', mb: 2 }}>Use a different name in supported areas such as chat. Your payroll and account names stay the same.</Typography>
      <Typography sx={{ color: '#CCC', mb: 2 }}>Current display name: {profile.displayName || 'Using your profile name'}</Typography>
      <TextField label="Display name" placeholder="Enter a display name" value={draft}
        onChange={event => updateDraft(event.target.value)} fullWidth disabled={busy || readBack}
        inputProps={{ maxLength: 256 }} sx={{ input: { color: '#FFF' }, label: { color: '#CCC' } }} />
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ my: 2 }}>
        {readBack ? <Button disabled={busy} onClick={() => void check()}>Check current name</Button> : <>
          <Button variant="contained" disabled={busy || !draft || normalizeDisplayName(draft) === profile.displayName} onClick={() => void save()}>Save display name</Button>
          <Button disabled={busy || profile.displayName === null} onClick={() => void save(true)}>Use profile name</Button>
        </>}
      </Stack>
      {status && <Alert severity={status.severity}>{status.text}</Alert>}
    </Box>
  );
}
