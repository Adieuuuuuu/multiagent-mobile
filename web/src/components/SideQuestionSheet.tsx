import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentId, ModelOption } from '@shared/protocol';
import { api } from '../api';
import {
  ModelLogo,
  DotsMatrixSpinner,
  IconArrowUp,
  IconCheck,
  IconClose,
  IconCopy,
  IconPlus,
} from './BrandIcons';
import { MarkdownBody } from './MarkdownBody';
import { ModelSheet, resolveModelDisplayParts } from './ModelSheet';

interface SideMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  error?: string;
}

interface SideTab {
  id: string;
  title: string;
  messages: SideMessage[];
  draft: string;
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
    busy: false,
  };
}

interface SideQuestionSheetProps {
  open: boolean;
  sessionId: string;
  agent: AgentId;
  models: ModelOption[];
  defaultModelId?: string;
  defaultEffort?: string;
  modelPickerOpen: boolean;
  modelEffortOpen?: boolean;
  modelEffortGroupKey?: string | null;
  onOpenModelPicker: () => void;
  onCloseModelPicker: () => void;
  onOpenModelEffort?: (groupKey: string) => void;
  onCloseModelEffort?: () => void;
  onPopModelOverlays?: (count: number) => void;
  bridgeOnline: boolean;
  onOpenLink?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

export function SideQuestionSheet({
  open,
  sessionId,
  agent,
  models,
  defaultModelId,
  defaultEffort,
  modelPickerOpen,
  modelEffortOpen = false,
  modelEffortGroupKey = null,
  onOpenModelPicker,
  onCloseModelPicker,
  onOpenModelEffort,
  onCloseModelEffort,
  onPopModelOverlays,
  bridgeOnline,
  onOpenLink,
  onOpenFilePath,
  onNotify,
  onClose,
}: SideQuestionSheetProps) {
  const [tabs, setTabs] = useState<SideTab[]>(() => {
    const existing = sideTabsBySession.get(sessionId);
    if (existing && existing.length > 0) return existing;
    const init = [makeEmptyTab()];
    sideTabsBySession.set(sessionId, init);
    return init;
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id || '');
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(defaultModelId);
  const [selectedEffort, setSelectedEffort] = useState<string | undefined>(defaultEffort);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const pickedModelRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    pickedModelRef.current = false;
    setSelectedModelId(defaultModelId);
    setSelectedEffort(defaultEffort);
    const existing = sideTabsBySession.get(sessionId);
    if (existing && existing.length > 0) {
      setTabs(existing);
      setActiveTabId((cur) => (existing.some((t) => t.id === cur) ? cur : existing[0].id));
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
    if (!open || modelPickerOpen || modelEffortOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, modelPickerOpen, modelEffortOpen, onClose]);

  const updateTabs = (updater: (prev: SideTab[]) => SideTab[]) => {
    setTabs((prev) => {
      const next = updater(prev);
      sideTabsBySession.set(sessionId, next);
      return next;
    });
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

  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartTimeRef = useRef<number>(0);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      setDragY(0);
      setDragging(false);
    } else if (mounted) {
      setClosing(true);
      setDragging(false);
      const t = setTimeout(() => {
        setMounted(false);
        setClosing(false);
        setDragY(0);
      }, 210);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  if (!mounted || !activeTab) return null;

  const canSend = Boolean(activeTab.draft.trim() && bridgeOnline && !activeTab.busy);

  const handleAddTab = () => {
    const nextTab = makeEmptyTab();
    updateTabs((prev) => [...prev, nextTab]);
    setActiveTabId(nextTab.id);
    setTimeout(() => taRef.current?.focus(), 40);
  };

  const handleCloseTab = (tid: string) => {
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
    const question = activeTab.draft.trim();
    if (!question || activeTab.busy || !bridgeOnline) return;
    const targetTabId = activeTab.id;
    const priorHistory = activeTab.messages
      .filter((m) => !m.error && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content }));
    const userMsg: SideMessage = {
      id: `squ-${Date.now()}`,
      role: 'user',
      content: question,
    };

    updateTabs((prev) =>
      prev.map((t) =>
        t.id === targetTabId
          ? {
              ...t,
              title: t.messages.length === 0 ? question.slice(0, 22) : t.title,
              messages: [...t.messages, userMsg],
              draft: '',
              busy: true,
            }
          : t
      )
    );

    try {
      const res = await api.askSideQuestion(sessionId, {
        sessionId,
        question,
        history: priorHistory.length > 0 ? priorHistory : undefined,
        modelId: selectedModelId || defaultModelId,
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      });
      const assistantMsg: SideMessage = {
        id: `sqa-${Date.now()}`,
        role: 'assistant',
        content: res.answer || '（无回答内容）',
      };
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === targetTabId
            ? { ...t, messages: [...t.messages, assistantMsg], busy: false }
            : t
        )
      );
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Side Question 请求失败';
      const errMsg: SideMessage = {
        id: `sqe-${Date.now()}`,
        role: 'assistant',
        content: '',
        error: errText,
      };
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === targetTabId
            ? { ...t, messages: [...t.messages, errMsg], busy: false }
            : t
        )
      );
    }
  };

  return (
    <>
    <div
      className={`sheet-backdrop side-q-backdrop ${closing ? 'is-closing' : 'is-open'}`}
      style={dragging && dragY > 0 ? { opacity: Math.max(0.15, 1 - dragY / 360), transition: 'none' } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label="Side Question"
      data-testid="side-question-sheet"
      onClick={(e) => {
        if (e.target === e.currentTarget && !closing) onClose();
      }}
    >
      <div
        className={`sheet-panel side-q-panel ${closing ? 'is-closing' : 'is-open'} ${dragging ? 'is-dragging' : ''}`}
        style={
          dragging && dragY > 0
            ? { transform: `translate3d(0, ${Math.round(dragY)}px, 0)`, transition: 'none' }
            : closing && dragY > 0
              ? { transform: 'translate3d(0, 100%, 0)', transition: 'transform 210ms cubic-bezier(0.32, 0, 0.67, 0)' }
              : undefined
        }
      >
        <div
          className="sheet-drag-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1 && !closing) {
              dragStartYRef.current = e.touches[0].clientY;
              dragStartTimeRef.current = performance.now();
            }
          }}
          onTouchMove={(e) => {
            if (dragStartYRef.current === null || e.touches.length !== 1) return;
            const dy = e.touches[0].clientY - dragStartYRef.current;
            if (dy > 6) {
              if (e.cancelable) e.preventDefault();
              setDragging(true);
              setDragY(dy);
            }
          }}
          onTouchEnd={() => {
            if (dragStartYRef.current === null) return;
            const elapsed = Math.max(16, performance.now() - dragStartTimeRef.current);
            const dist = dragY;
            dragStartYRef.current = null;
            setDragging(false);
            if (dist >= 84 || (dist >= 36 && dist / elapsed >= 0.55)) {
              setClosing(true);
              onClose();
            } else {
              setDragY(0);
            }
          }}
          onTouchCancel={() => {
            dragStartYRef.current = null;
            setDragging(false);
            setDragY(0);
          }}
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
              {activeTab.messages.map((m) =>
                m.role === 'user' ? (
                  <div key={m.id} className="side-q-user-wrap">
                    <div className="side-q-user-bubble">{m.content}</div>
                  </div>
                ) : (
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
                )
              )}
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
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="side-q-toolbar">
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
    </>
  );
}
