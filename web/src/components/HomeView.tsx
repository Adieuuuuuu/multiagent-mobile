import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react';
import {
  formatCompactRelativeTime,
  groupSessionsByDate,
  groupSessionsByStatus,
  type SessionStatusGroupKey,
} from '@shared/format';
import type { AgentId, HostSnapshot, ProjectOption, SessionSummary } from '@shared/protocol';
import { listSessionIdsWithDrafts } from '../hooks/useDrafts';
import type { NavigationController } from '../hooks/useNavigationStack';
import { usePresence } from '../hooks/usePresence';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { useSidebarFilterPills } from '../hooks/useSidebarFilterPills';
import { canShowSessionUnreadDot } from '../session-snapshot';
import { BottomSheet } from './BottomSheet';
import {
  AgentLogo,
  DotsMatrixSpinner,
  IconArrowUp,
  IconCheck,
  IconChevron,
  IconCircleCheck,
  IconClock,
  IconClose,
  IconFilter,
  IconFolder,
  IconGauge,
  IconGroupBy,
  IconMarkRead,
  IconMarkUnread,
  IconMonitor,
  IconPlus,
  IconRefreshCircle,
  IconSearch,
  IconSettings,
  IconStatus,
  IconWarningTriangle,
} from './BrandIcons';
import { SessionActionMenu, type SessionMenuAnchor } from './SessionActionMenu';
import type { ConnectionState } from './DevicesSheet';

export type GroupMode = 'status' | 'date' | 'project';

export const GROUP_MODE_STORAGE_KEY = 'agm_group_mode_v1';
export const SEARCH_HISTORY_STORAGE_KEY = 'agm_search_history_v1';
const MAX_SEARCH_HISTORY = 8;

export function readSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
      if (out.length >= MAX_SEARCH_HISTORY) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function addSearchHistoryItem(prev: string[], rawTerm: string): string[] {
  const trimmed = rawTerm.trim();
  if (!trimmed) return prev;
  const key = trimmed.toLowerCase();
  const next = [trimmed, ...prev.filter((item) => item.toLowerCase() !== key)].slice(0, MAX_SEARCH_HISTORY);
  try {
    localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function removeSearchHistoryItem(prev: string[], term: string): string[] {
  const key = term.trim().toLowerCase();
  const next = prev.filter((item) => item.toLowerCase() !== key);
  try {
    localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function clearSearchHistoryStorage(): string[] {
  try {
    localStorage.removeItem(SEARCH_HISTORY_STORAGE_KEY);
  } catch {}
  return [];
}

const GROUP_MODE_OPTIONS: Array<{ mode: GroupMode; label: string }> = [
  { mode: 'status', label: 'Status' },
  { mode: 'date', label: 'Date' },
  { mode: 'project', label: 'Project' },
];
const GROUP_MODE_LABELS: Record<GroupMode, string> = {
  status: 'Status',
  date: 'Date',
  project: 'Project',
};

const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;
const LONG_PRESS_CLICK_GUARD_MS = 700;

export interface HomeUiState {
  agentFilter: 'all' | AgentId;
  groupMode: GroupMode;
  query: string;
  pinnedOpen: boolean;
  collapsedProjects: Record<string, boolean>;
}

export const DEFAULT_HOME_UI_STATE: HomeUiState = {
  agentFilter: 'all',
  groupMode: 'date',
  query: '',
  pinnedOpen: true,
  collapsedProjects: {},
};

export function readStoredGroupMode(): GroupMode {
  try {
    const saved = localStorage.getItem(GROUP_MODE_STORAGE_KEY);
    if (saved === 'status' || saved === 'date' || saved === 'project') return saved;
  } catch {}
  return DEFAULT_HOME_UI_STATE.groupMode;
}

interface HomeViewProps {
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  loading: boolean;
  refreshing: boolean;
  unreadIds: Set<string>;
  scrollTopRef: MutableRefObject<number>;
  searchScrollTopRef?: MutableRefObject<number>;
  nav: NavigationController;
  onRefresh: () => void;
  onMarkAllRead: () => void | Promise<void>;
  markingAllRead?: boolean;
  onOpenSession: (session: SessionSummary) => void;
  onNewConversation: (preset?: { agent?: AgentId; project?: ProjectOption }) => void;
  onRenameSession: (session: SessionSummary, title: string) => void | Promise<void>;
  onTogglePinSession: (session: SessionSummary) => void | Promise<void>;
  onMarkSessionRead: (session: SessionSummary) => void | Promise<void>;
  onMarkSessionUnread: (session: SessionSummary) => void | Promise<void>;
  onArchiveSession: (session: SessionSummary) => void | Promise<void>;
  onDeleteSession: (session: SessionSummary) => void | Promise<void>;
  uiState: HomeUiState;
  setUiState: Dispatch<SetStateAction<HomeUiState>>;
  /** Wide two-pane sidebar variant: in-flow New conversation/search actions, no floating dock. */
  sidebar?: boolean;
  activeSessionId?: string | null;
}

export function HomeView({
  snapshot,
  connectionState,
  loading,
  refreshing,
  unreadIds,
  scrollTopRef,
  searchScrollTopRef,
  nav,
  onRefresh,
  onMarkAllRead,
  markingAllRead = false,
  onOpenSession,
  onNewConversation,
  onRenameSession,
  onTogglePinSession,
  onMarkSessionRead,
  onMarkSessionUnread,
  onArchiveSession,
  onDeleteSession,
  uiState,
  setUiState,
  sidebar = false,
  activeSessionId = null,
}: HomeViewProps) {
  const { agentFilter, groupMode, query, pinnedOpen, collapsedProjects } = uiState;
  const patchUi = useCallback(
    (patch: Partial<HomeUiState>) => setUiState((prev) => ({ ...prev, ...patch })),
    [setUiState]
  );
  const setAgentFilter = (v: 'all' | AgentId) => patchUi({ agentFilter: v });
  const setGroupMode = (v: GroupMode) => {
    try {
      localStorage.setItem(GROUP_MODE_STORAGE_KEY, v);
    } catch {}
    patchUi({ groupMode: v });
  };
  const setQuery = (v: string) => patchUi({ query: v });
  const setPinnedOpen = (updater: boolean | ((v: boolean) => boolean)) =>
    setUiState((prev) => {
      const next = typeof updater === 'function' ? updater(prev.pinnedOpen) : updater;
      try {
        localStorage.setItem('agm_pinned_open_v1', next ? '1' : '0');
      } catch {}
      return { ...prev, pinnedOpen: next };
    });
  const setCollapsedProjects = (
    updater: Record<string, boolean> | ((v: Record<string, boolean>) => Record<string, boolean>)
  ) =>
    setUiState((prev) => ({
      ...prev,
      collapsedProjects: typeof updater === 'function' ? updater(prev.collapsedProjects) : updater,
    }));
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [searchHistory, setSearchHistory] = useState<string[]>(() => readSearchHistory());
  const recordSearchHistory = useCallback((term: string) => {
    setSearchHistory((prev) => addSearchHistoryItem(prev, term));
  }, []);
  const handlePickHistory = useCallback(
    (term: string) => {
      setSearchHistory((prev) => addSearchHistoryItem(prev, term));
      patchUi({ query: term });
      searchInputRef.current?.blur();
    },
    [patchUi]
  );
  const handleRemoveHistory = useCallback((term: string) => {
    setSearchHistory((prev) => removeSearchHistoryItem(prev, term));
  }, []);
  const handleClearHistory = useCallback(() => {
    setSearchHistory(clearSearchHistoryStorage());
  }, []);
  const [collapsedDates, setCollapsedDates] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem('agm_collapsed_dates_v1');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const [collapsedStatus, setCollapsedStatus] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem('agm_collapsed_status_v1');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const filterRowRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchContentRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Long-press gesture state: Pointer Events + touch slop + lift-stamped ghost-click protection
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressRectRef = useRef<SessionMenuAnchor | null>(null);
  const longPressTriggeredRef = useRef(false);
  const longPressClickGuardUntilRef = useRef(0);
  const [menuAnchor, setMenuAnchor] = useState<SessionMenuAnchor>({ left: 8, top: 120, bottom: 168 });
  const [renameDraft, setRenameDraft] = useState('');

  useEffect(() => {
    return () => {
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  const toggleDateGroup = (key: string) => {
    setCollapsedDates((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem('agm_collapsed_dates_v1', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const toggleStatusGroup = (key: string) => {
    setCollapsedStatus((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem('agm_collapsed_status_v1', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const searchOpen = nav.topOverlay === 'home-search';
  const searchSheetOpen = nav.overlays.includes('home-search');
  // When HomeView remounts with home-search already on the overlay stack (returning from a chat
  // opened via search or a toast jump), keep the search drawer stationary with zero slide-up replay!
  const [suppressSearchEnterAnim, setSuppressSearchEnterAnim] = useState<boolean>(() =>
    nav.overlays.includes('home-search')
  );
  const filterPopoverOpen = nav.topOverlay === 'home-filter';
  const filterPopoverPresence = usePresence(filterPopoverOpen, 150);
  const closeSearch = useCallback(() => {
    searchInputRef.current?.blur();
    if (searchScrollTopRef) searchScrollTopRef.current = 0;
    if (nav.topOverlay === 'home-search') nav.popOverlay();
  }, [nav, searchScrollTopRef]);

  useEffect(() => {
    if (!searchSheetOpen) {
      if (searchScrollTopRef) searchScrollTopRef.current = 0;
      if (suppressSearchEnterAnim) {
        const timer = setTimeout(() => setSuppressSearchEnterAnim(false), 220);
        return () => clearTimeout(timer);
      }
    }
  }, [searchSheetOpen, suppressSearchEnterAnim, searchScrollTopRef]);

  useLayoutEffect(() => {
    if (searchSheetOpen && searchContentRef.current && searchScrollTopRef && searchScrollTopRef.current > 0) {
      searchContentRef.current.scrollTop = searchScrollTopRef.current;
    }
  }, [searchSheetOpen, searchScrollTopRef]);

  useEffect(() => {
    if (filterPopoverOpen) setGroupPickerOpen(false);
  }, [filterPopoverOpen]);

  const ptr = usePullToRefresh({
    rootRef,
    scrollRef,
    refreshing,
    enabled: !nav.topOverlay,
    onRefresh,
  });

  // Restore scroll position ONCE on mount (zero scroll-pixel React re-renders!)
  useEffect(() => {
    if (scrollRef.current && scrollTopRef.current > 0) {
      scrollRef.current.scrollTop = scrollTopRef.current;
    }
  }, [scrollTopRef]);

  const queryRef = useRef(query);
  queryRef.current = query;
  const prevTopOverlayRef = useRef<string | null>(null);
  useSidebarFilterPills(sidebar, filterRowRef);
  useEffect(() => {
    const prevTop = prevTopOverlayRef.current;
    prevTopOverlayRef.current = nav.topOverlay;
    if (searchOpen) {
      // Returning from a stacked session menu/sheet OR returning from a chat opened via search
      // keeps the search input unfocused so the mobile keyboard does not cover preserved results.
      const fromAction = Boolean(
        prevTop &&
          (prevTop.startsWith('session-menu:') ||
            prevTop.startsWith('home-rename:') ||
            prevTop.startsWith('home-delete-confirm:'))
      );
      if (fromAction || queryRef.current.trim()) return;
      const timer = setTimeout(() => searchInputRef.current?.focus(), 120);
      return () => clearTimeout(timer);
    }
    // Keep the query while a session menu/sheet is stacked on top of home-search OR while viewing
    // a Chat opened from mobile home-search (where Back returns to the search screen).
    if (queryRef.current && (sidebar || nav.view.kind === 'home') && !nav.overlays.includes('home-search')) {
      const timer = setTimeout(() => setQuery(''), 200);
      return () => clearTimeout(timer);
    }
  }, [searchOpen, sidebar, nav.view.kind, nav.topOverlay, nav.overlays]);

  const draftIds = useMemo(() => listSessionIdsWithDrafts(), [snapshot, nav.view]);
  const sessions = snapshot?.sessions || [];
  const unreadCount = useMemo(
    () => sessions.reduce((n, s) => n + (unreadIds.has(s.id) && canShowSessionUnreadDot(s) ? 1 : 0), 0),
    [sessions, unreadIds]
  );

  // Overlay-driven session actions (all History-backed so Android Back unwinds them one by one).
  const topOverlay = nav.topOverlay;
  const menuParam = topOverlay?.startsWith('session-menu:') ? topOverlay.slice('session-menu:'.length) : null;
  const menuSessionId = menuParam ? decodeURIComponent(menuParam) : null;
  const menuSession = menuSessionId ? sessions.find((s) => s.id === menuSessionId) ?? null : null;
  const menuSessionRef = useRef<SessionSummary | null>(null);
  if (menuSession) menuSessionRef.current = menuSession;
  const menuPresence = usePresence(Boolean(menuSession), 140);
  const renderedMenuSession = menuPresence.mounted ? menuSession ?? menuSessionRef.current : null;

  const renameParam = topOverlay?.startsWith('home-rename:') ? topOverlay.slice('home-rename:'.length) : null;
  const renameSessionId = renameParam ? decodeURIComponent(renameParam) : null;
  const renameSession = renameSessionId ? sessions.find((s) => s.id === renameSessionId) ?? null : null;

  const deleteParam = topOverlay?.startsWith('home-delete-confirm:')
    ? topOverlay.slice('home-delete-confirm:'.length)
    : null;
  const deleteSessionId = deleteParam ? decodeURIComponent(deleteParam) : null;
  const deleteTarget = deleteSessionId ? sessions.find((s) => s.id === deleteSessionId) ?? null : null;
  const deleteTargetRef = useRef<SessionSummary | null>(null);
  if (deleteTarget) deleteTargetRef.current = deleteTarget;
  const deletePresence = usePresence(Boolean(deleteTarget), 180);
  const renderedDeleteTarget = deletePresence.mounted ? deleteTarget ?? deleteTargetRef.current : null;

  // If the target session disappears from the snapshot while its menu/sheet/dialog is open (e.g. deleted or
  // archived from the desktop), auto-pop the stale overlay after a short grace so our own pop + optimistic
  // removal settle first; otherwise the stuck overlay would keep pull-to-refresh and long-press disabled.
  const overlayTargetSid = menuSessionId ?? renameSessionId ?? deleteSessionId;
  const overlayTargetMissing = Boolean(overlayTargetSid && !sessions.some((s) => s.id === overlayTargetSid));
  const navRef = useRef(nav);
  navRef.current = nav;
  const autoClosedOverlayRef = useRef<string | null>(null);
  useEffect(() => {
    if (!overlayTargetMissing) {
      autoClosedOverlayRef.current = null;
      return;
    }
    const top = nav.topOverlay;
    if (!top || autoClosedOverlayRef.current === top) return;
    const timer = setTimeout(() => {
      autoClosedOverlayRef.current = top;
      navRef.current.popOverlay();
    }, 300);
    return () => clearTimeout(timer);
  }, [nav.topOverlay, overlayTargetMissing]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const openSessionMenu = useCallback(
    (session: SessionSummary, rect: SessionMenuAnchor) => {
      setMenuAnchor({ left: rect.left, top: rect.top, bottom: rect.bottom });
      nav.pushOverlay(`session-menu:${encodeURIComponent(session.id)}`);
    },
    [nav]
  );

  const beginRowPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, s: SessionSummary) => {
    longPressTriggeredRef.current = false;
    longPressClickGuardUntilRef.current = 0;
    clearLongPressTimer();
    longPressOriginRef.current = null;
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    longPressOriginRef.current = { x: e.clientX, y: e.clientY };
    const rowRect = e.currentTarget.getBoundingClientRect();
    longPressRectRef.current = { left: rowRect.left, top: rowRect.top, bottom: rowRect.bottom };
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressOriginRef.current = null;
      const topNow = navRef.current.topOverlay;
      if (topNow) return;
      longPressTriggeredRef.current = true;
      longPressClickGuardUntilRef.current = Date.now() + LONG_PRESS_CLICK_GUARD_MS;
      try {
        navigator.vibrate?.(12);
      } catch {}
      openSessionMenu(s, longPressRectRef.current || { left: 8, top: 120, bottom: 168 });
    }, LONG_PRESS_MS);
  };

  const moveRowPointer = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = longPressOriginRef.current;
    if (!origin) return;
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    if (dx * dx + dy * dy > LONG_PRESS_MOVE_TOLERANCE_PX * LONG_PRESS_MOVE_TOLERANCE_PX) {
      longPressOriginRef.current = null;
      clearLongPressTimer();
    }
  };

  const endRowPointer = () => {
    longPressOriginRef.current = null;
    clearLongPressTimer();
    // Stamp the ghost-click guard at finger lift so holds longer than the timer never open the chat on release.
    if (longPressTriggeredRef.current) {
      longPressClickGuardUntilRef.current = Date.now() + LONG_PRESS_CLICK_GUARD_MS;
    }
  };

  const handleRowContextMenu = (e: ReactMouseEvent<HTMLButtonElement>, s: SessionSummary) => {
    e.preventDefault();
    if (longPressTriggeredRef.current) return;
    clearLongPressTimer();
    longPressOriginRef.current = null;
    const topNow = navRef.current.topOverlay;
    if (topNow) return;
    // Desktop right-click (or browsers that fire contextmenu before our timer) opens the same menu;
    // preventDefault suppresses the native copy/context menu in the PWA.
    longPressTriggeredRef.current = true;
    longPressClickGuardUntilRef.current = Date.now() + LONG_PRESS_CLICK_GUARD_MS;
    const rect = e.currentTarget.getBoundingClientRect();
    openSessionMenu(s, { left: rect.left, top: rect.top, bottom: rect.bottom });
  };

  const homeSessions = useMemo(
    () => sessions.filter((s) => agentFilter === 'all' || s.agent === agentFilter),
    [sessions, agentFilter]
  );

  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return homeSessions.filter((s) => {
      const hay = `${s.title} ${s.projectName || ''} ${s.preview || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [homeSessions, query]);

  const pinnedSessions = useMemo(() => homeSessions.filter((s) => s.pinned), [homeSessions]);
  // Pinned sessions live in the Pinned section only — don't list them a second time in date/project groups.
  const unpinnedSessions = useMemo(() => homeSessions.filter((s) => !s.pinned), [homeSessions]);
  const dateGroups = useMemo(() => groupSessionsByDate(unpinnedSessions), [unpinnedSessions]);
  const statusGroups = useMemo(
    () => groupSessionsByStatus(unpinnedSessions, unreadIds),
    [unpinnedSessions, unreadIds]
  );

  const renderStatusGroupIcon = (key: SessionStatusGroupKey) => {
    if (key === 'blocked') return <IconWarningTriangle size={15} />;
    if (key === 'running') return <IconStatus size={15} />;
    if (key === 'unread') return <IconMarkUnread size={16} />;
    return <IconCircleCheck size={16} />;
  };

  const projectGroups = useMemo(() => {
    const map = new Map<string, { key: string; name: string; sessions: SessionSummary[]; latest: number }>();
    for (const s of unpinnedSessions) {
      const name = s.projectName || '无项目';
      const key = name.toLowerCase();
      let g = map.get(key);
      if (!g) {
        g = { key, name, sessions: [], latest: s.updatedAt };
        map.set(key, g);
      }
      g.sessions.push(s);
      if (s.updatedAt > g.latest) g.latest = s.updatedAt;
    }
    return Array.from(map.values()).sort((a, b) => b.latest - a.latest);
  }, [unpinnedSessions]);

  const renderSessionRow = (s: SessionSummary, hideProjectSub = false) => {
    const hasDraft = draftIds.has(s.id);
    const showSub = hasDraft || (!hideProjectSub && Boolean(s.projectName));
    const isRowRunning = s.status === 'running' || s.status === 'cancelling' || Boolean(s.hasRunningSubagents);
    const isRowWaiting = s.status === 'waiting';
    const isUnreadCompleted = !isRowRunning && !isRowWaiting && unreadIds.has(s.id);
    const isActive = Boolean(sidebar && activeSessionId && activeSessionId === s.id);
    return (
      <button
        key={s.id}
        type="button"
        className={`session-row ${isActive ? 'is-active' : ''}`}
        aria-current={isActive ? 'true' : undefined}
        data-testid={`session-row-${s.agent}`}
        onPointerDown={(e) => beginRowPointerDown(e, s)}
        onPointerMove={moveRowPointer}
        onPointerUp={endRowPointer}
        onPointerCancel={endRowPointer}
        onPointerLeave={endRowPointer}
        onContextMenu={(e) => handleRowContextMenu(e, s)}
        onClick={() => {
          if (longPressTriggeredRef.current || Date.now() < longPressClickGuardUntilRef.current) {
            longPressTriggeredRef.current = false;
            longPressClickGuardUntilRef.current = 0;
            return;
          }
          if (scrollRef.current) scrollTopRef.current = scrollRef.current.scrollTop;
          if (searchOpen) {
            if (query.trim()) recordSearchHistory(query);
            searchInputRef.current?.blur();
          }
          onOpenSession(s);
        }}
      >
        <span className="session-row-icon">
          <AgentLogo agent={s.agent} size={18} />
        </span>
        <div className="session-row-main">
          <div className="session-row-title">{s.title}</div>
          {showSub && (
            <div className="session-row-sub-row">
              {hasDraft && <span className="draft-tag">草稿</span>}
              {!hideProjectSub && s.projectName && <span className="session-row-sub">{s.projectName}</span>}
            </div>
          )}
        </div>
        <span className="session-row-right">
          {isRowRunning ? (
            <span className="session-running-dots" aria-label="执行中" data-testid="session-running-spinner">
              <DotsMatrixSpinner size={16} />
            </span>
          ) : isRowWaiting ? (
            <span className="session-waiting-pill" aria-label="需要回复" data-testid="session-waiting-pill">
              需回复
            </span>
          ) : isUnreadCompleted ? (
            <span className="session-unread-dot" aria-label="已完成未读" data-testid="session-unread-dot" />
          ) : (
            <span className="session-row-time">{formatCompactRelativeTime(s.updatedAt)}</span>
          )}
        </span>
      </button>
    );
  };

  const autoRefreshing = refreshing || (connectionState === 'connecting' && !loading && !snapshot);
  const indicatorSpinning = refreshing || autoRefreshing;
  const showPullHeader = ptr.active || indicatorSpinning;
  const hasSearchQuery = Boolean(query.trim());

  const homeActionsNode = (
    <div className="home-floating-actions">
      <button
        type="button"
        className="floating-new-pill"
        data-testid="new-conversation-btn"
        onClick={() =>
          onNewConversation({ agent: agentFilter === 'all' ? undefined : agentFilter })
        }
      >
        <IconPlus size={18} />
        <span>New conversation</span>
      </button>
      <button
        type="button"
        className="floating-search-circle"
        aria-label="搜索会话"
        data-testid="home-search-btn"
        onClick={() => nav.pushOverlay('home-search')}
      >
        <IconSearch size={18} />
      </button>
    </div>
  );

  return (
    <div
      className={`home-page ${sidebar ? 'home-page-sidebar' : ''}`}
      ref={rootRef}
    >
      {/* Frozen top zone ending right below the Agent filter pills (Item 7) with soft blur fade seam */}
      <div className="home-sticky-top">
        <header className="top-bar home-top-bar">
          <div className="top-bar-left">
            <button
              type="button"
              className="host-pill"
              data-testid="host-pill"
              onClick={() => nav.pushOverlay('devices')}
              aria-label="主机连接状态"
            >
              <span className="host-monitor-wrap">
                <IconMonitor size={17} />
                <span className={`host-corner-dot ${connectionState}`} data-testid="home-conn-dot" />
              </span>
              <span className="host-pill-name">{snapshot?.hostName || 'Desktop'}</span>
              <IconChevron dir="down" size={13} />
            </button>
          </div>

          <div className="top-bar-right">
            <button
              type="button"
              className="circle-top-btn"
              aria-label="Usage & Quotas"
              data-testid="home-usage-btn"
              onClick={() => nav.pushOverlay('usage')}
            >
              <IconGauge size={18} />
            </button>
            <button
              type="button"
              className={`circle-top-btn ${filterPopoverOpen ? 'active' : ''}`}
              aria-label="筛选与分组"
              data-testid="home-filter-btn"
              onClick={() => (filterPopoverOpen ? nav.popOverlay() : nav.pushOverlay('home-filter'))}
            >
              <IconFilter size={18} />
            </button>
            <button
              type="button"
              className="circle-top-btn"
              aria-label="设置"
              data-testid="home-settings-btn"
              onClick={() => nav.pushOverlay('settings')}
            >
              <IconSettings size={18} />
            </button>
          </div>
        </header>

        {sidebar && (
          <div className="home-sidebar-actions" data-testid="home-sidebar-actions">
            {homeActionsNode}
          </div>
        )}

        {/* Agent Filter Pills — frozen with header, zero session count numbers (Items 7 & 10) */}
        <div ref={filterRowRef} className="agent-filter-row" role="tablist" aria-label="按 Agent 筛选">
          <button
            type="button"
            role="tab"
            aria-selected={agentFilter === 'all'}
            className={`filter-pill ${agentFilter === 'all' ? 'active' : ''}`}
            onClick={() => setAgentFilter('all')}
          >
            <span className="filter-pill-label">All</span>
          </button>
          {(['antigravity', 'claude', 'codex'] as AgentId[]).map((a) => (
            <button
              key={a}
              type="button"
              role="tab"
              aria-selected={agentFilter === a}
              className={`filter-pill ${agentFilter === a ? 'active' : ''}`}
              data-testid={`filter-${a}`}
              onClick={() => setAgentFilter(a)}
            >
              <AgentLogo agent={a} size={15} />
              <span className="filter-pill-label">{a === 'antigravity' ? 'Antigravity' : a === 'claude' ? 'Claude' : 'Codex'}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Compact Floating Filter Popover matching native APP (Item 12: inline Group by + monochrome pills, no Running only) */}
      {filterPopoverPresence.mounted && (
        <div
          className={`popover-backdrop ${filterPopoverPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="home-filter-popover"
          onClick={(e) => {
            if (e.target === e.currentTarget && !filterPopoverPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`floating-popover top-right native-filter-popover ${filterPopoverPresence.closing ? 'is-closing' : ''}`}>
            {!groupPickerOpen ? (
              <div className="native-filter-panel" data-testid="home-filter-panel">
                <button
                  type="button"
                  className="native-filter-group-row native-filter-action"
                  data-testid="group-by-row"
                  aria-controls="home-filter-group-panel"
                  onClick={() => setGroupPickerOpen(true)}
                >
                  <span className="native-filter-action-icon">
                    <IconGroupBy size={18} />
                  </span>
                  <span className="native-filter-action-label">Group by</span>
                  <span className="native-filter-row-value" data-testid="group-by-current">
                    {GROUP_MODE_LABELS[groupMode]}
                  </span>
                  <span className="native-filter-row-chevron" aria-hidden="true">
                    <IconChevron dir="right" size={15} />
                  </span>
                </button>
                <div className="native-filter-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="native-filter-action"
                  data-testid="mark-all-read-btn"
                  disabled={unreadCount === 0 || markingAllRead}
                  onClick={() => {
                    if (unreadCount === 0 || markingAllRead) return;
                    void onMarkAllRead();
                    nav.popOverlay();
                  }}
                >
                  <span className="native-filter-action-icon">
                    <IconMarkRead size={18} />
                  </span>
                  <span className="native-filter-action-label">Mark all as read</span>
                  {unreadCount > 0 && (
                    <span className="native-filter-action-count" data-testid="mark-all-read-count">
                      {unreadCount}
                    </span>
                  )}
                </button>
              </div>
            ) : (
              <div className="native-filter-panel" id="home-filter-group-panel" data-testid="home-filter-group-panel">
                <button
                  type="button"
                  className="native-filter-action native-filter-back-row"
                  data-testid="group-by-back"
                  aria-label="返回 Group by"
                  onClick={() => setGroupPickerOpen(false)}
                >
                  <span className="native-filter-action-icon">
                    <IconChevron dir="left" size={16} />
                  </span>
                  <span className="native-filter-action-label">Group by</span>
                </button>
                <div className="native-filter-divider" aria-hidden="true" />
                <div role="menu" aria-label="Group by options">
                  {GROUP_MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupMode === opt.mode}
                      className={`native-filter-action native-filter-option ${groupMode === opt.mode ? 'active' : ''}`}
                      data-testid={`group-by-${opt.mode}`}
                      onClick={() => {
                        setGroupMode(opt.mode);
                        nav.popOverlay();
                      }}
                    >
                      <span className="native-filter-action-icon">
                        {opt.mode === 'status' ? (
                          <IconStatus size={18} />
                        ) : opt.mode === 'date' ? (
                          <IconClock size={18} />
                        ) : (
                          <IconFolder size={18} />
                        )}
                      </span>
                      <span className="native-filter-action-label">{opt.label}</span>
                      {groupMode === opt.mode && (
                        <span className="native-filter-option-check" aria-hidden="true">
                          <IconCheck size={16} />
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="home-body-wrap">
        <div
          className={`ptr-indicator ptr-overlay ${showPullHeader ? 'visible' : ''} ${indicatorSpinning ? 'refreshing' : ''} ${ptr.readyToRelease ? 'armed' : ''}`}
          data-testid="ptr-indicator"
        >
          <span className="ptr-ring-only">
            <IconRefreshCircle size={24} progress={1} spinning={indicatorSpinning} />
          </span>
        </div>
        <div className={`home-pull-surface ${ptr.dragging ? 'is-dragging' : ''}`}>
        {/* Scrollable Home List with single monochrome pull-to-refresh ring (Item 3) & Auto-Hiding Scrollbar */}
        <div
          ref={scrollRef}
          className="scroll-body home-scroll auto-hide-scroll"
          data-testid="home-scroll"
          onScroll={(e) => {
            const el = e.currentTarget;
            scrollTopRef.current = el.scrollTop;
            setShowScrollTop(el.scrollTop > 320);
            el.classList.add('is-scrolling');
            if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
            scrollIdleTimerRef.current = setTimeout(() => {
              el.classList.remove('is-scrolling');
            }, 700);
          }}
        >
          {!loading && pinnedSessions.length > 0 && (
            <>
              <div className="section-header-row" style={{ paddingBottom: 2 }}>
                <button
                  type="button"
                  className="section-toggle"
                  onClick={() => setPinnedOpen((v) => !v)}
                  aria-expanded={pinnedOpen}
                >
                  <span>Pinned</span>
                  <IconChevron dir={pinnedOpen ? 'down' : 'right'} size={14} />
                </button>
              </div>
              {pinnedOpen && pinnedSessions.map((s) => renderSessionRow(s, false))}
            </>
          )}

          {loading && (
            <div className="home-loading-center" data-testid="home-loading-spinner">
              <span className="chat-loading-ring" aria-label="正在连接电脑" />
            </div>
          )}

          {!loading && !snapshot && (
            <div className="home-unavailable" data-testid="home-unavailable">连接不上电脑</div>
          )}

          {!loading && snapshot && (
            <>
              {homeSessions.length === 0 ? (
                <div className="empty-state">
                  {sidebar ? '暂无桌面端会话，点击上方 New conversation 新建对话' : '暂无桌面端会话，点击下方按钮新建对话'}
                </div>
              ) : groupMode === 'status' ? (
                statusGroups.map((g) => {
                  const collapsed = Boolean(collapsedStatus[g.key]);
                  const hasRunning = g.sessions.some(
                    (s) => s.status === 'running' || s.status === 'cancelling' || Boolean(s.hasRunningSubagents)
                  );
                  const hasUnread = g.sessions.some((s) => unreadIds.has(s.id) && canShowSessionUnreadDot(s));
                  return (
                    <section key={g.key} aria-label={g.label}>
                      <button
                        type="button"
                        className={`date-group-header status-group-header ${collapsed ? 'collapsed' : ''}`}
                        aria-expanded={!collapsed}
                        data-testid={`status-group-${g.key}`}
                        onClick={() => toggleStatusGroup(g.key)}
                      >
                        <span className="date-group-left">
                          <span className="status-group-icon" aria-hidden="true">
                            {renderStatusGroupIcon(g.key)}
                          </span>
                          <span className="date-group-text">{g.label}</span>
                          <IconChevron dir={collapsed ? 'right' : 'down'} size={13} />
                        </span>
                        {collapsed && (hasRunning || hasUnread) && (
                          <span className="date-group-right">
                            {hasRunning && <span className="date-group-dot running" aria-label="有运行中会话" />}
                            {hasUnread && <span className="date-group-dot unread" aria-label="有未读会话" />}
                          </span>
                        )}
                      </button>
                      {!collapsed && g.sessions.map((s) => renderSessionRow(s, false))}
                    </section>
                  );
                })
              ) : groupMode === 'date' ? (
                dateGroups.map((g) => {
                  const isSearching = Boolean(query.trim());
                  const collapsed = !isSearching && Boolean(collapsedDates[g.key]);
                  const hasRunning = g.sessions.some(
                    (s) => s.status === 'running' || s.status === 'cancelling' || Boolean(s.hasRunningSubagents)
                  );
                  const hasUnread = !hasRunning && g.sessions.some((s) => unreadIds.has(s.id));
                  return (
                    <section key={g.key} aria-label={g.label}>
                      <button
                        type="button"
                        className={`date-group-header ${collapsed ? 'collapsed' : ''}`}
                        aria-expanded={!collapsed}
                        data-testid={`date-group-${g.key}`}
                        onClick={() => {
                          if (!isSearching) toggleDateGroup(g.key);
                        }}
                      >
                        <span className="date-group-left">
                          <span className="date-group-text">{g.label}</span>
                          <IconChevron dir={collapsed ? 'right' : 'down'} size={13} />
                        </span>
                        {collapsed && (hasRunning || hasUnread) && (
                          <span className="date-group-right">
                            {hasRunning && <span className="date-group-dot running" aria-label="有运行中会话" />}
                            {hasUnread && <span className="date-group-dot unread" aria-label="有未读会话" />}
                          </span>
                        )}
                      </button>
                      {!collapsed && g.sessions.map((s) => renderSessionRow(s, false))}
                    </section>
                  );
                })
              ) : (
                projectGroups.map((pg) => {
                  const isSearching = Boolean(query.trim());
                  const collapsed = !isSearching && Boolean(collapsedProjects[pg.key]);
                  return (
                    <section key={pg.key} aria-label={pg.name}>
                      <button
                        type="button"
                        className="project-group-header"
                        onClick={() => {
                          if (!isSearching) {
                            setCollapsedProjects((prev) => ({ ...prev, [pg.key]: !prev[pg.key] }));
                          }
                        }}
                      >
                        <IconFolder size={16} />
                        <span className="project-group-name">{pg.name}</span>
                        <IconChevron dir={collapsed ? 'right' : 'down'} size={14} />
                      </button>
                      {!collapsed && pg.sessions.map((s) => renderSessionRow(s, true))}
                    </section>
                  );
                })
              )}
            </>
          )}
          <div
            className="home-scroll-spacer"
            style={{ height: sidebar ? 'calc(24px + var(--safe-bottom))' : 'calc(92px + var(--safe-bottom))' }}
          />
        </div>
        </div>

        {/* Scroll-to-Top Floating Button (Item 8 — mirrors Chat scroll-to-bottom FAB with reversed arrow) */}
        {showScrollTop && !searchOpen && (
          <button
            type="button"
            className="scroll-top-fab"
            data-testid="home-scroll-top-fab"
            aria-label="回到顶部"
            onClick={() => {
              if (scrollRef.current) {
                scrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
          >
            <IconArrowUp size={18} />
          </button>
        )}
      </div>

      {/* Bottom Floating Dock — hidden in the wide sidebar (actions sit at the top of the sidebar) */}
      {!sidebar && (
        <div className="home-floating-dock">
          {homeActionsNode}
        </div>
      )}

      {/* Search Bottom Sheet Drawer: native sheet handle + slide-up/down animation + dimmed backdrop + clear-only × */}
      <BottomSheet
        open={searchSheetOpen}
        noEnterAnimation={suppressSearchEnterAnim}
        backdropClassName="home-search-sheet-backdrop"
        testId="home-search-backdrop"
        onClose={closeSearch}
      >
        <div className="home-search-sheet">
          <div className="home-search-input-bar" data-testid="home-search-bar">
            <IconSearch size={17} />
            <input
              ref={searchInputRef}
              type="search"
              name="q"
              role="searchbox"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="搜索会话标题或项目..."
              value={query}
              onChange={(e) => {
                if (searchScrollTopRef) searchScrollTopRef.current = 0;
                if (searchContentRef.current) searchContentRef.current.scrollTop = 0;
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const trimmed = query.trim();
                  if (trimmed) {
                    recordSearchHistory(trimmed);
                    searchInputRef.current?.blur();
                  }
                }
              }}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="home-search-clear-btn"
                data-testid="home-search-clear-btn"
                aria-label="清空搜索文字"
                onClick={() => {
                  if (searchScrollTopRef) searchScrollTopRef.current = 0;
                  if (searchContentRef.current) searchContentRef.current.scrollTop = 0;
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <IconClose size={15} />
              </button>
            )}
          </div>

          <div
            ref={searchContentRef}
            className="home-search-sheet-content auto-hide-scroll"
            data-testid="home-search-content"
            onScroll={(e) => {
              if (searchScrollTopRef) searchScrollTopRef.current = e.currentTarget.scrollTop;
            }}
          >
            {!hasSearchQuery ? (
              searchHistory.length > 0 ? (
                <div className="home-search-history" data-testid="home-search-history">
                  <div className="home-search-history-head">
                    <span className="home-search-history-title">最近搜索</span>
                    <button
                      type="button"
                      className="home-search-history-clear"
                      data-testid="home-search-history-clear"
                      onClick={handleClearHistory}
                    >
                      清空
                    </button>
                  </div>
                  <div className="home-search-history-list">
                    {searchHistory.map((term) => (
                      <div key={term} className="home-search-history-chip" data-testid="home-search-history-chip">
                        <button
                          type="button"
                          className="home-search-history-chip-btn"
                          onClick={() => handlePickHistory(term)}
                        >
                          <IconClock size={12} />
                          <span className="home-search-history-chip-text">{term}</span>
                        </button>
                        <button
                          type="button"
                          className="home-search-history-chip-del"
                          aria-label={`删除搜索记录 ${term}`}
                          onClick={() => handleRemoveHistory(term)}
                        >
                          <IconClose size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="home-search-empty-hint">输入关键词搜索会话标题、项目或内容</div>
              )
            ) : searchResults.length === 0 ? (
              <div className="empty-state">没有匹配的会话</div>
            ) : (
              <div className="home-search-flat-list" data-testid="home-search-results-list">
                {searchResults.map((s) => renderSessionRow(s, false))}
              </div>
            )}
          </div>
        </div>
      </BottomSheet>
      {/* Long-press conversation action menu (native Antigravity reference) */}
      {menuPresence.mounted && renderedMenuSession && (
        <SessionActionMenu
          session={renderedMenuSession}
          anchor={menuAnchor}
          isUnread={unreadIds.has(renderedMenuSession.id) && canShowSessionUnreadDot(renderedMenuSession)}
          closing={menuPresence.closing}
          onClose={() => nav.popOverlay()}
          onRename={() => {
            const target = renderedMenuSession;
            setRenameDraft(target.title);
            nav.replaceOverlay(`home-rename:${encodeURIComponent(target.id)}`);
          }}
          onTogglePin={() => {
            const target = renderedMenuSession;
            nav.popOverlay();
            void onTogglePinSession(target);
          }}
          onMarkRead={() => {
            const target = renderedMenuSession;
            nav.popOverlay();
            void onMarkSessionRead(target);
          }}
          onMarkUnread={() => {
            const target = renderedMenuSession;
            nav.popOverlay();
            void onMarkSessionUnread(target);
          }}
          onArchive={() => {
            const target = renderedMenuSession;
            nav.popOverlay();
            void onArchiveSession(target);
          }}
          onDelete={() => {
            const target = renderedMenuSession;
            nav.replaceOverlay(`home-delete-confirm:${encodeURIComponent(target.id)}`);
          }}
        />
      )}

      {/* Rename Sheet (home) */}
      <BottomSheet
        open={Boolean(renameSession)}
        title="Rename Conversation"
        centeredTitle
        testId="home-rename-sheet"
        onClose={() => nav.popOverlay()}
      >
        <div style={{ padding: '6px 14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input
            className="login-input"
            style={{ marginBottom: 0 }}
            data-testid="home-rename-input"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            placeholder="输入新的会话标题"
            autoFocus
          />
          <button
            type="button"
            className="primary-btn"
            data-testid="home-rename-save"
            onClick={() => {
              const trimmed = renameDraft.trim();
              const target = renameSession;
              nav.popOverlay();
              if (trimmed && target && trimmed !== target.title) {
                void onRenameSession(target, trimmed);
              }
            }}
          >
            保存标题
          </button>
        </div>
      </BottomSheet>

      {/* Native Delete Conversation Modal (home) */}
      {deletePresence.mounted && renderedDeleteTarget && (
        <div
          className={`modal-backdrop ${deletePresence.closing ? 'is-closing' : 'is-open'}`}
          role="dialog"
          aria-modal="true"
          aria-label="Delete Conversation"
          data-testid="home-delete-confirm-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deletePresence.closing) nav.popOverlay();
          }}
        >
          <div className={`native-delete-dialog ${deletePresence.closing ? 'is-closing' : ''}`}>
            <div className="native-delete-title">Delete Conversation?</div>
            <div className="native-delete-desc">
              “{renderedDeleteTarget.title}” will be permanently deleted.
            </div>
            <div className="native-delete-actions">
              <button type="button" className="native-delete-btn cancel" onClick={() => nav.popOverlay()}>
                Cancel
              </button>
              <button
                type="button"
                className="native-delete-btn danger"
                data-testid="home-confirm-delete-btn"
                onClick={() => {
                  const target = renderedDeleteTarget;
                  nav.popOverlay();
                  void onDeleteSession(target);
                }}
              >
                Delete Conversation
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
