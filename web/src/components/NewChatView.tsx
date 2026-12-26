import { useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, isNoProjectOption, pickDefaultProjectOption } from '@shared/format';
import type { AgentId, HostSnapshot, ProjectOption } from '@shared/protocol';
import { DOCUMENT_FILE_ACCEPT } from '../api';
import {
  cancelPendingFileUpload,
  compressImageFilesConcurrent,
  extractVideoPoster,
  formatVideoDuration,
  patchPendingFileInStore,
  patchPendingImageInStore,
  tryReadInlineTextFile,
  uploadImageToDesktop,
  uploadLargeFileToDesktop,
  useSessionDraft,
  type PendingFile,
  type PendingImage,
} from '../hooks/useDrafts';
import type { NavigationController } from '../hooks/useNavigationStack';
import { usePresence } from '../hooks/usePresence';
import { useComposerAutoSize } from '../hooks/useComposerAutoSize';
import { BottomSheet } from './BottomSheet';
import {
  AgentLogo,
  ModelLogo,
  DotsMatrixSpinner,
  FileTypeIcon,
  IconArrowUp,
  IconCamera,
  IconCheck,
  IconChevron,
  IconClose,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconImage,
  IconMonitor,
  IconPlus,
  IconSearch,
  IconShield,
} from './BrandIcons';
import type { ConnectionState } from './DevicesSheet';
import { FolderBrowserSheet } from './FolderBrowserSheet';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { ModelSheet, resolveModelDisplayParts } from './ModelSheet';
import { PermissionSheet, shieldVariantForRisk } from './PermissionSheet';

export interface NewChatCreateArgs {
  agent: AgentId;
  projectId?: string;
  projectPath?: string;
  projectName?: string;
  modelId?: string;
  effort?: string;
  permissionModeId?: string;
  rawText: string;
  rawImages: PendingImage[];
  rawFiles: PendingFile[];
}

interface NewChatViewProps {
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  initialAgent?: AgentId;
  initialProject?: ProjectOption;
  nav: NavigationController;
  onBack: () => void;
  onCreate: (args: NewChatCreateArgs) => void;
  onNotify: (msg: string) => void;
}

function getGreeting(): string {
  // Set a display name here if you want a personal greeting.
  const hr = new Date().getHours();
  if (hr < 5) return 'Hi there';
  if (hr < 12) return 'Good morning';
  if (hr < 18) return 'Good afternoon';
  return 'Good evening';
}

export function NewChatView({
  snapshot,
  connectionState,
  initialAgent,
  initialProject,
  nav,
  onBack,
  onCreate,
  onNotify,
}: NewChatViewProps) {
  const bridgeOnline = connectionState !== 'offline';
  const defaultAgent: AgentId = useMemo(() => {
    if (initialAgent) return initialAgent;
    if (snapshot?.recentAgent && snapshot.agents[snapshot.recentAgent]?.available) {
      return snapshot.recentAgent;
    }
    for (const a of ['antigravity', 'claude', 'codex'] as AgentId[]) {
      if (snapshot?.agents[a]?.available) return a;
    }
    return 'antigravity';
  }, [initialAgent, snapshot]);

  const [agent, setAgent] = useState<AgentId>(defaultAgent);
  const userPickedAgentRef = useRef(Boolean(initialAgent));
  const lastAgentSyncedRef = useRef<AgentId | null>(null);
  const agentCaps = snapshot?.agents[agent];
  const [localProjects, setLocalProjects] = useState<ProjectOption[]>([]);
  // Pin the virtual no-project option (无项目) to the top of the picker for every agent (Antigravity / Claude / Codex).
  const projects = useMemo(() => {
    const base = agentCaps?.projects || [];
    const extra = localProjects.filter(
      (p) =>
        p.agent === agent &&
        !base.some(
          (x) => x.id === p.id || (Boolean(x.path) && Boolean(p.path) && x.path.toLowerCase() === p.path.toLowerCase())
        )
    );
    const raw = [...base, ...extra];
    return [...raw.filter(isNoProjectOption), ...raw.filter((p) => !isNoProjectOption(p))];
  }, [agentCaps, localProjects, agent]);
  const noProjectOption = projects.find(isNoProjectOption);
  const realProjects = projects.filter((p) => !isNoProjectOption(p));
  const models = agentCaps?.models || [];
  const permissionModes = agentCaps?.permissionModes || [];

  const [project, setProject] = useState<ProjectOption | undefined>(initialProject);
  const [modelId, setModelId] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [permissionModeId, setPermissionModeId] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [projectSearch, setProjectSearch] = useState('');

  const {
    text,
    setText,
    images,
    setImages,
    files: pendingFiles,
    setFiles: setPendingFiles,
    clear: clearDraft,
  } = useSessionDraft('__new__');

  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const top = nav.topOverlay;
  const projectSheetOpen = top === 'new-project';
  const folderBrowserOpen = top === 'new-open-folder' || top === 'new-folder';
  const newFolderModalOpen = top === 'new-folder';
  const modelSheetOpen = top === 'new-model';
  const modelEffortParam = top?.startsWith('new-model-effort:')
    ? top.slice('new-model-effort:'.length)
    : null;
  const modelEffortOpen = Boolean(modelEffortParam);
  const modelEffortGroupKey = modelEffortParam ? decodeURIComponent(modelEffortParam) : null;
  const permissionSheetOpen = top === 'new-permission';
  const contextPopoverOpen = top === 'new-context-menu';
  const contextPopoverPresence = usePresence(contextPopoverOpen, 150);
  const lightboxParam = top?.startsWith('new-lightbox:') ? top.slice('new-lightbox:'.length) : null;

  // Sync default agent once when snapshot resolves on cold reload of #new (if user hasn't picked)
  useEffect(() => {
    if (!userPickedAgentRef.current && snapshot) {
      setAgent(defaultAgent);
    }
  }, [snapshot, defaultAgent]);

  useComposerAutoSize(taRef, text);

  // Only reset project/model when user switches agent or selection is empty (NEVER wipe on brief reconnect!)
  useEffect(() => {
    if (!agentCaps) return;
    const agentChanged = lastAgentSyncedRef.current !== agent;
    if (agentChanged) {
      lastAgentSyncedRef.current = agent;
      if (initialProject && initialProject.agent === agent) {
        setProject(initialProject);
      } else {
        // Default to this agent's recently used real project; 无项目 stays pinned at the top but is not default.
        setProject(pickDefaultProjectOption(agentCaps.projects, agentCaps.recentProjectId));
      }
      const defModel = agentCaps.recentModelId || agentCaps.defaultModelId || agentCaps.models[0]?.id;
      setModelId(defModel);
      const m = agentCaps.models.find((x) => x.id === defModel);
      setEffort(m?.defaultEffort);
      setPermissionModeId(
        agentCaps.currentPermissionModeId || agentCaps.defaultPermissionModeId || agentCaps.permissionModes?.[0]?.id
      );
    } else {
      if (!project && agentCaps.projects.length > 0) {
        setProject(pickDefaultProjectOption(agentCaps.projects, agentCaps.recentProjectId));
      }
      if (
        agentCaps.models.length > 0 &&
        (!modelId || !agentCaps.models.some((x) => x.id === modelId))
      ) {
        const defModel = agentCaps.recentModelId || agentCaps.defaultModelId || agentCaps.models[0]?.id;
        setModelId(defModel);
        const m = agentCaps.models.find((x) => x.id === defModel);
        setEffort(m?.defaultEffort);
      }
      if (!permissionModeId && (agentCaps.permissionModes?.length || 0) > 0) {
        setPermissionModeId(
          agentCaps.currentPermissionModeId || agentCaps.defaultPermissionModeId || agentCaps.permissionModes?.[0]?.id
        );
      }
    }
  }, [agent, agentCaps, initialProject, project, modelId, permissionModeId]);

  const activePermissionMode = useMemo(() => {
    const id = permissionModeId || agentCaps?.currentPermissionModeId || agentCaps?.defaultPermissionModeId;
    return permissionModes.find((m) => m.id === id) || permissionModes[0];
  }, [permissionModes, permissionModeId, agentCaps?.currentPermissionModeId, agentCaps?.defaultPermissionModeId]);

  const activeModel = models.find((m) => m.id === modelId);
  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return realProjects;
    return realProjects.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(q));
  }, [realProjects, projectSearch]);

  const handleProjectCreated = (created: ProjectOption) => {
    setLocalProjects((prev) => {
      const next = prev.filter(
        (x) =>
          !(
            x.agent === created.agent &&
            (x.id === created.id ||
              (Boolean(x.path) && Boolean(created.path) && x.path.toLowerCase() === created.path.toLowerCase()))
          )
      );
      return [...next, created];
    });
    setProject(created);
    setProjectSearch('');
    onNotify(`已创建项目：${created.name}`);
    nav.clearOverlays();
  };

  const lightboxState = useMemo<{
    image: LightboxImage;
    gallery: LightboxImage[];
    initialIndex: number;
  } | null>(() => {
    if (!lightboxParam) return null;
    const idx = images.findIndex((i) => i.id === lightboxParam);
    if (idx < 0) return null;
    const gallery = images.map((i) => ({
      dataUrl: i.dataUrl,
      name: i.name,
      mimeType: i.mimeType,
      sizeBytes: i.sizeBytes,
    }));
    return { image: gallery[idx], gallery, initialIndex: idx };
  }, [lightboxParam, images]);

  const startDesktopImageUpload = async (img: PendingImage) => {
    try {
      const done = await uploadImageToDesktop(img);
      const readyPatch: Partial<PendingImage> = {
        desktopPath: done.desktopPath,
        uploadStatus: 'ready',
        uploadError: undefined,
      };
      patchPendingImageInStore('__new__', img.id, readyPatch);
      if (mountedRef.current) {
        setImages((prev) => prev.map((x) => (x.id === img.id ? { ...x, ...readyPatch } : x)));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '图片上传失败';
      if (msg === '已取消上传') return;
      patchPendingImageInStore('__new__', img.id, { uploadStatus: 'error', uploadError: msg });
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

    try {
      const done = await uploadLargeFileToDesktop(id, file, (pct, phase) => {
        patchPendingFileInStore('__new__', id, { uploadProgress: pct, ...(phase ? { uploadPhase: phase } : {}) });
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
      patchPendingFileInStore('__new__', id, readyPatch);
      if (mountedRef.current) {
        setPendingFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...readyPatch } : f)));
      }
      onNotify(`已上传到电脑：${done.name} (${formatBytes(done.sizeBytes)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上传失败';
      if (msg === '已取消上传') return;
      patchPendingFileInStore('__new__', id, { uploadStatus: 'error', uploadError: msg });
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

  // Images can continue uploading after tap on the newly opened conversation screen (0ms on-screen feedback);
  // only large multi-MB videos/binary files still wait before leaving the composer.
  const canSubmit = Boolean(
    (text.trim() || images.length > 0 || readyPendingFiles.length > 0) &&
      bridgeOnline &&
      agentCaps?.available &&
      !submitting &&
      !hasUploadingFiles
  );

  const handleSubmit = () => {
    if (hasUploadingFiles) {
      onNotify('视频或文件正在上传到电脑，请等待完成后发送');
      return;
    }
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const snapshotArgs: NewChatCreateArgs = {
      agent,
      projectId: project?.id,
      projectPath: project?.path,
      projectName: project?.name,
      modelId,
      effort,
      permissionModeId: activePermissionMode?.id,
      rawText: text,
      rawImages: [...images],
      rawFiles: [...readyPendingFiles],
    };
    // Call onCreate BEFORE clearDraft so onCreate can read any background-completed desktopPath from store.
    onCreate(snapshotArgs);
    clearDraft();
  };

  const connLabel =
    connectionState === 'connected' ? 'Connected' : connectionState === 'connecting' ? 'Connecting...' : 'Offline';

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

      <header className="top-bar new-top-bar">
        <button
          type="button"
          className="circle-top-btn"
          aria-label="关闭"
          data-testid="new-chat-close-btn"
          onClick={onBack}
        >
          <IconClose size={19} />
        </button>

        <button
          type="button"
          className="host-pill compact"
          onClick={() => nav.pushOverlay('devices')}
        >
          <span className="host-monitor-wrap">
            <IconMonitor size={14} />
            <span className={`host-corner-dot ${connectionState}`} />
          </span>
          <span className="host-pill-name">{snapshot?.hostName || 'Desktop'}</span>
          <span className={`conn-mini-label ${connectionState}`}>{connLabel}</span>
        </button>
      </header>

      <div className="scroll-body new-hero-scroll">
        <div className="new-hero-center">
          <h1 className="new-hero-greeting">{getGreeting()}</h1>
          <p className="new-hero-sub">What should we work on?</p>

          <div className="agent-choice-grid" data-testid="new-chat-agent-grid">
            {(['antigravity', 'claude', 'codex'] as AgentId[]).map((a) => {
              const cap = snapshot?.agents[a];
              const avail = Boolean(cap?.available);
              const selected = agent === a;
              return (
                <button
                  key={a}
                  type="button"
                  className={`agent-choice-card ${selected ? 'selected' : ''} ${!avail ? 'disabled' : ''}`}
                  data-testid={`choose-agent-${a}`}
                  onClick={() => {
                    userPickedAgentRef.current = true;
                    setAgent(a);
                  }}
                >
                  <AgentLogo agent={a} size={22} />
                  <span>{a === 'antigravity' ? 'Antigravity' : a === 'claude' ? 'Claude' : 'Codex'}</span>
                </button>
              );
            })}
          </div>

          <div className="new-hero-notice-slot" aria-live="polite">
            {error ? (
              <div className="new-agent-error">{error}</div>
            ) : agentCaps && !agentCaps.available ? (
              <div className="new-agent-warn">{agentCaps.statusDetail}</div>
            ) : agent === 'claude' && agentCaps?.available ? (
              <div className="new-agent-hint">
                手机端新建的 Claude 会话可即时对话；桌面端侧栏需重启 Claude Desktop 后显示。
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="composer-dock">
        <div className="new-context-pills">
          <button
            type="button"
            className="context-pill-btn"
            data-testid="new-chat-project-btn"
            onClick={() => nav.pushOverlay('new-project')}
          >
            <IconFolder size={15} />
            <span className="context-pill-text">{project?.name || 'No project'}</span>
            <IconChevron dir="down" size={12} />
          </button>
        </div>

        <div className="composer-card">
          {(images.length > 0 || pendingFiles.length > 0) && (
            <>
              {hasUploadingAttachments && (() => {
                const upFiles = pendingFiles.filter((f) => f.uploadStatus === 'uploading');
                const parts: string[] = [];
                if (uploadingImageCount > 0) parts.push(`图片 ${readyImageCount}/${images.length}`);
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
                  const sizeSuffix =
                    totalBytes >= 1024 * 1024
                      ? ` (${formatBytes(doneBytes)} / ${formatBytes(totalBytes)})`
                      : '';
                  parts.push(`${hasVid ? '视频' : '文件'} ${avgPct}%${sizeSuffix}`);
                }
                return (
                  <div className="composer-upload-status">
                    <DotsMatrixSpinner size={12} />
                    <span>正在上传到电脑：{parts.join(' · ')}</span>
                  </div>
                );
              })()}
              <HorizontalMediaStrip
                stripClassName="composer-attachments-strip"
                testId="new-composer-attachments-strip"
                itemCount={images.length + pendingFiles.length}
              >
                {images.map((img, idx) => (
                  <div
                    key={img.id}
                    className={`composer-thumb ${img.uploadStatus === 'error' ? 'error' : ''}`}
                  >
                    <img
                      src={img.dataUrl}
                      alt={img.name}
                      onClick={() => nav.pushOverlay(`new-lightbox:${img.id}`)}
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
                      <span className="thumb-index-badge">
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
                      <div key={f.id} className={`composer-file-chip ${isErr ? 'error' : ''} ${isVideo ? 'video' : ''}`}>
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
            ref={taRef}
            className="composer-textarea"
            data-testid="new-chat-input"
            enterKeyHint="enter"
            rows={2}
            placeholder="Ask anything, / for commands..."
            disabled={submitting}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <button
                type="button"
                className={`composer-plus-btn ${contextPopoverOpen ? 'active' : ''}`}
                aria-label="添加附件或命令"
                onClick={() =>
                  contextPopoverOpen ? nav.popOverlay() : nav.pushOverlay('new-context-menu')
                }
              >
                <IconPlus size={19} />
              </button>
              <button
                type="button"
                className="model-pill-trigger"
                data-testid="new-chat-model-btn"
                onClick={() => nav.pushOverlay('new-model')}
              >
                {(() => {
                  const parts = resolveModelDisplayParts(models, modelId, effort, agent);
                  return (
                    <>
                      <ModelLogo
                        agent={agent}
                        providerIcon={parts.providerIcon}
                        modelName={parts.baseName}
                        size={16}
                      />
                      <span className="model-trigger-label">
                        <span className="model-trigger-name">{parts.baseName}</span>
                        {parts.effortLabel && (
                          <span className="model-trigger-effort">{parts.effortLabel}</span>
                        )}
                      </span>
                    </>
                  );
                })()}
              </button>
              {permissionModes.length > 0 && (
                <button
                  type="button"
                  className={`composer-perm-btn risk-${activePermissionMode?.risk || 'medium'}`}
                  data-testid="new-chat-permission-btn"
                  aria-label={`权限模式：${activePermissionMode?.label || '默认'}`}
                  title={`权限模式：${activePermissionMode?.label || '默认'}`}
                  onClick={() => nav.pushOverlay('new-permission')}
                >
                  <IconShield variant={shieldVariantForRisk(activePermissionMode?.risk)} size={18} />
                </button>
              )}
            </div>
            <div className="composer-toolbar-right">
              <button
                type="button"
                className={`send-circle-btn ${canSubmit ? 'ready' : ''}`}
                data-testid="new-chat-send-btn"
                disabled={!canSubmit}
                aria-label="创建并发送"
                onClick={() => handleSubmit()}
              >
                {submitting ? <DotsMatrixSpinner size={16} /> : <IconArrowUp size={17} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {contextPopoverPresence.mounted && (
        <div
          className={`popover-backdrop ${contextPopoverPresence.closing ? 'is-closing' : 'is-open'}`}
          onClick={(e) => {
            if (e.target === e.currentTarget && !contextPopoverPresence.closing) nav.popOverlay();
          }}
        >
          <div className={`floating-popover bottom-left ${contextPopoverPresence.closing ? 'is-closing' : ''}`}>
            <button
              type="button"
              className="popover-row"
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
              onClick={() => {
                setText((prev) => (prev ? `${prev}/` : '/'));
                nav.popOverlay();
                setTimeout(() => taRef.current?.focus(), 40);
              }}
            >
              <span className="slash-badge">/</span>
              <span className="popover-row-label">Slash Commands</span>
            </button>
          </div>
        </div>
      )}

      <BottomSheet
        open={projectSheetOpen}
        title="Project"
        centeredTitle
        showDoneButton
        testId="project-sheet"
        onClose={() => {
          setProjectSearch('');
          nav.popOverlay();
        }}
      >
        <div style={{ padding: '0 10px 10px' }}>
          <div className="search-input-box">
            <IconSearch size={16} />
            <input
              type="search"
              placeholder="Search projects..."
              value={projectSearch}
              onChange={(e) => setProjectSearch(e.target.value)}
            />
          </div>
        </div>

        {noProjectOption && (() => {
          const isSel = project?.id === noProjectOption.id && project?.path === noProjectOption.path;
          return (
            <button
              type="button"
              className={`sheet-row ${isSel ? 'selected-row' : ''}`}
              data-testid={`project-option-${noProjectOption.name}`}
              onClick={() => {
                setProject(noProjectOption);
                setProjectSearch('');
                nav.popOverlay();
              }}
            >
              <IconFolder size={18} />
              <div className="sheet-row-main">
                <span>{noProjectOption.name}</span>
              </div>
              {isSel && (
                <span className="sheet-check-blue">
                  <IconCheck size={18} />
                </span>
              )}
            </button>
          );
        })()}

        <div className="project-section-label">New project</div>
        <div className="project-new-actions">
          <button
            type="button"
            className="sheet-row new-project-row"
            data-testid="open-folder-btn"
            onClick={() => nav.pushOverlay('new-open-folder')}
          >
            <IconFolderOpen size={18} />
            <div className="sheet-row-main">
              <span>Open Folder…</span>
              <span className="sheet-row-sub">浏览电脑文件夹并创建项目</span>
            </div>
            <IconChevron dir="right" size={14} />
          </button>
        </div>

        <div className="project-section-label">Projects</div>
        {filteredProjects.length === 0 ? (
          <div className="empty-state">暂无匹配项目</div>
        ) : (
          filteredProjects.map((p) => {
            const isSel = project?.id === p.id && project?.path === p.path;
            return (
              <button
                key={`${p.id}-${p.path}`}
                type="button"
                className={`sheet-row ${isSel ? 'selected-row' : ''}`}
                data-testid={`project-option-${p.name}`}
                onClick={() => {
                  setProject(p);
                  setProjectSearch('');
                  nav.popOverlay();
                }}
              >
                <IconFolder size={18} />
                <div className="sheet-row-main">
                  <span>{p.name}</span>
                  {p.path && <span className="sheet-row-sub">{p.path}</span>}
                </div>
                {isSel && (
                  <span className="sheet-check-blue">
                    <IconCheck size={18} />
                  </span>
                )}
              </button>
            );
          })
        )}
      </BottomSheet>

      <FolderBrowserSheet
        open={folderBrowserOpen}
        agent={agent}
        defaultRoot={agentCaps?.defaultProjectRoot}
        newFolderModalOpen={newFolderModalOpen}
        onRequestNewFolder={() => nav.pushOverlay('new-folder')}
        onCancelNewFolder={() => nav.popOverlay()}
        onProjectCreated={handleProjectCreated}
        onClose={() => nav.popOverlay()}
        onNotify={onNotify}
      />

      <ModelSheet
        open={modelSheetOpen}
        agent={agent}
        models={models}
        selectedModelId={modelId}
        selectedEffort={effort}
        effortOpen={modelEffortOpen}
        effortGroupKey={modelEffortGroupKey}
        onOpenEffort={(key) => nav.pushOverlay(`new-model-effort:${encodeURIComponent(key)}`)}
        onCloseEffort={() => nav.popOverlay()}
        onPopOverlays={nav.popOverlays}
        onSelect={(mId, ef) => {
          setModelId(mId);
          setEffort(ef);
        }}
        onClose={() => nav.popOverlay()}
      />

      <PermissionSheet
        open={permissionSheetOpen}
        agent={agent}
        modes={permissionModes}
        selectedModeId={activePermissionMode?.id}
        desktopDefaultModeId={agentCaps?.currentPermissionModeId || agentCaps?.defaultPermissionModeId}
        onSelect={(mode) => {
          setPermissionModeId(mode.id);
          onNotify(`新会话权限模式：${mode.label}`);
        }}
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
