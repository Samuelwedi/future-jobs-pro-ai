import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useLang } from '../context/LanguageContext';
import { api, type ProjectSetup } from '../services/api';
import { AdaptiveModal } from './AdaptiveModal';

type Owner = { id: string; companyId: string; role: string };
type Transport = Awaited<ReturnType<typeof api.openProjectSetup>>;
type State = {
  phase: 'loading' | 'ready' | 'saving' | 'recover' | 'denied';
  baseline: ProjectSetup | null;
  draft: { date: string; expectations: string };
  message: string;
};

export function parseSetupDate(input: string): string | null {
  const date = input.trim();
  if (!date) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error('Invalid date');
  const [year, month, day] = m.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw new Error('Invalid date');
  return date;
}

const loaded = (baseline: ProjectSetup, message = ''): State => ({
  phase: 'ready', baseline, message,
  draft: { date: baseline.deadline_date ?? '', expectations: baseline.work_expectations ?? '' },
});
const empty = { date: '', expectations: '' };
const idle: State = { phase: 'loading', baseline: null, draft: empty, message: '' };
const errorCode = (error: unknown) => (error as { code?: string } | null)?.code;
const statusCode = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status;

export function ProjectSetupModal({ project, owner, isCurrent, onClose }: {
  project: { id: string; name: string }; owner: Owner; isCurrent: () => boolean; onClose: () => void;
}) {
  const { t } = useLang();
  const [state, setState] = useState<State>(idle);
  const live = useRef<State>(idle);
  const transport = useRef<Transport | null>(null);
  const active = useRef<object | null>(null);
  const current = () => active.current !== null && isCurrent();
  const set = (next: State) => { live.current = next; setState(next); };
  const deny = () => set({ phase: 'denied', baseline: null, draft: empty, message: 'These project settings are no longer available.' });

  async function load(run: object, prior: State) {
    const owns = () => active.current === run && isCurrent();
    if (!owns()) return;
    if (prior.phase === 'saving' || prior.phase === 'denied') return;
    set({ ...prior, phase: 'loading', message: '' });
    try {
      const session = transport.current ?? await api.openProjectSetup(project.id, owner, owns);
      if (!owns()) return;
      transport.current = session;
      const settings = await session.read();
      if (!owns() || !session.isCurrent()) return;
      set(loaded(settings));
    } catch (error) {
      if (!owns()) return;
      if (errorCode(error) === 'PROJECT_SETUP_ACCESS' || [401, 403, 404].includes(statusCode(error) ?? 0)) deny();
      else set({ ...prior, phase: 'recover', message: 'Current settings could not be loaded. Try loading them again.' });
    }
  }

  useEffect(() => {
    const run = {};
    active.current = run;
    void load(run, idle);
    return () => { if (active.current === run) { active.current = null; transport.current = null; } };
    // Remounted for each selected project and owner by the parent.
  }, []);

  function change(field: 'date' | 'expectations', value: string) {
    const before = live.current;
    if (!current() || before.phase !== 'ready') return;
    set({ ...before, draft: { ...before.draft, [field]: value }, message: '' });
  }
  async function save() {
    const before = live.current, session = transport.current, run = active.current;
    if (!run || !current() || !session?.isCurrent() || before.phase !== 'ready' || !before.baseline) return;
    let date: string | null;
    try { date = parseSetupDate(before.draft.date); }
    catch { set({ ...before, message: 'Enter a valid date in YYYY-MM-DD format, or leave it blank.' }); return; }
    const expectations = before.draft.expectations === (before.baseline.work_expectations ?? '')
      ? before.baseline.work_expectations : before.draft.expectations.trim() || null;
    if ([...(expectations || '')].length > 2000) {
      set({ ...before, message: 'Work expectations must be 2,000 characters or fewer.' }); return;
    }
    if (date === before.baseline.deadline_date && expectations === before.baseline.work_expectations) return;
    const pending = { ...before, phase: 'saving', message: '' } as const;
    set(pending);
    const owns = () => active.current === run && isCurrent() && live.current === pending;
    try {
      const result = await session.save(before.baseline, { deadline_date: date, work_expectations: expectations });
      if (!owns() || !session.isCurrent()) return;
      set(loaded(result, 'Project settings saved.'));
    } catch (error) {
      if (!owns() || !session.isCurrent()) return;
      const code = errorCode(error);
      if (code === 'PROJECT_SETUP_ACCESS') deny();
      else if (code === 'PROJECT_SETUP_NOT_SENT') {
        set({ ...before, message: 'Nothing was sent. Check your connection and try again.' });
      } else {
        set({ ...before, phase: 'recover', message: code === 'PROJECT_SETUP_CONFLICT'
          ? 'Someone changed these settings. Load current values before saving again. Reloading replaces your edits.'
          : 'Save not confirmed. Load current values before saving again. Reloading replaces your edits.' });
      }
    }
  }
  const close = () => { if (current() && live.current.phase !== 'saving') onClose(); };
  const reload = () => {
    const run = active.current;
    if (run && live.current.phase === 'recover') void load(run, live.current);
  };
  const busy = state.phase === 'loading' || state.phase === 'saving';
  const unchanged = state.draft.date === (state.baseline?.deadline_date ?? '')
    && state.draft.expectations === (state.baseline?.work_expectations ?? '');

  return <AdaptiveModal visible onRequestClose={close} transparent animationType="slide">
    <View style={styles.shade}>
      <View style={styles.sheet} accessibilityViewIsModal>
        <ScrollView keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.title}>{t('Project setup')}</Text>
          <Text style={styles.project}>{project.name}</Text>
          {busy && <ActivityIndicator color="#00D4FF" accessibilityLabel={t(state.phase === 'saving' ? 'Saving…' : 'Loading…')} />}
          {state.baseline && <>
            <Text style={styles.label}>{t('Project deadline (optional)')}</Text>
            <TextInput accessibilityLabel={t('Project deadline (optional)')} value={state.draft.date}
              placeholder="YYYY-MM-DD" placeholderTextColor="#AAA" autoCorrect={false} autoCapitalize="none"
              editable={state.phase === 'ready'} onChangeText={value => change('date', value)} style={styles.field} />
            <Text style={styles.label}>{t('Work expectations (optional)')}</Text>
            <TextInput accessibilityLabel={t('Work expectations (optional)')} value={state.draft.expectations}
              editable={state.phase === 'ready'} onChangeText={value => change('expectations', value)}
              multiline textAlignVertical="top" style={[styles.field, { minHeight: 112 }]} />
          </>}
          {state.message !== '' && <Text accessibilityRole="alert" style={styles.notice}>{t(state.message)}</Text>}
          <View style={styles.actions}>
            <TouchableOpacity accessibilityRole="button" disabled={state.phase === 'saving'} onPress={close} style={styles.secondary}>
              <Text style={styles.label}>{t('Close')}</Text>
            </TouchableOpacity>
            {state.phase === 'recover' && <TouchableOpacity accessibilityRole="button" onPress={reload} style={styles.primary}>
              <Text style={styles.primaryText}>{t('Load current values')}</Text>
            </TouchableOpacity>}
            {(state.phase === 'ready' || state.phase === 'saving') && <TouchableOpacity accessibilityRole="button"
              disabled={state.phase !== 'ready' || unchanged} onPress={save}
              style={[styles.primary, (state.phase !== 'ready' || unchanged) && styles.disabled]}>
              <Text style={styles.primaryText}>{t(state.phase === 'saving' ? 'Saving…' : 'Save settings')}</Text>
            </TouchableOpacity>}
          </View>
        </ScrollView>
      </View>
    </View>
  </AdaptiveModal>;
}

const styles = StyleSheet.create({
  shade: { flex: 1, justifyContent: 'center', padding: 20, backgroundColor: 'rgba(0,0,0,0.72)' },
  sheet: { padding: 20, borderRadius: 16, backgroundColor: '#1A1A1A', maxHeight: '88%' },
  title: { color: '#FFF', fontSize: 20, fontWeight: '700' },
  project: { color: '#BBB', marginVertical: 8 },
  label: { color: '#FFF', fontWeight: '600', marginTop: 8 },
  field: { color: '#FFF', borderColor: '#555', borderWidth: 1, borderRadius: 8, padding: 10, marginTop: 6, minHeight: 48 },
  notice: { color: '#DDD', marginTop: 14, lineHeight: 21 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 10, marginTop: 16 },
  secondary: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 14 },
  primary: { backgroundColor: '#00D4FF', minHeight: 48, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 8 },
  primaryText: { color: '#0A0A0A', fontWeight: '700' },
  disabled: { opacity: 0.5 },
});
