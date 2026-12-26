import { useEffect, useRef, useState } from 'react';
import { formatExactTime, isVisibleActivityStep, summarizeActivitySteps } from '@shared/format';
import type { ChatMessage, ExecutionStep, SessionDetail, SubagentItem } from '@shared/protocol';
import { api } from '../api';
import { BottomSheet } from './BottomSheet';
import { MediaThumbImg } from './MediaThumbImg';
import {
  DotsMatrixSpinner,
  IconBack,
  IconCheck,
  IconChevron,
  IconCircleCheck,
  IconCopy,
  IconEdit,
  IconLayers,
  IconWarningTriangle,
} from './BrandIcons';
import { CollapsibleUserText } from './CollapsibleUserText';
import { MarkdownBody } from './MarkdownBody';
import { TurnActivitySheet } from './TurnActivitySheet';

interface SubagentsSheetProps {
  open: boolean;
  subagents: SubagentItem[];
  onSelectSubagent: (item: SubagentItem) => void;
  onClose: () => void;
}

export function SubagentsSheet({ open, subagents, onSelectSubagent, onClose }: SubagentsSheetProps) {
  const running = subagents
    .filter((s) => s.status === 'running')
    .sort((a, b) => (b.startedAt || b.updatedAt || 0) - (a.startedAt || a.updatedAt || 0));
  const idle = subagents
    .filter((s) => s.status !== 'running')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const renderRow = (sa: SubagentItem) => {
    const isRunning = sa.status === 'running';
    const isFailed = sa.status === 'failed';
    const snippet = sa.preview || sa.promptPreview || '';
    return (
      <button
        key={sa.id}
        type="button"
        className="subagent-card-row"
        data-testid={`subagent-row-${sa.id}`}
        onClick={() => onSelectSubagent(sa)}
      >
        <span className={`subagent-status-icon ${isRunning ? 'running' : sa.status}`}>
          {isRunning ? (
            <DotsMatrixSpinner size={15} />
          ) : isFailed ? (
            <IconWarningTriangle size={15} />
          ) : (
            <IconCircleCheck size={16} />
          )}
        </span>
        <div className="subagent-card-main">
          <div className="subagent-card-role">{sa.role}</div>
          <div className={`subagent-card-status ${isRunning ? 'running' : isFailed ? 'failed' : ''}`}>
            {isRunning ? 'Running' : isFailed ? 'Failed' : 'Completed'}
            {sa.typeName && sa.typeName !== 'codex' && sa.typeName !== 'subagent' && sa.typeName !== sa.role
              ? ` · ${sa.typeName}`
              : ''}
          </div>
          {snippet && <div className="subagent-card-preview">{snippet}</div>}
        </div>
        <IconChevron dir="right" size={15} />
      </button>
    );
  };

  return (
    <BottomSheet
      open={open}
      title="Subagents"
      testId="subagents-sheet"
      onClose={onClose}
    >
      {subagents.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          本会话暂无子 Agent 记录
        </div>
      ) : (
        <div className="subagents-sheet-body">
          {running.length > 0 && (
            <div className="subagents-group" data-testid="subagents-group-running">
              <div className="subagents-group-label">Running &nbsp;{running.length}</div>
              {running.map(renderRow)}
            </div>
          )}

          {idle.length > 0 && (
            <div className="subagents-group" data-testid="subagents-group-idle">
              <div className="subagents-group-label">Idle &nbsp;{idle.length}</div>
              {idle.map(renderRow)}
            </div>
          )}
        </div>
      )}
    </BottomSheet>
  );
}

interface SubagentDetailOverlayProps {
  subagent: SubagentItem | null;
  activityTarget: string | null;
  onOpenActivity: (target: string) => void;
  onCloseActivity: () => void;
  onOpenLink?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

function summarizeSubSteps(steps: ExecutionStep[]): { text: string; failedCount: number; singleEdit: boolean } | null {
  const real = steps.filter(isVisibleActivityStep);
  if (real.length === 0) return null;
  const failedCount = real.filter((s) => s.status === 'error').length;
  const nonThinking = real.filter((s) => s.kind !== 'thinking');
  if (nonThinking.length === 1 && nonThinking[0].kind === 'file_edit') {
    return {
      text: failedCount > 0 ? `${nonThinking[0].title} · ${failedCount} failed` : nonThinking[0].title,
      failedCount,
      singleEdit: true,
    };
  }
  const summary = summarizeActivitySteps(real);
  if (summary.text) {
    return { text: summary.text, failedCount, singleEdit: false };
  }
  const thinkingCount = real.filter((s) => s.kind === 'thinking').length;
  const text = thinkingCount > 0 ? `Thought (${thinkingCount})` : `${real.length} steps`;
  return { text: failedCount > 0 ? `${text} · ${failedCount} failed` : text, failedCount, singleEdit: false };
}

export function SubagentDetailOverlay({
  subagent,
  activityTarget,
  onOpenActivity,
  onCloseActivity,
  onOpenLink,
  onOpenFilePath,
  onClose,
  onNotify,
}: SubagentDetailOverlayProps) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const prevSidRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const sid = subagent?.sessionId;
    const sidChanged = prevSidRef.current !== sid;
    prevSidRef.current = sid;

    if (!sid) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    // Only clear existing detail & show skeleton when switching to a DIFFERENT subagent (NEVER flash blank when status flips running -> completed!)
    if (sidChanged) {
      setDetail(null);
      setLoading(true);
      setError(null);
      setLoadingEarlier(false);
    }

    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await api.getSessionDetail(sid, { limit: 60 });
        if (!cancelled) {
          // Preserve already-paginated earlier history (e.g. initial assignment prompt) when live polling refreshes tail!
          setDetail((prev) => {
            if (prev && prev.summary.id === sid && prev.oldestIndex < res.detail.oldestIndex) {
              const incomingIds = new Set(res.detail.messages.map((m) => m.id));
              const earlier = prev.messages.filter((m) => !incomingIds.has(m.id));
              return {
                ...res.detail,
                messages: [...earlier, ...res.detail.messages],
                oldestIndex: prev.oldestIndex,
                hasMoreBefore: prev.hasMoreBefore,
              };
            }
            return res.detail;
          });
          setError(null);
          const isDetailActive =
            res.detail.summary.status === 'running' || res.detail.summary.status === 'waiting';
          if (isDetailActive) {
            if (!pollTimer && !cancelled) {
              pollTimer = setInterval(() => {
                void load();
              }, 2200);
            }
          } else if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载子 Agent 记录失败');
        }
      } finally {
        inFlight = false;
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    if (subagent?.status === 'running') {
      pollTimer = setInterval(() => {
        void load();
      }, 2200);
    }

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [subagent?.sessionId, subagent?.status]);

  const lastSubagentRef = useRef<SubagentItem | null>(null);
  if (subagent) lastSubagentRef.current = subagent;
  const [mounted, setMounted] = useState(Boolean(subagent));
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (subagent) {
      setMounted(true);
      setClosing(false);
    } else if (mounted) {
      setClosing(true);
      const t = setTimeout(() => {
        setMounted(false);
        setClosing(false);
      }, 210);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [Boolean(subagent)]);

  const renderedSubagent = subagent || lastSubagentRef.current;
  if (!mounted || !renderedSubagent) return null;

  const isRunning = detail
    ? detail.summary.status === 'running' || detail.summary.status === 'waiting'
    : renderedSubagent.status === 'running';
  const allMessages: ChatMessage[] = detail?.messages || [];
  const assistantMessages: ChatMessage[] = allMessages.filter((m) => m.role === 'assistant');
  const renderableUserMessages = allMessages.filter(
    (m) => m.role === 'user' && (m.content.trim().length > 0 || (m.attachments?.length || 0) > 0)
  );
  const hasUserPromptMsg = renderableUserMessages.length > 0;
  // Only mark the first loaded user message as the initial Prompt when we have reached the start of history!
  const firstUserMsgId = !detail?.hasMoreBefore ? renderableUserMessages[0]?.id : undefined;
  const encryptedPromptNote =
    !hasUserPromptMsg && detail?.capabilities?.note && /加密/.test(detail.capabilities.note)
      ? detail.capabilities.note
      : undefined;

  const handleLoadEarlier = async () => {
    const targetSid = renderedSubagent.sessionId;
    if (!targetSid || !detail?.hasMoreBefore || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const res = await api.getSessionDetail(targetSid, {
        before: detail.oldestIndex,
        limit: 60,
      });
      if (prevSidRef.current !== targetSid) return;
      setDetail((prev) => {
        if (!prev || prev.summary.id !== targetSid) return prev;
        const existingIds = new Set(prev.messages.map((m) => m.id));
        const older = res.detail.messages.filter((m) => !existingIds.has(m.id));
        return {
          ...prev,
          messages: [...older, ...prev.messages],
          oldestIndex: res.detail.oldestIndex,
          hasMoreBefore: res.detail.hasMoreBefore,
        };
      });
    } catch (err) {
      if (prevSidRef.current === targetSid) {
        onNotify(err instanceof Error ? err.message : '加载更早记录失败');
      }
    } finally {
      if (prevSidRef.current === targetSid) setLoadingEarlier(false);
    }
  };

  // Derive live TurnActivitySheet steps reactively from detail (History-stack backed!)
  const activeActivity = activityTarget
    ? activityTarget === 'live'
      ? {
          steps: assistantMessages[assistantMessages.length - 1]?.steps || [],
          liveStatus: isRunning ? detail?.liveStatus || 'Running...' : undefined,
          messageId: assistantMessages[assistantMessages.length - 1]?.id,
        }
      : (() => {
          const matched = assistantMessages.find((m) => m.id === activityTarget);
          const isLast = assistantMessages[assistantMessages.length - 1]?.id === activityTarget;
          return {
            steps: matched?.steps || [],
            liveStatus: isRunning && isLast ? detail?.liveStatus || 'Running...' : undefined,
            messageId: matched?.id,
          };
        })()
    : null;

  const handleStop = async () => {
    if (!renderedSubagent.sessionId || renderedSubagent.canStop === false || stopping) return;
    setStopping(true);
    try {
      await api.cancelTurn(renderedSubagent.sessionId);
      onNotify(`已停止子 Agent：${renderedSubagent.role}`);
      const res = await api.getSessionDetail(renderedSubagent.sessionId, { limit: 60 }).catch(() => null);
      if (res) setDetail(res.detail);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '停止子 Agent 失败');
    } finally {
      setStopping(false);
    }
  };

  return (
    <div
      className={`subagent-detail-overlay ${closing ? 'is-closing' : 'is-open'}`}
      role="dialog"
      aria-modal="true"
      aria-label={renderedSubagent.role}
      data-testid="subagent-detail-view"
    >
      <div className="chat-top-zone">
        <header className="top-bar chat-top-bar">
          <div className="top-bar-left">
            <button
              type="button"
              className="circle-top-btn"
              aria-label="返回会话"
              data-testid="subagent-back-btn"
              onClick={onClose}
            >
              <IconBack size={19} />
            </button>
            <div className="chat-header-meta">
              <div className="chat-header-title">{renderedSubagent.role}</div>
            </div>
          </div>
        </header>
      </div>

      <div className="chat-scroll subagent-detail-scroll">
        {loading && !detail && (
          <div style={{ paddingTop: 12 }}>
            {[1, 2].map((n) => (
              <div key={n} style={{ marginBottom: 20 }}>
                <div className="skeleton-line" style={{ width: '65%', height: 15, marginBottom: 10 }} />
                <div className="skeleton-line" style={{ width: '90%', height: 14, marginBottom: 8 }} />
              </div>
            ))}
          </div>
        )}

        {error && <div className="status-banner error">{error}</div>}

        {!renderedSubagent.sessionId && (
          <div className="msg-assistant" data-testid="subagent-detail-fallback">
            <p style={{ color: 'var(--text-secondary)', fontSize: 14 }}>
              状态：{renderedSubagent.status === 'running' ? '运行中' : renderedSubagent.status === 'failed' ? '失败' : '已完成'}
              {renderedSubagent.typeName ? ` · ${renderedSubagent.typeName}` : ''}
            </p>
            {renderedSubagent.preview ? (
              <MarkdownBody
                text={renderedSubagent.preview}
                onOpenLink={onOpenLink}
                onOpenFilePath={onOpenFilePath}
              />
            ) : renderedSubagent.promptPreview ? (
              <p className="subagent-detail-prompt">{renderedSubagent.promptPreview}</p>
            ) : null}
          </div>
        )}

        {detail?.hasMoreBefore && (
          <div className="subagent-load-earlier-wrap">
            <button
              type="button"
              className="load-more-btn"
              disabled={loadingEarlier}
              data-testid="subagent-load-earlier-btn"
              onClick={() => void handleLoadEarlier()}
            >
              {loadingEarlier ? '加载中…' : '加载更早消息（查看初始任务指令）'}
            </button>
          </div>
        )}

        {detail && !hasUserPromptMsg && renderedSubagent.promptPreview && (
          <div className="msg-block" data-role="user" data-testid="subagent-prompt-fallback">
            <div className="subagent-prompt-card">
              <div className="subagent-prompt-head">
                <span className="subagent-prompt-label">Prompt</span>
                <button
                  type="button"
                  className="msg-action-btn"
                  aria-label="复制任务指令"
                  onClick={() => {
                    navigator.clipboard?.writeText(renderedSubagent.promptPreview || '').catch(() => {});
                    setCopiedId('prompt-fallback');
                    onNotify('已复制任务指令');
                    setTimeout(() => setCopiedId(null), 1400);
                  }}
                >
                  {copiedId === 'prompt-fallback' ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </button>
              </div>
              <CollapsibleUserText
                key={renderedSubagent.id}
                text={renderedSubagent.promptPreview}
                collapsedHeightPx={136}
              />
            </div>
          </div>
        )}

        {detail && !hasUserPromptMsg && !renderedSubagent.promptPreview && encryptedPromptNote && (
          <div className="subagent-prompt-note" data-testid="subagent-encrypted-note">
            {encryptedPromptNote}
          </div>
        )}

        {allMessages.map((msg) => {
          if (msg.role === 'user') {
            const promptText = msg.content.trim();
            const promptImages = (msg.attachments || []).filter((a) => a.kind === 'image' && (a.thumbUrl || a.dataUrl || a.fullUrl));
            if (!promptText && promptImages.length === 0) return null;
            const isInitial = msg.id === firstUserMsgId;
            return (
              <div
                key={msg.id}
                className="msg-block"
                data-role="user"
                data-testid={isInitial ? 'subagent-initial-prompt' : 'subagent-followup-prompt'}
              >
                <div className="subagent-prompt-card">
                  <div className="subagent-prompt-head">
                    <span className="subagent-prompt-label">{isInitial ? 'Prompt' : 'Follow-up'}</span>
                    <span className="subagent-prompt-meta">
                      {msg.timestamp > 0 && <span>{formatExactTime(msg.timestamp)}</span>}
                      {promptText && (
                        <button
                          type="button"
                          className="msg-action-btn"
                          aria-label="复制任务指令"
                          onClick={() => {
                            navigator.clipboard?.writeText(promptText).catch(() => {});
                            setCopiedId(msg.id);
                            onNotify('已复制任务指令');
                            setTimeout(() => setCopiedId(null), 1400);
                          }}
                        >
                          {copiedId === msg.id ? <IconCheck size={14} /> : <IconCopy size={14} />}
                        </button>
                      )}
                    </span>
                  </div>
                  {promptImages.length > 0 && (
                    <div className="composer-attachments-strip msg-attachments-strip" style={{ marginBottom: promptText ? 6 : 0 }}>
                      {promptImages.map((att, idx) => (
                        <div key={idx} className="composer-thumb msg-attachments-thumb">
                          <MediaThumbImg src={att.thumbUrl || att.dataUrl || att.fullUrl!} alt={att.name || 'image'} />
                          {promptImages.length > 1 && (
                            <span className="thumb-index-badge">
                              {idx + 1}/{promptImages.length}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {promptText && <CollapsibleUserText key={msg.id} text={promptText} collapsedHeightPx={136} />}
                </div>
              </div>
            );
          }

          const stepInfo = msg.steps && msg.steps.length > 0 ? summarizeSubSteps(msg.steps) : null;
          return (
            <div key={msg.id} className="msg-block" data-role="assistant">
              <div className="msg-assistant">
                {stepInfo && (
                  <button
                    type="button"
                    className={`inline-activity-row ${stepInfo.failedCount > 0 ? 'has-error' : ''}`}
                    onClick={() => onOpenActivity(msg.id)}
                  >
                    {stepInfo.failedCount > 0 ? (
                      <IconWarningTriangle size={14} />
                    ) : stepInfo.singleEdit ? (
                      <IconEdit size={14} />
                    ) : (
                      <IconLayers size={14} />
                    )}
                    <span className="inline-activity-text">{stepInfo.text}</span>
                    <IconChevron dir="right" size={13} />
                  </button>
                )}

                {msg.content && (
                  <MarkdownBody
                    text={msg.content}
                    onOpenLink={onOpenLink}
                    onOpenFilePath={onOpenFilePath}
                  />
                )}

                {!msg.pending && (
                  <div className="msg-meta-bar">
                    {msg.content && (
                      <button
                        type="button"
                        className="msg-action-btn"
                        aria-label="复制"
                        onClick={() => {
                          navigator.clipboard?.writeText(msg.content).catch(() => {});
                          setCopiedId(msg.id);
                          onNotify('已复制子 Agent 回复');
                          setTimeout(() => setCopiedId(null), 1400);
                        }}
                      >
                        {copiedId === msg.id ? <IconCheck size={15} /> : <IconCopy size={15} />}
                      </button>
                    )}
                    <span>{formatExactTime(msg.timestamp)}</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {isRunning && (
          <button
            type="button"
            className="inline-live-status-row"
            onClick={() => onOpenActivity('live')}
          >
            <DotsMatrixSpinner size={14} />
            <span className="inline-live-status-text">{detail?.liveStatus || 'Thinking'}</span>
            <IconChevron dir="right" size={14} />
          </button>
        )}
      </div>

      {isRunning && renderedSubagent.sessionId && renderedSubagent.canStop !== false && (
        <div className="subagent-stop-bar">
          <button
            type="button"
            className="subagent-stop-pill"
            disabled={stopping}
            onClick={() => void handleStop()}
          >
            <span className="subagent-stop-sq" />
            <span>{stopping ? 'Stopping…' : 'Stop'}</span>
          </button>
        </div>
      )}

      <TurnActivitySheet
        open={Boolean(activeActivity)}
        steps={activeActivity?.steps || []}
        liveStatus={activeActivity?.liveStatus}
        onCopy={onNotify}
        onOpenFilePath={
          onOpenFilePath ||
          ((fp) => {
            navigator.clipboard?.writeText(fp).catch(() => {});
            onNotify(`已复制文件路径：${fp}`);
          })
        }
        loadStepDetail={
          renderedSubagent.sessionId && activeActivity?.messageId
            ? (step) =>
                api.getStepDetail(renderedSubagent.sessionId!, activeActivity.messageId!, step.id, {
                  kind: step.kind,
                  detailPrefix: step.detail?.slice(0, 160),
                })
            : undefined
        }
        detailScope={
          renderedSubagent.sessionId && activeActivity?.messageId
            ? `${renderedSubagent.sessionId}:${activeActivity.messageId}`
            : undefined
        }
        onClose={onCloseActivity}
      />
    </div>
  );
}
