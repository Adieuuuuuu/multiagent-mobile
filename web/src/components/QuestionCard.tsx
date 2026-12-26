import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PendingQuestion, QuestionAnswerItem, QuestionItem } from '@shared/protocol';

export interface QuestionSubmitPayload {
  questionId?: string;
  answers?: QuestionAnswerItem[];
  actionId?: string;
  text?: string;
}

interface QuestionCardProps {
  pending: PendingQuestion;
  submitting: boolean;
  error: string | null;
  onSubmit: (payload: QuestionSubmitPayload) => Promise<void>;
}

interface AnswerDraft {
  optionIds: string[];
  text: string;
  skipped: boolean;
}

function makeDrafts(pending: PendingQuestion): Record<string, AnswerDraft> {
  const out: Record<string, AnswerDraft> = {};
  for (const q of pending.questions || []) {
    out[q.id] = { optionIds: [], text: '', skipped: false };
  }
  return out;
}

function choiceLetter(index: number): string {
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

/** Strip a redundant leading "A: " when the adapter's option label already carries our letter badge. */
function displayOptionLabel(label: string, index: number): string {
  const expected = choiceLetter(index);
  const m = label.match(/^([A-Za-z])\s*[.):：、]\s*(.+)$/s);
  if (m && m[1].toUpperCase() === expected && m[2].trim()) return m[2];
  return label;
}

function AutoGrowOtherInput({
  q,
  value,
  disabled,
  onChange,
}: {
  q: QuestionItem;
  value: string;
  disabled: boolean;
  onChange: (text: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [value]);
  if (q.secret) {
    return (
      <input
        type="password"
        className="question-choice-other-input"
        value={value}
        disabled={disabled}
        placeholder="Something else"
        aria-label={q.question}
        data-testid={`question-other-${q.id}`}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <textarea
      ref={ref}
      rows={1}
      className="question-choice-other-input"
      value={value}
      disabled={disabled}
      placeholder="Something else"
      aria-label={q.question}
      data-testid={`question-other-${q.id}`}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

interface CachedAnswerDraft {
  drafts: Record<string, AnswerDraft>;
  page: number;
  expiresAt: number;
}

const ANSWER_DRAFT_TTL_MS = 30 * 60_000;
const MAX_CACHED_ANSWER_DRAFTS = 12;
const answerDraftCache = new Map<string, CachedAnswerDraft>();

function answerDraftKey(pending: PendingQuestion): string {
  // Include ts/answerable/readonlyReason: two different prompts can reuse the same id in tests or
  // after a refresh, and a read-only copy must never inherit the editable prompt's cached page/drafts.
  return `${pending.id || `${pending.source}:${pending.title}`}:${pending.ts || 0}:${pending.answerable ? 1 : 0}:${pending.readonlyReason || ''}`;
}

function loadCachedAnswerDraft(key: string): CachedAnswerDraft | undefined {
  const entry = answerDraftCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    answerDraftCache.delete(key);
    return undefined;
  }
  return entry;
}

function saveCachedAnswerDraft(key: string, drafts: Record<string, AnswerDraft>, page: number): void {
  answerDraftCache.delete(key);
  if (answerDraftCache.size >= MAX_CACHED_ANSWER_DRAFTS) {
    const oldest = answerDraftCache.keys().next().value;
    if (oldest) answerDraftCache.delete(oldest);
  }
  answerDraftCache.set(key, { drafts, page, expiresAt: Date.now() + ANSWER_DRAFT_TTL_MS });
}

export function QuestionCard({ pending, submitting, error, onSubmit }: QuestionCardProps) {
  const pendingKey = answerDraftKey(pending);
  const initialCacheRef = useRef<CachedAnswerDraft | undefined | null>(null);
  if (initialCacheRef.current === null) initialCacheRef.current = loadCachedAnswerDraft(pendingKey);
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>(() =>
    initialCacheRef.current ? initialCacheRef.current.drafts : makeDrafts(pending)
  );
  const [page, setPage] = useState(() => initialCacheRef.current?.page ?? 0);
  const lastKeyRef = useRef(pendingKey);

  // Keep answers across the optimistic unmount while a submit is in flight: on failure the card
  // remounts with the same pending id, so restoring the cached drafts avoids wiping what the user typed.
  // (Declared before the key-switch reset so a key change never persists the previous drafts under the new id.)
  useEffect(() => {
    if (lastKeyRef.current !== pendingKey) return;
    saveCachedAnswerDraft(pendingKey, drafts, page);
  }, [pendingKey, drafts, page]);

  useEffect(() => {
    if (lastKeyRef.current === pendingKey) return;
    lastKeyRef.current = pendingKey;
    const cached = loadCachedAnswerDraft(pendingKey);
    setDrafts(cached ? cached.drafts : makeDrafts(pending));
    setPage(cached ? cached.page : 0);
    // Only reset drafts when a new pending prompt arrives (not on every polling refresh of the same prompt).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey]);

  const questions = pending.questions || [];
  const total = questions.length;
  const safePage = Math.min(Math.max(0, page), Math.max(0, total - 1));
  const answerable =
    pending.answerable &&
    (pending.source === 'next_step'
      ? true
      : pending.source === 'approval'
        ? Boolean(pending.approval && pending.approval.options.length > 0)
        : total > 0);
  const busy = submitting || !answerable;

  useEffect(() => {
    if (page > Math.max(0, total - 1)) setPage(Math.max(0, total - 1));
  }, [page, total]);

  const patchDraft = (q: QuestionItem, updater: (cur: AnswerDraft) => AnswerDraft) => {
    if (busy) return;
    setDrafts((prev) => {
      const cur = prev[q.id] || { optionIds: [], text: '', skipped: false };
      return { ...prev, [q.id]: updater(cur) };
    });
  };

  const toggleOption = (q: QuestionItem, optionId: string) => {
    patchDraft(q, (cur) => {
      if (q.multiSelect) {
        const has = cur.optionIds.includes(optionId);
        const optionIds = has ? cur.optionIds.filter((x) => x !== optionId) : [...cur.optionIds, optionId];
        return { ...cur, optionIds, skipped: false };
      }
      const optionIds = cur.optionIds.includes(optionId) ? [] : [optionId];
      return { ...cur, optionIds, text: '', skipped: false };
    });
  };

  const setOtherText = (q: QuestionItem, text: string) => {
    patchDraft(q, (cur) => {
      const next: AnswerDraft = { ...cur, text, skipped: false };
      if (!q.multiSelect && text.trim()) next.optionIds = [];
      return next;
    });
  };

  const toggleSkip = (q: QuestionItem) => {
    if (busy) return;
    const cur = drafts[q.id] || { optionIds: [], text: '', skipped: false };
    const nextSkipped = !cur.skipped;
    setDrafts((prev) => ({
      ...prev,
      [q.id]: nextSkipped ? { ...cur, skipped: true } : { ...cur, skipped: false },
    }));
    if (nextSkipped && safePage < total - 1) setPage(safePage + 1);
  };

  const isQuestionAnswered = (q: QuestionItem): boolean => {
    const st = drafts[q.id] || { optionIds: [], text: '', skipped: false };
    if (st.skipped) return true;
    if (st.optionIds.length > 0) return true;
    return q.allowOther !== false && st.text.trim().length > 0;
  };

  const allReady = useMemo(() => {
    if (questions.length === 0) return false;
    return questions.every((q) => {
      const st = drafts[q.id] || { optionIds: [], text: '', skipped: false };
      if (st.skipped) return true;
      if (st.optionIds.length > 0) return true;
      return q.allowOther !== false && st.text.trim().length > 0;
    });
  }, [questions, drafts]);

  const answers = useMemo<QuestionAnswerItem[]>(() => {
    return questions.map((q) => {
      const st = drafts[q.id] || { optionIds: [], text: '', skipped: false };
      if (st.skipped) return { questionId: q.id, skipped: true };
      const text = st.text.trim();
      return {
        questionId: q.id,
        ...(st.optionIds.length > 0 ? { optionIds: st.optionIds } : {}),
        ...(text ? { text } : {}),
      };
    });
  }, [questions, drafts]);

  const submitTool = () => {
    if (busy || !allReady) return;
    void onSubmit({ questionId: pending.id, answers });
  };

  const submitNextStepAction = (actionId: string) => {
    if (busy) return;
    void onSubmit({ questionId: pending.id, actionId });
  };

  const submitApprovalAction = (actionId: string) => {
    if (busy) return;
    void onSubmit({ questionId: pending.id, actionId });
  };

  if (pending.source === 'approval') {
    const approval = pending.approval;
    return (
      <section className="question-card approval-card" data-testid="question-card" data-source="approval">
        <div className="question-card-head">
          <span className="question-pager">{answerable ? '需要你确认' : '需要你确认 · 仅查看'}</span>
        </div>
        <div className="question-item-text">{pending.title || '需要你批准操作'}</div>
        {approval?.preview && (
          <pre className="approval-preview" data-testid="approval-preview">
            {approval.preview}
          </pre>
        )}
        {approval?.reason && (
          <div className="approval-reason" data-testid="approval-reason">
            {approval.reason}
          </div>
        )}
        {answerable && approval && approval.options.length > 0 ? (
          <>
            <div className="question-actions">
              {approval.options.map((opt, idx) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`question-action-btn${idx === 0 ? ' primary' : ''}`}
                  disabled={submitting}
                  data-testid={`question-action-${opt.id}`}
                  onClick={() => submitApprovalAction(opt.id)}
                >
                  <span className="question-action-label">{opt.label}</span>
                  {opt.description && <span className="question-action-desc">{opt.description}</span>}
                </button>
              ))}
            </div>
            {error && (
              <div className="question-card-error" role="alert">
                {error}
              </div>
            )}
          </>
        ) : (
          <>
            {error && (
              <div className="question-card-error" role="alert">
                {error}
              </div>
            )}
            <div className="question-card-readonly">{pending.readonlyReason || '请在电脑端处理该审批'}</div>
          </>
        )}
      </section>
    );
  }

  if (pending.source === 'next_step') {
    return (
      <section className="question-card next-step-card" data-testid="question-card" data-source="next_step">
        {pending.recap && <div className="question-recap">{pending.recap}</div>}
        {pending.ask && <div className="question-ask">{pending.ask}</div>}
        {pending.actions && pending.actions.length > 0 && (
          <div className="question-actions">
            {pending.actions.map((a, idx) => (
              <button
                key={a.id}
                type="button"
                className={`question-action-btn${idx === 0 ? ' primary' : ''}`}
                disabled={busy}
                data-testid={`question-action-${a.id}`}
                onClick={() => submitNextStepAction(a.id)}
              >
                <span className="question-action-label">{a.label}</span>
              </button>
            ))}
          </div>
        )}
        {error && (
          <div className="question-card-error" role="alert">
            {error}
          </div>
        )}
        {!answerable && (
          <div className="question-card-readonly">{pending.readonlyReason || '请在电脑端处理该问题'}</div>
        )}
      </section>
    );
  }

  const currentQ: QuestionItem | null =
    total > 0
      ? questions[safePage]
      : {
          id: '__fallback__',
          question: pending.title || '需要你回答',
          options: [],
          allowOther: false,
          allowSkip: false,
        };
  const curDraft = drafts[currentQ.id] || { optionIds: [], text: '', skipped: false };
  const isLastPage = safePage >= Math.max(0, total - 1);
  const showOther = currentQ.allowOther !== false && total > 0;
  const otherSelected = currentQ.multiSelect
    ? curDraft.text.trim().length > 0
    : curDraft.optionIds.length === 0 && curDraft.text.trim().length > 0;
  const currentAnswered = total > 0 && isQuestionAnswered(currentQ);
  const canNext = currentAnswered;

  return (
    <section className="question-card" data-testid="question-card" data-source="tool">
      <div className="question-card-head">
        <span className="question-pager" data-testid="question-pager">
          {total > 0 ? `问题 ${safePage + 1}/${total}` : '需要你回答'}
          {!answerable ? ' · 仅查看' : ''}
        </span>
        {answerable && total > 0 && currentQ.allowSkip !== false && (
          <button
            type="button"
            className={`question-skip-btn${curDraft.skipped ? ' is-skipped' : ''}`}
            disabled={submitting}
            data-testid={`question-skip-${currentQ.id}`}
            onClick={() => toggleSkip(currentQ)}
          >
            {curDraft.skipped ? '取消跳过' : '跳过'}
          </button>
        )}
      </div>

      <div className="question-item-text">{currentQ.question}</div>

      {total > 0 && (
        <div className="question-choice-list" role={currentQ.multiSelect ? 'group' : 'radiogroup'}>
          {currentQ.options.map((opt, optIdx) => {
            const selected = !curDraft.skipped && curDraft.optionIds.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                className={`question-choice${selected ? ' is-selected' : ''}`}
                role={currentQ.multiSelect ? 'checkbox' : 'radio'}
                aria-checked={selected}
                disabled={busy}
                data-testid={`question-option-${currentQ.id}-${opt.id}`}
                onClick={() => toggleOption(currentQ, opt.id)}
              >
                <span className="question-choice-letter">{choiceLetter(optIdx)}</span>
                <span className="question-choice-body">
                  <span className="question-choice-label">{displayOptionLabel(opt.label, optIdx)}</span>
                  {opt.description && <span className="question-choice-desc">{opt.description}</span>}
                </span>
              </button>
            );
          })}
          {showOther && (
            <div
              className={`question-choice question-choice-other${otherSelected ? ' is-selected' : ''}${
                !answerable ? ' is-readonly' : ''
              }`}
              role="group"
              data-testid={`question-other-row-${currentQ.id}`}
            >
              <span className="question-choice-letter">{choiceLetter(currentQ.options.length)}</span>
              {answerable ? (
                <AutoGrowOtherInput
                  q={currentQ}
                  value={curDraft.text}
                  disabled={submitting}
                  onChange={(text) => setOtherText(currentQ, text)}
                />
              ) : (
                <span className="question-choice-other-placeholder">Something else</span>
              )}
            </div>
          )}
        </div>
      )}

      {answerable ? (
        <div className="question-card-foot">
          {error && (
            <div className="question-card-error" role="alert">
              {error}
            </div>
          )}
          {total > 0 && (
            <div className="question-nav">
              {total > 1 && safePage > 0 ? (
                <button
                  type="button"
                  className="question-nav-btn"
                  disabled={submitting}
                  data-testid="question-prev"
                  onClick={() => setPage(Math.max(0, safePage - 1))}
                >
                  上一题
                </button>
              ) : (
                <span className="question-nav-spacer" />
              )}
              {isLastPage ? (
                <button
                  type="button"
                  className="question-nav-btn primary"
                  disabled={busy || !allReady}
                  data-testid="question-submit"
                  onClick={submitTool}
                >
                  {submitting ? '提交中…' : '发送'}
                </button>
              ) : (
                <button
                  type="button"
                  className="question-nav-btn primary"
                  disabled={submitting || !canNext}
                  data-testid="question-next"
                  onClick={() => setPage(Math.min(total - 1, safePage + 1))}
                >
                  下一题
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {error && (
            <div className="question-card-error" role="alert">
              {error}
            </div>
          )}
          <div className="question-card-readonly">{pending.readonlyReason || '请在电脑端处理该问题'}</div>
          {total > 1 && (
            <div className="question-nav">
              {safePage > 0 ? (
                <button
                  type="button"
                  className="question-nav-btn"
                  data-testid="question-prev"
                  onClick={() => setPage(Math.max(0, safePage - 1))}
                >
                  上一题
                </button>
              ) : (
                <span className="question-nav-spacer" />
              )}
              {!isLastPage && (
                <button
                  type="button"
                  className="question-nav-btn"
                  data-testid="question-next"
                  onClick={() => setPage(Math.min(total - 1, safePage + 1))}
                >
                  下一题
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
