import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  basenameFromPath,
  collectStepImageAttachments,
  collectVisibleMessageImages,
  formatBytes,
  formatDuration,
  formatExactTime,
  formatResetAbsoluteTime,
  getAssistantFinalText,
  isVisibleActivityStep,
  resolveUserMessageAttachments,
  shouldShowTurnFileChanges,
  resolveLiveActivityText,
  summarizeActivitySteps,
} from '@shared/format';
import type {
  AgentCapabilities,
  ChatMessage,
  DesktopImageRef,
  ExecutionStep,
  FileChangeSummary,
  HostSnapshot,
  ModelOption,
  SessionDetail,
  SessionSummary,
  SubagentItem,
} from '@shared/protocol';
import {
  awaitOrUploadImageToDesktop,
  cancelPendingFileUpload,
  claimQueuedItem,
  compressImageFilesConcurrent,
  completeClaimedOnlineQueued,
  extractVideoPoster,
  clearSavedDraft,
  flushPendingDraftSave,
  formatAttachedFilesForPrompt,
  formatVideoDuration,
  getSavedModelChoice,
  getSavedPermissionChoice,
  isSessionSendInFlight,
  newClientMsgId,
  patchPendingFileInStore,
  patchPendingImageInStore,
  releaseClaimedOnlineQueued,
  restoreFailedDraft,
  sanitizeRestoredImages,
  saveModelChoice,
  savePermissionChoice,
  tryReadInlineTextFile,
  uploadImageToDesktop,
  uploadLargeFileToDesktop,
  useSessionDraft,
  useSessionQueue,
  type PendingFile,
  type PendingImage,
  type QueuedMessage,
} from '../hooks/useDrafts';
import { computeSendBaseline, detailConfirmsUserSend } from '../sent-attachments';
import type { NavigationController } from '../hooks/useNavigationStack';
import { usePresence } from '../hooks/usePresence';
import { resizeComposerTextarea, useComposerAutoSize } from '../hooks/useComposerAutoSize';
import { api, DOCUMENT_FILE_ACCEPT } from '../api';
import { copyTextToClipboard } from '../clipboard';
import { BottomSheet } from './BottomSheet';
import {
  ModelLogo,
  DotsMatrixSpinner,
  FileTypeBadge,
  FileTypeIcon,
  resolveFileIconMeta,
  IconArrowDown,
  IconArrowUp,
  IconBack,
  IconCamera,
  IconChevron,
  IconCircleCheck,
  IconCircleEmpty,
  IconClock,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconFile,
  IconFolder,
  IconGitDiff,
  IconHistoryClock,
  IconImage,
  IconMenuArchive,
  IconMenuDelete,
  IconMenuPin,
  IconMenuRename,
  IconMenuUnpin,
  IconMore,
  IconPlus,
  IconShield,
  IconSideQuestion,
  IconSubagents,
  IconTerminal,
  IconWarningTriangle,
  ProgressRing,
  TaskProgressIcon,
} from './BrandIcons';
import type { ConnectionState } from './DevicesSheet';
import { FileDiffSheet, FilesSheet, formatShortDirPath, type ConversationFileItem } from './FilesSheet';
import { FileViewerSheet } from './FileViewerSheet';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { MarkdownBody } from './MarkdownBody';
import { MediaThumbImg } from './MediaThumbImg';
import { ModelSheet, resolveModelDisplayParts } from './ModelSheet';
import { OutputFilesSheet } from './OutputFilesSheet';
import { QuestionCard, type QuestionSubmitPayload } from './QuestionCard';
import { PermissionSheet, shieldVariantForRisk } from './PermissionSheet';
import { EditQueueSheet, QueueBar, QueuePreviewSheet } from './QueueSheets';
import { SideQuestionSheet } from './SideQuestionSheet';
import { SubagentDetailOverlay, SubagentsSheet } from './SubagentsSheet';
import { CodexWorkGroup } from './CodexWorkGroup';
import { BackgroundTasksSheet } from './BackgroundTasksSheet';
import { TurnActivitySheet } from './TurnActivitySheet';
import { UsageSheet } from './UsageSheet';

/** Deliverable file cards shown per message before "Show all N files" reveals the rest. */
const DELIVERABLES_PAGE = 5;

export interface PendingCreateState {
  tempId: string;
  phase: 'uploading' | 'sending' | 'error';
  label: string;
  error?: string;
  onRetry: () => void;
  onBackToEdit: () => void;
}

interface ChatViewProps {
  sessionId: string;
  fallbackSummary?: SessionSummary;
  detail: SessionDetail | null;
  pendingCreateState?: PendingCreateState;
  loading: boolean;
  error: string | null;
  onRetry?: () => void;
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  /** True once a fresh snapshot refresh completed for the current live host connection. */
  freshSnapshotReady: boolean;
  nav: NavigationController;
  onBack: () => void;
  onLoadEarlier: (beforeIndex: number) => Promise<void>;
  onSendMessage: (args: {
    text: string;
    modelId?: string;
    effort?: string;
    permissionModeId?: string;
    images?: Array<{ mimeType: string; base64: string; name?: string }>;
    desktopImages?: DesktopImageRef[];
    previewImages?: Array<{ mimeType: string; dataUrl: string; name?: string }>;
    previewVideos?: Array<{
      name: string;
      mimeType?: string;
      posterDataUrl?: string;
      durationSec?: number;
      sizeBytes?: number;
    }>;
    previewFiles?: Array<{
      name: string;
      mimeType?: string;
      sizeBytes?: number;
      desktopPath?: string;
    }>;
    clientMsgId?: string;
    autoResume?: boolean;
  }) => Promise<void>;
  onAnswerQuestion: (payload: QuestionSubmitPayload) => Promise<void>;
  onEditMessage: (args: {
    messageId: string;
    text: string;
    modelId?: string;
    effort?: string;
    permissionModeId?: string;
  }) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onAnnotate: (patch: { title?: string; pinned?: boolean; archived?: boolean }) => Promise<void>;
  onDeleteSession: () => Promise<void>;
  onNotify: (msg: string) => void;
}

/** Only auto-follow live updates when the user is truly at the bottom (avoids mid-read jumps). */
const BOTTOM_PIN_THRESHOLD_PX = 12;

/** Collapsed height for long user messages before "Show more" (17 lines × 24.18px line box). */
const SHOW_MORE_COLLAPSED_HEIGHT_PX = 411;

function CollapsibleUserText({ text, msgId }: { text: string; msgId: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const fullHeight = el.scrollHeight;
      setOverflowing(fullHeight > SHOW_MORE_COLLAPSED_HEIGHT_PX + 8);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);

  const collapsed = overflowing && !expanded;
  return (
    <>
      <div
        ref={wrapRef}
        className={`msg-user-text-wrap ${collapsed ? 'is-collapsed' : overflowing && expanded ? 'is-expanded' : ''}`}
        data-testid={`user-text-wrap-${msgId}`}
      >
        <div className="msg-user-text" data-selectable-text="true">
          {text}
        </div>
      </div>
      {overflowing && (
        <button
          type="button"
          className="msg-show-toggle"
          data-testid={`show-more-${msgId}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  );
}

/** Isolated 1s ticker for the live "Worked for ..." label so ticking never re-renders the whole conversation. */
function LiveWorkedLabel({ startAt }: { startAt: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startAt]);
  return <>Worked for {formatDuration(Math.max(1000, nowMs - startAt), true)}</>;
}

function attachmentsFingerprint(images: PendingImage[], files: PendingFile[]): string {
  return JSON.stringify([
    images.map((i) => `${i.id}:${i.desktopPath || ''}:${i.uploadStatus || ''}`),
    files.map((f) => `${f.id}:${f.name}:${f.sizeBytes}:${f.desktopPath || ''}:${f.uploadStatus || ''}`),
  ]);
}

export function ChatView({
  sessionId,
  fallbackSummary,
  detail,
  pendingCreateState,
  loading,
  error,
  onRetry,
  snapshot,
  connectionState,
  freshSnapshotReady,
  nav,
  onBack,
  onLoadEarlier,
  onSendMessage,
  onAnswerQuestion,
  onEditMessage,
  onCancelTurn,
  onAnnotate,
  onDeleteSession,
  onNotify,
}: ChatViewProps) {
  // 'connecting' (phone WS reconnecting while the host itself isn't known offline) still permits HTTP sends.
  const bridgeOnline = connectionState !== 'offline';
  const {
    text: draft,
    setText: setDraft,
    images,
    setImages,
    files: pendingFiles,
    setFiles: setPendingFiles,
    hydrated: draftHydrated,
  } = useSessionDraft(sessionId);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const failedSendRef = useRef<{
    rawText: string;
    matchText: string;
    hasAttachments: boolean;
    sentAt: number;
    sessionId: string;
    preSendTotal: number;
    attachmentFingerprint: string;
  } | null>(null);
  const lastFailedClientMsgIdRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const pendingFilesRef = useRef(pendingFiles);
  pendingFilesRef.current = pendingFiles;
  const {
    queue,
    claimedIds,
    hydrated: queueHydrated,
    enqueue,
    updateQueued,
    removeQueued,
    reorderQueued,
  } = useSessionQueue(sessionId);
  const visibleQueue = useMemo(
    () => queue.filter((q) => !claimedIds.has(q.id)),
    [queue, claimedIds]
  );

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pendingSendState, setPendingSendState] = useState<{
    id: string;
    userMsg: ChatMessage;
    label: string;
  } | null>(null);
  const isPendingCreate = Boolean(pendingCreateState);
  const [editingMsg, setEditingMsg] = useState<{
    id: string;
    backupDraft: string;
    backupImages: PendingImage[];
    backupFiles: PendingFile[];
  } | null>(null);
  const editingMsgRef = useRef(editingMsg);
  editingMsgRef.current = editingMsg;
  const setEditingState = useCallback((next: typeof editingMsg) => {
    editingMsgRef.current = next;
    setEditingMsg(next);
  }, []);
  const restoreEditingDraft = useCallback(
    (editing: NonNullable<typeof editingMsg>) => {
      setDraft(editing.backupDraft);
      setImages(editing.backupImages);
      setPendingFiles(editing.backupFiles);
    },
    [setDraft, setImages, setPendingFiles]
  );
  const [answerSubmitting, setAnswerSubmitting] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** Codex desktop-style inline "Worked for" folds currently expanded (keyed by message id). */
  const [expandedWorkIds, setExpandedWorkIds] = useState<Set<string>>(() => new Set());
  /** Messages whose full output/deliverable file card list is expanded beyond the first page. */
  const [expandedDeliverableIds, setExpandedDeliverableIds] = useState<Set<string>>(() => new Set());
  const [renameDraft, setRenameDraft] = useState('');
  const [taskExpanded, setTaskExpanded] = useState(false);
  const [taskDrawerMounted, setTaskDrawerMounted] = useState(false);
  const [taskDrawerClosing, setTaskDrawerClosing] = useState(false);
  const taskDrawerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const taskFloatClipRef = useRef<HTMLDivElement | null>(null);
  const taskFloatPanelRef = useRef<HTMLDivElement | null>(null);
  const [taskDrawerExtraHeight, setTaskDrawerExtraHeight] = useState(0);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [autoDispatchUnlockTick, setAutoDispatchUnlockTick] = useState(0);
  const [isQueueDragging, setIsQueueDragging] = useState(false);
  const [composerDockHeight, setComposerDockHeight] = useState(118);
  const [stopPendingSessionId, setStopPendingSessionId] = useState<string | null>(null);
  const stopInFlightRef = useRef<string | null>(null);
  const activeTurnSteps = useMemo(() => {
    const msgs = detail?.messages;
    if (!msgs || msgs.length === 0) return undefined;
    const last = msgs[msgs.length - 1];
    return last?.role === 'assistant' ? last.steps : undefined;
  }, [detail?.messages]);
  const hasLiveActivitySteps = Boolean(
    (detail?.activeSteps && detail.activeSteps.length > 0) ||
      (activeTurnSteps && activeTurnSteps.length > 0)
  );

  // Instant 0ms summary from snapshot while full messages fetch!
  const summary = detail?.summary || fallbackSummary;
  const snapshotSummary = useMemo(
    () => snapshot?.sessions.find((s) => s.id === sessionId),
    [snapshot, sessionId]
  );
  const agent = summary?.agent;
  const agentCaps: AgentCapabilities | undefined = agent ? snapshot?.agents[agent] : undefined;
  const models: ModelOption[] = agentCaps?.models || [];
  const permissionModes = agentCaps?.permissionModes || [];
  const isRunning = summary?.status === 'running';
  const isTurnActive = summary?.status === 'running' || summary?.status === 'cancelling';
  const isCancelling =
    summary?.status === 'cancelling' ||
    (stopPendingSessionId === sessionId && summary?.status === 'running');
  const liveActivityText = useMemo(
    () => (isCancelling ? 'Stopping...' : resolveLiveActivityText(detail?.liveStatus, activeTurnSteps)),
    [isCancelling, detail?.liveStatus, activeTurnSteps]
  );

  // Release optimistic stop loading once the session leaves running/cancelling, or after a 30s safety cap
  // if the desktop never settles so the user can retry Stop instead of staying stuck disabled.
  useEffect(() => {
    if (stopPendingSessionId !== sessionId) return;
    if (!isTurnActive) {
      if (stopInFlightRef.current === sessionId) stopInFlightRef.current = null;
      setStopPendingSessionId(null);
      return;
    }
    const timer = setTimeout(() => {
      if (stopInFlightRef.current === sessionId) stopInFlightRef.current = null;
      setStopPendingSessionId((prev) => (prev === sessionId ? null : prev));
    }, 30_000);
    return () => clearTimeout(timer);
  }, [stopPendingSessionId, sessionId, isTurnActive]);

  const savedChoice = getSavedModelChoice(sessionId);
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(
    savedChoice?.modelId || summary?.modelId || agentCaps?.recentModelId || agentCaps?.defaultModelId
  );
  const [selectedEffort, setSelectedEffort] = useState<string | undefined>(
    savedChoice?.effort || summary?.effort
  );
  const [selectedPermissionId, setSelectedPermissionId] = useState<string | undefined>(
    () =>
      getSavedPermissionChoice(sessionId) ||
      summary?.permissionModeId ||
      agentCaps?.currentPermissionModeId ||
      agentCaps?.defaultPermissionModeId
  );
  const [permBusy, setPermBusy] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevMsgCountRef = useRef<number>(0);
  const prevOldestIndexRef = useRef<number | null>(null);
  const pendingScrollToBottomRef = useRef<boolean>(true);
  const preserveScrollRef = useRef<{ prevHeight: number; prevTop: number; targetBefore: number } | null>(null);
  const wasNearBottomRef = useRef<boolean>(true);
  // Records the scrollTop produced by our own bottom-pinning scrolls so the resulting async scroll
  // event isn't mistaken for a user scroll even if live content grew between layout and the event.
  const autoScrollTopRef = useRef<number | null>(null);
  const smoothPinRef = useRef<boolean>(false);
  const smoothPinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoLoadLockRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const sendMenuGhostGuardUntilRef = useRef<number>(0);
  const sendMenuBackdropDownRef = useRef<boolean>(false);
  const wasTurnActiveRef = useRef<boolean>(false);
  const prevQueueSessionIdRef = useRef<string>(sessionId);
  const cancelledTurnRef = useRef<boolean>(false);
  const pendingAutoDispatchRef = useRef<boolean>(false);
  const suppressRollbackTransitionRef = useRef<boolean>(false);
  const autoDispatchLockRef = useRef<boolean>(false);
  const isQueueDraggingRef = useRef<boolean>(false);
  const handleQueueDragStateChange = useCallback((dragging: boolean) => {
    isQueueDraggingRef.current = dragging;
    setIsQueueDragging(dragging);
  }, []);

  // Pin the transcript to the bottom right away when a send is dispatched so the optimistic user bubble
  // is visible immediately, without waiting for the network round-trip to finish.
  const scrollToBottom = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    autoScrollTopRef.current = el.scrollTop;
  }, []);

  // Any direct touch/wheel/pointer gesture inside the transcript hands control back to the user:
  // stop the FAB's smooth pin so it can never pull them back to the bottom.
  const cancelSmoothPin = useCallback(() => {
    if (!smoothPinRef.current) return;
    smoothPinRef.current = false;
    if (smoothPinTimerRef.current) {
      clearTimeout(smoothPinTimerRef.current);
      smoothPinTimerRef.current = null;
    }
    wasNearBottomRef.current = false;
  }, []);

  const pinToBottomSoon = useCallback(() => {
    wasNearBottomRef.current = true;
    pendingScrollToBottomRef.current = true;
    const apply = () => {
      if (scrollRef.current && wasNearBottomRef.current) {
        scrollToBottom(scrollRef.current);
      }
    };
    apply();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
  }, [scrollToBottom]);

  // Measure floating composer dock height so scrolled text passes flush up to its rounded top border (Item 14).
  // The dock is unmounted while loading without a snapshot, so re-measure whenever it mounts (task bar, QueueBar,
  // capsules and input growth all change its height); pin to bottom if the user was already following the latest message.
  const dockHidden = loading && !detail;
  useEffect(() => {
    const el = composerDockRef.current;
    if (!el) return;
    let lastH = 0;
    const sync = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h > 40 && h !== lastH) {
        lastH = h;
        setComposerDockHeight(h);
        if (wasNearBottomRef.current && scrollRef.current) {
          scrollToBottom(scrollRef.current);
        }
      }
    };
    sync();
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(sync) : 0;
    if (typeof ResizeObserver === 'undefined') return () => { if (raf) cancelAnimationFrame(raf); };
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [sessionId, dockHidden, scrollToBottom]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
      if (taskDrawerTimerRef.current) clearTimeout(taskDrawerTimerRef.current);
      if (smoothPinTimerRef.current) clearTimeout(smoothPinTimerRef.current);
    };
  }, []);

  // Native text-selection copy (OS long-press menu / Ctrl+C) inside message text shows the same
  // top "已复制内容" capsule as the copy icon; selection handles themselves stay fully native.
  useEffect(() => {
    const onDocumentCopy = () => {
      const sel = window.getSelection();
      if (!sel || !sel.toString().trim()) return;
      const anchor = sel.anchorNode;
      const el = anchor && anchor.nodeType === 1 ? (anchor as Element) : anchor?.parentElement;
      if (!el || typeof el.closest !== 'function' || !el.closest('.chat-scroll [data-selectable-text]')) return;
      onNotify('已复制内容');
    };
    document.addEventListener('copy', onDocumentCopy);
    return () => document.removeEventListener('copy', onDocumentCopy);
  }, [onNotify]);

  // Animate task drawer open AND retract cleanly back down into the collapsed 42px step bar!
  useEffect(() => {
    if (taskExpanded) {
      if (taskDrawerTimerRef.current) {
        clearTimeout(taskDrawerTimerRef.current);
        taskDrawerTimerRef.current = null;
      }
      setTaskDrawerMounted(true);
      setTaskDrawerClosing(false);
    } else if (taskDrawerMounted) {
      setTaskDrawerClosing(true);
      if (taskDrawerTimerRef.current) clearTimeout(taskDrawerTimerRef.current);
      taskDrawerTimerRef.current = setTimeout(() => {
        setTaskDrawerMounted(false);
        setTaskDrawerClosing(false);
        taskDrawerTimerRef.current = null;
      }, 200);
    }
  }, [taskExpanded, taskDrawerMounted]);

  // Measure how far the expanded Steps panel rises above the composer dock so the scroll-to-bottom FAB
  // clears it cleanly without altering composerDockHeight or shifting the chat scroll area.
  useLayoutEffect(() => {
    if (!taskDrawerMounted) {
      setTaskDrawerExtraHeight(0);
      return;
    }
    const dockEl = composerDockRef.current;
    const clipEl = taskFloatClipRef.current;
    const panelEl = taskFloatPanelRef.current;
    if (!dockEl || !clipEl || !panelEl) {
      setTaskDrawerExtraHeight(0);
      return;
    }
    const sync = () => {
      const dockRect = dockEl.getBoundingClientRect();
      const clipRect = clipEl.getBoundingClientRect();
      // offsetHeight ignores the slide translate3d animation so we always measure the settled height.
      const settledPanelTop = clipRect.bottom - panelEl.offsetHeight;
      const extra = Math.max(0, Math.round(dockRect.top - settledPanelTop));
      setTaskDrawerExtraHeight((prev) => (prev === extra ? prev : extra));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(dockEl);
    ro.observe(panelEl);
    return () => ro.disconnect();
  }, [taskDrawerMounted, detail?.taskPlan]);

  // Overlays driven 100% by the History-backed navigation stack, gated by topOverlay so nested sheets unwind cleanly!
  const top = nav.topOverlay;
  const modelSheetOpen = top === 'model';
  const modelEffortParam = top?.startsWith('model-effort:') ? top.slice('model-effort:'.length) : null;
  const modelEffortOpen = Boolean(modelEffortParam);
  const modelEffortGroupKey = modelEffortParam ? decodeURIComponent(modelEffortParam) : null;
  const permissionSheetOpen = top === 'permission';
  const usageSheetOpen = top === 'usage';
  const contextPopoverOpen = top === 'context-menu';
  const chatMenuOpen = top === 'chat-menu';
  const sendModeMenuOpen = top === 'send-mode-menu';
  const renameOpen = top === 'rename';
  const deleteConfirmOpen = top === 'delete-confirm';
  const filesSheetOpen = top === 'files';
  const outputFilesSheetOpen = top === 'output-files';
  const sideQuestionModelEffortParam = top?.startsWith('side-question-model-effort:')
    ? top.slice('side-question-model-effort:'.length)
    : null;
  const sideQuestionModelEffortKey = sideQuestionModelEffortParam
    ? decodeURIComponent(sideQuestionModelEffortParam)
    : null;
  const sideQuestionAttachOpen = top === 'side-question-attach';
  const sideQuestionLightboxParam = top?.startsWith('side-question-lightbox:')
    ? top.slice('side-question-lightbox:'.length)
    : null;
  const sideQuestionOpen =
    top === 'side-question' ||
    top === 'side-question-model' ||
    Boolean(sideQuestionModelEffortKey) ||
    sideQuestionAttachOpen ||
    Boolean(sideQuestionLightboxParam) ||
    (nav.hasOverlay('side-question') &&
      Boolean(top?.startsWith('file-view:') || top?.startsWith('link-confirm:')));
  const sideQuestionModelOpen = top === 'side-question-model';
  const subagentsSheetOpen = top === 'subagents';
  const backgroundTasksSheetOpen = top === 'background-tasks';
  const chatMenuPresence = usePresence(chatMenuOpen, 150);
  const contextPopoverPresence = usePresence(contextPopoverOpen, 150);
  const sendModePresence = usePresence(sendModeMenuOpen, 150);
  const deleteConfirmPresence = usePresence(deleteConfirmOpen, 180);
  const linkConfirmPresence = usePresence(Boolean(top?.startsWith('link-confirm:')), 180);
  // Keep SubagentDetailOverlay AND its nested TurnActivitySheet mounted while file-diff / link-confirm stacks above them so Android Back unwinds cleanly!
  const subagentDetailId = nav.getOverlayParam('subagent-detail');
  const subagentActivityTarget = nav.getOverlayParam('subagent-activity');
  const editQueueId = top?.startsWith('edit-queue:') ? top.slice('edit-queue:'.length) : null;
  const previewQueueId = top?.startsWith('queue-preview:') ? top.slice('queue-preview:'.length) : null;
  const fileDiffParam = top?.startsWith('file-diff:') ? top.slice('file-diff:'.length) : null;
  const messageFilesId = top?.startsWith('file-changes:') ? decodeURIComponent(top.slice('file-changes:'.length)) : null;
  const fileViewParam = top?.startsWith('file-view:') ? top.slice('file-view:'.length) : null;
  const activityMsgId = top?.startsWith('turn-activity:') ? top.slice('turn-activity:'.length) : null;
  const activitySegParam = top?.startsWith('turn-activity-seg:')
    ? top.slice('turn-activity-seg:'.length)
    : null;
  const activityStepParam = top?.startsWith('turn-activity-step:')
    ? top.slice('turn-activity-step:'.length)
    : null;
  const lightboxParam = top?.startsWith('lightbox:') ? top.slice('lightbox:'.length) : null;
  const linkConfirmParam = top?.startsWith('link-confirm:') ? top.slice('link-confirm:'.length) : null;

  // Auto-grow the composer textarea (Item 13). `detail` readiness is the mount key: the composer only
  // mounts after session detail arrives, so a long draft restored while loading must be re-measured on
  // that mount (otherwise it stayed clipped at one row until the next keystroke/newline).
  useComposerAutoSize(textareaRef, draft, detail ? 'ready' : 'loading');

  useEffect(() => {
    if (!summary) return;
    if (!selectedModelId) {
      setSelectedModelId(summary.modelId || agentCaps?.recentModelId || agentCaps?.defaultModelId || models[0]?.id);
    }
    if (!selectedEffort && summary.effort) {
      setSelectedEffort(summary.effort);
    }
  }, [summary?.id, summary?.modelId, summary?.effort, agentCaps?.recentModelId, agentCaps?.defaultModelId]);

  const desktopPermissionId =
    summary?.permissionModeId || agentCaps?.currentPermissionModeId || agentCaps?.defaultPermissionModeId;
  useEffect(() => {
    if (desktopPermissionId && !getSavedPermissionChoice(sessionId)) {
      setSelectedPermissionId(desktopPermissionId);
    }
  }, [sessionId, desktopPermissionId]);

  const activePermissionMode = useMemo(() => {
    const id = selectedPermissionId || desktopPermissionId;
    return permissionModes.find((m) => m.id === id) || permissionModes[0];
  }, [permissionModes, selectedPermissionId, desktopPermissionId]);

  // Preserve exact viewport anchor ONLY when oldestIndex actually decreases;
  // ALWAYS snap to the latest message after initial load or a full refresh after long backgrounding (Item 17!)
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const count = detail?.messages.length ?? 0;
    const curOldest = detail?.oldestIndex ?? null;

    if (!detail || count === 0) {
      // Reset tracking when detail is cleared during initial fetch or long-background reload
      pendingScrollToBottomRef.current = true;
      prevMsgCountRef.current = 0;
      prevOldestIndexRef.current = null;
      return;
    }

    if (
      el &&
      preserveScrollRef.current &&
      curOldest !== null &&
      prevOldestIndexRef.current !== null &&
      curOldest < prevOldestIndexRef.current
    ) {
      const { prevHeight, prevTop } = preserveScrollRef.current;
      preserveScrollRef.current = null;
      prevOldestIndexRef.current = curOldest;
      prevMsgCountRef.current = count;
      el.scrollTop = Math.max(0, el.scrollHeight - prevHeight + prevTop);
      autoScrollTopRef.current = null;
      return;
    }

    if (curOldest !== null) prevOldestIndexRef.current = curOldest;
    if (!el) return;

    // Follow only when the user was already within the tiny bottom threshold before the update —
    // never re-evaluate a loose distance after the DOM grew (that caused jumps while reading upward).
    const wasPinnedAtBottom = wasNearBottomRef.current;
    if (
      pendingScrollToBottomRef.current ||
      prevMsgCountRef.current === 0 ||
      (count > prevMsgCountRef.current && wasPinnedAtBottom)
    ) {
      pendingScrollToBottomRef.current = false;
      scrollToBottom(el);
      wasNearBottomRef.current = true;
      requestAnimationFrame(() => {
        if (scrollRef.current && wasNearBottomRef.current) {
          scrollToBottom(scrollRef.current);
        }
      });
    }
    prevMsgCountRef.current = count;
  }, [
    detail?.oldestIndex,
    detail?.messages.length,
    detail?.messages[detail?.messages.length - 1]?.content.length,
    scrollToBottom,
  ]);

  // Keep the latest message visible above the composer when the mobile soft keyboard opens/resizes viewport (#10)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const pinBottomIfNear = () => {
      if (wasNearBottomRef.current && scrollRef.current) {
        scrollToBottom(scrollRef.current);
      }
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        pinBottomIfNear();
      });
      ro.observe(el);
    }
    const vv = window.visualViewport;
    vv?.addEventListener('resize', pinBottomIfNear);
    return () => {
      ro?.disconnect();
      vv?.removeEventListener('resize', pinBottomIfNear);
    };
  }, [sessionId, scrollToBottom]);

  const {
    baseName: displayModelName,
    effortLabel: displayEffort,
    providerIcon: displayProviderIcon,
  } = useMemo(
    () => resolveModelDisplayParts(models, selectedModelId, selectedEffort, agent),
    [models, selectedModelId, selectedEffort, agent]
  );

  const visibleMessages = detail?.messages || [];
  const lastAssistantIdx = (() => {
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i].role === 'assistant') return i;
    }
    return -1;
  })();
  const lastAssistantMsg = lastAssistantIdx >= 0 ? visibleMessages[lastAssistantIdx] : undefined;
  const lastAssistantIsAutoResumedTail =
    Boolean(lastAssistantMsg?.autoResumed) && lastAssistantIdx === visibleMessages.length - 1;
  const autoResumePending = Boolean(detail?.summary.autoResumePending || summary?.autoResumePending);
  // The message actually reached the desktop despite a failed/timed-out response: silently drop the
  // restored draft + error so a sent message never coexists with a lingering draft tag on Home.
  useEffect(() => {
    const pending = failedSendRef.current;
    if (!pending || pending.sessionId !== sessionId || !detail) return;
    const confirmed = detailConfirmsUserSend(detail, {
      text: pending.matchText,
      hasAttachments: pending.hasAttachments,
      preSendTotal: pending.preSendTotal,
      sendStartedAt: pending.sentAt,
      autoResume: false,
    });
    if (!confirmed) return;
    failedSendRef.current = null;
    lastFailedClientMsgIdRef.current = null;
    if (!mountedRef.current) return;
    const sameDraftAndAttachments =
      draftRef.current.trim() === pending.rawText &&
      attachmentsFingerprint(imagesRef.current, pendingFilesRef.current) === pending.attachmentFingerprint;
    if (sameDraftAndAttachments) {
      clearSavedDraft(sessionId);
      setDraft('');
      setImages([]);
      setPendingFiles([]);
      setSendError(null);
      resizeComposerTextarea(textareaRef.current);
    } else {
      setSendError(null);
    }
  }, [detail, sessionId, setDraft, setImages, setPendingFiles]);
  const outputFiles = detail?.outputFiles || [];
  const needsInput = detail?.needsInput || summary?.needsInput;
  const pendingQuestion = detail?.pendingQuestion || summary?.pendingQuestion;
  const gateTurnActive =
    isTurnActive || snapshotSummary?.status === 'running' || snapshotSummary?.status === 'cancelling';
  const gateWaiting = summary?.status === 'waiting' || snapshotSummary?.status === 'waiting';
  const gatePendingQuestion = Boolean(pendingQuestion || snapshotSummary?.pendingQuestion);
  const gateNeedsInput = Boolean(needsInput || snapshotSummary?.needsInput);
  const gateRunningSubagents = Boolean(summary?.hasRunningSubagents || snapshotSummary?.hasRunningSubagents);
  const gateAutoResumePending = Boolean(summary?.autoResumePending || snapshotSummary?.autoResumePending);
  const pendingQuestionId = pendingQuestion?.id || '';
  const answerableToolPending = Boolean(
    pendingQuestion &&
      (pendingQuestion.source === 'tool' || pendingQuestion.source === 'approval') &&
      pendingQuestion.answerable
  );
  const canEditWhileRunning = detail?.capabilities.canEditWhileRunning === true;
  const editAllowedNow = !answerableToolPending && (!isTurnActive || canEditWhileRunning);

  useEffect(() => {
    setAnswerError(null);
  }, [pendingQuestionId]);

  useEffect(() => {
    if (!pendingQuestionId || pendingQuestion?.source !== 'next_step') return;
    requestAnimationFrame(() => {
      if (scrollRef.current && wasNearBottomRef.current) {
        scrollToBottom(scrollRef.current);
      }
    });
  }, [pendingQuestionId, pendingQuestion?.source, scrollToBottom]);

  // Aggregate all changed & referenced files across the conversation
  const conversationFiles = useMemo<ConversationFileItem[]>(() => {
    const byPath = new Map<string, ConversationFileItem>();
    for (const m of detail?.messages || []) {
      for (const fc of m.fileChanges || []) {
        const key = fc.path.toLowerCase();
        const existing = byPath.get(key);
        if (existing) {
          existing.changed = true;
          existing.added = (existing.added || 0) + (fc.added || 0);
          existing.removed = (existing.removed || 0) + (fc.removed || 0);
          existing.kind = (existing.removed || 0) > 0 || fc.kind === 'edit' ? 'edit' : fc.kind;
          if (fc.diff) existing.diff = fc.diff;
        } else {
          byPath.set(key, {
            path: fc.path,
            name: fc.name || basenameFromPath(fc.path),
            changed: true,
            kind: (fc.removed || 0) > 0 && fc.kind === 'create' ? 'edit' : fc.kind,
            added: fc.added,
            removed: fc.removed,
            diff: fc.diff,
          });
        }
      }
      for (const st of m.steps || []) {
        if (!st.filePath) continue;
        const key = st.filePath.toLowerCase();
        if (!byPath.has(key)) {
          byPath.set(key, {
            path: st.filePath,
            name: basenameFromPath(st.filePath) || st.filePath,
            changed: st.kind === 'file_edit',
            kind: st.kind === 'file_edit' ? 'edit' : undefined,
          });
        }
      }
    }
    return Array.from(byPath.values()).sort((a, b) => Number(b.changed) - Number(a.changed));
  }, [detail?.messages]);

  const subagents = detail?.subagents || [];
  const runningSubagents = useMemo(() => subagents.filter((s) => s.status === 'running'), [subagents]);
  const backgroundTasks = detail?.backgroundTasks || [];
  const runningBgTasks = useMemo(
    () => backgroundTasks.filter((t) => t.status === 'running'),
    [backgroundTasks]
  );

  const activeSubagentDetail = useMemo<SubagentItem | null>(() => {
    if (!subagentDetailId) return null;
    return subagents.find((s) => s.id === subagentDetailId) || null;
  }, [subagentDetailId, subagents]);

  const activeEditQueueItem = useMemo<QueuedMessage | null>(() => {
    if (!editQueueId) return null;
    return queue.find((q) => q.id === editQueueId && !claimedIds.has(q.id)) || null;
  }, [editQueueId, queue, claimedIds]);

  const activePreviewQueueEntry = useMemo<{ item: QueuedMessage; index: number } | null>(() => {
    if (!previewQueueId) return null;
    const idx = visibleQueue.findIndex((q) => q.id === previewQueueId);
    if (idx < 0) return null;
    return { item: visibleQueue[idx], index: idx };
  }, [previewQueueId, visibleQueue]);

  // Resolve Turn Activity target cleanly (live status included for active running turn, guarded when idle!)
  const activitySheetState = useMemo(() => {
    if (activityStepParam) {
      const parts = activityStepParam.split(':');
      if (parts.length !== 3) return null;
      const segMsgId = decodeURIComponent(parts[0]);
      const segIdx = Number(parts[1]);
      const focusStepId = decodeURIComponent(parts[2]);
      const found = detail?.messages.find((m) => m.id === segMsgId);
      const seg = found?.segments?.[segIdx];
      if (!found || !seg) return null;
      const byId = new Map((found.steps || []).map((s) => [s.id, s]));
      const steps = (seg.stepIds || [])
        .map((id) => byId.get(id))
        .filter((s): s is ExecutionStep => Boolean(s));
      return {
        steps,
        durationMs: found.durationMs,
        liveStatus: undefined as string | undefined,
        messageId: found.id,
        focusStepId,
      };
    }
    if (activitySegParam) {
      const lastColon = activitySegParam.lastIndexOf(':');
      if (lastColon <= 0) return null;
      const segMsgId = activitySegParam.slice(0, lastColon);
      const segIdx = Number(activitySegParam.slice(lastColon + 1));
      const found = detail?.messages.find((m) => m.id === segMsgId);
      const seg = found?.segments?.[segIdx];
      if (!found || !seg) return null;
      const byId = new Map((found.steps || []).map((s) => [s.id, s]));
      const steps = (seg.stepIds || [])
        .map((id) => byId.get(id))
        .filter((s): s is ExecutionStep => Boolean(s));
      return {
        steps,
        durationMs: found.durationMs,
        liveStatus: undefined as string | undefined,
        messageId: found.id,
        focusStepId: undefined as string | undefined,
      };
    }
    if (!activityMsgId) return null;
    const last = detail?.messages[detail.messages.length - 1];
    if (activityMsgId === 'live') {
      const liveSteps = last?.role === 'assistant' ? last.steps || [] : [];
      return {
        steps: liveSteps,
        durationMs: last?.role === 'assistant' ? last.durationMs : undefined,
        liveStatus: isTurnActive ? liveActivityText : undefined,
        messageId: last?.role === 'assistant' ? last.id : undefined,
      };
    }
    const found = detail?.messages.find((m) => m.id === activityMsgId);
    if (!found) return null;
    const isLastAssistant = Boolean(last && last.id === found.id);
    return {
      steps: found.steps || [],
      durationMs: found.durationMs,
      liveStatus: isTurnActive && isLastAssistant ? liveActivityText : undefined,
      messageId: found.id,
      focusStepId: undefined as string | undefined,
    };
  }, [activityStepParam, activitySegParam, activityMsgId, detail, isTurnActive, liveActivityText]);

  useEffect(() => {
    setExpandedWorkIds(new Set());
    setPendingSendState(null);
  }, [sessionId]);

  // Reset long-press suppression flag whenever the Send Mode popover closes (via Back, option tap, or backdrop)
  useEffect(() => {
    if (!sendModeMenuOpen) {
      longPressTriggeredRef.current = false;
      sendMenuBackdropDownRef.current = false;
    }
  }, [sendModeMenuOpen]);

  // Reset task drawer expand state when a new turn clears taskPlan
  useEffect(() => {
    if (!detail?.taskPlan || detail.taskPlan.length === 0) {
      setTaskExpanded(false);
    }
  }, [detail?.taskPlan]);

  const activeMessageFiles = useMemo<ConversationFileItem[]>(() => {
    if (!messageFilesId) return [];
    const msg = detail?.messages.find((m) => m.id === messageFilesId);
    if (!msg?.fileChanges) return [];
    return msg.fileChanges.map((fc) => ({
      path: fc.path,
      name: fc.name || basenameFromPath(fc.path),
      changed: true,
      kind: fc.kind,
      added: fc.added,
      removed: fc.removed,
      diff: fc.diff,
    }));
  }, [messageFilesId, detail?.messages]);

  const activeFileDiff = useMemo<ConversationFileItem | null>(() => {
    if (fileDiffParam === null) return null;
    if (fileDiffParam.startsWith('idx:')) {
      const idx = Number(fileDiffParam.slice(4));
      return Number.isInteger(idx) ? conversationFiles[idx] || null : null;
    }
    if (fileDiffParam.startsWith('msg:')) {
      const rest = fileDiffParam.slice(4);
      const lastColon = rest.lastIndexOf(':');
      if (lastColon <= 0) return null;
      const msgId = rest.slice(0, lastColon);
      const fIdx = Number(rest.slice(lastColon + 1));
      const msg = detail?.messages.find((m) => m.id === msgId);
      const fc: FileChangeSummary | undefined = msg?.fileChanges?.[fIdx];
      if (!fc) return null;
      return {
        path: fc.path,
        name: fc.name,
        changed: true,
        kind: (fc.removed || 0) > 0 && fc.kind === 'create' ? 'edit' : fc.kind,
        added: fc.added,
        removed: fc.removed,
        diff: fc.diff,
      };
    }
    return null;
  }, [fileDiffParam, conversationFiles, detail?.messages]);

  const lightboxState = useMemo<{
    image: LightboxImage;
    gallery: LightboxImage[];
    initialIndex: number;
  } | null>(() => {
    if (!lightboxParam) return null;
    if (lightboxParam.startsWith('pending-send:')) {
      const idx = Number(lightboxParam.slice('pending-send:'.length));
      const pImgs = (pendingSendState?.userMsg.attachments || []).filter((a) => a.kind === 'image' && a.dataUrl);
      if (!Number.isInteger(idx) || idx < 0 || idx >= pImgs.length) return null;
      const gallery = pImgs.map((i) => ({
        dataUrl: i.dataUrl!,
        name: i.name,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
      }));
      return { image: gallery[idx], gallery, initialIndex: idx };
    }
    if (lightboxParam.startsWith('pending:')) {
      const pid = lightboxParam.slice('pending:'.length);
      const idx = images.findIndex((i) => i.id === pid);
      if (idx < 0) return null;
      const gallery = images.map((i) => ({
        dataUrl: i.dataUrl,
        name: i.name,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
      }));
      return { image: gallery[idx], gallery, initialIndex: idx };
    }
    if (lightboxParam.startsWith('step:')) {
      const parts = lightboxParam.slice('step:'.length).split(':');
      if (parts.length !== 3) return null;
      const stepMsgId = decodeURIComponent(parts[0]);
      const stepId = decodeURIComponent(parts[1]);
      const stepAttIdx = Number(parts[2]);
      const stepMsg = detail?.messages.find((m) => m.id === stepMsgId);
      const entries = collectStepImageAttachments(stepMsg?.steps);
      const targetPos = entries.findIndex((e) => e.stepId === stepId && e.attIdx === stepAttIdx);
      if (targetPos < 0) return null;
      const gallery = entries.map((e) => ({
        dataUrl: e.fullSrc,
        thumbUrl: e.thumbSrc,
        name: e.name,
        mimeType: e.mimeType,
        sizeBytes: e.sizeBytes,
      }));
      return { image: gallery[targetPos], gallery, initialIndex: targetPos };
    }
    const lastColon = lightboxParam.lastIndexOf(':');
    if (lastColon <= 0 || !detail) return null;
    const msgId = lightboxParam.slice(0, lastColon);
    const attIdx = Number(lightboxParam.slice(lastColon + 1));
    const msg = detail.messages.find((m) => m.id === msgId);
    if (!msg) return null;
    // Gallery mirrors what is visible: a collapsed Codex "Worked for" fold hides commentary images
    // from both badges and lightbox navigation (expanded state includes them again).
    const workSegs = (msg.segments || []).filter(
      (s) =>
        s.role === 'work' &&
        (Boolean(s.text?.trim()) || Boolean(s.stepIds?.length) || Boolean(s.imageIdxs?.length))
    );
    const finalSegs = (msg.segments || []).filter(
      (s) => s.role === 'final' && (Boolean(s.text?.trim()) || Boolean(s.imageIdxs?.length))
    );
    const isFold = Boolean(msg.workedForFold && workSegs.length > 0 && finalSegs.length > 0);
    const isLastRunning = Boolean(isRunning && detail.messages[detail.messages.length - 1]?.id === msg.id);
    const workExpanded = !isFold || expandedWorkIds.has(msg.id) || isLastRunning;
    const visibleImages = collectVisibleMessageImages(msg, { workExpanded });
    const targetPos = visibleImages.findIndex((x) => x.rawIdx === attIdx);
    if (targetPos < 0) return null;
    const gallery = visibleImages.map((x) => ({
      dataUrl: x.fullSrc,
      thumbUrl: x.thumbSrc,
      name: x.att.name,
      mimeType: x.att.mimeType,
      sizeBytes: x.att.sizeBytes,
    }));
    return { image: gallery[targetPos], gallery, initialIndex: targetPos };
  }, [lightboxParam, detail, images, expandedWorkIds, isRunning, pendingSendState]);

  // Auto-pop orphaned top overlay if its backing item vanishes (waiting for IDB hydration for drafts/queues!)
  useEffect(() => {
    if ((activityMsgId || activitySegParam || activityStepParam) && activityMsgId !== 'live' && detail && !activitySheetState) {
      nav.popOverlay();
    } else if (editQueueId && queueHydrated && !activeEditQueueItem) {
      nav.popOverlay();
    } else if (previewQueueId && queueHydrated && !activePreviewQueueEntry) {
      nav.popOverlay();
    } else if (fileDiffParam && detail && !activeFileDiff) {
      nav.popOverlay();
    } else if (
      lightboxParam &&
      detail &&
      (!lightboxParam.startsWith('pending:') || draftHydrated) &&
      !lightboxState
    ) {
      nav.popOverlay();
    } else if (
      subagentDetailId &&
      top === `subagent-detail:${subagentDetailId}` &&
      detail &&
      !activeSubagentDetail
    ) {
      nav.popOverlay();
    }
  }, [
    activityMsgId,
    activitySegParam,
    activityStepParam,
    detail,
    activitySheetState,
    editQueueId,
    queueHydrated,
    activeEditQueueItem,
    previewQueueId,
    activePreviewQueueEntry,
    fileDiffParam,
    activeFileDiff,
    lightboxParam,
    draftHydrated,
    lightboxState,
    subagentDetailId,
    top,
    activeSubagentDetail,
    nav,
  ]);

  // Strict https?:// validation before rendering external link confirm modal!
  const linkConfirmUrl = useMemo(() => {
    if (!linkConfirmParam) return null;
    try {
      const decoded = decodeURIComponent(linkConfirmParam);
      return /^https?:\/\/\S+$/i.test(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }, [linkConfirmParam]);
  const lastLinkConfirmUrlRef = useRef<string | null>(null);
  if (linkConfirmUrl) lastLinkConfirmUrlRef.current = linkConfirmUrl;
  const renderedLinkConfirmUrl = linkConfirmUrl || lastLinkConfirmUrlRef.current;

  const taskPlan = detail?.taskPlan;
  const doneStepsCount = taskPlan ? taskPlan.filter((s) => s.status === 'done').length : 0;
  const inProgressSteps = taskPlan ? taskPlan.filter((s) => s.status === 'in_progress') : [];
  const hasFailedTaskStep = Boolean(taskPlan?.some((s) => s.status === 'failed'));
  const hasWaitingChildren = !isRunning && (runningSubagents.length > 0 || runningBgTasks.length > 0);
  const allStepsDone = Boolean(
    taskPlan && taskPlan.length > 0 && doneStepsCount === taskPlan.length && !isRunning && !hasWaitingChildren
  );
  const taskProgressMode: 'done' | 'running' | 'paused' | 'failed' = allStepsDone
    ? 'done'
    : hasFailedTaskStep
      ? 'failed'
      : isRunning
        ? 'running'
        : 'paused';
  const taskDrawerHeadline = allStepsDone
    ? `${doneStepsCount}/${taskPlan!.length} steps`
    : inProgressSteps.length > 1
      ? `${inProgressSteps.length} steps in progress`
      : inProgressSteps[0]?.title ||
        taskPlan?.find((s) => s.status === 'pending')?.title ||
        taskPlan?.[taskPlan.length - 1]?.title ||
        'Task progress';
  const showTaskCard = Boolean(taskPlan && taskPlan.length > 0);

  const ctxFraction =
    detail?.contextWindow && detail.contextWindow.maxTokens > 0
      ? detail.contextWindow.usedTokens / detail.contextWindow.maxTokens
      : 0;

  const fileHintDirs = useMemo(() => {
    const dirs = new Set<string>();
    for (const cf of conversationFiles) {
      const norm = cf.path.replace(/\\/g, '/');
      const slash = norm.lastIndexOf('/');
      if (slash > 0) dirs.add(norm.slice(0, slash));
      if (dirs.size >= 12) break;
    }
    return Array.from(dirs);
  }, [conversationFiles]);

  const activeFileViewPath = useMemo(() => {
    if (!fileViewParam) return null;
    try {
      return decodeURIComponent(fileViewParam);
    } catch {
      return fileViewParam;
    }
  }, [fileViewParam]);

  const handleOpenLink = useCallback(
    (targetUrl: string) => {
      nav.pushOverlay(`link-confirm:${encodeURIComponent(targetUrl)}`);
    },
    [nav]
  );

  const openFilePathOrCopy = useCallback(
    (fp: string) => {
      const trimmed = fp.trim();
      if (!trimmed) return;
      nav.pushOverlay(`file-view:${encodeURIComponent(trimmed)}`);
    },
    [nav]
  );

  const triggerLoadEarlier = async () => {
    if (!detail?.hasMoreBefore || loadingEarlier || autoLoadLockRef.current) return;
    autoLoadLockRef.current = true;
    setLoadingEarlier(true);
    if (scrollRef.current) {
      preserveScrollRef.current = {
        prevHeight: scrollRef.current.scrollHeight,
        prevTop: scrollRef.current.scrollTop,
        targetBefore: detail.oldestIndex,
      };
    }
    try {
      await onLoadEarlier(detail.oldestIndex);
    } catch (err) {
      preserveScrollRef.current = null;
      onNotify(err instanceof Error ? err.message : '加载更早消息失败');
    } finally {
      if (mountedRef.current) setLoadingEarlier(false);
      setTimeout(() => {
        autoLoadLockRef.current = false;
      }, 300);
    }
  };

  const startDesktopImageUpload = async (img: PendingImage) => {
    const targetSid = sessionId;
    try {
      const done = await uploadImageToDesktop(img);
      const readyPatch: Partial<PendingImage> = {
        desktopPath: done.desktopPath,
        uploadStatus: 'ready',
        uploadError: undefined,
      };
      patchPendingImageInStore(targetSid, img.id, readyPatch);
      if (mountedRef.current) {
        setImages((prev) => prev.map((x) => (x.id === img.id ? { ...x, ...readyPatch } : x)));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '图片上传失败';
      if (msg === '已取消上传') return;
      patchPendingImageInStore(targetSid, img.id, { uploadStatus: 'error', uploadError: msg });
      if (mountedRef.current) {
        setImages((prev) =>
          prev.map((x) => (x.id === img.id ? { ...x, uploadStatus: 'error', uploadError: msg } : x))
        );
      }
    }
  };

  const startDesktopFileUpload = async (file: File, isVideo: boolean) => {
    if (!bridgeOnline) {
      onNotify(`无法上传 ${file.name}：电脑桌面桥当前离线，请先确认主机已连接`);
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const posterInfo = isVideo ? await extractVideoPoster(file) : {};
    const initial: PendingFile = {
      id,
      name: file.name || (isVideo ? 'video.mp4' : 'file.bin'),
      mimeType: file.type || (isVideo ? 'video/mp4' : 'application/octet-stream'),
      sizeBytes: file.size,
      kind: isVideo ? 'video' : 'binary',
      posterDataUrl: posterInfo.posterDataUrl,
      durationSec: posterInfo.durationSec,
      uploadStatus: 'uploading',
      uploadPhase: 'cloud',
      uploadProgress: 1,
    };
    setPendingFiles((prev) => [...prev, initial]);

    const targetSid = sessionId;
    try {
      const done = await uploadLargeFileToDesktop(id, file, (pct, phase) => {
        patchPendingFileInStore(targetSid, id, { uploadProgress: pct, ...(phase ? { uploadPhase: phase } : {}) });
        if (!mountedRef.current) return;
        setPendingFiles((prev) =>
          prev.map((f) => (f.id === id ? { ...f, uploadProgress: pct, ...(phase ? { uploadPhase: phase } : {}) } : f))
        );
      });
      const readyPatch: Partial<PendingFile> = {
        desktopPath: done.desktopPath,
        sizeBytes: done.sizeBytes,
        uploadStatus: 'ready',
        uploadPhase: undefined,
        uploadProgress: 100,
      };
      patchPendingFileInStore(targetSid, id, readyPatch);
      if (mountedRef.current) {
        setPendingFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...readyPatch } : f)));
      }
      onNotify(`已上传到电脑：${done.name} (${formatBytes(done.sizeBytes)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上传失败';
      if (msg === '已取消上传') return;
      patchPendingFileInStore(targetSid, id, { uploadStatus: 'error', uploadError: msg });
      if (mountedRef.current) {
        setPendingFiles((prev) =>
          prev.map((f) => (f.id === id ? { ...f, uploadStatus: 'error', uploadError: msg } : f))
        );
      }
      onNotify(`上传 ${file.name} 失败：${msg}`);
    }
  };

  const handleAttachMediaOrFiles = async (fileList: FileList) => {
    const arr = Array.from(fileList);
    const imageFiles: File[] = [];
    const otherFiles: File[] = [];

    for (const file of arr) {
      const isImage =
        file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
      if (isImage) imageFiles.push(file);
      else otherFiles.push(file);
    }

    const imageTask =
      imageFiles.length > 0
        ? compressImageFilesConcurrent(
            imageFiles,
            150_000,
            3,
            (compressed) => {
              if (!mountedRef.current) return;
              const entry: PendingImage = bridgeOnline
                ? { ...compressed, uploadStatus: 'uploading' }
                : compressed;
              setImages((prev) => [...prev, entry]);
              if (bridgeOnline) {
                void startDesktopImageUpload(entry);
              }
            },
            (err, file) => {
              onNotify(err instanceof Error ? err.message : `图片 ${file.name} 处理失败`);
            }
          )
        : Promise.resolve([]);

    for (const file of otherFiles) {
      const isVideo =
        file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v|3gp)$/i.test(file.name || '');

      if (isVideo) {
        void startDesktopFileUpload(file, true);
        continue;
      }

      const inlineText = await tryReadInlineTextFile(file);
      if (inlineText) {
        if (!mountedRef.current) return;
        setPendingFiles((prev) => [...prev, inlineText]);
      } else {
        void startDesktopFileUpload(file, false);
      }
    }

    await imageTask;
  };

  const uploadingImageCount = images.filter((i) => i.uploadStatus === 'uploading').length;
  const readyImageCount = images.filter((i) => Boolean(i.desktopPath)).length;
  const hasUploadingFiles = pendingFiles.some((f) => f.uploadStatus === 'uploading');
  const hasUploadingAttachments = hasUploadingFiles || uploadingImageCount > 0;
  const readyPendingFiles = pendingFiles.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');

  /** Unified low-level sender used by BOTH direct send AND queued message dispatch! */
  const dispatchPayload = useCallback(
    async (opts: {
      rawText: string;
      rawImages: PendingImage[];
      rawFiles: PendingFile[];
      modelId?: string;
      effort?: string;
      permissionModeId?: string;
      clientMsgId?: string;
      autoResume?: boolean;
      onUploadProgress?: (done: number, total: number) => void;
      onImageUploaded?: (id: string, desktopPath: string) => void;
      onImageFailed?: (id: string, error: string) => void;
      onBeforeSend?: () => void;
    }) => {
      const readyFiles = opts.rawFiles.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
      const filePrefix = readyFiles.length > 0 ? formatAttachedFilesForPrompt(readyFiles) : '';
      const textToSend = [filePrefix, opts.rawText.trim()].filter(Boolean).join('\n\n');

      let resolvedImages = [...opts.rawImages];
      const missingDesktop = resolvedImages.filter((i) => !i.desktopPath);
      const totalInlineB64 = missingDesktop.reduce((sum, i) => sum + i.base64.length, 0);
      if (
        missingDesktop.length > 0 &&
        (resolvedImages.length > 2 ||
          totalInlineB64 > 340_000 ||
          missingDesktop.some((i) => i.uploadStatus === 'error' || i.uploadStatus === 'uploading'))
      ) {
        const total = resolvedImages.length;
        let doneCount = resolvedImages.length - missingDesktop.length;
        opts.onUploadProgress?.(doneCount, total);
        const uploadedMap = new Map<string, string>();
        const results = await Promise.allSettled(
          missingDesktop.map(async (img) => {
            try {
              const done = await awaitOrUploadImageToDesktop(img);
              uploadedMap.set(img.id, done.desktopPath);
              opts.onImageUploaded?.(img.id, done.desktopPath);
              doneCount += 1;
              opts.onUploadProgress?.(doneCount, total);
            } catch (err) {
              opts.onImageFailed?.(img.id, err instanceof Error ? err.message : '图片上传失败');
              throw err;
            }
          })
        );
        resolvedImages = resolvedImages.map((img) =>
          uploadedMap.has(img.id)
            ? { ...img, desktopPath: uploadedMap.get(img.id), uploadStatus: 'ready' as const, uploadError: undefined }
            : img
        );
        const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (firstRejected) throw firstRejected.reason;
      }

      const desktopImgsToSend: DesktopImageRef[] = [];
      const inlineImgsToSend: Array<{ mimeType: string; base64: string; name?: string }> = [];
      for (const img of resolvedImages) {
        if (img.desktopPath) {
          desktopImgsToSend.push({ path: img.desktopPath, mimeType: img.mimeType, name: img.name });
        } else {
          inlineImgsToSend.push({ mimeType: img.mimeType, base64: img.base64, name: img.name });
        }
      }
      const previewImgs = resolvedImages.map((i) => ({ mimeType: i.mimeType, dataUrl: i.dataUrl, name: i.name }));
      const previewVids = readyFiles
        .filter((f) => f.kind === 'video' || (f.mimeType || '').startsWith('video/'))
        .map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          posterDataUrl: f.posterDataUrl,
          durationSec: f.durationSec,
          sizeBytes: f.sizeBytes,
        }));
      const previewDocFiles = readyFiles
        .filter((f) => !(f.kind === 'video' || (f.mimeType || '').startsWith('video/')))
        .map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          desktopPath: f.desktopPath,
        }));

      opts.onBeforeSend?.();
      await onSendMessage({
        text: textToSend,
        modelId: opts.modelId,
        effort: opts.effort,
        permissionModeId: opts.permissionModeId,
        images: inlineImgsToSend.length > 0 ? inlineImgsToSend : undefined,
        desktopImages: desktopImgsToSend.length > 0 ? desktopImgsToSend : undefined,
        previewImages: previewImgs.length > 0 ? previewImgs : undefined,
        previewVideos: previewVids.length > 0 ? previewVids : undefined,
        previewFiles: previewDocFiles.length > 0 ? previewDocFiles : undefined,
        clientMsgId: opts.clientMsgId,
        autoResume: opts.autoResume,
      });
      return resolvedImages;
    },
    [onSendMessage]
  );

  const handleSend = async () => {
    if (isPendingCreate) return;
    if (answerableToolPending) {
      onNotify('请先回答上方的问题');
      return;
    }
    if (hasUploadingFiles) {
      onNotify('视频或文件正在上传到电脑，请等待完成后发送');
      return;
    }
    if (editingMsg) {
      const text = draft.trim();
      if (!text || sending) return;
      if (!bridgeOnline) {
        onNotify('电脑主机离线，暂时无法编辑发送');
        return;
      }
      const editing = editingMsg;
      const rawDraft = draft;
      setSending(true);
      setSendError(null);
      setEditingState(null);
      setDraft('');
      setImages([]);
      setPendingFiles([]);
      resizeComposerTextarea(textareaRef.current);
      pinToBottomSoon();
      try {
        await onEditMessage({
          messageId: editing.id,
          text,
          modelId: selectedModelId,
          effort: selectedEffort,
          permissionModeId: selectedPermissionId || desktopPermissionId,
        });
        if (mountedRef.current && scrollRef.current) {
          scrollToBottom(scrollRef.current);
        }
      } catch (err) {
        if (mountedRef.current) {
          setEditingState(editing);
          setDraft(rawDraft);
          setSendError(err instanceof Error ? err.message : '编辑消息失败');
        } else {
          onNotify('编辑消息失败');
        }
      } finally {
        if (mountedRef.current) setSending(false);
      }
      return;
    }
    if ((!draft.trim() && images.length === 0 && readyPendingFiles.length === 0) || sending) return;
    if (isSessionSendInFlight(sessionId)) {
      onNotify('上一条消息正在发送中，请稍候');
      return;
    }
    if (!bridgeOnline) {
      if (pendingQuestion || needsInput || summary?.status === 'waiting') {
        onNotify('当前有待处理的问题，请连接恢复后再发送');
        return;
      }
      const hasUnreadyAttachments =
        pendingFiles.some((f) => f.uploadStatus === 'error' || f.uploadStatus === 'uploading') ||
        images.some((i) => i.uploadStatus === 'error' || i.uploadStatus === 'uploading');
      if (hasUnreadyAttachments) {
        onNotify('有图片或文件尚未上传完成，暂时无法离线排队，请移除失败附件或稍后重试');
        return;
      }
      // Confirmed host offline: keep the user's intent with zero extra taps — hold it as an auto-send
      // queue item that dispatches as soon as the bridge comes back, instead of leaving a stale draft.
      enqueue({
        text: draft,
        images: [...images],
        files: [...readyPendingFiles],
        modelId: selectedModelId,
        effort: selectedEffort,
        permissionModeId: selectedPermissionId || desktopPermissionId,
        autoSendOnIdle: false,
        sendWhenOnline: true,
        clientMsgId: newClientMsgId(),
      });
      setDraft('');
      setImages([]);
      setPendingFiles([]);
      clearSavedDraft(sessionId);
      resizeComposerTextarea(textareaRef.current);
      pinToBottomSoon();
      onNotify('电脑主机离线，已加入待发队列，连接恢复后自动发送');
      return;
    }
    const targetSessionId = sessionId;
    const rawDraft = draft;
    const backupImages = [...images];
    const backupFiles = [...pendingFiles];
    const sendStartedAt = Date.now();
    const preSendTotal = detail?.summary.id === sessionId ? computeSendBaseline(detail) : 0;
    const sendFingerprint = JSON.stringify([
      rawDraft.trim(),
      selectedModelId || '',
      selectedEffort || '',
      selectedPermissionId || desktopPermissionId || '',
      backupImages.map((i) => `${i.id}:${i.desktopPath || ''}:${i.uploadStatus || ''}`),
      backupFiles.map((f) => `${f.id}:${f.name}:${f.sizeBytes}:${f.desktopPath || ''}:${f.textContent?.length || 0}`),
    ]);
    const clientMsgId =
      lastFailedClientMsgIdRef.current?.fingerprint === sendFingerprint
        ? lastFailedClientMsgIdRef.current.id
        : newClientMsgId();
    const backupHasAttachments =
      backupImages.length > 0 || backupFiles.some((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
    const failedReadyFiles = backupFiles.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
    const failedMatchText = [
      failedReadyFiles.length > 0 ? formatAttachedFilesForPrompt(failedReadyFiles) : '',
      rawDraft.trim(),
    ]
      .filter(Boolean)
      .join('\n\n');

    const missingDesktop = backupImages.filter((i) => !i.desktopPath);
    const missingInlineB64 = missingDesktop.reduce((sum, i) => sum + i.base64.length, 0);
    const needsPreUploadBubble =
      missingDesktop.length > 0 &&
      (backupImages.length > 2 ||
        missingInlineB64 > 340_000 ||
        missingDesktop.some((i) => i.uploadStatus === 'uploading' || i.uploadStatus === 'error'));
    if (needsPreUploadBubble) {
      const doneInit = backupImages.length - missingDesktop.length;
      const previewAtts: NonNullable<ChatMessage['attachments']> = [
        ...backupImages.map((img) => ({
          kind: 'image' as const,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
          name: img.name,
        })),
        ...failedReadyFiles
          .filter((f) => f.kind === 'video' || (f.mimeType || '').startsWith('video/'))
          .map((f) => ({
            kind: 'video' as const,
            mimeType: f.mimeType || 'video/mp4',
            dataUrl: f.posterDataUrl,
            name: f.name,
            sizeBytes: f.sizeBytes,
            durationSec: f.durationSec,
          })),
        ...failedReadyFiles
          .filter((f) => !(f.kind === 'video' || (f.mimeType || '').startsWith('video/')))
          .map((f) => ({
            kind: 'file' as const,
            mimeType: f.mimeType || 'application/octet-stream',
            name: f.name,
            sizeBytes: f.sizeBytes,
            sourcePath: f.desktopPath,
          })),
      ];
      setPendingSendState({
        id: `pre-${sendStartedAt}`,
        userMsg: {
          id: `pre-opt-${sendStartedAt}`,
          role: 'user',
          content: failedMatchText,
          timestamp: sendStartedAt,
          attachments: previewAtts.length > 0 ? previewAtts : undefined,
        },
        label: `正在上传图片 (${doneInit}/${backupImages.length})…`,
      });
    }

    setSending(true);
    setSendError(null);
    setDraft('');
    setImages([]);
    setPendingFiles([]);
    resizeComposerTextarea(textareaRef.current);
    pinToBottomSoon();

    const uploadedDuringSend = new Map<string, string>();
    const failedDuringSend = new Map<string, string>();
    try {
      await dispatchPayload({
        rawText: rawDraft,
        rawImages: backupImages,
        rawFiles: backupFiles,
        modelId: selectedModelId,
        effort: selectedEffort,
        permissionModeId: selectedPermissionId || desktopPermissionId,
        clientMsgId,
        onImageUploaded: (id, desktopPath) => {
          uploadedDuringSend.set(id, desktopPath);
        },
        onImageFailed: (id, errMsg) => {
          failedDuringSend.set(id, errMsg);
        },
        onUploadProgress: needsPreUploadBubble
          ? (done, total) => {
              if (!mountedRef.current) return;
              setPendingSendState((cur) =>
                cur
                  ? {
                      ...cur,
                      label: done >= total ? '正在发送给电脑…' : `正在上传图片 (${done}/${total})…`,
                    }
                  : cur
              );
            }
          : undefined,
        onBeforeSend: needsPreUploadBubble
          ? () => {
              if (mountedRef.current) setPendingSendState(null);
            }
          : undefined,
      });
      failedSendRef.current = null;
      lastFailedClientMsgIdRef.current = null;
      // Persist the cleared (or newly typed) draft now instead of waiting out the debounce window.
      flushPendingDraftSave();
      if (mountedRef.current && scrollRef.current) {
        scrollToBottom(scrollRef.current);
      }
    } catch (err) {
      if (mountedRef.current) setPendingSendState(null);
      suppressRollbackTransitionRef.current = true;
      const restoredImages = sanitizeRestoredImages(
        backupImages.map((img) => {
          if (uploadedDuringSend.has(img.id)) {
            return {
              ...img,
              desktopPath: uploadedDuringSend.get(img.id),
              uploadStatus: 'ready' as const,
              uploadError: undefined,
            };
          }
          if (failedDuringSend.has(img.id)) {
            return { ...img, uploadStatus: 'error' as const, uploadError: failedDuringSend.get(img.id) };
          }
          return img;
        })
      );
      const hasNewTypedInput =
        mountedRef.current &&
        (draftRef.current.trim().length > 0 ||
          imagesRef.current.length > 0 ||
          pendingFilesRef.current.length > 0);
      if (hasNewTypedInput) {
        // The user started typing/attaching while the send was in flight: keep their new input instead
        // of clobbering it with the failed payload, and re-persist the current draft over the old one.
        setDraft((prev) => prev);
        setImages((prev) => prev);
        setPendingFiles((prev) => prev);
        if (mountedRef.current) setSendError(err instanceof Error ? err.message : '发送失败');
      } else {
        restoreFailedDraft(targetSessionId, rawDraft, restoredImages, backupFiles);
        failedSendRef.current = {
          rawText: rawDraft.trim(),
          matchText: failedMatchText,
          hasAttachments: backupHasAttachments,
          sentAt: sendStartedAt,
          sessionId: targetSessionId,
          preSendTotal,
          attachmentFingerprint: attachmentsFingerprint(restoredImages, backupFiles),
        };
        lastFailedClientMsgIdRef.current = { fingerprint: sendFingerprint, id: clientMsgId };
        if (mountedRef.current) {
          setDraft(rawDraft);
          setImages(restoredImages);
          setPendingFiles(backupFiles);
          setSendError(err instanceof Error ? err.message : '发送失败');
        } else {
          onNotify('发送失败，草稿与附件已保留');
        }
      }
    } finally {
      if (mountedRef.current) setSending(false);
    }
  };

  const handleEnqueueCurrentDraft = () => {
    if (answerableToolPending) {
      onNotify('请先回答上方的问题');
      return;
    }
    if (editingMsg) {
      onNotify('正在编辑消息，请直接发送或取消编辑');
      return;
    }
    if (hasUploadingAttachments) {
      onNotify('图片或文件正在上传到电脑，请等待完成后再加入队列');
      return;
    }
    if (!draft.trim() && images.length === 0 && readyPendingFiles.length === 0) return;
    enqueue({
      text: draft,
      images: [...images],
      files: [...readyPendingFiles],
      modelId: selectedModelId,
      effort: selectedEffort,
      permissionModeId: selectedPermissionId || desktopPermissionId,
      autoSendOnIdle: isRunning,
    });
    setDraft('');
    setImages([]);
    setPendingFiles([]);
    resizeComposerTextarea(textareaRef.current);
    onNotify(isRunning ? '已加入排队，当前任务完成后自动发送' : '已加入待发队列（可随时点击编辑或发送）');
  };

  const handleSendQueuedNow = useCallback(
    async (item: QueuedMessage) => {
      if (answerableToolPending) {
        onNotify('请先回答上方的问题');
        return;
      }
      if (!bridgeOnline || sending) return;
      // Crash-safe: keep the item persisted (with a stable clientMsgId) until the send actually succeeds.
      const claimedItem = claimQueuedItem(sessionId, item.id);
      if (!claimedItem) {
        if (isSessionSendInFlight(sessionId)) onNotify('上一条消息正在发送中，请稍候');
        return;
      }
      setSending(true);
      setSendError(null);
      pinToBottomSoon();
      const clientMsgId = claimedItem.clientMsgId || newClientMsgId();
      try {
        await dispatchPayload({
          rawText: claimedItem.text,
          rawImages: claimedItem.images,
          rawFiles: claimedItem.files,
          modelId: claimedItem.modelId || selectedModelId,
          effort: claimedItem.effort || selectedEffort,
          permissionModeId: claimedItem.permissionModeId || selectedPermissionId || desktopPermissionId,
          clientMsgId,
        });
        completeClaimedOnlineQueued(sessionId, claimedItem.id);
        if (mountedRef.current && scrollRef.current) {
          scrollToBottom(scrollRef.current);
        }
      } catch (err) {
        // Keep the item at its original queue position with auto-send disabled so failed sends never loop!
        suppressRollbackTransitionRef.current = true;
        releaseClaimedOnlineQueued(sessionId, claimedItem, false);
        onNotify(err instanceof Error ? `排队消息发送失败：${err.message}` : '排队消息发送失败，已保留在队列');
      } finally {
        if (mountedRef.current) setSending(false);
      }
    },
    [
      answerableToolPending,
      bridgeOnline,
      sending,
      sessionId,
      dispatchPayload,
      selectedModelId,
      selectedEffort,
      selectedPermissionId,
      desktopPermissionId,
      onNotify,
      pinToBottomSoon,
      scrollToBottom,
    ]
  );

  /** One-tap "继续" after an interrupted turn: sends a hidden resume trigger (no visible user bubble). */
  const handleContinueAfterInterrupt = useCallback(async () => {
    if (answerableToolPending) {
      onNotify('请先回答上方的问题');
      return;
    }
    if (!bridgeOnline) {
      onNotify('电脑桌面桥不在线，暂时无法继续');
      return;
    }
    if (isTurnActive || sending) return;
    setSending(true);
    setSendError(null);
    pinToBottomSoon();
    try {
      await dispatchPayload({
        rawText: '',
        rawImages: [],
        rawFiles: [],
        modelId: selectedModelId,
        effort: selectedEffort,
        permissionModeId: selectedPermissionId || desktopPermissionId,
        clientMsgId: newClientMsgId(),
        autoResume: true,
      });
      if (mountedRef.current && scrollRef.current) {
        scrollToBottom(scrollRef.current);
      }
    } catch (err) {
      onNotify(err instanceof Error ? `继续失败：${err.message}` : '继续失败，请稍后重试');
    } finally {
      if (mountedRef.current) setSending(false);
    }
  }, [
    answerableToolPending,
    bridgeOnline,
    isTurnActive,
    sending,
    dispatchPayload,
    selectedModelId,
    selectedEffort,
    selectedPermissionId,
    desktopPermissionId,
    pinToBottomSoon,
    onNotify,
    scrollToBottom,
  ]);

  const renderInterruptNotice = (reason: string | undefined, testId: string, interactive: boolean) => (
    <div className="limit-alert-card interrupt-notice-card" data-testid={testId}>
      <span className="limit-alert-icon">
        <IconHistoryClock size={18} />
      </span>
      <div className="limit-alert-body">
        <div className="limit-alert-text">{reason || '上一轮意外中断，未收到最终回复'}</div>
        <div className="limit-alert-reset">
          {interactive ? '未收到最终回复，可点「继续」让它从中断处接着做' : '该回合未收到最终回复（之后已继续对话）'}
        </div>
      </div>
      {interactive && (
        <button
          type="button"
          className="interrupt-continue-btn"
          data-testid="interrupt-continue-btn"
          disabled={!bridgeOnline || isTurnActive || sending || answerableToolPending}
          onClick={() => void handleContinueAfterInterrupt()}
        >
          继续
        </button>
      )}
    </div>
  );

  // Exit message-edit mode when switching sessions or unmounting; restore the user's saved draft so it is never replaced by the edited message.
  useEffect(() => {
    return () => {
      const editing = editingMsgRef.current;
      if (!editing) return;
      editingMsgRef.current = null;
      restoreEditingDraft(editing);
    };
  }, [sessionId, restoreEditingDraft]);

  useEffect(() => {
    if (!editingMsg || !detail) return;
    if (!detail.messages.some((m) => m.id === editingMsg.id)) {
      restoreEditingDraft(editingMsg);
      setEditingState(null);
    }
  }, [detail, editingMsg, restoreEditingDraft, setEditingState]);

  const startEditingMessage = (msg: ChatMessage) => {
    if (msg.role !== 'user' || !msg.content) return;
    if ((isTurnActive && !canEditWhileRunning) || sending || answerSubmitting) {
      onNotify('请先等待当前回合结束再编辑消息');
      return;
    }
    if (msg.id.startsWith('opt-') || msg.pending) {
      onNotify('消息正在发送中，请稍后再编辑');
      return;
    }
    if (answerableToolPending) {
      onNotify('请先回答上方的问题');
      return;
    }
    setSendError(null);
    setEditingState({
      id: msg.id,
      backupDraft: draft,
      backupImages: [...images],
      backupFiles: [...pendingFiles],
    });
    setDraft(msg.content);
    setImages([]);
    setPendingFiles([]);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    }, 40);
  };

  const cancelEditingMessage = () => {
    if (!editingMsg) return;
    restoreEditingDraft(editingMsg);
    setEditingState(null);
    setSendError(null);
  };

  // Sticky auto-dispatch ONLY for explicit autoSendOnIdle items when a genuine running turn COMPLETES (NEVER on Stop/Cancel or while dragging/reordering!)
  useEffect(() => {
    if (prevQueueSessionIdRef.current !== sessionId) {
      prevQueueSessionIdRef.current = sessionId;
      wasTurnActiveRef.current = isTurnActive;
      pendingAutoDispatchRef.current = false;
      cancelledTurnRef.current = false;
      return;
    }

    const wasActive = wasTurnActiveRef.current;
    wasTurnActiveRef.current = isTurnActive;

    if (summary?.status === 'cancelling') {
      cancelledTurnRef.current = true;
      pendingAutoDispatchRef.current = false;
      return;
    }

    if (isTurnActive) {
      if (!wasActive) {
        cancelledTurnRef.current = false;
      }
      pendingAutoDispatchRef.current = false;
      suppressRollbackTransitionRef.current = false;
      return;
    }

    if (wasActive && !isTurnActive) {
      if (suppressRollbackTransitionRef.current || cancelledTurnRef.current) {
        suppressRollbackTransitionRef.current = false;
        cancelledTurnRef.current = false;
        return;
      }
      if (visibleQueue.some((q) => q.autoSendOnIdle)) {
        pendingAutoDispatchRef.current = true;
      }
    }

    // Offline-queued messages ("send when online") auto-dispatch as soon as the host link is back and idle.
    const onlineQueued = visibleQueue.find((q) => q.sendWhenOnline);
    if (
      onlineQueued &&
      connectionState === 'connected' &&
      freshSnapshotReady &&
      !isSessionSendInFlight(sessionId) &&
      !gateTurnActive &&
      !answerableToolPending &&
      !gatePendingQuestion &&
      !gateNeedsInput &&
      !gateWaiting &&
      !gateRunningSubagents &&
      !gateAutoResumePending &&
      !sending &&
      !autoDispatchLockRef.current &&
      !isQueueDraggingRef.current &&
      !isQueueDragging &&
      !editQueueId
    ) {
      autoDispatchLockRef.current = true;
      onNotify('已重新连接电脑，正在自动发送待发消息…');
      void handleSendQueuedNow(onlineQueued).finally(() => {
        setTimeout(() => {
          autoDispatchLockRef.current = false;
          if (mountedRef.current) setAutoDispatchUnlockTick((t) => t + 1);
        }, 800);
      });
      return;
    }

    if (!visibleQueue.some((q) => q.autoSendOnIdle)) {
      pendingAutoDispatchRef.current = false;
      return;
    }

    // Never auto-dispatch mid-drag or while previewing/editing!
    if (isQueueDraggingRef.current || isQueueDragging || editQueueId || previewQueueId) {
      return;
    }

    if (
      pendingAutoDispatchRef.current &&
      !isTurnActive &&
      !answerableToolPending &&
      bridgeOnline &&
      !sending &&
      !autoDispatchLockRef.current
    ) {
      const nextItem = visibleQueue.find((q) => q.autoSendOnIdle);
      if (!nextItem) {
        pendingAutoDispatchRef.current = false;
        return;
      }
      pendingAutoDispatchRef.current = false;
      autoDispatchLockRef.current = true;
      onNotify('当前任务已完成，正在自动发送排队消息…');
      void handleSendQueuedNow(nextItem).finally(() => {
        setTimeout(() => {
          autoDispatchLockRef.current = false;
          if (mountedRef.current) setAutoDispatchUnlockTick((t) => t + 1);
        }, 800);
      });
    }
  }, [
    sessionId,
    summary?.status,
    isTurnActive,
    bridgeOnline,
    connectionState,
    freshSnapshotReady,
    gateTurnActive,
    gatePendingQuestion,
    gateNeedsInput,
    gateWaiting,
    gateRunningSubagents,
    gateAutoResumePending,
    sending,
    editQueueId,
    previewQueueId,
    isQueueDragging,
    visibleQueue,
    autoDispatchUnlockTick,
    handleSendQueuedNow,
    onNotify,
    answerableToolPending,
  ]);

  const handleEditQueuedInComposer = useCallback(
    (item: QueuedMessage) => {
      // Remove from queue first so it will NOT auto-send while editing (Item 21)
      removeQueued(item.id);
      setDraft((prev) => {
        const cur = prev.trim();
        const incoming = item.text.trim();
        if (!cur) return item.text;
        if (!incoming) return prev;
        return `${prev}\n${item.text}`;
      });
      if (item.images.length > 0) {
        setImages((prev) => [...prev, ...item.images]);
      }
      if (item.files.length > 0) {
        setPendingFiles((prev) => [...prev, ...item.files]);
      }
      onNotify('已移回输入框编辑（已取消自动发送）');
      setTimeout(() => textareaRef.current?.focus(), 40);
    },
    [removeQueued, setDraft, setImages, setPendingFiles, onNotify]
  );

  const handleCopyText = async (msg: ChatMessage) => {
    const ok = await copyTextToClipboard(msg.content);
    if (!mountedRef.current) return;
    onNotify(ok ? '已复制内容' : '复制失败，请长按消息文字手动选择复制');
  };

  const submitPendingQuestion = async (payload: QuestionSubmitPayload) => {
    setAnswerSubmitting(true);
    setAnswerError(null);
    try {
      await onAnswerQuestion(payload);
    } catch (err) {
      setAnswerError(err instanceof Error ? err.message : '提交回答失败');
    } finally {
      setAnswerSubmitting(false);
    }
  };

  // Only hide Stop button when user has sendable content or active upload (never trap Stop behind a failed file chip!)
  const hasSendableImages = images.length > 0;
  const hasDraftOrAttachments = Boolean(
    draft.trim() || hasSendableImages || readyPendingFiles.length > 0 || hasUploadingFiles
  );
  const canSend = Boolean(
    (draft.trim() || hasSendableImages || readyPendingFiles.length > 0) &&
      !sending &&
      !isPendingCreate &&
      !hasUploadingFiles &&
      !answerableToolPending
  );
  // Queueing is local (persisted) and auto-dispatches once the bridge is back, so it works offline too.
  const canQueue = Boolean(
    (draft.trim() || hasSendableImages || readyPendingFiles.length > 0) &&
      !sending &&
      !isPendingCreate &&
      !hasUploadingAttachments &&
      !answerableToolPending &&
      !editingMsg
  );

  const openSendModePopover = () => {
    if (sendModeMenuOpen || longPressTriggeredRef.current) return;
    longPressTriggeredRef.current = true;
    sendMenuBackdropDownRef.current = false;
    sendMenuGhostGuardUntilRef.current = Date.now() + 450;
    navigator.vibrate?.(15);
    nav.pushOverlay('send-mode-menu');
  };

  // Unified Pointer-Event long-press with 12px touch slop + lift-stamped ghost-click protection (safe even on >900ms holds!)
  const handleSendPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!canQueue || e.button === 2) return;
    longPressTriggeredRef.current = false;
    longPressOriginRef.current = { x: e.clientX, y: e.clientY };
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      openSendModePopover();
    }, 420);
  };

  const handleSendPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const origin = longPressOriginRef.current;
    if (!origin || !longPressTimerRef.current) return;
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    if (dx * dx + dy * dy > 144) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
      longPressOriginRef.current = null;
    }
  };

  const cancelLongPress = () => {
    longPressOriginRef.current = null;
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    // Re-stamp ghost-click guard AT finger lift so holds > 770ms (900ms, 2000ms...) never ghost-dismiss on lift!
    if (longPressTriggeredRef.current) {
      sendMenuGhostGuardUntilRef.current = Date.now() + 450;
    }
  };

  const connText =
    connectionState === 'connected' ? 'Connected' : connectionState === 'connecting' ? 'Connecting...' : 'Offline';
  // Only for an already-loaded conversation (first-entry loading keeps its own full-screen spinner).
  // Long disconnect / in-place refresh never clears messages or unmounts the composer dock below.
  const showSyncBanner = Boolean(detail) && (connectionState !== 'connected' || loading);

  const lastMessage = visibleMessages[visibleMessages.length - 1];
  // Never hijack an already-completed previous assistant message during the brief turn-start gap before the new user turn arrives!
  const isLastAssistantStalePrevTurn = Boolean(
    isTurnActive &&
      lastMessage?.role === 'assistant' &&
      !lastMessage.pending &&
      detail?.activeTurnStartedAt &&
      !lastMessage.steps?.some((s) => s.status === 'running') &&
      ((lastMessage.turnStartedAt !== undefined && lastMessage.turnStartedAt < detail.activeTurnStartedAt - 3000) ||
        (lastMessage.durationMs !== undefined && lastMessage.timestamp < detail.activeTurnStartedAt - 3000) ||
        lastMessage.timestamp < detail.activeTurnStartedAt - 15000)
  );
  // Strictly guard on `detail` so no spurious "Worked for 1秒 / Thinking..." flashes under initial loading skeletons!
  const needsStandaloneRunningBlock = Boolean(
    detail && isTurnActive && (!lastMessage || lastMessage.role === 'user' || isLastAssistantStalePrevTurn)
  );
  const liveTurnStartAt =
    detail?.activeTurnStartedAt ||
    (isLastAssistantStalePrevTurn ? Date.now() : lastMessage?.turnStartedAt || lastMessage?.timestamp || Date.now());

  // Keep the newest line (Thinking... / Worked for ...) above the floating dock whenever its height changes
  // (task step bar appears, live status grows, capsules show up) while the user is following the conversation.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !wasNearBottomRef.current) return;
    scrollToBottom(el);
  }, [
    composerDockHeight,
    showTaskCard,
    isRunning,
    detail?.liveStatus,
    detail?.taskPlan,
    pendingCreateState?.phase,
    pendingCreateState?.label,
    pendingSendState?.id,
    pendingSendState?.label,
    visibleMessages.length,
    lastMessage?.content.length,
    lastMessage?.segments?.length,
    lastMessage?.steps?.length,
    scrollToBottom,
  ]);

  return (
    <>
      <input
        ref={photoInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleAttachMediaOrFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleAttachMediaOrFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept={DOCUMENT_FILE_ACCEPT}
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleAttachMediaOrFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Top Bar — Instant 0ms summary + Live Connected/Connecting Status */}
      <div className="chat-top-zone">
      <header className="top-bar chat-top-bar">
        <div className="top-bar-left">
          <button
            type="button"
            className="circle-top-btn"
            onClick={onBack}
            aria-label="返回会话列表"
            data-testid="back-btn"
          >
            <IconBack size={19} />
          </button>
          <div className="chat-header-meta">
            <div className="chat-header-title" data-testid="chat-title">
              {summary?.title || (loading ? '加载中…' : '对话详情')}
            </div>
            <button
              type="button"
              className="chat-header-sub"
              data-testid="chat-conn-status"
              onClick={() => nav.pushOverlay('devices')}
            >
              {summary?.projectName && <span className="chat-sub-proj">{summary.projectName}</span>}
              {summary?.projectName && <span className="chat-sub-dot">·</span>}
              <span className={`conn-inline-badge ${connectionState}`}>
                {connectionState === 'connecting' ? (
                  <DotsMatrixSpinner size={11} />
                ) : (
                  <span className={`conn-dot ${connectionState}`} />
                )}
                <span>{connText}</span>
              </span>
            </button>
          </div>
        </div>

        <div className="top-bar-right" style={{ gap: 6 }}>
          <button
            type="button"
            className="circle-top-btn"
            data-testid="chat-menu-btn"
            aria-label="更多操作"
            disabled={!summary || isPendingCreate}
            onClick={() => {
              if (!summary || isPendingCreate) return;
              if (chatMenuOpen) nav.popOverlay();
              else nav.pushOverlay('chat-menu');
            }}
          >
            <IconMore size={18} />
          </button>
        </div>
      </header>
      </div>

      {showSyncBanner && (
        <div className="chat-sync-banner" role="status" aria-live="polite" data-testid="chat-sync-banner">
          <DotsMatrixSpinner size={13} />
          <span>
            {loading
              ? '正在同步最新对话…'
              : connectionState === 'offline'
                ? '电脑主机离线，正在重连…'
                : '正在重新连接…'}
          </span>
        </div>
      )}

      {/* Top-Right ⋮ Menu Popover — Side Question, Review Changes, Files, Subagents, Rename, Pin, Archive, Delete */}
      {chatMenuPresence.mounted && summary && (
        <div
          className={`popover-backdrop ${chatMenuPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="chat-menu-popover"
          onClick={(e) => {
            if (e.target === e.currentTarget && !chatMenuPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`floating-popover top-right ${chatMenuPresence.closing ? 'is-closing' : ''}`}>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-side-question-btn"
              onClick={() => nav.replaceOverlay('side-question')}
            >
              <IconSideQuestion size={16} />
              <span className="popover-row-label">Side Question</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-review-changes-btn"
              onClick={() => nav.replaceOverlay('files')}
            >
              <IconGitDiff size={16} />
              <span className="popover-row-label">Review Changes</span>
              {conversationFiles.length > 0 && (
                <span className="popover-count-badge">{conversationFiles.length}</span>
              )}
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-output-files-btn"
              onClick={() => nav.replaceOverlay('output-files')}
            >
              <IconFolder size={16} />
              <span className="popover-row-label">Files</span>
              {outputFiles.length > 0 && (
                <span className="popover-count-badge">{outputFiles.length}</span>
              )}
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-subagents-btn"
              onClick={() => nav.replaceOverlay('subagents')}
            >
              <IconSubagents size={16} />
              <span className="popover-row-label">Subagents</span>
              {subagents.length > 0 && (
                <span className={`popover-count-badge ${runningSubagents.length > 0 ? 'running' : ''}`}>
                  {subagents.length}
                </span>
              )}
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-background-tasks-btn"
              onClick={() => nav.replaceOverlay('background-tasks')}
            >
              <IconTerminal size={16} />
              <span className="popover-row-label">Background tasks</span>
              {backgroundTasks.length > 0 && (
                <span className={`popover-count-badge ${runningBgTasks.length > 0 ? 'running' : ''}`}>
                  {backgroundTasks.length}
                </span>
              )}
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-row"
              onClick={() => {
                setRenameDraft(summary.title);
                nav.replaceOverlay('rename');
              }}
            >
              <IconMenuRename size={18} />
              <span className="popover-row-label">Rename</span>
            </button>
            <button
              type="button"
              className="popover-row"
              onClick={() => {
                nav.popOverlay();
                onAnnotate({ pinned: !summary.pinned }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '置顶操作失败')
                );
              }}
            >
              {summary.pinned ? <IconMenuUnpin size={18} /> : <IconMenuPin size={18} />}
              <span className="popover-row-label">{summary.pinned ? 'Unpin' : 'Pin'}</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-archive-btn"
              onClick={() => {
                nav.popOverlay();
                onAnnotate({ archived: !summary.archived }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '归档操作失败')
                );
              }}
            >
              <IconMenuArchive size={18} />
              <span className="popover-row-label">{summary.archived ? 'Unarchive' : 'Archive'}</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="menu-copy-session-id-btn"
              onClick={() => {
                // Copy the desktop-native session ID (Claude UUID / Codex thread ID / Antigravity
                // cascade ID) so it can be handed directly to another agent or CLI to locate the session.
                const nativeId = summary.nativeId || summary.id;
                nav.popOverlay();
                void copyTextToClipboard(nativeId).then((ok) =>
                  onNotify(ok ? '已复制会话 ID' : '复制会话 ID 失败，请检查剪贴板权限')
                );
              }}
            >
              <IconCopy size={18} />
              <span className="popover-row-label">Copy session ID</span>
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-row danger"
              data-testid="menu-delete-btn"
              onClick={() => nav.replaceOverlay('delete-confirm')}
            >
              <IconMenuDelete size={18} />
              <span className="popover-row-label">Delete</span>
            </button>
          </div>
        </div>
      )}

      {/* Conversation Body wrapped with anchored Scroll-to-Bottom FAB (never overlaps QueueBar/Capsules/TaskDrawer!) */}
      <div className="chat-body-wrap">
        <div
          ref={scrollRef}
          className="chat-scroll auto-hide-scroll"
          data-testid="chat-messages"
          style={{ paddingBottom: composerDockHeight + 14 }}
          onTouchStart={cancelSmoothPin}
          onWheel={cancelSmoothPin}
          onPointerDown={cancelSmoothPin}
          onScroll={(e) => {
            const el = e.currentTarget;
            el.classList.add('is-scrolling');
            if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
            scrollIdleTimerRef.current = setTimeout(() => {
              el.classList.remove('is-scrolling');
            }, 700);
            if (el.scrollTop < 44 && detail?.hasMoreBefore && !loadingEarlier) {
              void triggerLoadEarlier();
            }
            const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (smoothPinRef.current) {
              setShowScrollDown(distFromBottom > 240);
              if (distFromBottom <= BOTTOM_PIN_THRESHOLD_PX) {
                smoothPinRef.current = false;
                if (smoothPinTimerRef.current) {
                  clearTimeout(smoothPinTimerRef.current);
                  smoothPinTimerRef.current = null;
                }
                autoScrollTopRef.current = el.scrollTop;
                wasNearBottomRef.current = true;
              } else {
                wasNearBottomRef.current = false;
              }
            } else if (
              autoScrollTopRef.current !== null &&
              Math.abs(el.scrollTop - autoScrollTopRef.current) <= 1
            ) {
              autoScrollTopRef.current = null;
              wasNearBottomRef.current = true;
              setShowScrollDown(false);
            } else {
              autoScrollTopRef.current = null;
              wasNearBottomRef.current = distFromBottom <= BOTTOM_PIN_THRESHOLD_PX;
              setShowScrollDown(distFromBottom > 240);
            }
          }}
        >
        {loading && !detail && (
          <div className="chat-loading-screen-center" data-testid="chat-loading-spinner">
            <span className="chat-loading-ring" aria-label="加载最新对话中" />
          </div>
        )}

        {!loading && !detail && error && (
          <div className="chat-loading-screen-center" data-testid="chat-unavailable">
            <span className="chat-unavailable-text">{error}</span>
            {onRetry && (
              <button
                type="button"
                className="load-earlier-pill"
                data-testid="chat-retry-btn"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        )}

        {detail?.hasMoreBefore && (
          <div className="load-earlier-wrap" data-testid="load-earlier-wrap">
            {loadingEarlier ? (
              <div className="load-earlier-pill loading">
                <DotsMatrixSpinner size={14} />
                <span>正在加载更早对话…</span>
              </div>
            ) : (
              <button
                type="button"
                className="load-earlier-pill"
                onClick={() => void triggerLoadEarlier()}
              >
                向上滑动或点击加载更早消息（还有 {detail.oldestIndex} 条）
              </button>
            )}
          </div>
        )}

        {visibleMessages.length === 0 && detail && !loading && !isRunning && (
          <div className="empty-state">暂无消息，在下方输入内容开始对话</div>
        )}

        {visibleMessages.map((msg, msgIdx) => {
          const isLastMsg = msgIdx === visibleMessages.length - 1;
          const isActiveRunningMsg = Boolean(
            isLastMsg && msg.role === 'assistant' && (msg.pending || (isTurnActive && !isLastAssistantStalePrevTurn))
          );
          const nextMsg = visibleMessages[msgIdx + 1];
          const followedBySteer = Boolean(nextMsg && nextMsg.role === 'user' && nextMsg.steer);
          // Pre-steer segments (split when the user steers mid-turn, including optimistic in-flight
          // steers before the desktop transcript catches up) are not the end of the turn:
          // no Worked for / end time on them from t = 0ms, only the turn's final segment carries them.
          const isTurnFinal = msg.turnFinal !== false && !followedBySteer;
          const liveMsgStartAt = msg.turnStartedAt || detail?.activeTurnStartedAt || msg.timestamp;
          const displayDurMs = isActiveRunningMsg ? 0 : msg.durationMs;
          const turnDur = !isActiveRunningMsg && isTurnFinal ? formatDuration(displayDurMs, false) : '';
          const totalAdded = msg.fileChanges?.reduce((acc, f) => acc + (f.added || 0), 0) || 0;
          const totalRemoved = msg.fileChanges?.reduce((acc, f) => acc + (f.removed || 0), 0) || 0;
          const messageSteps = msg.steps || [];
          const stepById = new Map(messageSteps.map((s) => [s.id, s]));
          const segments = msg.segments && msg.segments.length > 0 ? msg.segments : null;
          const codexWorkSegments =
            segments?.filter(
              (s) =>
                s.role === 'work' &&
                (Boolean(s.text?.trim()) || Boolean(s.stepIds?.length) || Boolean(s.imageIdxs?.length))
            ) || [];
          const codexFinalSegments =
            segments?.filter(
              (s) => s.role === 'final' && (Boolean(s.text?.trim()) || Boolean(s.imageIdxs?.length))
            ) || [];
          const hasCodexSegments = Boolean(segments?.some((s) => Boolean(s.role || s.activity)));
          const isCodexFold = Boolean(
            msg.workedForFold && codexWorkSegments.length > 0 && codexFinalSegments.length > 0
          );
          const codexWorkExpanded = !isCodexFold || isActiveRunningMsg || expandedWorkIds.has(msg.id);
          const segmentsToRender =
            isCodexFold && !codexWorkExpanded ? codexFinalSegments : segments;
          const segmentsHaveText = Boolean(segmentsToRender?.some((s) => Boolean(s.text?.trim())));
          const copyText = getAssistantFinalText(msg);
          const visibleStepsCount = messageSteps.filter(isVisibleActivityStep).length;
          const showNextStepHere =
            pendingQuestion?.source === 'next_step' &&
            msgIdx === lastAssistantIdx &&
            msgIdx === visibleMessages.length - 1 &&
            !isTurnActive;
          const showCompletedFileCard = shouldShowTurnFileChanges(
            followedBySteer ? { ...msg, turnFinal: false } : msg,
            {
              isActiveRunningMsg,
              isTurnActive,
            }
          );
          // Show on any settled assistant message (pre-steer segments included, so their cited outputs
          // are never lost); the currently running message waits until the turn settles.
          const outputDeliverables =
            msg.role === 'assistant' && !isActiveRunningMsg ? msg.deliverables || [] : [];
          const deliverablesExpanded = expandedDeliverableIds.has(msg.id);
          const visibleDeliverables =
            outputDeliverables.length > DELIVERABLES_PAGE && !deliverablesExpanded
              ? outputDeliverables.slice(0, DELIVERABLES_PAGE)
              : outputDeliverables;
          const resolvedUser = resolveUserMessageAttachments(msg);
          const userDisplayContent = resolvedUser.displayContent;
          // An interrupted segment that the bridge already auto-resumed stays silent: only the resumed
          // continuation in the same turn (before the next real user message) suppresses its gap notice.
          const supersededByAutoResume =
            Boolean(msg.interrupted) &&
            (() => {
              for (let j = msgIdx + 1; j < visibleMessages.length; j++) {
                const next = visibleMessages[j];
                if (next.role === 'user') return false;
                if (next.role === 'assistant' && next.autoResumed) return true;
              }
              return false;
            })();
          const userAttachments = msg.role === 'user' ? resolvedUser.attachments : [];
          const userImageAttachments = userAttachments
            .map((att, rawIdx) => ({ att, rawIdx }))
            .filter((x) => x.att.kind === 'image');
          const userVideoAttachments = userAttachments.filter((att) => att.kind === 'video');
          const userFileAttachments = userAttachments.filter((att) => att.kind === 'file');

          return (
            <div key={msg.id} className="msg-block" data-role={msg.role}>
              {msg.role === 'user' ? (
                <div className="msg-user-col">
                  <div className="msg-user-wrap">
                    <div className="msg-user-card">
                      {userAttachments.length > 0 && (
                        <HorizontalMediaStrip
                          stripClassName="composer-attachments-strip msg-attachments-strip"
                          testId={`msg-attachments-${msg.id}`}
                          itemCount={userAttachments.length}
                        >
                          {userImageAttachments.map(({ att, rawIdx }, idx) => {
                            const thumbSrc = att.dataUrl || att.thumbUrl || att.fullUrl;
                            return thumbSrc ? (
                              <button
                                key={`img-${rawIdx}`}
                                type="button"
                                className="composer-thumb msg-attachments-thumb"
                                data-testid={`msg-img-${msg.id}-${rawIdx}`}
                                aria-label={`${att.name || '图片'}，第 ${idx + 1}/${userImageAttachments.length} 张`}
                                onClick={() => nav.pushOverlay(`lightbox:${msg.id}:${rawIdx}`)}
                              >
                                <MediaThumbImg
                                  src={thumbSrc}
                                  alt={att.name || 'attachment'}
                                />
                                <span className="thumb-index-badge" data-testid="msg-thumb-index-badge">
                                  {idx + 1}/{userImageAttachments.length}
                                </span>
                              </button>
                            ) : (
                              <span key={`img-${rawIdx}`} className="msg-img-placeholder">
                                <IconImage size={14} />
                                <span>{att.name || '图片附件'}</span>
                              </span>
                            );
                          })}
                          {userVideoAttachments.map((att, idx) => {
                            const posterSrc = att.dataUrl || att.thumbUrl;
                            const meta = [formatBytes(att.sizeBytes), formatVideoDuration(att.durationSec)]
                              .filter(Boolean)
                              .join(' · ');
                            return (
                              <div
                                key={`video-${idx}`}
                                className="composer-file-chip video msg-attachments-video"
                                data-testid={`msg-video-${msg.id}-${idx}`}
                              >
                                {posterSrc ? (
                                  <div className="composer-video-poster">
                                    <MediaThumbImg src={posterSrc} alt={att.name || '视频'} />
                                    <span className="video-play-badge">▶</span>
                                  </div>
                                ) : (
                                  <IconFile size={16} />
                                )}
                                <div className="composer-file-meta">
                                  <span className="composer-file-name">{att.name || '视频'}</span>
                                  <span className="composer-file-size">{meta || '视频'}</span>
                                </div>
                              </div>
                            );
                          })}
                          {userFileAttachments.map((att, idx) => {
                            const displayName = att.name || basenameFromPath(att.sourcePath) || '文件';
                            const subLabel = formatBytes(att.sizeBytes) || resolveFileIconMeta(displayName).label;
                            const badgeText = `${idx + 1}/${userFileAttachments.length}`;
                            const inner = (
                              <>
                                <FileTypeIcon name={displayName} size={26} className="msg-file-icon" />
                                <div className="msg-file-meta">
                                  <span className="msg-file-name">{displayName}</span>
                                  <span className="msg-file-sub">{subLabel}</span>
                                </div>
                                <span className="thumb-index-badge" data-testid="msg-file-index-badge">
                                  {badgeText}
                                </span>
                              </>
                            );
                            return att.sourcePath ? (
                              <button
                                key={`file-${idx}`}
                                type="button"
                                className="msg-attachments-file is-clickable"
                                data-testid={`msg-file-${msg.id}-${idx}`}
                                aria-label={`${displayName}，第 ${badgeText} 个文件`}
                                onClick={() => openFilePathOrCopy(att.sourcePath!)}
                              >
                                {inner}
                              </button>
                            ) : (
                              <div
                                key={`file-${idx}`}
                                className="msg-attachments-file"
                                data-testid={`msg-file-${msg.id}-${idx}`}
                                aria-label={`${displayName}，第 ${badgeText} 个文件`}
                              >
                                {inner}
                              </div>
                            );
                          })}
                        </HorizontalMediaStrip>
                      )}
                      {userDisplayContent && <CollapsibleUserText text={userDisplayContent} msgId={msg.id} />}
                    </div>
                  </div>
                  <div className="msg-user-meta" data-testid="user-msg-time">
                    <span>{formatExactTime(msg.timestamp)}</span>
                    {userDisplayContent && (
                      <button
                        type="button"
                        className="msg-action-btn"
                        data-testid={`copy-user-msg-${msg.id}`}
                        aria-label="复制我的消息"
                        onClick={() => void handleCopyText({ ...msg, content: userDisplayContent })}
                      >
                        <IconCopy size={14} />
                      </button>
                    )}
                    {userDisplayContent && !isPendingCreate && !msg.id.startsWith('opt-') && !msg.steer && !msg.editDisabledReason && editAllowedNow && !/^(cc-answer-|agy-answer-)/.test(msg.id) && (
                      <button
                        type="button"
                        className="msg-action-btn"
                        aria-label="编辑消息"
                        title="编辑消息"
                        data-testid={`edit-user-msg-${msg.id}`}
                        disabled={sending || answerSubmitting}
                        onClick={() => startEditingMessage({ ...msg, content: userDisplayContent })}
                      >
                        <IconEdit size={14} />
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="msg-assistant">
                  {/* Native PWA style (Items 10 & 11): finished turns fold steps behind clickable "Worked for Xm Ys >", zero yellow error strip */}
                  {!isActiveRunningMsg ? (
                    isCodexFold ? (
                      <button
                        type="button"
                        className="turn-worked-btn codex-worked-btn"
                        data-testid={`codex-worked-btn-${msg.id}`}
                        aria-expanded={codexWorkExpanded}
                        onClick={() =>
                          setExpandedWorkIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(msg.id)) next.delete(msg.id);
                            else next.add(msg.id);
                            return next;
                          })
                        }
                      >
                        <span>
                          {isTurnFinal && turnDur
                            ? `Worked for ${turnDur}`
                            : visibleStepsCount > 0
                              ? `${visibleStepsCount} steps`
                              : 'Worked'}
                        </span>
                        <IconChevron dir={codexWorkExpanded ? 'down' : 'right'} size={13} />
                      </button>
                    ) : hasCodexSegments ? (
                      // Explicit-phase Codex messages rendered inline without a fold (pre-steer / interrupted /
                      // final-only): show a plain duration label instead of a second drawer button.
                      isTurnFinal && turnDur ? (
                        <div className="turn-worked-label">Worked for {turnDur}</div>
                      ) : null
                    ) : visibleStepsCount > 0 ? (
                      <button
                        type="button"
                        className="turn-worked-btn"
                        data-testid={`turn-activity-btn-${msg.id}`}
                        onClick={() => nav.pushOverlay(`turn-activity:${msg.id}`)}
                      >
                        <span>
                          {isTurnFinal && turnDur ? `Worked for ${turnDur}` : `${visibleStepsCount} steps`}
                        </span>
                        <IconChevron dir="right" size={13} />
                      </button>
                    ) : isTurnFinal && turnDur ? (
                      <div className="turn-worked-label">Worked for {turnDur}</div>
                    ) : null
                  ) : isTurnFinal && !isCancelling ? (
                    <div className="turn-worked-label" data-testid="live-worked-timer">
                      <LiveWorkedLabel startAt={liveMsgStartAt} />
                    </div>
                  ) : null}

                  {segmentsToRender ? (
                    <>
                      {segmentsToRender.map((seg, segIdx) => {
                        const segSteps = (seg.stepIds || [])
                          .map((sid) => stepById.get(sid))
                          .filter((s): s is ExecutionStep => Boolean(s));
                        // Codex desktop-style work groups: tool summary strip → inline rows → drawer detail;
                        // viewed-image gallery strip → thumbnail grid → lightbox.
                        if (seg.activity === 'tools' || seg.activity === 'images') {
                          return (
                            <div
                              key={`${msg.id}-seg-${segIdx}`}
                              className="msg-segment codex-work-segment"
                              data-testid={`msg-segment-${segIdx}`}
                            >
                              <CodexWorkGroup
                                msgId={msg.id}
                                segIdx={segIdx}
                                activity={seg.activity}
                                steps={segSteps}
                                onOpenSteps={(segIndex, stepId) =>
                                  nav.pushOverlay(
                                    `turn-activity-step:${encodeURIComponent(msg.id)}:${segIndex}:${encodeURIComponent(stepId)}`
                                  )
                                }
                                onOpenImage={(stepId, attIdx) =>
                                  nav.pushOverlay(
                                    `lightbox:step:${encodeURIComponent(msg.id)}:${encodeURIComponent(stepId)}:${attIdx}`
                                  )
                                }
                              />
                            </div>
                          );
                        }
                        // Codex inline message images (final answer markdown images): reuse the shared
                        // thumbnail strip + 1/N badge + lightbox gallery instead of a file pill. The badge
                        // and gallery counts follow the currently visible set (collapsed fold hides work images).
                        if (seg.imageIdxs && seg.imageIdxs.length > 0) {
                          const visibleImages = collectVisibleMessageImages(msg, {
                            workExpanded: codexWorkExpanded,
                          });
                          const byRawIdx = new Map(visibleImages.map((entry) => [entry.rawIdx, entry]));
                          const segThumbs = seg.imageIdxs
                            .map((rawIdx) => byRawIdx.get(rawIdx))
                            .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
                          if (segThumbs.length > 0) {
                            return (
                              <div
                                key={`${msg.id}-seg-${segIdx}`}
                                className="msg-segment codex-message-images-segment"
                                data-testid={`msg-segment-${segIdx}`}
                              >
                                <HorizontalMediaStrip
                                  stripClassName="composer-attachments-strip msg-attachments-strip msg-tool-attachments-strip"
                                  testId={`msg-inline-images-${msg.id}-${segIdx}`}
                                  itemCount={segThumbs.length}
                                >
                                  {segThumbs.map((entry) => (
                                    <button
                                      key={`${entry.rawIdx}-${entry.pos}`}
                                      type="button"
                                      className="composer-thumb msg-attachments-thumb"
                                      data-testid={`msg-inline-img-${msg.id}-${entry.rawIdx}`}
                                      aria-label={`${entry.att.name || '图片'}，第 ${entry.pos}/${entry.total} 张`}
                                      onClick={() => nav.pushOverlay(`lightbox:${msg.id}:${entry.rawIdx}`)}
                                    >
                                      <MediaThumbImg
                                        src={entry.thumbSrc}
                                        alt={entry.att.name || 'image'}
                                        referrerPolicy="no-referrer"
                                      />
                                      {entry.total > 1 && (
                                        <span className="thumb-index-badge">
                                          {entry.pos}/{entry.total}
                                        </span>
                                      )}
                                    </button>
                                  ))}
                                </HorizontalMediaStrip>
                              </div>
                            );
                          }
                        }
                        const stripSteps = isActiveRunningMsg
                          ? segSteps.filter((s) => s.status !== 'running')
                          : segSteps;
                        const strip = summarizeActivitySteps(stripSteps);
                        const segImages = collectStepImageAttachments(segSteps);
                        if (!seg.text && !strip.text && segImages.length === 0) return null;
                        return (
                          <div
                            key={`${msg.id}-seg-${segIdx}`}
                            className="msg-segment"
                            data-testid={`msg-segment-${segIdx}`}
                          >
                            {seg.text ? (
                              <MarkdownBody
                                text={seg.text}
                                onOpenLink={handleOpenLink}
                                onOpenFilePath={openFilePathOrCopy}
                                selectable
                              />
                            ) : null}
                            {strip.text ? (
                              <button
                                type="button"
                                className="tool-activity-strip"
                                data-testid={`tool-activity-strip-${msg.id}-${segIdx}`}
                                onClick={() => nav.pushOverlay(`turn-activity-seg:${msg.id}:${segIdx}`)}
                              >
                                <span className="tool-activity-strip-text">{strip.text}</span>
                                <IconChevron dir="right" size={13} />
                              </button>
                            ) : null}
                            {segImages.length > 0 && (
                              <HorizontalMediaStrip
                                stripClassName="composer-attachments-strip msg-attachments-strip msg-tool-attachments-strip"
                                testId={`msg-tool-attachments-${msg.id}-${segIdx}`}
                                itemCount={segImages.length}
                              >
                                {segImages.map((entry, imgIdx) => (
                                  <button
                                    key={`${entry.stepId}-${entry.attIdx}-${imgIdx}`}
                                    type="button"
                                    className="composer-thumb msg-attachments-thumb"
                                    data-testid={`msg-step-img-${msg.id}-${entry.stepId}-${entry.attIdx}`}
                                    aria-label={`${entry.name || '图片'}，第 ${imgIdx + 1}/${segImages.length} 张`}
                                    onClick={() =>
                                      nav.pushOverlay(
                                        `lightbox:step:${encodeURIComponent(msg.id)}:${encodeURIComponent(entry.stepId)}:${entry.attIdx}`
                                      )
                                    }
                                  >
                                    <MediaThumbImg
                                      src={entry.thumbSrc}
                                      alt={entry.name || 'tool image'}
                                    />
                                    {segImages.length > 1 && (
                                      <span className="thumb-index-badge">
                                        {imgIdx + 1}/{segImages.length}
                                      </span>
                                    )}
                                  </button>
                                ))}
                              </HorizontalMediaStrip>
                            )}
                          </div>
                        );
                      })}
                      {!segmentsHaveText && !hasCodexSegments && msg.content ? (
                        <MarkdownBody
                          text={msg.content}
                          onOpenLink={handleOpenLink}
                          onOpenFilePath={openFilePathOrCopy}
                          selectable
                        />
                      ) : null}
                    </>
                  ) : msg.content ? (
                    <MarkdownBody
                      text={msg.content}
                      onOpenLink={handleOpenLink}
                      onOpenFilePath={openFilePathOrCopy}
                      selectable
                    />
                  ) : null}

                  {/* Live Inline Status Row directly inside the conversation stream while running or stopping! */}
                  {isActiveRunningMsg &&
                    (isCancelling && !hasLiveActivitySteps ? (
                      <div
                        className="inline-live-status-row is-pending-send is-stopping"
                        data-testid="inline-live-status"
                      >
                        <DotsMatrixSpinner size={14} />
                        <span className="inline-live-status-text">{liveActivityText}</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`inline-live-status-row${isCancelling ? ' is-stopping' : ''}`}
                        data-testid="inline-live-status"
                        onClick={() => nav.pushOverlay(`turn-activity:${msg.id}`)}
                      >
                        <DotsMatrixSpinner size={14} />
                        <span className="inline-live-status-text">{liveActivityText}</span>
                        <IconChevron dir="right" size={14} />
                      </button>
                    ))}

                  {/* Output / deliverable file cards collected at the end of the reply (Codex Desktop style) */}
                  {outputDeliverables.length > 0 && (
                    <div
                      className="output-files-card message-deliverables-card"
                      data-testid={`msg-deliverables-${msg.id}`}
                    >
                      {visibleDeliverables.map((file, dIdx) => {
                        const dir = formatShortDirPath(file.path);
                        const sizeLabel =
                          typeof file.sizeBytes === 'number' && file.sizeBytes > 0
                            ? formatBytes(file.sizeBytes)
                            : '';
                        return (
                          <button
                            key={`${file.path}-${dIdx}`}
                            type="button"
                            className="output-file-row"
                            data-testid={`msg-deliverable-${msg.id}-${dIdx}`}
                            title={file.path}
                            onClick={() => openFilePathOrCopy(file.path)}
                          >
                            <FileTypeBadge name={file.name} />
                            <div className="output-file-main">
                              <span className="output-file-name">{file.name}</span>
                              <span className="output-file-sub">
                                {[dir || file.path, sizeLabel].filter(Boolean).join(' · ')}
                              </span>
                            </div>
                            <IconChevron dir="right" size={14} />
                          </button>
                        );
                      })}
                      {outputDeliverables.length > DELIVERABLES_PAGE && !deliverablesExpanded && (
                        <button
                          type="button"
                          className="output-file-row message-deliverables-more"
                          data-testid={`msg-deliverables-more-${msg.id}`}
                          onClick={() =>
                            setExpandedDeliverableIds((prev) => {
                              const next = new Set(prev);
                              next.add(msg.id);
                              return next;
                            })
                          }
                        >
                          Show all {outputDeliverables.length} files
                        </button>
                      )}
                    </div>
                  )}

                  {/* Single-Line File Changes Card (ONLY after turn finishes) → opens Review Changes drawer */}
                  {showCompletedFileCard && msg.fileChanges && (
                    <div className="file-changes-card" data-testid={`file-changes-${msg.id}`}>
                      <button
                        type="button"
                        className="file-changes-toggle"
                        onClick={() => nav.pushOverlay(`file-changes:${encodeURIComponent(msg.id)}`)}
                      >
                        <span className="file-changes-icon-box" aria-hidden="true">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="16 18 22 12 16 6" />
                            <polyline points="8 6 2 12 8 18" />
                          </svg>
                        </span>
                        <div className="file-changes-meta">
                          <span className="file-changes-title">
                            {msg.fileChanges.length} {msg.fileChanges.length === 1 ? 'file' : 'files'} changed
                          </span>
                          <span className="diff-stat-pair">
                            {totalAdded > 0 && <span className="diff-add">+{totalAdded}</span>}
                            {totalRemoved > 0 && <span className="diff-del">-{totalRemoved}</span>}
                          </span>
                        </div>
                        <span className="file-changes-chevron">
                          <IconChevron dir="right" size={14} />
                        </span>
                      </button>
                    </div>
                  )}

                  {msg.error && <div className="msg-error-text">{msg.error}</div>}

                  {msg.interrupted &&
                    !supersededByAutoResume &&
                    !autoResumePending &&
                    renderInterruptNotice(
                      msg.interruptReason,
                      'interrupt-notice-card',
                      msgIdx === visibleMessages.length - 1
                    )}

                  {msg.limitAlert && (
                    <div className="limit-alert-card" data-testid="limit-alert-card">
                      <span className="limit-alert-icon">
                        <IconHistoryClock size={18} />
                      </span>
                      <div className="limit-alert-body">
                        <div className="limit-alert-text">{msg.limitAlert.message}</div>
                        {msg.limitAlert.resetTime && (
                          <div className="limit-alert-reset">
                            {formatResetAbsoluteTime(msg.limitAlert.resetTime)}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* End-of-turn next-step question card sits between Files changed and the final time/copy bar */}
                  {showNextStepHere && pendingQuestion && (
                    <div className="next-step-block next-step-inline" data-testid="next-step-block">
                      <QuestionCard
                        key={pendingQuestion.id}
                        pending={pendingQuestion}
                        submitting={answerSubmitting}
                        error={answerError}
                        onSubmit={submitPendingQuestion}
                      />
                    </div>
                  )}

                  {!isActiveRunningMsg && !msg.pending && (isTurnFinal || copyText) && (
                    <div className="msg-meta-bar" data-testid="assistant-msg-time">
                      {copyText && (
                        <button
                          type="button"
                          className="msg-action-btn"
                          data-testid={`copy-assistant-msg-${msg.id}`}
                          aria-label="复制"
                          onClick={() => void handleCopyText({ ...msg, content: copyText })}
                        >
                          <IconCopy size={15} />
                        </button>
                      )}
                      {isTurnFinal && <span>{formatExactTime(msg.timestamp)}</span>}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Immediate honest upload/send status for an existing chat while images finish uploading */}
        {pendingSendState && !pendingCreateState && (() => {
          const pMsg = pendingSendState.userMsg;
          const resolvedPending = resolveUserMessageAttachments(pMsg);
          const pAtts = resolvedPending.attachments;
          const pImgs = pAtts.filter((a) => a.kind === 'image');
          const pVids = pAtts.filter((a) => a.kind === 'video');
          const pFiles = pAtts.filter((a) => a.kind === 'file');
          const pText = resolvedPending.displayContent;
          return (
            <>
              <div className="msg-block" data-role="user" data-testid="pending-send-user-msg">
                <div className="msg-user-col">
                  <div className="msg-user-wrap">
                    <div className="msg-user-card">
                      {pAtts.length > 0 && (
                        <HorizontalMediaStrip
                          stripClassName="composer-attachments-strip msg-attachments-strip"
                          testId="pending-send-attachments"
                          itemCount={pAtts.length}
                        >
                          {pImgs.map((att, idx) => (
                            <button
                              key={`pimg-${idx}`}
                              type="button"
                              className="composer-thumb msg-attachments-thumb"
                              aria-label={`${att.name || '图片'}，第 ${idx + 1}/${pImgs.length} 张`}
                              onClick={() => att.dataUrl && nav.pushOverlay(`lightbox:pending-send:${idx}`)}
                            >
                              {att.dataUrl && <img src={att.dataUrl} alt={att.name || 'attachment'} />}
                              <span className="thumb-index-badge">
                                {idx + 1}/{pImgs.length}
                              </span>
                            </button>
                          ))}
                          {pVids.map((att, idx) => (
                            <div key={`pvid-${idx}`} className="composer-file-chip video msg-attachments-video">
                              {att.dataUrl ? (
                                <div className="composer-video-poster">
                                  <img src={att.dataUrl} alt={att.name || '视频'} />
                                  <span className="video-play-badge">▶</span>
                                </div>
                              ) : (
                                <IconFile size={16} />
                              )}
                              <div className="composer-file-meta">
                                <span className="composer-file-name">{att.name || '视频'}</span>
                                <span className="composer-file-size">视频</span>
                              </div>
                            </div>
                          ))}
                          {pFiles.map((att, idx) => {
                            const displayName = att.name || basenameFromPath(att.sourcePath) || '文件';
                            const subLabel = formatBytes(att.sizeBytes) || resolveFileIconMeta(displayName).label;
                            return (
                              <div key={`pfile-${idx}`} className="msg-attachments-file">
                                <FileTypeIcon name={displayName} size={26} className="msg-file-icon" />
                                <div className="msg-file-meta">
                                  <span className="msg-file-name">{displayName}</span>
                                  <span className="msg-file-sub">{subLabel}</span>
                                </div>
                                <span className="thumb-index-badge">
                                  {idx + 1}/{pFiles.length}
                                </span>
                              </div>
                            );
                          })}
                        </HorizontalMediaStrip>
                      )}
                      {pText && <CollapsibleUserText text={pText} msgId={pMsg.id} />}
                    </div>
                  </div>
                </div>
              </div>
              <div className="msg-block" data-role="assistant" data-testid="pending-send-block">
                <div className="msg-assistant">
                  <div className="inline-live-status-row is-pending-send" data-testid="pending-send-status">
                    <DotsMatrixSpinner size={14} />
                    <span className="inline-live-status-text">{pendingSendState.label}</span>
                  </div>
                </div>
              </div>
            </>
          );
        })()}

        {/* Immediate honest upload/send status for a brand-new conversation (no fake Worked for timer!) */}
        {pendingCreateState && (
          <div className="msg-block" data-role="assistant" data-testid="pending-create-block">
            <div className="msg-assistant">
              {pendingCreateState.phase === 'error' ? (
                <div className="pending-create-error-card" data-testid="pending-create-error">
                  <div className="pending-create-error-title">
                    <IconWarningTriangle size={15} />
                    <span>创建会话失败</span>
                  </div>
                  {pendingCreateState.error && (
                    <div className="pending-create-error-msg">{pendingCreateState.error}</div>
                  )}
                  <div className="pending-create-error-actions">
                    <button
                      type="button"
                      className="pending-create-btn primary"
                      data-testid="pending-create-retry-btn"
                      onClick={pendingCreateState.onRetry}
                    >
                      重试发送
                    </button>
                    <button
                      type="button"
                      className="pending-create-btn"
                      data-testid="pending-create-edit-btn"
                      onClick={pendingCreateState.onBackToEdit}
                    >
                      返回编辑
                    </button>
                  </div>
                </div>
              ) : (
                <div className="inline-live-status-row is-pending-send" data-testid="pending-send-status">
                  <DotsMatrixSpinner size={14} />
                  <span className="inline-live-status-text">{pendingCreateState.label}</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Live inline execution row right after latest user message before assistant bubble arrives! */}
        {needsStandaloneRunningBlock && !pendingCreateState && (
          <div className="msg-block" data-role="assistant">
            <div className="msg-assistant">
              {!isCancelling && (
                <div className="turn-worked-label" data-testid="live-worked-timer">
                  <LiveWorkedLabel startAt={liveTurnStartAt} />
                </div>
              )}
              {isCancelling && !hasLiveActivitySteps ? (
                <div
                  className="inline-live-status-row is-pending-send is-stopping"
                  data-testid="inline-live-status"
                >
                  <DotsMatrixSpinner size={14} />
                  <span className="inline-live-status-text">{liveActivityText}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className={`inline-live-status-row${isCancelling ? ' is-stopping' : ''}`}
                  data-testid="inline-live-status"
                  onClick={() => nav.pushOverlay('turn-activity:live')}
                >
                  <DotsMatrixSpinner size={14} />
                  <span className="inline-live-status-text">{liveActivityText}</span>
                  <IconChevron dir="right" size={14} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Standalone Usage/Quota Limit Interruption Notice if not already attached to a message (#20) */}
        {detail?.limitAlert &&
          !visibleMessages.some((m) => m.limitAlert?.message === detail.limitAlert?.message) && (
            <div className="msg-block" data-role="assistant">
              <div className="limit-alert-card" data-testid="limit-alert-card">
                <span className="limit-alert-icon">
                  <IconHistoryClock size={18} />
                </span>
                <div className="limit-alert-body">
                  <div className="limit-alert-text">{detail.limitAlert.message}</div>
                  {detail.limitAlert.resetTime && (
                    <div className="limit-alert-reset">
                      {formatResetAbsoluteTime(detail.limitAlert.resetTime)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

        {/* Standalone interrupted-turn notice when the interruption is not attached to a message yet */}
        {detail?.summary.interrupted &&
          !autoResumePending &&
          !visibleMessages.some((m) => m.interrupted) &&
          !lastAssistantIsAutoResumedTail &&
          renderInterruptNotice(detail.summary.interruptReason, 'interrupt-notice-standalone', true)}

        {/* Claude end-of-turn next-step box lives at the end of the turn (inline after the last assistant message's Files card when present) */}
        {pendingQuestion && pendingQuestion.source === 'next_step' && lastAssistantIdx < 0 && (
            <div className="msg-block next-step-block" data-testid="next-step-block">
              <QuestionCard
                key={pendingQuestion.id}
                pending={pendingQuestion}
                submitting={answerSubmitting}
                error={answerError}
                onSubmit={submitPendingQuestion}
              />
            </div>
          )}
        </div>

        {/* Floating Scroll-to-Bottom Button anchored right above floating composer dock (or expanded Steps panel) */}
        {showScrollDown && !(loading && !detail) && (
          <button
            type="button"
            className={`scroll-bottom-fab ${taskExpanded && taskDrawerMounted ? 'is-task-open' : taskDrawerMounted ? 'is-task-closing' : ''}`}
            style={{
              bottom: composerDockHeight + 12,
              marginBottom: taskExpanded && taskDrawerMounted ? taskDrawerExtraHeight : 0,
            }}
            aria-label="滚动到底部"
            onClick={() => {
              const el = scrollRef.current;
              if (!el) return;
              wasNearBottomRef.current = false;
              autoScrollTopRef.current = null;
              smoothPinRef.current = true;
              if (smoothPinTimerRef.current) clearTimeout(smoothPinTimerRef.current);
              el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
              smoothPinTimerRef.current = setTimeout(() => {
                smoothPinTimerRef.current = null;
                if (!smoothPinRef.current) return;
                smoothPinRef.current = false;
                wasNearBottomRef.current = true;
                if (scrollRef.current) scrollToBottom(scrollRef.current);
              }, 480);
            }}
          >
            <IconArrowDown size={17} />
          </button>
        )}

      {/* Floating Dock Stack — Hidden until session detail finishes loading (Item 2!) */}
      {detail && (
      <div ref={composerDockRef} className="composer-dock floating-chat-dock">
        {pendingQuestion && pendingQuestion.source !== 'next_step' && (
          <QuestionCard
            key={pendingQuestion.id}
            pending={pendingQuestion}
            submitting={answerSubmitting}
            error={answerError}
            onSubmit={submitPendingQuestion}
          />
        )}
        {!pendingQuestion && !isRunning && (needsInput || summary?.status === 'waiting') && (
          <div className="needs-input-banner" data-testid="needs-input-banner">
            <span className="needs-input-dot" />
            <div className="needs-input-body">
              <div className="needs-input-title">
                {needsInput?.title || '等待你的回复或批准'}
              </div>
              {needsInput?.detail && (
                <div className="needs-input-sub">{needsInput.detail}</div>
              )}
            </div>
          </div>
        )}

        {/* Running Subagents Capsule (sits ABOVE queued messages) */}
        {runningSubagents.length > 0 && (
          <button
            type="button"
            className="dock-capsule-pill subagent-capsule"
            data-testid="running-subagents-capsule"
            onClick={() => nav.pushOverlay('subagents')}
          >
            <DotsMatrixSpinner size={13} />
            <span className="dock-capsule-bold">
              {runningSubagents.length} {runningSubagents.length === 1 ? 'subagent' : 'subagents'} running
            </span>
            <span className="dock-capsule-dot">·</span>
            <span className="dock-capsule-sub">{runningSubagents[0].role}</span>
            <IconChevron dir="right" size={14} />
          </button>
        )}

        {/* Running Background Tasks Capsule (sits ABOVE queued messages) */}
        {runningBgTasks.length > 0 && (
          <button
            type="button"
            className="dock-capsule-pill bg-task-capsule"
            data-testid="running-bg-tasks-capsule"
            onClick={() => nav.pushOverlay('background-tasks')}
          >
            <DotsMatrixSpinner size={13} />
            <span className="dock-capsule-bold">
              {runningBgTasks.length} {runningBgTasks.length === 1 ? 'background task' : 'background tasks'} running
            </span>
            <span className="dock-capsule-dot">·</span>
            <span className="dock-capsule-sub">{runningBgTasks[0].title}</span>
            <IconChevron dir="right" size={14} />
          </button>
        )}

        {/* Queued messages sit directly above the composer box (first layer above composer) */}
        <QueueBar
          items={visibleQueue}
          bridgeOnline={bridgeOnline}
          sending={sending}
          onPreviewItem={(item) => nav.pushOverlay(`queue-preview:${item.id}`)}
          onSendNow={(item) => void handleSendQueuedNow(item)}
          onEditInComposer={handleEditQueuedInComposer}
          onRemoveItem={(qid) => {
            removeQueued(qid);
            onNotify('已取消排队消息');
          }}
          onReorder={(fromIdx, toIdx) => {
            // Reordering should NEVER trigger an accidental auto-send of a queued item
            pendingAutoDispatchRef.current = false;
            const fromId = visibleQueue[fromIdx]?.id;
            const toId = visibleQueue[toIdx]?.id;
            if (!fromId || !toId) return;
            const fullFrom = queue.findIndex((q) => q.id === fromId);
            const fullTo = queue.findIndex((q) => q.id === toId);
            if (fullFrom >= 0 && fullTo >= 0) reorderQueued(fullFrom, fullTo);
          }}
          onDragStateChange={handleQueueDragStateChange}
        />

        {sendError && (
          <div className="send-error-row">
            <span>{sendError}</span>
            <button type="button" style={{ color: 'var(--text)', fontWeight: 600 }} onClick={() => void handleSend()}>
              重试
            </button>
          </div>
        )}

        <div className={`composer-shell ${showTaskCard ? 'has-tasks' : ''} ${taskDrawerMounted ? 'tasks-open' : ''}`}>
          {/* Item 10: Floating upward drawer with smooth open AND retract animation (no opacity fade, no scroll-blocking backdrop!) */}
          {showTaskCard && taskPlan && taskDrawerMounted && (
            <div
              ref={taskFloatClipRef}
              className={`task-drawer-float-clip ${taskDrawerClosing ? 'is-closing' : 'is-open'}`}
              data-testid="task-plan-float-clip"
            >
              <div
                ref={taskFloatPanelRef}
                className={`task-drawer-float-panel ${taskDrawerClosing ? 'is-closing' : 'is-open'}`}
                data-testid="task-plan-float-panel"
              >
                <button
                  type="button"
                  className="task-drawer-header"
                  onClick={() => setTaskExpanded(false)}
                  aria-expanded={true}
                >
                  <span className="task-drawer-icon">
                    <TaskProgressIcon done={doneStepsCount} total={taskPlan.length} mode={taskProgressMode} size={17} />
                  </span>
                  <span className="task-drawer-title">{taskDrawerHeadline}</span>
                  <span className="task-drawer-count">
                    {doneStepsCount}/{taskPlan.length}
                  </span>
                  <IconChevron dir="down" size={14} />
                </button>
                <div className="task-drawer-list">
                  {taskPlan.map((step, idx) => (
                    <div key={`${step.title}-${idx}`} className={`task-step-row ${step.status}`}>
                      <span className="task-step-icon">
                        {step.status === 'done' ? (
                          <IconCircleCheck size={17} bold />
                        ) : step.status === 'in_progress' && isRunning ? (
                          <DotsMatrixSpinner size={16} />
                        ) : step.status === 'failed' ? (
                          <IconWarningTriangle size={14} />
                        ) : (
                          <IconCircleEmpty size={17} bold />
                        )}
                      </span>
                      <span className="task-step-label">{step.title}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {showTaskCard && taskPlan && (
            <div className={`task-drawer ${taskExpanded ? 'expanded' : ''}`} data-testid="task-plan-drawer">
              <button
                type="button"
                className="task-drawer-header"
                onClick={() => setTaskExpanded((v) => !v)}
                aria-expanded={taskExpanded}
              >
                <span className="task-drawer-icon">
                  <TaskProgressIcon done={doneStepsCount} total={taskPlan.length} mode={taskProgressMode} size={17} />
                </span>
                <span className="task-drawer-title">{taskDrawerHeadline}</span>
                <span className="task-drawer-count">
                  {doneStepsCount}/{taskPlan.length}
                </span>
                <IconChevron dir={taskExpanded ? 'down' : 'up'} size={14} />
              </button>
            </div>
          )}

          <div className="composer-card">
            {editingMsg && (
              <div className="composer-edit-banner" data-testid="composer-edit-banner">
                <span className="composer-edit-banner-left">
                  <IconEdit size={13} />
                  <span>正在编辑消息</span>
                </span>
                <button
                  type="button"
                  className="composer-edit-cancel"
                  data-testid="composer-edit-cancel"
                  onClick={cancelEditingMessage}
                >
                  取消
                </button>
              </div>
            )}
            {(images.length > 0 || pendingFiles.length > 0) && (
              <>
                {hasUploadingAttachments && (() => {
                  const upFiles = pendingFiles.filter((f) => f.uploadStatus === 'uploading');
                  const parts: string[] = [];
                  if (uploadingImageCount > 0) {
                    parts.push(`图片 ${readyImageCount}/${images.length}`);
                  }
                  if (upFiles.length > 0) {
                    const totalBytes = upFiles.reduce((s, f) => s + (f.sizeBytes || 0), 0);
                    const doneBytes = upFiles.reduce(
                      (s, f) => s + Math.round(((f.uploadProgress ?? 0) / 100) * (f.sizeBytes || 0)),
                      0
                    );
                    const avgPct =
                      totalBytes > 0
                        ? Math.min(99, Math.round((doneBytes / totalBytes) * 100))
                        : Math.round(upFiles.reduce((s, f) => s + (f.uploadProgress ?? 0), 0) / upFiles.length);
                    const hasVid = upFiles.some((f) => f.kind === 'video' || (f.mimeType || '').startsWith('video/'));
                    const kindLabel = hasVid ? '视频' : '文件';
                    const sizeSuffix =
                      totalBytes >= 1024 * 1024
                        ? ` (${formatBytes(doneBytes)} / ${formatBytes(totalBytes)})`
                        : '';
                    parts.push(`${kindLabel} ${avgPct}%${sizeSuffix}`);
                  }
                  return (
                    <div className="composer-upload-status" data-testid="composer-img-upload-status">
                      <DotsMatrixSpinner size={12} />
                      <span>正在上传到电脑：{parts.join(' · ')}</span>
                    </div>
                  );
                })()}
                <HorizontalMediaStrip
                  stripClassName="composer-attachments-strip"
                  testId="composer-attachments-strip"
                  itemCount={images.length + pendingFiles.length}
                >
                  {images.map((img, idx) => (
                    <div
                      key={img.id}
                      className={`composer-thumb ${img.uploadStatus === 'error' ? 'error' : ''}`}
                      data-testid="composer-img-thumb"
                    >
                      <img
                        src={img.dataUrl}
                        alt={img.name}
                        onClick={() => nav.pushOverlay(`lightbox:pending:${img.id}`)}
                      />
                      {img.uploadStatus === 'uploading' && (
                        <div className="thumb-uploading-overlay" aria-label="上传中">
                          <span className="thumb-spinner" />
                        </div>
                      )}
                      {img.uploadStatus === 'error' && (
                        <span className="thumb-error-badge" title={img.uploadError || '上传失败，发送时将重试'}>
                          !
                        </span>
                      )}
                      {images.length >= 1 && (
                        <span className="thumb-index-badge" data-testid="thumb-index-badge">
                          {idx + 1}/{images.length}
                        </span>
                      )}
                      <button
                        type="button"
                        className="composer-thumb-del"
                        aria-label="移除图片"
                        onClick={() => {
                          cancelPendingFileUpload(img.id);
                          setImages((prev) => prev.filter((x) => x.id !== img.id));
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {(() => {
                    const nonVideoFiles = pendingFiles.filter(
                      (pf) => !(pf.kind === 'video' || (pf.mimeType || '').startsWith('video/'))
                    );
                    let nonVideoCursor = 0;
                    return pendingFiles.map((f) => {
                      const isVideo = f.kind === 'video' || (f.mimeType || '').startsWith('video/');
                      const nonVideoIdx = isVideo ? -1 : nonVideoCursor++;
                      const dur = formatVideoDuration(f.durationSec);
                      const isUploading = f.uploadStatus === 'uploading';
                      const isErr = f.uploadStatus === 'error';
                      const subText = isUploading
                        ? f.uploadPhase === 'pc'
                          ? `同步到电脑 ${f.uploadProgress ?? 0}%`
                          : `上传至云端 ${f.uploadProgress ?? 0}%`
                        : isErr
                          ? f.uploadError || '上传失败'
                          : [formatBytes(f.sizeBytes), dur, f.desktopPath ? '已传至电脑' : ''].filter(Boolean).join(' · ');
                      return (
                        <div
                          key={f.id}
                          className={`composer-file-chip ${isErr ? 'error' : ''} ${isVideo ? 'video' : ''}`}
                          data-testid="composer-file-chip"
                        >
                          {f.posterDataUrl ? (
                            <div className="composer-video-poster">
                              <img src={f.posterDataUrl} alt={f.name} />
                              <span className="video-play-badge">▶</span>
                            </div>
                          ) : (
                            <FileTypeIcon name={f.name} size={24} className="composer-file-icon" />
                          )}
                          <div className="composer-file-meta">
                            <span className="composer-file-name">{f.name}</span>
                            <span className={`composer-file-size ${isErr ? 'error' : ''}`}>{subText}</span>
                            {isUploading && (
                              <div className="upload-mini-bar">
                                <div
                                  className="upload-mini-fill"
                                  style={{ width: `${Math.max(4, f.uploadProgress ?? 0)}%` }}
                                />
                              </div>
                            )}
                          </div>
                          <div className="composer-file-right">
                            <button
                              type="button"
                              className="composer-file-del"
                              aria-label="移除文件"
                              onClick={() => {
                                cancelPendingFileUpload(f.id);
                                setPendingFiles((prev) => prev.filter((x) => x.id !== f.id));
                              }}
                            >
                              ×
                            </button>
                            {!isVideo && nonVideoFiles.length >= 1 && (
                              <span className="thumb-index-badge is-inline" data-testid="composer-file-index-badge">
                                {nonVideoIdx + 1}/{nonVideoFiles.length}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    });
                  })()}
                </HorizontalMediaStrip>
              </>
            )}

            <textarea
              ref={textareaRef}
              className="composer-textarea"
              data-testid="chat-composer-input"
              enterKeyHint="enter"
              rows={1}
              disabled={isPendingCreate}
              placeholder={
                isPendingCreate
                  ? '正在发送首条消息…'
                  : bridgeOnline
                    ? editingMsg
                      ? '编辑消息后重新发送…'
                      : isTurnActive
                        ? 'Steer or ask'
                        : 'Ask anything, / for commands'
                    : '桌面主机离线（发送后将自动排队，连上后发出）'
              }
              value={draft}
              onFocus={() => {
                if (!scrollRef.current) return;
                const el = scrollRef.current;
                const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
                if (dist <= BOTTOM_PIN_THRESHOLD_PX) {
                  wasNearBottomRef.current = true;
                  requestAnimationFrame(() => {
                    if (scrollRef.current) scrollToBottom(scrollRef.current);
                  });
                  setTimeout(() => {
                    if (scrollRef.current && wasNearBottomRef.current) {
                      scrollToBottom(scrollRef.current);
                    }
                  }, 180);
                }
              }}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                // Plain Enter / mobile 换行 ALWAYS inserts a newline (NEVER auto-sends!)
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="composer-toolbar">
              <div className="composer-toolbar-left">
                <button
                  type="button"
                  className={`composer-plus-btn ${contextPopoverOpen ? 'active' : ''}`}
                  data-testid="composer-plus-btn"
                  aria-label="添加附件或命令"
                  disabled={Boolean(editingMsg)}
                  onClick={() =>
                    contextPopoverOpen ? nav.popOverlay() : nav.pushOverlay('context-menu')
                  }
                >
                  <IconPlus size={19} />
                </button>

                <button
                  type="button"
                  className="model-pill-trigger"
                  data-testid="model-picker-trigger"
                  disabled={!agent}
                  onClick={() => {
                    if (agent) nav.pushOverlay('model');
                  }}
                  aria-label="选择模型"
                >
                  {agent && (
                    <ModelLogo
                      agent={agent}
                      providerIcon={displayProviderIcon}
                      modelName={displayModelName}
                      size={16}
                    />
                  )}
                  <span className="model-trigger-label">
                    <span className="model-trigger-name">{displayModelName}</span>
                    {displayEffort && (
                      <span className="model-trigger-effort">{displayEffort}</span>
                    )}
                  </span>
                </button>

                {agent && permissionModes.length > 0 && (
                  <button
                    type="button"
                    className={`composer-perm-btn risk-${activePermissionMode?.risk || 'medium'}`}
                    data-testid="permission-picker-trigger"
                    aria-label={`权限模式：${activePermissionMode?.label || '默认'}`}
                    title={`权限模式：${activePermissionMode?.label || '默认'}`}
                    onClick={() => nav.pushOverlay('permission')}
                  >
                    <IconShield variant={shieldVariantForRisk(activePermissionMode?.risk)} size={18} />
                  </button>
                )}
              </div>

              <div className="composer-toolbar-right">
                <button
                  type="button"
                  className="composer-icon-btn"
                  data-testid="composer-usage-btn"
                  aria-label="上下文与额度"
                  onClick={() => nav.pushOverlay('usage')}
                >
                  <ProgressRing fraction={ctxFraction} size={18} strokeWidth={2.2} />
                </button>

                {(isRunning || isCancelling) && !hasDraftOrAttachments ? (
                  <button
                    type="button"
                    className={`send-circle-btn ${isCancelling ? 'stopping' : 'stop'}`}
                    data-testid="chat-stop-btn"
                    data-stopping={isCancelling ? 'true' : undefined}
                    disabled={isCancelling}
                    aria-label={isCancelling ? '正在停止' : '停止生成'}
                    onClick={() => {
                      if (isCancelling || stopInFlightRef.current === sessionId) return;
                      const sid = sessionId;
                      stopInFlightRef.current = sid;
                      setStopPendingSessionId(sid);
                      cancelledTurnRef.current = true;
                      suppressRollbackTransitionRef.current = true;
                      pendingAutoDispatchRef.current = false;
                      onCancelTurn().catch((err) => {
                        if (stopInFlightRef.current === sid) stopInFlightRef.current = null;
                        setStopPendingSessionId((prev) => (prev === sid ? null : prev));
                        if (prevQueueSessionIdRef.current === sid) {
                          cancelledTurnRef.current = false;
                          suppressRollbackTransitionRef.current = false;
                        }
                        onNotify(err instanceof Error ? err.message : '停止指令发送失败');
                      });
                    }}
                  >
                    {isCancelling ? <DotsMatrixSpinner size={16} /> : <span className="stop-inner-sq" />}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`send-circle-btn ${sending || canSend ? 'ready' : ''}`}
                    data-testid="chat-send-btn"
                    data-sending={sending ? 'true' : undefined}
                    disabled={!hasDraftOrAttachments || sending || isPendingCreate || answerableToolPending}
                    aria-label={sending ? '发送中' : '发送（长按选择排队发送）'}
                    onPointerDown={handleSendPointerDown}
                    onPointerMove={handleSendPointerMove}
                    onPointerUp={cancelLongPress}
                    onPointerCancel={cancelLongPress}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelLongPress();
                      if (canQueue && !sendModeMenuOpen && !longPressTriggeredRef.current) {
                        openSendModePopover();
                      }
                    }}
                    onClick={() => {
                      if (longPressTriggeredRef.current) {
                        longPressTriggeredRef.current = false;
                        return;
                      }
                      if (hasUploadingFiles) {
                        onNotify('视频或文件正在上传到电脑，请等待完成后发送');
                        return;
                      }
                      void handleSend();
                    }}
                  >
                    {sending ? <DotsMatrixSpinner size={16} /> : <IconArrowUp size={17} />}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      )}
      </div>

      {/* Long-Press Send Mode Popover (直接发送 vs 排队发送) with pointer-aware + lift-stamped ghost-click guard! */}
      {sendModePresence.mounted && (
        <div
          className={`popover-backdrop ${sendModePresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="send-mode-popover"
          onPointerDown={(e) => {
            if (sendModePresence.closing) return;
            if (e.target === e.currentTarget) {
              sendMenuBackdropDownRef.current = true;
            }
          }}
          onClick={(e) => {
            if (sendModePresence.closing) return;
            if (e.target !== e.currentTarget) return;
            const isDeliberateTap = sendMenuBackdropDownRef.current;
            sendMenuBackdropDownRef.current = false;
            if (!isDeliberateTap && Date.now() < sendMenuGhostGuardUntilRef.current) return;
            longPressTriggeredRef.current = false;
            nav.popOverlay();
          }}
        >
          <div className={`floating-popover bottom-right ${sendModePresence.closing ? 'is-closing' : ''}`}>
            <button
              type="button"
              className="popover-row"
              data-testid="send-mode-direct"
              disabled={!canSend}
              onClick={() => {
                nav.popOverlay();
                void handleSend();
              }}
            >
              <IconArrowUp size={16} />
              <div className="popover-row-col">
                <span className="popover-row-label">直接发送</span>
                <span className="popover-row-sub">{isRunning ? '立即发给正在执行的任务' : '立刻发送消息'}</span>
              </div>
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-row"
              data-testid="send-mode-queue"
              disabled={!canQueue}
              onClick={() => {
                nav.popOverlay();
                handleEnqueueCurrentDraft();
              }}
            >
              <IconClock size={16} />
              <div className="popover-row-col">
                <span className="popover-row-label">排队发送</span>
                <span className="popover-row-sub">
                  {isRunning ? '排入任务栏上方，完成后自动发送' : '先加入上方队列，可继续编辑'}
                </span>
              </div>
            </button>
          </div>
        </div>
      )}

      {/* Compact Floating '+' Popover */}
      {contextPopoverPresence.mounted && (
        <div
          className={`popover-backdrop ${contextPopoverPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="context-popover"
          onClick={(e) => {
            if (e.target === e.currentTarget && !contextPopoverPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`floating-popover bottom-left ${contextPopoverPresence.closing ? 'is-closing' : ''}`}>
            <button
              type="button"
              className="popover-row"
              data-testid="ctx-photos-btn"
              onClick={() => {
                photoInputRef.current?.click();
                nav.popOverlay();
              }}
            >
              <IconImage size={17} />
              <span className="popover-row-label">Photos &amp; Videos</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="ctx-camera-btn"
              onClick={() => {
                cameraInputRef.current?.click();
                nav.popOverlay();
              }}
            >
              <IconCamera size={17} />
              <span className="popover-row-label">Camera</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="ctx-files-btn"
              onClick={() => {
                fileInputRef.current?.click();
                nav.popOverlay();
              }}
            >
              <IconFile size={17} />
              <span className="popover-row-label">Files</span>
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-row"
              data-testid="ctx-slash-btn"
              onClick={() => {
                setDraft((prev) => (prev ? `${prev}/` : '/'));
                nav.popOverlay();
                setTimeout(() => textareaRef.current?.focus(), 40);
              }}
            >
              <span className="slash-badge">/</span>
              <span className="popover-row-label">Slash Commands</span>
            </button>
          </div>
        </div>
      )}

      {/* Rename Sheet */}
      <BottomSheet
        open={renameOpen}
        title="Rename Conversation"
        centeredTitle
        testId="rename-sheet"
        onClose={() => nav.popOverlay()}
      >
        <div style={{ padding: '6px 14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input
            className="login-input"
            style={{ marginBottom: 0 }}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            placeholder="输入新的会话标题"
            autoFocus
          />
          <button
            type="button"
            className="primary-btn"
            onClick={() => {
              const trimmed = renameDraft.trim();
              nav.popOverlay();
              if (trimmed) {
                onAnnotate({ title: trimmed }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '重命名失败')
                );
              }
            }}
          >
            保存标题
          </button>
        </div>
      </BottomSheet>

      {/* Native Delete Conversation Modal — 1:1 replica of 05-原生APP删除会话UI复刻参考视频.mp4 */}
      {deleteConfirmPresence.mounted && summary && (
        <div
          className={`modal-backdrop ${deleteConfirmPresence.closing ? 'is-closing' : 'is-open'}`}
          role="dialog"
          aria-modal="true"
          aria-label="Delete Conversation"
          data-testid="delete-confirm-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleteConfirmPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`native-delete-dialog ${deleteConfirmPresence.closing ? 'is-closing' : ''}`}>
            <div className="native-delete-title">Delete Conversation?</div>
            <div className="native-delete-desc">
              “{summary.title}” will be permanently deleted.
            </div>
            <div className="native-delete-actions">
              <button
                type="button"
                className="native-delete-btn cancel"
                onClick={() => nav.popOverlay()}
              >
                Cancel
              </button>
              <button
                type="button"
                className="native-delete-btn danger"
                data-testid="confirm-delete-btn"
                onClick={() => {
                  nav.popOverlay();
                  onDeleteSession().catch((err) =>
                    onNotify(err instanceof Error ? err.message : '删除会话失败')
                  );
                }}
              >
                Delete Conversation
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Open External Link Confirmation Modal */}
      {linkConfirmPresence.mounted && renderedLinkConfirmUrl && (
        <div
          className={`modal-backdrop ${linkConfirmPresence.closing ? 'is-closing' : 'is-open'}`}
          role="dialog"
          aria-modal="true"
          aria-label="打开链接"
          data-testid="link-confirm-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !linkConfirmPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`confirm-dialog ${linkConfirmPresence.closing ? 'is-closing' : ''}`}>
            <div className="confirm-dialog-title">Open link?</div>
            <div className="confirm-dialog-url">{renderedLinkConfirmUrl}</div>
            <div className="confirm-dialog-actions">
              <button type="button" className="confirm-btn" onClick={() => nav.popOverlay()}>
                Cancel
              </button>
              <button
                type="button"
                className="confirm-btn"
                onClick={() => {
                  navigator.clipboard?.writeText(renderedLinkConfirmUrl).catch(() => {});
                  onNotify('已复制链接');
                  nav.popOverlay();
                }}
              >
                Copy link
              </button>
              <a
                href={renderedLinkConfirmUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="confirm-btn primary"
                onClick={() => nav.popOverlay()}
              >
                <IconExternalLink size={14} />
                <span>Open</span>
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Stacked Sheets & Overlays (every single one backed by History stack!) */}
      {agent && (
        <ModelSheet
          open={modelSheetOpen}
          agent={agent}
          models={models}
          selectedModelId={selectedModelId}
          selectedEffort={selectedEffort}
          effortOpen={modelEffortOpen}
          effortGroupKey={modelEffortGroupKey}
          onOpenEffort={(key) => nav.pushOverlay(`model-effort:${encodeURIComponent(key)}`)}
          onCloseEffort={() => nav.popOverlay()}
          onPopOverlays={nav.popOverlays}
          onSelect={(mId, ef) => {
            setSelectedModelId(mId);
            setSelectedEffort(ef);
            saveModelChoice(sessionId, mId, ef);
            onNotify('已切换下次发送模型');
          }}
          onClose={() => nav.popOverlay()}
        />
      )}

      {agent && (
        <PermissionSheet
          open={permissionSheetOpen}
          agent={agent}
          modes={permissionModes}
          selectedModeId={activePermissionMode?.id}
          desktopDefaultModeId={agentCaps?.currentPermissionModeId || agentCaps?.defaultPermissionModeId}
          busy={permBusy}
          onSelect={(mode) => {
            setSelectedPermissionId(mode.id);
            savePermissionChoice(sessionId, mode.id);
            if (bridgeOnline) {
              setPermBusy(true);
              api
                .setPermissionMode({ agent, sessionId, permissionModeId: mode.id })
                .then(() => {
                  onNotify(`权限模式已切换为：${mode.label}`);
                })
                .catch((err) => {
                  onNotify(err instanceof Error ? `已本地选择 ${mode.label}（同步失败：${err.message}）` : `已切换为：${mode.label}`);
                })
                .finally(() => {
                  if (mountedRef.current) setPermBusy(false);
                });
            } else {
              onNotify(`权限模式已选为：${mode.label}（连上后生效）`);
            }
          }}
          onClose={() => nav.popOverlay()}
        />
      )}

      <UsageSheet
        open={usageSheetOpen}
        contextWindow={detail?.contextWindow}
        snapshot={snapshot}
        onClose={() => nav.popOverlay()}
      />

      <TurnActivitySheet
        open={Boolean(activitySheetState)}
        steps={activitySheetState?.steps || []}
        durationMs={activitySheetState?.durationMs}
        liveStatus={activitySheetState?.liveStatus}
        focusStepId={activitySheetState?.focusStepId}
        onCopy={onNotify}
        onOpenFilePath={openFilePathOrCopy}
        loadStepDetail={
          activitySheetState?.messageId
            ? (step) =>
                api.getStepDetail(sessionId, activitySheetState.messageId!, step.id, {
                  kind: step.kind,
                  detailPrefix: step.detail?.slice(0, 160),
                })
            : undefined
        }
        detailScope={activitySheetState?.messageId ? `${sessionId}:${activitySheetState.messageId}` : undefined}
        onClose={() => nav.popOverlay()}
      />

      <FilesSheet
        open={filesSheetOpen}
        files={conversationFiles}
        onSelectFile={(idx) => nav.pushOverlay(`file-diff:idx:${idx}`)}
        onClose={() => nav.popOverlay()}
      />

      <FilesSheet
        open={Boolean(messageFilesId) && activeMessageFiles.length > 0}
        files={activeMessageFiles}
        onSelectFile={(idx) => nav.pushOverlay(`file-diff:msg:${messageFilesId}:${idx}`)}
        onClose={() => nav.popOverlay()}
      />

      <OutputFilesSheet
        open={outputFilesSheetOpen}
        files={outputFiles}
        onOpenFile={(fp) => nav.pushOverlay(`file-view:${encodeURIComponent(fp)}`)}
        onClose={() => nav.popOverlay()}
      />

      {agent && (
        <SideQuestionSheet
          open={sideQuestionOpen}
          isTopOverlay={top === 'side-question'}
          sessionId={sessionId}
          agent={agent}
          models={models}
          defaultModelId={selectedModelId}
          defaultEffort={selectedEffort}
          modelPickerOpen={sideQuestionModelOpen}
          modelEffortOpen={Boolean(sideQuestionModelEffortKey)}
          modelEffortGroupKey={sideQuestionModelEffortKey}
          attachMenuOpen={sideQuestionAttachOpen}
          lightboxParam={sideQuestionLightboxParam}
          onOpenModelPicker={() => nav.pushOverlay('side-question-model')}
          onCloseModelPicker={() => nav.popOverlay()}
          onOpenModelEffort={(key) =>
            nav.pushOverlay(`side-question-model-effort:${encodeURIComponent(key)}`)
          }
          onCloseModelEffort={() => nav.popOverlay()}
          onPopModelOverlays={nav.popOverlays}
          onOpenAttachMenu={() => nav.pushOverlay('side-question-attach')}
          onCloseAttachMenu={() => nav.popOverlay()}
          onOpenLightbox={(param) => nav.pushOverlay(`side-question-lightbox:${param}`)}
          onCloseLightbox={() => nav.popOverlay()}
          bridgeOnline={bridgeOnline}
          onOpenLink={(url) => nav.pushOverlay(`link-confirm:${encodeURIComponent(url)}`)}
          onOpenFilePath={openFilePathOrCopy}
          onNotify={onNotify}
          onClose={() => nav.popOverlay()}
        />
      )}

      <FileDiffSheet
        open={Boolean(activeFileDiff)}
        file={activeFileDiff}
        onCopyPath={(p) => {
          navigator.clipboard?.writeText(p).catch(() => {});
          onNotify('已复制文件路径');
        }}
        onOpenFullFile={(p) => nav.pushOverlay(`file-view:${encodeURIComponent(p)}`)}
        onClose={() => nav.popOverlay()}
      />

      <FileViewerSheet
        open={Boolean(activeFileViewPath)}
        filePath={activeFileViewPath}
        projectPath={summary?.projectPath}
        hintDirs={fileHintDirs}
        onOpenLink={(url) => nav.pushOverlay(`link-confirm:${encodeURIComponent(url)}`)}
        onOpenNestedFile={(p) => nav.pushOverlay(`file-view:${encodeURIComponent(p)}`)}
        onNotify={onNotify}
        onClose={() => nav.popOverlay()}
      />

      <SubagentsSheet
        open={subagentsSheetOpen}
        subagents={subagents}
        onSelectSubagent={(sa) => nav.pushOverlay(`subagent-detail:${sa.id}`)}
        onClose={() => nav.popOverlay()}
      />

      <BackgroundTasksSheet
        open={backgroundTasksSheetOpen}
        tasks={backgroundTasks}
        onClose={() => nav.popOverlay()}
      />

      <SubagentDetailOverlay
        subagent={activeSubagentDetail}
        activityTarget={subagentActivityTarget}
        onOpenActivity={(target) => nav.pushOverlay(`subagent-activity:${target}`)}
        onCloseActivity={() => nav.popOverlay()}
        onOpenLink={(url) => nav.pushOverlay(`link-confirm:${encodeURIComponent(url)}`)}
        onOpenFilePath={openFilePathOrCopy}
        onClose={() => nav.popOverlay()}
        onNotify={onNotify}
      />

      <QueuePreviewSheet
        item={activePreviewQueueEntry?.item || null}
        index={activePreviewQueueEntry?.index ?? 0}
        total={visibleQueue.length}
        bridgeOnline={bridgeOnline}
        sending={sending}
        onSendNow={(item) => void handleSendQueuedNow(item)}
        onEditInComposer={handleEditQueuedInComposer}
        onRemoveItem={(qid) => {
          removeQueued(qid);
          onNotify('已取消排队消息');
        }}
        onClose={() => nav.popOverlay()}
      />

      <EditQueueSheet
        item={activeEditQueueItem}
        bridgeOnline={bridgeOnline}
        sending={sending}
        onSave={updateQueued}
        onSendNow={(updated) => void handleSendQueuedNow(updated)}
        onDelete={(qid) => {
          removeQueued(qid);
          onNotify('已删除排队消息');
        }}
        onNotify={onNotify}
        onClose={() => nav.popOverlay()}
      />

      <ImageLightbox
        image={lightboxState?.image || null}
        gallery={lightboxState?.gallery}
        initialIndex={lightboxState?.initialIndex || 0}
        onClose={() => nav.popOverlay()}
        onNotify={onNotify}
      />
    </>
  );
}
