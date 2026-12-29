import { useEffect, useMemo, useRef, useState, type CSSProperties, type TouchEvent } from 'react';
import { basenameFromPath, formatBytes } from '@shared/format';
import type { AgentId, DesktopImageRef, MessageAttachment, ModelOption } from '@shared/protocol';
import { api, DOCUMENT_FILE_ACCEPT } from '../api';
import {
  awaitOrUploadImageToDesktop,
  cancelPendingFileUpload,
  compressImageFilesConcurrent,
  extractVideoPoster,
  formatAttachedFilesForPrompt,
  formatVideoDuration,
  tryReadInlineTextFile,
  uploadImageToDesktop,
  uploadLargeFileToDesktop,
  type PendingFile,
  type PendingImage,
} from '../hooks/useDrafts';
import { usePresence } from '../hooks/usePresence';
import {
  ModelLogo,
  DotsMatrixSpinner,
  FileTypeIcon,
  resolveFileIconMeta,
  IconArrowUp,
  IconCamera,
  IconCheck,
  IconClose,
  IconCopy,
  IconFile,
  IconImage,
  IconPlus,
} from './BrandIcons';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { MarkdownBody } from './MarkdownBody';
import { MediaThumbImg } from './MediaThumbImg';
import { ModelSheet, resolveModelDisplayParts } from './ModelSheet';

interface SideMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Full prompt text (including inline/uploaded file markers) passed into follow-up history */
  promptText?: string;
  attachments?: MessageAttachment[];
  error?: string;
}

interface SideTab {
  id: string;
  title: string;
  messages: SideMessage[];
  draft: string;
  images: PendingImage[];
  files: PendingFile[];
  busy: boolean;
}

// Keep side-question tabs alive per session while the PWA stays open
const sideTabsBySession = new Map<string, SideTab[]>();

function makeEmptyTab(): SideTab {
  return {
    id: `sq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: 'New Side Question',
    messages: [],
    draft: '',
    images: [],
    files: [],
    busy: false,
  };
}

function normalizeStoredTabs(tabs: SideTab[]): SideTab[] {
  return tabs.map((t) => ({
    ...t,
    images: Array.isArray(t.images) ? t.images : [],
    files: Array.isArray(t.files) ? t.files : [],
  }));
}

interface SideQuestionSheetProps {
  open: boolean;
  isTopOverlay?: boolean;
  sessionId: string;
  agent: AgentId;
  models: ModelOption[];
  defaultModelId?: string;
  defaultEffort?: string;
  modelPickerOpen: boolean;
  modelEffortOpen?: boolean;
  modelEffortGroupKey?: string | null;
  attachMenuOpen?: boolean;
  lightboxParam?: string | null;
  onOpenModelPicker: () => void;
  onCloseModelPicker: () => void;
  onOpenModelEffort?: (groupKey: string) => void;
  onCloseModelEffort?: () => void;
  onPopModelOverlays?: (count: number) => void;
  onOpenAttachMenu?: () => void;
  onCloseAttachMenu?: () => void;
  onOpenLightbox?: (param: string) => void;
  onCloseLightbox?: () => void;
  bridgeOnline: boolean;
  onOpenLink?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

function readPanelTranslateY(el: HTMLElement | null): number {
  if (!el) return 0;
  const t = window.getComputedStyle(el).transform;
  if (!t || t === 'none') return 0;
  try {
    return new DOMMatrixReadOnly(t).m42 || 0;
  } catch {
    return 0;
  }
}

function readDimOpacity(el: HTMLElement | null): number {
  if (!el) return 1;
  const v = parseFloat(window.getComputedStyle(el).opacity);
  if (!Number.isFinite(v)) return 1;
  return Math.min(1, Math.max(0, v));
}

export function SideQuestionSheet({
  open,
  isTopOverlay = true,
  sessionId,
  agent,
  models,
  defaultModelId,
  defaultEffort,
  modelPickerOpen,
  modelEffortOpen = false,
  modelEffortGroupKey = null,
  attachMenuOpen = false,
  lightboxParam = null,
  onOpenModelPicker,
  onCloseModelPicker,
  onOpenModelEffort,
  onCloseModelEffort,
  onPopModelOverlays,
  onOpenAttachMenu,
  onCloseAttachMenu,
  onOpenLightbox,
  onCloseLightbox,
  bridgeOnline,
  onOpenLink,
  onOpenFilePath,
  onNotify,
  onClose,
}: SideQuestionSheetProps) {
  const [tabs, setTabs] = useState<SideTab[]>(() => {
    const existing = sideTabsBySession.get(sessionId);
    if (existing && existing.length > 0) return normalizeStoredTabs(existing);
    const init = [makeEmptyTab()];
    sideTabsBySession.set(sessionId, init);
    return init;
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id || '');
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(defaultModelId);
  const [selectedEffort, setSelectedEffort] = useState<string | undefined>(defaultEffort);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [localAttachOpen, setLocalAttachOpen] = useState(false);
  const [localLightboxParam, setLocalLightboxParam] = useState<string | null>(null);
  const pickedModelRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveAttachOpen = onOpenAttachMenu ? attachMenuOpen : localAttachOpen;
  const effectiveLightboxParam = onOpenLightbox ? lightboxParam : localLightboxParam;
  const attachPopoverPresence = usePresence(effectiveAttachOpen, 150);

  const openAttachMenu = () => {
    if (onOpenAttachMenu) onOpenAttachMenu();
    else setLocalAttachOpen(true);
  };
  const closeAttachMenu = () => {
    if (onCloseAttachMenu) onCloseAttachMenu();
    else setLocalAttachOpen(false);
  };
  const openLightbox = (param: string) => {
    if (onOpenLightbox) onOpenLightbox(param);
    else setLocalLightboxParam(param);
  };
  const closeLightbox = () => {
    if (onCloseLightbox) onCloseLightbox();
    else setLocalLightboxParam(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    pickedModelRef.current = false;
    setSelectedModelId(defaultModelId);
    setSelectedEffort(defaultEffort);
    setLocalAttachOpen(false);
    setLocalLightboxParam(null);
    const existing = sideTabsBySession.get(sessionId);
    if (existing && existing.length > 0) {
      const normalized = normalizeStoredTabs(existing);
      sideTabsBySession.set(sessionId, normalized);
      setTabs(normalized);
      setActiveTabId((cur) => (normalized.some((t) => t.id === cur) ? cur : normalized[0].id));
    } else {
      const init = [makeEmptyTab()];
      sideTabsBySession.set(sessionId, init);
      setTabs(init);
      setActiveTabId(init[0].id);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!pickedModelRef.current) {
      setSelectedModelId(defaultModelId);
      setSelectedEffort(defaultEffort);
    }
  }, [defaultModelId, defaultEffort]);

  useEffect(() => {
    if (!open || !isTopOverlay || modelPickerOpen || modelEffortOpen || effectiveAttachOpen || Boolean(effectiveLightboxParam)) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isTopOverlay, modelPickerOpen, modelEffortOpen, effectiveAttachOpen, effectiveLightboxParam, onClose]);

  useEffect(() => {
    if (!effectiveAttachOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAttachMenu();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [effectiveAttachOpen]);

  const updateTabsForSession = (targetSid: string, updater: (prev: SideTab[]) => SideTab[]) => {
    const base = normalizeStoredTabs(sideTabsBySession.get(targetSid) || []);
    const next = updater(base);
    sideTabsBySession.set(targetSid, next);
    if (mountedRef.current && sessionIdRef.current === targetSid) {
      setTabs(next);
    }
  };

  const updateTabs = (updater: (prev: SideTab[]) => SideTab[]) => {
    updateTabsForSession(sessionId, updater);
  };

  const updateTabById = (targetSid: string, targetTabId: string, updater: (tab: SideTab) => SideTab) => {
    updateTabsForSession(targetSid, (prev) => prev.map((t) => (t.id === targetTabId ? updater(t) : t)));
  };

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId]
  );

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const nextH = Math.min(120, ta.scrollHeight);
    ta.style.height = `${nextH}px`;
    ta.style.overflowY = ta.scrollHeight > 120 ? 'auto' : 'hidden';
  }, [activeTab?.draft, activeTab?.id, open]);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [activeTab?.messages.length, activeTab?.busy, open]);

  const effectiveModelId = selectedModelId || defaultModelId;
  const effectiveEffort = pickedModelRef.current ? selectedEffort : defaultEffort;

  const modelParts = useMemo(
    () => resolveModelDisplayParts(models, effectiveModelId, effectiveEffort, agent),
    [models, effectiveModelId, effectiveEffort, agent]
  );

  const lightboxState = useMemo<{
    image: LightboxImage;
    gallery: LightboxImage[];
    initialIndex: number;
  } | null>(() => {
    if (!effectiveLightboxParam || !activeTab) return null;
    if (effectiveLightboxParam.startsWith('pending:')) {
      const pid = effectiveLightboxParam.slice('pending:'.length);
      const gallery: LightboxImage[] = activeTab.images.map((i) => ({
        dataUrl: i.dataUrl,
        name: i.name,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
      }));
      const idx = activeTab.images.findIndex((i) => i.id === pid);
      if (idx < 0 || !gallery[idx]) return null;
      return { image: gallery[idx], gallery, initialIndex: idx };
    }
    const lastColon = effectiveLightboxParam.lastIndexOf(':');
    if (lastColon <= 0) return null;
    const msgId = effectiveLightboxParam.slice(0, lastColon);
    const attIdx = Number(effectiveLightboxParam.slice(lastColon + 1));
    const msg = activeTab.messages.find((m) => m.id === msgId);
    const imgAtts = (msg?.attachments || []).filter((a) => a.kind === 'image');
    if (Number.isNaN(attIdx) || attIdx < 0 || attIdx >= imgAtts.length) return null;
    const gallery: LightboxImage[] = imgAtts
      .map((a) => ({
        dataUrl: a.fullUrl || a.dataUrl || a.thumbUrl || '',
        thumbUrl: a.thumbUrl || a.dataUrl,
        name: a.name,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
      }))
      .filter((x) => Boolean(x.dataUrl));
    if (!gallery[attIdx]) return null;
    return { image: gallery[attIdx], gallery, initialIndex: attIdx };
  }, [effectiveLightboxParam, activeTab]);

  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const [dismissTargetY, setDismissTargetY] = useState<number | null>(null);
  // Once the user drags, JS drives every transform/dim transition inline so the CSS enter
  // animations can never replay from translateY(100%) on snap-back or close.
  const [interacted, setInteracted] = useState(false);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartTimeRef = useRef<number>(0);
  const dragActiveRef = useRef<boolean>(false);
  const dragYRef = useRef<number>(0);
  const dragBaseYRef = useRef<number>(0);
  // Anchor dim opacity + offset at drag latch so grabbing mid-enter/mid-snap-back stays continuous.
  const dragDimBaseRef = useRef<number>(1);
  const dragDimBaseYRef = useRef<number>(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dimRef = useRef<HTMLDivElement | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissedBySwipeRef = useRef<boolean>(false);

  useEffect(() => {
    if (open) {
      if (snapTimerRef.current) {
        clearTimeout(snapTimerRef.current);
        snapTimerRef.current = null;
      }
      dismissedBySwipeRef.current = false;
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setMounted(true);
      setClosing(false);
      setDragY(0);
      dragYRef.current = 0;
      setDragging(false);
      setSnapping(false);
      setDismissTargetY(null);
      setInteracted(false);
    } else if (mounted) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      if (snapTimerRef.current) {
        clearTimeout(snapTimerRef.current);
        snapTimerRef.current = null;
      }
      setClosing(true);
      setDragging(false);
      setSnapping(false);
      const t = setTimeout(() => {
        setMounted(false);
        setClosing(false);
        setDragY(0);
        dragYRef.current = 0;
        setSnapping(false);
        setDismissTargetY(null);
        setInteracted(false);
        dismissedBySwipeRef.current = false;
      }, 210);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  useEffect(
    () => () => {
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current);
    },
    []
  );

  const beginSideDrag = (clientY: number) => {
    if (closing || !open) return;
    dragStartYRef.current = clientY;
    dragStartTimeRef.current = performance.now();
    dragActiveRef.current = false;
  };

  const moveSideDrag = (clientY: number, e: TouchEvent) => {
    if (closing || !open) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      return;
    }
    if (dragStartYRef.current === null) return;
    const dy = clientY - dragStartYRef.current;
    if (!dragActiveRef.current) {
      if (dy <= 6) return;
      dragActiveRef.current = true;
      const startOffset = Math.max(0, readPanelTranslateY(panelRef.current));
      dragBaseYRef.current = Math.max(0, startOffset - dy);
      dragDimBaseRef.current = readDimOpacity(dimRef.current);
      dragDimBaseYRef.current = startOffset;
      if (snapTimerRef.current) {
        clearTimeout(snapTimerRef.current);
        snapTimerRef.current = null;
      }
      setSnapping(false);
      setInteracted(true);
      setDragging(true);
    }
    if (e.cancelable) e.preventDefault();
    const clamped = Math.max(0, dragBaseYRef.current + dy);
    dragYRef.current = clamped;
    setDragY(clamped);
  };

  const endSideDrag = () => {
    if (closing || !open) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setDragging(false);
      return;
    }
    if (dragStartYRef.current === null) return;
    const wasActive = dragActiveRef.current;
    const dist = dragYRef.current;
    const elapsed = Math.max(16, performance.now() - dragStartTimeRef.current);
    dragStartYRef.current = null;
    dragActiveRef.current = false;
    setDragging(false);
    if (!wasActive) return;
    if (dist >= 84 || (dist >= 36 && dist / elapsed >= 0.55)) {
      if (dismissedBySwipeRef.current) return;
      dismissedBySwipeRef.current = true;
      if (snapTimerRef.current) {
        clearTimeout(snapTimerRef.current);
        snapTimerRef.current = null;
      }
      setSnapping(false);
      const panelHeight = panelRef.current?.offsetHeight ?? 0;
      setDismissTargetY(Math.max(dist, panelHeight));
      setClosing(true);
      onClose();
    } else if (dist > 0) {
      setSnapping(true);
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current);
      snapTimerRef.current = setTimeout(() => {
        snapTimerRef.current = null;
        setSnapping(false);
        setDragY(0);
        dragYRef.current = 0;
      }, 240);
    } else {
      dragYRef.current = 0;
      setDragY(0);
    }
  };

  const cancelSideDrag = () => {
    dragStartYRef.current = null;
    if (closing || !open) {
      dragActiveRef.current = false;
      setDragging(false);
      return;
    }
    if (!dragActiveRef.current) return;
    dragActiveRef.current = false;
    setDragging(false);
    if (dragYRef.current > 0) {
      setSnapping(true);
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current);
      snapTimerRef.current = setTimeout(() => {
        snapTimerRef.current = null;
        setSnapping(false);
        setDragY(0);
        dragYRef.current = 0;
      }, 240);
    } else {
      setDragY(0);
    }
  };

  if (!mounted || !activeTab) return null;

  const tabImages = activeTab.images;
  const tabFiles = activeTab.files;
  const uploadingImageCount = tabImages.filter((i) => i.uploadStatus === 'uploading').length;
  const readyImageCount = tabImages.filter((i) => Boolean(i.desktopPath)).length;
  const hasUploadingFiles = tabFiles.some((f) => f.uploadStatus === 'uploading');
  const hasUploadingAttachments = hasUploadingFiles || uploadingImageCount > 0;
  const readyPendingFiles = tabFiles.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
  const hasSendableImages = tabImages.length > 0;
  const canSend = Boolean(
    (activeTab.draft.trim() || hasSendableImages || readyPendingFiles.length > 0) &&
      bridgeOnline &&
      !activeTab.busy &&
      !hasUploadingFiles
  );

  const startDesktopImageUpload = async (targetSid: string, targetTabId: string, img: PendingImage) => {
    try {
      const done = await uploadImageToDesktop(img);
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        images: t.images.map((x) =>
          x.id === img.id
            ? { ...x, desktopPath: done.desktopPath, uploadStatus: 'ready', uploadError: undefined }
            : x
        ),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '图片上传失败';
      if (msg === '已取消上传') return;
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        images: t.images.map((x) =>
          x.id === img.id ? { ...x, uploadStatus: 'error', uploadError: msg } : x
        ),
      }));
    }
  };

  const startDesktopFileUpload = async (targetSid: string, targetTabId: string, file: File, isVideo: boolean) => {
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
    updateTabById(targetSid, targetTabId, (t) => ({ ...t, files: [...t.files, initial] }));

    try {
      const done = await uploadLargeFileToDesktop(id, file, (pct, phase) => {
        updateTabById(targetSid, targetTabId, (t) => ({
          ...t,
          files: t.files.map((f) =>
            f.id === id ? { ...f, uploadProgress: pct, ...(phase ? { uploadPhase: phase } : {}) } : f
          ),
        }));
      });
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        files: t.files.map((f) =>
          f.id === id
            ? {
                ...f,
                desktopPath: done.desktopPath,
                sizeBytes: done.sizeBytes,
                uploadStatus: 'ready',
                uploadPhase: undefined,
                uploadProgress: 100,
              }
            : f
        ),
      }));
      onNotify(`已上传到电脑：${done.name} (${formatBytes(done.sizeBytes)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上传失败';
      if (msg === '已取消上传') return;
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        files: t.files.map((f) => (f.id === id ? { ...f, uploadStatus: 'error', uploadError: msg } : f)),
      }));
      onNotify(`上传 ${file.name} 失败：${msg}`);
    }
  };

  const handleAttachMediaOrFiles = async (fileList: FileList | File[]) => {
    const targetSid = sessionId;
    const targetTabId = activeTab.id;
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
              const entry: PendingImage = bridgeOnline
                ? { ...compressed, uploadStatus: 'uploading' }
                : compressed;
              updateTabById(targetSid, targetTabId, (t) => ({ ...t, images: [...t.images, entry] }));
              if (bridgeOnline) {
                void startDesktopImageUpload(targetSid, targetTabId, entry);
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
        void startDesktopFileUpload(targetSid, targetTabId, file, true);
        continue;
      }

      const inlineText = await tryReadInlineTextFile(file);
      if (inlineText) {
        updateTabById(targetSid, targetTabId, (t) => ({ ...t, files: [...t.files, inlineText] }));
      } else {
        void startDesktopFileUpload(targetSid, targetTabId, file, false);
      }
    }

    await imageTask;
  };

  const handleAddTab = () => {
    const nextTab = makeEmptyTab();
    updateTabs((prev) => [...prev, nextTab]);
    setActiveTabId(nextTab.id);
    setTimeout(() => taRef.current?.focus(), 40);
  };

  const handleCloseTab = (tid: string) => {
    const closingTab = tabs.find((t) => t.id === tid);
    if (closingTab) {
      for (const img of closingTab.images) cancelPendingFileUpload(img.id);
      for (const f of closingTab.files) cancelPendingFileUpload(f.id);
    }
    if (tabs.length <= 1) {
      const fresh = makeEmptyTab();
      updateTabs(() => [fresh]);
      setActiveTabId(fresh.id);
      return;
    }
    const idx = tabs.findIndex((t) => t.id === tid);
    const remaining = tabs.filter((t) => t.id !== tid);
    updateTabs(() => remaining);
    if (activeTabId === tid) {
      const fallback = remaining[Math.max(0, idx - 1)] || remaining[0];
      setActiveTabId(fallback.id);
    }
  };

  const handleSend = async () => {
    if (hasUploadingFiles) {
      onNotify('视频或文件正在上传到电脑，请等待完成后发送');
      return;
    }
    const displayText = activeTab.draft.trim();
    const rawImages = [...activeTab.images];
    const rawFiles = activeTab.files.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
    if ((!displayText && rawImages.length === 0 && rawFiles.length === 0) || activeTab.busy || !bridgeOnline) {
      return;
    }

    const targetSid = sessionId;
    const targetTabId = activeTab.id;
    const priorHistory = activeTab.messages
      .filter((m) => !m.error && (m.promptText || m.content).trim())
      .map((m) => ({ role: m.role, content: (m.promptText || m.content).trim() }));

    // Ensure large / still-uploading / previously-failed images are uploaded to desktop disk before sending
    let resolvedImages = [...rawImages];
    const missingDesktop = resolvedImages.filter((i) => !i.desktopPath);
    const totalInlineB64 = missingDesktop.reduce((sum, i) => sum + i.base64.length, 0);
    if (
      missingDesktop.length > 0 &&
      (resolvedImages.length > 2 ||
        totalInlineB64 > 340_000 ||
        missingDesktop.some((i) => i.uploadStatus === 'error' || i.uploadStatus === 'uploading'))
    ) {
      updateTabById(targetSid, targetTabId, (t) => ({ ...t, busy: true }));
      try {
        const uploadedMap = new Map<string, string>();
        await Promise.all(
          missingDesktop.map(async (img) => {
            const done = await awaitOrUploadImageToDesktop(img);
            uploadedMap.set(img.id, done.desktopPath);
          })
        );
        resolvedImages = resolvedImages.map((img) =>
          uploadedMap.has(img.id)
            ? { ...img, desktopPath: uploadedMap.get(img.id), uploadStatus: 'ready' as const, uploadError: undefined }
            : img
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : '图片上传失败';
        updateTabById(targetSid, targetTabId, (t) => ({ ...t, busy: false }));
        onNotify(`图片上传失败：${msg}`);
        return;
      }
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

    const filePrefix = rawFiles.length > 0 ? formatAttachedFilesForPrompt(rawFiles) : '';
    const promptQuestion = [filePrefix, displayText].filter(Boolean).join('\n\n');

    const userAttachments: MessageAttachment[] = [
      ...resolvedImages.map((i) => ({
        kind: 'image' as const,
        mimeType: i.mimeType,
        dataUrl: i.dataUrl,
        name: i.name,
        sizeBytes: i.sizeBytes,
        ...(i.desktopPath ? { sourcePath: i.desktopPath } : {}),
      })),
      ...rawFiles.map((f) => {
        const isVideo = f.kind === 'video' || (f.mimeType || '').startsWith('video/');
        return {
          kind: (isVideo ? 'video' : 'file') as 'video' | 'file',
          mimeType: f.mimeType || (isVideo ? 'video/mp4' : 'application/octet-stream'),
          name: f.name,
          sizeBytes: f.sizeBytes,
          ...(f.posterDataUrl ? { dataUrl: f.posterDataUrl } : {}),
          ...(f.durationSec ? { durationSec: f.durationSec } : {}),
          ...(f.desktopPath ? { sourcePath: f.desktopPath } : {}),
        };
      }),
    ];

    const historyPrompt =
      promptQuestion ||
      (resolvedImages.length > 0
        ? `[Attached ${resolvedImages.length} image(s): ${resolvedImages.map((i) => i.name).join(', ')}]`
        : '');
    const fallbackTitle =
      displayText.slice(0, 22) ||
      rawFiles[0]?.name.slice(0, 22) ||
      resolvedImages[0]?.name.slice(0, 22) ||
      '图片附件';

    const userMsg: SideMessage = {
      id: `squ-${Date.now()}`,
      role: 'user',
      content: displayText,
      promptText: historyPrompt,
      attachments: userAttachments.length > 0 ? userAttachments : undefined,
    };

    updateTabById(targetSid, targetTabId, (t) => ({
      ...t,
      title: t.messages.length === 0 ? fallbackTitle : t.title,
      messages: [...t.messages, userMsg],
      draft: '',
      images: [],
      files: [],
      busy: true,
    }));

    try {
      const res = await api.askSideQuestion(targetSid, {
        sessionId: targetSid,
        question: promptQuestion,
        history: priorHistory.length > 0 ? priorHistory : undefined,
        modelId: selectedModelId || defaultModelId,
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        ...(inlineImgsToSend.length > 0 ? { images: inlineImgsToSend } : {}),
        ...(desktopImgsToSend.length > 0 ? { desktopImages: desktopImgsToSend } : {}),
      });
      const assistantMsg: SideMessage = {
        id: `sqa-${Date.now()}`,
        role: 'assistant',
        content: res.answer || '（无回答内容）',
      };
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        messages: [...t.messages, assistantMsg],
        busy: false,
      }));
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Side Question 请求失败';
      const errMsg: SideMessage = {
        id: `sqe-${Date.now()}`,
        role: 'assistant',
        content: '',
        error: errText,
      };
      updateTabById(targetSid, targetTabId, (t) => ({
        ...t,
        messages: [...t.messages, errMsg],
        busy: false,
      }));
    }
  };

  const isDragClosing = closing && dismissTargetY !== null;
  const dimOpacity = Math.max(
    0.15,
    Math.min(1, dragDimBaseRef.current - (dragY - dragDimBaseYRef.current) / 360)
  );
  // The dim lives on its own layer (.sheet-dim) so fading it never lowers the panel's opacity:
  // the drawer stays 100% opaque while the backdrop brightens behind it.
  const dimStyle: CSSProperties | undefined = dragging
    ? { opacity: dimOpacity, transition: 'none' }
    : isDragClosing
      ? { opacity: 0, transition: 'opacity 210ms cubic-bezier(0.32, 0, 0.67, 0)' }
      : snapping
        ? { opacity: 1, transition: 'opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)' }
        : closing && interacted
          ? { opacity: 0, transition: 'opacity 210ms cubic-bezier(0.32, 0, 0.67, 0)' }
          : undefined;

  const panelStyle: CSSProperties | undefined = dragging
    ? { transform: `translate3d(0, ${Math.round(dragY)}px, 0)`, transition: 'none' }
    : isDragClosing && dismissTargetY !== null
      ? {
          transform: `translate3d(0, ${Math.round(dismissTargetY)}px, 0)`,
          transition: 'transform 210ms cubic-bezier(0.32, 0, 0.67, 0)',
        }
      : snapping
        ? {
            transform: 'translate3d(0, 0px, 0)',
            transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
          }
        : closing && interacted
          ? {
              transform: 'translate3d(0, 100%, 0)',
              transition: 'transform 210ms cubic-bezier(0.32, 0, 0.67, 0)',
            }
          : undefined;

  const suppressCssAnim = interacted;
  const backdropClasses = `sheet-backdrop side-q-backdrop ${suppressCssAnim ? 'no-enter-anim' : ''} ${closing ? 'is-closing' : 'is-open'}`.trim();
  const panelClasses = `sheet-panel side-q-panel ${suppressCssAnim ? 'no-enter-anim' : ''} ${isDragClosing ? 'is-drag-closing' : closing ? 'is-closing' : 'is-open'} ${dragging ? 'is-dragging' : ''}`.trim();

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

    <div
      className={backdropClasses}
      role="dialog"
      aria-modal="true"
      aria-label="Side Question"
      data-testid="side-question-sheet"
      onClick={(e) => {
        if (e.target === e.currentTarget && !closing) onClose();
      }}
    >
      <div ref={dimRef} className="sheet-dim" aria-hidden="true" style={dimStyle} />
      <div ref={panelRef} className={panelClasses} style={panelStyle}>
        <div
          className="sheet-drag-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1) beginSideDrag(e.touches[0].clientY);
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 1) moveSideDrag(e.touches[0].clientY, e);
          }}
          onTouchEnd={endSideDrag}
          onTouchCancel={cancelSideDrag}
        >
          <div className="sheet-handle" onClick={onClose} />

          {/* Header */}
          <div className="sheet-header centered">
            <div className="sheet-header-left">
              <div className="sheet-header-spacer" />
            </div>
            <div className="sheet-title-wrap">
              <span className="sheet-title">Side Question</span>
            </div>
            <div className="sheet-header-right">
              <button
                type="button"
                className="sheet-close-circle"
                aria-label="关闭 Side Question"
                data-testid="side-q-close-btn"
                onClick={onClose}
              >
                <IconClose size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* Horizontal Tab Strip (matching 15-New-Side-Question页面参考.jpg) */}
        <div className="side-q-tabs" role="tablist">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            return (
              <div key={tab.id} className={`side-q-tab ${isActive ? 'active' : ''}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="side-q-tab-btn"
                  onClick={() => setActiveTabId(tab.id)}
                >
                  <span className="side-q-tab-title">{tab.title}</span>
                </button>
                {(tabs.length > 1 || tab.messages.length > 0) && (
                  <button
                    type="button"
                    className="side-q-tab-close"
                    aria-label="关闭标签"
                    onClick={() => handleCloseTab(tab.id)}
                  >
                    <IconClose size={11} />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="side-q-tab-add"
            aria-label="新建 Side Question"
            data-testid="side-q-new-tab-btn"
            onClick={handleAddTab}
          >
            <IconPlus size={15} />
          </button>
        </div>

        {/* Conversation Body or Hero Empty State */}
        <div ref={scrollRef} className="side-q-body">
          {activeTab.messages.length === 0 ? (
            <div className="side-q-empty">
              <div className="side-q-empty-title">New Side Question</div>
              <div className="side-q-empty-sub">
                Ask a side question without interrupting the main conversation
              </div>
            </div>
          ) : (
            <div className="side-q-messages">
              {activeTab.messages.map((m) => {
                if (m.role === 'user') {
                  const atts = m.attachments || [];
                  const imgAtts = atts.filter((a) => a.kind === 'image');
                  const videoAtts = atts.filter((a) => a.kind === 'video');
                  const fileAtts = atts.filter((a) => a.kind === 'file');
                  return (
                    <div key={m.id} className="side-q-user-wrap">
                      <div className="side-q-user-bubble">
                        {atts.length > 0 && (
                          <HorizontalMediaStrip
                            stripClassName="composer-attachments-strip msg-attachments-strip"
                            testId={`side-q-msg-attachments-${m.id}`}
                            itemCount={atts.length}
                          >
                            {imgAtts.map((att, idx) => {
                              const src = att.dataUrl || att.thumbUrl || att.fullUrl;
                              return src ? (
                                <button
                                  key={`img-${idx}`}
                                  type="button"
                                  className="composer-thumb msg-attachments-thumb"
                                  data-testid={`side-q-msg-img-${idx}`}
                                  aria-label={`${att.name || '图片'}，第 ${idx + 1}/${imgAtts.length} 张`}
                                  onClick={() => openLightbox(`${m.id}:${idx}`)}
                                >
                                  <MediaThumbImg src={src} alt={att.name || 'attachment'} />
                                  <span className="thumb-index-badge">
                                    {idx + 1}/{imgAtts.length}
                                  </span>
                                </button>
                              ) : null;
                            })}
                            {videoAtts.map((att, idx) => {
                              const posterSrc = att.dataUrl || att.thumbUrl;
                              const meta = [formatBytes(att.sizeBytes), formatVideoDuration(att.durationSec)]
                                .filter(Boolean)
                                .join(' · ');
                              return (
                                <div key={`video-${idx}`} className="composer-file-chip video msg-attachments-video">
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
                            {fileAtts.map((att, idx) => {
                              const displayName = att.name || basenameFromPath(att.sourcePath) || '文件';
                              const subLabel = formatBytes(att.sizeBytes) || resolveFileIconMeta(displayName).label;
                              const badgeText = `${idx + 1}/${fileAtts.length}`;
                              const inner = (
                                <>
                                  <FileTypeIcon name={displayName} size={26} className="msg-file-icon" />
                                  <div className="msg-file-meta">
                                    <span className="msg-file-name">{displayName}</span>
                                    <span className="msg-file-sub">{subLabel}</span>
                                  </div>
                                  <span className="thumb-index-badge">{badgeText}</span>
                                </>
                              );
                              return att.sourcePath && onOpenFilePath ? (
                                <button
                                  key={`file-${idx}`}
                                  type="button"
                                  className="msg-attachments-file is-clickable"
                                  data-testid={`side-q-msg-file-${idx}`}
                                  aria-label={`${displayName}，第 ${badgeText} 个文件`}
                                  onClick={() => onOpenFilePath(att.sourcePath!)}
                                >
                                  {inner}
                                </button>
                              ) : (
                                <div
                                  key={`file-${idx}`}
                                  className="msg-attachments-file"
                                  data-testid={`side-q-msg-file-${idx}`}
                                >
                                  {inner}
                                </div>
                              );
                            })}
                          </HorizontalMediaStrip>
                        )}
                        {m.content ? <div className="side-q-user-text">{m.content}</div> : null}
                      </div>
                    </div>
                  );
                }
                return (
                  <div key={m.id} className="side-q-assistant">
                    {m.content ? (
                      <MarkdownBody
                        text={m.content}
                        onOpenLink={onOpenLink}
                        onOpenFilePath={onOpenFilePath}
                      />
                    ) : null}
                    {m.error && <div className="msg-error-text">{m.error}</div>}
                    {m.content && (
                      <div className="msg-meta-bar" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="msg-action-btn"
                          aria-label="复制回答"
                          onClick={() => {
                            navigator.clipboard?.writeText(m.content).catch(() => {});
                            setCopiedId(m.id);
                            onNotify('已复制回答');
                            setTimeout(() => setCopiedId((cur) => (cur === m.id ? null : cur)), 1400);
                          }}
                        >
                          {copiedId === m.id ? <IconCheck size={14} /> : <IconCopy size={14} />}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
              {activeTab.busy && (
                <div className="side-q-loading">
                  <DotsMatrixSpinner size={14} />
                  <span>Thinking...</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Composer Card */}
        <div className="side-q-composer-wrap">
          <div className="side-q-composer">
            {(tabImages.length > 0 || tabFiles.length > 0) && (
              <>
                {hasUploadingAttachments && (() => {
                  const upFiles = tabFiles.filter((f) => f.uploadStatus === 'uploading');
                  const parts: string[] = [];
                  if (uploadingImageCount > 0) {
                    parts.push(`图片 ${readyImageCount}/${tabImages.length}`);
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
                    <div className="composer-upload-status" data-testid="side-q-upload-status">
                      <DotsMatrixSpinner size={12} />
                      <span>正在上传到电脑：{parts.join(' · ')}</span>
                    </div>
                  );
                })()}
                <HorizontalMediaStrip
                  stripClassName="composer-attachments-strip"
                  testId="side-q-attachments-strip"
                  itemCount={tabImages.length + tabFiles.length}
                >
                  {tabImages.map((img, idx) => (
                    <div
                      key={img.id}
                      className={`composer-thumb ${img.uploadStatus === 'error' ? 'error' : ''}`}
                      data-testid="side-q-img-thumb"
                    >
                      <img
                        src={img.dataUrl}
                        alt={img.name}
                        onClick={() => openLightbox(`pending:${img.id}`)}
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
                      {tabImages.length >= 1 && (
                        <span className="thumb-index-badge">
                          {idx + 1}/{tabImages.length}
                        </span>
                      )}
                      <button
                        type="button"
                        className="composer-thumb-del"
                        aria-label="移除图片"
                        onClick={() => {
                          cancelPendingFileUpload(img.id);
                          updateTabById(sessionId, activeTab.id, (t) => ({
                            ...t,
                            images: t.images.filter((x) => x.id !== img.id),
                          }));
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {(() => {
                    const nonVideoFiles = tabFiles.filter(
                      (pf) => !(pf.kind === 'video' || (pf.mimeType || '').startsWith('video/'))
                    );
                    let nonVideoCursor = 0;
                    return tabFiles.map((f) => {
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
                          : [formatBytes(f.sizeBytes), dur, f.desktopPath ? '已传至电脑' : '']
                              .filter(Boolean)
                              .join(' · ');
                      return (
                        <div
                          key={f.id}
                          className={`composer-file-chip ${isErr ? 'error' : ''} ${isVideo ? 'video' : ''}`}
                          data-testid="side-q-file-chip"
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
                                updateTabById(sessionId, activeTab.id, (t) => ({
                                  ...t,
                                  files: t.files.filter((x) => x.id !== f.id),
                                }));
                              }}
                            >
                              ×
                            </button>
                            {!isVideo && nonVideoFiles.length >= 1 && (
                              <span className="thumb-index-badge is-inline">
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
              ref={taRef}
              className="composer-textarea"
              data-testid="side-q-input"
              rows={1}
              enterKeyHint="enter"
              placeholder={bridgeOnline ? 'Ask a side question...' : '桌面主机离线'}
              disabled={!bridgeOnline || activeTab.busy}
              value={activeTab.draft}
              onChange={(e) => {
                const val = e.target.value;
                updateTabs((prev) =>
                  prev.map((t) => (t.id === activeTab.id ? { ...t, draft: val } : t))
                );
              }}
              onPaste={(e) => {
                const items = e.clipboardData?.items;
                if (!items) return;
                const pastedFiles: File[] = [];
                for (let i = 0; i < items.length; i++) {
                  const it = items[i];
                  if (it.kind === 'file') {
                    const f = it.getAsFile();
                    if (f) pastedFiles.push(f);
                  }
                }
                if (pastedFiles.length > 0) {
                  e.preventDefault();
                  void handleAttachMediaOrFiles(pastedFiles);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="side-q-toolbar">
              <div className="side-q-toolbar-left">
                <button
                  type="button"
                  className="composer-icon-btn"
                  data-testid="side-q-attach-btn"
                  aria-label="添加图片或文件"
                  disabled={!bridgeOnline || activeTab.busy}
                  onClick={openAttachMenu}
                >
                  <IconPlus size={18} />
                </button>

                <button
                  type="button"
                  className="model-pill-trigger"
                  data-testid="side-q-model-btn"
                  onClick={onOpenModelPicker}
                  aria-label="选择模型"
                >
                  <ModelLogo
                    agent={agent}
                    providerIcon={modelParts.providerIcon}
                    modelName={modelParts.baseName}
                    size={16}
                  />
                  <span className="model-trigger-label">
                    <span className="model-trigger-name">{modelParts.baseName}</span>
                    {modelParts.effortLabel && (
                      <span className="model-trigger-effort">{modelParts.effortLabel}</span>
                    )}
                  </span>
                </button>
              </div>

              <button
                type="button"
                className={`send-circle-btn ${canSend ? 'ready' : ''}`}
                data-testid="side-q-send-btn"
                disabled={!canSend}
                aria-label="发送旁支提问"
                onClick={() => void handleSend()}
              >
                <IconArrowUp size={16} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

      {attachPopoverPresence.mounted && (
        <div
          className={`popover-backdrop popover-backdrop-top ${attachPopoverPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="side-q-attach-popover"
          onClick={(e) => {
            if (e.target === e.currentTarget && !attachPopoverPresence.closing) closeAttachMenu();
          }}
        >
          <div className={`floating-popover bottom-left side-q-attach-popover ${attachPopoverPresence.closing ? 'is-closing' : ''}`}>
            <button
              type="button"
              className="popover-row"
              data-testid="side-q-ctx-photos-btn"
              onClick={() => {
                photoInputRef.current?.click();
                closeAttachMenu();
              }}
            >
              <IconImage size={17} />
              <span className="popover-row-label">Photos &amp; Videos</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="side-q-ctx-camera-btn"
              onClick={() => {
                cameraInputRef.current?.click();
                closeAttachMenu();
              }}
            >
              <IconCamera size={17} />
              <span className="popover-row-label">Camera</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="side-q-ctx-files-btn"
              onClick={() => {
                fileInputRef.current?.click();
                closeAttachMenu();
              }}
            >
              <IconFile size={17} />
              <span className="popover-row-label">Files</span>
            </button>
          </div>
        </div>
      )}

      <ModelSheet
        open={modelPickerOpen}
        agent={agent}
        models={models}
        selectedModelId={effectiveModelId}
        selectedEffort={effectiveEffort}
        backdropClassName="sheet-backdrop-top"
        effortOpen={modelEffortOpen}
        effortGroupKey={modelEffortGroupKey}
        onOpenEffort={onOpenModelEffort}
        onCloseEffort={onCloseModelEffort}
        onPopOverlays={onPopModelOverlays}
        onSelect={(mId, ef) => {
          pickedModelRef.current = true;
          setSelectedModelId(mId);
          setSelectedEffort(ef);
        }}
        onClose={onCloseModelPicker}
      />

      <ImageLightbox
        image={lightboxState?.image || null}
        gallery={lightboxState?.gallery}
        initialIndex={lightboxState?.initialIndex}
        onClose={closeLightbox}
        onNotify={onNotify}
      />
    </>
  );
}
