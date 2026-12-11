import { homeGridLayout } from '../utils/responsiveLayout';
import { useOwnDisplayName } from '../hooks/useOwnDisplayName';
import { homeIdentity } from '../utils/homeIdentity';
import {DeviceEventEmitter} from 'react-native';
import {startBackgroundLocation,stopBackgroundLocation} from '../services/backgroundLocation';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView,
  Alert, ActivityIndicator, RefreshControl, AppState,
  useWindowDimensions, Animated, Image,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LanguageContext';
import { api } from '../services/api';
import { MaterialIcons, FontAwesome5, Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import * as Location from 'expo-location';
import { format, startOfMonth, endOfMonth } from 'date-fns';



interface AISuggestion {
  id: string;
  title: string;
  description: string;
  priority: string;
}

interface Shift {
  id: string;
  name: string;
  date: string;
  start_time: string;
  end_time: string;
  project_name?: string;
  project_id?: string;
}

export default function HomeScreen() {
  const { user } = useAuth();
  return <HomeWorkspace key={`${user?.id || ''}:${user?.companyId || ''}:${user?.role || ''}`} />;
}

function HomeWorkspace() {
  const { fontScale } = useWindowDimensions();
  const [contentWidth, setContentWidth] = useState(0);
  const grid = homeGridLayout(contentWidth, fontScale);
  const { user, logout, refreshUser, isLogoutPending } = useAuth();
  const {displayName,refreshDisplayName}=useOwnDisplayName(user,isLogoutPending);
  const [failedAvatar,setFailedAvatar]=useState<string|null>(null);
  const identity=homeIdentity(isLogoutPending()?null:user,displayName);
  const shownAvatar=useRef(identity.avatar);
  shownAvatar.current=identity.avatar;
  const { t, lang } = useLang();
  const navigation = useNavigation<any>();
  const [projects, setProjects] = useState<any[]>([]);
  const [selectedProject, setSelectedProject] = useState<any>(null);
  const [schedules, setSchedules] = useState<Shift[]>([]);
  const [selectedSchedule, setSelectedSchedule] = useState<Shift | null>(null);
  const [selectionMode, setSelectionMode] = useState<'project' | 'schedule'>('project');
  const [aiSuggestions, setAiSuggestions] = useState<AISuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTimeEntry, setActiveTimeEntry] = useState<any>(null);
  const [currentLocation, setCurrentLocation] = useState<Location.LocationObject | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const gpsIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const homeAlive = useRef(true);
  const homeFocused = useRef(false);
  const clockEpoch = useRef(0);
  const clockRead = useRef(0);
  const clockLock = useRef(false);
  const clockNeedsRefresh = useRef(true);
  const clockReady = useRef(false);
  const [clockBusy, setClockBusy] = useState(false);
  const [clockChecked, setClockChecked] = useState(false);
  const [clockNotice, setClockNotice] = useState('');
  const selectionKey = `${selectionMode}:${selectionMode === 'project' ? selectedProject?.id || '' : selectedSchedule?.id || ''}`;
  const selectionRef = useRef(selectionKey);
  selectionRef.current = selectionKey;

  useEffect(() => {
    homeAlive.current = true;
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active') {
        clockEpoch.current += 1;
        clockReady.current = false;
        clockNeedsRefresh.current = true;
        setClockChecked(false);
      } else if (homeFocused.current) void loadActiveEntry();
    });
    return () => { homeAlive.current = false; clockEpoch.current += 1; listener.remove(); };
  }, []);

  const [livePulse, setLivePulse] = useState({ activeWorkers: 0, activeProjects: 0, revenueToday: 0 });

  // ─── Derived clocked‑in status ───
  const isClockedIn = activeTimeEntry !== null;

  const refreshLocation = async () => {
    const epoch = clockEpoch.current;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => homeAlive.current && clockEpoch.current === epoch && sessionCurrent();
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (!current()) return;
      if (status !== 'granted') { setCurrentLocation(null); return; }
      const location = await Location.getCurrentPositionAsync({});
      if (current()) setCurrentLocation(location);
    } catch { if (current()) setCurrentLocation(null); }
  };
  useEffect(() => { void refreshLocation(); }, []);

  useEffect(() => {
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1.05, duration: 1000, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 1000, useNativeDriver: true }),
      ])
    );
    anim.start();
    return () => anim.stop();
  }, []);

  // ─── Timer update ───
  useEffect(() => {
    if (isClockedIn && activeTimeEntry?.clock_in) {
      const startTime = new Date(activeTimeEntry.clock_in);
      if (isNaN(startTime.getTime())) {
        console.error('Invalid clock_in date:', activeTimeEntry.clock_in);
        return;
      }
      const start = startTime.getTime();
      timerRef.current = setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - start) / 1000));
      }, 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      setElapsedSeconds(0);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [isClockedIn, activeTimeEntry]);

  const [gpsStatus,setGpsStatus]=useState(t("GPS status unavailable"));
  useEffect(()=>{const listener=DeviceEventEmitter.addListener('gps-tracking-status',setGpsStatus);return()=>listener.remove();},[]);
  useEffect(()=>{
    let mounted=true;
    if(isClockedIn&&activeTimeEntry?.id&&activeTimeEntry?.project_id&&user?.id){
      setGpsStatus(t("Starting background tracking…"));
      startBackgroundLocation({userId:user.id,timeEntryId:activeTimeEntry.id,projectId:activeTimeEntry.project_id}).catch((e:Error)=>{if(mounted)setGpsStatus(e.message);});
    }else{void stopBackgroundLocation().catch(()=>undefined);setGpsStatus(t("Off clock"));}
    return()=>{mounted=false;};
  },[isClockedIn,activeTimeEntry?.id,user?.id]);
  // Foreground updates remain available if background permission is declined.
  // ─── GPS tracking ───
  useEffect(() => {
    let cancelled = false;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => !cancelled && homeAlive.current && sessionCurrent();
    if (isClockedIn && activeTimeEntry?.id && activeTimeEntry?.project_id && user) {
      gpsIntervalRef.current = setInterval(async () => {
        try {
          const location = await Location.getCurrentPositionAsync({});
          if (!current()) return;
          await api.postForegroundGps({
            userId: user?.id,
            timeEntryId: activeTimeEntry.id,
            projectId: activeTimeEntry.project_id,
            latitude: location.coords.latitude,
            longitude: location.coords.longitude,
            accuracy: location.coords.accuracy,
            altitude: location.coords.altitude,
            speed: location.coords.speed,
            heading: location.coords.heading,
          }, user, current);
        } catch (e) {
          console.error('GPS update error:', e);
        }
      }, 10000);
    } else {
      if (gpsIntervalRef.current) {
        clearInterval(gpsIntervalRef.current);
        gpsIntervalRef.current = null;
      }
    }
    return () => {
      cancelled = true;
      if (gpsIntervalRef.current) clearInterval(gpsIntervalRef.current);
    };
  }, [isClockedIn, activeTimeEntry]);

  // ─── Load functions ───
  const loadData = async () => {
    try {
      const res = await api.get<any>('/projects');
      const loadedProjects = (res.projects || []).filter((p:any) => !p.status || p.status === 'active');
      setProjects(loadedProjects);
      setSelectedProject((current: any) => loadedProjects.find((p:any) => p.id === current?.id) || loadedProjects[0] || null);
      setLivePulse(prev => ({ ...prev, activeProjects: loadedProjects.length }));
    } catch (e) {
      console.error('Failed to load projects:', e);
    } finally {
      setIsLoading(false);
    }
  };

  const loadSchedules = async () => {
    try {
      const today = new Date();
      const start = format(startOfMonth(today), 'yyyy-MM-dd');
      const end = format(endOfMonth(today), 'yyyy-MM-dd');
      const userId = user?.id;
      if (!userId) return;
      const res = await api.get(`/schedule/my-shifts?userId=${userId}&start=${start}&end=${end}`);
      const data = (res as any).data || res;
      const shifts = data.shifts || [];
      const todayUTC = format(new Date(), 'yyyy-MM-dd');
      const todayShifts = shifts.filter((s: Shift) => s.date && s.date.startsWith(todayUTC));
      setSchedules(todayShifts);
      setSelectedSchedule(todayShifts[0] || null);
    } catch (e) {
      console.error('Failed to load schedules:', e);
    }
  };

  const loadAISuggestions = async () => {
    try {
      const res = await api.getAISuggestions();
      setAiSuggestions(res.suggestions || []);
    } catch (e) {
      console.error('Failed to load AI suggestions:', e);
    }
  };

  const loadActiveEntry = async () => {
    if (clockLock.current || !user || !homeAlive.current || !homeFocused.current || AppState.currentState !== 'active') return;
    const sequence = ++clockRead.current;
    const epoch = clockEpoch.current;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => homeAlive.current && homeFocused.current && clockEpoch.current === epoch
      && clockRead.current === sequence && sessionCurrent() && AppState.currentState === 'active';
    clockReady.current = false;
    setClockChecked(false);
    try {
      const data = await api.readActiveClock<any>(user, current);
      if (!current()) return;
      if (data?.success !== true || (data.entry !== null && (typeof data.entry?.id !== 'string' || !data.entry.id || (data.entry.project_id !== null && (typeof data.entry.project_id !== 'string' || !data.entry.project_id)) || typeof data.entry.clock_in !== 'string' || !data.entry.clock_in || !Number.isFinite(new Date(data.entry.clock_in).getTime())))) {
        throw new Error('Invalid active shift response');
      }
      setActiveTimeEntry(data.entry);
      setElapsedSeconds(data.entry ? Math.max(0, Math.floor((Date.now() - new Date(data.entry.clock_in).getTime()) / 1000)) : 0);
      clockNeedsRefresh.current = false;
      clockReady.current = true;
      setClockChecked(true);
      setClockNotice('');
    } catch {
      if (!current()) return;
      clockNeedsRefresh.current = true;
      setClockNotice(t("Shift status could not be confirmed. Refresh before starting or finishing a shift."));
    }
  };

  useFocusEffect(useCallback(() => {
    homeFocused.current = true;
    loadData();
    loadSchedules();
    loadAISuggestions();
    void loadActiveEntry();
    return () => {
      homeFocused.current = false;
      clockEpoch.current += 1;
      clockReady.current = false;
      clockNeedsRefresh.current = true;
      setClockChecked(false);
    };
  }, []));

  // A shared synchronous lock also covers rapid taps before React rerenders.
  const handleClockIn = async () => {
    if (clockLock.current || !clockReady.current || clockNeedsRefresh.current || activeTimeEntry || !user) return;
    let projectId: string;
    let projectName: string | undefined;
    if (selectionMode === 'project') {
      if (!selectedProject?.id) { Alert.alert(t("Select a project first")); return; }
      projectId = selectedProject.id;
      projectName = selectedProject.name;
    } else {
      if (!selectedSchedule) { Alert.alert(t("Select a schedule first")); return; }
      if (selectedSchedule.date?.slice(0,10) !== format(new Date(),'yyyy-MM-dd')) { Alert.alert(t("Schedule unavailable"), t("Choose a shift scheduled for today.")); return; }
      if (!selectedSchedule.project_id) { Alert.alert(t("This schedule has no project")); return; }
      projectId = selectedSchedule.project_id;
      projectName = selectedSchedule.project_name;
    }
    const latitude = currentLocation?.coords.latitude;
    const longitude = currentLocation?.coords.longitude;
    if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90
      || typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
      Alert.alert(t("Location unavailable"), t("Refresh location before starting a shift."));
      return;
    }
    const epoch = clockEpoch.current;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => homeAlive.current && homeFocused.current && clockEpoch.current === epoch
      && sessionCurrent() && AppState.currentState === 'active' && selectionRef.current === selectionKey;
    if (!current()) return;
    clockLock.current = true;
    clockRead.current += 1;
    clockNeedsRefresh.current = true;
    clockReady.current = false;
    setClockBusy(true);
    setClockChecked(false);
    try {
      const res = await api.writeClock<any>('in', { projectId, latitude, longitude }, user, current);
      if (!current()) return;
      if (res?.success !== true || typeof res.timeEntryId !== 'string' || !res.timeEntryId || typeof res.clockIn !== 'string' || !res.clockIn || !Number.isFinite(new Date(res.clockIn).getTime())) {
        throw new Error('Invalid clock-in response');
      }
      // The POST and active-entry endpoints use different field names.
      setActiveTimeEntry({ id: res.timeEntryId, project_id: projectId, project_name: projectName, clock_in: res.clockIn });
      clockNeedsRefresh.current = false;
      clockReady.current = true;
      setClockChecked(true);
      setClockNotice('');
    } catch {
      if (current()) {
        setClockNotice(t("Shift change was not confirmed. Refresh status before trying again."));
        Alert.alert(t("Shift change not confirmed"), t("Shift change was not confirmed. Refresh status before trying again."));
      }
    } finally {
      clockLock.current = false;
      if (homeAlive.current) setClockBusy(false);
    }
  };

  const handleClockOut = async () => {
    if (clockLock.current || !clockReady.current || clockNeedsRefresh.current || !activeTimeEntry?.id || !user) return;
    const timeEntryId = activeTimeEntry.id;
    const epoch = clockEpoch.current;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => homeAlive.current && homeFocused.current && clockEpoch.current === epoch
      && sessionCurrent() && AppState.currentState === 'active';
    if (!current()) return;
    clockLock.current = true;
    clockRead.current += 1;
    clockNeedsRefresh.current = true;
    clockReady.current = false;
    setClockBusy(true);
    setClockChecked(false);
    try {
      const res = await api.writeClock<any>('out', {
        timeEntryId,
        latitude: Number.isFinite(currentLocation?.coords.latitude) && Math.abs(currentLocation!.coords.latitude) <= 90 ? currentLocation!.coords.latitude : null,
        longitude: Number.isFinite(currentLocation?.coords.longitude) && Math.abs(currentLocation!.coords.longitude) <= 180 ? currentLocation!.coords.longitude : null,
      }, user, current);
      if (!current()) return;
      if (res?.success !== true || res.timeEntryId !== timeEntryId || typeof res.clockOut !== 'string' || !res.clockOut || !Number.isFinite(new Date(res.clockOut).getTime())) {
        throw new Error('Invalid clock-out response');
      }
      setActiveTimeEntry(null);
      setElapsedSeconds(0);
      clockNeedsRefresh.current = false;
      clockReady.current = true;
      setClockChecked(true);
      setClockNotice('');
      // Analytics failure must not turn an acknowledged clock-out into a failure.
      void api.recordAIEvent('clock_out', { timeEntryId }).catch(() => undefined);
      Alert.alert(t("Clocked Out"), t("Your time entry has been saved."));
    } catch {
      if (current()) {
        setClockNotice(t("Shift change was not confirmed. Refresh status before trying again."));
        Alert.alert(t("Shift change not confirmed"), t("Shift change was not confirmed. Refresh status before trying again."));
      }
    } finally {
      clockLock.current = false;
      if (homeAlive.current) setClockBusy(false);
    }
  };

  const dismissSuggestion = async (id: string) => {
    await api.dismissSuggestion(id);
    setAiSuggestions(prev => prev.filter(s => s.id !== id));
  };

  const formatElapsed = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const handleScheduleSelect = (schedule: Shift) => {
    setSelectedSchedule(schedule);
    const dateObj = new Date(schedule.date);
    navigation.navigate('Schedule', { selectedDate: dateObj.toISOString() });
  };

  // ─── Quick Action handler (smart project selection) ───
  const handleQuickAction = (action: any) => {
    let projectId = null;
    let timeEntryId = null;

    if (action.needsProject) {
      // If clocked in, use the active project/time entry
      if (isClockedIn && activeTimeEntry?.id && activeTimeEntry?.project_id) {
        projectId = activeTimeEntry.project_id;
        timeEntryId = activeTimeEntry.id;
      } else if (selectedProject) {
        projectId = selectedProject.id;
      } else {
        Alert.alert(t("Select a project first"));
        return;
      }
    }

    navigation.navigate(action.screen, {
      projectId,
      timeEntryId,
      // Pass any extra params if needed
    });
  };

  if (isLoading) {
    return <View style={[investorStyles.screen, investorStyles.loadingCenter]}><ActivityIndicator size="large" color="#67E8F9" /></View>;
  }

  const greeting = t('greeting', { firstName: identity.name });

  const quickActions = [
    { icon: 'photo-camera', color: '#00D4FF', gradient: ['#00D4FF', '#007AFF'], label: 'Photo', screen: 'Camera', needsProject: true },
    { icon: 'microphone', color: '#4CAF50', gradient: ['#4CAF50', '#2E7D32'], label: 'Voice', screen: 'VoiceNote', needsProject: true, IconSet: FontAwesome5 },
    { icon: 'timer', color: '#FF9800', gradient: ['#FF9800', '#F57C00'], label: 'Timesheet', screen: 'Timesheet' },
    { icon: 'event', color: '#9C27B0', gradient: ['#9C27B0', '#7B1FA2'], label: 'Schedule', screen: 'Schedule' },
    { icon: 'chatbubbles', color: '#00BCD4', gradient: ['#00BCD4', '#0097A7'], label: 'Chat', screen: 'ChatList', IconSet: Ionicons },
    { icon: 'map', color: '#4CAF50', gradient: ['#4CAF50', '#388E3C'], label: 'Crew', screen: 'CrewTracking', IconSet: Ionicons },
    { icon: 'folder', color: '#9C27B0', gradient: ['#9C27B0', '#7B1FA2'], label: 'Folders', screen: 'Folders', needsProject: false, IconSet: MaterialIcons },
    { icon: 'construction', color: '#67E8F9', gradient: ['#67E8F9', '#0891B2'], label: 'Tools', screen: 'WorkerTools', needsProject: false, IconSet: MaterialIcons },
  ];

  const todayLabel = new Intl.DateTimeFormat(lang, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date());
  const primaryShift = selectedSchedule || schedules[0];
  const readinessItems = [
    { icon: 'location-on', label: currentLocation ? t("Location ready") : t("Locating…"), color: currentLocation ? '#34D399' : '#FBBF24' },
    { icon: 'event-available', label: t('{count} shifts today', { count: String(schedules.length) }), color: '#67E8F9' },
    { icon: 'folder-open', label: t('{count} active projects', { count: String(projects.length) }), color: '#C4B5FD' },
  ];
  const toolSections = [
    {
      eyebrow: 'WORK & ACTIVITY',
      title: 'Your daily operation',
      tools: [
        ['Crew map', 'location-searching', 'CrewTracking', '#67E8F9'],
        ['Tasks', 'task-alt', 'Tasks', '#FDE68A'],
        ['Time off', 'beach-access', 'PTO', '#C4B5FD'],
        ['History', 'history', 'History', '#93C5FD'],
        ['Project files', 'perm-media', 'Folders', '#67E8F9'],
        ['Worker tools', 'construction', 'WorkerTools', '#67E8F9'],
      ],
    },
    ...(user?.role === 'boss' || user?.role === 'manager' ? [{
      eyebrow: 'COMPANY MANAGEMENT',
      title: 'People, access & operations',
      tools: [
        ['Crew clock', 'more-time', 'CrewClock', '#A7F3D0'],
        ['Kiosk', 'pin', 'Kiosk', '#FDBA74'],
        ['Team & roles', 'admin-panel-settings', 'Team', '#67E8F9'],
        ['Company', 'business', 'CompanySettings', '#A7F3D0'],
        ['Subscription', 'workspace-premium', 'Subscription', '#F9A8D4'],
      ],
    }] : []),
    {
      eyebrow: 'ACCOUNT & HELP',
      title: 'Your account and support',
      tools: [
        ['Profile', 'manage-accounts', 'Profile', '#A7F3D0'],
        ['Security', 'verified-user', 'Security', '#93C5FD'],
        ['Support', 'support-agent', 'Support', '#F9A8D4'],
        ['Contact', 'mail', 'Contact', '#FDE68A'],
        ['Privacy', 'privacy-tip', 'Privacy', '#C4B5FD'],
        ['Terms', 'description', 'Terms', '#FDBA74'],
        ['About', 'info', 'About', '#F9A8D4'],
      ],
    },
  ];

  return (
    <View style={investorStyles.screen}>
      <LinearGradient colors={['#071827', '#050A12', '#03070C']} style={StyleSheet.absoluteFill} />
      <ScrollView
        onLayout={event => setContentWidth(event.nativeEvent.layout.width)}
        contentContainerStyle={investorStyles.scrollContent}
        refreshControl={<RefreshControl refreshing={false} onRefresh={() => { loadData(); loadSchedules(); loadAISuggestions(); loadActiveEntry(); void refreshLocation(); refreshDisplayName(); void refreshUser().catch(()=>{}); }} tintColor="#67E8F9" />}
        showsVerticalScrollIndicator={false}
      >
        <View style={investorStyles.topBar}>
          <View style={investorStyles.identity}>
            <LinearGradient colors={['#67E8F9', '#2563EB']} style={investorStyles.avatar}>
              {identity.avatar && identity.avatar!==failedAvatar
                ? <Image key={identity.avatar} source={{uri:identity.avatar}} style={StyleSheet.absoluteFill} resizeMode="cover" accessible={false}
                    onError={()=>{if(shownAvatar.current===identity.avatar)setFailedAvatar(identity.avatar);}} />
                : <Text style={investorStyles.avatarText}>{identity.initials}</Text>}
            </LinearGradient>
            <View style={{flex:1,minWidth:0}}>
              <Text style={investorStyles.date}>{todayLabel.toUpperCase()}</Text>
              <Text style={investorStyles.greeting} numberOfLines={2} accessibilityLabel={greeting}>{greeting}</Text>
            </View>
          </View>
          <TouchableOpacity accessibilityLabel={t("Open profile")} style={investorStyles.profileButton} onPress={() => navigation.navigate('Profile')}>
            <MaterialIcons name="tune" size={20} color="#C7D3DE" />
          </TouchableOpacity>
        </View>

        <LinearGradient colors={isClockedIn ? ['#123B34', '#0A2726', '#08131F'] : ['#123B55', '#0A2235', '#08131F']} style={investorStyles.heroCard}>
          <View style={investorStyles.heroTopRow}>
            <View style={[investorStyles.statusPill, isClockedIn && investorStyles.statusPillActive]}>
              <View style={[investorStyles.statusDot, isClockedIn && investorStyles.statusDotActive]} />
              <Text style={[investorStyles.statusText, isClockedIn && investorStyles.statusTextActive]}>{isClockedIn ? t("SHIFT IN PROGRESS") : t("READY FOR THE DAY")}</Text>
            </View>
            <MaterialIcons name={isClockedIn ? 'schedule' : 'play-circle-outline'} size={20} color={isClockedIn ? '#A7F3D0' : '#67E8F9'} />
          </View>

          {isClockedIn ? (
            <>
              <Text style={investorStyles.heroEyebrow}>{t("CURRENT SESSION")}</Text>
              <Text style={investorStyles.liveTimer}>{formatElapsed(elapsedSeconds)}</Text>
              <Text style={investorStyles.heroTitle}>{activeTimeEntry.project_name || t("Work in progress")}</Text>
              <Text style={investorStyles.heroCopy}>{t("Your clock session is active. GPS availability is shown below.")}</Text>
              <View style={investorStyles.sessionSignals}>
                <View style={investorStyles.signal}><MaterialIcons name="my-location" size={16} color="#A7F3D0" /><Text style={investorStyles.signalText}>{gpsStatus}</Text></View>
                <View style={investorStyles.signal}><MaterialIcons name="lock-clock" size={16} color="#A7F3D0" /><Text style={investorStyles.signalText}>{t("Evidence live")}</Text></View>
              </View>
              <TouchableOpacity disabled={clockBusy || !clockChecked} style={[investorStyles.clockOutButton, {opacity: clockBusy || !clockChecked ? 0.45 : 1}]} onPress={handleClockOut}><MaterialIcons name="stop-circle" size={21} color="#FFF" /><Text style={investorStyles.clockOutText}>{t("Finish shift")}</Text></TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={investorStyles.heroEyebrow}>{t("YOUR WORKDAY")}</Text>
              <Text style={investorStyles.heroTitle}>{t('Everything ready.\nStart with confidence.')}</Text>
              <Text style={investorStyles.heroCopy}>{t("Choose a project to clock in. A scheduled shift selects its linked project; it does not mark that shift attended.")}</Text>
              <View style={investorStyles.modeSwitch}>
                <TouchableOpacity style={[investorStyles.modeButton, selectionMode === 'project' && investorStyles.modeButtonActive]} disabled={clockBusy} onPress={() => setSelectionMode('project')}><Text style={[investorStyles.modeText, selectionMode === 'project' && investorStyles.modeTextActive]}>{t("Projects")}</Text></TouchableOpacity>
                <TouchableOpacity style={[investorStyles.modeButton, selectionMode === 'schedule' && investorStyles.modeButtonActive]} disabled={clockBusy} onPress={() => setSelectionMode('schedule')}><Text style={[investorStyles.modeText, selectionMode === 'schedule' && investorStyles.modeTextActive]}>{t("Today’s schedule")}</Text></TouchableOpacity>
              </View>

              {selectionMode === 'project' ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={investorStyles.selectorScroll}>
                  {projects.length === 0 ? <Text style={investorStyles.emptySelector}>{t("No active projects")}</Text> : projects.map((project, index) => {
                    const selected = selectedProject?.id === project.id || (!selectedProject && index === 0);
                    return <TouchableOpacity key={project.id || index} disabled={clockBusy} onPress={() => setSelectedProject(project)} style={[investorStyles.selectorCard, selected && investorStyles.selectorCardActive]}><View style={[investorStyles.selectorIcon, selected && investorStyles.selectorIconActive]}><MaterialIcons name="business-center" size={18} color={selected ? '#06121D' : '#67E8F9'} /></View><Text numberOfLines={1} style={[investorStyles.selectorTitle, selected && investorStyles.selectorTitleActive]}>{project.name}</Text><Text numberOfLines={1} style={[investorStyles.selectorMeta, selected && investorStyles.selectorMetaActive]}>{project.client_name || t("Active project")}</Text></TouchableOpacity>;
                  })}
                </ScrollView>
              ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={investorStyles.selectorScroll}>
                  {schedules.length === 0 ? <Text style={investorStyles.emptySelector}>{t("No scheduled shifts today")}</Text> : schedules.map((shift) => {
                    const selected = selectedSchedule?.id === shift.id;
                    return <TouchableOpacity key={shift.id} disabled={clockBusy} onPress={() => { setSelectedSchedule(shift); if (shift.project_id) setSelectedProject(projects.find(p => p.id === shift.project_id)); }} style={[investorStyles.selectorCard, selected && investorStyles.selectorCardActive]}><View style={[investorStyles.selectorIcon, selected && investorStyles.selectorIconActive]}><MaterialIcons name="event" size={18} color={selected ? '#06121D' : '#67E8F9'} /></View><Text numberOfLines={1} style={[investorStyles.selectorTitle, selected && investorStyles.selectorTitleActive]}>{shift.name || t("Scheduled shift")}</Text><Text numberOfLines={1} style={[investorStyles.selectorMeta, selected && investorStyles.selectorMetaActive]}>{shift.start_time} · {shift.project_name || t("Project")}</Text></TouchableOpacity>;
                  })}
                </ScrollView>
              )}
              <TouchableOpacity accessibilityRole="button" disabled={clockBusy} onPress={() => void refreshLocation()} style={{paddingVertical: 12}}>
                <Text style={{color: '#67E8F9'}}>{t("Refresh location")}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[investorStyles.clockInButton, {opacity: !clockBusy && clockChecked && (selectionMode === 'project' ? selectedProject : selectedSchedule) ? 1 : 0.45}]} disabled={clockBusy || !clockChecked || !(selectionMode === 'project' ? selectedProject : selectedSchedule)} onPress={handleClockIn}>
                <LinearGradient colors={['#67E8F9', '#22D3EE']} style={investorStyles.clockInGradient}><View style={investorStyles.clockIcon}><MaterialIcons name="play-arrow" size={21} color="#06121D" /></View><Text style={investorStyles.clockInText}>{t("Clock in to project")}</Text><MaterialIcons name="arrow-forward" size={20} color="#06121D" /></LinearGradient>
              </TouchableOpacity>
            </>
          )}
        </LinearGradient>

        {(clockNotice || !clockChecked) && <View style={{padding: 12}}>
          <Text accessibilityRole="alert" style={{color: '#FDE68A'}}>{clockNotice || t("Refresh shift status before continuing.")}</Text>
          <TouchableOpacity accessibilityRole="button" disabled={clockBusy} onPress={() => { void loadActiveEntry(); void refreshLocation(); }} style={{paddingVertical: 12}}>
            <Text style={{color: '#67E8F9'}}>{clockBusy ? t("Checking shift...") : t("Refresh shift status")}</Text>
          </TouchableOpacity>
        </View>}

        <View style={investorStyles.readinessRow}>
          {readinessItems.map((item) => <View key={item.label} style={investorStyles.readinessItem}><MaterialIcons name={item.icon as any} size={17} color={item.color} /><Text style={investorStyles.readinessText} numberOfLines={1}>{item.label}</Text></View>)}
        </View>

        <View style={investorStyles.sectionHeader}><View><Text style={investorStyles.sectionEyebrow}>{t("LUCY · WORKSPACE INTELLIGENCE")}</Text><Text style={investorStyles.sectionTitle}>{t("Your next best move")}</Text></View><TouchableOpacity onPress={() => navigation.navigate('AIAssistant')}><Text style={investorStyles.viewAll}>{t("Open Lucy")}</Text></TouchableOpacity></View>
        <LinearGradient colors={['#2A2050', '#151225']} style={investorStyles.lucyCard}>
          <View style={investorStyles.lucyTop}>
            <LinearGradient colors={['#C4B5FD', '#8B5CF6']} style={investorStyles.lucyOrb}><MaterialIcons name="graphic-eq" size={26} color="#181027" /></LinearGradient>
            <View style={investorStyles.lucyHeading}><View style={investorStyles.lucyNameRow}><Text style={investorStyles.lucyName}>Lucy</Text><View style={investorStyles.memoryPill}><View style={investorStyles.memoryDot} /><Text style={investorStyles.memoryText}>{t("CONTEXT ON")}</Text></View></View><Text style={investorStyles.lucyMeta}>{t("Connected across your workspace")}</Text></View>
          </View>
          <Text style={investorStyles.lucyBrief}>{aiSuggestions[0]?.description || (primaryShift ? t('You have {count} scheduled shifts today. I can brief you on priorities and conflicts.', { count: String(schedules.length) }) : t("I can summarize active work, find exceptions, and prepare your next actions for approval."))}</Text>
          <View style={investorStyles.lucyActions}>
            <TouchableOpacity style={investorStyles.lucyPrimary} onPress={() => navigation.navigate('AIAssistant')}><MaterialIcons name="auto-awesome" size={17} color="#181027" /><Text style={investorStyles.lucyPrimaryText}>{t("Brief my day")}</Text></TouchableOpacity>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("Talk to Lucy")} style={investorStyles.lucyVoice} onPress={() => navigation.navigate('AIAssistant', { autoRecord: true })}>
              <MaterialIcons name="mic" size={20} color="#DDD6FE" />
              <Text style={investorStyles.lucyVoiceText}>{t("Talk to Lucy")}</Text>
            </TouchableOpacity>
          </View>
        </LinearGradient>

        <View style={investorStyles.sectionHeader}><View><Text style={investorStyles.sectionEyebrow}>{t("CAPTURE THE WORK")}</Text><Text style={investorStyles.sectionTitle}>{t("Create trusted evidence")}</Text></View></View>
        <View style={investorStyles.captureGrid}>
          {[
            { icon: 'photo-camera', label: 'Site photo', meta: 'AI review', color: '#67E8F9', screen: 'Camera' },
            { icon: 'mic', label: 'Voice note', meta: 'Audio + text', color: '#A7F3D0', screen: 'VoiceNote' },
            { icon: 'route', label: 'GPS trail', meta: 'Verified path', color: '#FDE68A', screen: 'GPSPlayback' },
            { icon: 'folder-copy', label: 'Job files', meta: 'Media + docs', color: '#C4B5FD', screen: 'Folders' },
          ].map((action) => (
            <TouchableOpacity key={action.label} style={[investorStyles.captureCard, { width: grid.captureWidth }]} onPress={() => {
              if (action.screen === 'Camera' || action.screen === 'VoiceNote') return handleQuickAction({ ...action, needsProject: true });
              if (action.screen === 'GPSPlayback') {
                return navigation.navigate('GPSPlayback');
              }
              return navigation.navigate(action.screen);
            }}>
              <View style={[investorStyles.captureIcon, { backgroundColor: `${action.color}18` }]}><MaterialIcons name={action.icon as any} size={23} color={action.color} /></View>
              <Text style={investorStyles.captureTitle}>{t(action.label)}</Text><Text style={investorStyles.captureMeta}>{t(action.meta)}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={investorStyles.sectionHeader}><View><Text style={investorStyles.sectionEyebrow}>{t("YOUR WORKSPACE")}</Text><Text style={investorStyles.sectionTitle}>{t("Run the operation")}</Text></View></View>
        <View style={investorStyles.workspaceCard}>
          {[
            ['Projects', 'work', 'Projects', t('{count} active', { count: String(projects.length) })], ['Schedule', 'calendar-month', 'Schedule', t('{count} today', { count: String(schedules.length) })],
            ['Timesheet', 'schedule', 'Timesheet', 'Review time'], ['Team', 'groups', 'Team', 'People & pay'],
            ['Messages', 'forum', 'ChatList', 'Crew chat'], ['Support', 'support-agent', 'Support', 'Customer care'],
          ].filter(([label]) => label !== 'Team' || user?.role === 'boss' || user?.role === 'manager').map(([label, icon, screen, meta], index, list) => (
            <TouchableOpacity key={label} style={[investorStyles.workspaceRow, index === list.length - 1 && investorStyles.workspaceRowLast]} onPress={() => navigation.navigate(screen)}>
              <View style={investorStyles.workspaceIcon}><MaterialIcons name={icon as any} size={20} color="#8FDFF0" /></View><View style={investorStyles.workspaceCopy}><Text style={investorStyles.workspaceTitle}>{t(label)}</Text><Text style={investorStyles.workspaceMeta}>{t(meta)}</Text></View><MaterialIcons name="chevron-right" size={23} color="#52677A" />
            </TouchableOpacity>
          ))}
        </View>

        <View style={investorStyles.sectionHeader}><View><Text style={investorStyles.sectionEyebrow}>{t("ALL TOOLS")}</Text><Text style={investorStyles.sectionTitle}>{t("Everything in one place")}</Text></View></View>
        {toolSections.map(section => (
          <View key={section.eyebrow} style={investorStyles.toolSection}>
            <View style={investorStyles.toolSectionHeading}>
              <Text style={investorStyles.toolSectionEyebrow}>{t(section.eyebrow)}</Text>
              <Text style={investorStyles.toolSectionTitle}>{t(section.title)}</Text>
            </View>
            <View style={investorStyles.toolGrid}>
              {section.tools.map(([label, icon, screen, color]) => (
                <TouchableOpacity key={label} style={[investorStyles.toolCard, { width: grid.toolWidth }]} onPress={() => navigation.navigate(screen)}>
                  <View style={[investorStyles.toolIcon, { backgroundColor: `${color}18` }]}><MaterialIcons name={icon as any} size={21} color={color} /></View>
                  <Text style={investorStyles.toolLabel}>{t(label)}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}

        <View style={investorStyles.footerRow}>{(user?.role === 'boss' || user?.role === 'manager') && <><TouchableOpacity onPress={() => navigation.navigate('CompanySettings')}><Text style={investorStyles.footerLink}>{t("Company settings")}</Text></TouchableOpacity><TouchableOpacity onPress={() => navigation.navigate('PayrollRules')}><Text style={investorStyles.footerLink}>{t("Payroll rules")}</Text></TouchableOpacity><View style={investorStyles.footerDot} /></>}<TouchableOpacity onPress={logout}><Text style={investorStyles.footerLink}>{t("Sign out")}</Text></TouchableOpacity></View>
      </ScrollView>
    </View>
  );

}

const investorStyles = StyleSheet.create({
  loadingCenter: { justifyContent: 'center', alignItems: 'center' },
  screen: { flex: 1, backgroundColor: '#03070C' },
  scrollContent: { paddingTop: 16, paddingHorizontal: 18, paddingBottom: 54 },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 },
  identity: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  avatar: { overflow: 'hidden', width: 45, height: 45, borderRadius: 15, alignItems: 'center', justifyContent: 'center', marginRight: 11 },
  avatarText: { color: '#06121D', fontSize: 16, fontWeight: '900' },
  date: { color: '#6E8398', fontSize: 8, fontWeight: '900', letterSpacing: 1.2 },
  greeting: { color: '#F8FAFC', fontSize: 18, fontWeight: '900', marginTop: 3 },
  profileButton: { width: 42, height: 42, borderRadius: 14, backgroundColor: '#0D1824', borderWidth: 1, borderColor: '#1B3044', alignItems: 'center', justifyContent: 'center' },
  heroCard: { borderRadius: 28, padding: 20, borderWidth: 1, borderColor: '#2C4E63', overflow: 'hidden' },
  heroTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  statusPill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 9, paddingVertical: 6, borderRadius: 20, backgroundColor: '#082B3C' },
  statusPillActive: { backgroundColor: '#113A32' },
  statusDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#22D3EE' },
  statusDotActive: { backgroundColor: '#34D399' },
  statusText: { color: '#A5F3FC', fontSize: 8, fontWeight: '900', letterSpacing: 1 },
  statusTextActive: { color: '#A7F3D0' },
  heroEyebrow: { color: '#67E8F9', fontSize: 9, fontWeight: '900', letterSpacing: 1.5, marginTop: 22 },
  heroTitle: { color: '#F8FAFC', fontSize: 28, lineHeight: 33, fontWeight: '900', letterSpacing: -0.7, marginTop: 7 },
  heroCopy: { color: '#ABC0CF', fontSize: 12, lineHeight: 19, marginTop: 9 },
  liveTimer: { color: '#F8FAFC', fontSize: 40, fontWeight: '900', fontVariant: ['tabular-nums'], letterSpacing: -1.5, marginTop: 7 },
  sessionSignals: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 16 },
  signal: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#071B19', borderRadius: 11, paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1, borderColor: '#1D5548' },
  signalText: { color: '#B7E4D6', fontSize: 10, fontWeight: '700' },
  modeSwitch: { flexDirection: 'row', padding: 3, borderRadius: 14, backgroundColor: '#07131E', borderWidth: 1, borderColor: '#1B3447', marginTop: 19 },
  modeButton: { flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 11 },
  modeButtonActive: { backgroundColor: '#E6FBFF' },
  modeText: { color: '#7E93A6', fontSize: 11, fontWeight: '800' },
  modeTextActive: { color: '#06121D' },
  selectorScroll: { marginTop: 13, marginBottom: 2 },
  selectorCard: { width: 152, padding: 12, marginRight: 9, borderRadius: 16, backgroundColor: '#07131EAA', borderWidth: 1, borderColor: '#1E3A4C' },
  selectorCardActive: { backgroundColor: '#E6FBFF', borderColor: '#B9F4FC' },
  selectorIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0D2A3A', marginBottom: 10 },
  selectorIconActive: { backgroundColor: '#67E8F9' },
  selectorTitle: { color: '#E4EDF4', fontSize: 12, fontWeight: '900' },
  selectorTitleActive: { color: '#06121D' },
  selectorMeta: { color: '#71889C', fontSize: 9, marginTop: 4 },
  selectorMetaActive: { color: '#39566D' },
  emptySelector: { color: '#8194A7', fontSize: 11, paddingVertical: 18 },
  clockInButton: { marginTop: 17, borderRadius: 15, overflow: 'hidden' },
  clockInGradient: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 15 },
  clockIcon: { width: 30, height: 30, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF66' },
  clockInText: { color: '#06121D', fontSize: 13, fontWeight: '900', flex: 1, marginLeft: 10 },
  clockOutButton: { marginTop: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 14, borderRadius: 14, backgroundColor: '#C43A37' },
  clockOutText: { color: '#FFF', fontSize: 13, fontWeight: '900' },
  readinessRow: { flexDirection: 'row', gap: 7, marginTop: 11 },
  readinessItem: { flex: 1, minHeight: 55, justifyContent: 'center', backgroundColor: '#09131D', borderRadius: 14, padding: 9, borderWidth: 1, borderColor: '#172A3C' },
  readinessText: { color: '#9AACBC', fontSize: 8, fontWeight: '700', marginTop: 5 },
  sectionHeader: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', marginTop: 27, marginBottom: 12 },
  sectionEyebrow: { color: '#688096', fontSize: 8, fontWeight: '900', letterSpacing: 1.3 },
  sectionTitle: { color: '#F8FAFC', fontSize: 20, fontWeight: '900', letterSpacing: -0.3, marginTop: 4 },
  viewAll: { color: '#67E8F9', fontSize: 10, fontWeight: '800' },
  lucyCard: { padding: 18, borderRadius: 23, borderWidth: 1, borderColor: '#493B77' },
  lucyTop: { flexDirection: 'row', alignItems: 'center' },
  lucyOrb: { width: 50, height: 50, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  lucyHeading: { flex: 1, marginLeft: 12 },
  lucyNameRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  lucyName: { color: '#F5F3FF', fontSize: 17, fontWeight: '900' },
  lucyMeta: { color: '#958BAE', fontSize: 9, marginTop: 3 },
  memoryPill: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#211A36', borderRadius: 10, paddingHorizontal: 7, paddingVertical: 4 },
  memoryDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: '#A78BFA' },
  memoryText: { color: '#C4B5FD', fontSize: 7, fontWeight: '900' },
  lucyBrief: { color: '#D7D1E5', fontSize: 12, lineHeight: 19, marginTop: 14 },
  lucyActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 9, marginTop: 15 },
  lucyPrimary: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, backgroundColor: '#C4B5FD', borderRadius: 13, paddingVertical: 12 },
  lucyPrimaryText: { color: '#181027', fontSize: 11, fontWeight: '900' },
  lucyVoiceText: { color: '#DDD6FE', flexShrink: 1, fontWeight: '600' },
  lucyVoice: { maxWidth: '100%', flexShrink: 1, minHeight: 48, paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', gap: 6, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: '#2A2243', borderWidth: 1, borderColor: '#514371' },
  captureGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  captureCard: { backgroundColor: '#09131D', borderRadius: 19, padding: 15, borderWidth: 1, borderColor: '#172A3C' },
  captureIcon: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  captureTitle: { color: '#EAF1F6', fontSize: 12, fontWeight: '900', marginTop: 12 },
  captureMeta: { color: '#72879A', fontSize: 9, marginTop: 3 },
  workspaceCard: { backgroundColor: '#09131D', borderRadius: 22, paddingHorizontal: 15, borderWidth: 1, borderColor: '#172A3C' },
  workspaceRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: '#152637' },
  workspaceRowLast: { borderBottomWidth: 0 },
  workspaceIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0D2433' },
  workspaceCopy: { flex: 1, marginLeft: 11 },
  workspaceTitle: { color: '#E7EEF4', fontSize: 12, fontWeight: '800' },
  workspaceMeta: { color: '#6F8498', fontSize: 9, marginTop: 2 },
  toolSection: { marginBottom: 22 },
  toolSectionHeading: { marginBottom: 10, paddingLeft: 2 },
  toolSectionEyebrow: { color: '#67E8F9', fontSize: 8, fontWeight: '900', letterSpacing: 1.25 },
  toolSectionTitle: { color: '#9AACBC', fontSize: 10, fontWeight: '700', marginTop: 3 },
  toolGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  toolCard: { minHeight: 92, backgroundColor: '#09131D', borderRadius: 17, padding: 11, borderWidth: 1, borderColor: '#172A3C' },
  toolIcon: { width: 37, height: 37, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  toolLabel: { color: '#C9D5DF', fontSize: 9, lineHeight: 13, fontWeight: '800', marginTop: 9 },
  footerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginTop: 26 },
  footerLink: { color: '#6E8397', fontSize: 10, fontWeight: '700' },
  footerDot: { width: 3, height: 3, borderRadius: 2, backgroundColor: '#3C5266', marginHorizontal: 10 },
});

