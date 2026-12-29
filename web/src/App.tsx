import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentId,
  BridgeAlertEvent,
  ChatMessage,
  DesktopImageRef,
  HostSnapshot,
  HubToClientMessage,
  SessionDetail,
  SessionSummary,
} from '@shared/protocol';
import { normalizeUploadedMediaDisplayText } from '@shared/format';
import { applySnapshotPatch } from '@shared/snapshot-diff';
import { api, setUnauthorizedHandler, type StateResponse } from './api';
import { arrayBufferToBase64Url } from './push';
import {
  LOCAL_DEVICE_ID,
  clearSwitchingMarker,
  getActiveDevice,
  getWebSocketUrlFor,
  readSwitchingMarker,
  resolveDeviceMediaUrls,
  setActiveDeviceId,
} from './devices';
import { AgentLogo } from './components/BrandIcons';
import { ChatView, type PendingCreateState } from './components/ChatView';
import { DevicesSheet, type ConnectionState } from './components/DevicesSheet';
import { DEFAULT_HOME_UI_STATE, HomeView, readStoredGroupMode, type HomeUiState } from './components/HomeView';
import { LoginView } from './components/LoginView';
import { NewChatView, type NewChatCreateArgs } from './components/NewChatView';
import { SettingsSheet, type ThemeMode } from './components/SettingsSheet';
import { UsageSheet } from './components/UsageSheet';
import {
  awaitOrUploadImageToDesktop,
  claimNextSendWhenOnline,
  completeClaimedOnlineQueued,
  formatAttachedFilesForPrompt,
  getPendingImageFromStore,
  hasDraftOrAttachmentsInStore,
  newClientMsgId,
  releaseClaimedOnlineQueued,
  restoreFailedDraft,
  sanitizeRestoredImages,
  uploadImageToDesktop,
  type PendingImage,
} from './hooks/useDrafts';
import { parseHashToView, useNavigationStack } from './hooks/useNavigationStack';
import { useWideLayout } from './hooks/useWideLayout';
import { WideLayout } from './components/WideLayout';
import { usePresence } from './hooks/usePresence';
import {
  applySentAttachmentOverlays,
  computeSendBaseline,
  detailConfirmsUserSend,
  findSentUserMessageIndex,
  type SentAttachmentOverlay,
} from './sent-attachments';
import {
  createSafeAreaTopProbe,
  isIPadStandalone,
  isIOSStandalone,
  isIOSTouchDevice,
  measureSafeAreaInsetTop,
  resolveAppHeight,
  shouldReserveIPadTopRamp,
} from './pwa-viewport';
import {
  OPTIMISTIC_RUNNING_TTL_MS,
  applyOptimisticFieldHolds,
  applyOptimisticRunningToSnapshot,
  canShowSessionUnreadDot,
  createUnreadSyncState,
  detailHasNewAssistantOutput,
  detectNewlyCompletedSessions,
  mergeUnreadIdsFromSessions,
  patchSnapshotSession,
  patchSnapshotSessionsUnread,
  reconcileSnapshotWithOptimisticRunning,
  revertOptimisticRunningInSnapshot,
  upsertSnapshotSession,
  type OptimisticFieldHold,
  type OptimisticRunningMark,
} from './session-snapshot';

const READ_SUPPRESS_TTL_MS = 25_000;
const BATCH_READ_SUPPRESS_TTL_MS = 60_000;
const UNREAD_HOLD_TTL_MS = 25_000;
const OPTIMISTIC_HIDDEN_TTL_MS = 15_000;
const OPTIMISTIC_FIELD_HOLD_TTL_MS = 20_000;
const PENDING_CREATE_PREFIX = '__creating__:';

function isPendingCreateSessionId(sid: string | null | undefined): boolean {
  return Boolean(sid && sid.startsWith(PENDING_CREATE_PREFIX));
}

interface PendingSendGuard {
  preSendTotal: number;
  sentText: string;
  hasAttachments: boolean;
  optimisticUserMsg: ChatMessage;
  sentAt: number;
  expiresAt: number;
  wasAlreadyRunning: boolean;
  baselineUpdatedAt: number;
  confirmedActive: boolean;
  clearPending: boolean;
}

interface ToastAlertInfo {
  agent: AgentId;
  label: string;
  title: string;
}

interface ToastState {
  id: number;
  text: string;
  sessionId?: string;
  alert?: ToastAlertInfo;
}

interface ToastOptions {
  sessionId?: string;
  alert?: ToastAlertInfo;
}

function postSwMessage(msg: Record<string, unknown>): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage(msg);
      return;
    }
    void navigator.serviceWorker.ready
      .then((reg) => reg.active?.postMessage(msg))
      .catch(() => {});
  } catch {
    // ignore SW messaging errors
  }
}

const AUTH_HINT_KEY = 'agm_authed_v1';

function readAuthHint(): boolean {
  try {
    return localStorage.getItem(AUTH_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function writeAuthHint(authed: boolean): void {
  try {
    if (authed) localStorage.setItem(AUTH_HINT_KEY, '1');
    else localStorage.removeItem(AUTH_HINT_KEY);
  } catch {}
}

export function App() {
  const nav = useNavigationStack();
  const wideLayout = useWideLayout();
  const wideLayoutRef = useRef(wideLayout);
  wideLayoutRef.current = wideLayout;
  const [initialAuthHint] = useState(() => readAuthHint());
  const [switchingTo, setSwitchingTo] = useState<string | null>(() => readSwitchingMarker());
  const [authChecked, setAuthChecked] = useState(!initialAuthHint);
  const [authenticated, setAuthenticated] = useState(initialAuthHint);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<HostSnapshot | null>(null);
  const [bridgeOnline, setBridgeOnline] = useState(false);
  const [bridgeStateKnown, setBridgeStateKnown] = useState(false);
  // Bridge online/offline flaps during a short WS reconnect must not flicker the whole UI offline:
  // going offline is only applied after a grace period, while coming back online applies immediately.
  const bridgeOnlineRef = useRef(false);
  const bridgeOfflineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyBridgeOnline = useCallback((online: boolean | undefined) => {
    if (typeof online !== 'boolean') return;
    setBridgeStateKnown(true);
    if (online) {
      if (bridgeOfflineTimerRef.current) {
        clearTimeout(bridgeOfflineTimerRef.current);
        bridgeOfflineTimerRef.current = null;
      }
      if (!bridgeOnlineRef.current) {
        bridgeOnlineRef.current = true;
        setBridgeOnline(true);
      }
      return;
    }
    if (!bridgeOnlineRef.current || bridgeOfflineTimerRef.current) return;
    bridgeOfflineTimerRef.current = setTimeout(() => {
      bridgeOfflineTimerRef.current = null;
      if (bridgeOnlineRef.current) {
        bridgeOnlineRef.current = false;
        setBridgeOnline(false);
      }
    }, 2000);
  }, []);
  useEffect(() => {
    return () => {
      if (bridgeOfflineTimerRef.current) clearTimeout(bridgeOfflineTimerRef.current);
    };
  }, []);
  const [wsConnected, setWsConnected] = useState(false);
  const [networkOffline, setNetworkOffline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [wsTimedOut, setWsTimedOut] = useState(false);
  const [offlineConfirmed, setOfflineConfirmed] = useState(false);
  const offlineHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hadLiveConnectionRef = useRef(false);
  const [loadingState, setLoadingState] = useState(true);
  // Home filter/group/collapse state lives at App level so navigating into a chat and back keeps it intact.
  const [homeUiState, setHomeUiState] = useState<HomeUiState>(() => {
    let pinnedOpen = DEFAULT_HOME_UI_STATE.pinnedOpen;
    try {
      const saved = localStorage.getItem('agm_pinned_open_v1');
      if (saved === '0') pinnedOpen = false;
      else if (saved === '1') pinnedOpen = true;
    } catch {}
    return { ...DEFAULT_HOME_UI_STATE, pinnedOpen, groupMode: readStoredGroupMode() };
  });
  const [refreshing, setRefreshing] = useState(false);
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('agm_unread_v1');
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  });
  const unreadIdsRef = useRef(unreadIds);
  unreadIdsRef.current = unreadIds;

  // Store Home scroll position in a ref (zero full-App React re-renders per scroll pixel!)
  const homeScrollTopRef = useRef<number>(0);
  const homeSearchScrollTopRef = useRef<number>(0);

  // Conversations are always loaded fresh on entry (one loading ring, then the latest state) so a stale
  // cached "running/Thinking..." can never flash before the real state. Only once opened do we keep the
  // in-memory detail on screen and refresh it silently in place.
  const [activeDetail, setActiveDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(() => {
    const view = parseHashToView(window.location.hash);
    return view.kind === 'chat' && !isPendingCreateSessionId(view.sessionId);
  });
  const [detailError, setDetailError] = useState<string | null>(null);
  const [pendingCreateStates, setPendingCreateStates] = useState<Record<string, PendingCreateState>>({});
  const pendingCreateDetailsRef = useRef<Map<string, SessionDetail>>(new Map());
  const pendingCreateRunningRef = useRef<Set<string>>(new Set());
  // Maps both temporary creating sessionIds and their upgraded real sessionIds to the same React key
  // so ChatView stays mounted seamlessly with zero flash or scroll reset when desktop accepts creation.
  const chatMountKeyBySessionRef = useRef<Map<string, string>>(new Map());
  const resolveChatMountKey = (sid: string): string => chatMountKeyBySessionRef.current.get(sid) || sid;

  const [toast, setToast] = useState<ToastState | null>(null);
  const toastPresence = usePresence(Boolean(toast), 160);
  const lastToastRef = useRef<ToastState | null>(toast);
  if (toast) lastToastRef.current = toast;
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('agm_theme');
    return saved === 'light' || saved === 'dark' || saved === 'auto' ? saved : 'auto';
  });

  const wsRef = useRef<WebSocket | null>(null);
  const lastPongAtRef = useRef<number>(0);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const forceSilentRefreshRef = useRef<(() => void) | null>(null);
  const refreshingRef = useRef(false);
  const refreshTokenRef = useRef(0);
  const refreshBaseUpdatedAtRef = useRef(0);
  const refreshWaitersRef = useRef<Set<() => void>>(new Set());
  const inflightRefreshRef = useRef<Promise<StateResponse> | null>(null);
  const processingOnlineQueueRef = useRef(false);
  const onlineQueueRerunRef = useRef(false);
  const [onlineQueueTick, setOnlineQueueTick] = useState(0);
  const loadSessionDetailRef = useRef<
    ((sessionId: string, opts?: { silent?: boolean }) => Promise<void>) | null
  >(null);
  const snapshotRef = useRef<HostSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  // Unfiltered server snapshot + DO state sequence for applying state_patch frames safely.
  const serverSnapshotRef = useRef<HostSnapshot | null>(null);
  const stateSeqRef = useRef<number | null>(null);
  const activeDetailRef = useRef<SessionDetail | null>(activeDetail);
  activeDetailRef.current = activeDetail;
  const detailErrorRef = useRef<string | null>(detailError);
  detailErrorRef.current = detailError;
  const detailTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailRequestSeqRef = useRef(0);
  const detailInFlightRef = useRef(0);
  const detailPendingRef = useRef<{ sessionId: string; seq: number } | null>(null);
  const prevConnForFreshRef = useRef<ConnectionState | null>(null);
  const hiddenAtRef = useRef<number>(0);
  const viewRef = useRef(nav.view);
  viewRef.current = nav.view;

  // Read/unread reconciliation state: observed statuses for completion detection, the local read
  // suppression window (stale pre-read snapshots must not re-add the dot while the desktop read sync is
  // in flight), and the "Mark as Unread" hold until the authoritative snapshot agrees.
  const unreadSyncStateRef = useRef(createUnreadSyncState());
  const readSuppressedUntil = unreadSyncStateRef.current.readSuppressedUntil;
  const readBaselineUpdatedAt = unreadSyncStateRef.current.readBaselineUpdatedAt;
  const unreadHoldUntil = unreadSyncStateRef.current.unreadHoldUntil;
  const unreadSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncUnreadFromSessionsRef = useRef<((sessions: SessionSummary[] | undefined) => void) | null>(null);

  const markSessionUnread = useCallback((sid: string) => {
    if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) return;
    readSuppressedUntil.delete(sid);
    readBaselineUpdatedAt.delete(sid);
    setUnreadIds((prev) => {
      if (prev.has(sid)) return prev;
      const next = new Set(prev);
      next.add(sid);
      try {
        localStorage.setItem('agm_unread_v1', JSON.stringify(Array.from(next).slice(-80)));
      } catch {}
      return next;
    });
  }, []);

  const clearManySessionUnread = useCallback(
    (sids: string[], opts?: { allNotifications?: boolean; ttlMs?: number }) => {
      if (sids.length === 0) return;
      const until = Date.now() + (opts?.ttlMs ?? READ_SUPPRESS_TTL_MS);
      const serverSessions = serverSnapshotRef.current?.sessions || [];
      for (const sid of sids) {
        readSuppressedUntil.set(sid, until);
        const current = serverSessions.find((s) => s.id === sid);
        if (current) readBaselineUpdatedAt.set(sid, current.updatedAt);
        else readBaselineUpdatedAt.delete(sid);
        unreadHoldUntil.delete(sid);
      }
      if (opts?.allNotifications) {
        postSwMessage({ type: 'CLEAR_NOTIFICATIONS', all: true });
      } else {
        for (const sid of sids) postSwMessage({ type: 'CLEAR_NOTIFICATIONS', sessionId: sid });
      }
      setSnapshot((prev) => patchSnapshotSessionsUnread(prev, sids, false));
      setUnreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        let changed = false;
        for (const sid of sids) {
          if (next.delete(sid)) changed = true;
        }
        if (!changed) return prev;
        try {
          localStorage.setItem('agm_unread_v1', JSON.stringify(Array.from(next).slice(-80)));
        } catch {}
        return next;
      });
    },
    []
  );

  const clearSessionUnread = useCallback(
    (sid: string) => {
      clearManySessionUnread([sid]);
    },
    [clearManySessionUnread]
  );

  const agentNotificationIcon = (agent: string): string => {
    if (agent === 'antigravity') return '/icons/agents/antigravity.png';
    if (agent === 'claude') return '/icons/agents/claude-code.png';
    if (agent === 'codex') return '/icons/agents/codex.png';
    return '/icons/icon-192.png';
  };

  /**
   * While the PWA is open (and its WebSocket is connected) the alert already arrived live over Cloudflare —
   * don't wait for the browser push service (FCM, which is unreliable in mainland China). Show a local
   * Android/Chrome system notification immediately; the later FCM push with the same alertId is deduped by SW.
   */
  const showLocalAlertNotification = useCallback(async (alert: BridgeAlertEvent) => {
    if (getActiveDevice()) return; // Web Push + SW notifications are bound to the local PWA origin only
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription().catch(() => null);
      if (!sub) return; // system notifications are off in Settings
      if (alert.id) {
        try {
          reg.active?.postMessage({ type: 'MARK_ALERT_SHOWN', alertId: alert.id });
        } catch {}
      }
      const d = new Date(alert.ts || Date.now());
      const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const body = alert.kind === 'completed' ? `${clock} 完成 · ${alert.body}` : alert.body;
      const options: Record<string, unknown> = {
        body,
        icon: agentNotificationIcon(alert.agent),
        badge: '/icons/icon-192.png',
        tag: `multiagent:${alert.sessionId}`,
        renotify: true,
        data: {
          url: `/#chat/${encodeURIComponent(alert.sessionId)}`,
          sessionId: alert.sessionId,
          agent: alert.agent,
          kind: alert.kind,
          doneAt: alert.ts,
          alertId: alert.id,
        },
      };
      if (alert.ts > 0) options.timestamp = alert.ts;
      // ServiceWorkerRegistration.showNotification is callable from the page in Chrome (incl. Android)
      if (typeof reg.showNotification === 'function') {
        await reg.showNotification(alert.title, options as NotificationOptions);
      }
    } catch {}
  }, []);

  const viewedReadSyncRef = useRef<Map<string, number>>(new Map());
  const readTransportSentRef = useRef<Map<string, number>>(new Map());
  const readTransportPendingRef = useRef<Set<string>>(new Set());
  const readTrailingTimerRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const sendSessionReadTransportRef = useRef<(sid: string) => boolean>(() => false);
  const clearReadTrailing = useCallback((sid: string) => {
    const timer = readTrailingTimerRef.current.get(sid);
    if (timer) {
      clearTimeout(timer);
      readTrailingTimerRef.current.delete(sid);
    }
  }, []);
  const scheduleReadTrailing = useCallback((sid: string, delayMs: number) => {
    if (readTrailingTimerRef.current.has(sid)) return;
    const timer = setTimeout(() => {
      readTrailingTimerRef.current.delete(sid);
      sendSessionReadTransportRef.current(sid);
    }, Math.max(50, delayMs));
    readTrailingTimerRef.current.set(sid, timer);
  }, []);
  const sendSessionReadTransport = useCallback(
    (sid: string): boolean => {
      const now = Date.now();
      const lastSent = readTransportSentRef.current.get(sid) || 0;
      if (now - lastSent < 1200) {
        scheduleReadTrailing(sid, 1200 - (now - lastSent));
        return false;
      }
      if (readTransportPendingRef.current.has(sid)) {
        scheduleReadTrailing(sid, 800);
        return false;
      }
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          clearReadTrailing(sid);
          wsRef.current.send(JSON.stringify({ type: 'mark_read', sessionId: sid }));
          readTransportSentRef.current.set(sid, now);
          return true;
        } catch {
          // fallback to HTTP
        }
      }
      clearReadTrailing(sid);
      readTransportPendingRef.current.add(sid);
      void api.markSessionRead(sid).then((ok) => {
        readTransportPendingRef.current.delete(sid);
        if (ok) readTransportSentRef.current.set(sid, Date.now());
        else scheduleReadTrailing(sid, 2000);
      });
      return true;
    },
    [clearReadTrailing, scheduleReadTrailing]
  );
  useEffect(() => {
    sendSessionReadTransportRef.current = sendSessionReadTransport;
  }, [sendSessionReadTransport]);
  useEffect(
    () => () => {
      for (const timer of readTrailingTimerRef.current.values()) clearTimeout(timer);
      readTrailingTimerRef.current.clear();
      if (unreadSuppressTimerRef.current) {
        clearTimeout(unreadSuppressTimerRef.current);
        unreadSuppressTimerRef.current = null;
      }
    },
    []
  );
  const syncSessionReadToHost = useCallback(
    (sid: string) => {
      clearSessionUnread(sid);
      sendSessionReadTransport(sid);
    },
    [clearSessionUnread, sendSessionReadTransport]
  );

  const syncViewedReadToHost = useCallback(
    (sid: string, opts?: { forceNow?: boolean }) => {
      const now = Date.now();
      const last = viewedReadSyncRef.current.get(sid) || 0;
      const minGap = opts?.forceNow ? 250 : 4000;
      if (now - last < minGap) return;
      viewedReadSyncRef.current.set(sid, now);
      syncSessionReadToHost(sid);
    },
    [syncSessionReadToHost]
  );

  const syncUnreadFromSessions = useCallback(
    (sessions: SessionSummary[] | undefined) => {
      if (!sessions || sessions.length === 0) return;
      const state = unreadSyncStateRef.current;
      const newlyCompleted = detectNewlyCompletedSessions(state, sessions);
      const currentChatId = viewRef.current.kind === 'chat' ? viewRef.current.sessionId : null;
      const now = Date.now();

      setUnreadIds((prev) => {
        const { unreadIds: next, changed } = mergeUnreadIdsFromSessions(prev, sessions, newlyCompleted, {
          currentChatId,
          now,
          state,
        });
        if (!changed) return prev;
        try {
          localStorage.setItem('agm_unread_v1', JSON.stringify(Array.from(next).slice(-80)));
        } catch {}
        return next;
      });
      if (currentChatId) {
        const viewing = sessions.find((s) => s.id === currentChatId);
        if (viewing && viewing.unread === true) syncViewedReadToHost(currentChatId, { forceNow: true });
      }
      // Re-evaluate once the shortest read-suppression window expires: an authoritative unread=true snapshot may
      // have landed inside the window and no further snapshot push may come, which used to leave the dot missing.
      if (unreadSuppressTimerRef.current) {
        clearTimeout(unreadSuppressTimerRef.current);
        unreadSuppressTimerRef.current = null;
      }
      let earliestUntil = Infinity;
      for (const until of state.readSuppressedUntil.values()) {
        if (until > now && until < earliestUntil) earliestUntil = until;
      }
      if (earliestUntil !== Infinity) {
        unreadSuppressTimerRef.current = setTimeout(() => {
          unreadSuppressTimerRef.current = null;
          const raw = serverSnapshotRef.current;
          if (raw && raw.sessions.length > 0) syncUnreadFromSessionsRef.current?.(raw.sessions);
        }, earliestUntil - now + 100);
      }
    },
    [syncViewedReadToHost]
  );
  syncUnreadFromSessionsRef.current = syncUnreadFromSessions;

  // Keep recently sent local preview attachments across all incoming detail snapshots until the bridge persists them.
  const sentAttachmentOverlayRef = useRef<Map<string, SentAttachmentOverlay[]>>(new Map());

  // Guards against post-send desktop persistence lag (Item 18: verifies exact sent user message on mid-turn
  // steering!). Multiple guards per session support consecutive steers without overwriting each other.
  const pendingSendGuardRef = useRef<Map<string, PendingSendGuard[]>>(new Map());
  const pushPendingSendGuard = useCallback((sid: string, guard: PendingSendGuard) => {
    const now = Date.now();
    const prev = (pendingSendGuardRef.current.get(sid) || []).filter((g) => now <= g.expiresAt);
    pendingSendGuardRef.current.set(sid, [...prev, guard].slice(-8));
  }, []);
  const dropPendingSendGuard = useCallback((sid: string, optimisticId: string) => {
    const prev = pendingSendGuardRef.current.get(sid);
    if (!prev) return;
    const next = prev.filter((g) => g.optimisticUserMsg.id !== optimisticId);
    if (next.length > 0) pendingSendGuardRef.current.set(sid, next);
    else pendingSendGuardRef.current.delete(sid);
  }, []);

  // Keeps Home showing "running" immediately after a mobile-initiated send / answer / edit until the bridge
  // snapshot catches up (and ignores stale pre-action snapshots while doing so).
  const optimisticRunningRef = useRef<Map<string, OptimisticRunningMark>>(new Map());
  // Optimistically archived/deleted sessions stay hidden even if an older in-flight snapshot still lists them.
  const optimisticHiddenUntilRef = useRef<Map<string, number>>(new Map());
  // Optimistic Home rename / pin values survive stale snapshots until the server snapshot agrees (or TTL).
  const optimisticFieldHoldsRef = useRef<Map<string, OptimisticFieldHold>>(new Map());
  // Question id cleared by the optimistic answer/edit; lets fresh detail reconciliation keep hiding the old
  // pending card while still surfacing a genuinely new question raised later in the new turn.
  const clearedPendingQuestionRef = useRef<Map<string, string>>(new Map());

  const applyServerSnapshot = useCallback((snap: HostSnapshot | null) => {
    serverSnapshotRef.current = snap;
    if (snap && refreshWaitersRef.current.size > 0) {
      for (const notifyWaiter of Array.from(refreshWaitersRef.current)) notifyWaiter();
    }
    if (!snap) {
      setSnapshot(null);
      return;
    }
    const { snapshot: reconciled, deleteIds, confirmedActiveIds } = reconcileSnapshotWithOptimisticRunning(
      snap,
      optimisticRunningRef.current
    );
    for (const id of deleteIds) optimisticRunningRef.current.delete(id);
    for (const id of confirmedActiveIds) {
      const mark = optimisticRunningRef.current.get(id);
      if (mark) mark.confirmedActive = true;
    }
    let next = reconciled;
    const hidden = optimisticHiddenUntilRef.current;
    if (hidden.size > 0) {
      const now = Date.now();
      for (const [id, until] of hidden.entries()) {
        if (now >= until || !snap.sessions.some((s) => s.id === id)) hidden.delete(id);
      }
      if (hidden.size > 0 && next && next.sessions.some((s) => hidden.has(s.id))) {
        next = { ...next, sessions: next.sessions.filter((s) => !hidden.has(s.id)) };
      }
    }
    next = applyOptimisticFieldHolds(next, optimisticFieldHoldsRef.current);
    setSnapshot(next);
  }, []);

  // /api/refresh can answer with a lightweight ack: the bridge already pushed the fresh snapshot over WS.
  // Wait briefly for that frame, then fall back to GET /api/state (e.g. WS temporarily down on the phone).
  // An authoritative push for the open chat must also refresh the cached Home summary so a
  // cleared pending question / waiting state is not preserved by an equal-timestamp stale merge.
  // Run it through the same optimistic-running/field-hold reconciliation as a server snapshot.
  const applyAuthoritativeSessionSummary = useCallback((summary: SessionSummary) => {
    setSnapshot((prev) => {
      if (!prev) return prev;
      const existing = prev.sessions.find((s) => s.id === summary.id);
      if (existing && existing.updatedAt > summary.updatedAt) return prev;
      const withSummary = upsertSnapshotSession(prev, summary, { insertIfMissing: true });
      if (!withSummary) return prev;
      const { snapshot: reconciled, deleteIds, confirmedActiveIds } = reconcileSnapshotWithOptimisticRunning(
        withSummary,
        optimisticRunningRef.current
      );
      for (const id of deleteIds) optimisticRunningRef.current.delete(id);
      for (const id of confirmedActiveIds) {
        const mark = optimisticRunningRef.current.get(id);
        if (mark) mark.confirmedActive = true;
      }
      return applyOptimisticFieldHolds(reconciled, optimisticFieldHoldsRef.current);
    });
  }, []);

  const requestRefresh = useCallback((opts?: { full?: boolean }): Promise<StateResponse> => {
    if (inflightRefreshRef.current) return inflightRefreshRef.current;
    const p = api.refresh(opts).finally(() => {
      if (inflightRefreshRef.current === p) inflightRefreshRef.current = null;
    });
    inflightRefreshRef.current = p;
    return p;
  }, []);

  const resolveRefreshSnapshot = useCallback(
    async (res: StateResponse, fallbackTargetUpdatedAt: number): Promise<HostSnapshot | null> => {
      if (res.snapshot) return res.snapshot;
      if (!res.ack) return null;
      const target = typeof res.updatedAt === 'number' ? res.updatedAt : fallbackTargetUpdatedAt;
      const isFresh = (snap: HostSnapshot | null): snap is HostSnapshot =>
        Boolean(snap) && (target <= 0 || snap!.updatedAt >= target);
      const cur = serverSnapshotRef.current;
      if (isFresh(cur)) return cur;
      if (target > 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            refreshWaitersRef.current.delete(check);
            resolve();
          };
          const check = () => {
            if (isFresh(serverSnapshotRef.current)) finish();
          };
          const timer = setTimeout(finish, 600);
          refreshWaitersRef.current.add(check);
          check();
        });
        const seen = serverSnapshotRef.current;
        if (isFresh(seen)) return seen;
      }
      const stateAttempts = target > 0 ? 2 : 1;
      for (let attempt = 0; attempt < stateAttempts; attempt++) {
        try {
          const st = await api.getState();
          applyBridgeOnline(st.bridgeOnline);
          stateSeqRef.current = typeof st.seq === 'number' ? st.seq : null;
          if (isFresh(st.snapshot)) return st.snapshot;
          if (target <= 0 && st.snapshot) return st.snapshot;
        } catch {}
        if (attempt < stateAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
      const final = serverSnapshotRef.current;
      return isFresh(final) ? final : null;
    },
    [applyBridgeOnline]
  );

  const beginOptimisticRunning = useCallback(
    (
      sessionId: string,
      startedAt: number,
      opts?: { clearPending?: boolean; expiresAt?: number; optimisticSummary?: SessionSummary }
    ) => {
      const existing = optimisticRunningRef.current.get(sessionId);
      const liveExisting = existing && Date.now() <= existing.expiresAt ? existing : null;
      const detailSummary =
        activeDetailRef.current?.summary.id === sessionId ? activeDetailRef.current.summary : null;
      const currentSession =
        snapshotRef.current?.sessions.find((s) => s.id === sessionId) ?? detailSummary;
      const prevSession = liveExisting ? liveExisting.prevSession : currentSession;
      const baselineUpdatedAt = liveExisting
        ? liveExisting.baselineUpdatedAt
        : currentSession?.updatedAt ?? 0;
      const clearPending = Boolean(opts?.clearPending) || Boolean(liveExisting?.clearPending);
      const mark: OptimisticRunningMark = {
        sessionId,
        startedAt: liveExisting?.startedAt ?? startedAt,
        optimisticUpdatedAt: Math.max(liveExisting?.optimisticUpdatedAt ?? 0, startedAt),
        baselineUpdatedAt,
        minVisibleUntil: Math.max(liveExisting?.minVisibleUntil ?? 0, startedAt + 2_500),
        expiresAt: Math.max(
          liveExisting?.expiresAt ?? 0,
          opts?.expiresAt ?? startedAt + OPTIMISTIC_RUNNING_TTL_MS
        ),
        clearPending,
        confirmedActive: liveExisting?.confirmedActive ?? false,
        prevSession: prevSession ? { ...prevSession } : null,
        optimisticSummary: opts?.optimisticSummary ?? liveExisting?.optimisticSummary,
      };
      optimisticRunningRef.current.set(sessionId, mark);
      setSnapshot((prev) => {
        if (!prev) return prev;
        let next = applyOptimisticRunningToSnapshot(prev, sessionId, startedAt, {
          clearPending: opts?.clearPending,
        });
        if (opts?.optimisticSummary && !prev.sessions.some((s) => s.id === sessionId)) {
          next = upsertSnapshotSession(
            next,
            {
              ...opts.optimisticSummary,
              status: 'running',
              updatedAt: Math.max(opts.optimisticSummary.updatedAt, startedAt),
            },
            { insertIfMissing: true }
          );
        }
        return next ?? prev;
      });
    },
    []
  );

  const revertOptimisticRunning = useCallback(
    (sessionId: string, opts?: { restoreSnapshot?: boolean }) => {
      const mark = optimisticRunningRef.current.get(sessionId);
      optimisticRunningRef.current.delete(sessionId);
      if (opts?.restoreSnapshot !== false && mark) {
        setSnapshot((prev) => revertOptimisticRunningInSnapshot(prev, mark));
      }
    },
    []
  );

  const reconcileIncomingDetail = useCallback(
    (sid: string, incoming: SessionDetail, prev: SessionDetail | null): SessionDetail => {
      // 1. Preserve earlier paginated messages if user scrolled up, WITHOUT misplacing optimistic tail messages!
      let base: SessionDetail = incoming;
      if (
        prev &&
        prev.summary.id === sid &&
        prev.oldestIndex < incoming.oldestIndex &&
        prev.messages.length > incoming.messages.length
      ) {
        const incomingIds = new Set(incoming.messages.map((m) => m.id));
        const firstOverlap = prev.messages.findIndex((m) => incomingIds.has(m.id));
        const earlierSlice =
          firstOverlap > 0 ? prev.messages.slice(0, firstOverlap).filter((m) => !m.id.startsWith('opt-')) : [];
        if (earlierSlice.length > 0) {
          base = {
            ...incoming,
            messages: [...earlierSlice, ...incoming.messages],
            oldestIndex: prev.oldestIndex,
            hasMoreBefore: prev.hasMoreBefore,
          };
        }
      }

      // 2. Keep optimistic user message visible until incoming ACTUALLY contains the sent user message (Item 18!)
      const applyAttachmentOverlays = (detail: SessionDetail): SessionDetail => {
        const overlays = sentAttachmentOverlayRef.current.get(sid);
        if (!overlays || overlays.length === 0) return detail;
        const res = applySentAttachmentOverlays(detail, overlays, Date.now());
        if (res.overlays.length > 0) sentAttachmentOverlayRef.current.set(sid, res.overlays);
        else sentAttachmentOverlayRef.current.delete(sid);
        return res.detail;
      };
      const clearMark = optimisticRunningRef.current.get(sid);
      const clearedQuestionId =
        clearMark?.clearPending && Date.now() <= clearMark.expiresAt
          ? clearedPendingQuestionRef.current.get(sid)
          : undefined;
      const clearStalePending = (detail: SessionDetail): SessionDetail => {
        if (!clearedQuestionId || !detail.pendingQuestion) return detail;
        if (clearedQuestionId !== '*' && detail.pendingQuestion.id !== clearedQuestionId) {
          clearedPendingQuestionRef.current.delete(sid);
          return detail;
        }
        return {
          ...detail,
          summary: {
            ...detail.summary,
            // A stale waiting snapshot around a just-answered question must not resurrect the waiting banner.
            status: detail.summary.status === 'waiting' ? 'running' : detail.summary.status,
            needsInput: undefined,
            pendingQuestion: undefined,
          },
          needsInput: undefined,
          pendingQuestion: undefined,
        };
      };
      const finalize = (detail: SessionDetail): SessionDetail =>
        applyAttachmentOverlays(clearStalePending(detail));
      const rawGuards = pendingSendGuardRef.current.get(sid);
      if (!rawGuards || rawGuards.length === 0) return finalize(base);
      const now = Date.now();
      const keptGuards: PendingSendGuard[] = [];
      const claimed = new Set<number>();
      let workingMessages = base.messages;
      let forcedNewTurn = false;
      let forcedContinueRunning = false;
      let clearPendingRequested = false;
      let latestSentAt = 0;
      const incomingActive = base.summary.status === 'running' || base.summary.status === 'cancelling';
      const appendOptimistic = (guard: PendingSendGuard) => {
        if (workingMessages.some((m) => m.id === guard.optimisticUserMsg.id)) return;
        const msg =
          guard.wasAlreadyRunning && !guard.optimisticUserMsg.steer
            ? { ...guard.optimisticUserMsg, steer: true }
            : guard.optimisticUserMsg;
        workingMessages = [...workingMessages, msg];
      };

      for (const guard of rawGuards) {
        if (now > guard.expiresAt) continue;
        const matchedIdx = findSentUserMessageIndex(
          base.messages,
          {
            sentText: guard.sentText,
            hasAttachments: guard.hasAttachments,
            preSendTotal: guard.preSendTotal,
            oldestIndex: base.oldestIndex,
          },
          claimed
        );
        if (matchedIdx >= 0) {
          claimed.add(matchedIdx);
          continue;
        }
        if (guard.wasAlreadyRunning) {
          // Mid-turn steering: keep the optimistic bubble + running state until the desktop transcript
          // actually contains it. New assistant output from the ongoing turn must never drop the steer,
          // but once that output proves the turn moved on without our steer, let the authoritative idle win.
          keptGuards.push(guard);
          appendOptimistic(guard);
          if (incomingActive) guard.confirmedActive = true;
          else if (!detailHasNewAssistantOutput(base, guard.sentAt)) forcedContinueRunning = true;
          latestSentAt = Math.max(latestSentAt, guard.sentAt);
          if (guard.clearPending) clearPendingRequested = true;
          continue;
        }
        if (incomingActive) {
          guard.confirmedActive = true;
          keptGuards.push(guard);
          appendOptimistic(guard);
          latestSentAt = Math.max(latestSentAt, guard.sentAt);
          if (guard.clearPending) clearPendingRequested = true;
          continue;
        }
        // Incoming is idle and our message is not in the transcript yet: either a stale pre-send
        // detail (keep showing optimistic state) or a genuine completion (trust the server).
        if (guard.confirmedActive || detailHasNewAssistantOutput(base, guard.sentAt)) {
          continue;
        }
        keptGuards.push(guard);
        appendOptimistic(guard);
        forcedNewTurn = true;
        latestSentAt = Math.max(latestSentAt, guard.sentAt);
        if (guard.clearPending) clearPendingRequested = true;
      }

      if (keptGuards.length === 0) {
        pendingSendGuardRef.current.delete(sid);
        return finalize(base);
      }
      pendingSendGuardRef.current.set(sid, keptGuards);
      const withOptimisticMessages: SessionDetail =
        workingMessages === base.messages ? base : { ...base, messages: workingMessages };
      if (!forcedNewTurn && !forcedContinueRunning) {
        // Incoming is active: keep its live state authoritative; only clear a answered pending question.
        if (!clearPendingRequested) return finalize(withOptimisticMessages);
        return finalize({
          ...withOptimisticMessages,
          summary: { ...withOptimisticMessages.summary, needsInput: undefined, pendingQuestion: undefined },
          needsInput: undefined,
          pendingQuestion: undefined,
        });
      }
      if (!forcedNewTurn) {
        // Steer while a turn was active: preserve the live task plan / steps, only keep running status.
        const forcedSteer: SessionDetail = {
          ...withOptimisticMessages,
          summary: {
            ...withOptimisticMessages.summary,
            status: 'running',
            updatedAt: Math.max(withOptimisticMessages.summary.updatedAt, latestSentAt),
            ...(clearPendingRequested ? { needsInput: undefined, pendingQuestion: undefined } : {}),
          },
          ...(clearPendingRequested ? { pendingQuestion: undefined, needsInput: undefined } : {}),
        };
        return finalize(forcedSteer);
      }
      const forced: SessionDetail = {
        ...withOptimisticMessages,
        summary: {
          ...withOptimisticMessages.summary,
          status: 'running',
          updatedAt: Math.max(withOptimisticMessages.summary.updatedAt, latestSentAt),
          ...(clearPendingRequested ? { needsInput: undefined, pendingQuestion: undefined } : {}),
        },
        liveStatus: 'Thinking',
        taskPlan: undefined,
        backgroundTasks: undefined,
        ...(clearPendingRequested ? { pendingQuestion: undefined, needsInput: undefined } : {}),
        activeTurnStartedAt: latestSentAt,
      };
      return finalize(forced);
    },
    []
  );

  // Accurate real-time connection status. A short blip (<1.5s) stays "Connected" without flashing;
  // afterwards a phone WS drop while the host isn't confirmed offline shows "connecting" (reconnecting
  // spinner), and only an authoritative host-offline signal or browser network loss shows "offline".
  const liveConnected = wsConnected && bridgeOnline && !networkOffline;
  if (liveConnected) hadLiveConnectionRef.current = true;
  const hostConfirmedOffline = bridgeStateKnown && !bridgeOnline;
  const connectionState: ConnectionState = liveConnected
    ? 'connected'
    : hostConfirmedOffline
      ? 'offline'
      : offlineConfirmed || !hadLiveConnectionRef.current
        ? networkOffline
          ? 'offline'
          : 'connecting'
        : 'connected';
  const connectionStateRef = useRef<ConnectionState>(connectionState);
  connectionStateRef.current = connectionState;

  // Offline-queued messages must only dispatch after a fresh snapshot/refresh for this live host link:
  // a reconnect can otherwise briefly expose the cached (stale) snapshot, causing a premature send.
  const liveConnectedRef = useRef(liveConnected);
  liveConnectedRef.current = liveConnected;
  const [freshSnapshotReady, setFreshSnapshotReady] = useState(false);
  const freshSnapshotReadyRef = useRef(false);
  const liveEpochRef = useRef(0);
  const prevLiveConnectedRef = useRef(false);
  useEffect(() => {
    if (liveConnected) {
      prevLiveConnectedRef.current = true;
      return;
    }
    if (prevLiveConnectedRef.current) {
      prevLiveConnectedRef.current = false;
      liveEpochRef.current += 1;
      if (freshSnapshotReadyRef.current) {
        freshSnapshotReadyRef.current = false;
        setFreshSnapshotReady(false);
      }
    }
  }, [liveConnected]);
  const markFreshSnapshotReady = useCallback((epoch?: number) => {
    if (epoch !== undefined && epoch !== liveEpochRef.current) return;
    if (!freshSnapshotReadyRef.current) {
      freshSnapshotReadyRef.current = true;
      setFreshSnapshotReady(true);
    }
  }, []);

  useEffect(() => {
    if (!authenticated) {
      if (offlineHoldTimerRef.current) {
        clearTimeout(offlineHoldTimerRef.current);
        offlineHoldTimerRef.current = null;
      }
      setOfflineConfirmed(false);
      return;
    }
    if (liveConnected) {
      if (offlineHoldTimerRef.current) {
        clearTimeout(offlineHoldTimerRef.current);
        offlineHoldTimerRef.current = null;
      }
      setOfflineConfirmed(false);
      return;
    }
    if (offlineConfirmed || offlineHoldTimerRef.current) return;
    // Single short hold from losing the live connection so micro-blips never flash a banner/spinner.
    offlineHoldTimerRef.current = setTimeout(() => {
      offlineHoldTimerRef.current = null;
      setOfflineConfirmed(true);
    }, 1_500);
    return () => {
      if (offlineHoldTimerRef.current) {
        clearTimeout(offlineHoldTimerRef.current);
        offlineHoldTimerRef.current = null;
      }
    };
  }, [authenticated, liveConnected, offlineConfirmed]);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((msg: string, opts?: ToastOptions) => {
    const next: ToastState = {
      id: Date.now() + Math.random(),
      text: msg,
      sessionId: opts?.sessionId,
      alert: opts?.alert,
    };
    setToast(next);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const ms = opts?.alert ? 3600 : msg.length > 26 ? 4800 : 2600;
    toastTimerRef.current = setTimeout(() => setToast((cur) => (cur?.id === next.id ? null : cur)), ms);
  }, []);

  const [markingAllRead, setMarkingAllRead] = useState(false);
  const markAllReadBusyRef = useRef(false);
  const markAllRead = useCallback(async () => {
    if (markAllReadBusyRef.current) return;
    const sessions = snapshotRef.current?.sessions || [];
    const localUnread = unreadIdsRef.current;
    const statusById = new Map(sessions.map((s) => [s.id, s.status]));
    const targetIds = new Set<string>();
    const localToClear = new Set<string>();
    for (const sid of localUnread) {
      const status = statusById.get(sid);
      if (status === undefined) {
        localToClear.add(sid); // stale local id no longer present in the host snapshot
      } else if (canShowSessionUnreadDot({ status })) {
        targetIds.add(sid);
        localToClear.add(sid);
      }
    }
    if (targetIds.size === 0 && localToClear.size === 0) return;
    const sessionIds = Array.from(targetIds);
    const applyLocalClear = () => {
      clearManySessionUnread(Array.from(localToClear), {
        allNotifications: true,
        ttlMs: BATCH_READ_SUPPRESS_TTL_MS,
      });
      notify(
        sessionIds.length === 0
          ? '已清除本机未读标记'
          : sessionIds.length === 1
            ? '已标为已读'
            : `已将 ${sessionIds.length} 个会话标为已读`
      );
    };
    if (sessionIds.length === 0) {
      applyLocalClear();
      return;
    }
    markAllReadBusyRef.current = true;
    setMarkingAllRead(true);
    try {
      // The HTTP batch route waits for the bridge (and DO snapshot patch/broadcast) before returning ok,
      // so a success toast is never shown while the desktop sync cannot be reached.
      const ok = await api.markSessionsRead(sessionIds);
      if (!ok) {
        notify('同步电脑端已读失败，请稍后重试');
        return;
      }
      applyLocalClear();
    } finally {
      markAllReadBusyRef.current = false;
      setMarkingAllRead(false);
    }
  }, [clearManySessionUnread, notify]);

  const deleteSessionById = useCallback(
    (sid: string) => {
      const prevSnapshot = snapshotRef.current;
      const removed = prevSnapshot?.sessions.find((s) => s.id === sid);
      // Item 5: Instant optimistic delete + slide back to Home immediately while bridge deletes in background!
      optimisticRunningRef.current.delete(sid);
      optimisticHiddenUntilRef.current.set(sid, Date.now() + OPTIMISTIC_HIDDEN_TTL_MS);
      optimisticFieldHoldsRef.current.delete(sid);
      clearSessionUnread(sid);
      setSnapshot((prev) =>
        prev ? { ...prev, sessions: prev.sessions.filter((s) => s.id !== sid) } : prev
      );
      if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
        nav.navigateHome();
      }
      notify('已删除会话');
      api.deleteSession(sid).catch((err) => {
        // Restore only the failed session instead of rolling the whole list back (which would
        // overwrite newer updates that arrived while the delete request was in flight).
        optimisticHiddenUntilRef.current.delete(sid);
        if (removed) {
          setSnapshot((cur) => {
            if (!cur || cur.sessions.some((s) => s.id === sid)) return cur;
            return { ...cur, sessions: [removed, ...cur.sessions].sort((a, b) => b.updatedAt - a.updatedAt) };
          });
        }
        notify(err instanceof Error ? `删除失败：${err.message}` : '删除会话失败');
      });
    },
    [clearSessionUnread, nav, notify]
  );

  useEffect(() => {
    localStorage.setItem('agm_theme', theme);
    const mq = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

    const syncChrome = () => {
      const isDark = theme === 'dark' || (theme === 'auto' && Boolean(mq?.matches));
      const bg = isDark ? '#000000' : '#ffffff';
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
      document.documentElement.style.backgroundColor = bg;

      // Single media-less <meta name="theme-color"> so Android/HyperOS PWA status bar switches white <-> black
      const metas = Array.from(document.querySelectorAll('meta[name="theme-color"]'));
      let tc = document.getElementById('theme-color-meta') as HTMLMetaElement | null;
      if (!tc) {
        tc = (metas[0] as HTMLMetaElement | undefined) || document.createElement('meta');
        tc.id = 'theme-color-meta';
        tc.name = 'theme-color';
        if (!tc.parentNode) document.head.appendChild(tc);
      }
      for (const m of metas) {
        if (m !== tc) m.remove();
      }
      tc.removeAttribute('media');
      tc.setAttribute('content', bg);

      let cs = document.getElementById('color-scheme-meta') as HTMLMetaElement | null;
      if (!cs) {
        cs = document.createElement('meta');
        cs.id = 'color-scheme-meta';
        cs.name = 'color-scheme';
        document.head.appendChild(cs);
      }
      cs.setAttribute('content', isDark ? 'dark' : 'light');

      const asb = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
      // Opaque status bar (black/default) instead of black-translucent: keeps the header out of
      // iOS 26's system scroll-edge blur pocket and lets theme-color paint the bar solidly.
      if (asb) asb.setAttribute('content', isDark ? 'black' : 'default');
    };

    syncChrome();
    if (theme === 'auto' && mq) {
      mq.addEventListener?.('change', syncChrome);
      return () => mq.removeEventListener?.('change', syncChrome);
    }
    return undefined;
  }, [theme]);

  // Keep --app-height synced with the real viewport height (see web/src/pwa-viewport.ts):
  // Translucent iOS/iPadOS standalone (env(safe-area-inset-top) > 0) uses 100vh + the iPad top
  // blur ramp because innerHeight under-reports by safeTop on iPadOS 26; opaque status bar
  // installs (black/default, env(safe-area-inset-top) === 0) sit below the status bar so
  // innerHeight is the true visible height (100vh would clip the composer at the bottom);
  // keyboard-open shrinks to visualViewport. Pre-paint copy lives in web/index.html.
  useEffect(() => {
    const vv = window.visualViewport;
    const nav = window.navigator as Navigator & { standalone?: boolean };
    const probe = {
      standalone: nav.standalone,
      userAgent: nav.userAgent,
      platform: nav.platform,
      maxTouchPoints: nav.maxTouchPoints,
    };
    const iosStandalone = isIOSStandalone(probe);
    const ipadStandalone = isIPadStandalone(probe);
    const iosTouch = isIOSTouchDevice(probe);
    if (ipadStandalone) {
      document.documentElement.dataset.ipadStandalone = 'true';
    } else {
      delete document.documentElement.dataset.ipadStandalone;
      delete document.documentElement.dataset.pwaTopRamp;
    }
    const safeAreaProbe = iosStandalone ? createSafeAreaTopProbe() : null;
    // Native-app long-press & text-selection hygiene (paired with global user-select: none in app.css):
    // suppress browser text-selection callouts & system context menus on chrome across ALL devices
    // (Android, iOS, PWA), while keeping native edit/paste menus working inside inputs & textareas and
    // native copy/selection inside conversation message text (user bubbles + assistant replies).
    if (iosTouch) {
      document.documentElement.dataset.iosTouch = 'true';
    } else {
      delete document.documentElement.dataset.iosTouch;
    }
    const onGlobalContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && typeof target.closest === 'function') {
        if (target.closest('input, textarea, [contenteditable]')) return;
        // Selectable message text allows the OS copy menu, but embedded controls (code copy button,
        // local-image pill, file-link chips) stay native-app suppressed like all other chrome.
        if (
          target.closest('.chat-scroll [data-selectable-text]') &&
          !target.closest('button, [role="button"]')
        ) {
          return;
        }
      }
      e.preventDefault();
    };
    document.addEventListener('contextmenu', onGlobalContextMenu, true);
    // The root is in normal flow (not fixed) so it can paint to the true screen bottom on iOS 26;
    // keep the document pinned to (0,0) if iOS scrolls it to reveal a focused input.
    const resetWindowScroll = () => {
      if (window.scrollY !== 0 || (vv && vv.offsetTop !== 0)) {
        window.scrollTo(0, 0);
      }
    };
    let lastAppliedHeight = '';
    const syncViewportHeight = () => {
      const safeTop = iosStandalone ? measureSafeAreaInsetTop(safeAreaProbe) : 0;
      if (ipadStandalone) {
        if (shouldReserveIPadTopRamp(probe, safeTop)) {
          if (document.documentElement.dataset.pwaTopRamp !== 'true') {
            document.documentElement.dataset.pwaTopRamp = 'true';
          }
        } else if (document.documentElement.dataset.pwaTopRamp) {
          delete document.documentElement.dataset.pwaTopRamp;
        }
      }
      const next = resolveAppHeight({
        innerHeight: window.innerHeight,
        visualViewportHeight: vv ? vv.height : null,
        iosStandalone,
        safeAreaInsetTop: safeTop,
      });
      if (next && next !== lastAppliedHeight) {
        lastAppliedHeight = next;
        document.documentElement.style.setProperty('--app-height', next);
      }
      resetWindowScroll();
    };
    let focusResetTimers: number[] = [];
    let focusPollTimer: number | null = null;
    const isEditableTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el || typeof el.tagName !== 'string') return false;
      if (el.isContentEditable) return true;
      if (el.tagName === 'TEXTAREA') return true;
      if (el.tagName === 'INPUT') {
        const type = (el as HTMLInputElement).type || 'text';
        return !['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'color', 'hidden'].includes(type);
      }
      return false;
    };
    const stopFocusPoll = () => {
      if (focusPollTimer !== null) {
        window.clearInterval(focusPollTimer);
        focusPollTimer = null;
      }
    };
    // iPadOS (and some IMEs) can present the software keyboard without firing visualViewport
    // `resize` until the first keystroke (candidate bar), leaving the composer covered. While an
    // editable field is focused on touch/iOS devices, poll the live viewport so the shell shrinks
    // above the keyboard immediately.
    const pollViewportOnFocus =
      iosStandalone ||
      (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
    const onFocusActivity = (e: FocusEvent) => {
      resetWindowScroll();
      for (const id of focusResetTimers) window.clearTimeout(id);
      focusResetTimers = [16, 50, 100, 200].map((ms) => window.setTimeout(resetWindowScroll, ms));
      if (!pollViewportOnFocus) return;
      if (e.type === 'focusin' && isEditableTarget(e.target)) {
        if (focusPollTimer === null) {
          focusPollTimer = window.setInterval(syncViewportHeight, 80);
        }
      } else if (e.type === 'focusout') {
        // Keep syncing while the keyboard dismisses, then stop unless focus landed on another field.
        for (const ms of [120, 320, 700]) {
          focusResetTimers.push(
            window.setTimeout(() => {
              syncViewportHeight();
              if (ms >= 700 && !isEditableTarget(document.activeElement)) stopFocusPoll();
            }, ms)
          );
        }
      }
    };
    syncViewportHeight();
    const firstFrameSync = iosStandalone ? window.requestAnimationFrame(syncViewportHeight) : null;
    vv?.addEventListener('resize', syncViewportHeight);
    vv?.addEventListener('scroll', syncViewportHeight);
    window.addEventListener('resize', syncViewportHeight);
    window.addEventListener('orientationchange', syncViewportHeight);
    window.addEventListener('pageshow', syncViewportHeight);
    document.addEventListener('visibilitychange', syncViewportHeight);
    window.addEventListener('focusin', onFocusActivity);
    window.addEventListener('focusout', onFocusActivity);
    return () => {
      if (firstFrameSync !== null) window.cancelAnimationFrame(firstFrameSync);
      safeAreaProbe?.remove();
      vv?.removeEventListener('resize', syncViewportHeight);
      vv?.removeEventListener('scroll', syncViewportHeight);
      window.removeEventListener('resize', syncViewportHeight);
      window.removeEventListener('orientationchange', syncViewportHeight);
      window.removeEventListener('pageshow', syncViewportHeight);
      document.removeEventListener('visibilitychange', syncViewportHeight);
      window.removeEventListener('focusin', onFocusActivity);
      window.removeEventListener('focusout', onFocusActivity);
      document.removeEventListener('contextmenu', onGlobalContextMenu, true);
      stopFocusPoll();
      for (const id of focusResetTimers) window.clearTimeout(id);
    };
  }, []);

  // Jump straight to conversation when user taps a Web Push notification (Item 10: always fetch fresh output!)
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; sessionId?: string } | null;
      if (data?.type === 'OPEN_SESSION' && data.sessionId) {
        syncSessionReadToHost(data.sessionId);
        if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === data.sessionId) {
          void loadSessionDetailRef.current?.(data.sessionId);
        } else {
          nav.navigateTo(
            { kind: 'chat', sessionId: data.sessionId },
            wideLayoutRef.current ? { replace: true } : { preserveOverlays: true }
          );
        }
      }
    };
    sw.addEventListener('message', onSwMessage);
    return () => sw.removeEventListener('message', onSwMessage);
  }, [nav, syncSessionReadToHost]);

  // 1. Check auth status + handle one-tap ?pair=<token> URL automatically (preserving History state!)
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const pairToken = params.get('pair');
        if (pairToken) {
          setLoginBusy(true);
          try {
            // Pairing tokens belong strictly to the current page origin — never forward them to an active remote device.
            const res = await fetch('/api/auth/login', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pairToken }),
            });
            const data = (await res.json().catch(() => ({}))) as { error?: string };
            if (!res.ok) throw new Error(data.error || '配对链接已失效，请重新生成');
            if (getActiveDevice()) setActiveDeviceId(LOCAL_DEVICE_ID);
            if (active) {
              writeAuthHint(true);
              setAuthenticated(true);
              setAuthChecked(true);
              setLoginBusy(false);
              return;
            }
          } catch (err) {
            if (active) {
              setLoginError(err instanceof Error ? err.message : '配对链接已失效，请重新生成');
              setLoginBusy(false);
            }
          } finally {
            params.delete('pair');
            const cleanUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
            window.history.replaceState(window.history.state, '', cleanUrl);
          }
        }
        const st = await api.authStatus();
        if (active) {
          if (st.authenticated) {
            writeAuthHint(true);
            setAuthenticated(true);
          } else {
            writeAuthHint(false);
            detailPendingRef.current = null;
            setSnapshot(null);
            setActiveDetail(null);
            setAuthenticated(false);
          }
          setAuthChecked(true);
        }
      } catch {
        // Network failure on resume must not bounce a previously-authenticated device back to the login
        // screen: the auth hint keeps the app shell loading until a real 401 / unauthenticated status arrives.
        if (active) setAuthChecked(true);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Keep the Worker's copy of the Web Push subscription in sync on every launch (local origin only, so
  // switching to a remote computer never pollutes its Worker with this origin's VAPID-bound subscription).
  useEffect(() => {
    if (!authenticated || getActiveDevice()) return;
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!('PushManager' in window) || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    let active = true;
    void (async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (!sub || !active) return;
        await api.subscribePush({
          endpoint: sub.endpoint,
          keys: {
            p256dh: arrayBufferToBase64Url(sub.getKey('p256dh')),
            auth: arrayBufferToBase64Url(sub.getKey('auth')),
          },
        });
      } catch {}
    })();
    return () => {
      active = false;
    };
  }, [authenticated]);

  // Clear in-memory state immediately whenever the server rejects our session cookie (e.g. rotated SESSION_SECRET).
  // Use a ref for navigateHome so this callback has stable identity and never restarts the main WebSocket effect.
  const navigateHomeRef = useRef(nav.navigateHome);
  navigateHomeRef.current = nav.navigateHome;
  const handleSessionUnauthorized = useCallback(() => {
    writeAuthHint(false);
    detailPendingRef.current = null;
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }
    setWsConnected(false);
    setSnapshot(null);
    setActiveDetail(null);
    setAuthenticated(false);
    navigateHomeRef.current();
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleSessionUnauthorized);
    return () => setUnauthorizedHandler(null);
  }, [handleSessionUnauthorized]);

  // 2. Fetch state + resilient auto-reconnect WebSocket + silent auto-refresh on foreground resume (#19)
  const fetchState = useCallback(async (): Promise<boolean> => {
    try {
      let res = await api.getState();
      applyBridgeOnline(res.bridgeOnline);
      setNetworkOffline(false);
      if (res.bridgeOnline && !res.snapshot) {
        try {
          res = await api.refresh();
          applyBridgeOnline(res.bridgeOnline);
        } catch {}
      }
      stateSeqRef.current = typeof res.seq === 'number' ? res.seq : null;
      if (res.snapshot) {
        // Also accept the DO's cached read-only snapshot when the desktop bridge is offline.
        applyServerSnapshot(res.snapshot);
        syncUnreadFromSessions(res.snapshot.sessions);
        setLoadingState(false);
        return true;
      }
      return false;
    } catch (err) {
      if ((err as { status?: number }).status === 401) {
        handleSessionUnauthorized();
      }
      return false;
    }
  }, [syncUnreadFromSessions, applyBridgeOnline, applyServerSnapshot, handleSessionUnauthorized]);

  useEffect(() => {
    if (!authenticated) return;
    if (!loadingState || snapshot) return;
    const timer = setTimeout(() => {
      if (!snapshotRef.current && viewRef.current.kind === 'home') {
        setLoadingState(false);
      }
    }, 12_000);
    return () => clearTimeout(timer);
  }, [authenticated, loadingState, snapshot]);

  useEffect(() => {
    if (!authenticated) return;
    setWsTimedOut(false);

    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pongWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let connectGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let stateRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let hadConnectedBefore = false;
    let resumeRefreshPending = false;
    let lastResumeAt = 0;
    let silentRefreshing = false;
    let silentRefreshQueued = false;
    let silentRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let silentRefreshRetryCount = 0;
    let lastSilentRefreshAt = 0;
    let initialFreshDone = false;

    const BACKOFF_MS = [400, 900, 1500, 2500, 4000, 6000];

    const clearConnectGrace = () => {
      if (connectGraceTimer) {
        clearTimeout(connectGraceTimer);
        connectGraceTimer = null;
      }
    };

    const startConnectGrace = (graceMs = 8000) => {
      clearConnectGrace();
      setWsTimedOut(false);
      connectGraceTimer = setTimeout(() => {
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          setWsTimedOut(true);
        }
      }, graceMs);
    };

    const executeSilentRefresh = () => {
      if (closed) return;
      if (silentRefreshing) {
        silentRefreshQueued = true;
        return;
      }
      silentRefreshing = true;
      lastSilentRefreshAt = Date.now();
      const refreshEpoch = liveEpochRef.current;
      requestRefresh({ full: !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN })
        .then(async (res) => {
          if (closed) return;
          silentRefreshRetryCount = 0;
          applyBridgeOnline(res.bridgeOnline);
          stateSeqRef.current = typeof res.seq === 'number' ? res.seq : null;
          let snap = res.snapshot;
          if (!snap && res.ack) {
            const before = snapshotRef.current?.updatedAt ?? 0;
            snap = await resolveRefreshSnapshot(res, before);
            if (closed) return;
            if (!snap) throw new Error('刷新快照未到达');
          }
          if (snap) {
            applyServerSnapshot(snap);
            syncUnreadFromSessions(snap.sessions);
            setLoadingState(false);
            if (res.bridgeOnline) markFreshSnapshotReady(refreshEpoch);
          } else if (res.bridgeOnline) {
            setLoadingState(false);
          }
        })
        .catch(() => {
          if (closed) return;
          // One quick retry covers network switches during foreground resume; never silently give up on the only refresh.
          if (silentRefreshRetryCount < 1) {
            silentRefreshRetryCount += 1;
            if (silentRefreshTimer) clearTimeout(silentRefreshTimer);
            silentRefreshTimer = setTimeout(() => {
              silentRefreshTimer = null;
              if (!closed) executeSilentRefresh();
            }, 1500);
          } else {
            // Let a later WS state frame / foreground resume trigger the initial fresh refresh again.
            initialFreshDone = false;
          }
        })
        .finally(() => {
          silentRefreshing = false;
          if (!closed && silentRefreshQueued) {
            silentRefreshQueued = false;
            if (silentRefreshTimer) {
              clearTimeout(silentRefreshTimer);
              silentRefreshTimer = null;
            }
            executeSilentRefresh();
          }
        });
    };

    const runSilentAutoRefresh = () => {
      if (closed) return;
      const refreshNow = Date.now();
      // Coalesce rapid wake/reconnect triggers inside 2s, but queue the follow-up instead of dropping it.
      if (!silentRefreshing && refreshNow - lastSilentRefreshAt >= 2000) {
        executeSilentRefresh();
      } else if (silentRefreshing) {
        silentRefreshQueued = true;
      } else if (!silentRefreshTimer) {
        silentRefreshTimer = setTimeout(() => {
          silentRefreshTimer = null;
          if (!closed) executeSilentRefresh();
        }, Math.max(0, 2000 - (refreshNow - lastSilentRefreshAt)));
      }
      if (viewRef.current.kind === 'chat' && !isPendingCreateSessionId(viewRef.current.sessionId)) {
        const sid = viewRef.current.sessionId;
        const hasLoaded = activeDetailRef.current?.summary.id === sid;
        // Already-loaded conversations refresh in place: reconnects, foreground resumes and running
        // turns must never wipe messages or unmount the composer while the user is typing.
        void loadSessionDetailRef.current?.(sid, hasLoaded ? { silent: true } : undefined);
      }
    };

    const maybeInitialFreshRefresh = () => {
      if (closed || initialFreshDone) return;
      if (!bridgeOnlineRef.current) return;
      initialFreshDone = true;
      runSilentAutoRefresh();
    };

    const connectWs = () => {
      if (closed) return;
      if (
        wsRef.current &&
        (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      if (!connectGraceTimer && !wsTimedOut) {
        startConnectGrace(8000);
      }
      const ws = new WebSocket(getWebSocketUrlFor('/api/ws'));
      wsRef.current = ws;

      ws.onopen = () => {
        clearConnectGrace();
        reconnectAttempt = 0;
        lastPongAtRef.current = Date.now();
        setWsConnected(true);
        setWsTimedOut(false);
        setNetworkOffline(false);
        // Opt in to compact state_patch frames; older DOs simply ignore this capability message.
        try {
          ws.send(JSON.stringify({ type: 'client_caps', statePatches: true }));
        } catch {}
        if (viewRef.current.kind === 'chat' && !isPendingCreateSessionId(viewRef.current.sessionId)) {
          ws.send(JSON.stringify({ type: 'subscribe', sessionId: viewRef.current.sessionId }));
        }
        if (hadConnectedBefore || resumeRefreshPending) {
          resumeRefreshPending = false;
          runSilentAutoRefresh();
        }
        hadConnectedBefore = true;
      };

      ws.onmessage = (ev) => {
        lastPongAtRef.current = Date.now();
        if (wsRef.current === ws) {
          setWsConnected(true);
          setWsTimedOut(false);
          setNetworkOffline(false);
        }
        if (pongWatchdogTimer) {
          clearTimeout(pongWatchdogTimer);
          pongWatchdogTimer = null;
        }
        let msg: HubToClientMessage;
        try {
          msg = resolveDeviceMediaUrls(JSON.parse(ev.data) as HubToClientMessage);
        } catch {
          return;
        }
        if (msg.type === 'pong') {
          return;
        }
        if (msg.type === 'state') {
          applyBridgeOnline(msg.bridgeOnline);
          stateSeqRef.current = typeof msg.seq === 'number' ? msg.seq : null;
          if (msg.snapshot) {
            applyServerSnapshot(msg.snapshot);
            syncUnreadFromSessions(msg.snapshot.sessions);
            setLoadingState(false);
            if (
              refreshingRef.current &&
              msg.bridgeOnline &&
              msg.snapshot.updatedAt > refreshBaseUpdatedAtRef.current
            ) {
              refreshTokenRef.current++;
              refreshingRef.current = false;
              setRefreshing(false);
            }
          }
          if (msg.bridgeOnline) maybeInitialFreshRefresh();
        } else if (msg.type === 'state_patch') {
          applyBridgeOnline(msg.bridgeOnline);
          const patch = msg.patch;
          if (patch && stateSeqRef.current === patch.baseSeq && serverSnapshotRef.current) {
            const next = applySnapshotPatch(serverSnapshotRef.current, patch);
            stateSeqRef.current = patch.seq;
            applyServerSnapshot(next);
            syncUnreadFromSessions(next.sessions);
            setLoadingState(false);
            if (
              refreshingRef.current &&
              msg.bridgeOnline &&
              patch.updatedAt > refreshBaseUpdatedAtRef.current
            ) {
              refreshTokenRef.current++;
              refreshingRef.current = false;
              setRefreshing(false);
            }
          } else if (ws.readyState === WebSocket.OPEN) {
            // Sequence gap (e.g. patch raced an HTTP state fetch): ask the DO for one full state frame.
            try {
              ws.send(JSON.stringify({ type: 'resync' }));
            } catch {}
          } else {
            void fetchState();
          }
          if (msg.bridgeOnline) maybeInitialFreshRefresh();
        } else if (msg.type === 'bridge_status') {
          applyBridgeOnline(msg.online);
          if (msg.online) {
            if (!snapshotRef.current) {
              setLoadingState(true);
              void fetchState();
            }
            if (!initialFreshDone) maybeInitialFreshRefresh();
            else runSilentAutoRefresh();
            if (
              viewRef.current.kind === 'chat' &&
              !isPendingCreateSessionId(viewRef.current.sessionId) &&
              (!activeDetailRef.current || detailErrorRef.current)
            ) {
              const sid = viewRef.current.sessionId;
              const hasLoaded = activeDetailRef.current?.summary.id === sid;
              void loadSessionDetailRef.current?.(sid, hasLoaded ? { silent: true } : undefined);
            }
          }
        } else if (msg.type === 'alert_event') {
          const alert = msg.event;
          const viewingSameChat = viewRef.current.kind === 'chat' && viewRef.current.sessionId === alert.sessionId;
          if (!viewingSameChat) {
            markSessionUnread(alert.sessionId);
            const label = alert.kind === 'needs_input' ? '需要回复' : '已完成';
            const snapshotSession = snapshotRef.current?.sessions.find((s) => s.id === alert.sessionId);
            const sessionTitle =
              alert.sessionTitle?.trim() || snapshotSession?.title?.trim() || alert.body || '当前会话';
            notify(`${label} · ${sessionTitle}`, {
              sessionId: alert.sessionId,
              alert: { agent: alert.agent, label, title: sessionTitle },
            });
            void showLocalAlertNotification(alert);
          } else {
            syncSessionReadToHost(alert.sessionId);
            void loadSessionDetailRef.current?.(alert.sessionId, { silent: true });
          }
        } else if (msg.type === 'session_read') {
          clearSessionUnread(msg.sessionId);
        } else if (msg.type === 'sessions_read') {
          if (Array.isArray(msg.sessionIds) && msg.sessionIds.length > 0) {
            clearManySessionUnread(msg.sessionIds, { ttlMs: BATCH_READ_SUPPRESS_TTL_MS });
          }
        } else if (msg.type === 'session_update') {
          const sid = msg.detail.summary.id;
          if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
            // Invalidate any in-flight detail GET that predates this authoritative push.
            detailRequestSeqRef.current++;
            const prev = activeDetailRef.current?.summary.id === sid ? activeDetailRef.current : null;
            setActiveDetail((prevDetail) => reconcileIncomingDetail(sid, msg.detail, prevDetail));
            applyAuthoritativeSessionSummary(msg.detail.summary);
            if (
              msg.detail.summary.unread === true ||
              (msg.detail.summary.status === 'idle' &&
                prev &&
                (prev.summary.status === 'running' || prev.summary.status === 'cancelling'))
            ) {
              syncViewedReadToHost(sid, { forceNow: true });
            }
            if (detailTimeoutRef.current) {
              clearTimeout(detailTimeoutRef.current);
              detailTimeoutRef.current = null;
            }
            setDetailLoading(false);
            setDetailError(null);
          } else {
            const sm = msg.detail.summary;
            const mark = optimisticRunningRef.current.get(sm.id);
            const liveMark = mark && Date.now() <= mark.expiresAt ? mark : null;
            const active = sm.status === 'running' || sm.status === 'cancelling';
            if (liveMark && active) liveMark.confirmedActive = true;
            if (!(liveMark && !active)) {
              setSnapshot((prev) => upsertSnapshotSession(prev, sm, { insertIfMissing: true }));
            }
          }
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
          setWsConnected(false);
        }
        if (!closed) {
          const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
          reconnectAttempt++;
          // Browser WebSocket hides HTTP 401 on failed handshakes; probe authStatus once on the first
          // failed reconnect while online so rotated SESSION_SECRET kicks open PWAs back to login immediately.
          if (reconnectAttempt === 2 && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            void api
              .authStatus()
              .then((st) => {
                if (!closed && st && st.authenticated === false) {
                  handleSessionUnauthorized();
                }
              })
              .catch(() => {});
          }
          if (reconnectAttempt <= 2) {
            startConnectGrace(8000);
          }
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(connectWs, delay);
        }
      };
    };

    const fetchStateWithRetry = () => {
      if (stateRetryTimer) {
        clearTimeout(stateRetryTimer);
        stateRetryTimer = null;
      }
      void fetchState().then((ok) => {
        if (!ok && !closed) {
          stateRetryTimer = setTimeout(() => {
            if (!closed) void fetchState();
          }, 1800);
        }
      });
    };

    const forceReconnect = (autoRefresh = true) => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pongWatchdogTimer) {
        clearTimeout(pongWatchdogTimer);
        pongWatchdogTimer = null;
      }
      if (wsRef.current) {
        const old = wsRef.current;
        wsRef.current = null;
        try {
          old.close();
        } catch {}
      }
      reconnectAttempt = 0;
      if (autoRefresh) resumeRefreshPending = true;
      setWsConnected(false);
      setNetworkOffline(typeof navigator !== 'undefined' && navigator.onLine === false);
      startConnectGrace(8000);
      connectWs();
      fetchStateWithRetry();
    };

    reconnectNowRef.current = () => forceReconnect(true);
    forceSilentRefreshRef.current = () => runSilentAutoRefresh();
    // Cold starts serve the cached snapshot immediately, then always pull the computer's latest state once.
    void fetchState().then((ok) => {
      if (ok) maybeInitialFreshRefresh();
    });
    connectWs();

    // Auto-reconnect + auto-refresh immediately whenever returning to the PWA (mobile wake, tab focus, network back)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        postSwMessage({ type: 'ACTIVE_SESSION', sessionId: '' });
        return;
      }
      if (viewRef.current.kind === 'chat' && !isPendingCreateSessionId(viewRef.current.sessionId)) {
        postSwMessage({ type: 'ACTIVE_SESSION', sessionId: viewRef.current.sessionId });
        syncSessionReadToHost(viewRef.current.sessionId);
      }
      onResume();
    };

    const onResume = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastResumeAt < 600) return;
      lastResumeAt = now;

      setNetworkOffline(typeof navigator !== 'undefined' && navigator.onLine === false);
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        forceReconnect(true);
        return;
      }
      // Mobile OS sleep often leaves WebSocket half-open: ping immediately and force reconnect if no pong in 2.5s.
      const pingSentAt = Date.now();
      try {
        ws.send(JSON.stringify({ type: 'ping', ts: pingSentAt }));
      } catch {
        forceReconnect(true);
        return;
      }
      if (pongWatchdogTimer) clearTimeout(pongWatchdogTimer);
      pongWatchdogTimer = setTimeout(() => {
        if (lastPongAtRef.current < pingSentAt) {
          forceReconnect(true);
        }
      }, 2500);
      runSilentAutoRefresh();
    };

    const onOffline = () => {
      setNetworkOffline(true);
      setWsConnected(false);
      setWsTimedOut(true);
      if (wsRef.current) {
        const stale = wsRef.current;
        wsRef.current = null;
        try {
          stale.close();
        } catch {}
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('focus', onResume);
    window.addEventListener('online', onResume);
    window.addEventListener('offline', onOffline);

    pingTimer = setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const sentAt = Date.now();
        try {
          ws.send(JSON.stringify({ type: 'ping', ts: sentAt }));
        } catch {
          forceReconnect(false);
          return;
        }
        if (pongWatchdogTimer) clearTimeout(pongWatchdogTimer);
        pongWatchdogTimer = setTimeout(() => {
          if (lastPongAtRef.current < sentAt) {
            forceReconnect(false);
          }
        }, 4000);
      } else if (!closed && !reconnectTimer && navigator.onLine !== false) {
        connectWs();
      }
    }, 20000);

    return () => {
      closed = true;
      reconnectNowRef.current = null;
      forceSilentRefreshRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('focus', onResume);
      window.removeEventListener('online', onResume);
      window.removeEventListener('offline', onOffline);
      clearConnectGrace();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (stateRetryTimer) clearTimeout(stateRetryTimer);
      if (silentRefreshTimer) clearTimeout(silentRefreshTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (pongWatchdogTimer) clearTimeout(pongWatchdogTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [
    authenticated,
    fetchState,
    syncUnreadFromSessions,
    markSessionUnread,
    clearSessionUnread,
    clearManySessionUnread,
    syncSessionReadToHost,
    syncViewedReadToHost,
    notify,
    reconcileIncomingDetail,
    applyServerSnapshot,
    requestRefresh,
    resolveRefreshSnapshot,
    markFreshSnapshotReady,
  ]);

  // 3. Load fresh session detail only — no cached fallback; full-screen spinner only on first entry.
  // Once a conversation is loaded, reconnects/refreshes/offline keep the stale detail + composer mounted and refresh in place.
  const loadSessionDetail = useCallback(
    async (sessionId: string, opts?: { silent?: boolean }) => {
      if (isPendingCreateSessionId(sessionId)) return;
      const current = activeDetailRef.current;
      const sameSession = current?.summary.id === sessionId;
      // Entering a conversation already starts a non-silent load that shows the full-screen ring.
      // A concurrent non-silent trigger for the same entry (late WS connect, focus resume, bridge online)
      // must not clear the detail/re-arm the spinner again after fresh content is already on screen.
      if (!opts?.silent && !sameSession && detailPendingRef.current?.sessionId === sessionId) return;
      // Every fetch (including silent refreshes) takes a fresh sequence number so an older in-flight
      // GET can never overwrite a newer fetch, WS session_update or send/answer/edit result.
      const requestSeq = ++detailRequestSeqRef.current;
      if (!opts?.silent) {
        if (!sameSession) {
          detailPendingRef.current = { sessionId, seq: requestSeq };
          if (detailTimeoutRef.current) {
            clearTimeout(detailTimeoutRef.current);
            detailTimeoutRef.current = null;
          }
          setActiveDetail(null);
          setDetailLoading(true);
          setDetailError(null);
          detailTimeoutRef.current = setTimeout(() => {
            detailTimeoutRef.current = null;
            if (
              viewRef.current.kind === 'chat' &&
              viewRef.current.sessionId === sessionId &&
              activeDetailRef.current?.summary.id !== sessionId
            ) {
              if (detailPendingRef.current?.seq === requestSeq) detailPendingRef.current = null;
              setDetailLoading(false);
              setDetailError(
                connectionStateRef.current === 'offline' ||
                  (typeof navigator !== 'undefined' && navigator.onLine === false)
                  ? '连接不上电脑'
                  : '加载会话超时，请点击重试'
              );
            }
          }, 24_000);
        } else {
          detailPendingRef.current = null;
          setDetailError(null);
        }
      }
      detailInFlightRef.current++;
      const attemptStartedAt = Date.now();
      const canAutoRetry = () =>
        !opts?.silent &&
        connectionStateRef.current !== 'offline' &&
        (typeof navigator === 'undefined' || navigator.onLine !== false);
      const isRetryableDetailError = (err: unknown): boolean => {
        const status = (err as { status?: number } | null)?.status;
        const msg = err instanceof Error ? err.message : String(err || '');
        if (status === 503 && /离线|offline/i.test(msg)) return false;
        return status === undefined || status === 408 || status === 429 || (status >= 500 && status <= 599);
      };
      const classifyDetailError = (err: unknown): string => {
        const status = (err as { status?: number } | null)?.status;
        const msg = err instanceof Error ? err.message : String(err || '');
        if (
          connectionStateRef.current === 'offline' ||
          (typeof navigator !== 'undefined' && navigator.onLine === false) ||
          status === 503 ||
          /离线|offline|无法发送请求到桌面桥/i.test(msg)
        ) {
          return '连接不上电脑';
        }
        if (/超时|timeout|aborted/i.test(msg)) {
          return '加载会话超时，请点击重试';
        }
        return '加载会话失败，请点击重试';
      };
      try {
        let fetched: Awaited<ReturnType<typeof api.getSessionDetail>>;
        try {
          fetched = await api.getSessionDetail(sessionId, { limit: 60 });
        } catch (firstErr) {
          if (
            canAutoRetry() &&
            Date.now() - attemptStartedAt < 10_000 &&
            isRetryableDetailError(firstErr) &&
            requestSeq === detailRequestSeqRef.current &&
            viewRef.current.kind === 'chat' &&
            viewRef.current.sessionId === sessionId
          ) {
            await new Promise((resolve) => setTimeout(resolve, 700));
            if (
              requestSeq !== detailRequestSeqRef.current ||
              viewRef.current.kind !== 'chat' ||
              viewRef.current.sessionId !== sessionId ||
              connectionStateRef.current === 'offline' ||
              (typeof navigator !== 'undefined' && navigator.onLine === false)
            ) {
              if (detailPendingRef.current?.seq === requestSeq) detailPendingRef.current = null;
              throw firstErr;
            }
            fetched = await api.getSessionDetail(sessionId, { limit: 60 });
          } else {
            throw firstErr;
          }
        }
        const { detail } = fetched;
        if (detailPendingRef.current?.seq === requestSeq) detailPendingRef.current = null;
        if (requestSeq !== detailRequestSeqRef.current) return;
        if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sessionId) {
          if (detailTimeoutRef.current) {
            clearTimeout(detailTimeoutRef.current);
            detailTimeoutRef.current = null;
          }
          setActiveDetail((prev) =>
            reconcileIncomingDetail(sessionId, detail, prev?.summary.id === sessionId ? prev : null)
          );
          setDetailLoading(false);
          setDetailError(null);
        }
      } catch (err) {
        if (detailPendingRef.current?.seq === requestSeq) detailPendingRef.current = null;
        // Surface failures immediately (including fast 4xx/5xx from the bridge/worker) instead of
        // making the user wait for the timeout spinner; silent retries keep running when no detail
        // is visible so a transient error self-heals once the retry succeeds.
        if (
          requestSeq === detailRequestSeqRef.current &&
          viewRef.current.kind === 'chat' &&
          viewRef.current.sessionId === sessionId
        ) {
          if (detailTimeoutRef.current) {
            clearTimeout(detailTimeoutRef.current);
            detailTimeoutRef.current = null;
          }
          setDetailError(classifyDetailError(err));
          if (!activeDetailRef.current || activeDetailRef.current.summary.id !== sessionId) {
            setDetailLoading(false);
          }
        }
      } finally {
        detailInFlightRef.current = Math.max(0, detailInFlightRef.current - 1);
      }
    },
    [reconcileIncomingDetail]
  );
  loadSessionDetailRef.current = loadSessionDetail;

  useEffect(() => {
    if (!authenticated) return;
    const prev = prevConnForFreshRef.current;
    prevConnForFreshRef.current = connectionState;
    if (connectionState === 'offline') {
      if (viewRef.current.kind === 'chat') {
        const sid = viewRef.current.sessionId;
        if (isPendingCreateSessionId(sid)) return;
        const hasLoaded = activeDetailRef.current?.summary.id === sid;
        if (detailTimeoutRef.current) {
          clearTimeout(detailTimeoutRef.current);
          detailTimeoutRef.current = null;
        }
        setDetailLoading(false);
        if (!hasLoaded) {
          detailRequestSeqRef.current++;
          detailPendingRef.current = null;
          setActiveDetail(null);
          setDetailError('连接不上电脑');
        }
        // Keep snapshot while inside chat so the composer's model/permission controls don't reflow;
        // ChatView renders the in-chat reconnect banner from connectionState === 'offline'.
      } else if (!snapshotRef.current) {
        setLoadingState(false);
      }
      return;
    }
    const recoveredFromOffline = prev === 'offline';
    const recoveredToConnected = (prev === 'offline' || prev === 'connecting') && connectionState === 'connected';
    if (viewRef.current.kind === 'chat') {
      const sid = viewRef.current.sessionId;
      if (!isPendingCreateSessionId(sid)) {
        const hasLoaded = activeDetailRef.current?.summary.id === sid;
        if (recoveredToConnected || (connectionState === 'connected' && (!hasLoaded || detailErrorRef.current))) {
          if (!hasLoaded && detailPendingRef.current?.sessionId === sid) return;
          void loadSessionDetailRef.current?.(sid, hasLoaded ? { silent: true } : undefined);
        }
      }
    }
    if (viewRef.current.kind === 'home') {
      if (!snapshotRef.current) {
        setLoadingState(true);
        void fetchState();
      } else if (recoveredFromOffline) {
        // Keep the last list on screen and refresh in place (no clearing, no loading ring).
        void fetchState();
        forceSilentRefreshRef.current?.();
      }
    }
  }, [authenticated, connectionState, fetchState]);

  // Long disconnects keep the last snapshot on Home as a read-only list; the host dot + Devices sheet
  // carry the offline state. Only an actually empty view falls back to the unavailable message.
  useEffect(() => {
    if (connectionState !== 'offline' || nav.view.kind === 'chat') return;
    if (!snapshotRef.current) setLoadingState(false);
  }, [connectionState, nav.view.kind]);

  useEffect(() => {
    if (!authenticated) return;
    const timer = setInterval(() => {
      // While confirmed offline (bridge down / no network) do not hammer failing detail requests every 3s;
      // recovery is driven by connectionState transitions / online events instead.
      if (connectionStateRef.current === 'offline') return;
      const view = viewRef.current;
      if (view.kind === 'home') {
        if (!snapshotRef.current) void fetchState();
      } else if (view.kind === 'chat' && !isPendingCreateSessionId(view.sessionId)) {
        const cur = activeDetailRef.current;
        if (
          detailInFlightRef.current === 0 &&
          (!cur || cur.summary.id !== view.sessionId || detailErrorRef.current)
        ) {
          void loadSessionDetailRef.current?.(view.sessionId, { silent: true });
        }
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [authenticated, fetchState]);

  const activeChatId = nav.view.kind === 'chat' ? nav.view.sessionId : null;

  useEffect(() => {
    if (isPendingCreateSessionId(activeChatId)) {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'subscribe', sessionId: null }));
      }
      postSwMessage({ type: 'ACTIVE_SESSION', sessionId: '' });
      setDetailLoading(false);
      setDetailError(null);
      const pendingDetail = pendingCreateDetailsRef.current.get(activeChatId!);
      if (pendingDetail) {
        if (activeDetailRef.current?.summary.id !== activeChatId) {
          setActiveDetail(pendingDetail);
        }
      } else {
        // Reloaded on an expired temporary creating URL — return cleanly to Home.
        nav.navigateHome();
      }
      return;
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'subscribe', sessionId: activeChatId }));
    }
    postSwMessage({ type: 'ACTIVE_SESSION', sessionId: activeChatId || '' });
    if (activeChatId) {
      syncViewedReadToHost(activeChatId, { forceNow: true });
      // Entering (or switching to) a conversation always fetches the latest detail fresh with one
      // loading ring; never paint an older stored snapshot of its running/thinking state first.
      const sameSession = activeDetailRef.current?.summary.id === activeChatId;
      if (
        !sameSession &&
        (connectionStateRef.current === 'offline' ||
          (typeof navigator !== 'undefined' && navigator.onLine === false))
      ) {
        detailRequestSeqRef.current++;
        detailPendingRef.current = null;
        setActiveDetail(null);
        setDetailLoading(false);
        setDetailError('连接不上电脑');
        return;
      }
      void loadSessionDetail(activeChatId, sameSession ? { silent: true } : undefined);
    } else {
      detailRequestSeqRef.current++;
      detailPendingRef.current = null;
      if (detailTimeoutRef.current) {
        clearTimeout(detailTimeoutRef.current);
        detailTimeoutRef.current = null;
      }
      setActiveDetail(null);
      setDetailError(null);
      setDetailLoading(false);
    }
  }, [activeChatId, loadSessionDetail, syncViewedReadToHost]);

  useEffect(() => {
    if (!activeChatId || isPendingCreateSessionId(activeChatId)) return;
    if (activeDetail?.summary.id === activeChatId && activeDetail.summary.unread === true) {
      syncViewedReadToHost(activeChatId, { forceNow: true });
    }
  }, [activeChatId, activeDetail?.summary.id, activeDetail?.summary.unread, syncViewedReadToHost]);

  // Keep Home's snapshot summary in sync with the live detail of the open chat (status/updatedAt/title/unread...)
  // so returning Home immediately reflects the latest state even before the next bridge snapshot push arrives.
  useEffect(() => {
    if (!activeDetail || isPendingCreateSessionId(activeDetail.summary.id)) return;
    const summary = activeDetail.summary;
    const mark = optimisticRunningRef.current.get(summary.id);
    const liveMark = mark && Date.now() <= mark.expiresAt ? mark : null;
    const active = summary.status === 'running' || summary.status === 'cancelling';
    if (liveMark && active) {
      liveMark.optimisticSummary = summary;
    }
    if (liveMark && !active) {
      // A stale idle detail must not erase the optimistic running state on Home; only a completion
      // that actually advanced past the send (or a confirmed active turn) may clear it.
      const genuinelyFinished =
        summary.updatedAt > liveMark.startedAt + 500 || liveMark.confirmedActive;
      if (!genuinelyFinished) return;
      optimisticRunningRef.current.delete(summary.id);
    }
    // Track statuses observed in the open chat too: a very fast turn can finish before any Home snapshot
    // ever reported it as running, and the running -> idle completion must still be recognized as fresh.
    detectNewlyCompletedSessions(unreadSyncStateRef.current, [summary]);
    setSnapshot((prev) => {
      if (!prev) return prev;
      const existing = prev.sessions.find((s) => s.id === summary.id);
      if (existing) {
        // A reconnect refresh may already have delivered a newer authoritative snapshot summary; an old
        // in-flight detail response must never clobber it (status/pending question/etc.) until refreshed.
        if (existing.updatedAt > summary.updatedAt) return prev;
        if (existing.updatedAt === summary.updatedAt) {
          const keepWaitingStatus = existing.status === 'waiting' && summary.status === 'idle';
          const preservePending =
            keepWaitingStatus ||
            (existing.pendingQuestion && !summary.pendingQuestion) ||
            (existing.needsInput && !summary.needsInput) ||
            (existing.autoResumePending && !summary.autoResumePending) ||
            (existing.hasRunningSubagents && !summary.hasRunningSubagents);
          if (preservePending) {
            return upsertSnapshotSession(
              prev,
              {
                ...summary,
                status: keepWaitingStatus ? 'waiting' : summary.status,
                pendingQuestion: summary.pendingQuestion ?? existing.pendingQuestion,
                needsInput: summary.needsInput ?? existing.needsInput,
                autoResumePending: summary.autoResumePending ?? existing.autoResumePending,
                hasRunningSubagents: summary.hasRunningSubagents || existing.hasRunningSubagents,
              },
              { insertIfMissing: true }
            );
          }
        }
      }
      return upsertSnapshotSession(prev, summary, { insertIfMissing: true });
    });
  }, [activeDetail]);

  const handleRefresh = async () => {
    if (refreshingRef.current) return;
    if (connectionStateRef.current === 'offline') {
      // Host is confirmed offline: don't spin on a request that will fail; cached content stays readable.
      void fetchState().catch(() => {});
      notify('电脑主机离线，已显示最近缓存');
      return;
    }
    refreshingRef.current = true;
    const token = ++refreshTokenRef.current;
    const refreshEpoch = liveEpochRef.current;
    refreshBaseUpdatedAtRef.current = snapshotRef.current?.updatedAt ?? 0;
    setRefreshing(true);
    try {
      const res = await requestRefresh({
        full: !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN,
      });
      applyBridgeOnline(res.bridgeOnline);
      stateSeqRef.current = typeof res.seq === 'number' ? res.seq : null;
      let snap = res.snapshot;
      if (!snap && res.ack) {
        snap = await resolveRefreshSnapshot(res, refreshBaseUpdatedAtRef.current);
      }
      if (snap) {
        applyServerSnapshot(snap);
        syncUnreadFromSessions(snap.sessions);
        setLoadingState(false);
        if (res.bridgeOnline) markFreshSnapshotReady(refreshEpoch);
        notify(res.bridgeOnline ? '已同步' : '电脑主机离线，已显示最近缓存');
      } else {
        notify('同步失败，请检查网络后重试');
      }
    } catch (err) {
      // Don't keep the spinner waiting on a fallback GET; reconcile in the background after reporting failure.
      void fetchState().catch(() => {});
      const status = (err as { status?: number }).status;
      notify(status === 503 ? '电脑主机离线，已显示最近缓存' : '同步失败，请检查网络后重试');
    } finally {
      if (refreshTokenRef.current === token) {
        refreshingRef.current = false;
        setRefreshing(false);
      }
    }
  };

  // Offline-queued ("send when online") messages for sessions that are NOT currently open still go out
  // after reconnect — including when the user left the chat or reloaded the PWA while the host was offline.
  // The open chat's own ChatView dispatches its queue so optimistic bubbles/scroll state stay in sync.
  useEffect(() => {
    if (!authenticated || !liveConnected || !freshSnapshotReady || !snapshot) return;
    if (processingOnlineQueueRef.current) {
      onlineQueueRerunRef.current = true;
      return;
    }
    processingOnlineQueueRef.current = true;
    void (async () => {
      const sentSessions = new Set<string>();
      try {
        for (;;) {
          if (!liveConnectedRef.current || !freshSnapshotReadyRef.current) break;
          const liveSnapshot = snapshotRef.current;
          if (!liveSnapshot) break;
          const activeSid = viewRef.current.kind === 'chat' ? viewRef.current.sessionId : null;
          const eligible = new Set<string>();
          for (const s of liveSnapshot.sessions) {
            if (s.id === activeSid) continue;
            if (s.status !== 'idle') continue;
            if (s.hasRunningSubagents || s.needsInput || s.pendingQuestion || s.autoResumePending) continue;
            eligible.add(s.id);
          }
          if (eligible.size === 0) break;
          const claimed = await claimNextSendWhenOnline({
            excludeSessionIds: sentSessions,
            eligibleSessionIds: eligible,
          });
          if (!claimed) break;
          const { sessionId, item } = claimed;
          try {
            const readyFiles = item.files.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
            const filePrefix = readyFiles.length > 0 ? formatAttachedFilesForPrompt(readyFiles) : '';
            const text = [filePrefix, item.text.trim()].filter(Boolean).join('\n\n');
            let resolvedImages = [...item.images];
            const missingDesktop = resolvedImages.filter((i) => !i.desktopPath);
            const totalInlineB64 = missingDesktop.reduce((sum, i) => sum + i.base64.length, 0);
            if (
              missingDesktop.length > 0 &&
              (resolvedImages.length > 2 ||
                totalInlineB64 > 340_000 ||
                missingDesktop.some((i) => i.uploadStatus === 'error'))
            ) {
              const uploadedMap = new Map<string, string>();
              await Promise.all(
                missingDesktop.map(async (img) => {
                  const done = await uploadImageToDesktop(img);
                  uploadedMap.set(img.id, done.desktopPath);
                })
              );
              resolvedImages = resolvedImages.map((img) =>
                uploadedMap.has(img.id)
                  ? { ...img, desktopPath: uploadedMap.get(img.id), uploadStatus: 'ready' as const, uploadError: undefined }
                  : img
              );
            }
            const desktopImages: DesktopImageRef[] = [];
            const images: Array<{ mimeType: string; base64: string; name?: string }> = [];
            for (const img of resolvedImages) {
              if (img.desktopPath) desktopImages.push({ path: img.desktopPath, mimeType: img.mimeType, name: img.name });
              else images.push({ mimeType: img.mimeType, base64: img.base64, name: img.name });
            }
            const hasAttachments = resolvedImages.length > 0 || readyFiles.length > 0;
            const clientMsgId = item.clientMsgId || '';
            if (!clientMsgId) throw new Error('缺少消息幂等标识');
            // Snapshot the message count before sending so a lost response can be reconciled with fresh detail.
            let preSendTotal = liveSnapshot.sessions.find((s) => s.id === sessionId)?.messageCount ?? 0;
            let preDetailBlocked = false;
            try {
              const pre = await api.getSessionDetail(sessionId, { limit: 60 });
              preSendTotal = pre.detail.totalMessages;
              const preSummary = pre.detail.summary;
              preDetailBlocked =
                preSummary.status !== 'idle' ||
                Boolean(preSummary.hasRunningSubagents) ||
                Boolean(preSummary.needsInput || pre.detail.needsInput) ||
                Boolean(preSummary.pendingQuestion || pre.detail.pendingQuestion) ||
                Boolean(preSummary.autoResumePending);
            } catch {
              // Unknown session state (detail failed): don't blind-send; keep it queued for a later refresh.
              preDetailBlocked = true;
            }
            if (preDetailBlocked) {
              // The session became busy or needs input before dispatch; keep the item auto-queued for later.
              releaseClaimedOnlineQueued(sessionId, item, true);
              sentSessions.add(sessionId);
              continue;
            }
            const sendStartedAt = Date.now();
            const retryDelays = [900, 2000];
            let sent = false;
            let lastErr: unknown = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                await api.sendMessage({
                  sessionId,
                  text,
                  modelId: item.modelId,
                  effort: item.effort,
                  permissionModeId: item.permissionModeId,
                  images: images.length > 0 ? images : undefined,
                  desktopImages: desktopImages.length > 0 ? desktopImages : undefined,
                  clientMsgId,
                });
                sent = true;
                break;
              } catch (err) {
                lastErr = err;
                const status = (err as { status?: number }).status;
                const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
                if (!retryable) break;
                if (attempt < retryDelays.length) {
                  await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
                }
              }
            }
            if (!sent) {
              const status = (lastErr as { status?: number } | null)?.status;
              const ambiguous = status === undefined || status === 408 || status === 429 || status >= 500;
              if (ambiguous) {
                try {
                  const { detail: freshDetail } = await api.getSessionDetail(sessionId, { limit: 60 });
                  if (
                    detailConfirmsUserSend(freshDetail, {
                      text,
                      hasAttachments,
                      preSendTotal,
                      sendStartedAt,
                      autoResume: false,
                    })
                  ) {
                    sent = true;
                  }
                } catch {}
              }
            }
            if (sent) {
              completeClaimedOnlineQueued(sessionId, item.id);
              sentSessions.add(sessionId);
              notify('已重新连接电脑，已发出离线排队的消息');
              forceSilentRefreshRef.current?.();
            } else {
              sentSessions.add(sessionId);
              releaseClaimedOnlineQueued(sessionId, item, false);
              notify(lastErr instanceof Error ? `离线排队消息发送失败：${lastErr.message}` : '离线排队消息发送失败');
            }
          } catch (err) {
            sentSessions.add(sessionId);
            releaseClaimedOnlineQueued(sessionId, item, false);
            notify(err instanceof Error ? `离线排队消息发送失败：${err.message}` : '离线排队消息发送失败');
          }
        }
      } finally {
        processingOnlineQueueRef.current = false;
        if (onlineQueueRerunRef.current) {
          onlineQueueRerunRef.current = false;
          setOnlineQueueTick((t) => t + 1);
        }
      }
    })();
  }, [authenticated, liveConnected, freshSnapshotReady, snapshot, activeChatId, onlineQueueTick, notify]);

  // Home long-press session actions: optimistic update, then native annotate/read sync per agent.
  const holdOptimisticField = useCallback((sid: string, patch: Pick<OptimisticFieldHold, 'title' | 'pinned'>) => {
    const prev = optimisticFieldHoldsRef.current.get(sid);
    const keep = prev && prev.expiresAt > Date.now() ? prev : undefined;
    optimisticFieldHoldsRef.current.set(sid, { ...keep, ...patch, expiresAt: Date.now() + OPTIMISTIC_FIELD_HOLD_TTL_MS });
  }, []);

  const dropOptimisticField = useCallback((sid: string, field: 'title' | 'pinned') => {
    const hold = optimisticFieldHoldsRef.current.get(sid);
    if (!hold) return;
    delete hold[field];
    if (hold.title === undefined && hold.pinned === undefined) optimisticFieldHoldsRef.current.delete(sid);
  }, []);

  const homeRenameSession = useCallback(
    async (session: SessionSummary, nextTitle: string) => {
      const title = nextTitle.trim().slice(0, 120);
      if (!title) return;
      const sid = session.id;
      const prevTitle = session.title;
      holdOptimisticField(sid, { title });
      setSnapshot((prev) => patchSnapshotSession(prev, sid, { title }));
      try {
        await api.annotateSession({ sessionId: sid, title });
        notify('已重命名');
      } catch (err) {
        dropOptimisticField(sid, 'title');
        setSnapshot((prev) => patchSnapshotSession(prev, sid, { title: prevTitle }));
        notify(err instanceof Error ? `重命名失败：${err.message}` : '重命名失败');
      }
    },
    [dropOptimisticField, holdOptimisticField, notify]
  );

  const homeTogglePinSession = useCallback(
    async (session: SessionSummary) => {
      const sid = session.id;
      const prevPinned = session.pinned;
      const nextPinned = !prevPinned;
      holdOptimisticField(sid, { pinned: nextPinned });
      setSnapshot((prev) => patchSnapshotSession(prev, sid, { pinned: nextPinned }));
      try {
        await api.annotateSession({ sessionId: sid, pinned: nextPinned });
        notify(nextPinned ? '已置顶' : '已取消置顶');
      } catch (err) {
        dropOptimisticField(sid, 'pinned');
        setSnapshot((prev) => patchSnapshotSession(prev, sid, { pinned: prevPinned }));
        notify(err instanceof Error ? `置顶操作失败：${err.message}` : '置顶操作失败');
      }
    },
    [dropOptimisticField, holdOptimisticField, notify]
  );

  const homeMarkSessionRead = useCallback(
    async (session: SessionSummary) => {
      const sid = session.id;
      const wasUnread = unreadIdsRef.current.has(sid) || session.unread === true;
      clearSessionUnread(sid);
      try {
        // Await the real per-agent write so a failed desktop sync is reported instead of a fake success.
        await api.annotateSession({ sessionId: sid, unread: false });
        notify('已标为已读');
      } catch (err) {
        readSuppressedUntil.delete(sid);
        if (wasUnread) markSessionUnread(sid);
        notify(err instanceof Error ? `标为已读失败：${err.message}` : '标为已读失败');
      }
    },
    [clearSessionUnread, markSessionUnread, notify]
  );

  const homeMarkSessionUnread = useCallback(
    async (session: SessionSummary) => {
      const sid = session.id;
      const wasUnread = unreadIdsRef.current.has(sid);
      unreadHoldUntil.set(sid, Date.now() + UNREAD_HOLD_TTL_MS);
      markSessionUnread(sid);
      try {
        await api.annotateSession({ sessionId: sid, unread: true });
        // Hold stays until syncUnreadFromSessions sees the authoritative unread=true snapshot.
        notify('已标为未读');
      } catch (err) {
        unreadHoldUntil.delete(sid);
        if (!wasUnread) {
          setUnreadIds((prev) => {
            if (!prev.has(sid)) return prev;
            const next = new Set(prev);
            next.delete(sid);
            try {
              localStorage.setItem('agm_unread_v1', JSON.stringify(Array.from(next).slice(-80)));
            } catch {}
            return next;
          });
        }
        notify(err instanceof Error ? `标为未读失败：${err.message}` : '标为未读失败');
      }
    },
    [markSessionUnread, notify]
  );

  const homeArchiveSession = useCallback(
    async (session: SessionSummary) => {
      const sid = session.id;
      const prevSnapshot = snapshotRef.current;
      const removed = prevSnapshot?.sessions.find((s) => s.id === sid) || session;
      optimisticRunningRef.current.delete(sid);
      optimisticHiddenUntilRef.current.set(sid, Date.now() + OPTIMISTIC_HIDDEN_TTL_MS);
      optimisticFieldHoldsRef.current.delete(sid);
      setSnapshot((prev) =>
        prev ? { ...prev, sessions: prev.sessions.filter((s) => s.id !== sid) } : prev
      );
      try {
        await api.annotateSession({ sessionId: sid, archived: true });
        notify('已归档会话');
      } catch (err) {
        optimisticHiddenUntilRef.current.delete(sid);
        setSnapshot((cur) => {
          if (!cur || cur.sessions.some((s) => s.id === sid)) return cur;
          return { ...cur, sessions: [removed, ...cur.sessions].sort((a, b) => b.updatedAt - a.updatedAt) };
        });
        notify(err instanceof Error ? `归档失败：${err.message}` : '归档失败');
      }
    },
    [notify]
  );

  const homeDeleteSession = useCallback(
    (session: SessionSummary) => {
      deleteSessionById(session.id);
    },
    [deleteSessionById]
  );

  // Clear the "Switching to X" boot marker once the target device's auth/snapshot is ready (or fails).
  useEffect(() => {
    if (!switchingTo) return;
    if (authChecked && (!authenticated || snapshot)) {
      clearSwitchingMarker();
      setSwitchingTo(null);
    }
  }, [switchingTo, authChecked, authenticated, snapshot]);

  useEffect(() => {
    if (!switchingTo) return;
    const timer = window.setTimeout(() => {
      clearSwitchingMarker();
      setSwitchingTo(null);
    }, 12000);
    return () => window.clearTimeout(timer);
  }, [switchingTo]);

  const bootSplash = (
    <div className="boot-splash" aria-label={switchingTo ? `Switching to ${switchingTo}` : '加载中'}>
      {switchingTo ? (
        <div className="boot-splash-stack" data-testid="device-switch-splash">
          <span className="boot-splash-ring" />
          <span className="boot-splash-label">Switching to {switchingTo}</span>
        </div>
      ) : (
        <span className="boot-splash-ring" />
      )}
    </div>
  );

  if (!authChecked) {
    return bootSplash;
  }

  if (!authenticated) {
    return (
      <LoginView
        busy={loginBusy}
        error={loginError}
        onLogin={async (passcode) => {
          setLoginBusy(true);
          setLoginError(null);
          try {
            await api.login({ passcode });
            writeAuthHint(true);
            setAuthenticated(true);
          } catch (err) {
            setLoginError(err instanceof Error ? err.message : '口令验证失败');
          } finally {
            setLoginBusy(false);
          }
        }}
      />
    );
  }

  // Keep the transition splash visible while the newly selected device's first state snapshot loads.
  if (switchingTo && !snapshot) {
    return bootSplash;
  }

  // Gate stacked global sheets strictly by topOverlay so nested sheets unwind step-by-step and Escape never double-pops!
  const devicesOpen = nav.topOverlay === 'devices' || nav.topOverlay === 'devices-connect';
  const devicesPage: 'devices' | 'connect' = nav.topOverlay === 'devices-connect' ? 'connect' : 'devices';
  const settingsOpen = nav.topOverlay === 'settings';
  const homeUsageOpen = nav.view.kind === 'home' && nav.topOverlay === 'usage';

  const currentChatId = nav.view.kind === 'chat' ? nav.view.sessionId : null;
  const fallbackChatSummary = currentChatId
    ? snapshot?.sessions.find((s) => s.id === currentChatId)
    : undefined;

  const pageSlideClass = nav.direction !== 'none' ? `nav-page nav-enter-${nav.direction}` : 'nav-page';

  const chatSessionId = nav.view.kind === 'chat' ? nav.view.sessionId : null;
  const newAgent = nav.view.kind === 'new' ? nav.view.agent : undefined;
  const newProject = nav.view.kind === 'new' ? nav.view.project : undefined;
  // Key remounts the welcome composer only when entering "new" with an explicit preset; plain
  // New conversation from the sidebar reuses the same instance (keeps agent/project choice).
  const newPaneKey =
    nav.view.kind === 'new'
      ? `new:${nav.view.agent || 'recent'}:${nav.view.project?.id || ''}`
      : 'new:recent:';
  const activeSidebarSessionId = wideLayout && nav.view.kind === 'chat' ? nav.view.sessionId : null;

  const renderHomePane = (paneClass: string, sidebar: boolean) => (
    <div key="home" className={paneClass}>
      <HomeView
        snapshot={snapshot}
        connectionState={connectionState}
        loading={loadingState}
        refreshing={refreshing}
        unreadIds={unreadIds}
        scrollTopRef={homeScrollTopRef}
        searchScrollTopRef={homeSearchScrollTopRef}
        nav={nav}
        onRefresh={handleRefresh}
        onMarkAllRead={markAllRead}
        markingAllRead={markingAllRead}
        onOpenSession={(s: SessionSummary) => {
          syncSessionReadToHost(s.id);
          nav.navigateTo(
            { kind: 'chat', sessionId: s.id },
            sidebar ? { replace: true } : { preserveOverlays: nav.topOverlay === 'home-search' }
          );
        }}
        onNewConversation={(preset) =>
          nav.navigateTo({ kind: 'new', agent: preset?.agent, project: preset?.project }, sidebar ? { replace: true } : undefined)
        }
        onRenameSession={homeRenameSession}
        onTogglePinSession={homeTogglePinSession}
        onMarkSessionRead={homeMarkSessionRead}
        onMarkSessionUnread={homeMarkSessionUnread}
        onArchiveSession={homeArchiveSession}
        onDeleteSession={homeDeleteSession}
        uiState={homeUiState}
        setUiState={setHomeUiState}
        sidebar={sidebar}
        activeSessionId={sidebar ? activeSidebarSessionId : null}
      />
    </div>
  );

  const renderChatPane = (paneClass: string) => {
    const chatSid = chatSessionId;
    if (!chatSid) return null;
    return (
    <div key={resolveChatMountKey(chatSid)} className={paneClass}>
      <ChatView
        sessionId={chatSid}
        fallbackSummary={fallbackChatSummary}
        detail={activeDetail?.summary.id === chatSid ? activeDetail : null}
        pendingCreateState={pendingCreateStates[chatSid]}
        loading={detailLoading}
        error={detailError}
        onRetry={() => {
          if (nav.view.kind === 'chat') {
            if (detailPendingRef.current?.sessionId === chatSid) detailPendingRef.current = null;
            void loadSessionDetail(chatSid, { silent: false });
          }
        }}
        snapshot={snapshot}
        connectionState={connectionState}
        freshSnapshotReady={freshSnapshotReady}
        nav={nav}
        onBack={nav.navigateBack}
      onLoadEarlier={async (beforeIndex) => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        const { detail: older } = await api.getSessionDetail(sid, {
          limit: 80,
          before: beforeIndex,
        });
        setActiveDetail((prev) => {
          if (!prev || prev.summary.id !== sid) return prev;
          const existingIds = new Set(prev.messages.map((m) => m.id));
          const dedupedOlder = older.messages.filter((m) => !existingIds.has(m.id));
          return {
            ...prev,
            messages: [...dedupedOlder, ...prev.messages],
            hasMoreBefore: older.hasMoreBefore,
            oldestIndex: older.oldestIndex,
          };
        });
      }}
      onSendMessage={async ({ text, modelId, effort, permissionModeId, images, desktopImages, previewImages, previewVideos, previewFiles, clientMsgId, autoResume }) => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        detailRequestSeqRef.current++;
        const hiddenResume = autoResume === true;
        const optimisticId = `opt-${Date.now()}`;
        const sendStartedAt = Date.now();
        const preSendTotal =
          activeDetail?.summary.id === sid
            ? computeSendBaseline(activeDetail)
            : fallbackChatSummary?.messageCount ?? 0;
        const optimisticImageAttachments: NonNullable<ChatMessage['attachments']> = previewImages?.length
          ? previewImages.map((i) => ({
              kind: 'image' as const,
              mimeType: i.mimeType,
              dataUrl: i.dataUrl,
              name: i.name,
            }))
          : images?.length
            ? images.map((i) => ({
                kind: 'image' as const,
                mimeType: i.mimeType,
                dataUrl: `data:${i.mimeType};base64,${i.base64}`,
                name: i.name,
              }))
            : desktopImages?.length
              ? desktopImages.map((i) => ({
                  kind: 'image' as const,
                  mimeType: i.mimeType,
                  name: i.name,
                }))
              : [];
        const optimisticAttachments: NonNullable<ChatMessage['attachments']> = [
          ...optimisticImageAttachments,
          ...(previewVideos || []).map((v) => ({
            kind: 'video' as const,
            mimeType: v.mimeType || 'video/mp4',
            dataUrl: v.posterDataUrl,
            name: v.name,
            sizeBytes: v.sizeBytes,
            durationSec: v.durationSec,
          })),
          ...(previewFiles || []).map((f) => ({
            kind: 'file' as const,
            mimeType: f.mimeType || 'application/octet-stream',
            name: f.name,
            sizeBytes: f.sizeBytes,
            sourcePath: f.desktopPath,
          })),
        ];
        const hasOptimisticAttachments = optimisticAttachments.length > 0;
        const hasAttachments = Boolean(
          images?.length || desktopImages?.length || previewVideos?.length || previewFiles?.length
        );
        const wasAlreadyRunning = Boolean(
          activeDetail?.summary.id === sid &&
            (activeDetail.summary.status === 'running' || activeDetail.summary.status === 'cancelling')
        );
        const optimisticUserMsg: ChatMessage = {
          id: optimisticId,
          role: 'user',
          content: text,
          timestamp: sendStartedAt,
          ...(wasAlreadyRunning ? { steer: true } : {}),
          attachments: hasOptimisticAttachments ? optimisticAttachments : undefined,
        };
        const baselineUpdatedAt = Math.max(
          activeDetail?.summary.id === sid ? activeDetail.summary.updatedAt : 0,
          fallbackChatSummary?.updatedAt ?? 0,
          snapshotRef.current?.sessions.find((s) => s.id === sid)?.updatedAt ?? 0
        );
        if (!hiddenResume) {
          pushPendingSendGuard(sid, {
            preSendTotal,
            sentText: text.trim(),
            hasAttachments: hasOptimisticAttachments,
            optimisticUserMsg,
            sentAt: sendStartedAt,
            expiresAt: sendStartedAt + (wasAlreadyRunning ? 30_000 : 14_000),
            wasAlreadyRunning,
            baselineUpdatedAt,
            confirmedActive: false,
            clearPending: false,
          });
          if (hasOptimisticAttachments) {
            const prevOverlays = sentAttachmentOverlayRef.current.get(sid) || [];
            sentAttachmentOverlayRef.current.set(
              sid,
              [
                ...prevOverlays,
                {
                  id: optimisticId,
                  sentText: text.trim(),
                  hasAttachments: true,
                  attachments: optimisticAttachments,
                  sentAt: sendStartedAt,
                  preSendTotal,
                  expiresAt: sendStartedAt + 60_000,
                },
              ].slice(-12)
            );
          }
        }
        const rollbackDetail =
          !wasAlreadyRunning && activeDetailRef.current?.summary.id === sid
            ? {
                taskPlan: activeDetailRef.current.taskPlan,
                backgroundTasks: activeDetailRef.current.backgroundTasks,
                activeTurnStartedAt: activeDetailRef.current.activeTurnStartedAt,
              }
            : null;
        beginOptimisticRunning(sid, sendStartedAt, {
          expiresAt: sendStartedAt + (wasAlreadyRunning ? 30_000 : OPTIMISTIC_RUNNING_TTL_MS),
        });
        setActiveDetail((prev) => {
          if (!prev || prev.summary.id !== sid) return prev;
          const withMsg = hiddenResume
            ? prev
            : { ...prev, messages: [...prev.messages, optimisticUserMsg] };
          return wasAlreadyRunning
            ? {
                ...withMsg,
                summary: { ...withMsg.summary, status: 'running', updatedAt: sendStartedAt },
              }
            : {
                ...withMsg,
                summary: { ...withMsg.summary, status: 'running', updatedAt: sendStartedAt },
                liveStatus: 'Thinking',
                taskPlan: undefined,
                backgroundTasks: undefined,
                activeTurnStartedAt: sendStartedAt,
              };
        });
        const attemptSend = () =>
          api.sendMessage({
            sessionId: sid,
            text: hiddenResume ? '' : text,
            modelId,
            effort,
            permissionModeId,
            images,
            desktopImages,
            clientMsgId,
            ...(hiddenResume ? { autoResume: true } : {}),
          });
        const retryDelays = [900, 2000];
        let res: Awaited<ReturnType<typeof attemptSend>> | null = null;
        let lastErr: unknown = new Error('发送失败');
        try {
          for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
            try {
              res = await attemptSend();
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              const status = (err as { status?: number }).status;
              const retryable =
                status === undefined || status === 408 || status === 429 || (status >= 500 && status <= 599);
              if (!retryable || attempt >= retryDelays.length) break;
              // Same clientMsgId makes the retry idempotent when the first response was lost in transit.
              await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
            }
          }
          if (!res) {
            // Response lost / timed out: reconcile against a fresh detail before declaring failure.
            try {
              const { detail: freshDetail } = await api.getSessionDetail(sid, { limit: 60 });
              if (
                detailConfirmsUserSend(freshDetail, {
                  text,
                  hasAttachments,
                  preSendTotal,
                  sendStartedAt,
                  autoResume: hiddenResume,
                })
              ) {
                if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
                  detailRequestSeqRef.current++;
                  setActiveDetail((prev) => reconcileIncomingDetail(sid, freshDetail, prev));
                }
                return;
              }
            } catch {}
            throw lastErr;
          }
          if (res.detail) {
            const incoming = res.detail;
            if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
              detailRequestSeqRef.current++;
              setActiveDetail((prev) => reconcileIncomingDetail(sid, incoming, prev));
            }
          }
        } catch (err) {
          if (!hiddenResume) {
            dropPendingSendGuard(sid, optimisticId);
            const failedOverlays = (sentAttachmentOverlayRef.current.get(sid) || []).filter(
              (o) => o.id !== optimisticId
            );
            if (failedOverlays.length > 0) sentAttachmentOverlayRef.current.set(sid, failedOverlays);
            else sentAttachmentOverlayRef.current.delete(sid);
          }
          revertOptimisticRunning(sid, { restoreSnapshot: !wasAlreadyRunning });
          setActiveDetail((prev) =>
            prev && prev.summary.id === sid
              ? {
                  ...prev,
                  summary: { ...prev.summary, status: wasAlreadyRunning ? 'running' : 'idle' },
                  liveStatus: wasAlreadyRunning ? prev.liveStatus : undefined,
                  ...(rollbackDetail || {}),
                  messages: hiddenResume ? prev.messages : prev.messages.filter((m) => m.id !== optimisticId),
                }
              : prev
          );
          throw err;
        }
      }}
      onAnswerQuestion={async (payload) => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        detailRequestSeqRef.current++;
        const prevDetail = activeDetailRef.current?.summary.id === sid ? activeDetailRef.current : null;
        const pending = prevDetail?.pendingQuestion;
        const prevStatusBeforeAnswer = prevDetail?.summary.status;
        const prevLiveStatusBeforeAnswer = prevDetail?.liveStatus;
        const prevTurnStartedBeforeAnswer = prevDetail?.activeTurnStartedAt;
        const now = Date.now();
        const optimisticId = `opt-answer-${now}`;
        let guardAdded = false;
        let clearedPending = false;
        if (pending && prevDetail) {
          if (pending.source === 'next_step') {
            const action = payload.actionId
              ? (pending.actions || []).find(
                  (a) => a.id === payload.actionId || a.action === payload.actionId || a.label === payload.actionId
                )
              : undefined;
            const actionText = (
              action?.message ||
              action?.label ||
              (typeof payload.text === 'string' ? payload.text : '')
            ).trim();
            if (actionText) {
              const optimisticUserMsg: ChatMessage = {
                id: optimisticId,
                role: 'user',
                content: actionText,
                timestamp: now,
              };
              pushPendingSendGuard(sid, {
                preSendTotal: computeSendBaseline(prevDetail),
                sentText: actionText,
                hasAttachments: false,
                optimisticUserMsg,
                sentAt: now,
                expiresAt: now + 14_000,
                wasAlreadyRunning: false,
                baselineUpdatedAt: prevDetail.summary.updatedAt,
                confirmedActive: false,
                clearPending: true,
              });
              guardAdded = true;
              clearedPending = true;
              clearedPendingQuestionRef.current.set(sid, pending.id || '*');
              beginOptimisticRunning(sid, now, { clearPending: true, expiresAt: now + 14_000 });
              setActiveDetail((prev) =>
                prev && prev.summary.id === sid
                  ? {
                      ...prev,
                      summary: { ...prev.summary, status: 'running', updatedAt: now },
                      liveStatus: 'Thinking',
                      taskPlan: undefined,
                      backgroundTasks: undefined,
                      pendingQuestion: undefined,
                      activeTurnStartedAt: now,
                      messages: [...prev.messages, optimisticUserMsg],
                    }
                  : prev
              );
            }
          } else {
            // Tool question: hide the card immediately and show the resumed turn while the bridge responds.
            clearedPending = true;
            clearedPendingQuestionRef.current.set(sid, pending.id || '*');
            beginOptimisticRunning(sid, now, { clearPending: true, expiresAt: now + 14_000 });
            setActiveDetail((prev) =>
              prev && prev.summary.id === sid
                ? {
                    ...prev,
                    summary: { ...prev.summary, status: 'running', updatedAt: now },
                    liveStatus: prev.liveStatus || 'Thinking',
                    pendingQuestion: undefined,
                  }
                : prev
            );
          }
        }
        try {
          const res = await api.answerQuestion({ sessionId: sid, ...payload });
          // Fresh detail arrives through the subscribed session_update WS push; only reconcile an inline detail if provided.
          if (res.detail) {
            const incoming = res.detail;
            if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
              detailRequestSeqRef.current++;
              setActiveDetail((prev) => reconcileIncomingDetail(sid, incoming, prev));
            }
          }
        } catch (err) {
          if (guardAdded) dropPendingSendGuard(sid, optimisticId);
          if (clearedPending) {
            clearedPendingQuestionRef.current.delete(sid);
            revertOptimisticRunning(sid);
            setActiveDetail((prev) =>
              prev && prev.summary.id === sid
                ? {
                    ...prev,
                    summary: {
                      ...prev.summary,
                      status: pending?.source === 'next_step' ? 'idle' : prevStatusBeforeAnswer ?? 'idle',
                    },
                    liveStatus: pending?.source === 'next_step' ? undefined : prevLiveStatusBeforeAnswer,
                    activeTurnStartedAt:
                      pending?.source === 'next_step' ? prev.activeTurnStartedAt : prevTurnStartedBeforeAnswer,
                    pendingQuestion: pending,
                    messages: prev.messages.filter((m) => m.id !== optimisticId),
                  }
                : prev
            );
            await loadSessionDetail(sid, { silent: true }).catch(() => {});
          }
          throw err;
        }
      }}
      onEditMessage={async ({ messageId, text, modelId, effort, permissionModeId }) => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        const editRequestSeq = ++detailRequestSeqRef.current;
        const editStartedAt = Date.now();
        const prevDetail = activeDetailRef.current?.summary.id === sid ? activeDetailRef.current : null;
        if (!prevDetail) throw new Error('会话尚未加载完成，请稍后重试');
        const targetIdx = prevDetail.messages.findIndex((m) => m.id === messageId);
        if (targetIdx < 0) throw new Error('找不到要编辑的消息');
        const optimisticUserMsg: ChatMessage = {
          id: `opt-${editStartedAt}`,
          role: 'user',
          content: text,
          timestamp: editStartedAt,
        };
        setActiveDetail({
          ...prevDetail,
          summary: { ...prevDetail.summary, status: 'running', updatedAt: editStartedAt },
          liveStatus: 'Thinking',
          taskPlan: undefined,
          backgroundTasks: undefined,
          pendingQuestion: undefined,
          activeTurnStartedAt: editStartedAt,
          messages: [...prevDetail.messages.slice(0, targetIdx), optimisticUserMsg],
        });
        clearedPendingQuestionRef.current.set(sid, '*');
        beginOptimisticRunning(sid, editStartedAt, { clearPending: true });
        try {
          const res = await api.editMessage({
            sessionId: sid,
            messageId,
            text,
            ...(modelId ? { modelId } : {}),
            ...(effort ? { effort } : {}),
            ...(permissionModeId ? { permissionModeId } : {}),
          });
          if (res.detail) {
            const incoming = res.detail;
            if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
              detailRequestSeqRef.current++;
              setActiveDetail((prev) => reconcileIncomingDetail(sid, incoming, prev));
            }
          } else {
            await loadSessionDetail(sid, { silent: true });
          }
        } catch (err) {
          revertOptimisticRunning(sid);
          clearedPendingQuestionRef.current.delete(sid);
          if (activeDetailRef.current?.summary.id === sid) {
            // Only restore the pre-edit snapshot if no newer WS detail arrived while the edit was in
            // flight; otherwise a newer state would be clobbered by the old snapshot.
            if (detailRequestSeqRef.current === editRequestSeq) setActiveDetail(prevDetail);
            else void loadSessionDetail(sid, { silent: true }).catch(() => {});
          }
          const errMsg = err instanceof Error ? err.message : '';
          if (errMsg.startsWith('已回退到该消息，但重新发送失败')) {
            void loadSessionDetail(sid, { silent: true });
          }
          throw err;
        }
      }}
      onCancelTurn={async () => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        await api.cancelTurn(sid);
        optimisticRunningRef.current.delete(sid);
        notify('已发送停止指令');
        try {
          await loadSessionDetail(sid, { silent: true });
        } catch {
          // Stop already succeeded; let the next WS push or refresh reconcile the settled state.
        }
      }}
      onAnnotate={async (patch) => {
        if (nav.view.kind !== 'chat') return;
        const sid = chatSid;
        await api.annotateSession({ sessionId: sid, ...patch });
        if (typeof patch.archived === 'boolean') {
          notify(patch.archived ? '已归档会话' : '已取消归档');
          if (patch.archived) {
            if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
              nav.navigateHome();
            }
            void handleRefresh();
            return;
          }
        } else {
          notify(typeof patch.pinned === 'boolean' ? (patch.pinned ? '已置顶' : '已取消置顶') : '已更新');
        }
        if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) {
          await loadSessionDetail(sid);
        }
      }}
      onDeleteSession={async () => {
        if (nav.view.kind !== 'chat') return;
        deleteSessionById(chatSid);
      }}
      onNotify={notify}
    />
    </div>
    );
  };

  const renderNewPane = (paneClass: string, paneKey: string) => (
    <div key={paneKey} className={paneClass}>
      <NewChatView
        snapshot={snapshot}
        connectionState={connectionState}
        initialAgent={newAgent}
        initialProject={newProject}
        nav={nav}
        onBack={nav.navigateBack}
        onCreate={(args: NewChatCreateArgs) => {
          const createdAt = Date.now();
          const tempId = `${PENDING_CREATE_PREFIX}${createdAt}-${Math.random().toString(36).slice(2, 7)}`;
          const clientCreateId = newClientMsgId();
          chatMountKeyBySessionRef.current.set(tempId, tempId);
          if (chatMountKeyBySessionRef.current.size > 48) {
            const firstKey = chatMountKeyBySessionRef.current.keys().next().value;
            if (firstKey && firstKey !== tempId) chatMountKeyBySessionRef.current.delete(firstKey);
          }

          const readyFiles = args.rawFiles.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
          const filePrefix = readyFiles.length > 0 ? formatAttachedFilesForPrompt(readyFiles) : '';
          const finalPrompt = [filePrefix, args.rawText.trim()].filter(Boolean).join('\n\n');

          // Merge any background image uploads that already finished in the draft store right before tap.
          const initialImages: PendingImage[] = args.rawImages.map((img) => {
            if (img.desktopPath) return img;
            const live = getPendingImageFromStore('__new__', img.id);
            return live?.desktopPath
              ? { ...img, desktopPath: live.desktopPath, uploadStatus: 'ready' as const, uploadError: undefined }
              : img;
          });

          const previewVideos = readyFiles
            .filter((f) => f.kind === 'video' || (f.mimeType || '').startsWith('video/'))
            .map((f) => ({
              name: f.name,
              mimeType: f.mimeType,
              posterDataUrl: f.posterDataUrl,
              durationSec: f.durationSec,
              sizeBytes: f.sizeBytes,
            }));
          const previewFiles = readyFiles
            .filter((f) => !(f.kind === 'video' || (f.mimeType || '').startsWith('video/')))
            .map((f) => ({
              name: f.name,
              mimeType: f.mimeType,
              sizeBytes: f.sizeBytes,
              desktopPath: f.desktopPath,
            }));

          const optimisticAttachments: NonNullable<ChatMessage['attachments']> = [
            ...initialImages.map((img) => ({
              kind: 'image' as const,
              mimeType: img.mimeType,
              dataUrl: img.dataUrl,
              name: img.name,
            })),
            ...previewVideos.map((v) => ({
              kind: 'video' as const,
              mimeType: v.mimeType || 'video/mp4',
              dataUrl: v.posterDataUrl,
              name: v.name,
              sizeBytes: v.sizeBytes,
              durationSec: v.durationSec,
            })),
            ...previewFiles.map((f) => ({
              kind: 'file' as const,
              mimeType: f.mimeType || 'application/octet-stream',
              name: f.name,
              sizeBytes: f.sizeBytes,
              sourcePath: f.desktopPath,
            })),
          ];
          const optimisticUserMsg: ChatMessage = {
            id: `opt-${createdAt}`,
            role: 'user',
            content: finalPrompt,
            timestamp: createdAt,
            attachments: optimisticAttachments.length > 0 ? optimisticAttachments : undefined,
          };

          const projectOpt = snapshotRef.current?.agents[args.agent]?.projects.find(
            (p) => p.id === args.projectId
          );
          const firstLine = (
            args.rawText.trim() ||
            normalizeUploadedMediaDisplayText(finalPrompt) ||
            readyFiles[0]?.name ||
            finalPrompt
          )
            .split('\n')[0]
            .trim();
          const tempSummary: SessionSummary = {
            id: tempId,
            agent: args.agent,
            nativeId: tempId,
            title: firstLine.slice(0, 80) || '新会话',
            preview: firstLine.slice(0, 120),
            ...(args.projectId ? { projectId: args.projectId } : {}),
            ...(projectOpt?.name || args.projectName ? { projectName: projectOpt?.name || args.projectName } : {}),
            ...(args.projectPath ? { projectPath: args.projectPath } : {}),
            ...(args.modelId ? { modelId: args.modelId } : {}),
            ...(args.effort ? { effort: args.effort } : {}),
            ...(args.permissionModeId ? { permissionModeId: args.permissionModeId } : {}),
            status: 'idle', // Honest pre-accept status: never start a fake Worked for timer before desktop accepts.
            pinned: false,
            archived: false,
            messageCount: 1,
            createdAt,
            updatedAt: createdAt,
          };
          const tempDetail: SessionDetail = {
            summary: tempSummary,
            messages: [optimisticUserMsg],
            totalMessages: 1,
            hasMoreBefore: false,
            oldestIndex: 0,
            capabilities: {
              canSendMessage: true,
              canSwitchModel: true,
              canCancelTurn: true,
              canAttachImages: true,
            },
          };

          const clearTempState = () => {
            pendingCreateDetailsRef.current.delete(tempId);
            pendingCreateRunningRef.current.delete(tempId);
            setPendingCreateStates((prev) => {
              if (!prev[tempId]) return prev;
              const next = { ...prev };
              delete next[tempId];
              return next;
            });
          };

          let latestImages = initialImages;

          const backToEdit = () => {
            clearTempState();
            restoreFailedDraft('__new__', args.rawText, sanitizeRestoredImages(latestImages), args.rawFiles);
            nav.navigateTo(
              { kind: 'new', agent: args.agent, project: projectOpt },
              { replace: true }
            );
          };

          const setCreateStatus = (patch: Partial<PendingCreateState>) => {
            setPendingCreateStates((prev) => {
              const cur = prev[tempId] || {
                tempId,
                phase: 'sending' as const,
                label: '正在发送给电脑…',
                onRetry: () => void runCreate(latestImages),
                onBackToEdit: backToEdit,
              };
              return { ...prev, [tempId]: { ...cur, ...patch } };
            });
          };

          const runCreate = async (imgsToSend: PendingImage[]) => {
            if (pendingCreateRunningRef.current.has(tempId)) return;
            pendingCreateRunningRef.current.add(tempId);
            try {
              let resolvedImages = [...imgsToSend];
              const missingDesktop = resolvedImages.filter((i) => !i.desktopPath);
              const totalInlineB64 = missingDesktop.reduce((sum, i) => sum + i.base64.length, 0);
              const needsDesktopUpload =
                missingDesktop.length > 0 &&
                (resolvedImages.length > 2 ||
                  totalInlineB64 > 340_000 ||
                  missingDesktop.some((i) => i.uploadStatus === 'uploading' || i.uploadStatus === 'error'));

              if (needsDesktopUpload) {
                const total = resolvedImages.length;
                let doneCount = total - missingDesktop.length;
                setCreateStatus({
                  phase: 'uploading',
                  label: `正在上传图片 (${doneCount}/${total})…`,
                  error: undefined,
                });
                const uploadedMap = new Map<string, string>();
                const failedMap = new Map<string, string>();
                const uploadResults = await Promise.allSettled(
                  missingDesktop.map(async (img) => {
                    try {
                      const done = await awaitOrUploadImageToDesktop(img);
                      uploadedMap.set(img.id, done.desktopPath);
                      doneCount += 1;
                      setCreateStatus({
                        phase: 'uploading',
                        label: doneCount >= total ? '正在发送给电脑…' : `正在上传图片 (${doneCount}/${total})…`,
                        error: undefined,
                      });
                    } catch (err) {
                      failedMap.set(img.id, err instanceof Error ? err.message : '图片上传失败');
                      throw err;
                    }
                  })
                );
                // Keep every succeeded desktopPath and mark failed uploads as 'error' so rollback never spins forever!
                resolvedImages = resolvedImages.map((img) => {
                  if (uploadedMap.has(img.id)) {
                    return {
                      ...img,
                      desktopPath: uploadedMap.get(img.id),
                      uploadStatus: 'ready' as const,
                      uploadError: undefined,
                    };
                  }
                  if (failedMap.has(img.id)) {
                    return { ...img, uploadStatus: 'error' as const, uploadError: failedMap.get(img.id) };
                  }
                  return img;
                });
                latestImages = resolvedImages;
                const firstRejected = uploadResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
                if (firstRejected) {
                  throw firstRejected.reason instanceof Error
                    ? firstRejected.reason
                    : new Error('部分图片上传到电脑失败，请重试');
                }
              }

              setCreateStatus({
                phase: 'sending',
                label: '正在发送给电脑…',
                error: undefined,
              });

              const desktopImages: DesktopImageRef[] = [];
              const inlineImages: Array<{ mimeType: string; base64: string; name?: string }> = [];
              for (const img of resolvedImages) {
                if (img.desktopPath) {
                  desktopImages.push({ path: img.desktopPath, mimeType: img.mimeType, name: img.name });
                } else {
                  inlineImages.push({ mimeType: img.mimeType, base64: img.base64, name: img.name });
                }
              }

              let created: Awaited<ReturnType<typeof api.createSession>> | null = null;
              let lastErr: unknown = new Error('创建会话失败');
              const retryDelays = [1200];
              for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
                try {
                  created = await api.createSession({
                    agent: args.agent,
                    projectId: args.projectId,
                    projectPath: args.projectPath,
                    modelId: args.modelId,
                    effort: args.effort,
                    permissionModeId: args.permissionModeId,
                    text: finalPrompt,
                    images: inlineImages.length > 0 ? inlineImages : undefined,
                    desktopImages: desktopImages.length > 0 ? desktopImages : undefined,
                    clientCreateId,
                  });
                  lastErr = null;
                  break;
                } catch (err) {
                  lastErr = err;
                  const status = (err as { status?: number }).status;
                  const retryable =
                    status === undefined || status === 408 || status === 429 || (status >= 500 && status <= 599);
                  if (!retryable || attempt >= retryDelays.length) break;
                  await new Promise((r) => setTimeout(r, retryDelays[attempt]));
                }
              }
              if (!created) throw lastErr;

              const sid = created.sessionId;
              const acceptedAt = Date.now();
              chatMountKeyBySessionRef.current.set(sid, tempId);
              clearTempState();

              const optimisticSummary: SessionSummary = created.detail?.summary ?? {
                ...tempSummary,
                id: sid,
                nativeId: sid.slice(args.agent.length + 1),
                status: 'running',
                messageCount: 0,
                updatedAt: acceptedAt,
              };
              const upgradedUserMsg: ChatMessage = {
                ...optimisticUserMsg,
                id: `opt-${acceptedAt}`,
              };
              pushPendingSendGuard(sid, {
                preSendTotal: 0,
                sentText: finalPrompt.trim(),
                hasAttachments: optimisticAttachments.length > 0,
                optimisticUserMsg: upgradedUserMsg,
                sentAt: acceptedAt,
                expiresAt: acceptedAt + 30_000,
                wasAlreadyRunning: false,
                baselineUpdatedAt: 0,
                confirmedActive: false,
                clearPending: false,
              });
              beginOptimisticRunning(sid, acceptedAt, {
                expiresAt: acceptedAt + 30_000,
                optimisticSummary,
              });
              if (optimisticAttachments.length > 0) {
                const prevOverlays = sentAttachmentOverlayRef.current.get(sid) || [];
                sentAttachmentOverlayRef.current.set(
                  sid,
                  [
                    ...prevOverlays,
                    {
                      id: upgradedUserMsg.id,
                      sentText: finalPrompt.trim(),
                      hasAttachments: true,
                      attachments: optimisticAttachments,
                      sentAt: acceptedAt,
                      preSendTotal: 0,
                      expiresAt: acceptedAt + 60_000,
                    },
                  ].slice(-12)
                );
              }
              const initialDetail: SessionDetail = created.detail ?? {
                summary: optimisticSummary,
                messages: [],
                totalMessages: 0,
                hasMoreBefore: false,
                oldestIndex: 0,
                liveStatus: 'Thinking',
                activeTurnStartedAt: acceptedAt,
                capabilities: {
                  canSendMessage: true,
                  canSwitchModel: true,
                  canCancelTurn: true,
                  canAttachImages: true,
                },
              };
              const reconciled = reconcileIncomingDetail(sid, initialDetail, null);
              if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === tempId) {
                detailRequestSeqRef.current++;
                setActiveDetail(reconciled);
                nav.navigateTo({ kind: 'chat', sessionId: sid }, { replace: true });
              } else {
                forceSilentRefreshRef.current?.();
                notify('新会话已发出', { sessionId: sid });
              }
            } catch (err) {
              pendingCreateRunningRef.current.delete(tempId);
              const errMsg = err instanceof Error ? err.message : '创建会话失败';
              if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === tempId) {
                setCreateStatus({
                  phase: 'error',
                  label: '发送失败',
                  error: errMsg,
                  onRetry: () => void runCreate(latestImages),
                  onBackToEdit: backToEdit,
                });
              } else {
                clearTempState();
                if (!hasDraftOrAttachmentsInStore('__new__')) {
                  restoreFailedDraft('__new__', args.rawText, sanitizeRestoredImages(latestImages), args.rawFiles);
                }
                notify(`创建会话失败：${errMsg}`);
              }
            }
          };

          // 0ms synchronous transition onto the conversation screen with text + image thumbnails visible!
          const missingInit = initialImages.filter((i) => !i.desktopPath);
          const initInlineB64 = missingInit.reduce((sum, i) => sum + i.base64.length, 0);
          const willUpload =
            missingInit.length > 0 &&
            (initialImages.length > 2 ||
              initInlineB64 > 340_000 ||
              missingInit.some((i) => i.uploadStatus === 'uploading' || i.uploadStatus === 'error'));
          const initDone = initialImages.length - missingInit.length;

          pendingCreateDetailsRef.current.set(tempId, tempDetail);
          setActiveDetail(tempDetail);
          setDetailLoading(false);
          setDetailError(null);
          setPendingCreateStates((prev) => ({
            ...prev,
            [tempId]: {
              tempId,
              phase: willUpload ? 'uploading' : 'sending',
              label: willUpload ? `正在上传图片 (${initDone}/${initialImages.length})…` : '正在发送给电脑…',
              onRetry: () => void runCreate(latestImages),
              onBackToEdit: backToEdit,
            },
          }));
          nav.navigateTo({ kind: 'chat', sessionId: tempId }, { replace: true });
          void runCreate(initialImages);
        }}
        onNotify={notify}
      />
    </div>
  );

  return (
    <div className="app-shell">
      {wideLayout ? (
        <WideLayout
          sidebar={renderHomePane('wide-pane wide-pane-home', true)}
          main={
            chatSessionId
              ? renderChatPane('wide-pane wide-pane-chat')
              : renderNewPane('wide-pane wide-pane-new', newPaneKey)
          }
        />
      ) : (
        <>
          {nav.view.kind === 'home' && renderHomePane(pageSlideClass, false)}
          {nav.view.kind === 'chat' && renderChatPane(pageSlideClass)}
          {nav.view.kind === 'new' && renderNewPane(pageSlideClass, 'new')}
        </>
      )}
      {/* Global History-Stack-Backed Sheets */}
      <DevicesSheet
        open={devicesOpen}
        page={devicesPage}
        snapshot={snapshot}
        connectionState={connectionState}
        onOpenConnect={() => nav.pushOverlay('devices-connect')}
        onBackToDevices={() => nav.popOverlay()}
        onReconnect={() => {
          reconnectNowRef.current?.();
          void handleRefresh();
        }}
        onClose={() => {
          if (nav.topOverlay === 'devices-connect') nav.popOverlays(2);
          else nav.popOverlay();
        }}
      />

      <UsageSheet
        open={homeUsageOpen}
        snapshot={snapshot}
        onClose={() => nav.popOverlay()}
      />

      <SettingsSheet
        open={settingsOpen}
        snapshot={snapshot}
        connectionState={connectionState}
        theme={theme}
        onChangeTheme={setTheme}
        onNotify={notify}
        onLogout={async () => {
          if (!getActiveDevice() && typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window) {
            try {
              const reg = await navigator.serviceWorker.ready;
              const sub = await reg.pushManager.getSubscription();
              if (sub) {
                const ep = sub.endpoint;
                await sub.unsubscribe().catch(() => {});
                await api.unsubscribePush({ endpoint: ep }).catch(() => {});
              }
            } catch {}
          }
          await api.logout().catch(() => {});
          writeAuthHint(false);
          detailPendingRef.current = null;
          setSnapshot(null);
          setActiveDetail(null);
          setAuthenticated(false);
          nav.navigateHome();
        }}
        onClose={() => nav.popOverlay()}
      />

      {toastPresence.mounted && lastToastRef.current && (
        <button
          type="button"
          className={`toast-pill ${lastToastRef.current.alert ? 'toast-alert' : ''} ${nav.view.kind === 'home' ? 'home-toast' : ''} ${toastPresence.closing ? 'is-closing' : ''}`}
          data-testid="toast-pill"
          onClick={() => {
            const current = toast || lastToastRef.current;
            setToast(null);
            if (!current?.sessionId) return;
            const sid = current.sessionId;
            if (viewRef.current.kind === 'chat' && viewRef.current.sessionId === sid) return;
            syncSessionReadToHost(sid);
            nav.navigateTo(
              { kind: 'chat', sessionId: sid },
              wideLayout ? { replace: true } : { preserveOverlays: true }
            );
          }}
        >
          {lastToastRef.current.alert ? (
            <>
              <AgentLogo agent={lastToastRef.current.alert.agent} size={16} />
              <span className="toast-alert-label">{lastToastRef.current.alert.label} ·</span>
              <span className="toast-alert-title">{` ${lastToastRef.current.alert.title}`}</span>
            </>
          ) : (
            lastToastRef.current.text
          )}
        </button>
      )}
    </div>
  );
}
