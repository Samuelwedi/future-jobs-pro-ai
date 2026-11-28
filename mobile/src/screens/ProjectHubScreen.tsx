import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useFocusEffect, useIsFocused, useNavigation, useRoute } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LanguageContext';
import { api } from '../services/api';
import { validScheduleRange, parseProjectSchedule } from '../utils/projectHubDate';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ProjectRosterModal } from '../components/ProjectRosterModal';
import { readProjectFiles } from '../utils/projectFiles';

type Section = 'home' | 'media' | 'voice' | 'files' | 'team' | 'reports' | 'schedule';
export const hubTabs = [
  ['schedule','Schedule'],['team','Team'],['media','Photos'],['voice','Voice Notes'],['files','Files'],['reports','Hours'],
] as const;
type Loading = { epoch: number; request: number; rangeVersion?: number };
type Snapshot = { epoch: number; project: { id: string; name: string; archived: boolean }; section: Section; rows?: any[]; summary?: Record<string, unknown>; range?: string; hasMore?: boolean; scheduleVersion?: number; error?: string };
const reportFacts = ['totalHours', 'regularHours', 'overtimeHours', 'timeEntries', 'completedEntries', 'approvedEntries', 'mediaFiles', 'voiceNotes', 'attachments'] as const;
const factLabels: Record<string, string> = { totalHours:'Elapsed work hours', regularHours:'Regular hours', overtimeHours:'Overtime hours', timeEntries:'Time entries', completedEntries:'Completed entries', approvedEntries:'Approved entries', mediaFiles:'Media files', voiceNotes:'Voice notes', attachments:'Attachments' };

export default function ProjectHubScreen() {
  const { user, isAuthenticated, isLoading, isLogoutPending } = useAuth();
  const { t } = useLang();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>(), route = useRoute<any>(), focused = useIsFocused();
  const params = route.params || {}, projectId = typeof params.projectId === 'string' ? params.projectId : '';
  const renderSession = api.captureSessionGuard();
  const available = renderSession();
  const session = useRef({ current: renderSession, available });
  // Keep absent-token renders stable, but recover when this actor gets a new session.
  if (session.current.available !== available || (available && !session.current.current())) {
    session.current = { current: renderSession, available };
  }
  const sessionCurrent = session.current.current;
  const valid = !!(focused && isAuthenticated && !isLoading && !isLogoutPending() && user?.id && user.companyId && projectId && params.ownerId === user.id && params.companyId === user.companyId && sessionCurrent());
  const identity = JSON.stringify([user?.id, user?.companyId, user?.role, projectId, valid, focused]);
  const ownerRef = useRef({ identity, sessionCurrent, epoch: 0 });
  if (ownerRef.current.identity !== identity || ownerRef.current.sessionCurrent !== sessionCurrent) ownerRef.current = { identity, sessionCurrent, epoch: ownerRef.current.epoch + 1 };
  const owner = ownerRef.current, active = useRef(false), sequence = useRef(0);
  const [rosterEpoch, setRosterEpoch] = useState<number|null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [loading, setLoading] = useState<Loading | null>(null), [failure, setFailure] = useState<{epoch:number;text:string}|null>(null);
  const liveSnapshot = useRef<Snapshot | null>(null);
  const commitSnapshot = (value: Snapshot | null) => { liveSnapshot.current = value; setSnapshot(value); };
  const today = new Date(), date = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  const [startDate, setStartDate] = useState(date.slice(0,8)+'01'), [endDate, setEndDate] = useState(date);
  const range = `${startDate}/${endDate}`, rangeRef = useRef(range); rangeRef.current = range;
  const scheduleEpoch = useRef({range,version:0});
  if(scheduleEpoch.current.range!==range)scheduleEpoch.current={range,version:scheduleEpoch.current.version+1};
  const scheduleVersion=scheduleEpoch.current.version;
  const busy = loading?.epoch === owner.epoch && loading.request === sequence.current
    && (loading.rangeVersion === undefined || loading.rangeVersion === scheduleVersion);
  const manager = ['boss', 'owner', 'manager', 'admin'].includes(String(user?.role || '').toLowerCase());
  const rosterManager = ['boss','manager','admin'].includes(String(user?.role || '').toLowerCase());
  const current = () => valid && active.current && ownerRef.current === owner && sessionCurrent() && !isLogoutPending();
  const visible = valid && snapshot?.epoch === owner.epoch ? snapshot : null;
  const ready = () => current() && liveSnapshot.current === snapshot && snapshot?.epoch === owner.epoch && snapshot.project.id === projectId;
  const read = <T,>(path: string, guard: () => boolean) => api.readProjectHub<T>(path, { id:user!.id, companyId:user!.companyId, role:user!.role }, guard);

  const loadProject = useCallback(async () => {
    if (!current()) return;
    const request = ++sequence.current, stillCurrent = () => current() && sequence.current === request;
    setLoading({epoch:owner.epoch,request}); commitSnapshot(null); setFailure(null);
    try {
      const data = await read<any>(`/projects/${encodeURIComponent(projectId)}/hub-overview`, stillCurrent);
      if (!stillCurrent()) return;
      const project = data.project;
      if (data.success !== true || data.context?.actorId !== user!.id || data.context?.companyId !== user!.companyId ||
        data.context?.projectId !== projectId || project?.id !== projectId || typeof project.name !== 'string' ||
        typeof project.archived !== 'boolean') throw Error('Project access could not be verified.');
      commitSnapshot({epoch:owner.epoch, project:{id:project.id,name:project.name,archived:project.archived}, section:'home'});
    } catch { if (stillCurrent()) setFailure({epoch:owner.epoch,text:'Project access could not be verified.'}); }
    finally { if (stillCurrent()) setLoading(null); }
  }, [owner, valid]);
  useFocusEffect(useCallback(() => { active.current = true; void loadProject(); return () => { active.current = false; sequence.current++; }; }, [loadProject]));

  const navigate = (destination: 'ProjectAlbum' | 'ProjectFiles' | 'VoiceNote') => {
    if (!ready() || (destination === 'VoiceNote' && snapshot!.project.archived)) return;
    navigation.navigate(destination, {projectId,projectName:snapshot!.project.name,ownerId:user!.id,companyId:user!.companyId});
  };
  const openMonth = (month: string, mediaType: 'photo' | 'video' | 'voice_note') => {
    if (!ready() || snapshot?.section !== 'media' || !snapshot.rows?.includes(month) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
    navigation.navigate('MonthMediaType', {projectId,projectName:snapshot.project.name,yearMonth:month,mediaType,ownerId:user!.id,companyId:user!.companyId});
  };
  const open = async (section: Section) => {
    if (!ready() || (section === 'schedule' && (rangeRef.current !== range || scheduleEpoch.current.version !== scheduleVersion)) || (section === 'reports' && (rangeRef.current !== range || scheduleEpoch.current.version !== scheduleVersion))) return;
    const request = ++sequence.current, project = snapshot!.project;
    const stillCurrent = () => current() && sequence.current === request && ((section !== 'reports' && section !== 'schedule') || rangeRef.current === range) && ((section !== 'schedule' && section !== 'reports') || scheduleEpoch.current.version === scheduleVersion);
    setFailure(null); setRosterEpoch(null); commitSnapshot({epoch:owner.epoch,project,section});
    if (section === 'home' || section === 'team' || (section==='reports' && !manager)) { setLoading(null); return; }
    if (section === 'reports' && !validScheduleRange(startDate,endDate)) { setFailure({epoch:owner.epoch,text:'Choose a valid report range of at most 31 calendar days.'}); setLoading(null); return; }
    if(section === 'schedule' && !validScheduleRange(startDate,endDate)){setFailure({epoch:owner.epoch,text:'Choose a valid schedule range of at most 31 calendar days.'});setLoading(null);return;}
    setLoading({epoch:owner.epoch,request,rangeVersion:section === 'reports' || section === 'schedule' ? scheduleVersion : undefined});
    try {
      if(section === 'schedule'){
        const data=await read<any>(`/schedule/projects/${encodeURIComponent(projectId)}/shifts?start=${startDate}&end=${endDate}&expectedActorId=${encodeURIComponent(user!.id)}&expectedCompanyId=${encodeURIComponent(user!.companyId)}`,stillCurrent);
        if(!stillCurrent())return;
        const parsed=parseProjectSchedule(data,{actorId:user!.id,companyId:user!.companyId,projectId,start:startDate,end:endDate});
        commitSnapshot({epoch:owner.epoch,project,section,rows:parsed.shifts,hasMore:parsed.hasMore,range,scheduleVersion});
      } else if (section === 'media') {
        const data = await read<any>(`/media/project/${encodeURIComponent(projectId)}/months`, stillCurrent);
        if (!stillCurrent()) return;
        if (data.success !== true || !Array.isArray(data.months) || data.months.some((month:unknown)=>typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) throw Error();
        commitSnapshot({epoch:owner.epoch,project,section,rows:[...new Set<string>(data.months)]});
      } else if (section === 'files') {
        const response = await api.getProjectFiles(projectId,{id:user!.id,companyId:user!.companyId,role:user!.role},stillCurrent);
        if (!stillCurrent() || !response.isSessionCurrent()) return;
        const files = readProjectFiles(response.data, projectId,user!.companyId);
        commitSnapshot({epoch:owner.epoch,project,section,rows:files.map(file=>({id:file.id,name:file.name}))});
      } else if (section === 'voice') {
        const data = await read<any>(`/voice/project/${encodeURIComponent(projectId)}`, stillCurrent);
        if (!stillCurrent()) return;
        if (data.success !== true || !Array.isArray(data.notes)) throw Error();
        const rows = data.notes.filter((row:any) => row?.project_id === projectId && row.user_id === user!.id && row.company_id === user!.companyId && typeof row.id === 'string');
        commitSnapshot({epoch:owner.epoch,project,section,rows});
      } else {
        const data = await read<any>(`/reports/summary?projectId=${encodeURIComponent(projectId)}&startDate=${startDate}&endDate=${endDate}&view=hub`, stillCurrent);
        if (!stillCurrent()) return;
        if (data.success !== true || data.project?.id !== projectId || data.dateRange?.start !== startDate || data.dateRange?.end !== endDate || !data.summary || Array.isArray(data.summary)) throw Error();
        commitSnapshot({epoch:owner.epoch,project,section,summary:data.summary,range,scheduleVersion});
      }
    } catch { if (stillCurrent()) setFailure({epoch:owner.epoch,text:'Could not load project information. Try again.'}); }
    finally { if (stillCurrent()) setLoading(null); }
  };
  const button = (label:string, onPress:()=>void, disabled=false) => <TouchableOpacity accessibilityRole="button" accessibilityLabel={t(label)} disabled={disabled} onPress={onPress} style={{padding:16,backgroundColor:'#182536',marginVertical:5,opacity:disabled?.5:1}}><Text style={{color:'#67E8F9'}}>{t(label)}</Text></TouchableOpacity>;
  return <ScrollView style={{flex:1,backgroundColor:'#0b1220'}} contentContainerStyle={{padding:20,paddingTop:insets.top+20,paddingBottom:insets.bottom+20,gap:10}}>
    {button('Go back',()=>navigation.goBack())}
    <Text style={{color:'#fff',fontSize:24}}>{t('Project hub')}</Text>
    {visible && <Text style={{color:'#fff',fontSize:20}}>{visible.project.name}</Text>}
    {!valid && <Text style={{color:'#fca5a5'}}>{t('Reopen this project from Projects.')}</Text>}
    {valid && failure?.epoch===owner.epoch && <Text accessibilityRole="alert" style={{color:'#fca5a5'}}>{t(failure.text)}</Text>}
    {valid && !visible && button('Retry',()=>void loadProject())}
    {valid && busy && <ActivityIndicator />}
    {visible && <>
      {button('Refresh project access',()=>void loadProject())}
      <View accessibilityRole="tablist" style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
        {hubTabs.map(([section,label]) => <TouchableOpacity key={section} accessibilityRole="tab"
          accessibilityState={{selected:visible.section===section}} onPress={()=>void open(section)}
          style={{padding:12,borderRadius:10,minHeight:44,backgroundColor:visible.section===section?'#164E63':'#182536'}}>
          <Text style={{color:'#E0F2FE',fontWeight:visible.section===section?'700':'400'}}>{t(label)}</Text>
        </TouchableOpacity>)}
      </View>
      {visible.section==='home' && <Text style={{color:'#aab'}}>{t('Choose a project tab.')}</Text>}
      {visible.section==='team' && <><Text style={{color:'#aab'}}>{t('This roster does not grant access, assign schedules or change company roles.')}</Text>
        {!visible.project.archived && rosterManager ? button('Project team',()=>{if(ready())setRosterEpoch(owner.epoch);})
          : <Text style={{color:'#aab'}}>{t('Project team editing requires manager access to an unarchived project.')}</Text>}
      </>}
      {visible.section==='team' && !visible.project.archived && rosterManager && rosterEpoch===owner.epoch && user?.companyId &&
        <ProjectRosterModal key={`${projectId}:${owner.epoch}`} owner={{id:user.id,companyId:user.companyId,role:user.role}}
          project={visible.project} close={()=>setRosterEpoch(null)} />}
      {visible.section==='files' && <>
        {button('Open project files',()=>navigate('ProjectFiles'))}
        {visible.rows?.length===0 && <Text style={{color:'#aab'}}>{t('No project files yet.')}</Text>}
        {visible.rows?.map(row=><Text key={row.id} style={{color:'#fff'}}>{row.name}</Text>)}
      </>}
      {visible.section==='reports' && !manager && <Text style={{color:'#aab'}}>{t('Project reports require manager access.')}</Text>}
      {visible.section==='media' && <>{button('Photo album',()=>navigate('ProjectAlbum'))}{visible.rows?.map(month=><View key={month}><Text style={{color:'#fff'}}>{month}</Text>{button('Photos',()=>openMonth(month,'photo'))}{button('Videos',()=>openMonth(month,'video'))}{button('Voice notes',()=>openMonth(month,'voice_note'))}</View>)}{visible.rows?.length===0&&<Text style={{color:'#fff'}}>{t('No saved media months are available.')}</Text>}</>}
      {visible.section==='voice' && <>{!visible.project.archived && button('Voice Note',()=>navigate('VoiceNote'))}<Text style={{color:'#aab'}}>{t('Only your saved notes. Playback and transcript editing remain in the monthly media library.')}</Text>{button('Monthly media library',()=>void open('media'))}{visible.rows?.length===0&&<Text style={{color:'#fff'}}>{t('No saved voice notes are available.')}</Text>}{visible.rows?.map(row=><View key={row.id}><Text style={{color:'#fff'}}>{typeof row.transcript==='string'&&row.transcript?row.transcript:t('No saved transcript')}</Text><Text style={{color:'#aab'}}>{typeof row.transcription_status==='string'?row.transcription_status:''}</Text></View>)}</>}
      {visible.section==='schedule' && <><Text accessibilityRole="header" style={{color:'#fff',fontSize:20}}>{t('Project schedule')}</Text><Text style={{color:'#aab'}}>{t('Read-only scheduled dates and times, shown as recorded without timezone conversion.')}</Text><TextInput accessibilityLabel={t('Schedule start date')} value={startDate} onChangeText={setStartDate} placeholder={t('YYYY-MM-DD')} style={{color:'#fff',padding:12}}/><TextInput accessibilityLabel={t('Schedule end date')} value={endDate} onChangeText={setEndDate} placeholder={t('YYYY-MM-DD')} style={{color:'#fff',padding:12}}/>{button('Load project schedule',()=>void open('schedule'))}{visible.range===range && visible.scheduleVersion===scheduleVersion && <>{visible.hasMore && <Text accessibilityRole="alert" style={{color:'#fbbf24'}}>{t('Only the first 100 shifts are shown. Narrow the date range. If one day has more than 100 shifts, this view cannot show them all; review the existing Schedule screen.')}</Text>}{visible.rows?.length===0 && <Text style={{color:'#fff'}}>{t('No scheduled shifts in this date range.')}</Text>}{visible.rows?.map(row=><View key={row.id}><Text style={{color:'#fff'}}>{row.name ?? t('Unavailable')}</Text><Text style={{color:'#aab'}}>{row.date} · {row.startTime ?? t('Unavailable')} → {row.endTime ?? t('Unavailable')}</Text></View>)}</>}</>}
      {visible.section==='reports' && manager && <><Text accessibilityRole="header" style={{color:'#fff',fontSize:20}}>{t('Hours and reports')}</Text><Text style={{color:'#aab'}}>{t('Elapsed work hours exclude breaks and are not necessarily approved payroll hours.')}</Text><Text style={{color:'#aab'}}>{t('Read-only report summary. No report is generated or exported.')}</Text><TextInput accessibilityLabel={t('Report start date')} value={startDate} onChangeText={setStartDate} placeholder={t('YYYY-MM-DD')} style={{color:'#fff',padding:12}}/><TextInput accessibilityLabel={t('Report end date')} value={endDate} onChangeText={setEndDate} placeholder={t('YYYY-MM-DD')} style={{color:'#fff',padding:12}}/>{button('Load report summary',()=>void open('reports'))}{visible.range===range&&visible.scheduleVersion===scheduleVersion&&reportFacts.map(key=><Text key={key} style={{color:'#fff'}}>{t(factLabels[key])}: {typeof visible.summary?.[key]==='number'&&Number.isFinite(visible.summary[key])?String(visible.summary[key]):t('Unavailable')}</Text>)}</>}
    </>}
  </ScrollView>;
}
