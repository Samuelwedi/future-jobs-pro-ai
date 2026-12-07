import { useLang } from '../context/LanguageContext';
import { chatPalettes, readChatAppearance, saveChatAppearance, type ChatAppearance } from '../services/chatAppearance';
import MediaAttachment from '../components/MediaAttachment';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  View, Text, StyleSheet, FlatList, TextInput, TouchableOpacity, KeyboardAvoidingView, Keyboard, Platform, Image, ActivityIndicator, ScrollView, AppState, type ViewToken,
} from 'react-native';
import { useNavigation, useRoute, useIsFocused } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import { io, Socket } from 'socket.io-client';
import { API_URL, api } from '../services/api';
import { createChatHistory, emptyHistoryView, HistoryGeneration } from '../utils/chatHistory';
import { chatTextOutbox } from '../services/chatTextOutbox';
import { createChatTextIntent, ChatTextIntent, ChatTextRecord, ChatTextSnapshot, validChatTextReceipt } from '../services/chatTextOutboxStore';
import { useChatSenderPresentation } from '../hooks/useChatSenderPresentation';
import { senderPresentationScope } from '../utils/chatSenderPresentation';
import { createGroupRoster, type RosterState } from '../utils/chatGroupRoster';
import { createMobileDirectTextDelivery, mobileVisibleDeliveryPairs } from '../utils/chatDirectTextDelivery';
import { createMobileViewedSender } from '../utils/chatViewedSender';
import { createMobileViewedConsent, type ConsentState } from '../utils/chatViewedConsent';
import { readViewContext } from '../utils/chatViews';
import { useChatViews } from '../hooks/useChatViews';
import { createMobileViewedRecipient } from '../utils/chatViewedRecipient';
import { sharedChatMonotonicNow, sharedChatReadMeasurementBudget, useSharedChatReadMeasurements } from '../hooks/useSharedChatReadMeasurements';
import { MaterialIcons } from '@expo/vector-icons';

import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';

const WS_URL = API_URL.replace(/\/api\/?$/, '');
type ChatSession = Awaited<ReturnType<typeof api.openChatSession>>;
type ChatOwner = { id: string; companyId: string; role: string };

function validMessage(message: any, roomId: string, companyId: string) {
  return message && typeof message.id === 'string' && message.id.length > 0
    && message.room_id === roomId && message.company_id === companyId
    && typeof message.sender_id === 'string'
    && (message.created_at === null || (typeof message.created_at === 'string' && Number.isFinite(Date.parse(message.created_at))));
}

function mergeMessages(previous: any[], incoming: any[], refreshHistoryPresentation = false) {
  const byId = new Map(previous.map(message => [message.id, message]));
  for (const message of incoming) {
    const history = byId.get(message.id);
    if (!refreshHistoryPresentation || !history || history.sender_id !== message.sender_id
      || history.room_id !== message.room_id || history.company_id !== message.company_id) {
      byId.set(message.id, message);
      continue;
    }
    // The already-rendered row still owns content, media and receipt state.
    // Only the exact matching history row may refresh sender presentation.
    let row = message;
    for (const field of ['sender_name', 'sender_avatar']) {
      const value = history[field];
      if ((value === null || typeof value === 'string') && value !== message[field]) {
        if (row === message) row = { ...message };
        row[field] = value;
      }
    }
    // Only supplement a versionless socket row with accepted history evidence
    // for the identical text. Never overwrite another known version or media.
    if (message.view_version == null && typeof history.view_version === 'string'
      && message.attachment_id === null && history.attachment_id === null
      && typeof message.message === 'string' && message.message === history.message) {
      row = { ...row, view_version: history.view_version };
    }
    byId.set(message.id, row);
  }
  return Array.from(byId.values()).sort((a, b) =>
    (a.created_at === null ? (b.created_at === null ? 0 : 1) : b.created_at === null ? -1
      : Date.parse(a.created_at) - Date.parse(b.created_at)) || a.id.localeCompare(b.id));
}

export default function ChatScreen() {
  const route = useRoute<any>();
  const { user } = useAuth();
  const focused = useIsFocused();
  const roomId = typeof route.params?.roomId === 'string' ? route.params.roomId : '';
  const scope = JSON.stringify([user?.id, user?.companyId, user?.role, roomId]);
  const currentScope = useRef(scope);
  currentScope.current = focused ? scope : '';
  if (!user || !roomId || !focused) return null;
  return <OwnedChat key={scope} user={user} roomId={roomId} roomName={route.params?.roomName}
    scopeCurrent={() => currentScope.current === scope} />;
}

function OwnedChat({ user, roomId, roomName, scopeCurrent }: {
  user: ChatOwner; roomId: string; roomName?: string; scopeCurrent: () => boolean;
}) {
  const { t } = useLang();
  const safeInsets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const mounted = useRef(true);
  const denied = useRef(false);
  const roomScopeRevision = useRef(0);
  const authCurrent = useRef(api.captureSessionGuard()).current;
  const isCurrent = () => mounted.current && !denied.current && scopeCurrent() && authCurrent();
  const [appearance, setAppearance] = useState<ChatAppearance>('midnight');
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [appearanceState, setAppearanceState] = useState<'loading' | 'ready' | 'saving'>('loading');
  const [appearanceProblem, setAppearanceProblem] = useState('');
  const appearanceLifetime = useRef<object | null>(null);
  const appearanceLock = useRef<object | null>(null);
  const palette = chatPalettes[appearance];
  useLayoutEffect(() => {
    const lifetime = {};
    appearanceLifetime.current = lifetime;
    const current = () => appearanceLifetime.current === lifetime && isCurrent();
    void readChatAppearance(user).then(value => {
      if (current()) setAppearance(value);
    }).catch(() => {
      if (current()) setAppearanceProblem('Chat appearance could not be loaded.');
    }).finally(() => {
      if (current()) setAppearanceState('ready');
    });
    return () => { appearanceLifetime.current = null; };
  }, [user.id, user.companyId]);
  const chooseAppearance = async (value: ChatAppearance) => {
    const lifetime = appearanceLifetime.current;
    const current = () => !!lifetime && appearanceLifetime.current === lifetime && isCurrent();
    if (!current() || appearanceState !== 'ready' || appearanceLock.current || value === appearance) return;
    const attempt = {};
    appearanceLock.current = attempt;
    setAppearanceState('saving');
    setAppearanceProblem('');
    try {
      if (await saveChatAppearance(user, value, current) && current()) setAppearance(value);
    } catch {
      if (current()) setAppearanceProblem('Chat appearance could not be saved. Try again.');
    } finally {
      if (appearanceLock.current === attempt) appearanceLock.current = null;
      if (current()) setAppearanceState('ready');
    }
  };
  const sessionRef = useRef<ChatSession | null>(null);
  const sendLock = useRef(false);
  const pendingAdmission = useRef<{ intent: ChatTextIntent; revision: number } | null>(null);
  const outboxViewGeneration = useRef(0);
  const [outbox, setOutbox] = useState<ChatTextSnapshot>({ records: [], problems: [] });
  const [outboxProblem, setOutboxProblem] = useState('');
  const [outboxBusy, setOutboxBusy] = useState(false);
  const outboxLock = useRef(false);
  const [outboxLimit, setOutboxLimit] = useState(10);
  const mediaLock = useRef(false);
  const mediaUncertainRef = useRef(false);
  const draft = useRef({ text: '', revision: 0 });
  const uncertainTexts = useRef(new Set<string>());
  const [uncertainMessages, setUncertainMessages] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [sendStatus, setSendStatus] = useState('');
  const [mediaUncertain, setMediaUncertain] = useState(false);
  const [room,setRoom]=useState<any>(null);
  const [uploading,setUploading]=useState(false);
  const [messages, setMessages] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [connected, setConnected] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const flatListRef = useRef<FlatList>(null);
  const nearBottom = useRef(true);
  const scrollAfterLayout = useRef(false);
  const historyRef = useRef<ReturnType<typeof createChatHistory> | null>(null);
  const [history, setHistory] = useState(emptyHistoryView);
  const visibleDeliveryIds = useRef<string[]>([]);
  const deliveryMessages = useRef<ReadonlyMap<string,any>>(new Map());
  deliveryMessages.current = useMemo(() => new Map(messages.map(row => [row.id,row])), [messages]);
  const deliveryRef = useRef<ReturnType<typeof createMobileDirectTextDelivery> | null>(null);
  const [deliverySnapshot, setDeliverySnapshot] = useState<{ session: ChatSession; rows: ReadonlyMap<string,string> } | null>(null);
  const deliveryRows = AppState.currentState === 'active' && deliverySnapshot?.session === sessionRef.current
    && deliverySnapshot.session.isCurrent() ? deliverySnapshot.rows : null;
  const rosterRef = useRef<ReturnType<typeof createGroupRoster> | null>(null);
  const [rosterAccess, setRosterAccess] = useState<ChatSession | null>(null);
  const [rosterSnapshot, setRosterSnapshot] = useState<{ session: ChatSession; value: RosterState } | null>(null);
  const showRoster = AppState.currentState === 'active' && rosterAccess?.isCurrent() && rosterAccess === sessionRef.current;
  const roster = showRoster && rosterSnapshot?.session === rosterAccess ? rosterSnapshot.value : null;
  const viewedSenderRef = useRef<ReturnType<typeof createMobileViewedSender> | null>(null);
  const [viewedSenderSnapshot,setViewedSenderSnapshot] = useState<{session:ChatSession;rows:ReadonlyMap<string,string>}|null>(null);
  const viewedRows = AppState.currentState === 'active' && viewedSenderSnapshot && viewedSenderSnapshot.session===sessionRef.current
    && viewedSenderSnapshot.session.isCurrent() ? viewedSenderSnapshot.rows : null;
  const viewedRecipientRef = useRef<ReturnType<typeof createMobileViewedRecipient> | null>(null);
  const recipientHistory = useRef(false);
  const sharedRead = useSharedChatReadMeasurements({actor:user.id,current:isCurrent,
    recorder:()=>viewedRecipientRef.current, enabled:()=>recipientHistory.current && room?.is_group === false,
    rendered:()=>deliveryMessages.current, hints:()=>visibleDeliveryIds.current,
  });
  const consentRef = useRef<ReturnType<typeof createMobileViewedConsent> | null>(null);
  const [consentAccess, setConsentAccess] = useState<ChatSession | null>(null);
  const [consentPanel, setConsentPanel] = useState<{ session: ChatSession; state: ConsentState } | null>(null);
  const canShowConsent = room?.is_group === false && AppState.currentState === 'active'
    && consentAccess === sessionRef.current && consentAccess?.isCurrent();
  const viewedConsent = canShowConsent && consentPanel && consentPanel.session === consentAccess ? consentPanel.state : null;
  const senderPresentation = useChatSenderPresentation(messages, user.id, isCurrent, () => sessionRef.current);
  const views = useChatViews({ owner: user, roomId, current: () => isCurrent() && !denied.current,
    session: () => sessionRef.current, rows: messages,
    denied: () => {
      denied.current = true; recipientHistory.current = false; viewedRecipientRef.current?.accept(null); consentRef.current?.accept(null, false); viewedSenderRef.current?.accept(null); deliveryRef.current?.pause(); rosterRef.current?.accept(null); senderPresentation.accept(null); setMessages([]); setRoom(null); setOutbox({ records: [], problems: [] });
      setReady(false); historyRef.current?.dispose(); socketRef.current?.disconnect();
      setError(t('Conversation access is no longer available. Return to conversations to check access.'));
    },
    refreshHistory: rejected => {
      setMessages(previous => previous.filter(row => !rejected.some(message => message.id === row.id && message.viewVersion === row.view_version)));
      historyRef.current?.refresh('initial', true);
    },
  });

  const sharedViewportRef = useRef((view: View|null) => {
    views.viewport.current = view; sharedRead.viewport.current = view; sharedRead.layout();
  }).current;
  const listPresentation = useMemo(() => ({ appearance, senderRows: senderPresentation.rows, deliveryRows, viewedRows }), [appearance, senderPresentation.rows, deliveryRows, viewedRows]);
  const viewabilityConfigCallbackPairs = useRef([
    {viewabilityConfig: views.viewabilityConfig, onViewableItemsChanged: (event: Parameters<ReturnType<typeof useChatViews>['onViewableItemsChanged']>[0]) => {
      views.onViewableItemsChanged(event);
      senderPresentation.viewable(event.viewableItems);
    }},
    // Partial rows matter to lookup priority, not to private viewed/dwell.
    {viewabilityConfig: {itemVisiblePercentThreshold: 1}, onViewableItemsChanged: ({viewableItems}: {viewableItems: ViewToken[]}) => {
      visibleDeliveryIds.current = viewableItems.filter(token => token.isViewable && typeof token.item?.id === 'string')
        .map(token => token.item.id);
      deliveryRef.current?.scheduleVisible();
      viewedSenderRef.current?.schedule();
    }},
  ]).current;
  useEffect(() => { deliveryRef.current?.scheduleVisible(); viewedSenderRef.current?.schedule(); }, [messages]);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => {
      setKeyboardVisible(true);
      if (nearBottom.current) flatListRef.current?.scrollToEnd({ animated: true });
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => { show.remove(); hide.remove(); };
  }, []);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    let socket: Socket | null = null;
    let disposeSocket = () => {};
    let disposeRoomRefresh = () => {};
    const current = () => active && isCurrent() && !denied.current;
    const connect = async () => {
      try {
        const session = await api.openChatSession(roomId, user, current);
        if (!current() || !session.isCurrent()) return;
        sessionRef.current = session;
        setReady(true);
        socket = io(WS_URL, { transports: ['websocket'], auth: { token: session.token } });
        socketRef.current = socket;
        const socketCurrent = () => current() && session.isCurrent();
        let generation = 0;
        let transportConnected = false;
        // Initial and manual HTTP reads remain independent of socket availability.
        const historyCurrent = (requestedGeneration: HistoryGeneration) => socketCurrent()
          && (requestedGeneration === 'initial' || requestedGeneration === generation);
        const ordinary = !roomId.startsWith('support-ticket-');
        const groupRoster = ordinary ? createGroupRoster({
          isCurrent: () => socketCurrent() && AppState.currentState === 'active',
          readGroupMembers: session.readGroupMembers,
        }, value => setRosterSnapshot(value ? {session,value} : null), value => setRosterAccess(value ? session : null)) : null;
        rosterRef.current = groupRoster;
        let shownKind: 'unknown' | 'direct' | 'other' = 'unknown';
        let foreground = AppState.currentState === 'active';
        let visit = 0;
        let pendingVisit: number | null = null;
        let deliveryEpoch = 0;
        let deliveryNeedsHistory = false;
        let deliveryTimer: ReturnType<typeof setInterval> | null = null;
        const foregroundDelivery = () => socketCurrent() && foreground && AppState.currentState === 'active';
        const pollDelivery = (enabled: boolean) => {
          if (enabled && deliveryTimer === null) deliveryTimer = setInterval(() => {
            if (!foregroundDelivery()) return;
            if (deliveryNeedsHistory) {
              if (historyRef.current?.refreshIfIdle()) deliveryNeedsHistory = false;
            } else directDelivery?.refreshSenders();
          }, 5000);
          if (!enabled && deliveryTimer !== null) {
            clearInterval(deliveryTimer);
            deliveryTimer = null;
          }
        };
        const directDelivery = ordinary ? createMobileDirectTextDelivery({
          isCurrent: foregroundDelivery, directTextDelivery: session.directTextDelivery,
        }, rows => setDeliverySnapshot(rows ? {session,rows} : null), pollDelivery,
          () => mobileVisibleDeliveryPairs(deliveryMessages.current, visibleDeliveryIds.current, user.id)) : null;
        deliveryRef.current = directDelivery;
        const visibleMine = () => mobileVisibleDeliveryPairs(deliveryMessages.current, visibleDeliveryIds.current, user.id);
        const viewedSender = ordinary ? createMobileViewedSender({
          isCurrent:foregroundDelivery, readSharedViewed:session.readSharedViewed,
        }, rows => setViewedSenderSnapshot(rows ? {session,rows} : null), visibleMine) : null;
        viewedSenderRef.current = viewedSender;
        let viewedTimer: ReturnType<typeof setInterval> | null = null;
        const setViewedSenderScope = (scope: ReturnType<typeof readViewContext>) => {
          viewedSender?.accept(scope);
          if (!scope && viewedTimer !== null) { clearInterval(viewedTimer); viewedTimer=null; }
          if (scope && viewedTimer === null) viewedTimer = setInterval(() => {
            if (foregroundDelivery() && visibleMine().length) viewedSender?.refresh();
          }, 5000);
        };
        const scopedConsent = ordinary ? createMobileViewedConsent({
          isCurrent: foregroundDelivery, directViewedConsent: session.directViewedConsent,
        }, state => {
          sharedRead.cover('receipt-settings',state!==null);
          setConsentPanel(state ? {session,state} : null);
        }, available => setConsentAccess(available ? session : null)) : null;
        consentRef.current = scopedConsent;
        const recipient = ordinary ? createMobileViewedRecipient(session, sharedChatMonotonicNow,
          () => foregroundDelivery() && recipientHistory.current && sharedRead.eligible(), sharedChatReadMeasurementBudget,sharedRead.exactPair) : null;
        viewedRecipientRef.current = recipient;
        const invalidateConsent = () => {
          recipientHistory.current=false;
          recipient?.accept(null);
          sharedRead.breakContinuity(true);
          scopedConsent?.accept(null, false);
          setViewedSenderScope(null);
        };
        const pauseDelivery = () => { deliveryEpoch++; deliveryNeedsHistory=false; directDelivery?.pause(); };
        const deliveryReads = new WeakMap<object, number>();

        const refreshRoom = (initial = false) => {
          if (!socketCurrent() || !foreground || pendingVisit === visit
            || (!initial && (!ordinary || shownKind === 'other'))) return;
          const requestVisit = visit;
          const revision = roomScopeRevision.current;
          const roomCurrent = () => socketCurrent() && foreground && visit === requestVisit
            && roomScopeRevision.current === revision;
          pendingVisit = requestVisit;
          void session.readRoom(roomCurrent).then(data => {
            if (!roomCurrent() || data?.success !== true || data.room?.id !== roomId) return;
            if (shownKind === 'unknown') {
              shownKind = ordinary && data.room.is_group === false ? 'direct' : 'other';
              setRoom(data.room);
            } else if (shownKind === 'direct' && data.room.is_group === false) {
              // Refresh presentation only. Never restore old group/photo-edit authority.
              setRoom((previous: any) => roomCurrent() && previous?.id === roomId && previous.is_group === false
                ? { ...previous, other_user_name: data.room.other_user_name, other_user_avatar: data.room.other_user_avatar }
                : previous);
            }
          }).catch(cause => { if (roomCurrent()) views.failed(cause); }).finally(() => {
            if (pendingVisit === requestVisit) pendingVisit = null;
          });
        };
        const appState = AppState.addEventListener('change', state => {
          const next = state === 'active';
          if (next === foreground) return;
          foreground = next;
          visit++;
          if (next) {
            refreshRoom(shownKind === 'unknown');
            if (directDelivery) historyRef.current?.refresh();
          } else {
            pauseDelivery();
            groupRoster?.close();
            invalidateConsent();
          }
        });
        disposeRoomRefresh = () => {
          appState.remove(); groupRoster?.dispose(); directDelivery?.dispose();
          pollDelivery(false);
          if (viewedRecipientRef.current === recipient) { recipientHistory.current = false; viewedRecipientRef.current = null; }
          recipient?.dispose();
          scopedConsent?.dispose();
          setViewedSenderScope(null);
          viewedSender?.dispose();
          if (viewedSenderRef.current === viewedSender) viewedSenderRef.current = null;
          if (consentRef.current === scopedConsent) consentRef.current = null;
          if (deliveryRef.current === directDelivery) deliveryRef.current = null;
          if (rosterRef.current === groupRoster) rosterRef.current = null;
        };
        const historyController = createChatHistory({
          read: async (page, requestCurrent) => {
            const epoch = foregroundDelivery() ? deliveryEpoch : null;
            const result = await session.readMessages({ ...page, views: ordinary }, requestCurrent);
            if (ordinary && epoch !== null && result && typeof result === 'object') deliveryReads.set(result, epoch);
            return result;
          },
          accepted: data => {
            const changed = views.history(data) === true;
            const presentation = senderPresentationScope(data, user, roomId);
            senderPresentation.accept(presentation);
            groupRoster?.accept(!changed && data?.groupMemberPresentationAvailable === true ? presentation : null);
            const fromCurrentVisit = data && foregroundDelivery() && deliveryReads.get(data) === deliveryEpoch;
            const deliveryScope = fromCurrentVisit && data.success === true && data.directTextDeliveryAvailable === true
              ? readViewContext(data.viewContext, user, roomId) : null;
            const consentScope = !changed && fromCurrentVisit && data.success === true && data.directTextViewedSettingsAvailable === true
              ? readViewContext(data.viewContext, user, roomId) : null;
            scopedConsent?.accept(consentScope, Boolean(consentScope) && data?.directTextViewedAvailable === true);
            setViewedSenderScope(!changed && fromCurrentVisit && data.success === true && data.directTextViewedAvailable === true
              ? readViewContext(data.viewContext, user, roomId) : null);
            const sharedScope = !changed && fromCurrentVisit && data.success === true &&
              data.directTextViewedAvailable === true && data.directTextViewedSettingsAvailable === true
                ? readViewContext(data.viewContext,user,roomId) : null;
            const wasEnabled=recipientHistory.current;
            recipientHistory.current=Boolean(sharedScope);
            if (wasEnabled!==recipientHistory.current) sharedRead.breakContinuity(true);
            recipient?.accept(sharedScope,Array.isArray(data?.messages)?data.messages:[],false);
            if (changed) {
              visibleDeliveryIds.current = [];
              pauseDelivery();
              if (deliveryScope) { deliveryNeedsHistory=true; pollDelivery(true); }
              roomScopeRevision.current++;
              visit++; shownKind = 'unknown';
              setMessages([]); setRoom(null);
              refreshRoom(true);
            } else directDelivery?.accept(deliveryScope, data?.messages);
            return changed;
          },
          current: historyCurrent,
          valid: message => validMessage(message, roomId, user.companyId),
          merge: rows => setMessages(previous => mergeMessages(rows, previous, ordinary)),
          publish: setHistory,
          failed: cause => {
            if (socketCurrent()) { invalidateConsent(); if (directDelivery) pauseDelivery(); }
            views.failed(cause);
            if (socketCurrent()) setError(previous => previous || t("Conversation could not be loaded"));
          },
          recovered: () => setError(previous => previous === t("Conversation could not be loaded") ? '' : previous),
        });
        historyRef.current = historyController;
        const invalidateConnection = () => {
          generation++;
          transportConnected = false;
          historyController.invalidate();
        };
        const onConnect = () => {
          if (!socketCurrent()) { socket?.disconnect(); return; }
          if (transportConnected) return;
          transportConnected = true;
          const joinedGeneration = ++generation;
          let acknowledged = false;
          socket?.emit('join-room', roomId, (result: any) => {
            if (acknowledged || !transportConnected || !historyCurrent(joinedGeneration)) return;
            acknowledged = true;
            if (result?.success !== true) setError(previous => previous || t("Could not join conversation"));
            else {
              setConnected(true);
              setError(previous => previous === t("Could not join conversation") || previous === t("Message connection failed") ? '' : previous);
              historyController.refresh(joinedGeneration);
              if (joinedGeneration > 1) refreshRoom();
            }
          });
        };
        const onDisconnect = () => {
          invalidateConnection();
          if (socketCurrent()) { invalidateConsent(); pauseDelivery(); }
          if (socketCurrent()) setConnected(false);
        };
        const onConnectError = () => {
          invalidateConnection();
          if (socketCurrent()) {
            invalidateConsent();
            pauseDelivery();
            setConnected(false);
            setError(previous => previous || t("Message connection failed"));
          }
        };
        const onMessage = (message: any) => {
          if (!socketCurrent() || !transportConnected || !validMessage(message, roomId, user.companyId)) return;
          setMessages(previous => mergeMessages(previous, [message]));
          if (deliveryTimer !== null) deliveryNeedsHistory = true;
          // Scroll only after layout and only if the reader was already at the end.
          scrollAfterLayout.current = nearBottom.current;
        };
        socket.on('connect', onConnect);
        socket.on('disconnect', onDisconnect);
        socket.on('connect_error', onConnectError);
        socket.on('new-message', onMessage);
        disposeSocket = () => {
          invalidateConnection();
          socket?.off('connect', onConnect);
          socket?.off('disconnect', onDisconnect);
          socket?.off('connect_error', onConnectError);
          socket?.off('new-message', onMessage);
        };
        refreshRoom(true);
        historyController.refresh('initial');
      } catch {
        if (current()) setError(t("Conversation could not be loaded"));
      }
    };
    void connect();
    return () => {
      active = false;
      mounted.current = false;
      sessionRef.current = null;
      historyRef.current?.dispose();
      historyRef.current = null;
      disposeRoomRefresh();
      disposeSocket();
      if (socketRef.current === socket) socketRef.current = null;
      socket?.emit('leave-room', roomId);
      socket?.disconnect();
    };
  }, []);

  const changeInput = (text: string) => {
    draft.current = { text, revision: draft.current.revision + 1 };
    setInput(text);
  };

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const generation = ++outboxViewGeneration.current;
      const current = () => active && isCurrent() && generation === outboxViewGeneration.current;
      try {
        const result = await chatTextOutbox.snapshot(user, () => { if (!current()) throw new Error('Conversation changed.'); });
        if (!current()) return;
        setOutbox({ records: result.records.filter(record => record.roomId === roomId),
          problems: result.problems.filter(problem => !problem.roomId || problem.roomId === roomId) });
        const saved = result.records.filter(record => record.roomId === roomId && record.state === 'saved' && validChatTextReceipt(record, record.receipt));
        if (saved.length) setMessages(previous => mergeMessages(previous, saved.map(record => record.receipt.message)));
        setOutboxProblem('');
      } catch { if (current()) setOutboxProblem(t('Saved text could not be loaded. Nothing has been discarded.')); }
    };
    const unsubscribe = chatTextOutbox.subscribe(() => { void refresh(); });
    void refresh();
    return () => { active = false; outboxViewGeneration.current++; unsubscribe(); };
  }, []);

  const recoverText = async (record: ChatTextRecord, mode: 'check' | 'retry' | 'dismiss') => {
    if (outboxLock.current || !isCurrent()) return;
    outboxLock.current = true; setOutboxBusy(true); setOutboxProblem('');
    try {
      if (mode === 'dismiss') await chatTextOutbox.dismiss(record, isCurrent);
      else await chatTextOutbox.retry(record, mode === 'check');
      if (!isCurrent()) return;
      // Clear only the unchanged draft whose original admission was ambiguous.
      // Newer edits (including same words retyped) remain owned by the composer.
      const pending = pendingAdmission.current;
      if (pending?.intent.requestKey === record.requestKey) {
        const snapshot = await chatTextOutbox.snapshot(user, () => { if (!isCurrent()) throw new Error('Conversation changed.'); });
        if (!isCurrent()) return;
        const retained = snapshot.records.find(item => item.requestKey === record.requestKey);
        if (retained && !retained.reason?.startsWith('Local save')) {
          if (draft.current.revision === pending.revision) changeInput('');
          pendingAdmission.current = null;
        }
      }
    } catch (cause: any) {
      if (isCurrent()) setOutboxProblem(t(cause?.message || 'Recovery could not be confirmed. The same request is retained.'));
    } finally { outboxLock.current = false; if (isCurrent()) setOutboxBusy(false); }
  };

  const queueOrdinaryText = async (retryOriginal = false) => {
    const raw = draft.current.text;
    const session = sessionRef.current;
    if ((!retryOriginal && (!raw.trim() || raw.length > 5000)) || (retryOriginal && !pendingAdmission.current) || sendLock.current || !isCurrent() || !session?.isCurrent()) return;
    if (pendingAdmission.current && !retryOriginal) {
      setSendStatus(t('An earlier text needs review. Use Retry saving original text before sending this draft.')); return;
    }
    sendLock.current = true;
    setSending(true); setSendStatus(''); setError('');
    try {
      if (!pendingAdmission.current) pendingAdmission.current = { intent: createChatTextIntent(user, roomId, raw), revision: draft.current.revision };
      const admission = pendingAdmission.current;
      await chatTextOutbox.enqueue(admission.intent, isCurrent);
      if (!isCurrent() || !session.isCurrent()) return;
      if (draft.current.revision === admission.revision) changeInput('');
      pendingAdmission.current = null;
      setSendStatus(t('Queued on this device. It will be saved while the app is open and access is available.'));
    } catch (cause: any) {
      if (isCurrent() && session.isCurrent()) setSendStatus(t(cause?.message || 'Local save not confirmed. Retry the same request; your draft is unchanged.'));
    } finally { sendLock.current = false; if (isCurrent() && session.isCurrent()) setSending(false); }
  };

  // Support has its explicit legacy online path. An ordinary queued request
  // never falls back to this path, even if the server rejects keyed support.
  const sendMessage = async () => {
    if (!roomId.startsWith('support-ticket-')) { await queueOrdinaryText(); return; }
    await sendSupportMessage();
  };

  const sendSupportMessage = async () => {
    const message = draft.current.text.trim();
    const session = sessionRef.current;
    if (!message || message.length > 5000 || sendLock.current || uncertainTexts.current.has(message)
      || !isCurrent() || !session?.isCurrent()) return;
    sendLock.current = true;
    const revision = draft.current.revision;
    setSending(true);
    setSendStatus(t("Sending…"));
    setError('');
    try {
      const result = await session.sendMessage(message);
      if (!isCurrent() || !session.isCurrent()) return;
      if (result?.success !== true || !validMessage(result.message, roomId, user.companyId)
        || result.message.sender_id !== user.id || result.message.message !== message) {
        throw Object.assign(new Error('Invalid acknowledgement'), { code: 'CHAT_UNCERTAIN' });
      }
      setMessages(previous => mergeMessages(previous, [result.message]));
      setSendStatus(t("Saved to conversation"));
      // Keep anything typed while the request was pending, even if it was changed
      // back to the same words. React state alone is not a synchronous tap lock.
      if (draft.current.revision === revision) changeInput('');
    } catch (cause: any) {
      if (!isCurrent() || !session.isCurrent()) return;
      if (cause?.code === 'CHAT_NOT_SENT') {
        setSendStatus(t("Not sent. Your draft is unchanged. Nothing was queued."));
      } else {
        uncertainTexts.current.add(message);
        setUncertainMessages(Array.from(uncertainTexts.current));
        setSendStatus('');
      }
    } finally {
      sendLock.current = false;
      if (isCurrent() && session.isCurrent()) setSending(false);
    }
  };

  const uploadAttachment = async (asset: { uri: string; name: string; mimeType?: string; size?: number }, session: ChatSession) => {
    if (!isCurrent() || !session.isCurrent()) return;
    if (asset.size && asset.size > 25 * 1024 * 1024) {
      setError(t("Choose a file smaller than 25 MB"));
      return;
    }
    const result = await session.upload('attachments', asset);
    if (!isCurrent() || !session.isCurrent()) return;
    if (result?.success !== true || !validMessage(result.message, roomId, user.companyId)
      || result.message.sender_id !== user.id || typeof result.message.attachment_id !== 'string'
      || !result.message.attachment_id) throw new Error('Invalid upload acknowledgement');
    setMessages(previous => mergeMessages(previous, [result.message]));
  };

  const chooseAttachment = async (kind: 'file' | 'media' | 'photo') => {
    const session = sessionRef.current;
    if (mediaLock.current || mediaUncertainRef.current || !isCurrent() || !session?.isCurrent()) return;
    mediaLock.current = true;
    sharedRead.cover("chooser",true); views.covered(true);
    setUploading(true);
    setError('');
    let attempted = false;
    try {
      if (kind === 'file') {
        const result = await DocumentPicker.getDocumentAsync({ type: ['image/*', 'video/*', 'audio/*', 'application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'text/plain', 'text/csv'], copyToCacheDirectory: true });
        if (!isCurrent() || !session.isCurrent() || result.canceled) return;
        attempted = true;
        await uploadAttachment(result.assets[0], session);
      } else {
        if (kind === 'photo' && !room?.can_edit_photo) return;
        const result = await ImagePicker.launchImageLibraryAsync(kind === 'photo'
          ? { mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 0.8 }
          : { mediaTypes: ['images', 'videos'], quality: 0.8 });
        if (!isCurrent() || !session.isCurrent() || result.canceled) return;
        const asset = result.assets[0];
        if (asset.type === 'video') {
          attempted = true;
          await uploadAttachment({ uri: asset.uri, name: asset.fileName || 'video.mp4', mimeType: asset.mimeType || 'video/mp4', size: asset.fileSize }, session);
        } else {
          const photo = await ImageManipulator.manipulateAsync(asset.uri, [{ resize: { width: kind === 'photo' ? 512 : Math.min(asset.width || 1920, 1920) } }], { compress: .85, format: ImageManipulator.SaveFormat.JPEG });
          if (!isCurrent() || !session.isCurrent()) return;
          attempted = true;
          if (kind === 'photo') {
            const result = await session.upload('photo', { uri: photo.uri, name: 'photo.jpg', mimeType: 'image/jpeg' });
            if (!isCurrent() || !session.isCurrent()) return;
            if (result?.success !== true || typeof result.avatar_url !== 'string' || !result.avatar_url) throw new Error('Invalid photo acknowledgement');
            setRoom((previous: any) => ({ ...previous, avatar_url: result.avatar_url }));
          } else await uploadAttachment({ uri: photo.uri, name: 'photo.jpg', mimeType: 'image/jpeg' }, session);
        }
      }
    } catch (cause: any) {
      if (!isCurrent() || !session.isCurrent()) return;
      if (!attempted) setError(t("Could not choose media"));
      else if (cause?.code === 'CHAT_NOT_SENT') setError(t("Not sent. Nothing was queued. Check your connection and access."));
      else {
        mediaUncertainRef.current = true;
        setMediaUncertain(true);
        setError(t("Upload not confirmed. Check the conversation or group photo before uploading again. Nothing will retry automatically."));
      }
    } finally {
      mediaLock.current = false;
      sharedRead.cover("chooser",false); views.covered(false);
      if (isCurrent() && session.isCurrent()) setUploading(false);
    }
  };

  const isSupportRoom = roomId.startsWith('support-ticket-');
  const headerTitle = isSupportRoom ? (roomName || t('Chat'))
    : ((room?.is_group ? room.name : room?.other_user_name) || t('Chat'));
  const headerAvatar = isSupportRoom ? (room?.avatar_url || room?.other_user_avatar)
    : (room?.is_group ? room.avatar_url : room?.other_user_avatar);

  const combinedRef = useRef(new WeakMap<object,(view:View|null)=>void>());
  const privateRefOwner = useRef(new Map<string,object>());
  const getCombinedRowRef = (row:any, attach:(view:View|null)=>void) => {
    let callback=combinedRef.current.get(row);
    if (!callback) {
      callback=view=>{
        if(view) {privateRefOwner.current.set(row.id,row);views.rowRef(row.id,view);}
        else if(privateRefOwner.current.get(row.id)===row) {
          privateRefOwner.current.delete(row.id);views.rowRef(row.id,null);
        }
        attach(view);
      };
      combinedRef.current.set(row,callback);
    }
    return callback;
  };
  const renderItem = ({ item }: { item: any }) => {
    const sharedRowRef=sharedRead.rowRef(item);
    const isMine = item.sender_id === user?.id;
    const readByPeer = isMine && item.attachment_id === null && typeof item.view_version === 'string'
      && viewedRows?.get(item.id) === item.view_version;
    const delivered = isMine && item.attachment_id === null && typeof item.view_version === 'string'
      && deliveryRows?.get(item.id) === item.view_version;
    // Canonical presentation is separate from history/socket message fields.
    const currentSender = senderPresentation.rows.get(item.sender_id);
    const avatar = currentSender ? currentSender.avatarUrl : item.sender_avatar;
    const name = currentSender ? currentSender.displayName : (item.sender_name || `${item.first_name || ''} ${item.last_name || ''}`.trim());
    return (
      <View collapsable={false} ref={getCombinedRowRef(item, sharedRowRef)} onLayout={() => sharedRead.breakContinuity()} style={[styles.bubble, isMine ? styles.myBubble : styles.otherBubble, {backgroundColor: isMine ? palette.outgoing : palette.incoming}]}>
        {!isMine && avatar && <Image source={{uri:avatar}} style={{width:28,height:28,borderRadius:14,marginBottom:5}} />}
        {!isMine && <Text style={[styles.sender, {color: palette.accent}]}>{name || t("Team member")}</Text>}
        {item.message?<Text style={styles.message}>{item.message}</Text>:null}
        {item.attachment_id && <MediaAttachment sessionCurrent={isCurrent} onViewerVisibilityChange={visible => { sharedRead.cover('viewer:'+item.id,visible); views.covered(visible,item.id); }} path={`/chat/attachments/${item.attachment_id}/content`} name={item.attachment_name || 'attachment'} mime={item.attachment_type || 'application/octet-stream'}/>}
        <Text style={styles.time}>{item.created_at === null ? t('Time unavailable') : new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}{readByPeer ? ` · ${t('Read')}` : delivered ? ` · ${t('Delivered')}` : ''}</Text>
      </View>
    );
  };

  return (
    <KeyboardAvoidingView keyboardVerticalOffset={0} style={[styles.container, {backgroundColor: palette.background}]} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <View style={[styles.header, { paddingTop: safeInsets.top + 16 }]}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("Go back")} style={{ minWidth: 48, minHeight: 48, justifyContent: 'center' }} onPress={() => navigation.goBack()}>
          <MaterialIcons name="arrow-back" size={24} color="#FFF" />
        </TouchableOpacity>
        <View style={{flex:1,marginLeft:16}}><Text style={styles.headerTitle}>{headerTitle}</Text><Text style={{color:connected?'#55D66B':'#FFB020',fontSize:11}}>{connected?'LIVE':'RECONNECTING'}</Text></View>
        {headerAvatar?<Image source={{uri:headerAvatar}} style={{width:40,height:40,borderRadius:20}}/>:null}
        {room?.can_edit_photo && <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("Change group photo")} disabled={!ready || uploading || mediaUncertain} onPress={() => void chooseAttachment('photo')}><MaterialIcons name="add-a-photo" size={24} color="#67E8F9" /></TouchableOpacity>}
      </View>
      {showRoster && room?.is_group === true && <View style={styles.appearancePanel}>
        <TouchableOpacity accessibilityRole="button" accessibilityState={{expanded:!!roster}} style={styles.appearanceButton}
          onPress={() => roster ? rosterRef.current?.close() : rosterRef.current?.read()}>
          <Text style={styles.historyText}>{t('Group members')}</Text>
        </TouchableOpacity>
        {roster?.kind === 'loading' && <ActivityIndicator accessibilityLabel={t('Loading group members…')} color="#67E8F9" />}
        {roster?.kind === 'unavailable' && <>
          <Text accessibilityLiveRegion="polite" style={styles.status}>{t('Group members could not be loaded.')}</Text>
          <TouchableOpacity accessibilityRole="button" style={styles.appearanceButton} onPress={() => rosterRef.current?.read()}>
            <Text style={styles.historyText}>{t('Retry loading group members')}</Text>
          </TouchableOpacity>
        </>}
        {roster?.kind === 'ready' && <>
          {roster.roster.capped && <Text style={styles.status}>{t('Showing the first 101 members.')}</Text>}
          <ScrollView style={{maxHeight:164}} keyboardShouldPersistTaps="handled">
            {roster.roster.members.map(member => <View key={member.userId} style={{flexDirection:'row',alignItems:'center',gap:8,minHeight:36}}>
              {member.avatarUrl ? <Image accessible={false} source={{uri:member.avatarUrl}} style={{width:28,height:28,borderRadius:14}} />
                : <MaterialIcons name="person" size={26} color="#ACBDCC" />}
              <Text style={[styles.historyText,{flexShrink:1}]}>{member.displayName || t('Group member')}{member.userId === user.id ? ' ' + t('(you)') : ''}</Text>
            </View>)}
          </ScrollView>
          <TouchableOpacity accessibilityRole="button" style={styles.appearanceButton} onPress={() => rosterRef.current?.read()}>
            <Text style={styles.historyText}>{t('Refresh members')}</Text>
          </TouchableOpacity>
        </>}
      </View>}
      {canShowConsent && <View style={styles.appearancePanel}>
        <TouchableOpacity accessibilityRole="button" accessibilityState={{expanded:!!viewedConsent}} style={styles.appearanceButton}
          onPress={() => { sharedRead.cover('receipt-settings',!viewedConsent);
            if (viewedConsent) consentRef.current?.close(); else consentRef.current?.open(); }}>
          <Text style={styles.historyText}>{t('Read receipts for this chat')}</Text>
        </TouchableOpacity>
        {viewedConsent && <>
          <Text style={styles.status}>{t('Sharing is optional. Turning it off removes the read receipts you shared in this chat.')}</Text>
          {(viewedConsent.kind === 'loading' || viewedConsent.kind === 'saving') &&
            <ActivityIndicator accessibilityLabel={t('Checking read receipts')} color="#67E8F9" />}
          {viewedConsent.kind === 'unavailable' && <>
            <Text accessibilityLiveRegion="polite" style={styles.status}>{t('Read-receipt setting was not confirmed.')}</Text>
            <TouchableOpacity accessibilityRole="button" style={styles.appearanceButton} onPress={() => consentRef.current?.refresh()}>
              <Text style={styles.historyText}>{t('Check read-receipt setting')}</Text>
            </TouchableOpacity>
          </>}
          {viewedConsent.kind === 'ready' && <>
            {viewedConsent.paused && <Text style={styles.status}>{t('Sharing is paused.')}</Text>}
            <TouchableOpacity accessibilityRole="switch" accessibilityState={{checked:viewedConsent.enabled, disabled:viewedConsent.paused && !viewedConsent.enabled}}
              disabled={viewedConsent.paused && !viewedConsent.enabled} style={styles.appearanceButton}
              onPress={() => consentRef.current?.change(!viewedConsent.enabled)}>
              <Text style={styles.historyText}>{t('Share read receipts')}</Text>
            </TouchableOpacity>
          </>}
        </>}
      </View>}
      {ready && <View style={styles.appearancePanel}>
        <TouchableOpacity accessibilityRole="button" accessibilityState={{expanded: appearanceOpen}}
          onPress={() => {sharedRead.cover('appearance-settings',!appearanceOpen);setAppearanceOpen(open => !open);}} style={styles.appearanceButton}>
          <Text style={{color: palette.accent, fontWeight: '600'}}>{t('Chat appearance (this device)')}</Text>
        </TouchableOpacity>
        {appearanceOpen && <>
          <View accessibilityRole="radiogroup" accessibilityLabel={t('Chat appearance (this device)')} style={styles.appearanceChoices}>
            {(Object.keys(chatPalettes) as ChatAppearance[]).map(value =>
              <TouchableOpacity key={value} accessibilityRole="radio" disabled={appearanceState !== 'ready'}
                accessibilityState={{checked: appearance === value, disabled: appearanceState !== 'ready'}}
                onPress={() => void chooseAppearance(value)}
                style={[styles.appearanceChoice, {borderColor: appearance === value ? palette.accent : '#888'}]}>
                <Text style={{color: '#FFF', fontWeight: appearance === value ? '700' : '400'}}>
                  {appearance === value ? '✓ ' : ''}{t(chatPalettes[value].label)}
                </Text>
              </TouchableOpacity>)}
          </View>
          {appearanceProblem ? <Text accessibilityLiveRegion="polite" style={styles.status}>{t(appearanceProblem)}</Text> : null}
        </>}
      </View>}
      {!roomId.startsWith('support-ticket-') && <View style={{ paddingHorizontal: 16, paddingVertical: 6 }}>
        <Text accessibilityLiveRegion="polite" style={styles.historyText}>{views.count
          ? t('Messages not marked read: {count}', { count: views.count.unviewedCountCapped ? '99+' : String(views.count.unviewedCount) })
          : t('Read count unavailable')}</Text>
        <Text style={{ color: '#AAA', fontSize: 12 }}>{t('Private to you. Previous views were not recorded.')}</Text>
      </View>}
      {error?<Text style={{color:'#FF718B',paddingHorizontal:16,paddingVertical:8}}>{error}</Text>:null}
      {sendStatus ? <Text accessibilityLiveRegion="polite" style={styles.status}>{sendStatus}</Text> : null}
      {uncertainMessages.length > 0 ? <View style={{ paddingHorizontal: 16 }}>
        <Text style={styles.status}>{t("Send not confirmed. Do not resend these messages: they may already be saved. Nothing will retry automatically.")}</Text>
        {uncertainMessages.map(message => <Text key={message} style={styles.status}>{message}</Text>)}
      </View> : null}
      {pendingAdmission.current ? <View style={{ paddingHorizontal: 16 }}>
        <Text style={styles.status}>{t('Original text awaiting local confirmation:')} {pendingAdmission.current.intent.text}</Text>
        <TouchableOpacity accessibilityRole="button" disabled={sending} onPress={() => void queueOrdinaryText(true)}><Text style={styles.historyText}>{t('Retry saving original text')}</Text></TouchableOpacity>
      </View> : null}
      {outboxProblem ? <Text accessibilityLiveRegion="polite" style={styles.status}>{outboxProblem}</Text> : null}
      {outbox.records.length || outbox.problems.length ? <ScrollView style={{ maxHeight: 190 }} contentContainerStyle={{ paddingHorizontal: 16 }} keyboardShouldPersistTaps="handled">
        <Text style={styles.historyText}>{t('Text outbox on this device')}</Text>
        {outbox.problems.map(problem => <Text key={problem.storageKey} style={styles.status}>{t(problem.reason)}</Text>)}
        {outbox.records.slice(0, outboxLimit).map(record => <View key={record.requestKey} style={{ paddingVertical: 6 }}>
          <Text style={styles.message}>{record.text}</Text>
          <Text accessibilityLiveRegion="polite" style={styles.status}>{record.state === 'saved' ? t('Saved to conversation. Delivery and reading are not confirmed.')
            : record.state === 'queued' ? t('Queued on this device') : record.state === 'sending' ? t('Sending or awaiting saved-status recovery…')
              : record.state === 'uncertain' ? t('Save not confirmed. Same request retained.') : t('Needs review. Automatic sending paused.')}</Text>
          {record.reason ? <Text style={styles.status}>{record.reason === 'unavailable' ? t('The original saved message is unavailable. This request will not be recreated.')
            : record.reason === 'conflict' ? t('This key conflicts with the saved request. Only status recovery is allowed.') : t(record.reason)}</Text> : null}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
            {record.state === 'saved' ? <><TouchableOpacity accessibilityRole="button" disabled={outboxBusy} onPress={() => void recoverText(record, 'dismiss')}><Text style={styles.historyText}>{t('Dismiss saved receipt')}</Text></TouchableOpacity>
                {record.reason ? <TouchableOpacity accessibilityRole="button" disabled={outboxBusy} onPress={() => void recoverText(record, 'retry')}><Text style={styles.historyText}>{t('Recover local saved receipt')}</Text></TouchableOpacity> : null}</>
              : <>
                <TouchableOpacity accessibilityRole="button" disabled={outboxBusy} onPress={() => void recoverText(record, 'check')}><Text style={styles.historyText}>{t('Check saved status')}</Text></TouchableOpacity>
                {!record.stopPost ? <TouchableOpacity accessibilityRole="button" disabled={outboxBusy} onPress={() => void recoverText(record, 'retry')}><Text style={styles.historyText}>{t('Retry same request')}</Text></TouchableOpacity> : null}
              </>}
          </View>
        </View>)}
        {outbox.records.length > outboxLimit ? <TouchableOpacity accessibilityRole="button" onPress={() => setOutboxLimit(value => value + 10)}><Text style={styles.historyText}>{t('Show more saved requests')}</Text></TouchableOpacity> : null}
      </ScrollView> : null}
      <View style={styles.historyControls}>
        {history.busy ? <ActivityIndicator accessibilityLabel={t("Loading conversation history")} color="#67E8F9" /> : null}
        {history.problem ? <>
          <Text style={styles.status}>{history.problem === 'cursor'
            ? t("History position expired. Refresh to continue; loaded messages will stay visible.")
            : history.problem === 'metadata' ? t("History completeness could not be verified. Refresh to try again.")
              : t("History could not be loaded. Try again.")}</Text>
          <TouchableOpacity accessibilityRole="button" disabled={history.busy} onPress={() => historyRef.current?.retry()} style={styles.historyButton}>
            <Text style={styles.historyText}>{history.problem === 'load' ? t("Retry history") : t("Refresh history")}</Text>
          </TouchableOpacity>
        </> : <>
          {history.gaps > 0 ? <TouchableOpacity accessibilityRole="button" disabled={history.busy} onPress={() => historyRef.current?.continueRecovery()} style={styles.historyButton}>
            <Text style={styles.historyText}>{t("Continue recovering missed messages")}</Text>
          </TouchableOpacity> : null}
          {history.hasOlder ? <TouchableOpacity accessibilityRole="button" disabled={history.busy} onPress={() => historyRef.current?.older()} style={styles.historyButton}>
            <Text style={styles.historyText}>{t("Load older messages")}</Text>
          </TouchableOpacity> : history.hasOlder === false && history.gaps === 0 ? <Text style={styles.historyText}>{t("Beginning of conversation")}</Text> : null}
        </>}
      </View>
      <View ref={sharedViewportRef} collapsable={false} style={{ flex: 1, overflow: 'hidden' }} onLayout={() => {sharedRead.layout();views.layout();}}>
      <FlatList ref={flatListRef} data={messages} extraData={listPresentation} renderItem={renderItem} keyExtractor={item => item.id}
        contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        viewabilityConfigCallbackPairs={viewabilityConfigCallbackPairs}
        scrollEventThrottle={16}
        onScroll={({ nativeEvent }) => {
          sharedRead.breakContinuity(); views.scroll();
          nearBottom.current = nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y < 48;
          if (!nearBottom.current) scrollAfterLayout.current = false;
        }}
        onContentSizeChange={() => {
          sharedRead.breakContinuity(); views.layout();
          if (scrollAfterLayout.current && nearBottom.current) flatListRef.current?.scrollToEnd({ animated: true });
          scrollAfterLayout.current = false;
        }}
        onLayout={() => { sharedRead.breakContinuity(); if (keyboardVisible && nearBottom.current) flatListRef.current?.scrollToEnd({ animated: true }); }} />
      </View>
      {uploading && <ActivityIndicator color="#00D4FF" />}
      <View style={[styles.inputBar, { paddingBottom: keyboardVisible ? 12 : Math.max(12, safeInsets.bottom) }]}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("Attach document")} disabled={!ready || uploading || mediaUncertain} onPress={() => void chooseAttachment('file')} style={{padding:8}}><MaterialIcons name="attach-file" size={24} color="#67E8F9" /></TouchableOpacity>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("Attach photo or video")} disabled={!ready || uploading || mediaUncertain} onPress={() => void chooseAttachment('media')} style={{padding:8}}><MaterialIcons name="photo-library" size={24} color="#67E8F9" /></TouchableOpacity>
        <TextInput onFocus={() => sharedRead.input(true)} onBlur={() => sharedRead.input(false)} style={styles.textInput} value={input} onChangeText={changeInput} maxLength={5000} placeholder={t("Message...")} placeholderTextColor="#888" />
        <TouchableOpacity style={[styles.sendBtn,(!ready || !input.trim() || sending || uncertainTexts.current.has(input.trim()))&&{opacity:.5}]} disabled={!ready || !input.trim() || sending || uncertainTexts.current.has(input.trim())} onPress={sendMessage}>
          <Text style={styles.sendText}>{sending ? t('Sending…') : t('Send')}</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  appearancePanel: {paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#425066'},
  appearanceButton: {minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start'},
  appearanceChoices: {flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingBottom: 8},
  appearanceChoice: {minHeight: 44, justifyContent: 'center', borderWidth: 1, borderRadius: 8, paddingHorizontal: 12},

  historyControls: { paddingHorizontal: 16, paddingVertical: 4 },
  historyButton: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  historyText: { color: '#67E8F9', textAlign: 'center' },
  status: { color: '#FFB020', paddingHorizontal: 16, paddingVertical: 6 },
  container: { flex: 1, backgroundColor: '#0A0A0A' },
  header: { flexDirection: 'row', alignItems: 'center', paddingTop: 16, paddingBottom: 16, paddingHorizontal: 20, borderBottomWidth: 1, borderBottomColor: '#333' },
  headerTitle: { flexShrink: 1, color: '#FFF', fontSize: 20, fontWeight: 'bold', marginLeft: 16 },
  listContent: { padding: 16 },
  bubble: { maxWidth: '80%', marginBottom: 12, padding: 12, borderRadius: 12 },
  myBubble: { alignSelf: 'flex-end' },
  otherBubble: { alignSelf: 'flex-start' },
  sender: { color: '#00D4FF', fontSize: 12, marginBottom: 4 },
  message: { color: '#FFF', fontSize: 15 },
  time: { color: '#D5DEE9', fontSize: 10, marginTop: 4, textAlign: 'right' },
  inputBar: { flexDirection: 'row', padding: 12, borderTopWidth: 1, borderTopColor: '#333', alignItems: 'center' },
  textInput: { flex: 1, backgroundColor: '#1A1A1A', borderRadius: 20, paddingHorizontal: 16, paddingVertical: 10, color: '#FFF', marginRight: 10 },
  sendBtn: { backgroundColor: '#00D4FF', borderRadius: 20, paddingHorizontal: 20, paddingVertical: 10 },
  sendText: { color: '#0A0A0A', fontWeight: '600' },
});
