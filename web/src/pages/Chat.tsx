import { getAuthRevision } from '../services/authSession';
import { appearanceKey, CHAT_APPEARANCES, readChatAppearance, saveChatAppearance, type ChatAppearance } from '../services/chatAppearance';
import MediaAttachment from '../components/MediaAttachment';
import React, { useState, useEffect, useRef, useCallback, useLayoutEffect } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import {
  Alert, Avatar, Box, Button, Container, Typography, TextField, IconButton, Paper, CircularProgress, Stack,
} from '@mui/material';
import { Send, ArrowBack, ForumOutlined, AttachFile, AddAPhoto } from '@mui/icons-material';
import { io } from 'socket.io-client';
import { WS_URL } from '../services/api';
import { chatOwnerKey, openChatSession, readChatOwner, type ChatOwner } from '../services/chatSession';
import { createHistoryController, createHistoryState, historyView, mergeHistoryRows, type HistoryView } from '../services/chatHistory';
import { createPrivateViewObserver, parseViewHistory, privateViewLabel, PRIVATE_VIEW_HISTORY_NOTE, type ViewCount } from '../services/chatViews';
import { createWebSenderPresentation, webSenderIds, type ChatSenderRows } from '../services/chatSenderPresentation';
import { createWebDirectTextDelivery, webVisibleDeliveryPairs } from '../services/chatDirectTextDelivery';
import { createWebViewedRecipient, webVisibleViewedPairs } from '../services/chatViewedRecipient';
import { createWebViewedSender } from '../services/chatViewedSender';
import { createWebViewedConsent, type ConsentState } from '../services/chatViewedConsent';
import { createGroupRoster, type RosterState } from '../services/chatGroupRoster';
import { browserTextStore } from '../services/chatTextQueue';
import { createTextRecord, validTextReceipt, type TextRecord, type TextRows } from '../services/chatTextOutbox';
import { readTextAuthorization } from '../services/chatTextTransport';
import { captureChatScroll, restoreChatScroll, type ChatScrollSnapshot } from '../services/chatScroll';

interface Message {
  id: string;
  room_id: string;
  company_id: string;
  sender_id: string;
  sender_name?: string;
  first_name?: string;
  last_name?: string;
  message: string;
  created_at: string | null;
  sender_avatar?: string | null;
  attachment_id?: string | null;
  attachment_name?: string | null;
  attachment_type?: string | null;
  attachment_size?: number | null;
  view_version?: string;
}

type ChatSession = ReturnType<typeof openChatSession>;
type SendAttempt = { message: string; revision: number; session: ChatSession };

function validMessage(message: any, roomId: string, companyId: string, allowUnknownTime = false): message is Message {
  return message && typeof message.id === 'string' && !!message.id && message.room_id === roomId
    && typeof message.company_id === 'string' && !!message.company_id
    // Support rooms use ticket authorization and may belong to another company.
    && (roomId.startsWith('support-ticket-') || message.company_id === companyId)
    && typeof message.sender_id === 'string' && typeof message.message === 'string'
    && ((allowUnknownTime && message.created_at === null)
      || (typeof message.created_at === 'string' && Number.isFinite(Date.parse(message.created_at))));
}

function ChatAttachment({ message, session }: { message: Message; session: ChatSession }) {
  return <MediaAttachment load={() => session.download(message.attachment_id!)} isCurrent={session.isCurrent}
    name={message.attachment_name || 'attachment'} mime={message.attachment_type || 'application/octet-stream'} />;
}

export default function Chat() {
  const { roomId = '' } = useParams<{ roomId: string }>();
  const location = useLocation();
  const [owner, setOwner] = useState(readChatOwner);
  const [authEpoch, setAuthEpoch] = useState(getAuthRevision);
  const scope = JSON.stringify([chatOwnerKey(owner), roomId, authEpoch]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  useEffect(() => {
    const refresh = () => {
      const next = readChatOwner();
      const revision = getAuthRevision();
      if (chatOwnerKey(next) !== chatOwnerKey(owner) || revision !== authEpoch) {
        currentScope.current = '';
        setOwner(next);
        setAuthEpoch(revision);
      }
    };
    const timer = window.setInterval(refresh, 1000);
    window.addEventListener('auth-session-changed', refresh);
    window.addEventListener('auth-user-updated', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('auth-session-changed', refresh);
      window.removeEventListener('auth-user-updated', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [owner, authEpoch]);
  if (!roomId || !owner) return <Alert severity="error">{!roomId ? 'No conversation was selected.' : 'Sign in to use messages.'}</Alert>;
  return <OwnedChat key={scope} user={owner} roomId={roomId} roomName={location.state?.roomName || 'Chat'}
    scopeCurrent={() => currentScope.current === scope && getAuthRevision() === authEpoch && chatOwnerKey(readChatOwner()) === chatOwnerKey(owner)} />;
}

function OwnedChat({ user, roomId, roomName, scopeCurrent }: {
  user: ChatOwner; roomId: string; roomName: string; scopeCurrent: () => boolean;
}) {
  const navigate = useNavigate();
  const isSupport = roomId.startsWith('support-ticket-');
  const pendingEnqueue = useRef<{ record: TextRecord; revision: number } | null>(null);
  const enqueueLock = useRef<object | null>(null);
  const [outbox, setOutbox] = useState<TextRows>({ records: [], invalid: 0 });
  const [queueError, setQueueError] = useState('');
  const mounted = useRef(true);
  const pageActive = useRef(true);
  const foreground = useRef({ active: document.visibilityState !== 'hidden' && document.hasFocus(), epoch: 0 });
  const [viewEpoch, setViewEpoch] = useState(0);
  const denied = useRef(false);
  const isCurrent = () => mounted.current && scopeCurrent() && !denied.current;
  const [appearance, setAppearance] = useState<ChatAppearance>(() => readChatAppearance(user));
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [appearanceError, setAppearanceError] = useState(false);
  const palette = CHAT_APPEARANCES[appearance];
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (isCurrent() && (event.key === null || event.key === appearanceKey(user))) setAppearance(readChatAppearance(user));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [user.id, user.companyId]);
  const chooseAppearance = (value: ChatAppearance) => {
    if (!isCurrent() || value === appearance) return;
    const saved = saveChatAppearance(user, value, isCurrent);
    if (saved) setAppearance(value);
    setAppearanceError(!saved);
  };
  const sessionRef = useRef<ChatSession | null>(null);
  const [deliveryReady,setDeliveryReady] = useState<ChatSession|null>(null);
  const [deliverySnapshot,setDeliverySnapshot] = useState<{session:ChatSession;rows:ReadonlyMap<string,string>}|null>(null);
  const currentDelivery = deliverySnapshot?.session === sessionRef.current && deliverySnapshot.session.isCurrent()
    ? deliverySnapshot.rows : null;
  const deliveryController = useRef<ReturnType<typeof createWebDirectTextDelivery> | null>(null);
  const viewedRecipientRef=useRef<ReturnType<typeof createWebViewedRecipient>|null>(null);
  const viewedSenderRef=useRef<ReturnType<typeof createWebViewedSender>|null>(null);
  const [viewedSenderSnapshot,setViewedSenderSnapshot]=useState<{session:ChatSession;rows:ReadonlyMap<string,string>}|null>(null);
  const currentViewed=viewedSenderSnapshot?.session===sessionRef.current && viewedSenderSnapshot.session.isCurrent()
    ? viewedSenderSnapshot.rows : null;
  const viewedConsentRef = useRef<ReturnType<typeof createWebViewedConsent>|null>(null);
  const [viewedConsentAccess,setViewedConsentAccess] = useState<ChatSession|null>(null);
  const [viewedConsentSnapshot,setViewedConsentSnapshot] = useState<{session:ChatSession;value:ConsentState}|null>(null);
  const showViewedConsent = viewedConsentAccess?.isCurrent() && viewedConsentAccess === sessionRef.current;
  const viewedConsent = showViewedConsent && viewedConsentSnapshot?.session===viewedConsentAccess ? viewedConsentSnapshot.value : null;
  const rosterRef = useRef<ReturnType<typeof createGroupRoster> | null>(null);
  const [rosterAccess, setRosterAccess] = useState<ChatSession | null>(null);
  const [rosterSnapshot, setRosterSnapshot] = useState<{ session: ChatSession; value: RosterState } | null>(null);
  const showRoster = roomId && rosterAccess?.isCurrent() && rosterAccess === sessionRef.current;
  const roster = showRoster && rosterSnapshot?.session === rosterAccess ? rosterSnapshot.value : null;
  const sendLock = useRef<SendAttempt | null>(null);
  const mediaLock = useRef<ChatSession | null>(null);
  const draft = useRef({ text: '', revision: 0 });
  const uncertainTexts = useRef(new Set<string>());
  const mediaUncertainRef = useRef(false);
  const [uncertainMessages, setUncertainMessages] = useState<string[]>([]);
  const [mediaUncertain, setMediaUncertain] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ file: File; photo: boolean } | null>(null);
  const [sendStatus, setSendStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [room, setRoom] = useState<any>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const senderController = useRef<ReturnType<typeof createWebSenderPresentation> | null>(null);
  const [senderSnapshot, setSenderSnapshot] = useState<{ session: ChatSession; rows: ChatSenderRows } | null>(null);
  const senderMessageRows = useRef(messages);
  senderMessageRows.current = messages;
  useEffect(() => { senderController.current?.schedule(); deliveryController.current?.schedule(); viewedSenderRef.current?.schedule(); }, [messages]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const messageListRef = useRef<HTMLDivElement>(null);
  const scrollSnapshot = useRef<ChatScrollSnapshot | null>(null);
  const didInitialScroll = useRef(false);
  const viewsRef = useRef<ReturnType<typeof createPrivateViewObserver> | null>(null);
  const privateMembership = useRef<string | null>(null);
  const chooserOpen = useRef(false);
  const [viewCount, setViewCount] = useState<ViewCount | null>(null);
  const historyState = useRef(createHistoryState());
  const [history, setHistory] = useState<HistoryView>(() => historyView(historyState.current));
  const historyRef = useRef<ReturnType<typeof createHistoryController<Message>> | null>(null);

  const mergeMessages = useCallback((incoming: Message[], kind: 'latest' | 'history' = 'latest') => {
    if (messageListRef.current && !scrollSnapshot.current) {
      scrollSnapshot.current = captureChatScroll(messageListRef.current, kind === 'history');
    }
    setMessages(current => mergeHistoryRows(current, incoming));
  }, []);
  useLayoutEffect(() => {
    const container = messageListRef.current;
    if (!container) return;
    if (scrollSnapshot.current) restoreChatScroll(container, scrollSnapshot.current);
    else if (!didInitialScroll.current && messages.length) container.scrollTop = container.scrollHeight - container.clientHeight;
    scrollSnapshot.current = null;
    if (messages.length) didInitialScroll.current = true;
  }, [messages, loading]);

  const changeInput = (text: string) => {
    draft.current = { text, revision: draft.current.revision + 1 };
    setInput(text);
  };
  const markUncertain = (message: string) => {
    uncertainTexts.current.add(message);
    setUncertainMessages(Array.from(uncertainTexts.current));
    setSendStatus('');
  };
  const accessChanged = () => {
    viewsRef.current?.interrupt();
    setViewCount(null);
    denied.current = true;
    sessionRef.current = null;
    sendLock.current = null; mediaLock.current = null;
    setSending(false); setUploading(false); setReady(false); setConnected(false); setLoading(false);
    setMessages([]); setRoom(null); setSelectedFile(null); changeInput(''); setUncertainMessages([]); setMediaUncertain(false); setSendStatus('');
    setError('Your access to this conversation changed. Reopen it or sign in again.');
    setViewEpoch(value => value + 1);
  };

  const replacePrivateMembership = (membership: string) => {
    const previous = privateMembership.current;
    privateMembership.current = membership;
    if (!previous || previous === membership) return false;
    // A new membership cannot reuse old content, gaps or cursor anchors.
    // End this session as well, fencing its outstanding room details.
    viewsRef.current?.interrupt();
    Object.assign(historyState.current, createHistoryState());
    setMessages([]); setRoom(null); setViewCount(null); setLoading(true);
    didInitialScroll.current = false; scrollSnapshot.current = null;
    foreground.current = { active: true, epoch: foreground.current.epoch + 1 };
    sessionRef.current = null;
    setViewEpoch(value => value + 1);
    return true;
  };

  useEffect(() => {
    mounted.current = true;
    pageActive.current = true;
    foreground.current = { active: document.visibilityState !== 'hidden' && document.hasFocus(), epoch: foreground.current.epoch + 1 };
    const suspend = () => {
      viewsRef.current?.interrupt();
      setViewCount(null);
      if (!foreground.current.active) return;
      foreground.current = { active: false, epoch: foreground.current.epoch + 1 };
      sessionRef.current = null;
      if (!isCurrent()) return;
      if (sendLock.current) markUncertain(sendLock.current.message);
      if (mediaLock.current) { mediaUncertainRef.current = true; setMediaUncertain(true); }
      sendLock.current = null; mediaLock.current = null;
      setSending(false); setUploading(false); setReady(false); setConnected(false);
      setViewEpoch(value => value + 1);
    };
    const resume = () => {
      if (!pageActive.current || document.visibilityState === 'hidden' || !document.hasFocus() || !isCurrent() || foreground.current.active) return;
      foreground.current = { active: true, epoch: foreground.current.epoch + 1 };
      setViewEpoch(value => value + 1);
    };
    const visibility = () => document.visibilityState === 'hidden' ? suspend() : resume();
    const hidePage = () => { pageActive.current = false; suspend(); };
    const restorePage = () => { pageActive.current = true; suspend(); resume(); };
    window.addEventListener('pagehide', hidePage);
    window.addEventListener('pageshow', restorePage);
    window.addEventListener('blur', suspend);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      mounted.current = false;
      foreground.current = { active: false, epoch: foreground.current.epoch + 1 };
      sessionRef.current = null;
      window.removeEventListener('pagehide', hidePage);
      window.removeEventListener('pageshow', restorePage);
      window.removeEventListener('blur', suspend);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => {
    if (!foreground.current.active || !isCurrent()) return;
    let active = true;
    const epoch = foreground.current.epoch;
    const session = openChatSession(roomId, user, () => active && isCurrent() && foreground.current.active && foreground.current.epoch === epoch);
    sessionRef.current = session;
    setReady(true);
    const sender = isSupport ? null : createWebSenderPresentation({
      session,
      candidates: () => webSenderIds(senderMessageRows.current, messageListRef.current, user.id),
      publish: rows => setSenderSnapshot(rows ? { session, rows } : null),
    });
    senderController.current = sender;
    const groupRoster = isSupport ? null : createGroupRoster(session,
      value => setRosterSnapshot(value ? {session,value} : null), value => setRosterAccess(value ? session : null));
    rosterRef.current = groupRoster;
    const directDelivery = isSupport ? null : createWebDirectTextDelivery(session,
      rows=>setDeliverySnapshot(rows ? {session,rows} : null), enabled=>setDeliveryReady(enabled ? session : null),
      () => webVisibleDeliveryPairs(messageListRef.current));
    deliveryController.current = directDelivery;
    let consentMutations=0;
    const viewedRecipient=isSupport ? null : createWebViewedRecipient(session,()=>webVisibleViewedPairs(messageListRef.current),
      ()=>pageActive.current && foreground.current.active && !chooserOpen.current && consentMutations===0
        && document.visibilityState==='visible' && document.hasFocus());
    viewedRecipientRef.current=viewedRecipient;
    const viewedConsentController = isSupport ? null : createWebViewedConsent({
      isCurrent:session.isCurrent,
      directViewedConsent: async (context,change,guard) => {
        if (!change) return session.directViewedConsent(context,null,guard);
        consentMutations++;viewedRecipient?.interrupt();
        try {return await session.directViewedConsent(context,change,guard);}
        finally {consentMutations--;viewedRecipient?.refresh();}
      },
    },
      value=>setViewedConsentSnapshot(value?{session,value}:null), enabled=>setViewedConsentAccess(enabled?session:null));
    viewedConsentRef.current=viewedConsentController;
    const viewedSender=isSupport ? null : createWebViewedSender(session,
      rows=>setViewedSenderSnapshot(rows?{session,rows}:null),()=>webVisibleDeliveryPairs(messageListRef.current));
    viewedSenderRef.current=viewedSender;
    const clearSender = () => { viewedRecipient?.accept(null); viewedSender?.accept(null); sender?.accept(null); groupRoster?.accept(null); directDelivery?.accept(null); viewedConsentController?.accept(null); };
    if (sender) window.addEventListener('chat-views-unsupported', clearSender);
    const historyController = createHistoryController<Message>(historyState.current, {
      readMessages: query => session.readMessages({ ...query, views: !isSupport }),
      captureRead: () => viewsRef.current?.historyEpoch(),
      onAcceptedPage: (data, _before, stamp) => {
        if (isSupport || !viewsRef.current?.historyCurrent(stamp)) return true;
        const next = parseViewHistory(data, user, roomId);
        if (next && replacePrivateMembership(next.membershipInstanceId)) { clearSender(); return false; }
        sender?.accept(data.senderPresentationAvailable === true ? next : null);
        groupRoster?.accept(data.groupMemberPresentationAvailable === true ? next : null);
        viewsRef.current?.acceptHistory(data);
        directDelivery?.accept(data.directTextDeliveryAvailable === true ? next : null, data.messages);
        viewedRecipient?.accept(data.directTextViewedAvailable === true ? next : null, data.messages);
        viewedSender?.accept(data.directTextViewedAvailable === true ? next : null);
        viewedConsentController?.accept(data.directTextViewedSettingsAvailable === true ? next : null, data.directTextViewedAvailable === true);
        return true;
      },
      isCurrent: session.isCurrent,
      validMessage: (message: any): message is Message => validMessage(message, roomId, user.companyId, true),
      onMessages: mergeMessages,
      onChange: next => { setHistory(next); if (!next.busy) setLoading(false); },
      onAccessChanged: accessChanged,
    });
    historyRef.current = historyController;
    const fetchMessages = () => historyController.refresh();
    void fetchMessages();
    let shownKind: 'unknown' | 'direct' | 'other' = 'unknown';
    let roomReadPending = false;
    const refreshRoom = (initial = false) => {
      if (roomReadPending || !session.isCurrent()
        || (!initial && (isSupport || shownKind === 'other'))) return;
      roomReadPending = true;
      void session.readRoom().then(data => {
        if (!session.isCurrent() || data?.success !== true || data.room?.id !== roomId) return;
        if (shownKind === 'unknown') {
          shownKind = !isSupport && data.room.is_group === false ? 'direct' : 'other';
          setRoom(data.room);
        } else if (shownKind === 'direct' && data.room.is_group === false) {
          setRoom((previous: any) => session.isCurrent() && previous?.id === roomId && previous.is_group === false
            ? { ...previous, other_user_name: data.room.other_user_name, other_user_avatar: data.room.other_user_avatar }
            : previous);
        }
      }).catch(cause => {
        if (session.isCurrent() && cause?.code === 'CHAT_ACCESS_CHANGED') accessChanged();
      }).finally(() => { roomReadPending = false; });
    };
    refreshRoom(true);


    const socket = io(WS_URL, {
      transports: ['websocket', 'polling'], auth: { token: session.token },
      reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 500, reconnectionDelayMax: 5000,
    });
    let joined = false;
    socket.on('connect', () => {
      if (!session.isCurrent()) { socket.disconnect(); return; }
      socket.emit('join-room', roomId, (result: any) => {
        if (!session.isCurrent()) return;
        if (result?.success !== true) { setConnected(false); setError('Could not join this conversation.'); }
        else {
          setConnected(true); void fetchMessages();
          if (joined) refreshRoom();
          joined = true;
        }
      });
    });
    socket.on('disconnect', () => { if (session.isCurrent()) setConnected(false); });
    socket.on('connect_error', () => { if (session.isCurrent()) setError('Message connection could not be established.'); });
    socket.on('new-message', (message: Message) => {
      if (!session.isCurrent() || !validMessage(message, roomId, user.companyId, true)) return;
      viewsRef.current?.acceptMessage(message);
      mergeMessages([message]);
    });
    // Keep reconciliation on reconnect, polling, visibility and focus. These are
    // read-only. Durable ordinary text is recovered separately by the app shell;
    // support/media writes are never replayed by reconnect or resume.
    const poll = window.setInterval(() => { if (session.isCurrent()) void fetchMessages(); }, 5000);
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible' && session.isCurrent()) void fetchMessages();
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);
    return () => {
      active = false;
      historyController.dispose();
      sender?.dispose(); groupRoster?.dispose(); directDelivery?.dispose(); viewedConsentController?.dispose();
      viewedRecipient?.dispose();
      if (viewedRecipientRef.current===viewedRecipient) viewedRecipientRef.current=null;
      viewedSender?.dispose();
      if (viewedSenderRef.current===viewedSender) viewedSenderRef.current=null;
      if (viewedConsentRef.current===viewedConsentController) viewedConsentRef.current=null;
      if (deliveryController.current === directDelivery) deliveryController.current = null;
      if (rosterRef.current === groupRoster) rosterRef.current = null;
      if (sender) window.removeEventListener('chat-views-unsupported', clearSender);
      if (senderController.current === sender) senderController.current = null;
      if (historyRef.current === historyController) historyRef.current = null;
      if (sessionRef.current === session) sessionRef.current = null;
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
      socket.emit('leave-room', roomId);
      socket.disconnect();
    };
  }, [viewEpoch, roomId, user, mergeMessages]);

  useEffect(() => {
    const session = sessionRef.current;
    if (isSupport || !session?.isCurrent()) return;
    const observer = createPrivateViewObserver({ owner: user, roomId, session,
      isCurrent: () => isCurrent() && pageActive.current && foreground.current.active,
      root: () => messageListRef.current, chooserOpen: () => chooserOpen.current,
      onCount: setViewCount, onDenied: accessChanged, onMembershipChanged: replacePrivateMembership,
      refreshHistory: () => { void historyRef.current?.refresh(); } });
    viewsRef.current = observer;
    return () => { observer.dispose(); if (viewsRef.current === observer) viewsRef.current = null; };
  }, [viewEpoch, roomId, user]);

  const beginChooser = () => { chooserOpen.current = true; viewedRecipientRef.current?.interrupt(); viewsRef.current?.interrupt(); setViewCount(null); };
  const endChooser = () => { chooserOpen.current = false; viewedRecipientRef.current?.refresh(); };

  const acquireSession = () => {
    if (!pageActive.current || !isCurrent() || document.visibilityState === 'hidden' || !document.hasFocus()) return null;
    // A native file chooser can fire change immediately after focus, before
    // React runs the connection effect. Establish the same fenced transport
    // synchronously so an ordinary selection does not get silently dropped.
    if (!foreground.current.active) {
      foreground.current = { active: true, epoch: foreground.current.epoch + 1 };
      setViewEpoch(value => value + 1);
    }
    if (sessionRef.current?.isCurrent()) return sessionRef.current;
    const epoch = foreground.current.epoch;
    const session = openChatSession(roomId, user, () => isCurrent() && foreground.current.active && foreground.current.epoch === epoch);
    sessionRef.current = session;
    return session;
  };

  const sendSupportMessage = async () => {
    const message = draft.current.text.trim();
    const session = acquireSession();
    if (!message || message.length > 5000 || sendLock.current || uncertainTexts.current.has(message)
      || !isCurrent() || !session?.isCurrent()) return;
    const attempt = { message, revision: draft.current.revision, session };
    sendLock.current = attempt;
    setSending(true); setSendStatus('Sending…'); setError('');
    try {
      const result = await session.sendSupportMessage(message);
      if (!isCurrent() || !session.isCurrent()) return;
      if (result?.success !== true || !validMessage(result.message, roomId, user.companyId)
        || result.message.sender_id !== user.id || result.message.message !== message) throw new Error('Invalid acknowledgement');
      mergeMessages([result.message]); setSendStatus('Saved to conversation');
      if (draft.current.revision === attempt.revision) changeInput('');
    } catch (cause: any) {
      if (!isCurrent() || !session.isCurrent()) return;
      if (cause?.code === 'CHAT_ACCESS_CHANGED') accessChanged();
      else if (cause?.code === 'CHAT_NOT_SENT') setSendStatus('Not sent. Your draft is unchanged. Nothing was queued.');
      else markUncertain(message);
    } finally {
      if (sendLock.current === attempt) {
        sendLock.current = null;
        if (isCurrent() && session.isCurrent()) setSending(false);
      }
    }
  };

  // Read-only view subscription. Accepted intents belong to the authenticated
  // owner, not this route, so navigation cannot cancel or retarget their sends.
  useEffect(() => {
    if (isSupport || !foreground.current.active || !isCurrent()) return;
    let active = true;
    const session = acquireSession();
    if (!session) return;
    const current = () => active && session.isCurrent();
    const reload = () => {
      void browserTextStore().list({ actorId: user.id, companyId: user.companyId, roomId }).then(rows => {
        if (current()) setOutbox(rows);
      }).catch(() => { if (current()) setQueueError('Local message storage is unavailable. No queued messages were discarded.'); });
    };
    const saved = (event: Event) => {
      const { receipt, localCommitted } = (event as CustomEvent).detail || {};
      const identity = { key: receipt?.request?.key, actorId: user.id, companyId: user.companyId, roomId, text: receipt?.message?.message };
      if (!current() || !validTextReceipt(receipt, identity)) return;
      mergeMessages([receipt.message]);
      setSendStatus(localCommitted ? 'Saved to conversation. This does not confirm delivery or reading.'
        : 'Saved to conversation. Local confirmation could not be stored; recovery will reuse the same request.');
      reload();
    };
    reload();
    window.addEventListener('chat-text-updated', reload);
    window.addEventListener('chat-text-saved', saved);
    return () => { active = false; window.removeEventListener('chat-text-updated', reload); window.removeEventListener('chat-text-saved', saved); };
  }, [viewEpoch, roomId, user, mergeMessages]);

  const persistIntent = async (intent: { record: TextRecord; revision: number }) => {
    const session = acquireSession();
    if (enqueueLock.current || !session?.isCurrent() || !isCurrent()) return;
    enqueueLock.current = intent;
    setSending(true); setQueueError('');
    try {
      const record = await browserTextStore().enqueue(intent.record, session.isCurrent);
      // Even if storage committed just before a lifecycle change, never mutate a
      // stale view or clear a newer draft. The immutable intent stays recoverable.
      if (!session.isCurrent() || !isCurrent()) return;
      pendingEnqueue.current = null;
      setSendStatus(record.state === 'saved' ? 'This request was already saved to the conversation.'
        : 'Queued on this browser. Waiting for server save confirmation.');
      if (draft.current.revision === intent.revision) changeInput('');
      window.dispatchEvent(new Event('chat-text-enqueued'));
      try {
        const rows = await browserTextStore().list({ actorId: user.id, companyId: user.companyId, roomId });
        if (session.isCurrent()) setOutbox(rows);
      } catch { if (session.isCurrent()) setQueueError('Message queued. Its local status could not be refreshed yet.'); }
    } catch {
      if (session.isCurrent() && isCurrent()) setQueueError('Local queue confirmation failed. Use Retry storing below for this same request; do not create another copy.');
    } finally {
      if (enqueueLock.current === intent) {
        enqueueLock.current = null;
        if (session.isCurrent() && isCurrent()) setSending(false);
      }
    }
  };
  const sendMessage = async () => {
    if (isSupport) { await sendSupportMessage(); return; }
    const text = draft.current.text;
    const session = acquireSession();
    if (!text.trim() || pendingEnqueue.current || enqueueLock.current || !session?.isCurrent() || !isCurrent()) return;
    try {
      const intent = { record: createTextRecord({ actorId: user.id, companyId: user.companyId, roomId }, text, readTextAuthorization(user)), revision: draft.current.revision };
      // Reserve the one key synchronously, BEFORE the first storage await. An
      // ambiguous write retains this intent, even if the user edits their draft.
      pendingEnqueue.current = intent;
      await persistIntent(intent);
    } catch { if (session.isCurrent()) setQueueError('Could not prepare this text message. Check its length and browser storage support.'); }
  };
  const reviewText = async (record: TextRecord, action: 'send' | 'status') => {
    const session = acquireSession();
    if (!session?.isCurrent()) return;
    try {
      await browserTextStore().review(record, readTextAuthorization(user), action, session.isCurrent);
      if (session.isCurrent()) window.dispatchEvent(new Event('chat-text-enqueued'));
    } catch { if (session.isCurrent()) setQueueError('Local queue could not be updated. The original request was kept.'); }
  };

  const uploadFile = async (file: File, photo = false) => {
    const session = acquireSession();
    if (mediaLock.current || mediaUncertainRef.current || !isCurrent() || !session?.isCurrent() || (photo && !room?.can_edit_photo)) return;
    if (file.size > (photo ? 5 : 25) * 1024 * 1024) { setError(`Choose a file smaller than ${photo ? 5 : 25} MB`); return; }
    mediaLock.current = session;
    setUploading(true); setError('');
    try {
      const form = new FormData(); form.append(photo ? 'photo' : 'file', file);
      const result = await session.upload(photo ? 'photo' : 'attachments', form);
      if (!isCurrent() || !session.isCurrent()) return;
      if (photo) {
        if (result?.success !== true || typeof result.avatar_url !== 'string' || !result.avatar_url) throw new Error('Invalid photo acknowledgement');
        setRoom((previous: any) => ({ ...previous, avatar_url: result.avatar_url }));
      } else {
        if (result?.success !== true || !validMessage(result.message, roomId, user.companyId)
          || result.message.sender_id !== user.id || typeof result.message.attachment_id !== 'string' || !result.message.attachment_id) throw new Error('Invalid attachment acknowledgement');
        mergeMessages([result.message]);
      }
    } catch (cause: any) {
      if (!isCurrent() || !session.isCurrent()) return;
      if (cause?.code === 'CHAT_ACCESS_CHANGED') accessChanged();
      else if (cause?.code === 'CHAT_NOT_SENT') setError('Not uploaded. Nothing was queued.');
      else { mediaUncertainRef.current = true; setMediaUncertain(true); }
    } finally {
      if (mediaLock.current === session) {
        mediaLock.current = null;
        if (isCurrent() && session.isCurrent()) setUploading(false);
      }
    }
  };
  const selectFile = (file: File, photo = false) => {
    if (!isCurrent() || mediaUncertainRef.current || mediaLock.current) return;
    if (document.visibilityState === 'hidden' || !document.hasFocus()) {
      // Some browsers dispatch change before returning focus from the chooser.
      // Keep the user's selection for an explicit send, not a write on focus.
      setSelectedFile({ file, photo });
      return;
    }
    setSelectedFile(null);
    void uploadFile(file, photo);
  };

  const currentSenderRows = senderSnapshot && senderSnapshot.session === sessionRef.current
    && senderSnapshot.session.isCurrent() ? senderSnapshot.rows : null;
  const renderMessage = (msg: Message) => {
    const isMine = msg.sender_id === user.id;
    const currentSender = currentSenderRows?.get(msg.sender_id);
    const senderName = currentSender ? currentSender.displayName || 'Team member'
      : msg.sender_name || (msg.first_name && msg.last_name ? `${msg.first_name} ${msg.last_name}` : 'Unknown');
    const senderAvatar = currentSender ? currentSender.avatarUrl : msg.sender_avatar;
    return (
      <Box key={msg.id} data-message-id={msg.id}
        data-chat-direct-text={isMine && !isSupport && msg.attachment_id === null && msg.message?.trim() ? msg.view_version : undefined}
        data-chat-sender={!isMine && !isSupport ? msg.sender_id : undefined} sx={{ display: 'flex', justifyContent: isMine ? 'flex-end' : 'flex-start', mb: 1.5 }}>
        {!isMine && <Avatar src={senderAvatar || undefined} sx={{width:28,height:28,mr:1}}>{senderName.charAt(0)}</Avatar>}
        <Paper
          data-chat-shared-viewed-id={!isMine && !isSupport && msg.attachment_id===null && msg.message?.trim() ? msg.id : undefined}
          data-chat-shared-viewed-version={!isMine && !isSupport && msg.attachment_id===null && msg.message?.trim() ? msg.view_version : undefined}
          data-chat-view-id={!isMine && !isSupport ? msg.id : undefined}
          data-chat-view-version={!isMine && !isSupport ? msg.view_version : undefined}
          sx={{
            maxWidth: '70%',
            p: 1.5,
            bgcolor: isMine ? palette.bubble : palette.incoming,
            borderRadius: 2,
            border: isMine ? 'none' : '1px solid #333',
          }}
        >
          {!isMine && (
            <Typography variant="caption" sx={{ color: palette.accent, display: 'block', mb: 0.5 }}>
              {senderName}
            </Typography>
          )}
          <Typography variant="body2" sx={{ color: isMine ? '#0A0A0A' : '#FFF' }}>
            {msg.message}
          </Typography>
          {msg.attachment_id && sessionRef.current && <ChatAttachment key={viewEpoch} message={msg} session={sessionRef.current} />}
          <Typography variant="caption" sx={{ color: isMine ? '#16313D' : '#D5DEE9', display: 'block', textAlign: 'right', mt: 0.5 }}>
            {isMine && msg.attachment_id === null && msg.view_version && currentDelivery?.get(msg.id) === msg.view_version
              ? 'Delivered · ' : ''}
            {isMine && msg.attachment_id === null && msg.view_version && currentViewed?.get(msg.id) === msg.view_version
              && <span title="The recipient shared a read receipt for this message.">Read · </span>}
            {msg.created_at === null ? 'Time unavailable' : new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </Typography>
        </Paper>
      </Box>
    );
  };

  const headerTitle = isSupport ? (roomName || 'Chat')
    : ((room?.is_group ? room.name : room?.other_user_name) || 'Chat');

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '70vh' }}>
        <CircularProgress sx={{ color: '#00D4FF' }} />
      </Box>
    );
  }

  return (
    <Box sx={{ bgcolor: '#080B10', minHeight: '100vh', py: { xs: 1, md: 3 } }}>
    <Container maxWidth="lg">
      <Paper sx={{ bgcolor: '#10161E', border: '1px solid #202C39', borderRadius: 3, overflow: 'hidden', minHeight: 'calc(100vh - 120px)', display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', px: 2, py: 1.5, borderBottom: '1px solid #202C39' }}>
        <IconButton onClick={() => navigate(-1)} sx={{ color: '#FFF' }}>
          <ArrowBack />
        </IconButton>
        <Avatar src={room?.is_group?room.avatar_url:room?.other_user_avatar} sx={{ bgcolor: '#00D4FF', color: '#071018', width: 38, height: 38, ml: 1 }}><ForumOutlined fontSize="small" /></Avatar>
        <Box ml={1.5}><Typography variant="h6" sx={{ color: '#FFF', lineHeight: 1.2 }}>{headerTitle}</Typography><Typography variant="caption" sx={{ color: connected ? '#58D68D' : '#7D8FA2' }}>{connected ? 'Connected' : 'Reconnecting…'}</Typography></Box>
        {showRoster && room?.is_group === true && <Button sx={{ml:1,color:'#67E8F9'}} aria-expanded={!!roster}
          onClick={() => roster ? rosterRef.current?.close() : rosterRef.current?.read()}>Group members</Button>}
        {room?.can_edit_photo && <Button component="label" disabled={!ready || uploading || mediaUncertain} sx={{ml:'auto',color:'#67E8F9'}} startIcon={<AddAPhoto />}>Group photo<input hidden type="file" onClick={beginChooser} ref={element => { if (element) element.oncancel = endChooser; }} accept="image/jpeg,image/png,image/webp" onChange={e=>{endChooser();const file=e.target.files?.[0];if(file)selectFile(file,true);e.target.value='';}} /></Button>}
      </Box>

      {roster && room?.is_group === true && <Box component="section" aria-label="Group members" sx={{px:2,py:1,color:'#E4F0F8'}}>
        {roster.kind === 'loading' ? <Typography role="status">Loading group members…</Typography>
          : roster.kind === 'unavailable' ? <Alert severity="warning">Group members could not be loaded.
            <Button onClick={() => rosterRef.current?.read()}>Retry</Button></Alert>
          : <>
            {roster.roster.capped && <Typography variant="caption">Showing the first 101 members.</Typography>}
            <Box component="ul" sx={{maxHeight:170,overflowY:'auto',m:0,p:0,listStyle:'none'}}>
              {roster.roster.members.map(member => <Box component="li" key={member.userId}
                sx={{display:'flex',alignItems:'center',gap:1,py:0.5,overflowWrap:'anywhere'}}>
                <Avatar alt="" src={member.avatarUrl ?? undefined} sx={{width:30,height:30}} />
                <span>{member.displayName || 'Group member'}{member.userId === user.id ? ' (you)' : ''}</span>
              </Box>)}
            </Box>
            <Button size="small" sx={{color:'#67E8F9'}} onClick={() => rosterRef.current?.read()}>Refresh members</Button>
          </>}
      </Box>}
      {showViewedConsent && room?.is_group === false && <Box sx={{px:2,py:.5,color:'#E4F0F8'}}>
        <Button size="small" sx={{color:palette.accent}} aria-expanded={!!viewedConsent}
          onClick={()=>viewedConsent ? viewedConsentRef.current?.close() : viewedConsentRef.current?.open()}>Read receipt settings</Button>
        {viewedConsent && <Box component="section" aria-label="Read receipt settings" sx={{pl:1,pb:1}}>
          <Typography variant="body2">This setting is for this chat only. It lets the other person see when you read new text messages sent after you turn sharing on. Turning it off removes the read receipts you shared in this chat.</Typography>
          {viewedConsent.kind === 'ready' ? <>
            {viewedConsent.paused && <Typography role="status">Read receipt sharing is paused. You can still turn off sharing for this chat.</Typography>}
            {(!viewedConsent.paused || viewedConsent.enabled) && <Button size="small" sx={{color:palette.accent}}
              onClick={()=>viewedConsentRef.current?.change(!viewedConsent.enabled)}>{viewedConsent.enabled ? 'Stop sharing read receipts' : 'Share read receipts'}</Button>}
          </>
            : viewedConsent.kind === 'unavailable' ? <Alert severity="warning">Could not confirm your setting.
              <Button onClick={()=>viewedConsentRef.current?.refresh()}>Check setting</Button></Alert>
            : <Typography role="status">{viewedConsent.kind === 'saving' ? 'Saving setting…' : 'Checking setting…'}</Typography>}
        </Box>}
      </Box>}
      {ready && <Box sx={{ px: 2, py: 0.5 }}>
        <Button size="small" sx={{color: palette.accent}} aria-expanded={appearanceOpen}
          onClick={() => setAppearanceOpen(open => !open)}>Chat appearance (this browser)</Button>
        {appearanceOpen && <>
          <Box role="group" aria-label="Chat appearance" sx={{display: 'flex', flexWrap: 'wrap', gap: 1, mt: 0.5}}>
            {(Object.keys(CHAT_APPEARANCES) as ChatAppearance[]).map(value =>
              <Button key={value} size="small" aria-pressed={appearance === value}
                variant={appearance === value ? 'contained' : 'outlined'}
                onClick={() => chooseAppearance(value)}>{CHAT_APPEARANCES[value].label}</Button>)}
          </Box>
          {appearanceError && <Typography role="status" variant="caption">Appearance could not be saved. Check browser storage and try again.</Typography>}
        </>}
      </Box>}
      {deliveryReady?.isCurrent() && deliveryReady === sessionRef.current &&
        <Typography variant="caption" sx={{px:2,color:'#8FA5B8'}}>Delivered means the text reached the recipient’s chat. It does not mean they read it.</Typography>}
      {!isSupport && <Box sx={{ px: 2, py: 1, color: '#8FA5B8' }}>
        <Typography role="status" aria-label={privateViewLabel(viewCount)}>{privateViewLabel(viewCount)}</Typography>
        <Typography variant="caption">{PRIVATE_VIEW_HISTORY_NOTE}</Typography>
      </Box>}
      {sendStatus && <Alert severity="info" role="status" sx={{ borderRadius: 0 }}>{sendStatus}</Alert>}
      {!isSupport && <Alert severity="info" sx={{ borderRadius: 0 }}>Ordinary text is kept on this browser before sending. Recovery runs while this page is active, including after reload. Browser storage is not a backup or end-to-end encryption. Support messages and attachments are not queued.</Alert>}
      {!isSupport && queueError && <Alert severity="warning">{queueError}</Alert>}
      {!isSupport && pendingEnqueue.current && <Alert severity="warning">This Send request still needs local storage confirmation.
        <Button disabled={sending || !ready} onClick={() => { if (pendingEnqueue.current) void persistIntent(pendingEnqueue.current); }}>Retry storing same request</Button>
      </Alert>}
      {!isSupport && outbox.invalid > 0 && <Alert severity="warning">{outbox.invalid} invalid local record(s) were kept untouched. Automatic sends in this conversation are paused for review.</Alert>}
      {!isSupport && outbox.records.filter(record => record.state !== 'saved').map((record, index) => <Alert key={record.key} severity={record.state === 'needs-review' ? 'warning' : 'info'} sx={{ borderRadius: 0 }}>
        <Typography variant="caption">{record.state === 'sending' ? 'Sending or awaiting confirmation' : record.state === 'needs-review' ? 'Needs review' : record.state === 'uncertain' ? 'Save uncertain' : 'Queued'}{index > 0 ? ' · Waiting for earlier messages' : ''}</Typography>
        <Typography sx={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{record.text}</Typography>
        {record.reason && <Typography variant="body2">{record.reason}</Typography>}
        <Button disabled={!ready || index > 0 || (record.lease !== null && record.lease.until > Date.now())} onClick={() => void reviewText(record, 'status')}>Check saved status</Button>
        {!record.unavailable && <Button disabled={!ready || index > 0 || (record.lease !== null && record.lease.until > Date.now())} onClick={() => void reviewText(record, 'send')}>Retry same request</Button>}
      </Alert>)}
      {uncertainMessages.length > 0 && <Alert severity="warning" sx={{ borderRadius: 0 }}>Send not confirmed. Do not resend these messages: they may already be saved. Nothing will retry automatically. Check the conversation before sending again.
        {uncertainMessages.map(message => <Typography key={message} sx={{ overflowWrap: 'anywhere' }}>{message}</Typography>)}
      </Alert>}
      {selectedFile && <Alert severity="info" sx={{ borderRadius: 0 }}>Selected {selectedFile.file.name}. Nothing has been uploaded yet.
        <Button disabled={!ready || uploading || mediaUncertain} onClick={() => { const selection = selectedFile; setSelectedFile(null); void uploadFile(selection.file, selection.photo); }}>{selectedFile.photo ? 'Update group photo' : 'Send attachment'}</Button>
        <Button onClick={() => setSelectedFile(null)}>Cancel</Button>
      </Alert>}
      {mediaUncertain && <Alert severity="warning" sx={{ borderRadius: 0 }}>Upload not confirmed. It may already be saved. Check the conversation or group photo before uploading again. Nothing will retry automatically.</Alert>}
      {error && <Alert severity="error" onClose={() => setError('')} sx={{ borderRadius: 0 }}>{error}</Alert>}

      {history.latestError && <Alert severity="warning" sx={{ borderRadius: 0 }}>{history.latestError}
        <Button disabled={!ready || !!history.busy} onClick={() => void historyRef.current?.refresh()}>Retry recent messages</Button>
      </Alert>}
      {history.pageError && <Alert severity="warning" sx={{ borderRadius: 0 }}>{history.pageError}</Alert>}
      {history.refreshRequired && <Button disabled={!ready || !!history.busy} onClick={() => void historyRef.current?.refresh(true)}>Refresh history</Button>}
      {history.gaps > 0 && <Alert severity="info" role="status" sx={{ borderRadius: 0 }}>Some messages between loaded sections are still missing.
        <Button disabled={!ready || !!history.busy || history.refreshRequired} onClick={() => void historyRef.current?.continueRecovery()}>Continue loading missing messages</Button>
      </Alert>}
      <Box sx={{ display: 'flex', justifyContent: 'center', minHeight: 48 }}>
        {history.busy && <Typography role="status" sx={{ color: '#7D8FA2', p: 1 }}>Loading messages…</Typography>}
        {history.hasOlder && <Button disabled={!ready || !!history.busy || history.refreshRequired} onClick={() => void historyRef.current?.older()}>{history.pageError && !history.gaps ? 'Retry older messages' : 'Load older messages'}</Button>}
        {history.initialized && history.hasOlder === false && !history.gaps && <Typography variant="caption" sx={{ color: '#7D8FA2', p: 1 }}>Beginning of conversation</Typography>}
      </Box>
      <Box ref={messageListRef} onScroll={() => { viewedRecipientRef.current?.breakContinuity(); senderController.current?.schedule(); deliveryController.current?.schedule(); viewedSenderRef.current?.schedule(); }} sx={{ flex: 1, minHeight: 420, maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', p: { xs: 2, md: 3 }, bgcolor: palette.background }}>
        {messages.length === 0 && history.initialized && !error && <Stack alignItems="center" justifyContent="center" sx={{ minHeight: 350 }}><ForumOutlined sx={{ color: '#526579', fontSize: 54 }} /><Typography sx={{ color: '#FFF', mt: 2 }}>No messages yet</Typography><Typography sx={{ color: '#7D8FA2' }}>Send the first message to begin.</Typography></Stack>}
        {messages.map(renderMessage)}
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 1, p: 2, borderTop: '1px solid #202C39' }}>
        <Button component="label" disabled={!ready || uploading || mediaUncertain} aria-label="Attach a photo, video or document" sx={{minWidth:44,color:'#67E8F9'}}><AttachFile /><input hidden type="file" onClick={beginChooser} ref={element => { if (element) element.oncancel = endChooser; }} accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.webm,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.mp3,.m4a,.wav" onChange={e=>{endChooser();const file=e.target.files?.[0];if(file)selectFile(file);e.target.value='';}} /></Button>
        {uploading && <CircularProgress size={24} />}
        <TextField
          fullWidth
          variant="outlined"
          placeholder="Type a message..."
          value={input}
          onChange={(e) => changeInput(e.target.value)}
          inputProps={{ maxLength: 5000 }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.repeat) { e.preventDefault(); void sendMessage(); } }}
          sx={{
            '& .MuiOutlinedInput-root': {
              color: '#FFF',
              backgroundColor: '#1A1A1A',
              borderRadius: 20,
              '& fieldset': { borderColor: '#333' },
            },
          }}
        />
        <IconButton onClick={sendMessage} aria-label="Send message" disabled={!ready || !input.trim() || sending || (!isSupport && !!pendingEnqueue.current) || uncertainMessages.includes(input.trim())} sx={{ bgcolor: '#00D4FF', borderRadius: '50%', p: 1.25, '&:hover': { bgcolor: '#5CE6FF' } }}>
          <Send sx={{ color: '#0A0A0A' }} />
        </IconButton>
      </Box>
      </Paper>
    </Container>
    </Box>
  );
}
