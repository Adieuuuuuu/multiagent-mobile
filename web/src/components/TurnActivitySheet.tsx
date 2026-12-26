import { useEffect, useRef, useState } from 'react';
import { collectStepImageAttachments, formatDuration, isVisibleActivityStep, thinkingStepHeadline } from '@shared/format';
import type { ExecutionStep, StepDetailResult } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { MediaThumbImg } from './MediaThumbImg';
import {
  DotsMatrixSpinner,
  IconCheck,
  IconChevron,
  IconCopy,
  IconEdit,
  IconExpand,
  IconFile,
  IconImage,
  IconSearch,
  IconTerminal,
  IconWarningTriangle,
} from './BrandIcons';

interface TurnActivitySheetProps {
  open: boolean;
  steps: ExecutionStep[];
  durationMs?: number;
  liveStatus?: string;
  /** Codex work-group row tap: open the drawer with this step pre-expanded and scrolled into view. */
  focusStepId?: string;
  onCopy?: (msg: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  /** Fetch the full text of a step whose detail was trimmed for transport. */
  loadStepDetail?: (step: ExecutionStep) => Promise<StepDetailResult | null>;
  /** Identifies the session+message whose steps are shown; changing it clears lazily loaded text. */
  detailScope?: string;
  onClose: () => void;
}

const STEP_RENDER_PAGE = 100;

function toFileUriDisplay(filePath: string): string {
  if (!filePath) return '';
  if (filePath.startsWith('file://')) return filePath;
  const normalized = filePath.replace(/\\/g, '/');
  return `file:///${normalized.replace(/^\/+/, '')}`;
}

/** Render thought prose with crisp inline `code` highlights and **bold** spans (no raw markdown markers!) */
function renderThoughtProse(text: string) {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim());
  return paragraphs.map((para, pi) => {
    const parts = para.split(/(`[^`]+`|\*\*[^*\n]+\*\*)/g);
    return (
      <p key={pi} className="ta-thought-para">
        {parts.map((seg, si) => {
          if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
            return (
              <code key={si} className="ta-inline-code">
                {seg.slice(1, -1)}
              </code>
            );
          }
          if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
            return <strong key={si}>{seg.slice(2, -2)}</strong>;
          }
          return <span key={si}>{seg}</span>;
        })}
      </p>
    );
  });
}

function TimelineNode({ step }: { step: ExecutionStep }) {
  if (step.status === 'error') {
    return (
      <span className="ta-node error">
        <IconWarningTriangle size={14} />
      </span>
    );
  }
  if (step.kind === 'thinking') {
    return (
      <span className={`ta-node dot-wrap ${step.status === 'running' ? 'running' : ''}`}>
        <span className={`ta-dot ${step.status === 'running' ? 'running' : ''}`} />
      </span>
    );
  }
  if (step.status === 'running') {
    return (
      <span className="ta-node running">
        <DotsMatrixSpinner size={13} />
      </span>
    );
  }
  if (step.kind === 'file_edit') {
    return (
      <span className="ta-node">
        <IconEdit size={14} />
      </span>
    );
  }
  if (step.kind === 'command') {
    return (
      <span className="ta-node">
        <IconTerminal size={14} />
      </span>
    );
  }
  if (step.kind === 'file_read') {
    return (
      <span className="ta-node">
        <IconFile size={14} />
      </span>
    );
  }
  if (step.kind === 'search') {
    return (
      <span className="ta-node">
        <IconSearch size={14} />
      </span>
    );
  }
  if (step.kind === 'image_view') {
    return (
      <span className="ta-node">
        <IconImage size={14} />
      </span>
    );
  }
  return (
    <span className="ta-node dot-wrap">
      <span className="ta-dot" />
    </span>
  );
}

export function TurnActivitySheet({
  open,
  steps,
  liveStatus,
  focusStepId,
  onCopy,
  onOpenFilePath,
  loadStepDetail,
  detailScope,
  onClose,
}: TurnActivitySheetProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const focusedOnceRef = useRef<string | null>(null);
  const [wideCmdIds, setWideCmdIds] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [renderLimit, setRenderLimit] = useState(STEP_RENDER_PAGE);
  const [loadedText, setLoadedText] = useState<Record<string, { detail?: string; output?: string }>>({});
  const [loadingDetailIds, setLoadingDetailIds] = useState<Set<string>>(() => new Set());
  const [failedDetailIds, setFailedDetailIds] = useState<Set<string>>(() => new Set());
  const [stepLightbox, setStepLightbox] = useState<{ gallery: LightboxImage[]; index: number } | null>(null);
  const inflightDetailRef = useRef<Set<string>>(new Set());
  const scopeRef = useRef(detailScope);
  const fetchGenRef = useRef(0);

  useEffect(() => {
    if (open) return;
    // Sheet closed: reset pagination and drop transient expansion / lazily loaded text so the
    // next open starts clean (resetting on close rather than open avoids racing focusStepId).
    scopeRef.current = detailScope;
    fetchGenRef.current += 1;
    inflightDetailRef.current.clear();
    setRenderLimit(STEP_RENDER_PAGE);
    setExpandedIds((prev) => (prev.size ? new Set() : prev));
    setLoadedText((prev) => (Object.keys(prev).length ? {} : prev));
    setLoadingDetailIds((prev) => (prev.size ? new Set() : prev));
    setFailedDetailIds((prev) => (prev.size ? new Set() : prev));
    setStepLightbox((prev) => (prev ? null : prev));
  }, [open, detailScope]);

  // Codex work-group row tap: expand the selected step and centre it in the sheet (once per open).
  // Long groups (>100 rows) are paginated: raise the render window until the focused row exists first.
  useEffect(() => {
    if (!open) {
      focusedOnceRef.current = null;
      return;
    }
    if (!focusStepId || focusedOnceRef.current === focusStepId) return;
    const visibleList = steps.filter(isVisibleActivityStep);
    const focusIdx = visibleList.findIndex((s) => s.id === focusStepId);
    if (focusIdx < 0) return;
    if (focusIdx >= renderLimit) {
      setRenderLimit(Math.min(visibleList.length, Math.max(renderLimit + STEP_RENDER_PAGE, focusIdx + 10)));
      return;
    }
    focusedOnceRef.current = focusStepId;
    setExpandedIds((prev) => {
      if (prev.has(focusStepId)) return prev;
      const next = new Set(prev);
      next.add(focusStepId);
      return next;
    });
    const timer = setTimeout(() => {
      rowRefs.current.get(focusStepId)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 140);
    return () => clearTimeout(timer);
  }, [open, focusStepId, detailScope, steps, renderLimit]);

  // While open, a live turn can flush its message/step ids (e.g. Claude cc-live-* → persisted ids).
  // Keep expanded rows (and cached text for step ids that still exist) so a card being read is not collapsed.
  useEffect(() => {
    if (!open || scopeRef.current === detailScope) return;
    scopeRef.current = detailScope;
    fetchGenRef.current += 1;
    inflightDetailRef.current.clear();
    setLoadedText((prev) => {
      const ids = new Set(steps.map((s) => s.id));
      const entries = Object.entries(prev);
      const kept = entries.filter(([id]) => ids.has(id));
      return kept.length === entries.length ? prev : Object.fromEntries(kept);
    });
    setLoadingDetailIds((prev) => (prev.size ? new Set() : prev));
    setFailedDetailIds((prev) => (prev.size ? new Set() : prev));
  }, [detailScope, open, steps]);

  const fetchFullStepDetail = (step: ExecutionStep) => {
    if (!loadStepDetail || !step.detailPartial || inflightDetailRef.current.has(step.id)) return;
    if (loadedText[step.id]) return;
    const scope = scopeRef.current;
    const gen = fetchGenRef.current;
    const stillCurrent = () => scopeRef.current === scope && fetchGenRef.current === gen;
    inflightDetailRef.current.add(step.id);
    setLoadingDetailIds((prev) => new Set(prev).add(step.id));
    setFailedDetailIds((prev) => {
      if (!prev.has(step.id)) return prev;
      const next = new Set(prev);
      next.delete(step.id);
      return next;
    });
    void loadStepDetail(step)
      .then((res) => {
        if (!stillCurrent()) return;
        if (!res || (res.detail === undefined && res.output === undefined)) {
          setFailedDetailIds((prev) => new Set(prev).add(step.id));
          return;
        }
        setLoadedText((prev) => ({ ...prev, [step.id]: { detail: res.detail, output: res.output } }));
      })
      .catch(() => {
        if (stillCurrent()) setFailedDetailIds((prev) => new Set(prev).add(step.id));
      })
      .finally(() => {
        if (!stillCurrent()) return;
        inflightDetailRef.current.delete(step.id);
        setLoadingDetailIds((prev) => {
          if (!prev.has(step.id)) return prev;
          const next = new Set(prev);
          next.delete(step.id);
          return next;
        });
      });
  };

  // A row already expanded can become `detailPartial` after a live refresh or scope switch; start its
  // lazy fetch without waiting for the user to collapse and re-expand.
  useEffect(() => {
    if (!open || !loadStepDetail) return;
    const stepById = new Map(steps.map((s) => [s.id, s]));
    for (const id of expandedIds) {
      const step = stepById.get(id);
      if (!step || !step.detailPartial || loadedText[id] || failedDetailIds.has(id)) continue;
      fetchFullStepDetail(step);
    }
    // fetchFullStepDetail reads current state from this render's closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, steps, expandedIds, loadStepDetail, loadedText, failedDetailIds]);

  // Filter out internal status/plan bookkeeping rows so timeline matches official Turn activity cleanly
  const visibleSteps = steps.filter(isVisibleActivityStep);
  // While a turn is running the newest step is what the user wants to see, so render from the tail.
  const tailMode = Boolean(liveStatus);
  const shownSteps = tailMode
    ? visibleSteps.length > renderLimit
      ? visibleSteps.slice(-renderLimit)
      : visibleSteps
    : visibleSteps.length > renderLimit
      ? visibleSteps.slice(0, renderLimit)
      : visibleSteps;
  const remainingSteps = visibleSteps.length - shownSteps.length;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopyCmd = (id: string, cmd: string) => {
    navigator.clipboard?.writeText(cmd).catch(() => {});
    setCopiedId(id);
    onCopy?.('已复制命令');
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
  };

  const openStepImage = (stepId: string, attIdx: number) => {
    const all = collectStepImageAttachments(steps);
    const pos = all.findIndex((e) => e.stepId === stepId && e.attIdx === attIdx);
    if (pos < 0) return;
    setStepLightbox({
      gallery: all.map((e) => ({
        dataUrl: e.fullSrc,
        thumbUrl: e.thumbSrc,
        name: e.name,
        mimeType: e.mimeType,
        sizeBytes: e.sizeBytes,
      })),
      index: pos,
    });
  };

  return (
    <>
    <BottomSheet
      open={open}
      title="Turn activity"
      centeredTitle
      showDoneButton
      testId="turn-activity-sheet"
      onClose={onClose}
    >
      <div className="ta-timeline" data-testid="turn-activity-timeline">
        {visibleSteps.length === 0 && liveStatus && (
          <div className="ta-row">
            <div className="ta-rail">
              <span className="ta-node dot-wrap running">
                <span className="ta-dot running" />
              </span>
            </div>
            <div className="ta-main">
              <div className="ta-head-btn">
                <div className="ta-head-content">
                  <div className="ta-thinking-headline">{liveStatus.trim() || 'Thinking'}</div>
                </div>
                <div className="ta-head-right">
                  <span className="ta-status-running">Running</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {tailMode && remainingSteps > 0 && (
          <button
            type="button"
            className="ta-more-btn is-top"
            data-testid="turn-activity-more-earlier"
            onClick={() => setRenderLimit((n) => n + STEP_RENDER_PAGE * 2)}
          >
            Show {remainingSteps} earlier steps
          </button>
        )}

        {shownSteps.map((step, idx) => {
          const isLast = tailMode ? idx === shownSteps.length - 1 : idx === shownSteps.length - 1 && remainingSteps === 0;
          const isThinking = step.kind === 'thinking';
          const isEdit = step.kind === 'file_edit';
          const isCommand = step.kind === 'command';
          const isError = step.status === 'error';
          const isRunning = step.status === 'running';

          const stepDurMs =
            step.durationMs ??
            (step.startedAt && step.completedAt && step.completedAt > step.startedAt
              ? step.completedAt - step.startedAt
              : undefined);
          const stepDurLabel = formatDuration(stepDurMs);

          const fileUri = step.filePath ? toFileUriDisplay(step.filePath) : '';
          const loaded = loadedText[step.id];
          const lazyLoadable = Boolean(step.detailPartial && loadStepDetail);
          const lazyLoading = lazyLoadable && loadingDetailIds.has(step.id);
          const lazyFailed = lazyLoadable && failedDetailIds.has(step.id);
          const propDetail = step.detail || '';
          const loadedDetail = loaded?.detail || '';
          // Keep live growth visible: prefer fresh prop text once it's complete or longer than the cached fetch.
          const fullDetail = step.detailPartial
            ? loadedDetail.length > propDetail.length
              ? loadedDetail
              : propDetail
            : propDetail || loadedDetail;
          const propOutput = step.output || '';
          const loadedOutput = loaded?.output || '';
          const fullOutput = step.detailPartial
            ? loadedOutput.length > propOutput.length
              ? loadedOutput
              : propOutput
            : propOutput || loadedOutput;
          // Lightweight compacted commands keep their description in `title`; don't render it as `$ command`
          // before the real command text is lazily loaded.
          const cmdText = isCommand ? (fullDetail || (lazyLoadable ? '' : step.title || '')).trim() : '';
          const copyCmdText = !isCommand
            ? ''
            : lazyLoadable
              ? loaded?.detail !== undefined
                ? loaded.detail.trim()
                : loaded && !propDetail
                  ? (step.title || '').trim()
                  : ''
              : (fullDetail || step.title || '').trim();
          const thoughtText = isThinking ? fullDetail.trim() : '';
          const canLoadThought = isThinking && lazyLoadable;
          const isThoughtLoading = isThinking && lazyLoading;
          const thoughtFailed = isThinking && lazyFailed;
          const stepImages = collectStepImageAttachments([step]);

          const hasExpandableBody = Boolean(
            stepImages.length > 0 ||
              (isThinking && (thoughtText || canLoadThought)) ||
              (isEdit && (fileUri || step.added !== undefined || step.removed !== undefined)) ||
              (isCommand && (cmdText || fullOutput || lazyLoadable)) ||
              (!isThinking && !isEdit && !isCommand && (fullDetail || fullOutput || lazyLoadable))
          );

          const isExpanded = expandedIds.has(step.id);
          const isWide = wideCmdIds.has(step.id);

          return (
            <div
              key={step.id}
              ref={(el) => {
                if (el) rowRefs.current.set(step.id, el);
                else rowRefs.current.delete(step.id);
              }}
              className={`ta-row ${isLast ? 'is-last' : ''}`}
              data-step-id={step.id}
            >
              <div className="ta-rail">
                <TimelineNode step={step} />
                {!isLast && <span className="ta-line" />}
              </div>

              <div className="ta-main">
                <button
                  type="button"
                  className={`ta-head-btn ${hasExpandableBody ? 'clickable' : ''}`}
                  onClick={() => {
                    if (!hasExpandableBody) return;
                    toggleExpand(step.id);
                    if (!isExpanded) fetchFullStepDetail(step);
                  }}
                >
                  <div className="ta-head-content">
                    {isThinking ? (
                      <div className="ta-thinking-headline">
                        {thinkingStepHeadline({ title: step.title, detail: thoughtText || step.detail })}
                      </div>
                    ) : (
                      <div className={`ta-title ${isError ? 'error' : ''}`}>
                        {isCommand ? step.title || cmdText : step.title}
                        {isEdit && (step.added !== undefined || step.removed !== undefined) && (
                          <span className="ta-edit-inline-stats">
                            {(step.added || 0) > 0 && <span className="diff-add"> +{step.added}</span>}
                            {(step.removed || 0) > 0 && <span className="diff-del"> -{step.removed}</span>}
                          </span>
                        )}
                      </div>
                    )}
                    {fileUri && !isThinking && <div className="ta-file-uri-sub">{fileUri}</div>}
                  </div>

                  <div className="ta-head-right">
                    {isRunning && <span className="ta-status-running">Running</span>}
                    {isError && <span className="ta-status-failed">Failed</span>}
                    {!isRunning && !isError && isThinking && stepDurLabel && (
                      <span className="ta-dur-label">{stepDurLabel}</span>
                    )}
                    {hasExpandableBody && <IconChevron dir={isExpanded ? 'down' : 'right'} size={14} />}
                  </div>
                </button>

                {/* Tool-result screenshots (Read images / sent files) */}
                {isExpanded && stepImages.length > 0 && (
                  <HorizontalMediaStrip
                    stripClassName="composer-attachments-strip msg-attachments-strip ta-step-attachments"
                    testId={`step-attachments-${step.id}`}
                    itemCount={stepImages.length}
                  >
                    {stepImages.map((entry, imgIdx) => (
                      <button
                        key={`${entry.stepId}-${entry.attIdx}-${imgIdx}`}
                        type="button"
                        className="composer-thumb msg-attachments-thumb"
                        data-testid={`step-img-${step.id}-${entry.attIdx}`}
                        aria-label={`${entry.name || '图片'}，第 ${imgIdx + 1}/${stepImages.length} 张`}
                        onClick={() => openStepImage(entry.stepId, entry.attIdx)}
                      >
                        <MediaThumbImg src={entry.thumbSrc} alt={entry.name || 'tool image'} />
                        {stepImages.length > 1 && (
                          <span className="thumb-index-badge">
                            {imgIdx + 1}/{stepImages.length}
                          </span>
                        )}
                      </button>
                    ))}
                  </HorizontalMediaStrip>
                )}

                {/* Expanded Thought Card (auto height up to a scrollable cap; full chain loaded on demand) */}
                {isExpanded && isThinking && hasExpandableBody && (
                  <div className="ta-thought-card" data-testid={`thought-card-${step.id}`}>
                    {thoughtText ? renderThoughtProse(thoughtText) : null}
                    {canLoadThought && isThoughtLoading && (
                      <div className="ta-thought-placeholder">正在加载完整思维链…</div>
                    )}
                    {canLoadThought && thoughtFailed && !isThoughtLoading && (
                      <button
                        type="button"
                        className="ta-thought-placeholder ta-thought-retry"
                        onClick={() => fetchFullStepDetail(step)}
                      >
                        无法加载完整思维链，点击此行重试
                      </button>
                    )}
                    {canLoadThought && !isThoughtLoading && !thoughtFailed && !thoughtText && !loaded && (
                      <div className="ta-thought-placeholder">正在加载完整思维链…</div>
                    )}
                  </div>
                )}

                {/* Expanded File Edit Card (Screenshots #5, #21, #22) */}
                {isExpanded && isEdit && (
                  <div className="ta-edit-card">
                    {fileUri && (
                      <button
                        type="button"
                        className="ta-edit-uri-chip"
                        onClick={() => step.filePath && onOpenFilePath?.(step.filePath)}
                      >
                        {fileUri}
                      </button>
                    )}
                    {(step.added !== undefined || step.removed !== undefined) && (
                      <div className="ta-edit-line-stats">
                        +{step.added || 0} / -{step.removed || 0} lines
                      </div>
                    )}
                  </div>
                )}

                {/* Expanded Command Shell Card (Screenshots #13, #18) */}
                {isExpanded && isCommand && (
                  <div className={`ta-cmd-card ${isWide ? 'wide' : ''}`}>
                    <div className="ta-cmd-head">
                      <span className="ta-cmd-lang">
                        {/(?:^|\b)(?:pwsh|powershell)(?:\.exe)?\b|Get-Content|Get-ChildItem|Select-String|\$ErrorActionPreference|\$PSVersionTable/i.test(
                          cmdText
                        )
                          ? 'pwsh'
                          : 'sh'}
                      </span>
                      <div className="ta-cmd-actions">
                        <button
                          type="button"
                          className="ta-cmd-btn"
                          disabled={!copyCmdText}
                          onClick={() => handleCopyCmd(step.id, copyCmdText)}
                        >
                          {copiedId === step.id ? <IconCheck size={13} /> : <IconCopy size={13} />}
                          <span>{copiedId === step.id ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          className="ta-cmd-icon-btn"
                          aria-label="展开命令"
                          onClick={() =>
                            setWideCmdIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(step.id)) next.delete(step.id);
                              else next.add(step.id);
                              return next;
                            })
                          }
                        >
                          <IconExpand size={13} />
                        </button>
                      </div>
                    </div>
                    {cmdText && (
                      <pre className="ta-cmd-pre">
                        <span className="ta-cmd-prompt">$ </span>
                        {cmdText}
                      </pre>
                    )}
                    {fullOutput && <pre className="ta-cmd-output">{fullOutput}</pre>}
                    {lazyLoadable && lazyLoading && (
                      <div className="ta-thought-placeholder">正在加载完整命令与输出…</div>
                    )}
                    {lazyLoadable && lazyFailed && !lazyLoading && (
                      <button
                        type="button"
                        className="ta-thought-placeholder ta-thought-retry"
                        onClick={() => fetchFullStepDetail(step)}
                      >
                        无法加载命令详情，点击此行重试
                      </button>
                    )}
                    {lazyLoadable &&
                      !lazyLoading &&
                      !lazyFailed &&
                      !loaded &&
                      !propDetail &&
                      !propOutput && (
                        <div className="ta-thought-placeholder">正在加载完整命令与输出…</div>
                      )}
                  </div>
                )}

                {/* Other Tool / File Read / Search Detail */}
                {isExpanded && !isThinking && !isEdit && !isCommand && (
                  <div className="ta-edit-card">
                    {fullDetail && <pre className="ta-generic-pre">{fullDetail}</pre>}
                    {fullOutput && <pre className="ta-cmd-output">{fullOutput}</pre>}
                    {lazyLoadable && lazyLoading && (
                      <div className="ta-thought-placeholder">正在加载工具详情…</div>
                    )}
                    {lazyLoadable && lazyFailed && !lazyLoading && (
                      <button
                        type="button"
                        className="ta-thought-placeholder ta-thought-retry"
                        onClick={() => fetchFullStepDetail(step)}
                      >
                        无法加载工具详情，点击此行重试
                      </button>
                    )}
                    {lazyLoadable &&
                      !lazyLoading &&
                      !lazyFailed &&
                      !loaded &&
                      !propDetail &&
                      !propOutput && (
                        <div className="ta-thought-placeholder">正在加载工具详情…</div>
                      )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {!tailMode && remainingSteps > 0 && (
          <button
            type="button"
            className="ta-more-btn"
            data-testid="turn-activity-more"
            onClick={() => setRenderLimit((n) => n + STEP_RENDER_PAGE * 2)}
          >
            Show {remainingSteps} more steps
          </button>
        )}
      </div>
    </BottomSheet>
    <ImageLightbox
      image={stepLightbox ? stepLightbox.gallery[stepLightbox.index] || null : null}
      gallery={stepLightbox?.gallery}
      initialIndex={stepLightbox?.index || 0}
      onClose={() => setStepLightbox(null)}
      onNotify={onCopy}
    />
    </>
  );
}
