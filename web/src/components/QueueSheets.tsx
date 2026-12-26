import { useEffect, useRef, useState } from 'react';
import { formatBytes } from '@shared/format';
import { DOCUMENT_FILE_ACCEPT } from '../api';
import { getAppViewportHeight } from '../pwa-viewport';
import {
  cancelPendingFileUpload,
  compressImageFile,
  extractVideoPoster,
  formatVideoDuration,
  tryReadInlineTextFile,
  uploadImageToDesktop,
  uploadLargeFileToDesktop,
  type PendingFile,
  type PendingImage,
  type QueuedMessage,
} from '../hooks/useDrafts';
import { usePresence } from '../hooks/usePresence';
import { BottomSheet } from './BottomSheet';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';
import {
  DotsMatrixSpinner,
  FileTypeIcon,
  IconArrowUp,
  IconChevron,
  IconClose,
  IconEdit,
  IconFile,
  IconGripLines,
  IconImage,
  IconMore,
  IconTrash,
} from './BrandIcons';

interface QueueBarProps {
  items: QueuedMessage[];
  bridgeOnline: boolean;
  sending: boolean;
  onPreviewItem: (item: QueuedMessage) => void;
  onSendNow: (item: QueuedMessage) => void;
  onEditInComposer: (item: QueuedMessage) => void;
  onRemoveItem: (id: string) => void;
  onReorder: (fromIdx: number, toIdx: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
}

function getQueuePreview(item: QueuedMessage): string {
  return (
    item.text.trim().replace(/\s+/g, ' ') ||
    (item.images.length > 0
      ? `[${item.images.length} 张图片]`
      : item.files.length > 0
        ? `[${item.files.length} 个文件]`
        : '空消息')
  );
}

interface RowRectSnapshot {
  top: number;
  bottom: number;
  height: number;
  mid: number;
}

/**
 * Pure symmetric drag-reorder target index calculation:
 * - Moving down advances past each subsequent row whose midpoint `draggedCenter` crosses.
 * - Moving up retreats before each preceding row whose midpoint `draggedCenter` crosses.
 * - Returning back to `fromIdx` (including Row 0 dragged down and back to top) always lands cleanly on `fromIdx`.
 */
export function computeQueueDragTarget(
  snaps: ReadonlyArray<Pick<RowRectSnapshot, 'mid'>>,
  fromIdx: number,
  draggedCenter: number
): number {
  if (snaps.length <= 1 || fromIdx < 0 || fromIdx >= snaps.length) return 0;
  let target = fromIdx;
  for (let i = fromIdx + 1; i < snaps.length; i++) {
    if (draggedCenter > snaps[i].mid) target = i;
    else break;
  }
  if (target !== fromIdx) return target;
  for (let i = fromIdx - 1; i >= 0; i--) {
    if (draggedCenter < snaps[i].mid) target = i;
    else break;
  }
  return target;
}

/**
 * Desktop-aligned queue bar:
 * - Single item: compact row with count + clickable preview (opens full preview sheet) + 3 monochrome icon buttons.
 * - Multiple items (2+): header + chevron (up when collapsed, down when expanded), hairline-separated rows,
 *   clickable text preview, right-aligned drag handle (≡) + ⋯ menu per row, smooth symmetric drag reorder.
 */
export function QueueBar({
  items,
  bridgeOnline,
  sending,
  onPreviewItem,
  onSendNow,
  onEditInComposer,
  onRemoveItem,
  onReorder,
  onDragStateChange,
}: QueueBarProps) {
  const [expanded, setExpanded] = useState(true);
  const [menuState, setMenuState] = useState<{ id: string; top: number; right: number } | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [dragDeltaY, setDragDeltaY] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const rectsRef = useRef<RowRectSnapshot[]>([]);
  const activePointerIdRef = useRef<number | null>(null);
  const dragStartYRef = useRef(0);
  const dragIdxRef = useRef<number | null>(null);
  const dragOverRef = useRef<number | null>(null);
  const dragRowHeightRef = useRef(44);
  const dragBoundsRef = useRef<{ minDy: number; maxDy: number }>({ minDy: -200, maxDy: 200 });
  const justDraggedUntilRef = useRef(0);

  useEffect(() => {
    if (!menuState) return;
    // The single-item compact mode renders no popover; clear any open menu so it cannot reappear
    // stale (with expired coordinates) when a second item is queued later.
    if (items.length < 2 || !items.some((i) => i.id === menuState.id)) {
      setMenuState(null);
    }
  }, [items, menuState]);

  // Trim stale row refs whenever item count shrinks so drag rect snapshots never read detached nodes
  useEffect(() => {
    rowRefs.current.length = items.length;
  }, [items.length]);

  // If items shrink to 0 or 1 while a pointer drag is active, cleanly terminate drag state
  useEffect(() => {
    if (items.length < 2 && dragIdxRef.current !== null) {
      activePointerIdRef.current = null;
      dragIdxRef.current = null;
      dragOverRef.current = null;
      setDragIdx(null);
      setDragOverIdx(null);
      setDragDeltaY(0);
      onDragStateChange?.(false);
    }
  }, [items.length, onDragStateChange]);

  useEffect(() => {
    return () => {
      onDragStateChange?.(false);
    };
  }, [onDragStateChange]);

  const activeMenuItem = menuState ? items.find((i) => i.id === menuState.id) || null : null;
  const menuOpen = Boolean(menuState && activeMenuItem);
  const menuPresence = usePresence(menuOpen, 150);
  const lastMenuRef = useRef<{ item: QueuedMessage; top: number; right: number } | null>(null);
  if (menuOpen && menuState && activeMenuItem) {
    lastMenuRef.current = { item: activeMenuItem, top: menuState.top, right: menuState.right };
  }

  if (items.length === 0) return null;

  // Single-item compact mode: tap text body to view full queued message in QueuePreviewSheet
  if (items.length === 1) {
    const item = items[0];
    const preview = getQueuePreview(item);
    return (
      <div className="queue-bar single" data-testid="queue-bar">
        <div className="queue-single-row" data-testid="queue-item-0">
          <button
            type="button"
            className="queue-item-body queue-single-body queue-body-btn"
            data-testid="queue-body-0"
            onClick={() => onPreviewItem(item)}
          >
            <span className="queue-single-label">1 条排队</span>
            <span className="queue-item-text queue-single-preview">{preview}</span>
            {(item.images.length > 0 || item.files.length > 0) && (
              <span className="queue-single-meta">
                {item.images.length > 0 ? `图${item.images.length}` : ''}
                {item.files.length > 0 ? ` 文${item.files.length}` : ''}
              </span>
            )}
          </button>
          <div className="queue-single-actions">
            <button
              type="button"
              className="queue-icon-btn"
              disabled={!bridgeOnline || sending}
              aria-label="立即发送"
              title="立即发送"
              data-testid="queue-send-now-0"
              onClick={() => onSendNow(item)}
            >
              <IconArrowUp size={15} />
            </button>
            <button
              type="button"
              className="queue-icon-btn"
              aria-label="回到输入框编辑"
              title="回到输入框编辑"
              data-testid="queue-edit-0"
              onClick={() => onEditInComposer(item)}
            >
              <IconEdit size={14} />
            </button>
            <button
              type="button"
              className="queue-icon-btn"
              aria-label="取消排队"
              title="取消排队"
              data-testid="queue-remove-0"
              onClick={() => onRemoveItem(item.id)}
            >
              <IconClose size={15} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Multi-item mode: frozen-rect sortable drag reorder + live sibling shifts + right-side grip & ⋯ menu
  const handleGripPointerDown = (idx: number, e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.button === 2) return;
    e.preventDefault();
    e.stopPropagation();
    setMenuState(null);

    // Snapshot every row's untransformed layout rect ONCE so transforms never poison hit-testing!
    const snapshots: RowRectSnapshot[] = items.map((_, i) => {
      const el = rowRefs.current[i];
      if (!el) return { top: 0, bottom: 0, height: 42, mid: 21 };
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height, mid: r.top + r.height / 2 };
    });
    rectsRef.current = snapshots;
    const own = snapshots[idx];
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    dragRowHeightRef.current = own ? Math.max(36, own.height) : 42;
    // Ensure even a taller row (with attachments) can cross the midpoint of a shorter first/last row.
    dragBoundsRef.current = {
      minDy: first && own ? Math.min(first.top - own.top, first.mid - own.mid - 10) : -200,
      maxDy: last && own ? Math.max(last.bottom - own.bottom, last.mid - own.mid + 10) : 200,
    };

    activePointerIdRef.current = e.pointerId;
    dragStartYRef.current = e.clientY;
    dragIdxRef.current = idx;
    dragOverRef.current = idx;
    setDragIdx(idx);
    setDragOverIdx(idx);
    setDragDeltaY(0);
    onDragStateChange?.(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    navigator.vibrate?.(10);
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (dragIdxRef.current === null || activePointerIdRef.current !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    const rawDy = e.clientY - dragStartYRef.current;
    const { minDy, maxDy } = dragBoundsRef.current;
    const clampedDy = Math.max(minDy, Math.min(maxDy, rawDy));
    setDragDeltaY(clampedDy);

    const snaps = rectsRef.current;
    const draggedCenter = snaps[dragIdxRef.current].mid + clampedDy;
    const target = computeQueueDragTarget(snaps, dragIdxRef.current, draggedCenter);
    if (target !== dragOverRef.current) {
      dragOverRef.current = target;
      setDragOverIdx(target);
      navigator.vibrate?.(6);
    }
  };

  const endGripDrag = (e: React.PointerEvent<HTMLSpanElement>, commit: boolean) => {
    if (dragIdxRef.current === null || activePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    const from = dragIdxRef.current;
    const to = dragOverRef.current;
    activePointerIdRef.current = null;
    dragIdxRef.current = null;
    dragOverRef.current = null;
    justDraggedUntilRef.current = Date.now() + 100;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
    setDragIdx(null);
    setDragOverIdx(null);
    setDragDeltaY(0);
    onDragStateChange?.(false);
    if (commit && from !== null && to !== null && from !== to) {
      onReorder(from, to);
    }
  };

  const isDraggingAny = dragIdx !== null;

  return (
    <div className="queue-bar multi" data-testid="queue-bar">
      <button
        type="button"
        className="queue-bar-head-btn"
        aria-expanded={expanded}
        data-testid="queue-bar-toggle"
        onClick={() => {
          if (isDraggingAny || Date.now() < justDraggedUntilRef.current) return;
          setMenuState(null);
          setExpanded((v) => !v);
        }}
      >
        <span>{items.length} 条排队消息</span>
        <IconChevron dir={expanded ? 'down' : 'up'} size={14} />
      </button>

      {expanded && (
        <div
          ref={listRef}
          className={`queue-bar-list ${isDraggingAny ? 'is-dragging' : ''}`}
        >
          {items.map((item, idx) => {
            const preview = getQueuePreview(item);
            const isDragging = dragIdx === idx;
            let rowTransform: string | undefined;
            if (isDragging) {
              rowTransform = `translate3d(0, ${dragDeltaY}px, 0)`;
            } else if (dragIdx !== null && dragOverIdx !== null) {
              const shift = dragRowHeightRef.current;
              if (dragIdx < dragOverIdx && idx > dragIdx && idx <= dragOverIdx) {
                rowTransform = `translate3d(0, ${-shift}px, 0)`;
              } else if (dragIdx > dragOverIdx && idx >= dragOverIdx && idx < dragIdx) {
                rowTransform = `translate3d(0, ${shift}px, 0)`;
              }
            }
            return (
              <div
                key={item.id}
                ref={(el) => {
                  rowRefs.current[idx] = el;
                }}
                className={`queue-item-row ${isDragging ? 'dragging' : ''} ${isDraggingAny && !isDragging ? 'shifting' : ''}`}
                style={rowTransform ? { transform: rowTransform } : undefined}
                data-testid={`queue-item-${idx}`}
              >
                <button
                  type="button"
                  className="queue-item-body queue-body-btn"
                  data-testid={`queue-body-${idx}`}
                  onClick={() => {
                    if (isDraggingAny || Date.now() < justDraggedUntilRef.current) return;
                    setMenuState(null);
                    onPreviewItem(item);
                  }}
                >
                  <div className="queue-item-text">{preview}</div>
                  {(item.images.length > 0 || item.files.length > 0) && (
                    <div className="queue-item-meta">
                      {item.images.length > 0 && <span>图片 {item.images.length}</span>}
                      {item.files.length > 0 && <span>文件 {item.files.length}</span>}
                    </div>
                  )}
                </button>
                <div className="queue-item-controls">
                  <span
                    className="queue-drag-handle"
                    role="button"
                    aria-label="拖动调整顺序"
                    data-testid={`queue-drag-${idx}`}
                    onContextMenu={(e) => e.preventDefault()}
                    onPointerDown={(e) => handleGripPointerDown(idx, e)}
                    onPointerMove={handleGripPointerMove}
                    onPointerUp={(e) => endGripDrag(e, true)}
                    onPointerCancel={(e) => endGripDrag(e, false)}
                    onLostPointerCapture={(e) => endGripDrag(e, false)}
                  >
                    <IconGripLines size={14} />
                  </span>
                  <button
                    type="button"
                    className="queue-icon-btn"
                    aria-label="更多操作"
                    data-testid={`queue-more-${idx}`}
                    onClick={(e) => {
                      if (isDraggingAny || Date.now() < justDraggedUntilRef.current) return;
                      if (menuState?.id === item.id) {
                        setMenuState(null);
                        return;
                      }
                      const r = e.currentTarget.getBoundingClientRect();
                      const right = Math.max(12, window.innerWidth - r.right);
                      // Open cleanly above the button so it never covers the lower composer or queue rows
                      const popH = 152;
                      const top = r.top > popH + 16 ? r.top - popH - 6 : Math.min(getAppViewportHeight() - popH - 12, r.bottom + 6);
                      setMenuState({ id: item.id, top, right });
                    }}
                  >
                    <IconMore size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Per-Item ⋯ Action Popover anchored directly next to the tapped row */}
      {menuPresence.mounted && lastMenuRef.current && (
        <div
          className={`popover-backdrop ${menuPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="queue-item-popover"
          onClick={(e) => {
            if (e.target === e.currentTarget && !menuPresence.closing) setMenuState(null);
          }}
        >
          <div
            className={`floating-popover queue-action-popover ${menuPresence.closing ? 'is-closing' : ''}`}
            style={{ top: lastMenuRef.current.top, right: lastMenuRef.current.right }}
          >
            <button
              type="button"
              className="popover-row"
              data-testid="queue-menu-send-now"
              disabled={!bridgeOnline || sending}
              onClick={() => {
                setMenuState(null);
                onSendNow(lastMenuRef.current!.item);
              }}
            >
              <IconArrowUp size={15} />
              <span className="popover-row-label">立即发送</span>
            </button>
            <button
              type="button"
              className="popover-row"
              data-testid="queue-menu-edit"
              onClick={() => {
                setMenuState(null);
                onEditInComposer(lastMenuRef.current!.item);
              }}
            >
              <IconEdit size={15} />
              <span className="popover-row-label">回到输入框编辑</span>
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-row danger"
              data-testid="queue-menu-remove"
              onClick={() => {
                setMenuState(null);
                onRemoveItem(lastMenuRef.current!.item.id);
              }}
            >
              <IconTrash size={15} />
              <span className="popover-row-label">取消发送</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface QueuePreviewSheetProps {
  item: QueuedMessage | null;
  index: number;
  total: number;
  bridgeOnline: boolean;
  sending: boolean;
  onSendNow: (item: QueuedMessage) => void;
  onEditInComposer: (item: QueuedMessage) => void;
  onRemoveItem: (id: string) => void;
  onClose: () => void;
}

export function QueuePreviewSheet({
  item,
  index,
  total,
  bridgeOnline,
  sending,
  onSendNow,
  onEditInComposer,
  onRemoveItem,
  onClose,
}: QueuePreviewSheetProps) {
  const lastRef = useRef<{ item: QueuedMessage; index: number; total: number } | null>(null);
  if (item) lastRef.current = { item, index, total };
  const snap = item ? { item, index, total } : lastRef.current;
  if (!snap) return null;

  const cur = snap.item;
  const metaParts: string[] = [snap.total > 1 ? `第 ${snap.index + 1} / ${snap.total} 条` : '1 条排队'];
  if (cur.images.length > 0) metaParts.push(`${cur.images.length} 张图片`);
  if (cur.files.length > 0) metaParts.push(`${cur.files.length} 个文件`);

  return (
    <BottomSheet
      open={Boolean(item)}
      title="排队消息"
      subtitle={metaParts.join(' · ')}
      centeredTitle
      showDoneButton
      testId="queue-preview-sheet"
      onClose={onClose}
    >
      <div className="queue-preview-body">
        <div className="queue-preview-scroll">
          {cur.text.trim() ? (
            <div className="queue-preview-text" data-testid="queue-preview-text">
              {cur.text}
            </div>
          ) : (
            <div className="queue-preview-empty">仅包含附件消息</div>
          )}

          {cur.images.length > 0 && (
            <HorizontalMediaStrip
              stripClassName="composer-attachments-strip queue-preview-media"
              testId="queue-preview-images"
              itemCount={cur.images.length}
            >
              {cur.images.map((img, i) => (
                <div key={img.id || i} className="composer-thumb">
                  <img src={img.dataUrl} alt={img.name || `图片 ${i + 1}`} />
                </div>
              ))}
            </HorizontalMediaStrip>
          )}

          {cur.files.length > 0 && (
            <div className="queue-preview-files">
              {cur.files.map((f) => (
                <div key={f.id} className="composer-file-chip">
                  <FileTypeIcon name={f.name} size={20} className="composer-file-icon" />
                  <div className="composer-file-meta">
                    <span className="composer-file-name">{f.name}</span>
                    {f.sizeBytes > 0 && <span className="composer-file-size">{formatBytes(f.sizeBytes)}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="queue-preview-actions">
          <button
            type="button"
            className="fv-action-btn primary"
            data-testid="queue-preview-send-now"
            disabled={!bridgeOnline || sending}
            onClick={() => {
              onClose();
              onSendNow(cur);
            }}
          >
            <IconArrowUp size={14} />
            <span>立即发送</span>
          </button>
          <button
            type="button"
            className="fv-action-btn"
            data-testid="queue-preview-edit"
            onClick={() => {
              onClose();
              onEditInComposer(cur);
            }}
          >
            <IconEdit size={14} />
            <span>编辑</span>
          </button>
          <button
            type="button"
            className="fv-action-btn danger"
            data-testid="queue-preview-remove"
            onClick={() => {
              onClose();
              onRemoveItem(cur.id);
            }}
          >
            <IconTrash size={14} />
            <span>取消发送</span>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}

interface EditQueueSheetProps {
  item: QueuedMessage | null;
  bridgeOnline: boolean;
  sending: boolean;
  onSave: (id: string, patch: Partial<QueuedMessage>) => void;
  onSendNow: (updated: QueuedMessage) => void;
  onDelete: (id: string) => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

export function EditQueueSheet({
  item,
  bridgeOnline,
  sending,
  onSave,
  onSendNow,
  onDelete,
  onNotify,
  onClose,
}: EditQueueSheetProps) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<PendingImage[]>([]);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const sessionTokenRef = useRef(0);
  const localUploadIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionTokenRef.current += 1;
      for (const uid of localUploadIdsRef.current) cancelPendingFileUpload(uid);
      localUploadIdsRef.current.clear();
    };
  }, []);

  const lastItemRef = useRef<QueuedMessage | null>(null);
  if (item) lastItemRef.current = item;
  const renderedItem = item || lastItemRef.current;

  useEffect(() => {
    // Bump edit-session token and abort any unfinished uploads from a dismissed or switched editing session!
    sessionTokenRef.current += 1;
    for (const uid of localUploadIdsRef.current) cancelPendingFileUpload(uid);
    localUploadIdsRef.current.clear();
    if (!item) return;
    setText(item.text);
    setImages(item.images);
    setFiles(item.files);
  }, [item?.id]);

  if (!renderedItem) return null;

  const uploadingImgs = images.filter((i) => i.uploadStatus === 'uploading').length;
  const uploadingFiles = files.some((f) => f.uploadStatus === 'uploading');
  const readyFiles = files.filter((f) => f.uploadStatus !== 'error' && f.uploadStatus !== 'uploading');
  const isUploading = uploadingImgs > 0 || uploadingFiles;
  const canKeep = Boolean(text.trim() || images.length > 0 || readyFiles.length > 0);

  const handleAttach = async (fileList: FileList) => {
    const token = sessionTokenRef.current;
    const isStale = () => !mountedRef.current || sessionTokenRef.current !== token;

    for (const file of Array.from(fileList)) {
      if (isStale()) return;
      const isImage =
        file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
      const isVideo =
        file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v|3gp)$/i.test(file.name || '');
      if (isImage) {
        try {
          const compressed = await compressImageFile(file, 150_000);
          if (isStale()) return;
          const entry: PendingImage = bridgeOnline ? { ...compressed, uploadStatus: 'uploading' } : compressed;
          setImages((prev) => [...prev, entry]);
          if (bridgeOnline) {
            localUploadIdsRef.current.add(entry.id);
            void uploadImageToDesktop(entry)
              .then((done) => {
                localUploadIdsRef.current.delete(entry.id);
                if (isStale()) return;
                setImages((prev) =>
                  prev.map((x) =>
                    x.id === entry.id
                      ? { ...x, desktopPath: done.desktopPath, uploadStatus: 'ready', uploadError: undefined }
                      : x
                  )
                );
              })
              .catch((err) => {
                localUploadIdsRef.current.delete(entry.id);
                const msg = err instanceof Error ? err.message : '上传失败';
                if (msg === '已取消上传' || isStale()) return;
                setImages((prev) =>
                  prev.map((x) => (x.id === entry.id ? { ...x, uploadStatus: 'error', uploadError: msg } : x))
                );
              });
          }
        } catch (err) {
          if (!isStale()) onNotify(err instanceof Error ? err.message : '图片处理失败');
        }
        continue;
      }

      if (!isVideo) {
        const inlineText = await tryReadInlineTextFile(file);
        if (isStale()) return;
        if (inlineText) {
          setFiles((prev) => [...prev, inlineText]);
          continue;
        }
      }

      if (!bridgeOnline) {
        onNotify(`无法上传 ${file.name}：电脑离线`);
        continue;
      }
      const fid = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const posterInfo = isVideo ? await extractVideoPoster(file) : {};
      if (isStale()) return;
      const entry: PendingFile = {
        id: fid,
        name: file.name || (isVideo ? 'video.mp4' : 'file.bin'),
        mimeType: file.type || (isVideo ? 'video/mp4' : 'application/octet-stream'),
        sizeBytes: file.size,
        kind: isVideo ? 'video' : 'binary',
        posterDataUrl: posterInfo.posterDataUrl,
        durationSec: posterInfo.durationSec,
        uploadStatus: 'uploading',
        uploadProgress: 2,
      };
      setFiles((prev) => [...prev, entry]);
      localUploadIdsRef.current.add(fid);
      void uploadLargeFileToDesktop(fid, file, (pct) => {
        if (!isStale()) {
          setFiles((prev) => prev.map((f) => (f.id === fid ? { ...f, uploadProgress: pct } : f)));
        }
      })
        .then((done) => {
          localUploadIdsRef.current.delete(fid);
          if (isStale()) return;
          setFiles((prev) =>
            prev.map((f) =>
              f.id === fid
                ? { ...f, desktopPath: done.desktopPath, sizeBytes: done.sizeBytes, uploadStatus: 'ready', uploadProgress: 100 }
                : f
            )
          );
        })
        .catch((err) => {
          localUploadIdsRef.current.delete(fid);
          const msg = err instanceof Error ? err.message : '上传失败';
          if (msg === '已取消上传' || isStale()) return;
          setFiles((prev) => prev.map((f) => (f.id === fid ? { ...f, uploadStatus: 'error', uploadError: msg } : f)));
        });
    }
  };

  return (
    <BottomSheet
      open={Boolean(item)}
      title="编辑排队消息"
      centeredTitle
      testId="edit-queue-sheet"
      onClose={onClose}
    >
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleAttach(e.target.files);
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
            void handleAttach(e.target.files);
            e.target.value = '';
          }
        }}
      />

      <div className="edit-queue-body">
        {(images.length > 0 || files.length > 0) && (
          <HorizontalMediaStrip
            stripClassName="composer-attachments-strip"
            itemCount={images.length + files.length}
          >
            {images.map((img, idx) => (
              <div key={img.id} className={`composer-thumb ${img.uploadStatus === 'error' ? 'error' : ''}`}>
                <img src={img.dataUrl} alt={img.name} />
                {img.uploadStatus === 'uploading' && (
                  <div className="thumb-uploading-overlay">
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
                    localUploadIdsRef.current.delete(img.id);
                    setImages((prev) => prev.filter((x) => x.id !== img.id));
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            {files.map((f) => {
              const isErr = f.uploadStatus === 'error';
              return (
                <div key={f.id} className={`composer-file-chip ${isErr ? 'error' : ''}`}>
                  {f.posterDataUrl ? (
                    <div className="composer-video-poster">
                      <img src={f.posterDataUrl} alt={f.name} />
                      <span className="video-play-badge">▶</span>
                    </div>
                  ) : (
                    <FileTypeIcon name={f.name} size={20} className="composer-file-icon" />
                  )}
                  <div className="composer-file-meta">
                    <span className="composer-file-name">{f.name}</span>
                    <span className={`composer-file-size ${isErr ? 'error' : ''}`}>
                      {f.uploadStatus === 'uploading'
                        ? `上传中 ${f.uploadProgress ?? 0}%`
                        : isErr
                          ? f.uploadError || '上传失败'
                          : [formatBytes(f.sizeBytes), formatVideoDuration(f.durationSec)].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="composer-file-del"
                    aria-label="移除文件"
                    onClick={() => {
                      cancelPendingFileUpload(f.id);
                      localUploadIdsRef.current.delete(f.id);
                      setFiles((prev) => prev.filter((x) => x.id !== f.id));
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </HorizontalMediaStrip>
        )}

        <textarea
          className="edit-queue-textarea"
          data-testid="edit-queue-textarea"
          enterKeyHint="enter"
          rows={4}
          placeholder="输入消息内容..."
          value={text}
          onChange={(e) => setText(e.target.value)}
        />

        <div className="edit-queue-attach-row">
          <button type="button" className="edit-queue-chip-btn" onClick={() => mediaInputRef.current?.click()}>
            <IconImage size={15} />
            <span>添加图片/视频</span>
          </button>
          <button type="button" className="edit-queue-chip-btn" onClick={() => fileInputRef.current?.click()}>
            <IconFile size={15} />
            <span>添加文件</span>
          </button>
          {isUploading && (
            <span className="composer-upload-status" style={{ marginBottom: 0 }}>
              <DotsMatrixSpinner size={12} />
              <span>上传中…</span>
            </span>
          )}
        </div>

        <div className="edit-queue-actions">
          <button
            type="button"
            className="edit-queue-btn danger"
            data-testid="edit-queue-delete-btn"
            onClick={() => {
              onDelete(renderedItem.id);
              onClose();
            }}
          >
            <IconTrash size={14} />
            <span>删除</span>
          </button>
          <button
            type="button"
            className="edit-queue-btn"
            data-testid="edit-queue-save-btn"
            disabled={!canKeep || isUploading}
            onClick={() => {
              onSave(renderedItem.id, { text, images, files: readyFiles });
              onNotify('已更新排队消息');
              onClose();
            }}
          >
            保存修改
          </button>
          <button
            type="button"
            className="edit-queue-btn primary"
            data-testid="edit-queue-send-now-btn"
            disabled={!canKeep || isUploading || !bridgeOnline || sending}
            onClick={() => {
              const updated: QueuedMessage = { ...renderedItem, text, images, files: readyFiles };
              onSave(renderedItem.id, { text, images, files: readyFiles });
              onClose();
              onSendNow(updated);
            }}
          >
            <IconArrowUp size={14} />
            <span>立即发送</span>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
