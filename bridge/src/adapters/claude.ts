import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { bridgeLog } from '../run-log.js';
import { detectModelBrand } from '../../../shared/model-brand.js';
import {
  basenameFromPath,
  CLAUDE_IMAGE_ONLY_PROMPT,
  computeLineDiffStats,
  deriveThinkingHeadline,
  estimateBase64Bytes,
  extractUploadedFilesFromText,
  extractUploadedVideosFromText,
  formatStepLiveStatus,
  isVisibleActivityStep,
  normalizeUploadedMediaDisplayText,
  validateAnswerQuestionPayload,
} from '../../../shared/format.js';
import type {
  AgentCapabilities,
  AnnotateSessionPayload,
  AnswerQuestionPayload,
  BackgroundTaskItem,
  ChatMessage,
  ContextWindowInfo,
  CreateSessionPayload,
  EditMessagePayload,
  ExecutionStep,
  FileChangeSummary,
  LimitAlert,
  MessageAttachment,
  MessageSegment,
  ModelOption,
  NeedsInputInfo,
  NextStepAction,
  PendingApprovalOption,
  PendingQuestion,
  PermissionModeOption,
  ProjectOption,
  QuestionAnswerItem,
  QuestionItem,
  RunStatus,
  SendMessagePayload,
  SessionDetail,
  SessionSummary,
  SideQuestionPayload,
  SideQuestionResult,
  StepKind,
  SubagentItem,
  TaskPlanItem,
} from '../../../shared/protocol.js';
import { DEFAULT_UPLOADS_DIR, isAllowedUploadPath } from '../config.js';
import {
  ensureNewProjectDir,
  getDefaultProjectsRoot,
  normalizeExistingFolderPath,
  removeCreatedProjectDir,
} from '../folders.js';
import { resolveToolImagePreviewPath } from '../file-reader.js';
import { getLocalAnnotation, setLocalAnnotation } from '../local-annotations.js';
import { mediaStore } from '../media-store.js';
import { buildUploadedAttachmentsFromText } from '../uploaded-media.js';
import { addOpenedProject, listOpenedProjects } from '../opened-projects.js';
import { collectSessionOutputFiles } from '../output-files.js';
import type { AdapterEvents, DesktopAdapter, GetSessionDetailOptions } from '../types.js';

const CLAUDE_PERMISSION_META: Record<string, PermissionModeOption> = {
  manual: {
    id: 'manual',
    label: 'Ask permissions',
    shortLabel: 'Ask',
    description: '修改文件或执行命令前先询问确认',
    risk: 'low',
  },
  acceptEdits: {
    id: 'acceptEdits',
    label: 'Accept edits',
    shortLabel: 'Accept edits',
    description: '自动允许文件编辑，终端命令仍需确认',
    risk: 'medium',
  },
  auto: {
    id: 'auto',
    label: 'Auto mode',
    shortLabel: 'Auto',
    description: '后台安全评估器自动放行安全操作',
    risk: 'medium',
  },
  plan: {
    id: 'plan',
    label: 'Plan mode',
    shortLabel: 'Plan',
    description: '只读规划与分析方案，不直接改写文件',
    risk: 'low',
  },
  dontAsk: {
    id: 'dontAsk',
    label: "Don't ask",
    shortLabel: "Don't ask",
    description: '仅自动执行白名单权限，其余静默拒绝',
    risk: 'low',
  },
  bypassPermissions: {
    id: 'bypassPermissions',
    label: 'Bypass permissions',
    shortLabel: 'Bypass',
    description: '跳过全部权限弹窗，全自动执行任务',
    risk: 'high',
  },
};

const CLAUDE_PERMISSION_ORDER = ['manual', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];

function claudePermissionLabel(mode: string | undefined): string | undefined {
  if (!mode) return undefined;
  return CLAUDE_PERMISSION_META[mode]?.label || mode;
}

/** Virtual "无项目" project matching Claude Desktop 3p Start from scratch (scratch workspaces). */
export const CLAUDE_NO_FOLDER_ID = '__no_folder__';
export const CLAUDE_NO_FOLDER_NAME = '无项目';

const SCRATCH_WORKSPACE_RE = /[\\/]scratch-workspaces[\\/][^\\/]+[\\/][^\\/]+[\\/]scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}(?:[\\/]|$)/i;

export function isScratchWorkspaceCwd(cwd: string | undefined | null): boolean {
  return Boolean(cwd && SCRATCH_WORKSPACE_RE.test(cwd));
}

/**
 * Legacy real "无项目" folders (`~/ClaudeProjects/无项目` or `<default projects root>/无项目`) that were
 * replaced by Claude Desktop's built-in scratch 无项目. They are hidden from the project picker and never
 * used as a fallback for new sessions.
 */
export function isLegacyNoProjectFolder(cwd: string | undefined | null): boolean {
  if (!cwd) return false;
  const norm = path.resolve(cwd).toLowerCase();
  if (path.basename(norm) !== '无项目') return false;
  const legacyRoots = [path.join(os.homedir(), 'ClaudeProjects'), getDefaultProjectsRoot()].map((r) =>
    path.resolve(r).toLowerCase()
  );
  return legacyRoots.includes(path.dirname(norm));
}

export function buildScratchWorkspaceDir(claude3pRoot: string, acct: string, org: string, now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const base = path.join(claude3pRoot, 'scratch-workspaces', acct, org);
  fs.mkdirSync(base, { recursive: true });
  for (let i = 0; i < 8; i++) {
    const dir = path.join(base, `scratch-${y}-${m}-${d}-${crypto.randomBytes(3).toString('hex')}`);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  }
  throw new Error('无法创建 Claude scratch 工作区目录');
}

const CLAUDE_RESUME_PROMPT =
  '[MultiAgent 自动续跑] 上一轮在生成最终回复前被中断（进程异常结束、桌面桥重启或回合被意外中止）。请先核对中断前操作的实际结果，已生效的不要重复执行，然后从中断处继续完成剩余任务，最后给出完整的最终回复。';

function isAutoResumePromptText(text: string): boolean {
  return text.trim().startsWith('[MultiAgent 自动续跑]');
}

/** Generic reason attached to assistant turns that were cut off without a final reply. */
export const CLAUDE_INTERRUPTED_REASON = '上一轮意外中断，未收到最终回复';

/** Claude Code writes this synthetic assistant record when a `--resume` process closes a dangling turn. */
function isClaudeNoResponseSyntheticText(text: string): boolean {
  return /^no response requested\.?$/i.test(text.trim());
}

/**
 * Classify a stream-json `result` event so a silently aborted turn (no final reply + no end_turn,
 * e.g. Claude Code `error_during_execution` with an empty result) can never be mistaken for a normal
 * completion that quietly closes claude.exe and drops the turn.
 */
export function classifyClaudeTurnResult(opts: {
  subtype?: string;
  isError?: boolean;
  stopReason?: string | null;
  resultText?: string;
  assistantText?: string;
  cancelledByUser?: boolean;
}): 'ok' | 'error' | 'abnormal_silent' {
  const subtype = String(opts.subtype || '');
  const stopReason = typeof opts.stopReason === 'string' ? opts.stopReason : '';
  const resultText = String(opts.resultText || '').trim();
  const assistantText = String(opts.assistantText || '').trim();
  if (opts.cancelledByUser) return 'ok';
  if (opts.isError === true) {
    // Claude Code emits `error_during_execution` + stop_reason=null + empty result when a turn is
    // aborted before it produces anything (steer preemption / internal abort). Real API errors carry
    // a non-empty `API Error: ...` message or stop_reason=stop_sequence and are surfaced as errors.
    if (!resultText && !stopReason) return 'abnormal_silent';
    return 'error';
  }
  // `stop_reason=tool_use` is an intermediate pause (e.g. a steer preempted the in-flight command and
  // the CLI is about to continue), never a terminal failure — even with an empty text so far.
  if (stopReason === 'tool_use') return 'ok';
  if (stopReason === 'end_turn') return 'ok';
  if (assistantText || resultText) return 'ok';
  return 'abnormal_silent';
}

/**
 * A `result` event that must NOT end/abort the run: non-error `tool_use` pauses, and any non-error
 * result — or an empty `error_during_execution` abort — that arrives while a user frame we wrote to
 * stdin is still unacked (it belongs to the earlier context that the steer/next turn preempted: e.g.
 * the aborted pre-steer command's result, or the synthetic empty result a `--resume` process emits
 * before reading the new user message). Real API errors with a message are still terminal.
 * Treating these as terminal used to SIGTERM healthy in-flight turns or swallow the queued message.
 */
export function isClaudeNonTerminalResult(opts: {
  isError?: boolean;
  stopReason?: string | null;
  hasUnackedUser?: boolean;
  resultText?: string;
}): boolean {
  const stopReason = typeof opts.stopReason === 'string' ? opts.stopReason : '';
  const resultText = String(opts.resultText || '').trim();
  if (opts.hasUnackedUser) {
    if (opts.isError === true && (resultText || stopReason)) return false;
    return true;
  }
  if (opts.isError !== true && stopReason === 'tool_use') return true;
  return false;
}

/**
 * Detect whether a Claude transcript tail ends mid-turn (dangling tool_result / tool_use / user prompt
 * with no final assistant reply). Used to explain and surface turns that end without a reply; a
 * pending AskUserQuestion is "waiting for input", not interrupted.
 */
export function detectClaudeDanglingTail(
  records: Array<Record<string, unknown>>
): { dangling: boolean; kind: 'tool_result' | 'tool_use' | 'user' | 'none'; at?: number } {
  // Walk backwards collecting enough context to resolve AskUserQuestion tool_use/tool_result pairs.
  const seenToolResultIds = new Set<string>();
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') continue;
    const type = rec.type;
    const tsRaw = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    const ts = Number.isFinite(tsRaw) ? tsRaw : undefined;
    if (type === 'system' && rec.subtype === 'stop_hook_summary') return { dangling: false, kind: 'none' };
    if (type === 'user') {
      const msg = (rec.message as Record<string, unknown>) || {};
      const uc = msg.content;
      if (typeof uc === 'string') {
        if (isCancelMarkerUserText(uc)) return { dangling: false, kind: 'none' };
        if (isSyntheticClaudeUserText(uc)) continue;
        return { dangling: true, kind: 'user', at: ts };
      }
      if (Array.isArray(uc)) {
        const blocks = uc.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'));
        const toolResults = blocks.filter((b) => b.type === 'tool_result');
        if (toolResults.length > 0 && toolResults.length === blocks.length) {
          for (const b of toolResults) {
            if (typeof b.tool_use_id === 'string') seenToolResultIds.add(b.tool_use_id);
          }
          return { dangling: true, kind: 'tool_result', at: ts };
        }
        const hasRealText = blocks.some(
          (b) => b.type === 'text' && typeof b.text === 'string' && !isSyntheticClaudeUserText(b.text)
        );
        if (hasRealText || blocks.some((b) => b.type === 'image' || b.type === 'document')) {
          return { dangling: true, kind: 'user', at: ts };
        }
      }
      continue;
    }
    if (type === 'assistant') {
      const msg = (rec.message as Record<string, unknown>) || {};
      const model = typeof msg.model === 'string' ? msg.model : '';
      const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : '';
      const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      if (
        model === '<synthetic>' &&
        blocks.some((b) => b?.type === 'text' && typeof b.text === 'string' && isClaudeNoResponseSyntheticText(b.text))
      ) {
        continue;
      }
      if (stopReason === 'end_turn') return { dangling: false, kind: 'none' };
      const askTool = blocks.find(
        (b) =>
          b?.type === 'tool_use' &&
          b.name === 'AskUserQuestion' &&
          typeof b.id === 'string' &&
          !seenToolResultIds.has(b.id)
      );
      if (askTool) return { dangling: false, kind: 'none' };
      const hasToolUse = blocks.some((b) => b?.type === 'tool_use');
      if (hasToolUse) return { dangling: true, kind: 'tool_use', at: ts };
      if (stopReason === 'tool_use' || stopReason === 'max_tokens' || !stopReason) {
        return { dangling: true, kind: 'tool_use', at: ts };
      }
      return { dangling: false, kind: 'none' };
    }
  }
  return { dangling: false, kind: 'none' };
}

function isClaudePlanToolName(name: string): boolean {
  return name === 'TodoWrite' || /(^|__)update_plan$/i.test(name);
}

function normalizeClaudePlanStatus(raw: unknown): TaskPlanItem['status'] {
  const s = String(raw || '').toLowerCase();
  if (s === 'completed' || s === 'complete' || s === 'done') return 'done';
  if (s === 'in_progress' || s === 'running' || s === 'active') return 'in_progress';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'skipped' || s === 'cancelled') return 'skipped';
  return 'pending';
}

/**
 * Maps Claude Code task/plan tool calls to TaskPlanItem[]:
 * - `TodoWrite` (`{todos:[{content,status}]}`)
 * - Claude Desktop Code-tab `mcp__ccd_turn__update_plan` (`{items:[{content,status}]}` full reset,
 *   or `{advance:true}` / `{done:[n]}` / `{start:n}` 1-based incremental updates).
 */
export function applyClaudePlanToolUse(
  current: TaskPlanItem[] | undefined,
  name: string,
  input: Record<string, unknown>
): TaskPlanItem[] | undefined {
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const parsed: TaskPlanItem[] = [];
    for (const td of input.todos as Array<Record<string, unknown>>) {
      const title = String(td?.content || td?.activeForm || '').trim();
      if (!title) continue;
      parsed.push({ title, status: normalizeClaudePlanStatus(td?.status) });
    }
    return parsed.length > 0 ? parsed : current;
  }
  if (!/(^|__)update_plan$/i.test(name)) return current;
  if (Array.isArray(input.items)) {
    const parsed: TaskPlanItem[] = [];
    for (const it of input.items as Array<Record<string, unknown>>) {
      const title = String(it?.content ?? it?.title ?? it?.text ?? '').trim();
      if (!title) continue;
      parsed.push({ title, status: normalizeClaudePlanStatus(it?.status) });
    }
    return parsed.length > 0 ? parsed : current;
  }
  if (!current || current.length === 0) return current;
  const next = current.map((item) => ({ ...item }));
  let changed = false;
  if (Array.isArray(input.done)) {
    for (const d of input.done) {
      const idx = Math.trunc(Number(d));
      if (Number.isInteger(idx) && idx >= 1 && idx <= next.length) {
        next[idx - 1].status = 'done';
        changed = true;
      }
    }
  }
  if (input.advance === true) {
    const activeIdx = next.findIndex((x) => x.status === 'in_progress');
    if (activeIdx >= 0) {
      next[activeIdx].status = 'done';
      changed = true;
    }
    const pendingIdx = next.findIndex((x) => x.status === 'pending');
    if (pendingIdx >= 0) {
      next[pendingIdx].status = 'in_progress';
      changed = true;
    }
  }
  if (typeof input.start === 'number') {
    const idx = Math.trunc(input.start);
    if (idx >= 1 && idx <= next.length) {
      for (let k = 0; k < next.length; k++) {
        if (k !== idx - 1 && next[k].status === 'in_progress') next[k].status = 'done';
      }
      next[idx - 1].status = 'in_progress';
      changed = true;
    }
  }
  return changed ? next : current;
}

/**
 * Claude Desktop's `update_plan` is model-driven and often left with unfinished items when a turn ends cleanly
 * (e.g. auto-compaction drops the injected ccd MCP tools, or the model simply forgets to call `done`/`advance`).
 * Once the assistant delivered its final reply (`end_turn`, no pending tools, no waiting question), settle any
 * remaining `pending` / `in_progress` items to `done` so the Steps card doesn't keep showing a stale "0/5".
 * Explicit user cancel, waiting input and unresolved tool calls are left untouched.
 */
export function settleClaudePlanOnCleanEnd(
  plan: TaskPlanItem[] | undefined,
  opts: { cleanEnd: boolean; lastRole?: string; hasFinalReply: boolean; unresolvedCount: number; needsInput: boolean }
): TaskPlanItem[] | undefined {
  if (!plan || plan.length === 0) return plan;
  if (!opts.cleanEnd || opts.lastRole !== 'assistant' || !opts.hasFinalReply) return plan;
  if (opts.unresolvedCount > 0 || opts.needsInput) return plan;
  let changed = false;
  const next = plan.map((it) => {
    if (it.status === 'pending' || it.status === 'in_progress') {
      changed = true;
      return { ...it, status: 'done' as const };
    }
    return it;
  });
  return changed ? next : plan;
}

interface ClaudeDesktopRecord {
  filePath: string;
  sessionId: string; // local_<uuid>
  cliSessionId: string; // <uuid>
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  title?: string;
  createdAt: number;
  lastActivityAt: number;
  isArchived: boolean;
  raw: Record<string, unknown>;
}

interface ClaudeRunMarker {
  nativeId: string;
  cliSessionId: string;
  mode?: 'resume' | 'new';
  startedAt: number;
  completed: boolean;
  autoResumeCount?: number;
  busyRetryCount?: number;
}

interface ClaudeRunOutcome {
  sessionId: string;
  cliSessionId: string;
  at: number;
  /** Timestamp of the user prompt that opened the failed turn. */
  afterUserTs: number;
  kind: 'error' | 'interrupted' | 'cancelled';
  reason: string;
  subtype?: string;
  stopReason?: string;
  code?: number | null;
  signal?: string | null;
}

/** Fast tail-based dangling-turn check for a transcript file (reads at most the last 128 KB). */
export function detectClaudeDanglingTurnFile(
  filePath: string
): { dangling: boolean; kind: 'tool_result' | 'tool_use' | 'user' | 'none'; at?: number } {
  try {
    if (!fs.existsSync(filePath)) return { dangling: false, kind: 'none' };
    const st = fs.statSync(filePath);
    const tailSize = Math.min(st.size, 131_072);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(tailSize);
    fs.readSync(fd, buf, 0, tailSize, Math.max(0, st.size - tailSize));
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (st.size > tailSize) lines.shift();
    const records: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        records.push(JSON.parse(t) as Record<string, unknown>);
      } catch {}
    }
    return detectClaudeDanglingTail(records);
  } catch {
    return { dangling: false, kind: 'none' };
  }
}

export interface ClaudeInterruptSignals {
  hasActiveRun: boolean;
  parsedNeedsInput: boolean;
  desktopStatus?: 'busy' | 'idle' | 'unknown';
  pendingDesktopPerm: boolean;
  pendingAutoResume: boolean;
  hasLastMessage: boolean;
  hasLimitAlert: boolean;
  parsedTailEnded: boolean;
  transcriptMtimeMs: number;
  now?: number;
}

/**
 * Decide whether a Claude session's last turn should be flagged as interrupted. An idle desktop
 * claude.exe on the same session (Claude Desktop keeps claimed processes alive between turns) must
 * NOT mask an interrupted turn — only a genuinely busy desktop process (or pending question /
 * pending auto-resume) suppresses the flag.
 */
export function computeClaudeInterrupted(s: ClaudeInterruptSignals): boolean {
  const now = s.now ?? Date.now();
  return Boolean(
    !s.hasActiveRun &&
      !s.parsedNeedsInput &&
      s.desktopStatus !== 'busy' &&
      !s.pendingDesktopPerm &&
      !s.pendingAutoResume &&
      s.hasLastMessage &&
      !s.hasLimitAlert &&
      !s.parsedTailEnded &&
      (s.transcriptMtimeMs === 0 || now - s.transcriptMtimeMs > 1500)
  );
}

/** A pending auto-resume marker only suppresses interruption flags while auto-resume can still fire (max 2 retries). */
export function isClaudeAutoResumePending(marker: Pick<ClaudeRunMarker, 'completed' | 'autoResumeCount'> | undefined): boolean {
  return Boolean(marker && !marker.completed && Number(marker.autoResumeCount || 0) < 2);
}

/**
 * Claude can continue generating after a deferred result (a background task finished and woke the model
 * in the same process, matching Claude Desktop returning to Running). Clear the deferred state as soon
 * as new model output arrives so the main turn is reported running again.
 */
export function markClaudeRunActive(run: {
  turnCompleted: boolean;
  resultDeferred: boolean;
  resultDeferredAt?: number;
  asyncDoneAt?: number;
}): boolean {
  const resumed = Boolean(run.resultDeferred);
  run.turnCompleted = false;
  if (resumed) {
    run.resultDeferred = false;
    run.resultDeferredAt = undefined;
    run.asyncDoneAt = undefined;
  }
  return resumed;
}

/**
 * The deferred-result safety valve must only fire after the process has been genuinely quiet for the
 * full idle window. An old deferred timestamp from an earlier turn must never kill a session that is
 * still actively producing stdout/tool output (this muted a long active session at the 30-minute mark).
 */
export function isClaudeDeferredWatchdogStale(signals: {
  resultDeferredAt?: number;
  lastStdoutAt?: number;
  asyncDoneAt?: number;
  lastUserSentAt?: number;
  now?: number;
  maxIdleMs?: number;
}): boolean {
  const now = signals.now ?? Date.now();
  const lastActivity = Math.max(
    signals.resultDeferredAt || 0,
    signals.lastStdoutAt || 0,
    signals.asyncDoneAt || 0,
    signals.lastUserSentAt || 0
  );
  return now - lastActivity >= (signals.maxIdleMs ?? 30 * 60_000);
}

/**
 * Attach a persisted run outcome (silent abnormal result / API error / child crash) to the parsed
 * messages of the failed turn so the failure reason survives after the live run object is gone.
 */
export function applyClaudeRunOutcomeToMessages(messages: ChatMessage[], outcome: ClaudeRunOutcome): void {
  // User-initiated cancellation is an intentional stop, never an interruption/error card.
  if (outcome.kind === 'cancelled') return;
  // An outcome describing an older turn must never decorate a newer turn (e.g. desktop later replied).
  const latestUserTs = messages.reduce(
    (mx, m) => (m.role === 'user' && !m.steer && m.timestamp > mx ? m.timestamp : mx),
    0
  );
  if (latestUserTs > outcome.at + 5000) return;
  let userIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || m.steer) continue;
    if (m.timestamp >= outcome.afterUserTs - 5000 && m.timestamp <= outcome.at + 5000) {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) {
    // Auto-resume turns have no rendered user bubble; anchor the persisted reason to the latest real
    // user prompt before the failure so a second failed resume keeps its specific cause.
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'user' && !m.steer && m.timestamp <= outcome.at + 5000) {
        userIdx = i;
        break;
      }
    }
  }
  if (userIdx < 0) return;
  const turnAssistants: ChatMessage[] = [];
  for (let i = userIdx + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user' && !m.steer) break;
    if (m.role === 'assistant') turnAssistants.push(m);
  }
  const last = turnAssistants[turnAssistants.length - 1];
  if (last) {
    // The transcript's resume-time notice carries only the generic reason; upgrade it with the
    // persisted, specific cause recorded by the bridge (e.g. error_during_execution / exit code).
    if (
      last.interrupted &&
      outcome.kind === 'interrupted' &&
      outcome.reason &&
      last.interruptReason === CLAUDE_INTERRUPTED_REASON
    ) {
      last.interruptReason = outcome.reason;
      return;
    }
    // A real reply / error / alert already explains this turn; don't overwrite it.
    if (last.interrupted || last.error || last.limitAlert || last.content.trim()) return;
    if (outcome.kind === 'interrupted') {
      last.interrupted = true;
      last.interruptReason = outcome.reason;
    } else {
      last.error = outcome.reason;
    }
    return;
  }
  messages.push({
    id: `cc-outcome-${outcome.at}`,
    role: 'assistant',
    content: '',
    timestamp: outcome.at,
    turnStartedAt: outcome.afterUserTs,
    steps: [],
    turnFinal: true,
    ...(outcome.kind === 'interrupted'
      ? { interrupted: true, interruptReason: outcome.reason }
      : { error: outcome.reason }),
  });
}

export interface ClaudeApprovalRequestState {
  requestId: string;
  toolUseId?: string;
  toolName: string;
  input: Record<string, unknown>;
  permissionSuggestions: unknown[];
  decisionReason?: string;
  ts: number;
}

interface ActiveRun {
  child: ChildProcess;
  cliSessionId?: string;
  userMessages: ChatMessage[];
  assistantMessage: ChatMessage;
  preSendMessageCount: number;
  modelId?: string;
  effort?: string;
  /** Snapshot of active CC Switch upstream routing when this child spawned (recycles keep-alive on switch). */
  upstreamSig?: string;
  taskPlan?: TaskPlanItem[];
  subagents: Map<string, SubagentItem>;
  asyncSubagents: Set<string>;
  backgroundTasks: Map<string, BackgroundTaskItem>;
  unackedUserUuids: Set<string>;
  lastUserSentAt: number;
  /** Timestamp of the user prompt that opened the current turn (anchors persisted run outcomes). */
  turnPromptTs: number;
  /** True when claude.exe recorded the explicit `[Request interrupted by user]` marker for this run. */
  cancelledByUser?: boolean;
  lastStdoutAt: number;
  turnCompleted: boolean;
  /** A `result` arrived while async subagents/background tasks were still running; wait for them before closing. */
  resultDeferred: boolean;
  /** When the main result was deferred waiting for async work (for bounded stale/never-ending fallbacks). */
  resultDeferredAt?: number;
  /** Last time an async subagent / background task settled (for deferred-result fallback watchdog). */
  asyncDoneAt?: number;
  closing: boolean;
  exited: Promise<void>;
  markExited: () => void;
  forkPending?: boolean;
  closeTimer: NodeJS.Timeout | null;
  forceKillTimer: NodeJS.Timeout | null;
  watchdogTimer: NodeJS.Timeout | null;
  contextRequested: boolean;
  contextDone: boolean;
  needsTitle: boolean;
  titleRequested: boolean;
  titleDone: boolean;
  titleReqId?: string;
  /** Early (first-stream) title request failed/empty; don't hammer it until completeTurn retries. */
  titleEarlyFailed?: boolean;
  firstPrompt: string;
  pendingNeedsInput?: NeedsInputInfo;
  pendingQuestion?: PendingQuestion;
  pendingAskRequest?: {
    requestId: string;
    toolUseId?: string;
    input: Record<string, unknown>;
    questions: QuestionItem[];
    ts: number;
  };
  /** Live `can_use_tool` permission prompt awaiting an approve/deny decision from the phone */
  pendingApprovalRequest?: ClaudeApprovalRequestState;
  pendingControlRequests: Map<
    string,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >;
}

interface ClaudeAutoCompactPolicy {
  autoCompactEnabled: boolean;
  envWindow?: number;
  defaultWindow?: number | 'auto';
  byModel: Record<string, number | 'auto'>;
  experimentWindows: Record<string, number>;
  clientDataWindows: Record<string, number>;
}

interface LiveContextUsageOverride {
  rawMaxTokens: number;
  autoWindow?: number;
  autoCompactThreshold?: number;
  autocompactSource?: string;
  updatedAt: number;
}

function canonicalizeClaudeModelKey(model: string | undefined): string {
  if (!model) return '';
  return model.trim().replace(/\[[^\]]+\]$/g, '').toLowerCase();
}

export function resolveClaudeSessionTitle(opts: {
  recTitle?: string;
  raw?: Record<string, unknown>;
  aiTitle?: string;
  localTitle?: string;
  cwd?: string;
}): string {
  const raw = opts.raw || {};
  const recTitle = String(opts.recTitle || '').trim();
  const aiTitle = String(opts.aiTitle || '').trim();
  const desktopTitle = raw.titleSource === 'user' ? recTitle : aiTitle || recTitle;
  const localTitle = String(opts.localTitle || '').trim();
  return desktopTitle || localTitle || basenameFromPath(opts.cwd || '') || 'Claude 会话';
}

export function needsClaudeAutoTitle(
  raw: Record<string, unknown>,
  _title: string | undefined,
  mode: 'resume' | 'new'
): boolean {
  if (raw.titleSource === 'user') return false;
  if (mode === 'new') return true;
  if (raw.autoTitlePending === true) return true;
  // Only bridge-created pending jobs may auto-title. Desktop sessions keep their own names:
  // legacy desktop records carry no autoTitlePending/titleTurn markers, so there is deliberately
  // no title-length fallback that could take them over on resume.
  return false;
}

export function parseClaudeTranscriptRecords(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip giant metadata/blob records (file-history snapshots etc.) that rewind resolution never reads.
    if (
      trimmed.length > 1024 &&
      !trimmed.includes('"type":"user"') &&
      !trimmed.includes('"type": "user"') &&
      !trimmed.includes('"type":"assistant"') &&
      !trimmed.includes('"type": "assistant"')
    ) {
      continue;
    }
    try {
      const rec = JSON.parse(trimmed) as unknown;
      if (rec && typeof rec === 'object') out.push(rec as Record<string, unknown>);
    } catch {}
  }
  return out;
}

/**
 * Desktop read-state criterion (same as Agent Usage Pet's ClaudeReadStateReader): a session counts as
 * read once it has been focused at or after its last activity (`lastFocusedAt >= lastActivityAt`).
 */
export function claudeUnreadFromFocus(lastFocusedAt: unknown, lastActivityAt: unknown): boolean | undefined {
  const focused = Number(lastFocusedAt || 0);
  const activity = Number(lastActivityAt || 0);
  if (!Number.isFinite(focused) || focused <= 0) return undefined;
  if (!Number.isFinite(activity) || activity <= 0) return undefined;
  return activity > focused;
}

/**
 * Desktop `planRewind` resumes the CLI at the last assistant message before the edited user message
 * (`--resume-session-at <forkPoint> --fork-session`). We resolve it by walking the transcript's
 * `parentUuid` chain from the target user message back to the nearest main-chain assistant record.
 */
export function resolveClaudeRewindPoint(
  records: Array<Record<string, unknown>>,
  targetUuid: string
): { forkPoint?: string; reason?: 'not_found' | 'not_user' | 'no_previous_assistant' } {
  const byUuid = new Map<string, Record<string, unknown>>();
  for (const rec of records) {
    const uuid = typeof rec.uuid === 'string' ? rec.uuid : '';
    if (uuid && !byUuid.has(uuid)) byUuid.set(uuid, rec);
  }
  const target = byUuid.get(targetUuid);
  if (!target) return { reason: 'not_found' };
  if (String(target.type || '') !== 'user') return { reason: 'not_user' };
  let cur = typeof target.parentUuid === 'string' ? target.parentUuid : '';
  const visited = new Set<string>();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const rec = byUuid.get(cur);
    if (!rec) break;
    if (
      rec.isSidechain !== true &&
      !rec.parent_tool_use_id &&
      String(rec.type || '') === 'assistant' &&
      typeof rec.uuid === 'string' &&
      rec.uuid
    ) {
      return { forkPoint: rec.uuid };
    }
    cur = typeof rec.parentUuid === 'string' ? rec.parentUuid : '';
  }
  return { reason: 'no_previous_assistant' };
}

function isOneMillionClaudeModel(model: string | undefined, recModel?: string, settingsModel?: string): boolean {
  const joined = `${model || ''} ${recModel || ''} ${settingsModel || ''}`.toLowerCase();
  if (joined.includes('[1m]') || joined.includes('1m')) return true;
  if (/claude-(opus|sonnet|fable|mythos)-(5|4-8|4-7)/.test(joined)) return true;
  if (joined.includes('deepseek')) return true;
  return false;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Dynamically read Claude Desktop 3p / claude.exe's real Auto-compact context window configuration
 * from `~/.claude/settings.json`, `<cwd>/.claude/settings*.json`, and `~/.claude.json`
 * (`autoCompactWindowsCache` + `cachedGrowthBookFeatures.tengu_glimmering_blanket.windows`),
 * matching `claude.exe`'s exact `Eg()` resolution so mobile stays 100% synced even across Desktop updates!
 */
function computeClaudeAutoCompactPolicy(cwd?: string): ClaudeAutoCompactPolicy {
  const policy: ClaudeAutoCompactPolicy = {
    autoCompactEnabled: true,
    byModel: {},
    experimentWindows: {},
    clientDataWindows: {},
  };

  const envRaw = Number(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || 0);
  if (Number.isFinite(envRaw) && envRaw >= 100_000) {
    policy.envWindow = Math.floor(envRaw);
  }
  if (process.env.DISABLE_AUTO_COMPACT === '1' || process.env.DISABLE_AUTO_COMPACT === 'true') {
    policy.autoCompactEnabled = false;
  }

  const settingsPaths = [path.join(os.homedir(), '.claude', 'settings.json')];
  if (cwd) {
    settingsPaths.push(path.join(cwd, '.claude', 'settings.json'));
    settingsPaths.push(path.join(cwd, '.claude', 'settings.local.json'));
  }

  for (const sp of settingsPaths) {
    const data = readJsonSafe(sp);
    if (!data) continue;
    if (typeof data.autoCompactEnabled === 'boolean') {
      policy.autoCompactEnabled = data.autoCompactEnabled;
    }
    const envObj = (data.env as Record<string, unknown>) || {};
    if (envObj.DISABLE_AUTO_COMPACT === '1' || envObj.DISABLE_AUTO_COMPACT === 'true') {
      policy.autoCompactEnabled = false;
    }
    const envWin = Number(envObj.CLAUDE_CODE_AUTO_COMPACT_WINDOW || 0);
    if (Number.isFinite(envWin) && envWin >= 100_000) {
      policy.envWindow = Math.floor(envWin);
    }
    if (data.autoCompactWindow === 'auto') {
      policy.defaultWindow = 'auto';
    } else if (typeof data.autoCompactWindow === 'number' && data.autoCompactWindow >= 100_000) {
      policy.defaultWindow = Math.floor(data.autoCompactWindow);
    }
    const ms = data.modelSettings as Record<string, Record<string, unknown>> | undefined;
    if (ms && typeof ms === 'object') {
      for (const [k, v] of Object.entries(ms)) {
        if (!v || typeof v !== 'object') continue;
        const w = v.autoCompactWindow;
        if (w === 'auto') policy.byModel[canonicalizeClaudeModelKey(k)] = 'auto';
        else if (typeof w === 'number' && w >= 100_000) {
          policy.byModel[canonicalizeClaudeModelKey(k)] = Math.floor(w);
        }
      }
    }
  }

  const dotClaude = readJsonSafe(path.join(os.homedir(), '.claude.json'));
  if (dotClaude) {
    const cacheObj = dotClaude.autoCompactWindowsCache as Record<string, unknown> | undefined;
    if (cacheObj && typeof cacheObj === 'object') {
      const wins = (cacheObj.windows as Record<string, unknown>) || cacheObj;
      for (const [k, v] of Object.entries(wins)) {
        if (typeof v === 'number' && v >= 100_000) {
          policy.clientDataWindows[canonicalizeClaudeModelKey(k)] = Math.floor(v);
        }
      }
    }
    const gb = dotClaude.cachedGrowthBookFeatures as Record<string, Record<string, unknown>> | undefined;
    const blanket = gb?.tengu_glimmering_blanket;
    const blanketWins = blanket?.windows as Record<string, unknown> | undefined;
    if (blanketWins && typeof blanketWins === 'object') {
      for (const [k, v] of Object.entries(blanketWins)) {
        if (typeof v === 'number' && v >= 100_000) {
          policy.experimentWindows[canonicalizeClaudeModelKey(k)] = Math.floor(v);
        }
      }
    }
  }

  return policy;
}

const autoCompactPolicyCache = new Map<string, { sig: string; policy: ClaudeAutoCompactPolicy }>();

export function readClaudeAutoCompactPolicy(cwd?: string): ClaudeAutoCompactPolicy {
  const files = [
    path.join(os.homedir(), '.claude', 'settings.json'),
    path.join(os.homedir(), '.claude.json'),
  ];
  if (cwd) {
    files.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
  }
  let sig = '';
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      sig += `${f}:${st.mtimeMs}:${st.size}|`;
    } catch {
      sig += `${f}:missing|`;
    }
  }
  const key = cwd || '';
  const cached = autoCompactPolicyCache.get(key);
  if (cached && cached.sig === sig) return cached.policy;
  const policy = computeClaudeAutoCompactPolicy(cwd);
  autoCompactPolicyCache.set(key, { sig, policy });
  if (autoCompactPolicyCache.size > 80) {
    const first = autoCompactPolicyCache.keys().next().value;
    if (first !== undefined) autoCompactPolicyCache.delete(first);
  }
  return policy;
}

export function resolveClaudeContextWindowSpec(opts: {
  transcriptModel?: string;
  recordModel?: string;
  settingsModel?: string;
  usedInputTokens: number;
  policy: ClaudeAutoCompactPolicy;
  liveOverride?: LiveContextUsageOverride;
}): { maxTokens: number; modelMaxTokens: number; autoCompactLabel: string; autoCompactThreshold?: number } {
  const modelMaxTokens = isOneMillionClaudeModel(opts.transcriptModel, opts.recordModel, opts.settingsModel)
    ? 1_000_000
    : 200_000;

  // 1. Live ground truth straight from claude.exe `get_context_usage` RPC (automatically adapts to any future Claude Desktop version!)
  if (opts.liveOverride && opts.liveOverride.rawMaxTokens >= 100_000) {
    let maxT = opts.liveOverride.rawMaxTokens;
    if (opts.usedInputTokens > maxT && modelMaxTokens > maxT) {
      maxT = modelMaxTokens;
    }
    const kLabel = maxT >= 1_000_000 ? `${(maxT / 1_000_000).toFixed(0)}M` : `${Math.round(maxT / 1000)}K`;
    return {
      maxTokens: maxT,
      modelMaxTokens,
      autoCompactThreshold: opts.liveOverride.autoCompactThreshold,
      autoCompactLabel:
        opts.liveOverride.autocompactSource === 'settings' ? `Custom (${kLabel})` : `Auto (${kLabel})`,
    };
  }

  const p = opts.policy;
  const candidateKeys = [
    canonicalizeClaudeModelKey(opts.recordModel),
    canonicalizeClaudeModelKey(opts.transcriptModel),
    canonicalizeClaudeModelKey(opts.settingsModel),
  ].filter(Boolean);

  let effective = modelMaxTokens;
  let source: 'env' | 'settings' | 'auto' = 'auto';

  if (p.autoCompactEnabled) {
    if (p.envWindow) {
      effective = Math.min(modelMaxTokens, p.envWindow);
      source = 'env';
    } else {
      let configured: number | 'auto' | undefined;
      for (const k of candidateKeys) {
        if (Object.hasOwn(p.byModel, k)) {
          configured = p.byModel[k];
          break;
        }
      }
      if (configured === undefined) configured = p.defaultWindow;

      if (typeof configured === 'number') {
        effective = Math.min(modelMaxTokens, configured);
        source = 'settings';
      } else {
        // Auto resolution: clientdata -> GrowthBook experiment (`tengu_glimmering_blanket`, currently 400K on 1M models!)
        let autoWin: number | undefined;
        for (const k of candidateKeys) {
          if (p.clientDataWindows[k]) {
            autoWin = p.clientDataWindows[k];
            break;
          }
        }
        if (!autoWin) autoWin = p.clientDataWindows.default;
        if (!autoWin) {
          for (const k of candidateKeys) {
            if (p.experimentWindows[k]) {
              autoWin = p.experimentWindows[k];
              break;
            }
          }
        }
        if (!autoWin) autoWin = p.experimentWindows.default;
        // If session uses DeepSeek/custom alias on a 1M Desktop model and experiment table has uniform window for Claude 5/4.8 models, honor it!
        if (!autoWin && modelMaxTokens >= 1_000_000) {
          const vals = Object.values(p.experimentWindows);
          if (vals.length > 0) autoWin = vals[0];
        }
        if (autoWin && autoWin >= 100_000) {
          effective = Math.min(modelMaxTokens, autoWin);
          source = 'auto';
        }
      }
    }
  }

  // Dynamic load-raise safety if usage already surpassed auto-compact window (matches claude.exe behavior)
  if (opts.usedInputTokens > effective && modelMaxTokens > effective) {
    effective = modelMaxTokens;
  }

  const kLabel = effective >= 1_000_000 ? `${(effective / 1_000_000).toFixed(0)}M` : `${Math.round(effective / 1000)}K`;
  const autoCompactLabel =
    source === 'settings' || source === 'env'
      ? `Custom (${kLabel})`
      : p.autoCompactEnabled && effective < modelMaxTokens
        ? `Auto (${kLabel})`
        : `${kLabel}`;

  return {
    maxTokens: effective,
    modelMaxTokens,
    autoCompactThreshold: p.autoCompactEnabled ? Math.max(0, effective - 33_000) : undefined,
    autoCompactLabel,
  };
}

function detectClaudeLimitAlert(text: string | undefined): LimitAlert | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const isLimit =
    lower.includes('usage limit') ||
    lower.includes('rate limit') ||
    lower.includes('credit balance') ||
    lower.includes('insufficient balance') ||
    lower.includes('quota') ||
    lower.includes('429') ||
    lower.includes('overloaded_error');
  if (!isLimit) return null;
  return {
    kind: lower.includes('credit') || lower.includes('balance') ? 'credits' : lower.includes('rate') ? 'rate_limit' : 'quota',
    message: trimmed.slice(0, 260),
  };
}

const ALLOWED_CLAUDE_UPLOAD_IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);

function isTrustedClaudeUploadedImagePath(rawPath: string): boolean {
  const ext = path.extname(rawPath).toLowerCase();
  if (!ALLOWED_CLAUDE_UPLOAD_IMG_EXTS.has(ext)) return false;
  if (isAllowedUploadPath(rawPath)) return true;
  let candidate = path.resolve(rawPath);
  try {
    if (fs.existsSync(candidate)) candidate = fs.realpathSync(candidate);
  } catch {
    return false;
  }
  const tmpUploadsRoot = `${path.resolve(os.tmpdir(), 'multiagent-uploads').toLowerCase()}${path.sep}`;
  return candidate.toLowerCase().startsWith(tmpUploadsRoot);
}

function extractUploadedPathsFromClaudeText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /\[Uploaded image saved at:\s*([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].trim();
    if (p && !seen.has(p.toLowerCase()) && isTrustedClaudeUploadedImagePath(p)) {
      seen.add(p.toLowerCase());
      out.push(p);
    }
  }
  return out;
}

/** Build image attachments for paths that already exist on disk (stable mediaId across live + persisted messages). */
function buildUploadedPathImageAttachments(paths: string[]): NonNullable<ChatMessage['attachments']> {
  const out: NonNullable<ChatMessage['attachments']> = [];
  const seen = new Set<string>();
  for (const imgPath of paths) {
    if (!imgPath) continue;
    const key = path.resolve(imgPath).toLowerCase();
    if (seen.has(key)) continue;
    const reg = mediaStore.registerFile(imgPath);
    if (!reg) continue;
    seen.add(key);
    out.push({
      kind: 'image',
      mimeType: reg.mimeType,
      mediaId: reg.mediaId,
      thumbUrl: reg.thumbUrl,
      fullUrl: reg.fullUrl,
      name: basenameFromPath(imgPath) || '图片附件',
      sizeBytes: reg.sizeBytes,
    });
  }
  return out;
}

const SYNTHETIC_USER_PREFIXES = [
  '[MultiAgent 自动续跑]',
  'This session is being continued from a previous conversation',
  '<command-message>',
  '<command-name>',
  '<local-command-caveat>',
  '<system-reminder>',
  '<task-notification>',
  '<cross-session-message>',
  '<teammate-message>',
  '<agent-message>',
];

function stripSyntheticXml(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '')
    .replace(/<cross-session-message[\s\S]*?<\/cross-session-message>/gi, '')
    .trim();
}

export function isSyntheticClaudeUserText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (SYNTHETIC_USER_PREFIXES.some((p) => t.startsWith(p))) return true;
  if (t.includes('<system-reminder>') && stripSyntheticXml(t).length === 0) return true;
  return false;
}

/** Claude Code writes this synthetic user record when the user explicitly stopped a turn (Esc / Stop button). */
function isCancelMarkerUserText(text: string): boolean {
  return /^\[Request interrupted by user(?: for tool use)?\]\s*$/i.test(text.trim());
}

function isClaudeShellToolName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    n === 'bash' ||
    n === 'powershell' ||
    n === 'pwsh' ||
    n === 'shell' ||
    n.includes('terminal') ||
    n.includes('command')
  );
}

function mapClaudeToolKind(name: string): StepKind {
  const n = name.toLowerCase();
  if (isClaudeShellToolName(name)) return 'command';
  if (n === 'read' || n.includes('view')) return 'file_read';
  if (n === 'edit' || n === 'write' || n === 'notebookedit') return 'file_edit';
  if (n === 'grep' || n === 'glob' || n.includes('search') || n === 'websearch' || n === 'webfetch') return 'search';
  return 'tool';
}

function summarizeClaudeTool(name: string, input: Record<string, unknown>): { title: string; detail?: string; filePath?: string } {
  if (name === 'SendUserFile') {
    const files = Array.isArray(input.files)
      ? (input.files as unknown[]).filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : [];
    const caption = typeof input.caption === 'string' ? input.caption.trim() : '';
    const title = caption
      ? caption.length > 96 ? `${caption.slice(0, 93)}...` : caption
      : files.length > 0
        ? `Sent ${files.length} file${files.length === 1 ? '' : 's'}`
        : 'Sent files';
    return {
      title,
      detail: files.length > 0 ? files.map((f) => basenameFromPath(f) || f).join('\n') : undefined,
    };
  }
  if (isClaudeShellToolName(name) && typeof input.command === 'string') {
    const desc = typeof input.description === 'string' ? input.description.trim() : '';
    return { title: desc || input.command, detail: input.command };
  }
  if ((name === 'Read' || name === 'Edit' || name === 'Write' || name === 'MultiEdit') && typeof input.file_path === 'string') {
    const label = name === 'Read' ? 'Viewed' : name === 'Write' ? 'Created' : 'Edited';
    return { title: `${label} ${basenameFromPath(input.file_path)}`, detail: input.file_path, filePath: input.file_path };
  }
  if ((name === 'Grep' || name === 'Glob') && typeof input.pattern === 'string') {
    const pattern = input.pattern.trim();
    const clipped = pattern.length > 72 ? `${pattern.slice(0, 69)}...` : pattern;
    return { title: `${name}: ${clipped}`, detail: JSON.stringify(input, null, 2).slice(0, 800) };
  }
  if ((name === 'Agent' || name === 'Task') && typeof input.description === 'string') {
    return { title: `Subagent: ${input.description}`, detail: typeof input.prompt === 'string' ? input.prompt.slice(0, 1200) : undefined };
  }
  const fallbackDesc = typeof input.description === 'string' ? input.description.trim() : '';
  return {
    title: fallbackDesc || name,
    detail: Object.keys(input).length > 0 ? JSON.stringify(input, null, 2).slice(0, 1200) : undefined,
  };
}

/**
 * Pair each live user bubble with at most one persisted transcript user record (in order).
 * Prevents repeated captions / empty image-only captions from being swallowed by an older record.
 */
export function matchClaudeLiveUserMessages(
  liveMessages: ChatMessage[],
  persistedSlice: ChatMessage[]
): {
  missingUsers: ChatMessage[];
  attachmentPatches: Array<{ index: number; attachments: NonNullable<ChatMessage['attachments']> }>;
} {
  const missingIdx = new Set<number>(liveMessages.map((_, i) => i));
  const attachmentPatches: Array<{ index: number; attachments: NonNullable<ChatMessage['attachments']> }> = [];
  for (let pi = 0; pi < persistedSlice.length; pi++) {
    const fm = persistedSlice[pi];
    if (fm.role !== 'user') continue;
    const norm = normalizeUploadedMediaDisplayText(fm.content);
    let matchedLiveIdx = -1;
    for (const li of missingIdx) {
      if (normalizeUploadedMediaDisplayText(liveMessages[li].content) === norm) {
        matchedLiveIdx = li;
        break;
      }
    }
    if (matchedLiveIdx < 0) continue;
    missingIdx.delete(matchedLiveIdx);
    const liveAtts = liveMessages[matchedLiveIdx].attachments;
    if ((!fm.attachments || fm.attachments.length === 0) && liveAtts && liveAtts.length > 0) {
      attachmentPatches.push({ index: pi, attachments: liveAtts });
    }
  }
  return {
    missingUsers: liveMessages.filter((_, i) => missingIdx.has(i)),
    attachmentPatches,
  };
}

export const CLAUDE_SKIP_ANSWER_TEXT =
  'The user did not answer this question. Make a reasonable assumption and carry on, but tell the user what assumption you made.';

function claudeLiveActivityLabel(step: ExecutionStep): string {
  const tn = (step.toolName || '').toLowerCase();
  if (tn === 'mcp__ccd_turn__update_plan' || tn === 'todowrite') return 'Updating plan';
  if (tn === 'mcp__ccd_turn__wrap_up') return 'Wrapping up';
  return formatStepLiveStatus(step);
}

/** Current one-line activity for a running Claude turn ("Thinking" / "Editing x" / Bash description). */
function deriveClaudeLiveStatus(msg: ChatMessage | undefined): string {
  if (!msg) return 'Thinking';
  const steps = msg.steps || [];
  const lastRunning = [...steps].reverse().find((s) => s.status === 'running' && s.kind !== 'status');
  if (lastRunning) return claudeLiveActivityLabel(lastRunning);
  const segs = msg.segments || [];
  const lastSeg = segs[segs.length - 1];
  if (lastSeg && lastSeg.text && !(lastSeg.stepIds && lastSeg.stepIds.length > 0) && msg.pending === false) {
    return 'Writing response';
  }
  const last = [...steps].reverse().find((s) => isVisibleActivityStep(s));
  return last ? claudeLiveActivityLabel(last) : 'Thinking';
}

function claudeSegmentsPushText(segments: MessageSegment[], text: string): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.text !== undefined && !(last.stepIds && last.stepIds.length > 0)) {
    last.text = last.text ? `${last.text}\n\n${text}` : text;
  } else {
    segments.push({ text });
  }
}

function claudeSegmentsPushStep(segments: MessageSegment[], stepId: string): void {
  if (!stepId) return;
  const last = segments[segments.length - 1];
  if (last) {
    if (!last.stepIds) last.stepIds = [];
    last.stepIds.push(stepId);
  } else {
    segments.push({ stepIds: [stepId] });
  }
}

/** Streaming text delta: extends the open text segment or starts a new one after a tool/thinking step. */
export function appendClaudeLiveTextDelta(msg: ChatMessage, delta: string): void {
  msg.content += delta;
  const segs = (msg.segments ||= []);
  const lastSeg = segs[segs.length - 1];
  if (lastSeg && lastSeg.text !== undefined && !(lastSeg.stepIds && lastSeg.stepIds.length > 0)) {
    lastSeg.text += delta;
  } else {
    segs.push({ text: delta });
  }
}

/** Complete assistant message event: replaces the streamed open text block with its authoritative text. */
export function reconcileClaudeLiveAssistantText(msg: ChatMessage, combined: string): void {
  if (!combined.trim()) return;
  const segs = (msg.segments ||= []);
  const lastSeg = segs[segs.length - 1];
  if (lastSeg && lastSeg.text !== undefined && !(lastSeg.stepIds && lastSeg.stepIds.length > 0)) {
    lastSeg.text = combined;
  } else {
    segs.push({ text: combined });
  }
  msg.content = segs
    .map((s) => s.text || '')
    .filter((t) => t.trim().length > 0)
    .join('\n\n');
  msg.pending = false;
}

export function appendClaudeLiveStep(msg: ChatMessage, stepId: string): void {
  claudeSegmentsPushStep((msg.segments ||= []), stepId);
}

/**
 * Process one complete `assistant` stream event's content blocks in order. Text blocks are
 * reconciled BEFORE the tool steps that follow them, so a streamed open text segment keeps its
 * text and receives the tool stepIds instead of being duplicated into a second segment.
 */
export function applyClaudeLiveAssistantBlocks(
  msg: ChatMessage,
  blocks: Array<Record<string, unknown>>,
  onToolUse: (block: Record<string, unknown>) => void
): void {
  let pendingTexts: string[] = [];
  const flushText = () => {
    if (pendingTexts.length === 0) return;
    const combined = pendingTexts.join('\n\n').trim();
    pendingTexts = [];
    reconcileClaudeLiveAssistantText(msg, combined);
  };
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      pendingTexts.push(b.text);
    } else if (b.type === 'tool_use') {
      flushText();
      onToolUse(b);
    }
  }
  flushText();
}

function finalizeClaudeSegments(segments: MessageSegment[] | undefined): MessageSegment[] | undefined {
  if (!segments || segments.length === 0) return undefined;
  const out: MessageSegment[] = [];
  for (const seg of segments) {
    const hasText = typeof seg.text === 'string' && seg.text.trim().length > 0;
    const hasSteps = Array.isArray(seg.stepIds) && seg.stepIds.length > 0;
    if (!hasText && !hasSteps) continue;
    out.push({
      ...(hasText ? { text: seg.text } : {}),
      ...(hasSteps ? { stepIds: seg.stepIds } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function isClaudeNextStepToolName(name: string): boolean {
  return name === 'mcp__ccd_turn__wrap_up' || /(?:^|__)wrap_up$/i.test(name);
}

export function parseClaudeAskQuestions(input: Record<string, unknown>): QuestionItem[] {
  const rawQs = Array.isArray(input.questions) ? (input.questions as Array<Record<string, unknown>>) : [];
  if (rawQs.length === 0 && typeof input.question === 'string' && input.question.trim()) {
    return [
      {
        id: 'q0',
        question: input.question.trim(),
        options: [],
        allowOther: true,
        allowSkip: true,
      },
    ];
  }
  const out: QuestionItem[] = [];
  rawQs.forEach((q, qi) => {
    if (!q || typeof q !== 'object') return;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) return;
    const optsRaw = Array.isArray(q.options) ? (q.options as unknown[]) : [];
    const options = optsRaw
      .map((rawOpt, oi) => {
        if (typeof rawOpt === 'string') {
          const label = rawOpt.trim();
          return label ? { id: label, label } : null;
        }
        if (!rawOpt || typeof rawOpt !== 'object') return null;
        const o = rawOpt as Record<string, unknown>;
        const label = typeof o.label === 'string' ? o.label.trim() : typeof o.text === 'string' ? o.text.trim() : '';
        if (!label) return null;
        const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
        return { id: label || String(oi), label, ...(description ? { description } : {}) };
      })
      .filter((o): o is { id: string; label: string; description?: string } => Boolean(o));
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    out.push({
      id: `q${qi}`,
      ...(header ? { header } : {}),
      question,
      options,
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      allowOther: true,
      allowSkip: true,
    });
  });
  return out;
}

export function buildClaudeAskPendingQuestion(
  toolUseId: string,
  input: Record<string, unknown>,
  ts: number,
  answerable = false,
  readonlyReason = '该问题正由电脑端 Claude 会话等待回答，请在电脑端处理'
): PendingQuestion | undefined {
  const questions = parseClaudeAskQuestions(input);
  if (questions.length === 0) return undefined;
  return {
    id: `cc-ask-${toolUseId}`,
    source: 'tool',
    title: questions[0].question.slice(0, 120),
    ts,
    answerable,
    ...(answerable ? {} : { readonlyReason }),
    questions,
  };
}

/** Bounded human-readable preview of a tool call shown in the approval card (kept small for snapshots). */
export function buildClaudeApprovalPreview(
  toolName: string,
  input: Record<string, unknown>,
  maxLen = 1200,
  fallbackDescription?: string
): string | undefined {
  const clip = (raw: string): string => {
    const s = raw.trim();
    if (!s) return '';
    return s.length > maxLen ? `${s.slice(0, maxLen)}\n…（已截断，共 ${s.length} 字符）` : s;
  };
  const inputDesc = typeof input.description === 'string' ? input.description.trim() : '';
  const desc = inputDesc || (typeof fallbackDescription === 'string' ? fallbackDescription.trim() : '');
  if (toolName === 'Bash' || typeof input.command === 'string') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (cmd.trim()) {
      return clip(`${desc ? `${desc}\n` : ''}$ ${cmd}`);
    }
  }
  if (typeof input.file_path === 'string') return clip(desc ? `${desc}\n${input.file_path}` : input.file_path);
  if (typeof input.path === 'string') return clip(desc ? `${desc}\n${input.path}` : input.path);
  if (typeof input.url === 'string') return clip(desc ? `${desc}\n${input.url}` : input.url);
  if (typeof input.pattern === 'string') return clip(input.pattern);
  if (typeof input.prompt === 'string') return clip(input.prompt);
  try {
    const j = JSON.stringify(input);
    return j && j !== '{}' ? clip(desc ? `${desc}\n${j}` : j) : desc ? clip(desc) : undefined;
  } catch {
    return desc ? clip(desc) : undefined;
  }
}

/** Turn the CLI's real `permission_suggestions` (PermissionUpdate[]) into the label/description of the "always allow" option. */
export function describeClaudePermissionSuggestion(suggestions: unknown[] | undefined): {
  label: string;
  description?: string;
} | undefined {
  if (!Array.isArray(suggestions) || suggestions.length === 0) return undefined;
  const ruleTexts: string[] = [];
  const directories: string[] = [];
  const destinations = new Set<string>();
  let setMode: string | undefined;
  for (const raw of suggestions) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    if (typeof s.destination === 'string') destinations.add(s.destination);
    if (s.type === 'addRules' && Array.isArray(s.rules)) {
      for (const r of s.rules) {
        if (!r || typeof r !== 'object') continue;
        const rr = r as Record<string, unknown>;
        const tool = typeof rr.toolName === 'string' ? rr.toolName.trim() : '';
        const content = typeof rr.ruleContent === 'string' ? rr.ruleContent.trim() : '';
        if (tool) ruleTexts.push(content ? `${tool}(${content})` : tool);
      }
    } else if (s.type === 'addDirectories' && Array.isArray(s.directories)) {
      for (const d of s.directories) if (typeof d === 'string' && d.trim()) directories.push(d.trim());
    } else if (s.type === 'setMode' && typeof s.mode === 'string') {
      setMode = s.mode;
    }
  }
  const dest = destinations.size === 1 ? Array.from(destinations)[0] : '';
  const label =
    dest === 'session' || !dest
      ? '本会话始终允许'
      : dest === 'userSettings'
        ? '始终允许（保存到用户设置）'
        : dest === 'projectSettings'
          ? '始终允许（保存到项目设置）'
          : dest === 'localSettings'
            ? '始终允许（保存到本地设置）'
            : '始终允许';
  const parts: string[] = [];
  if (ruleTexts.length > 0) {
    parts.push(ruleTexts.slice(0, 3).join('、') + (ruleTexts.length > 3 ? ` 等 ${ruleTexts.length} 条规则` : ''));
  }
  if (directories.length > 0) {
    parts.push(`允许访问 ${directories.slice(0, 2).join('、')}${directories.length > 2 ? ` 等 ${directories.length} 个目录` : ''}`);
  }
  if (setMode) parts.push(`切换到 ${setMode} 模式`);
  return { label, description: parts.length > 0 ? parts.join('；').slice(0, 180) : '应用建议的权限规则' };
}

/**
 * Build the phone-side approval card for a live `can_use_tool` control_request (non-AskUserQuestion).
 * Options are carried as `actionId`: `allow` (once) / `allow_always` (apply permission_suggestions) / `deny`.
 */
export function buildClaudeApprovalPendingQuestion(opts: {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  decisionReason?: string;
  /** Real `req.permission_suggestions` from the CLI; absent/empty means the CLI offers no "always allow" rule. */
  permissionSuggestions?: unknown[];
  /** Back-compat flag (older callers/tests): force-show the always-allow option even without parsed suggestions. */
  hasPermissionSuggestions?: boolean;
  requestDescription?: string;
  ts: number;
}): PendingQuestion {
  const reason = opts.decisionReason?.trim();
  const always = describeClaudePermissionSuggestion(opts.permissionSuggestions) ||
    (opts.hasPermissionSuggestions
      ? { label: '本会话始终允许', description: '本会话内同类操作不再询问' }
      : undefined);
  const options: PendingApprovalOption[] = [
    { id: 'allow', label: '批准', description: '仅允许这一次' },
    ...(always ? [{ id: 'allow_always', label: always.label, ...(always.description ? { description: always.description } : {}) }] : []),
    { id: 'deny', label: '拒绝', description: '拒绝这次操作，让 Claude 继续' },
  ];
  return {
    id: `cc-approval-${opts.requestId}`,
    source: 'approval',
    title: `需要你批准 ${opts.toolName} 操作`.slice(0, 120),
    ts: opts.ts,
    answerable: true,
    approval: {
      toolName: opts.toolName,
      preview: buildClaudeApprovalPreview(opts.toolName, opts.input, 1200, opts.requestDescription),
      ...(reason ? { reason: reason.slice(0, 300) } : {}),
      options,
    },
  };
}

/** Build the stdin `control_response` frame answering a `can_use_tool` request. */
export function buildClaudeApprovalControlResponse(
  req: Pick<ClaudeApprovalRequestState, 'requestId' | 'input' | 'permissionSuggestions'>,
  actionId: string,
  denyMessage?: string
): Record<string, unknown> {
  const response =
    actionId === 'deny'
      ? { behavior: 'deny', message: denyMessage?.trim().slice(0, 500) || '用户在手机端拒绝了该操作' }
      : {
          behavior: 'allow',
          updatedInput: req.input,
          ...(actionId === 'allow_always' && req.permissionSuggestions.length > 0
            ? { updatedPermissions: req.permissionSuggestions }
            : {}),
        };
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: req.requestId, response },
  };
}

export function extractClaudeAskAnswersFromResult(
  toolUseResult: unknown,
  resultText: string
): Record<string, string[]> | undefined {
  if (toolUseResult && typeof toolUseResult === 'object') {
    const ans = (toolUseResult as Record<string, unknown>).answers;
    if (ans && typeof ans === 'object' && !Array.isArray(ans)) {
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(ans as Record<string, unknown>)) {
        if (Array.isArray(v)) out[k] = v.map((x) => String(x ?? '')).filter(Boolean);
        else if (typeof v === 'string' && v.trim()) out[k] = [v];
      }
      if (Object.keys(out).length > 0) return out;
    }
  }
  const text = resultText.trim();
  if (!text || /interrupted/i.test(text)) return undefined;
  const out: Record<string, string[]> = {};
  const re = /"([^"]+)"\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const vals = m[2]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (m[1] && vals.length > 0) out[m[1]] = vals;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildClaudeAnswerEchoText(
  questions: QuestionItem[],
  answersMap: Record<string, string[]>
): string {
  const lines: string[] = [];
  for (const q of questions || []) {
    const raw = answersMap[q.question];
    const vals = Array.isArray(raw)
      ? raw
          .map((x) => String(x ?? '').trim())
          .map((x) =>
            !x || x === CLAUDE_SKIP_ANSWER_TEXT || /^The user did not answer this question/i.test(x) ? '跳过' : x
          )
          .filter((x, i, arr) => arr.indexOf(x) === i)
      : [];
    const shown = vals.length > 0 ? vals : ['跳过'];
    lines.push(q.question ? `${q.question}：${shown.join('，')}` : shown.join('，'));
  }
  return lines.join('\n');
}

export function buildClaudeAnswersMap(
  questions: QuestionItem[],
  originalQuestions: Array<Record<string, unknown>>,
  answersInput: QuestionAnswerItem[]
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  questions.forEach((q, qi) => {
    const idxMatch = /^q(\d+)$/.exec(q.id);
    const origIdx = idxMatch ? Number(idxMatch[1]) : qi;
    const origQ = originalQuestions[origIdx];
    const key =
      (origQ && typeof origQ.question === 'string' && origQ.question) ||
      q.question;
    const item = answersInput.find((a) => a && a.questionId === q.id) || answersInput[qi];
    const labels: string[] = [];
    if (item && item.skipped !== true) {
      for (const oid of item.optionIds || []) {
        const opt = q.options.find((o) => o.id === oid);
        if (opt && !labels.includes(opt.label)) labels.push(opt.label);
      }
    }
    const text = item && item.skipped !== true && typeof item.text === 'string' ? item.text.trim() : '';
    let values: string[];
    if (!item || item.skipped === true) {
      values = [CLAUDE_SKIP_ANSWER_TEXT];
    } else if (q.multiSelect) {
      values = [...labels];
      if (text && !values.includes(text)) values.push(text);
      if (values.length === 0) values = [CLAUDE_SKIP_ANSWER_TEXT];
    } else if (text) {
      values = [text];
    } else if (labels.length > 0) {
      values = [labels[0]];
    } else {
      values = [CLAUDE_SKIP_ANSWER_TEXT];
    }
    map[key] = values;
  });
  return map;
}

export function buildClaudeNextStepQuestion(
  toolUseId: string,
  input: Record<string, unknown>,
  ts: number
): PendingQuestion | undefined {
  const ask = typeof input.ask === 'string' && input.ask.trim() ? input.ask.trim() : undefined;
  const recap = typeof input.recap === 'string' && input.recap.trim() ? input.recap.trim().slice(0, 800) : undefined;
  const blocked = input.blocked === true;
  const rawActions = Array.isArray(input.actions) ? (input.actions as Array<Record<string, unknown>>) : [];
  const actions: NextStepAction[] = [];
  rawActions.forEach((a, i) => {
    if (!a || typeof a !== 'object') return;
    const label = typeof a.label === 'string' ? a.label.trim() : '';
    if (!label) return;
    const message = typeof a.message === 'string' ? a.message.trim() : '';
    const description = typeof a.description === 'string' && a.description.trim() ? a.description.trim() : undefined;
    const action = typeof a.action === 'string' && a.action.trim() ? a.action.trim() : undefined;
    actions.push({
      id: `a${i}`,
      label,
      message: message || label,
      ...(description ? { description } : {}),
      ...(action ? { action } : {}),
    });
  });
  if (!ask && actions.length === 0 && !blocked) return undefined;
  const title = ask || actions[0]?.label || '下一步';
  return {
    id: `cc-next-${toolUseId}`,
    source: 'next_step',
    title: title.slice(0, 120),
    ts,
    answerable: true,
    ...(ask ? { ask } : {}),
    ...(recap ? { recap } : {}),
    ...(blocked ? { blocked: true } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}

export interface ClaudeTaskNotification {
  taskId?: string;
  toolUseId?: string;
  status?: string;
  summary?: string;
  result?: string;
}

function decodeClaudeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Parses a `<task-notification>` XML blob emitted when a background Claude task/subagent stops. */
export function parseClaudeTaskNotification(xml: string): ClaudeTaskNotification | null {
  if (!xml || !xml.includes('<task-notification')) return null;
  const pick = (tag: string): string | undefined => {
    const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    const v = m?.[1] ? decodeClaudeXmlEntities(m[1]).trim() : '';
    return v || undefined;
  };
  const taskId = pick('task-id');
  const toolUseId = pick('tool-use-id');
  if (!taskId && !toolUseId) return null;
  const result = pick('result');
  const status = pick('status');
  const summary = pick('summary');
  return {
    ...(taskId ? { taskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
    ...(result ? { result } : {}),
  };
}

/**
 * Distinguish a background Bash launch acknowledgement (`Command running in background with ID: ...`,
 * toolUseResult.backgroundTaskId) from a normal/foreground tool result. Launch acks must keep the task
 * running until its later `<task-notification>` settles it.
 */
export function extractClaudeBackgroundLaunchInfo(
  toolUseResult: unknown,
  outText: string
): { isLaunch: boolean; taskId?: string; outputPath?: string } {
  const tur =
    toolUseResult && typeof toolUseResult === 'object'
      ? (toolUseResult as Record<string, unknown>)
      : {};
  const rawTaskId =
    typeof tur.backgroundTaskId === 'string' && tur.backgroundTaskId.trim()
      ? tur.backgroundTaskId.trim()
      : outText.match(/Command running in background with ID:\s*([A-Za-z0-9_-]+)/i)?.[1] || '';
  const rawOutputPath =
    typeof tur.backgroundOutputPath === 'string' && tur.backgroundOutputPath.trim()
      ? tur.backgroundOutputPath.trim()
      : outText.match(/Output is being written to:\s*([^\r\n]+?)(?:\.\s|\.?$)/i)?.[1]?.trim() || '';
  const isLaunch = Boolean(rawTaskId) || /^Command running in background\b/i.test(outText.trim());
  return {
    isLaunch,
    ...(rawTaskId ? { taskId: rawTaskId } : {}),
    ...(rawOutputPath ? { outputPath: rawOutputPath } : {}),
  };
}

/**
 * Claude Code's TaskStop tool kills a background shell via a normal tool_result
 * (`{ task_id, message: "Successfully stopped task: <id> ..." }`) and does NOT emit a later
 * `<task-notification>`. Detect that result so stopped background tasks do not stay Running forever.
 */
export function extractClaudeStoppedTaskId(toolUseResult: unknown, outText: string): string | undefined {
  const candidates: Array<Record<string, unknown>> = [];
  if (toolUseResult && typeof toolUseResult === 'object') {
    candidates.push(toolUseResult as Record<string, unknown>);
  }
  // TaskStop's content is a JSON string like {"message":"Successfully stopped task: <id> ...","task_id":"<id>"}.
  // Only parse structured JSON objects here — never regex arbitrary Bash/Read output (it may quote this text).
  const trimmed = (outText || '').trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') candidates.push(parsed as Record<string, unknown>);
    } catch {}
  }
  for (const c of candidates) {
    const message = typeof c.message === 'string' ? c.message.trim() : '';
    const taskId = typeof c.task_id === 'string' ? c.task_id.trim() : '';
    if (taskId && /^Successfully stopped task:/i.test(message)) return taskId;
    const msgMatch = message.match(/^Successfully stopped task:\s*([A-Za-z0-9_-]+)/i);
    if (msgMatch?.[1]) return msgMatch[1];
  }
  return undefined;
}

/** Cheap tail read of a Claude subagent JSONL: latest assistant text snippet + timestamp. */
const claudeTailSnippetCache = new Map<
  string,
  { mtimeMs: number; size: number; snippet: { preview?: string; lastTs?: number } }
>();

function readClaudeJsonlTailSnippet(
  filePath: string,
  maxBytes = 262_144
): { preview?: string; lastTs?: number } {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return {};
    const cached = claudeTailSnippetCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.snippet;
    }
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (start > 0 && lines.length > 0) lines.shift();
    let preview: string | undefined;
    let lastTs: number | undefined;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line.length > 2_000_000) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!lastTs && typeof rec.timestamp === 'string') {
        const ms = Date.parse(rec.timestamp);
        if (Number.isFinite(ms)) lastTs = ms;
      }
      if (!preview && rec.type === 'assistant') {
        const msg = (rec.message as Record<string, unknown>) || {};
        const c = msg.content;
        let txt = '';
        if (typeof c === 'string') txt = c.trim();
        else if (Array.isArray(c)) {
          txt = (c as Array<Record<string, unknown>>)
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => String(b.text))
            .join('\n')
            .trim();
        }
        if (txt) preview = txt.slice(0, 360);
      }
      if (preview && lastTs) break;
    }
    const snippet = {
      ...(preview ? { preview } : {}),
      ...(lastTs ? { lastTs } : {}),
    };
    if (claudeTailSnippetCache.size >= 500) {
      const oldest = claudeTailSnippetCache.keys().next().value;
      if (oldest) claudeTailSnippetCache.delete(oldest);
    }
    claudeTailSnippetCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, snippet });
    return snippet;
  } catch {
    return {};
  }
}

/**
 * Pure parser for Claude Code JSONL transcripts.
 * Strictly prevents thinking blocks, compaction summaries, isMeta records,
 * system-reminders, and tool_result entries from ever appearing as user bubbles!
 */
export interface ClaudeAsideRecord {
  messageUuid?: string;
  text: string;
  at?: number;
}

/**
 * Claude Desktop 3p answers mid-task steers ("asides") itself and never writes them as transcript
 * assistant records: the transcript only carries a `hook_additional_context` (prompt.submit) attachment
 * quoting the reply, and `local_*.json` keeps the same text under `asides[]`.
 */
export function extractClaudeAsideText(content: unknown): string | null {
  const parts = Array.isArray(content)
    ? content.filter((x): x is string => typeof x === 'string')
    : typeof content === 'string'
      ? [content]
      : [];
  const marker = 'The user has read this reply of yours: "';
  for (const part of parts) {
    const idx = part.indexOf(marker);
    if (idx < 0) continue;
    const rest = part.slice(idx + marker.length);
    const term = rest.search(/"\s*\r?\n\s*Treat the reply as said/);
    let reply: string;
    if (term >= 0) reply = rest.slice(0, term);
    else {
      const lastQuote = rest.lastIndexOf('"');
      reply = lastQuote > 0 ? rest.slice(0, lastQuote) : rest;
    }
    const trimmed = reply.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export function readClaudeDesktopAsides(raw: Record<string, unknown> | undefined): ClaudeAsideRecord[] {
  const list = raw && Array.isArray(raw.asides) ? (raw.asides as Array<Record<string, unknown>>) : [];
  const out: ClaudeAsideRecord[] = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    if (typeof a.status === 'string' && a.status !== 'done') continue;
    const text = typeof a.text === 'string' ? a.text.trim() : '';
    if (!text) continue;
    out.push({
      messageUuid: typeof a.messageUuid === 'string' ? a.messageUuid : undefined,
      text,
      at: typeof a.at === 'number' && Number.isFinite(a.at) ? a.at : undefined,
    });
  }
  return out;
}

const CLAUDE_TOOL_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif|avif|bmp)$/i;
const CLAUDE_TOOL_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const CLAUDE_MAX_TOOL_IMAGE_BYTES = 25 * 1024 * 1024;
const CLAUDE_MAX_TOOL_IMAGE_BASE64_CHARS = Math.ceil((CLAUDE_MAX_TOOL_IMAGE_BYTES * 4) / 3) + 1024;

/**
 * Collect screenshots/images returned by a Claude tool call: inline base64 `image` blocks inside the
 * `tool_result` content (e.g. Read on a PNG) and file attachments on `toolUseResult.attachments`
 * (e.g. SendUserFile). Files are registered with the existing lazy media proxy; only image paths
 * with safe extensions outside sensitive files are accepted.
 */
export function buildClaudeToolResultAttachments(
  content: unknown,
  toolUseResult: Record<string, unknown> | undefined,
  seed: string,
  fallbackName?: string
): MessageAttachment[] {
  const out: MessageAttachment[] = [];
  const seen = new Set<string>();
  const push = (att: MessageAttachment) => {
    if (!att.mediaId && !att.dataUrl) return;
    const key = att.mediaId || `${att.mimeType}:${att.name || ''}:${att.sizeBytes || 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(att);
  };
  if (Array.isArray(content)) {
    let imgIdx = 0;
    for (const block of content as Array<Record<string, unknown>>) {
      if (!block || block.type !== 'image') continue;
      const src = (block.source as Record<string, unknown>) || {};
      const mime = typeof src.media_type === 'string' ? src.media_type : 'image/png';
      if (src.type !== 'base64' || typeof src.data !== 'string' || !CLAUDE_TOOL_IMAGE_MIME_RE.test(mime)) continue;
      if (src.data.length > CLAUDE_MAX_TOOL_IMAGE_BASE64_CHARS) continue;
      const name = fallbackName || `tool-image-${imgIdx + 1}`;
      const reg = mediaStore.registerInlineBase64(src.data, mime, name, `${seed}-img-${imgIdx}`);
      if (!reg) continue;
      const dataUrl = src.data.length <= 24_000 ? `data:${mime};base64,${src.data}` : undefined;
      imgIdx++;
      push({
        kind: 'image',
        mimeType: mime,
        mediaId: reg?.mediaId,
        thumbUrl: reg?.thumbUrl,
        fullUrl: reg?.fullUrl,
        dataUrl,
        name,
        sizeBytes: reg?.sizeBytes ?? estimateBase64Bytes(src.data),
      });
    }
  }
  const atts =
    toolUseResult && Array.isArray(toolUseResult.attachments)
      ? (toolUseResult.attachments as Array<Record<string, unknown>>)
      : [];
  for (const a of atts) {
    if (!a || typeof a.path !== 'string' || !a.path.trim()) continue;
    if (a.isImage === false) continue;
    const filePath = a.path.trim();
    if (!CLAUDE_TOOL_IMAGE_EXT_RE.test(filePath)) continue;
    const mediaType = typeof a.media_type === 'string' ? a.media_type : '';
    const mime = CLAUDE_TOOL_IMAGE_MIME_RE.test(mediaType) ? mediaType : undefined;
    const safePath = resolveToolImagePreviewPath(filePath, CLAUDE_MAX_TOOL_IMAGE_BYTES);
    if (!safePath) continue;
    const name = basenameFromPath(safePath) || '图片附件';
    const reg = mediaStore.registerPreviewImage(safePath, mime, name);
    if (!reg) continue;
    push({
      kind: 'image',
      mimeType: reg.mimeType,
      mediaId: reg.mediaId,
      thumbUrl: reg.thumbUrl,
      fullUrl: reg.fullUrl,
      name,
      sizeBytes: reg.sizeBytes,
    });
  }
  return out;
}

function messageShowsAsideText(message: ChatMessage, text: string): boolean {
  if (message.role !== 'assistant') return false;
  return (
    message.content.trim() === text ||
    (message.segments || []).some((s) => typeof s.text === 'string' && s.text.trim() === text)
  );
}

/**
 * Fallback merge for desktop asides that were not present in the transcript hook record (e.g. old
 * transcripts or a mid-write window). Never mutates cached parser messages: rebuilt objects only.
 */
export function mergeClaudeDesktopAsides(
  messages: ChatMessage[],
  asides: ClaudeAsideRecord[],
  opts: {
    seenMessageUuids?: Iterable<string>;
    seenTexts?: Iterable<string>;
    steerSourceMessageIds?: Record<string, string>;
  } = {}
): ChatMessage[] {
  if (asides.length === 0) return messages;
  const seenUuids = new Set(opts.seenMessageUuids || []);
  const seenTexts = new Set(opts.seenTexts || []);
  const steerMap = opts.steerSourceMessageIds || {};
  let next = messages;
  let cursor = 0;
  for (const aside of asides) {
    const text = aside.text.trim();
    if (!text) continue;
    if (aside.messageUuid && seenUuids.has(aside.messageUuid)) continue;
    if (seenTexts.has(text)) continue;
    const alreadyPresent = next.some((m) => messageShowsAsideText(m, text));
    if (alreadyPresent) continue;
    const targetId = aside.messageUuid ? steerMap[aside.messageUuid] : undefined;
    let steerIdx = targetId ? next.findIndex((m) => m.role === 'user' && m.id === targetId) : -1;
    if (steerIdx < 0) {
      for (let k = cursor; k < next.length; k++) {
        if (next[k].role === 'user' && next[k].steer) {
          steerIdx = k;
          break;
        }
      }
    }
    if (steerIdx < 0) continue;
    const after = next[steerIdx + 1];
    if (after && after.role === 'assistant') {
      const copied = [...next];
      if (after.segments && after.segments.length > 0) {
        copied[steerIdx + 1] = {
          ...after,
          content: after.content.trim() ? `${text}\n\n${after.content}` : text,
          segments: [{ text }, ...after.segments],
        };
      } else {
        copied[steerIdx + 1] = {
          ...after,
          content: after.content.trim() ? `${text}\n\n${after.content}` : text,
        };
      }
      next = copied;
      cursor = steerIdx + 1;
      continue;
    }
    const asideMsg: ChatMessage = {
      id: `cc-aside-${aside.messageUuid || `${steerIdx}-${text.length}`}`,
      role: 'assistant',
      content: text,
      timestamp: Math.max(aside.at || 0, next[steerIdx].timestamp || 0) || Date.now(),
      turnFinal: false,
      steps: [],
      segments: [{ text }],
    };
    next = [...next.slice(0, steerIdx + 1), asideMsg, ...next.slice(steerIdx + 1)];
    cursor = steerIdx + 2;
  }
  return next;
}

export function parseClaudeTranscriptJsonl(raw: string): {
  messages: ChatMessage[];
  contextWindow?: ContextWindowInfo;
  lastModel?: string;
  taskPlan?: TaskPlanItem[];
  subagents: SubagentItem[];
  backgroundTasks?: BackgroundTaskItem[];
  limitAlert?: LimitAlert;
  aiTitle?: string;
  needsInput?: NeedsInputInfo;
  pendingQuestion?: PendingQuestion;
  nextStep?: PendingQuestion;
  tailEnded?: boolean;
  unresolvedToolUses?: string[];
  asideMessageUuids?: string[];
  asideTexts?: string[];
  steerSourceMessageIds?: Record<string, string>;
} {
  const messages: ChatMessage[] = [];
  let currentAssistant: ChatMessage | null = null;
  let currentTurnStartMs = 0;
  let turnStartMs = 0;
  const toolStepById = new Map<string, ExecutionStep>();
  const subagentById = new Map<string, SubagentItem>();
  const turnBgTasks = new Map<string, BackgroundTaskItem>();
  const pendingQuestions = new Map<string, { needsInput: NeedsInputInfo; question: PendingQuestion }>();
  let nextStepCandidate: { toolId: string; pending: PendingQuestion; shown: boolean } | undefined;
  const queuedSteerTexts: Array<{ text: string; ts: number; consumed: boolean }> = [];
  const asideMessageUuids = new Set<string>();
  const asideTexts = new Set<string>();
  const steerSourceMessageIds: Record<string, string> = {};
  const allToolUseIds: string[] = [];
  const resolvedToolIds = new Set<string>();
  let userTurnSeq = 0;
  const toolUseTurnSeq = new Map<string, number>();
  let contextWindow: ContextWindowInfo | undefined;
  let lastModel: string | undefined;
  let taskPlan: TaskPlanItem[] | undefined;
  let turnLimitAlert: LimitAlert | undefined;
  let aiTitle: string | undefined;
  let tailEnded = false;
  // True only when the last turn ended with `stop_reason: end_turn` (not user cancel / stop hook / pending tools).
  let cleanEnd = false;
  // Synthetic `[MultiAgent 自动续跑]` prompt: never rendered as a user bubble, but the resumed assistant
  // segment carries a neutral `autoResumed` marker so the phone can show that a resume happened.
  let pendingAutoResumed = false;
  // Mirrors `resolveClaudeRewindPoint`: a user message is editable only after a main-chain assistant record.
  let hasRewindableAssistant = false;

  const isDuplicateQueuedSteer = (text: string, ts: number): boolean => {
    const norm = text.trim();
    if (!norm) return false;
    for (const q of queuedSteerTexts) {
      if (!q.consumed && q.text === norm && Math.abs(ts - q.ts) <= 300_000) {
        q.consumed = true;
        return true;
      }
    }
    return false;
  };

  const mergeFileChangeList = (list: FileChangeSummary[], next: FileChangeSummary) => {
    const existing = list.find((f) => f.path.toLowerCase() === next.path.toLowerCase());
    if (existing) {
      existing.added = (existing.added || 0) + (next.added || 0);
      existing.removed = (existing.removed || 0) + (next.removed || 0);
      if (next.kind === 'edit' || (existing.removed || 0) > 0) existing.kind = 'edit';
      if (next.diff) {
        // Keep the latest edit hunk visible at the end instead of hiding deletions behind a giant initial creation!
        const combined = existing.diff ? `${next.diff}\n---\n${existing.diff}` : next.diff;
        existing.diff = combined.slice(0, 1600);
      }
    } else {
      list.push({ ...next, diff: next.diff?.slice(0, 1600) });
    }
  };
  const mergeFileChange = (next: FileChangeSummary) => {
    if (!currentAssistant) return;
    if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
    mergeFileChangeList(currentAssistant.fileChanges, next);
  };
  let carriedFileChanges: FileChangeSummary[] = [];

  const flushAssistant = (opts?: { steerBoundary?: boolean; closedByNextUser?: boolean; cancelled?: boolean }) => {
    if (currentAssistant && (currentAssistant.content.trim() || (currentAssistant.steps?.length ?? 0) > 0)) {
      // Match Claude Desktop's turn clock: "Worked for" counts from the user prompt that opened the turn
      // (local_*.json turnOpenAt), not from the first assistant record (which misses the initial API latency).
      const startMs = turnStartMs > 0 ? turnStartMs : currentTurnStartMs;
      if (startMs > 0) currentAssistant.turnStartedAt = startMs;
      // Only a finished turn carries the total duration: a mid-turn steer cuts the bubble while the turn
      // keeps running (no duration here), and an in-progress transcript tail must not freeze a partial timer.
      const turnEnded =
        !opts?.steerBoundary &&
        (cleanEnd || Boolean(opts?.closedByNextUser) || Boolean(opts?.cancelled) || tailEnded);
      if (startMs > 0 && turnEnded && currentAssistant.timestamp > startMs) {
        const dur = currentAssistant.timestamp - startMs;
        if (dur >= 1000 && dur < 4 * 3600 * 1000) currentAssistant.durationMs = dur;
      } else {
        delete currentAssistant.durationMs;
      }
      // Pre-steer segments keep their step entry but never render Worked-for or an end timestamp.
      if (opts?.steerBoundary) {
        currentAssistant.turnFinal = false;
        // Edits made before the steer belong to the turn's Files-changed card on the final segment.
        if (currentAssistant.fileChanges && currentAssistant.fileChanges.length > 0) {
          for (const fc of currentAssistant.fileChanges) mergeFileChangeList(carriedFileChanges, fc);
          currentAssistant.fileChanges = undefined;
        }
      } else if (carriedFileChanges.length > 0) {
        if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
        for (const fc of carriedFileChanges) mergeFileChangeList(currentAssistant.fileChanges, fc);
        carriedFileChanges = [];
      }
      // A turn is complete only when it ended cleanly (end_turn, no pending question) or a later real user
      // message closed it; mid-turn steer segments and crashed/cancelled turns stay incomplete.
      currentAssistant.turnComplete =
        !opts?.steerBoundary && (cleanEnd || Boolean(opts?.closedByNextUser)) && pendingQuestions.size === 0;
      if (currentAssistant.fileChanges && currentAssistant.fileChanges.length === 0) {
        currentAssistant.fileChanges = undefined;
      }
      currentAssistant.segments = finalizeClaudeSegments(currentAssistant.segments);
      messages.push(currentAssistant);
    }
    currentAssistant = null;
    currentTurnStartMs = 0;
  };

  // Background subagent / background task notifications also arrive as synthetic plain user text
  // (`<task-notification>...`). Settle matching statuses instead of letting them look like new user work.
  const applyClaudeTaskNotificationText = (text: string, tsMs: number): boolean => {
    const trimmed = text.trim();
    if (!/^<task-notification[\s>]/i.test(trimmed)) return false;
    const notif = parseClaudeTaskNotification(trimmed);
    if (!notif) return true;
    const st = String(notif.status || '').toLowerCase();
    const settled = !/run|progress|start|pending/.test(st);
    let matched: SubagentItem | undefined;
    if (notif.toolUseId) matched = subagentById.get(notif.toolUseId);
    if (!matched && notif.taskId) {
      matched = Array.from(subagentById.values()).find((sa) => sa.agentId === notif.taskId);
    }
    if (matched) {
      if (/fail|error|cancel/.test(st)) matched.status = 'failed';
      else if (!settled) matched.status = 'running';
      else if (st) matched.status = 'completed';
      if (notif.taskId) matched.agentId = notif.taskId;
      const previewText = (notif.result || notif.summary || '').trim();
      if (previewText) matched.preview = previewText.slice(0, 360);
      matched.updatedAt = tsMs;
    }
    for (const bg of turnBgTasks.values()) {
      const matchedBg =
        Boolean(notif.toolUseId && (bg.id === notif.toolUseId || bg.taskId === notif.toolUseId)) ||
        Boolean(notif.taskId && (bg.id === notif.taskId || bg.taskId === notif.taskId));
      if (!matchedBg) continue;
      if (notif.taskId) bg.taskId = notif.taskId;
      if (/fail|error|cancel/.test(st)) bg.status = 'failed';
      else if (!settled) bg.status = 'running';
      else if (st) bg.status = 'completed';
      if (settled) bg.completedAt = tsMs;
      const bgPreview = (notif.result || notif.summary || '').trim();
      if (bgPreview) bg.preview = bgPreview.slice(0, 400);
    }
    return true;
  };

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Fast-path: skip huge debug/blob/file-history JSONL lines without JSON.parse (cuts 150MB files from 13s -> ~150ms!)
    const isMetaTitle =
      line.includes('"type":"ai-title"') ||
      line.includes('"type":"custom-title"') ||
      line.includes('"subtype":"stop_hook_summary"');
    const isAttachmentLine = line.includes('"type":"attachment"') || line.includes('"type": "attachment"');
    if (
      !isMetaTitle &&
      !isAttachmentLine &&
      !line.includes('"type":"user"') &&
      !line.includes('"type":"assistant"') &&
      !line.includes('"type": "user"') &&
      !line.includes('"type": "assistant"')
    ) {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) {
      aiTitle = rec.aiTitle.trim();
      continue;
    }
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      aiTitle = rec.customTitle.trim();
      continue;
    }
    if (rec.type === 'system' && rec.subtype === 'stop_hook_summary') {
      tailEnded = true;
      pendingQuestions.clear();
      continue;
    }

    const ts = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) || Date.now() : Date.now();

    // --- STEERED USER MESSAGES (Claude Desktop queues mid-turn messages as `queued_command` attachments) ---
    if (rec.type === 'attachment') {
      const att = (rec.attachment as Record<string, unknown>) || {};
      if (att.type === 'queued_command' && typeof att.prompt === 'string') {
        const origin = (att.origin as Record<string, unknown>) || {};
        const originKind = typeof origin.kind === 'string' ? origin.kind : '';
        // Background subagent completion/failure notifications arrive as non-human queued_command attachments.
        if (originKind === 'task-notification' || /^\s*<task-notification[\s>]/i.test(att.prompt)) {
          applyClaudeTaskNotificationText(att.prompt, ts);
          continue;
        }
        const isHuman = att.humanTurn === true || origin.kind === 'human';
        const steerText = stripSyntheticXml(att.prompt).trim();
        if (isHuman && steerText && !isSyntheticClaudeUserText(steerText)) {
          flushAssistant({ steerBoundary: true });
          cleanEnd = false;
          const steerAtts: NonNullable<ChatMessage['attachments']> = [
            ...buildUploadedPathImageAttachments(extractUploadedPathsFromClaudeText(steerText)),
            ...buildUploadedAttachmentsFromText(steerText),
          ];
          const steerDisplayText = steerAtts.length > 0 ? normalizeUploadedMediaDisplayText(steerText) : steerText;
          const steerId = String(rec.uuid || `cc-steer-${i}`);
          const steerSource = typeof att.source_uuid === 'string' ? att.source_uuid : '';
          if (steerSource) steerSourceMessageIds[steerSource] = steerId;
          messages.push({
            id: steerId,
            role: 'user',
            content: steerDisplayText,
            timestamp: ts,
            steer: true,
            attachments: steerAtts.length > 0 ? steerAtts : undefined,
          });
          queuedSteerTexts.push({ text: steerText, ts, consumed: false });
          pendingQuestions.clear();
          nextStepCandidate = undefined;
          tailEnded = false;
        }
      } else if (att.type === 'hook_additional_context') {
        // Desktop's own mid-task reply ("aside") to a queued steer: never stored as an assistant record,
        // only quoted inside this prompt.submit hook attachment (and mirrored in local_*.json asides[]).
        const asideText = extractClaudeAsideText(att.content);
        if (asideText) {
          const answersRow = typeof att.answersRow === 'string' ? att.answersRow : '';
          if (answersRow) asideMessageUuids.add(answersRow);
          asideTexts.add(asideText);
          const alreadyShown =
            (currentAssistant && messageShowsAsideText(currentAssistant, asideText)) ||
            messages.some((m) => messageShowsAsideText(m, asideText));
          if (!alreadyShown) {
            flushAssistant({ steerBoundary: true });
            cleanEnd = false;
            const asideTs = ts;
            currentAssistant = {
              id: `cc-aside-${answersRow || i}`,
              role: 'assistant',
              content: asideText,
              timestamp: asideTs,
              turnStartedAt: turnStartMs > 0 ? turnStartMs : asideTs,
              steps: [],
              segments: [{ text: asideText }],
              fileChanges: [],
            };
          }
        }
      }
      continue;
    }

    // --- USER RECORDS ---
    if (rec.type === 'user') {
      // Strictly skip meta / compaction / internal-only records
      if (rec.isMeta === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) {
        continue;
      }

      const msg = (rec.message as Record<string, unknown>) || {};
      const content = msg.content;

      if (typeof content === 'string') {
        if (isCancelMarkerUserText(content)) {
          pendingAutoResumed = false;
          flushAssistant({ cancelled: true });
          pendingQuestions.clear();
          nextStepCandidate = undefined;
          tailEnded = true;
          cleanEnd = false;
          continue;
        }
        if (applyClaudeTaskNotificationText(content, ts)) continue;
        if (isAutoResumePromptText(content)) {
          pendingAutoResumed = true;
          // The synthetic auto-resume prompt is a real turn boundary for timing (not rendered as a bubble):
          // start a fresh Worked-for clock here so the resumed segment does not inherit the pre-interrupt start.
          flushAssistant();
          carriedFileChanges = [];
          userTurnSeq++;
          turnStartMs = ts;
          taskPlan = undefined;
          cleanEnd = false;
          pendingQuestions.clear();
          nextStepCandidate = undefined;
          turnLimitAlert = undefined;
          tailEnded = false;
          continue;
        }
        if (isSyntheticClaudeUserText(content)) continue;
        const cleaned = stripSyntheticXml(content);
        if (!cleaned) continue;
        if (isDuplicateQueuedSteer(cleaned, ts)) continue;
        pendingAutoResumed = false;
        flushAssistant({ closedByNextUser: true });
        carriedFileChanges = [];
        userTurnSeq++;
        turnStartMs = ts;
        taskPlan = undefined;
        cleanEnd = false;
        pendingQuestions.clear();
        nextStepCandidate = undefined;
        turnLimitAlert = undefined;
        tailEnded = false;
        const diskAtts: NonNullable<ChatMessage['attachments']> = [
          ...buildUploadedPathImageAttachments(extractUploadedPathsFromClaudeText(cleaned)),
          ...buildUploadedAttachmentsFromText(cleaned),
        ];
        const displayContent = diskAtts.length > 0 ? normalizeUploadedMediaDisplayText(cleaned) : cleaned;
        messages.push({
          id: String(rec.uuid || `cc-u-${i}`),
          role: 'user',
          content: displayContent,
          timestamp: ts,
          ...(hasRewindableAssistant ? {} : { editDisabledReason: 'Claude 桌面端不支持编辑首条消息' }),
          attachments: diskAtts.length > 0 ? diskAtts : undefined,
        });
        continue;
      }

      if (Array.isArray(content)) {
        const textParts: string[] = [];
        const attachments: ChatMessage['attachments'] = [];
        const toolUseResult =
          rec.toolUseResult && typeof rec.toolUseResult === 'object'
            ? (rec.toolUseResult as Record<string, unknown>)
            : undefined;

        for (const block of content as Array<Record<string, unknown>>) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_result') {
            // Pair tool output back onto the preceding assistant's tool step!
            const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
            if (toolUseId) resolvedToolIds.add(toolUseId);
            const pendingAskForEcho = toolUseId ? pendingQuestions.get(toolUseId) : undefined;
            const step = toolUseId ? toolStepById.get(toolUseId) : undefined;
            if (step) {
              let outText = '';
              if (typeof block.content === 'string') {
                outText = block.content;
              } else if (Array.isArray(block.content)) {
                outText = (block.content as Array<Record<string, unknown>>)
                  .map((x) => (typeof x?.text === 'string' ? x.text : ''))
                  .filter(Boolean)
                  .join('\n');
              }
              if (outText) step.output = outText.slice(0, 1400);
              const toolAtts = buildClaudeToolResultAttachments(
                block.content,
                toolUseResult,
                `cc-hist-${toolUseId}-${i}`,
                step.filePath ? basenameFromPath(step.filePath) : undefined
              );
              if (toolAtts.length > 0) step.attachments = [...(step.attachments || []), ...toolAtts];
              step.status = block.is_error ? 'error' : 'done';
              step.completedAt = ts;
              if (step.startedAt && ts > step.startedAt) step.durationMs = ts - step.startedAt;
              const sub = subagentById.get(toolUseId);
              if (sub) {
                const isAsyncLaunch =
                  toolUseResult?.isAsync === true ||
                  /^Async agent launched successfully\b/i.test(outText.trim());
                if (isAsyncLaunch && !block.is_error) {
                  // Background agent: tool_result only acknowledges launch; the agent keeps running until a
                  // task-notification / meta finished flag settles it.
                  sub.status = 'running';
                  sub.updatedAt = ts;
                  const asyncAgentId =
                    typeof toolUseResult?.agentId === 'string' && toolUseResult.agentId
                      ? toolUseResult.agentId
                      : outText.match(/agentId:\s*([A-Za-z0-9_-]+)/)?.[1];
                  if (asyncAgentId) sub.agentId = asyncAgentId;
                  if (!sub.promptPreview && typeof toolUseResult?.prompt === 'string' && toolUseResult.prompt.trim()) {
                    sub.promptPreview = toolUseResult.prompt.trim().slice(0, 280);
                  }
                } else {
                  sub.status = block.is_error ? 'failed' : 'completed';
                  sub.updatedAt = ts;
                  if (outText && !/^Async agent launched successfully\b/i.test(outText.trim())) {
                    sub.preview = outText.trim().slice(0, 360);
                  }
                  if (typeof toolUseResult?.agentId === 'string' && toolUseResult.agentId) {
                    sub.agentId = toolUseResult.agentId;
                  }
                }
              }
              const bg = turnBgTasks.get(toolUseId);
              if (bg) {
                const launch = extractClaudeBackgroundLaunchInfo(toolUseResult, outText);
                if (launch.taskId) bg.taskId = launch.taskId;
                if (launch.outputPath) bg.outputPath = launch.outputPath;
                if (launch.isLaunch && !block.is_error) {
                  bg.status = 'running';
                } else {
                  bg.status = block.is_error ? 'failed' : 'completed';
                  bg.completedAt = ts;
                  if (outText && !launch.isLaunch) bg.preview = outText.trim().slice(0, 400);
                }
              }
              const stoppedTaskId = extractClaudeStoppedTaskId(toolUseResult, outText);
              if (stoppedTaskId) {
                for (const task of turnBgTasks.values()) {
                  if (task.taskId === stoppedTaskId || task.id === stoppedTaskId) {
                    task.status = 'completed';
                    task.completedAt = ts;
                    task.preview = task.preview || 'Stopped';
                  }
                }
              }
              pendingQuestions.delete(toolUseId);
              if (nextStepCandidate && nextStepCandidate.toolId === toolUseId) {
                if (block.is_error) nextStepCandidate = undefined;
                else nextStepCandidate.shown = true;
              }
              if (pendingAskForEcho && !block.is_error) {
                const qs = pendingAskForEcho.question.questions || [];
                let answersMap = extractClaudeAskAnswersFromResult(toolUseResult, outText);
                if (!answersMap && /did not answer this question/i.test(outText)) {
                  answersMap = Object.fromEntries(qs.map((q) => [q.question, [CLAUDE_SKIP_ANSWER_TEXT]]));
                }
                const echoText = answersMap ? buildClaudeAnswerEchoText(qs, answersMap) : '';
                if (echoText) {
                  // Answered questions split the turn like a mid-turn user message: the pre-answer segment
                  // stays part of the same turn (no Worked for / end time), and the answer shows as a user bubble.
                  flushAssistant({ steerBoundary: true });
                  messages.push({
                    id: `cc-answer-${toolUseId}`,
                    role: 'user',
                    content: echoText,
                    timestamp: ts,
                    steer: true,
                  });
                  tailEnded = false;
                  cleanEnd = false;
                }
              }
            }
            continue;
          }

          if (block.type === 'text' && typeof block.text === 'string') {
            if (applyClaudeTaskNotificationText(block.text, ts)) continue;
            if (isAutoResumePromptText(block.text)) {
              pendingAutoResumed = true;
              flushAssistant();
              carriedFileChanges = [];
              userTurnSeq++;
              turnStartMs = ts;
              taskPlan = undefined;
              cleanEnd = false;
                  pendingQuestions.clear();
              nextStepCandidate = undefined;
              turnLimitAlert = undefined;
              tailEnded = false;
              continue;
            }
            if (isSyntheticClaudeUserText(block.text)) continue;
            const cleaned = stripSyntheticXml(block.text);
            if (cleaned) textParts.push(cleaned);
          } else if (block.type === 'image') {
            const src = (block.source as Record<string, unknown>) || {};
            const safeMime =
              typeof src.media_type === 'string' &&
              /^image\/(png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(src.media_type);
            if (src.type === 'base64' && typeof src.data === 'string' && safeMime) {
              const reg = mediaStore.registerInlineBase64(src.data, String(src.media_type), '图片附件', `cc-${i}-${src.data.length}`);
              const inlineOk = src.data.length <= 24_000;
              attachments.push({
                kind: 'image',
                mimeType: String(src.media_type),
                mediaId: reg?.mediaId,
                thumbUrl: reg?.thumbUrl,
                fullUrl: reg?.fullUrl,
                dataUrl: inlineOk ? `data:${src.media_type};base64,${src.data}` : undefined,
                name: '图片附件',
                sizeBytes: reg?.sizeBytes ?? estimateBase64Bytes(src.data),
              });
            }
          }
        }

        const joined = textParts.join('\n').trim();
        if (joined && attachments.length === 0 && isCancelMarkerUserText(joined)) {
          pendingAutoResumed = false;
          flushAssistant({ cancelled: true });
          pendingQuestions.clear();
          nextStepCandidate = undefined;
          tailEnded = true;
          cleanEnd = false;
          continue;
        }
        attachments.push(
          ...buildUploadedPathImageAttachments(extractUploadedPathsFromClaudeText(joined)),
          ...buildUploadedAttachmentsFromText(joined)
        );
        const displayJoined = attachments.length > 0 ? normalizeUploadedMediaDisplayText(joined) : joined;
        if (joined || attachments.length > 0) {
          if (joined && isDuplicateQueuedSteer(joined, ts)) continue;
          pendingAutoResumed = false;
          flushAssistant({ closedByNextUser: true });
          carriedFileChanges = [];
          userTurnSeq++;
          turnStartMs = ts;
          taskPlan = undefined;
          cleanEnd = false;
          pendingQuestions.clear();
          nextStepCandidate = undefined;
          turnLimitAlert = undefined;
          tailEnded = false;
          messages.push({
            id: String(rec.uuid || `cc-u-${i}`),
            role: 'user',
            content: displayJoined,
            timestamp: ts,
            ...(hasRewindableAssistant ? {} : { editDisabledReason: 'Claude 桌面端不支持编辑首条消息' }),
            attachments: attachments.length > 0 ? attachments : undefined,
          });
        }
      }
      continue;
    }

    // --- ASSISTANT RECORDS ---
    if (rec.type === 'assistant') {
      const msg = (rec.message as Record<string, unknown>) || {};
      // Include synthetic assistant rows: resolveClaudeRewindPoint() accepts any main-chain assistant
      // (e.g. an API-error synthetic row) as forkPoint, so the UI must not hide an edit the backend allows.
      if (rec.isSidechain !== true && !rec.parent_tool_use_id) hasRewindableAssistant = true;
      // Claude Code writes a synthetic `<synthetic> No response requested.` row when a resumed
      // `--resume` process closes a dangling interrupted turn. It is NOT a real assistant reply:
      // surface it as an interrupted-turn notice instead of showing "No response requested." to the user.
      if (msg.model === '<synthetic>') {
        const rawC = msg.content;
        const syntheticText = Array.isArray(rawC)
          ? (rawC as Array<Record<string, unknown>>)
              .filter((b) => b?.type === 'text' && typeof b.text === 'string')
              .map((b) => String(b.text))
              .join('\n')
          : typeof rawC === 'string'
            ? rawC
            : '';
        if (isClaudeNoResponseSyntheticText(syntheticText)) {
          pendingAutoResumed = false;
          if (currentAssistant) {
            currentAssistant.interrupted = true;
            currentAssistant.interruptReason = CLAUDE_INTERRUPTED_REASON;
            currentAssistant.turnComplete = false;
            flushAssistant();
          } else {
            const noticeTs = Number.isFinite(ts) ? ts : Date.now();
            messages.push({
              id: String(rec.uuid || `cc-interrupted-${i}`),
              role: 'assistant',
              content: '',
              timestamp: noticeTs,
              turnStartedAt: turnStartMs > 0 ? turnStartMs : noticeTs,
              steps: [],
              segments: [],
              interrupted: true,
              interruptReason: CLAUDE_INTERRUPTED_REASON,
              turnFinal: true,
              turnComplete: false,
            });
          }
          tailEnded = false;
          cleanEnd = false;
          continue;
        }
      }
      const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : '';
      if (stopReason === 'end_turn') {
        tailEnded = true;
        cleanEnd = true;
      } else {
        tailEnded = false;
        cleanEnd = false;
      }
      const model = typeof msg.model === 'string' && msg.model !== '<synthetic>' ? msg.model : undefined;
      if (model) lastModel = model;

      const usage = (msg.usage as Record<string, unknown>) || undefined;
      if (usage) {
        const inputT =
          Number(usage.input_tokens || 0) +
          Number(usage.cache_read_input_tokens || 0) +
          Number(usage.cache_creation_input_tokens || 0);
        const outputT = Number(usage.output_tokens || 0);
        if (inputT > 0) {
          const maxTokens = isOneMillionClaudeModel(model) || inputT > 200_000 ? 1_000_000 : 200_000;
          contextWindow = {
            usedTokens: inputT + outputT,
            maxTokens,
            inputTokens: inputT,
            outputTokens: outputT,
            cachedTokens: Number(usage.cache_read_input_tokens || 0),
          };
        }
      }

      if (!currentAssistant) {
        currentTurnStartMs = turnStartMs > 0 ? turnStartMs : ts;
        currentAssistant = {
          id: String(rec.uuid || `cc-a-${i}`),
          role: 'assistant',
          content: '',
          timestamp: ts,
          turnStartedAt: currentTurnStartMs,
          modelId: model,
          modelLabel: model,
          steps: [],
          segments: [],
          fileChanges: [],
          ...(pendingAutoResumed ? { autoResumed: true } : {}),
        };
        pendingAutoResumed = false;
      } else {
        if (pendingAutoResumed) {
          currentAssistant.autoResumed = true;
          pendingAutoResumed = false;
        }
        if (!currentTurnStartMs || (ts > 0 && ts < currentTurnStartMs)) currentTurnStartMs = ts;
        currentAssistant.timestamp = ts;
        if (currentTurnStartMs > 0) currentAssistant.turnStartedAt = currentTurnStartMs;
        if (model) {
          currentAssistant.modelId = model;
          currentAssistant.modelLabel = model;
        }
      }

      const content = msg.content;
      if (typeof content === 'string' && content.trim()) {
        currentAssistant.content = currentAssistant.content ? `${currentAssistant.content}\n\n${content.trim()}` : content.trim();
        claudeSegmentsPushText((currentAssistant.segments ||= []), content.trim());
      } else if (Array.isArray(content)) {
        const recordThinkMs =
          typeof rec.thinkingDurationMs === 'number' && rec.thinkingDurationMs > 0
            ? Math.round(rec.thinkingDurationMs)
            : undefined;
        let thinkDurationUsed = false;
        for (let bi = 0; bi < content.length; bi++) {
          const block = content[bi] as Record<string, unknown>;
          if (!block || typeof block !== 'object') continue;

          if (block.type === 'thinking') {
            const trimmedThink = typeof block.thinking === 'string' ? block.thinking.trim() : '';
            const thinkDur = !thinkDurationUsed ? recordThinkMs : undefined;
            if (thinkDur) thinkDurationUsed = true;
            const thinkStep: ExecutionStep = {
              id: `cc-think-${i}-${bi}`,
              kind: 'thinking',
              title: deriveThinkingHeadline(trimmedThink) || 'Thinking',
              detail: trimmedThink ? trimmedThink : undefined,
              status: 'done',
              startedAt: thinkDur ? Math.max(0, ts - thinkDur) : ts,
              ...(thinkDur ? { completedAt: ts, durationMs: thinkDur } : {}),
            };
            currentAssistant.steps!.push(thinkStep);
            claudeSegmentsPushStep((currentAssistant.segments ||= []), thinkStep.id);
          } else if (block.type === 'redacted_thinking') {
            const thinkDur = !thinkDurationUsed ? recordThinkMs : undefined;
            if (thinkDur) thinkDurationUsed = true;
            const thinkStep: ExecutionStep = {
              id: `cc-think-${i}-${bi}`,
              kind: 'thinking',
              title: 'Thinking',
              status: 'done',
              startedAt: thinkDur ? Math.max(0, ts - thinkDur) : ts,
              ...(thinkDur ? { completedAt: ts, durationMs: thinkDur } : {}),
            };
            currentAssistant.steps!.push(thinkStep);
            claudeSegmentsPushStep((currentAssistant.segments ||= []), thinkStep.id);
          } else if (block.type === 'tool_use') {
            const name = String(block.name || 'Tool');
            const input = (block.input as Record<string, unknown>) || {};
            const toolId = String(block.id || `cc-tool-${i}-${bi}`);
            allToolUseIds.push(toolId);
            toolUseTurnSeq.set(toolId, userTurnSeq);
            const info = summarizeClaudeTool(name, input);
            const step: ExecutionStep = {
              id: toolId,
              kind: mapClaudeToolKind(name),
              title: info.title,
              detail: info.detail,
              filePath: info.filePath,
              toolName: name,
              status: 'done',
              startedAt: ts,
            };
            currentAssistant.steps!.push(step);
            claudeSegmentsPushStep((currentAssistant.segments ||= []), step.id);
            toolStepById.set(toolId, step);

            // Only track genuine background Bash tasks (`run_in_background: true`), never foreground commands!
            if (isClaudeShellToolName(name) && input.run_in_background === true) {
              turnBgTasks.set(toolId, {
                id: toolId,
                title: String(input.description || input.command || 'Background command').slice(0, 120),
                command: typeof input.command === 'string' ? input.command.slice(0, 400) : undefined,
                status: 'running',
                startedAt: ts,
                typeName: name,
              });
            }

            if (name === 'AskUserQuestion') {
              const qs = Array.isArray(input.questions) ? (input.questions as Array<Record<string, unknown>>) : [];
              const q0 = qs[0];
              const qText =
                typeof q0?.question === 'string'
                  ? q0.question.trim()
                  : typeof input.question === 'string'
                    ? input.question.trim()
                    : '需要你回答一个问题';
              const pq = buildClaudeAskPendingQuestion(toolId, input, ts);
              pendingQuestions.set(toolId, {
                needsInput: {
                  kind: 'question',
                  title: qText.slice(0, 120),
                  detail: qText.slice(0, 300),
                  ts,
                },
                question:
                  pq || {
                    id: `cc-ask-${toolId}`,
                    source: 'tool',
                    title: qText.slice(0, 120),
                    ts,
                    answerable: false,
                    readonlyReason: '该问题正由电脑端 Claude 会话等待回答，请在电脑端处理',
                    questions: [],
                  },
              });
            }
            if (isClaudeNextStepToolName(name)) {
              const nextQ = buildClaudeNextStepQuestion(toolId, input, ts);
              nextStepCandidate = nextQ ? { toolId, pending: nextQ, shown: false } : undefined;
            }

            if (name === 'Agent' || name === 'Task') {
              const promptText = typeof input.prompt === 'string' ? input.prompt.trim() : '';
              subagentById.set(toolId, {
                id: toolId,
                role: String(input.description || input.subagent_type || 'Subagent').trim(),
                typeName: typeof input.subagent_type === 'string' ? input.subagent_type : 'subagent',
                status: 'running',
                promptPreview: promptText ? promptText.slice(0, 280) : undefined,
                canStop: false,
                startedAt: ts,
                updatedAt: ts,
              });
              if (!currentAssistant.subagentIds) currentAssistant.subagentIds = [];
              if (!currentAssistant.subagentIds.includes(toolId)) currentAssistant.subagentIds.push(toolId);
            }

            // Capture real task checklist from Claude Code (`TodoWrite`) and Claude Desktop Code tab (`mcp__ccd_turn__update_plan`)
            if (isClaudePlanToolName(name)) {
              const nextPlan = applyClaudePlanToolUse(taskPlan, name, input);
              if (nextPlan) taskPlan = nextPlan;
            }

            // Track real file edits for the "N files changed" card
            if ((name === 'Edit' || name === 'Write' || name === 'MultiEdit') && typeof input.file_path === 'string') {
              const fp = input.file_path;
              const fname = basenameFromPath(fp) || fp;
              if (name === 'Write') {
                const st = computeLineDiffStats('', String(input.content || ''));
                step.added = st.added;
                step.removed = 0;
                mergeFileChange({ path: fp, name: fname, kind: 'create', added: st.added || undefined, removed: 0, diff: st.diff || undefined });
              } else if (name === 'MultiEdit' && Array.isArray(input.edits)) {
                let add = 0;
                let rem = 0;
                const diffs: string[] = [];
                for (const ed of input.edits as Array<Record<string, unknown>>) {
                  const st = computeLineDiffStats(String(ed.old_string || ''), String(ed.new_string || ''), 500);
                  add += st.added;
                  rem += st.removed;
                  if (st.diff) diffs.push(st.diff);
                }
                step.added = add;
                step.removed = rem;
                mergeFileChange({ path: fp, name: fname, kind: 'edit', added: add, removed: rem, diff: diffs.join('\n---\n').slice(0, 1400) || undefined });
              } else {
                const st = computeLineDiffStats(String(input.old_string || ''), String(input.new_string || ''));
                step.added = st.added;
                step.removed = st.removed;
                mergeFileChange({ path: fp, name: fname, kind: 'edit', added: st.added, removed: st.removed, diff: st.diff || undefined });
              }
            }
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            const txt = block.text.trim();
            if (rec.isApiErrorMessage === true || typeof rec.error === 'string') {
              const lim = detectClaudeLimitAlert(txt) || (
                typeof rec.error === 'string' && /rate_limit|credit|quota|billing|429/i.test(rec.error)
                  ? {
                      kind: (/credit|billing/i.test(rec.error) ? 'credits' : 'rate_limit') as LimitAlert['kind'],
                      message: txt.slice(0, 260),
                      code: rec.error,
                    }
                  : null
              );
              if (lim) {
                if (typeof rec.error === 'string' && !lim.code) lim.code = rec.error;
                if (typeof rec.error === 'string' && /rate_limit/i.test(rec.error)) lim.kind = 'rate_limit';
                turnLimitAlert = lim;
                currentAssistant.limitAlert = lim;
              }
            }
            if (!isSyntheticClaudeUserText(txt)) {
              currentAssistant.content = currentAssistant.content ? `${currentAssistant.content}\n\n${txt}` : txt;
              claudeSegmentsPushText((currentAssistant.segments ||= []), txt);
            }
          }
        }
      }
    }
  }

  flushAssistant();
  const allBgTasks = Array.from(turnBgTasks.values());
  const pendingEntry = Array.from(pendingQuestions.values()).slice(-1)[0];
  const pendingQ = pendingEntry?.needsInput;
  // Only the latest user turn's dangling tool calls matter for settling this turn's task plan; an old
  // cancelled/crashed tool_use from an earlier turn must not permanently block settlement.
  const unresolvedToolUses = allToolUseIds.filter(
    (id) => !resolvedToolIds.has(id) && toolUseTurnSeq.get(id) === userTurnSeq
  );
  const lastMsg = messages[messages.length - 1];
  taskPlan = settleClaudePlanOnCleanEnd(taskPlan, {
    cleanEnd,
    lastRole: lastMsg?.role,
    hasFinalReply: lastMsg?.role === 'assistant' && Boolean(lastMsg.content.trim()),
    unresolvedCount: unresolvedToolUses.length,
    needsInput: pendingQ !== undefined && !tailEnded,
  });
  return {
    messages,
    contextWindow,
    lastModel,
    taskPlan,
    subagents: Array.from(subagentById.values()).reverse(),
    backgroundTasks: allBgTasks.length > 0 ? allBgTasks : undefined,
    limitAlert: turnLimitAlert,
    aiTitle,
    needsInput: tailEnded ? undefined : pendingQ,
    pendingQuestion: tailEnded ? undefined : pendingEntry?.question,
    nextStep: nextStepCandidate?.shown && tailEnded ? nextStepCandidate.pending : undefined,
    tailEnded,
    unresolvedToolUses,
    ...(asideMessageUuids.size > 0 ? { asideMessageUuids: Array.from(asideMessageUuids) } : {}),
    ...(asideTexts.size > 0 ? { asideTexts: Array.from(asideTexts) } : {}),
    ...(Object.keys(steerSourceMessageIds).length > 0 ? { steerSourceMessageIds } : {}),
  };
}

interface ClaudeTailProbe {
  mtimeMs: number;
  size: number;
  aiTitle?: string;
  tailStatus: 'idle' | 'running' | 'waiting';
  needsInput?: NeedsInputInfo;
  pendingQuestion?: PendingQuestion;
  /** Raw last signal before stale-mtime downgrade (true = transcript ends mid-turn with no end_turn / pending question). */
  openWork?: boolean;
  /** True only when the transcript itself explicitly ended the turn (end_turn / stop_hook_summary / user cancel). */
  endedCleanly?: boolean;
  /** Timestamp of the last real conversation record (user / assistant / queued_command) in the tail, ignoring metadata-only appends. */
  lastActivityMs?: number;
  /** Timestamp of the last real user-authored message (user prompt / human steer), used for Home sorting. */
  lastUserMs?: number;
}

function claudeLineUserTs(lineBuf: Buffer): number | undefined {
  if (lineBuf.indexOf('"user"') === -1 && lineBuf.indexOf('queued_command') === -1) {
    return undefined;
  }
  const line = lineBuf.toString('utf8').trim();
  if (!line.startsWith('{')) return undefined;
  try {
    const rec = JSON.parse(line) as Record<string, unknown>;
    if (typeof rec.timestamp !== 'string') return undefined;
    if (rec.type === 'attachment') {
      const att = (rec.attachment as Record<string, unknown>) || {};
      if (att.type !== 'queued_command') return undefined;
      const origin = att.origin as Record<string, unknown> | undefined;
      if (att.humanTurn !== true && origin?.kind !== 'human') return undefined;
      const promptText = typeof att.prompt === 'string' ? att.prompt : '';
      if (isSyntheticClaudeUserText(promptText) || /^\s*<task-notification[\s>]/i.test(promptText)) return undefined;
    } else if (rec.type === 'user') {
      if (rec.isMeta === true || rec.isCompactSummary === true) return undefined;
      const msg = (rec.message as Record<string, unknown>) || {};
      const uc = msg.content;
      if (Array.isArray(uc) && uc.length > 0 && uc.every((b) => (b as Record<string, unknown>)?.type === 'tool_result')) {
        return undefined;
      }
      const userText =
        typeof uc === 'string'
          ? uc
          : Array.isArray(uc)
            ? (uc as Array<Record<string, unknown>>)
                .map((x) => (x?.type === 'text' && typeof x.text === 'string' ? x.text : ''))
                .join('')
            : '';
      if (isCancelMarkerUserText(userText)) return undefined;
      if (isSyntheticClaudeUserText(userText) || /^\s*<task-notification[\s>]/i.test(userText)) return undefined;
    } else {
      return undefined;
    }
    const t = Date.parse(rec.timestamp);
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

function findLastClaudeUserTs(filePath: string, fromOffset: number): number | undefined {
  const CHUNK = 64 * 1024;
  const MAX_SCAN = 4 * 1024 * 1024;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    let pos = Math.min(fromOffset, fs.fstatSync(fd).size);
    let scanned = 0;
    let carry = Buffer.alloc(0);
    while (pos > 0 && scanned < MAX_SCAN) {
      const len = Math.min(CHUNK, pos);
      const start = pos - len;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, start);
      scanned += len;
      const combined = Buffer.concat([buf, carry]);
      let end = combined.length;
      while (end > 0) {
        const nl = combined.lastIndexOf(0x0a, end - 1);
        if (nl < 0) break;
        if (nl + 1 < end) {
          const found = claudeLineUserTs(combined.subarray(nl + 1, end));
          if (found !== undefined) return found;
        }
        end = nl;
      }
      if (start === 0) {
        if (end > 0) {
          const found = claudeLineUserTs(combined.subarray(0, end));
          if (found !== undefined) return found;
        }
        break;
      }
      carry = Buffer.from(combined.subarray(0, end));
      pos = start;
    }
  } catch {} finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return undefined;
}

function claudeLineActivityTs(lineBuf: Buffer): number | undefined {
  if (
    lineBuf.indexOf('"user"') === -1 &&
    lineBuf.indexOf('"assistant"') === -1 &&
    lineBuf.indexOf('queued_command') === -1
  ) {
    return undefined;
  }
  const line = lineBuf.toString('utf8').trim();
  if (!line.startsWith('{')) return undefined;
  try {
    const rec = JSON.parse(line) as Record<string, unknown>;
    if (typeof rec.timestamp !== 'string') return undefined;
    if (rec.type === 'user') {
      if (rec.isMeta === true || rec.isCompactSummary === true) return undefined;
    } else if (rec.type === 'attachment') {
      const att = (rec.attachment as Record<string, unknown>) || {};
      if (att.type !== 'queued_command') return undefined;
    } else if (rec.type !== 'assistant') {
      return undefined;
    }
    const t = Date.parse(rec.timestamp);
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Scan backwards from `fromOffset` (exclusive) in 64 KB chunks to find the last real conversation record timestamp. */
function findLastClaudeMessageTs(filePath: string, fromOffset: number): number | undefined {
  const CHUNK = 64 * 1024;
  const MAX_SCAN = 4 * 1024 * 1024;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    let pos = Math.min(fromOffset, fs.fstatSync(fd).size);
    let scanned = 0;
    let carry = Buffer.alloc(0);
    while (pos > 0 && scanned < MAX_SCAN) {
      const len = Math.min(CHUNK, pos);
      const start = pos - len;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, start);
      scanned += len;
      const combined = Buffer.concat([buf, carry]);
      let end = combined.length;
      while (end > 0) {
        const nl = combined.lastIndexOf(0x0a, end - 1);
        if (nl < 0) break;
        if (nl + 1 < end) {
          const found = claudeLineActivityTs(combined.subarray(nl + 1, end));
          if (found !== undefined) return found;
        }
        end = nl;
      }
      if (start === 0) {
        if (end > 0) {
          const found = claudeLineActivityTs(combined.subarray(0, end));
          if (found !== undefined) return found;
        }
        break;
      }
      carry = Buffer.from(combined.subarray(0, end));
      pos = start;
    }
  } catch {
    // ignore unreadable/missing transcripts
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return undefined;
}

/** Fast 28 KB tail reader for external Claude Desktop sessions (detects ai-title, end_turn, waiting, running without parsing 100 MB JSONL) */
export function probeClaudeTranscriptTail(filePath: string): ClaudeTailProbe | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    const tailSize = Math.min(st.size, 28_672);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(tailSize);
    fs.readSync(fd, buf, 0, tailSize, Math.max(0, st.size - tailSize));
    fs.closeSync(fd);

    const lines = buf.toString('utf8').split(/\r?\n/);
    if (st.size > tailSize) lines.shift(); // drop truncated leading line

    let aiTitle: string | undefined;
    let lastSignal: 'idle' | 'running' | 'waiting' = 'idle';
    let explicitIdle = false;
    let needsInput: NeedsInputInfo | undefined;
    let pendingQuestion: PendingQuestion | undefined;
    let lastActivityMs = 0;
    let lastUserMs = 0;
    const resolvedToolIds = new Set<string>();
    const pendingAskById = new Map<string, { needsInput: NeedsInputInfo; question: PendingQuestion }>();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const rawTs = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      const ts = Number.isFinite(rawTs) ? rawTs : st.mtimeMs;
      if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) {
        aiTitle = rec.aiTitle.trim();
        continue;
      }
      if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
        aiTitle = rec.customTitle.trim();
        continue;
      }
      if (rec.type === 'system' && rec.subtype === 'stop_hook_summary') {
        lastSignal = 'idle';
        explicitIdle = true;
        pendingAskById.clear();
        continue;
      }
      if (rec.type === 'attachment') {
        const att = (rec.attachment as Record<string, unknown>) || {};
        if (att.type === 'queued_command') {
          const prompt = typeof att.prompt === 'string' ? att.prompt : '';
          const origin = att.origin as Record<string, unknown> | undefined;
          // Background subagent/task notifications are synthetic, not new user work.
          if (origin?.kind === 'task-notification' || /^\s*<task-notification[\s>]/i.test(prompt)) continue;
          lastSignal = 'running';
          explicitIdle = false;
          if (Number.isFinite(rawTs)) {
            lastActivityMs = Math.max(lastActivityMs, rawTs);
            if (att.humanTurn === true || origin?.kind === 'human') {
              lastUserMs = Math.max(lastUserMs, rawTs);
            }
          }
        }
        continue;
      }
      if (rec.type === 'user') {
        if (rec.isMeta === true || rec.isCompactSummary === true) continue;
        const msg = (rec.message as Record<string, unknown>) || {};
        const uc = msg.content;
        const userText =
          typeof uc === 'string'
            ? uc
            : Array.isArray(uc)
              ? (uc as Array<Record<string, unknown>>)
                  .map((x) => (x?.type === 'text' && typeof x.text === 'string' ? x.text : ''))
                  .join('')
              : '';
        if (isCancelMarkerUserText(userText)) {
          if (Number.isFinite(rawTs)) lastActivityMs = Math.max(lastActivityMs, rawTs);
          lastSignal = 'idle';
          explicitIdle = true;
          pendingAskById.clear();
          continue;
        }
        if (Array.isArray(uc)) {
          for (const b of uc as Array<Record<string, unknown>>) {
            if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              resolvedToolIds.add(b.tool_use_id);
              pendingAskById.delete(b.tool_use_id);
            }
          }
        }
        // Synthetic notifications / reminders / pure tool_result user records are not new user work and
        // must not flip an explicit end_turn back to running (would falsely report running for 120s).
        const hasRealHumanText =
          (typeof uc === 'string' && !isSyntheticClaudeUserText(uc)) ||
          (Array.isArray(uc) &&
            (uc as Array<Record<string, unknown>>).some(
              (b) => b?.type === 'text' && typeof b.text === 'string' && !isSyntheticClaudeUserText(b.text)
            )) ||
          (Array.isArray(uc) &&
            (uc as Array<Record<string, unknown>>).some(
              (b) => b?.type === 'image' || b?.type === 'document'
            ));
        if (!hasRealHumanText) continue;
        if (Number.isFinite(rawTs)) {
          lastActivityMs = Math.max(lastActivityMs, rawTs);
          lastUserMs = Math.max(lastUserMs, rawTs);
        }
        lastSignal = 'running';
        explicitIdle = false;
        continue;
      }
      if (rec.type === 'assistant') {
        const msg = (rec.message as Record<string, unknown>) || {};
        const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
        if (
          msg.model === '<synthetic>' &&
          blocks.some((b) => b?.type === 'text' && typeof b.text === 'string' && isClaudeNoResponseSyntheticText(b.text))
        ) {
          // Resume-time "No response requested." artifact: keep the preceding dangling turn's signal.
          continue;
        }
        if (Number.isFinite(rawTs)) lastActivityMs = Math.max(lastActivityMs, rawTs);
        const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : '';
        let hasToolUse = false;
        for (const b of blocks) {
          if (b?.type === 'tool_use') {
            hasToolUse = true;
            const tid = String(b.id || '');
            if (b.name === 'AskUserQuestion' && tid && !resolvedToolIds.has(tid)) {
              const inp = (b.input as Record<string, unknown>) || {};
              const qs = Array.isArray(inp.questions) ? (inp.questions as Array<Record<string, unknown>>) : [];
              const qText =
                typeof qs[0]?.question === 'string'
                  ? qs[0].question.trim()
                  : typeof inp.question === 'string'
                    ? inp.question.trim()
                    : '需要你回答一个问题';
              const pq = buildClaudeAskPendingQuestion(tid, inp, ts);
              pendingAskById.set(tid, {
                needsInput: { kind: 'question', title: qText.slice(0, 120), detail: qText.slice(0, 300), ts },
                question:
                  pq || {
                    id: `cc-ask-${tid}`,
                    source: 'tool',
                    title: qText.slice(0, 120),
                    ts,
                    answerable: false,
                    readonlyReason: '该问题正由电脑端 Claude 会话等待回答，请在电脑端处理',
                    questions: [],
                  },
              });
            }
          }
        }
        if (stopReason === 'end_turn') {
          lastSignal = 'idle';
          explicitIdle = true;
          pendingAskById.clear();
        } else if (pendingAskById.size > 0) {
          lastSignal = 'waiting';
          explicitIdle = false;
        } else if (hasToolUse || !stopReason) {
          lastSignal = 'running';
          explicitIdle = false;
        }
      }
    }

    if (pendingAskById.size > 0) {
      lastSignal = 'waiting';
      explicitIdle = false;
      const lastPending = Array.from(pendingAskById.values()).slice(-1)[0];
      needsInput = lastPending.needsInput;
      pendingQuestion = lastPending.question;
    }
    const openWork = lastSignal === 'running';
    // Stale mtime (> 120s) on external session without AskUserQuestion means it's no longer actively streaming.
    // This is a heuristic downgrade, NOT an explicit turn end: keep openWork + endedCleanly=false so the
    // bridge's own live watchdog never kills a claude.exe that is quietly waiting on a long tool/subagent!
    if (lastSignal === 'running' && Date.now() - st.mtimeMs > 120_000) {
      lastSignal = 'idle';
      explicitIdle = false;
    }
    // Tail may contain only metadata lines when big api-request blobs precede it: scan further back for the real last message
    if (!lastActivityMs && st.size > tailSize) {
      lastActivityMs = findLastClaudeMessageTs(filePath, st.size - tailSize) || 0;
    }
    if (!lastUserMs && st.size > tailSize) {
      lastUserMs = findLastClaudeUserTs(filePath, st.size - tailSize) || 0;
    }
    return {
      mtimeMs: st.mtimeMs,
      size: st.size,
      aiTitle,
      tailStatus: lastSignal,
      needsInput,
      pendingQuestion,
      openWork,
      endedCleanly: lastSignal === 'idle' && explicitIdle,
      lastActivityMs: lastActivityMs || undefined,
      lastUserMs: lastUserMs || undefined,
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export interface ClaudeLiveSessionInfo {
  pid: number;
  status: 'busy' | 'idle' | 'unknown';
  promptedAt?: number;
  updatedAt?: number;
}

/**
 * Claude Desktop 3p keeps one `<pid>.json` per live CLI process in `~/.claude/sessions/` with its real
 * `status` (`busy` while a turn is running). A live busy process is authoritative even when the JSONL
 * transcript stays silent for minutes (long model thinking / long tool call), so it must never be
 * mistaken for an interrupted turn.
 */
export function readClaudeLiveSessions(sessionsDir: string): Map<string, ClaudeLiveSessionInfo> {
  const live = new Map<string, ClaudeLiveSessionInfo>();
  if (!fs.existsSync(sessionsDir)) return live;
  for (const fn of fs.readdirSync(sessionsDir)) {
    if (!fn.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, fn), 'utf8')) as Record<string, unknown>;
      const pid = Number(data.pid);
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      if (!sessionId || !isPidAlive(pid)) continue;
      const rawStatus = typeof data.status === 'string' ? data.status.toLowerCase() : '';
      live.set(sessionId, {
        pid,
        status: rawStatus === 'busy' ? 'busy' : rawStatus === 'idle' ? 'idle' : 'unknown',
        promptedAt: Number(data.promptedAt) || undefined,
        updatedAt: Number(data.updatedAt) || undefined,
      });
    } catch {}
  }
  return live;
}

export type ClaudeModelTier = 'opus' | 'fable' | 'sonnet' | 'haiku';

export interface ClaudeDesktopUpstream {
  baseUrl: string;
  token: string;
  defaultModel: string;
  longModel: string;
  /** Header env var used by this provider (`ANTHROPIC_AUTH_TOKEN` by default, or `ANTHROPIC_API_KEY`). */
  apiKeyField?: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY';
  /** CC Switch provider card name / icon key (fallback branding when the model name is unknown). */
  providerName?: string;
  providerIcon?: string;
  /** Real upstream model per Claude model tier (from CC Switch `meta.claudeDesktopModelRoutes`). */
  tierModels?: Partial<Record<ClaudeModelTier, string>>;
}

export interface ClaudeDesktopUpstreamResolution {
  upstream: ClaudeDesktopUpstream | null;
  /** True when CC Switch explicitly selects Official Claude Desktop (no third-party credentials), so CLI ~/.claude/settings.json must NOT leak into Desktop turns. */
  officialSelected: boolean;
}

/** Claude Desktop model aliases / catalog ids resolved to their CC Switch tier. */
export function claudeModelTier(modelId?: string): ClaudeModelTier | undefined {
  const raw = (modelId || '').trim().toLowerCase();
  if (!raw) return undefined;
  const base = raw.replace(/\[1m\]$/, '');
  if (base === 'opus' || base === 'sonnet' || base === 'haiku' || base === 'fable') return base;
  if (!base.startsWith('claude-')) return undefined;
  if (base.includes('opus')) return 'opus';
  if (base.includes('fable')) return 'fable';
  if (base.includes('sonnet')) return 'sonnet';
  if (base.includes('haiku')) return 'haiku';
  return undefined;
}

function stripClaude1mMarker(model: string | undefined): string | undefined {
  const trimmed = (model || '').trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\[1m\]$/i, '').trim() || trimmed;
}

/** Map a Claude alias / catalog id to the real upstream model routed by CC Switch. */
export function resolveClaudeUpstreamModelId(
  modelId: string | undefined,
  upstream: ClaudeDesktopUpstream | null,
  opts?: { officialSelected?: boolean }
): string | undefined {
  if (!modelId) return modelId;
  const tier = claudeModelTier(modelId);
  if (!upstream) {
    // Switching CC Switch back to Official Claude on a historical session whose local_*.json stored
    // a third-party bare model id (e.g. deepseek-flash[1M]): omit --model instead of passing a dead id.
    if (opts?.officialSelected && !tier) return undefined;
    return modelId;
  }
  if (tier) {
    const mapped = upstream.tierModels?.[tier];
    if (mapped) return mapped;
    if (tier === 'haiku') return upstream.defaultModel || upstream.longModel || modelId;
    return upstream.longModel || modelId;
  }
  // Non-Claude bare model id: allow if it belongs to the currently active upstream provider;
  // otherwise (stale bare vendor id from a previous provider) fall back to the active provider's default.
  const known = new Set(
    [
      upstream.longModel,
      upstream.defaultModel,
      upstream.tierModels?.opus,
      upstream.tierModels?.sonnet,
      upstream.tierModels?.fable,
      upstream.tierModels?.haiku,
    ]
      .filter((v): v is string => Boolean(v && v.trim()))
      .flatMap((v) => {
        const low = v.trim().toLowerCase();
        const bare = low.replace(/\[1m\]$/i, '').trim();
        return bare && bare !== low ? [low, bare] : [low];
      })
  );
  if (known.size > 0 && !known.has(modelId.trim().toLowerCase())) {
    return upstream.longModel || upstream.defaultModel || modelId;
  }
  return modelId;
}

function claudeUpstreamSignature(state: ClaudeDesktopUpstreamResolution): string {
  if (!state.upstream) return state.officialSelected ? 'official' : 'none';
  const u = state.upstream;
  const tokenHash = u.token
    ? crypto.createHash('sha256').update(u.token).digest('hex').slice(0, 16)
    : '';
  return JSON.stringify([
    u.baseUrl,
    u.apiKeyField || 'ANTHROPIC_AUTH_TOKEN',
    tokenHash,
    u.defaultModel,
    u.longModel,
    u.tierModels?.opus || '',
    u.tierModels?.sonnet || '',
    u.tierModels?.fable || '',
    u.tierModels?.haiku || '',
  ]);
}

/**
 * Environment overrides for a bridge-spawned Claude CLI process using the Claude Desktop proxy route.
 * Must also override CLAUDE_CODE_SUBAGENT_MODEL: otherwise a stale value in ~/.claude/settings.json
 * leaks into Task/Agent subagents even though the main session model is remapped.
 */
export function buildClaudeUpstreamEnv(
  upstream: ClaudeDesktopUpstream,
  selectedCliModel?: string
): Record<string, string> {
  const activeModel = resolveClaudeUpstreamModelId(selectedCliModel, upstream) || upstream.longModel;
  const useApiKeyField = upstream.apiKeyField === 'ANTHROPIC_API_KEY';
  return {
    ANTHROPIC_BASE_URL: upstream.baseUrl,
    ANTHROPIC_AUTH_TOKEN: useApiKeyField ? '' : upstream.token,
    ANTHROPIC_API_KEY: useApiKeyField ? upstream.token : '',
    ANTHROPIC_MODEL: activeModel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: upstream.tierModels?.opus || upstream.longModel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: upstream.tierModels?.sonnet || upstream.longModel,
    ANTHROPIC_DEFAULT_FABLE_MODEL: upstream.tierModels?.fable || upstream.longModel,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: stripClaude1mMarker(upstream.tierModels?.haiku) || upstream.defaultModel,
    CLAUDE_CODE_SUBAGENT_MODEL: upstream.longModel,
  };
}

/** Env overrides that strip third-party CLI settings from ~/.claude/settings.json when Official Claude Desktop is active. */
export function buildClaudeOfficialCleanEnv(): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: '',
    ANTHROPIC_AUTH_TOKEN: '',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: '',
    ANTHROPIC_DEFAULT_OPUS_MODEL: '',
    ANTHROPIC_DEFAULT_SONNET_MODEL: '',
    ANTHROPIC_DEFAULT_FABLE_MODEL: '',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: '',
    CLAUDE_CODE_SUBAGENT_MODEL: '',
  };
}

function routeModelName(route: unknown, with1m: boolean): string | undefined {
  if (!route || typeof route !== 'object') return undefined;
  const r = route as Record<string, unknown>;
  const model = typeof r.model === 'string' ? r.model.trim() : '';
  if (!model) return undefined;
  if (!with1m || r.supports1m === false || model.includes('[')) return model;
  return `${model}[1M]`;
}

const CLAUDE_ROUTE_PREFERRED_KEYS: Record<ClaudeModelTier, string[]> = {
  sonnet: ['claude-sonnet-5'],
  opus: ['claude-opus-5', 'claude-opus-4-8'],
  fable: ['claude-fable-5'],
  haiku: ['claude-haiku-4-5', 'claude-haiku-5-5'],
};

function envModelStr(env: Record<string, unknown>, key: string): string | undefined {
  const v = typeof env[key] === 'string' ? env[key].trim() : '';
  return v || undefined;
}

/**
 * Resolve the provider Claude Desktop itself is using (CC Switch `claude-desktop` app), distinguishing
 * between a third-party routed provider, explicit Official Claude Desktop, and absent CC Switch.
 */
export function resolveClaudeDesktopUpstreamState(
  ccSwitchDir = path.join(os.homedir(), '.cc-switch')
): ClaudeDesktopUpstreamResolution {
  try {
    const liveState = readJsonSafe(path.join(ccSwitchDir, 'live-state.json'));
    const settings = readJsonSafe(path.join(ccSwitchDir, 'settings.json'));
    const apps = (liveState?.apps && typeof liveState.apps === 'object' ? liveState.apps : {}) as Record<string, unknown>;
    const desktopState = (
      apps['claude-desktop'] && typeof apps['claude-desktop'] === 'object' ? apps['claude-desktop'] : {}
    ) as Record<string, unknown>;
    const mode = typeof desktopState.mode === 'string' ? desktopState.mode.trim().toLowerCase() : '';
    const attached = desktopState.attached !== false;
    const useProxyRoute = mode === 'proxy' && attached && typeof desktopState.proxy_route === 'string' && Boolean(desktopState.proxy_route.trim());
    const routeId = useProxyRoute
      ? String(desktopState.proxy_route).trim()
      : (typeof settings?.currentProviderClaudeDesktop === 'string' && settings.currentProviderClaudeDesktop.trim()) ||
        '';
    const dbPath = path.join(ccSwitchDir, 'cc-switch.db');
    if (!fs.existsSync(dbPath)) return { upstream: null, officialSelected: false };
    let row: Record<string, unknown> | undefined;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const queryProvider = (id: string): Record<string, unknown> | undefined => {
        try {
          const scoped = db
            .prepare("SELECT settings_config, meta, icon, name FROM providers WHERE id = ? AND app_type = 'claude-desktop'")
            .get(id) as Record<string, unknown> | undefined;
          if (scoped) return scoped;
        } catch {}
        try {
          return db.prepare('SELECT settings_config, meta, icon, name FROM providers WHERE id = ?').get(id) as
            | Record<string, unknown>
            | undefined;
        } catch {
          return db.prepare('SELECT settings_config, meta FROM providers WHERE id = ?').get(id) as
            | Record<string, unknown>
            | undefined;
        }
      };
      if (routeId) {
        row = queryProvider(routeId);
      } else if (mode === 'direct') {
        try {
          row = db
            .prepare("SELECT settings_config, meta, icon, name FROM providers WHERE app_type = 'claude-desktop' AND is_current = 1 LIMIT 1")
            .get() as Record<string, unknown> | undefined;
        } catch {}
      }
    } finally {
      db.close();
    }
    if (!row) return { upstream: null, officialSelected: false };
    const cfg = JSON.parse(String(row.settings_config || '{}')) as { env?: Record<string, unknown> };
    const env = cfg.env || {};
    const rawBaseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL.trim() : '';
    const authToken = typeof env.ANTHROPIC_AUTH_TOKEN === 'string' ? env.ANTHROPIC_AUTH_TOKEN.trim() : '';
    const apiKey = typeof env.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY.trim() : '';
    const token = authToken || apiKey;
    if (!rawBaseUrl && !token) {
      // Provider row exists in CC Switch for claude-desktop without API URL/token => Official OAuth login.
      return { upstream: null, officialSelected: true };
    }
    if (!token) {
      return { upstream: null, officialSelected: true };
    }
    const baseUrl = rawBaseUrl || 'https://api.anthropic.com';
    const meta = JSON.parse(String(row.meta || '{}')) as {
      claudeDesktopModelRoutes?: Record<string, unknown>;
      apiKeyField?: unknown;
    };
    const routes =
      meta.claudeDesktopModelRoutes && typeof meta.claudeDesktopModelRoutes === 'object'
        ? meta.claudeDesktopModelRoutes
        : {};
    const routeKeys = Object.keys(routes).filter((key) => routeModelName(routes[key], true));
    const pickTierKey = (tier: ClaudeModelTier): string | undefined => {
      for (const key of CLAUDE_ROUTE_PREFERRED_KEYS[tier]) {
        if (routeModelName(routes[key], true)) return key;
      }
      return routeKeys
        .filter((key) => key.toLowerCase().includes(tier))
        .sort((a, b) => Number(b.startsWith('claude-')) - Number(a.startsWith('claude-')) || a.localeCompare(b))[0];
    };
    const tierModels: Partial<Record<ClaudeModelTier, string>> = {};
    const envTierFallbacks: Record<ClaudeModelTier, string | undefined> = {
      sonnet: envModelStr(env, 'ANTHROPIC_DEFAULT_SONNET_MODEL'),
      opus: envModelStr(env, 'ANTHROPIC_DEFAULT_OPUS_MODEL'),
      fable: envModelStr(env, 'ANTHROPIC_DEFAULT_FABLE_MODEL'),
      haiku: envModelStr(env, 'ANTHROPIC_DEFAULT_HAIKU_MODEL'),
    };
    for (const tier of ['sonnet', 'opus', 'fable', 'haiku'] as ClaudeModelTier[]) {
      const key = pickTierKey(tier);
      const mapped = (key ? routeModelName(routes[key], true) : undefined) || envTierFallbacks[tier];
      if (mapped) tierModels[tier] = mapped;
    }
    const firstRoute = routes[routeKeys[0]] ?? Object.values(routes)[0];
    const envPrimaryModel = envModelStr(env, 'ANTHROPIC_MODEL');
    const longModel =
      tierModels.sonnet ||
      routeModelName(firstRoute, true) ||
      envPrimaryModel ||
      tierModels.opus ||
      tierModels.fable ||
      tierModels.haiku ||
      '';
    const haikuKey = pickTierKey('haiku');
    const defaultModel =
      (haikuKey ? routeModelName(routes[haikuKey], false) : undefined) ||
      stripClaude1mMarker(envTierFallbacks.haiku) ||
      routeModelName(routes['claude-sonnet-5'] ?? firstRoute, false) ||
      stripClaude1mMarker(envPrimaryModel) ||
      stripClaude1mMarker(longModel) ||
      '';
    const providerName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : undefined;
    const providerIcon = typeof row.icon === 'string' && row.icon.trim() ? row.icon.trim() : undefined;
    const explicitApiKeyField =
      meta.apiKeyField === 'ANTHROPIC_API_KEY' || (!authToken && Boolean(apiKey))
        ? ('ANTHROPIC_API_KEY' as const)
        : undefined;
    return {
      officialSelected: false,
      upstream: {
        baseUrl,
        token,
        defaultModel,
        longModel,
        ...(explicitApiKeyField ? { apiKeyField: explicitApiKeyField } : {}),
        ...(providerName ? { providerName } : {}),
        ...(providerIcon ? { providerIcon } : {}),
        ...(Object.keys(tierModels).length > 0 ? { tierModels } : {}),
      },
    };
  } catch {
    return { upstream: null, officialSelected: false };
  }
}

/**
 * Resolve the provider Claude Desktop itself is using (CC Switch `claude-desktop` app):
 * active route id → provider env (base URL + API key), provider icon/name and per-tier model routes.
 * Keeps bridge-hosted turns on the same key/upstream as the desktop app instead of the legacy DEEPSEEK_API_KEY.
 */
export function resolveClaudeDesktopUpstream(
  ccSwitchDir = path.join(os.homedir(), '.cc-switch')
): ClaudeDesktopUpstream | null {
  return resolveClaudeDesktopUpstreamState(ccSwitchDir).upstream;
}

export const CLAUDE_TEMP_SETTINGS_DIR = path.join(os.tmpdir(), 'multiagent-claude-cfg');

/** Remove leftover cfg-/sq- settings files (they contain upstream credentials) from killed/restarted bridge runs. Startup keeps recent files so a second bridge process never breaks a live child. */
export function pruneStaleClaudeTempSettings(maxAgeMs = 30 * 60_000, dir = CLAUDE_TEMP_SETTINGS_DIR): number {
  try {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!/^(cfg|sq)-.+\.json$/i.test(name)) continue;
      const filePath = path.join(dir, name);
      try {
        const st = fs.statSync(filePath);
        // maxAgeMs <= 0 is an explicit unconditional cleanup (manual/tests); startup keeps files from other live bridges.
        if (st.isFile() && (maxAgeMs <= 0 || st.mtimeMs < cutoff)) {
          fs.unlinkSync(filePath);
          removed++;
        }
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

export class ClaudeDesktopAdapter implements DesktopAdapter {
  readonly agent = 'claude' as const;
  private events: AdapterEvents | null = null;
  private activeRuns = new Map<string, ActiveRun>();
  private liveContextOverrides = new Map<string, LiveContextUsageOverride>();
  private activeTempSettings = new Set<string>();
  private lastLimitAlerts = new Map<string, { alert: LimitAlert; at: number }>();
  private transcriptIndex = new Map<string, string>(); // cliSessionId -> jsonl path
  private lastIndexAt = 0;
  private parsedCache = new Map<
    string,
    { mtimeMs: number; size: number; storedAt: number; parsed: ReturnType<typeof parseClaudeTranscriptJsonl> }
  >();
  private tailProbeCache = new Map<string, ClaudeTailProbe>();
  private runMarkersCache: { sig: string; data: Record<string, ClaudeRunMarker> } | null = null;
  private runOutcomesCache: { sig: string; data: Record<string, ClaudeRunOutcome> } | null = null;
  private desktopRecordFileCache = new Map<
    string,
    { mtimeMs: number; size: number; record: ClaudeDesktopRecord | null }
  >();
  private desktopRecordsCache: { at: number; dir: string; records: ClaudeDesktopRecord[] } | null = null;
  private sessionsDirCache: { at: number; dir: string | null } | null = null;
  private liveDesktopSessionsCache: { at: number; data: Map<string, ClaudeLiveSessionInfo> } | null = null;
  private claudeSettingsCache: {
    sig: string;
    value: {
      activeModel?: string;
      opusModel?: string;
      sonnetModel?: string;
      fableModel?: string;
      haikuModel?: string;
      effort?: string;
      baseUrl?: string;
      providerIcon?: string;
      routed?: boolean;
      officialSelected?: boolean;
    };
  } | null = null;
  // AI titles parsed from full transcripts live anywhere in the JSONL (often outside the 28 KB tail);
  // remember them so listSessions and getSessionDetail resolve the exact same title for a session.
  private aiTitleCache = new Map<string, string>();
  private subagentRunningCache = new Map<string, { sig: string; running: boolean; computedAt: number }>();
  private discoveredPermissionModes: PermissionModeOption[] | null = null;
  private preferredNewPermissionMode?: string;
  private autoResumeTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  async start(events: AdapterEvents): Promise<void> {
    this.stopped = false;
    this.events = events;
    bridgeLog('claude', 'adapter started');
    pruneStaleClaudeTempSettings();
    this.rebuildTranscriptIndex();
    // Read-only tools (scripts/smoke-adapters.mjs) must never spawn claude.exe to resume interrupted turns.
    if (process.env.AGENT_MOBILE_DISABLE_AUTO_RESUME !== '1') {
      this.scheduleInterruptedAutoResume();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer);
      this.autoResumeTimer = null;
    }
    for (const run of this.activeRuns.values()) {
      if (run.closeTimer) clearTimeout(run.closeTimer);
      if (run.forceKillTimer) clearTimeout(run.forceKillTimer);
      if (run.watchdogTimer) clearInterval(run.watchdogTimer);
      for (const p of run.pendingControlRequests.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Bridge stopped'));
      }
      run.pendingControlRequests.clear();
      try {
        run.child.stdin?.end();
      } catch {}
      try {
        run.child.kill();
      } catch {}
    }
    // Remove our temporary --settings files immediately on shutdown (they contain upstream auth tokens);
    // child close events usually never fire before process.exit() so relying on the 30-min startup prune
    // left credentials on disk across bridge restarts.
    for (const f of Array.from(this.activeTempSettings)) {
      try {
        fs.unlinkSync(f);
      } catch {}
      this.activeTempSettings.delete(f);
    }
    // Note: active-run markers stay on disk for unfinished turns so the next bridge start can auto-resume them.
    this.activeRuns.clear();
    this.events = null;
  }

  /** Session IDs that are currently mid-turn through this bridge (used by bridge-ctl to refuse self-destructive restarts). */
  getActiveSessionIds(): string[] {
    const ids: string[] = [];
    for (const [sessionId, run] of this.activeRuns.entries()) {
      const hasOpenAsync =
        (run.asyncSubagents?.size ?? 0) > 0 ||
        Array.from(run.subagents.values()).some((sa) => sa.status === 'running') ||
        Array.from(run.backgroundTasks.values()).some((bg) => bg.status === 'running');
      if (!run.child.killed && (!run.turnCompleted || hasOpenAsync)) ids.push(`claude:${sessionId}`);
    }
    return ids;
  }

  /** Watch a Claude session's transcript + desktop metadata file so external (desktop-side) changes push to the phone immediately. */
  watchSession(nativeId: string, onChange: () => void): () => void {
    const rec = this.findRecord(nativeId);
    if (!rec) return () => {};
    let lastMtime = 0;
    let lastSize = -1;
    let lastTranscriptLookup = 0;
    const listeners: Array<{ file: string; cb: (curr: fs.Stats, prev: fs.Stats) => void }> = [];
    const watchedFiles = new Set<string>();
    const attach = (file: string) => {
      if (!file || watchedFiles.has(file)) return;
      watchedFiles.add(file);
      const cb = (curr: fs.Stats, prev: fs.Stats) => {
        if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
        // Sessions created from the phone have no transcript yet at subscribe time: attach it as soon as it appears.
        if (file === rec.filePath) tryAttachTranscript(true);
        if (curr.mtimeMs === lastMtime && curr.size === lastSize) return;
        lastMtime = curr.mtimeMs;
        lastSize = curr.size;
        onChange();
      };
      fs.watchFile(file, { interval: 200, persistent: false }, cb);
      listeners.push({ file, cb });
    };
    const tryAttachTranscript = (force = false) => {
      const now = Date.now();
      if (!force && now - lastTranscriptLookup < 5000) return;
      lastTranscriptLookup = now;
      const tp = this.findTranscriptPath(rec.cliSessionId);
      if (tp) attach(tp);
    };
    attach(rec.filePath);
    tryAttachTranscript();
    return () => {
      for (const l of listeners) {
        try {
          fs.unwatchFile(l.file, l.cb);
        } catch {}
      }
    };
  }

  // ---- Interrupted-turn recovery markers (persisted across bridge restarts) ----

  private runMarkerFilePath(): string {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude-active-runs.json');
  }

  private dataFileSig(p: string): string {
    try {
      const st = fs.statSync(p);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'missing';
    }
  }

  private readRunMarkers(): Record<string, ClaudeRunMarker> {
    try {
      const p = this.runMarkerFilePath();
      const sig = this.dataFileSig(p);
      if (this.runMarkersCache && this.runMarkersCache.sig === sig) return this.runMarkersCache.data;
      if (sig === 'missing') {
        this.runMarkersCache = { sig, data: {} };
        return {};
      }
      const data = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, ClaudeRunMarker>;
      const clean = data && typeof data === 'object' ? data : {};
      this.runMarkersCache = { sig, data: clean };
      return clean;
    } catch {
      return this.runMarkersCache?.data || {};
    }
  }

  private writeRunMarkers(markers: Record<string, ClaudeRunMarker>): void {
    try {
      const p = this.runMarkerFilePath();
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(markers), 'utf8');
      fs.renameSync(tmp, p);
      this.runMarkersCache = { sig: this.dataFileSig(p), data: markers };
    } catch {
      // non-fatal
    }
  }

  private updateRunMarker(nativeId: string, patch: Partial<ClaudeRunMarker> | null): void {
    const markers = this.readRunMarkers();
    if (patch === null) {
      if (!(nativeId in markers)) return;
      delete markers[nativeId];
    } else {
      markers[nativeId] = { ...(markers[nativeId] || ({} as ClaudeRunMarker)), ...patch, nativeId };
    }
    this.writeRunMarkers(markers);
  }

  // ---- Persisted last-run outcomes (survive after the live run object is removed) ----

  private runOutcomeFilePath(): string {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude-run-outcomes.json');
  }

  private readRunOutcomes(): Record<string, ClaudeRunOutcome> {
    try {
      const p = this.runOutcomeFilePath();
      const sig = this.dataFileSig(p);
      if (this.runOutcomesCache && this.runOutcomesCache.sig === sig) return this.runOutcomesCache.data;
      if (sig === 'missing') {
        this.runOutcomesCache = { sig, data: {} };
        return {};
      }
      const data = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, ClaudeRunOutcome>;
      const clean = data && typeof data === 'object' ? data : {};
      this.runOutcomesCache = { sig, data: clean };
      return clean;
    } catch {
      return this.runOutcomesCache?.data || {};
    }
  }

  private writeRunOutcomes(outcomes: Record<string, ClaudeRunOutcome>): void {
    try {
      const p = this.runOutcomeFilePath();
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(outcomes), 'utf8');
      fs.renameSync(tmp, p);
      this.runOutcomesCache = { sig: this.dataFileSig(p), data: outcomes };
    } catch {
      // non-fatal
    }
  }

  private recordRunOutcome(nativeId: string, outcome: ClaudeRunOutcome): void {
    const outcomes = this.readRunOutcomes();
    outcomes[nativeId] = outcome;
    const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
    const entries = Object.entries(outcomes)
      .filter(([, o]) => o && Number(o.at || 0) >= cutoff)
      .sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0))
      .slice(0, 100);
    this.writeRunOutcomes(Object.fromEntries(entries));
  }

  private clearRunOutcome(nativeId: string): void {
    const outcomes = this.readRunOutcomes();
    if (!(nativeId in outcomes)) return;
    delete outcomes[nativeId];
    this.writeRunOutcomes(outcomes);
  }

  private cacheParsedTranscript(
    filePath: string,
    mtimeMs: number,
    size: number,
    parsed: ReturnType<typeof parseClaudeTranscriptJsonl>
  ): void {
    // Bounded by both entry count and total source bytes so a few huge transcripts cannot pin hundreds of MB.
    const MAX_CACHE_ENTRIES = 12;
    const MAX_CACHE_SOURCE_BYTES = 96 * 1024 * 1024;
    this.parsedCache.delete(filePath);
    this.parsedCache.set(filePath, { mtimeMs, size, storedAt: Date.now(), parsed });
    let totalBytes = 0;
    for (const entry of this.parsedCache.values()) totalBytes += entry.size;
    while (
      this.parsedCache.size > 1 &&
      (this.parsedCache.size > MAX_CACHE_ENTRIES || totalBytes > MAX_CACHE_SOURCE_BYTES)
    ) {
      const oldestKey = this.parsedCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.parsedCache.get(oldestKey);
      this.parsedCache.delete(oldestKey);
      totalBytes -= oldest?.size ?? 0;
    }
  }

  /**
   * Live stream-json can miss a `<task-notification>` (the CLI still writes it to the transcript after the
   * main result). Settle the live run's still-running async entries from the authoritative transcript so
   * deferred-result runs can finish and details never show already-ended background work as Running.
   * Terminal transcript states only: a live entry the transcript has not flushed yet stays as-is.
   */
  private reconcileClaudeRunAsyncFromTranscript(
    rec: ClaudeDesktopRecord,
    run: ActiveRun,
    parsedNow?: ReturnType<typeof parseClaudeTranscriptJsonl>
  ): boolean {
    const parsed = parsedNow ?? this.getParsedTranscript(rec.cliSessionId)?.parsed;
    if (!parsed) return false;
    const now = Date.now();
    let changed = false;
    const parsedBgs = parsed.backgroundTasks || [];
    for (const bg of run.backgroundTasks.values()) {
      if (bg.status !== 'running') continue;
      const match = parsedBgs.find(
        (t) =>
          Boolean(bg.taskId && (t.taskId === bg.taskId || t.id === bg.taskId)) ||
          Boolean(bg.id && (t.id === bg.id || t.taskId === bg.id))
      );
      if (!match || match.status === 'running') continue;
      bg.status = match.status;
      bg.completedAt = match.completedAt || now;
      if (match.preview) bg.preview = match.preview;
      if (match.taskId) bg.taskId = match.taskId;
      if (match.outputPath) bg.outputPath = match.outputPath;
      if (match.durationMs !== undefined) bg.durationMs = match.durationMs;
      changed = true;
    }
    const parsedSubs = parsed.subagents || [];
    for (const [key, sa] of run.subagents.entries()) {
      if (sa.status !== 'running') continue;
      const match = parsedSubs.find(
        (p) => p.id === sa.id || p.id === key || Boolean(sa.agentId && p.agentId === sa.agentId)
      );
      if (!match || match.status === 'running') continue;
      sa.status = match.status;
      sa.updatedAt = match.updatedAt || now;
      if (match.preview) sa.preview = match.preview;
      run.asyncSubagents?.delete(key);
      if (sa.id !== key) run.asyncSubagents?.delete(sa.id);
      changed = true;
    }
    if (changed) {
      for (const id of Array.from(run.asyncSubagents || [])) {
        const sa = run.subagents.get(id);
        if (!sa || sa.status !== 'running') run.asyncSubagents?.delete(id);
      }
      run.asyncDoneAt = now;
    }
    return changed;
  }

  private getParsedTranscript(
    cliSessionId: string
  ): { parsed: ReturnType<typeof parseClaudeTranscriptJsonl>; mtimeMs: number } | null {
    const p = this.findTranscriptPath(cliSessionId);
    if (!p || !fs.existsSync(p)) return null;
    try {
      const st = fs.statSync(p);
      const cached = this.parsedCache.get(p);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        // Refresh LRU position on hit.
        this.parsedCache.delete(p);
        this.parsedCache.set(p, cached);
        return { parsed: cached.parsed, mtimeMs: st.mtimeMs };
      }
      const parsed = parseClaudeTranscriptJsonl(fs.readFileSync(p, 'utf8'));
      this.cacheParsedTranscript(p, st.mtimeMs, st.size, parsed);
      return { parsed, mtimeMs: st.mtimeMs };
    } catch {
      return null;
    }
  }

  private scheduleInterruptedAutoResume(delayMs = 1200): void {
    if (this.autoResumeTimer || this.stopped) return;
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null;
      void this.resumeInterruptedRuns().catch(() => {});
    }, delayMs);
    this.autoResumeTimer.unref?.();
  }

  /**
   * On bridge start, any Claude turn that was mid-flight when the previous bridge process died
   * (leftover marker with completed=false and transcript not ended cleanly) is resumed automatically,
   * so a self-restart or crash never leaves a session silently "completed without a reply".
   */
  private async resumeInterruptedRuns(): Promise<void> {
    const markers = this.readRunMarkers();
    const pending = Object.values(markers).filter((m) => m && m.nativeId && !m.completed && !this.activeRuns.has(m.nativeId));
    if (pending.length === 0) return;
    bridgeLog('claude', `autoResume scan pending=${pending.length}`);
    let retryBusy = false;
    for (const m of pending) {
      const rec = this.findRecord(m.nativeId);
      if (!rec || rec.cliSessionId !== m.cliSessionId) {
        this.updateRunMarker(m.nativeId, null);
        bridgeLog('claude', `autoResume skip session=${m.nativeId} reason=record-mismatch`);
        continue;
      }
      const resumeCount = Number(m.autoResumeCount || 0);
      if (resumeCount >= 2) {
        // Don't loop forever if the resumed turn keeps getting killed; leave it visibly interrupted for the user.
        this.updateRunMarker(m.nativeId, null);
        bridgeLog('claude', `autoResume skip session=${m.nativeId} reason=max-retries count=${resumeCount}`);
        continue;
      }
      const liveNow = this.getLiveDesktopSessions().get(rec.cliSessionId);
      if (liveNow && liveNow.status === 'busy') {
        // Keep the marker and retry shortly, but cap the wait (~2 min) so a permanently busy desktop
        // doesn't suppress the visible interrupted state forever.
        const busyCount = Number(m.busyRetryCount || 0);
        if (busyCount >= 12) {
          this.updateRunMarker(m.nativeId, null);
          bridgeLog('claude', `autoResume skip session=${m.nativeId} reason=busy-expired count=${busyCount}`);
          continue;
        }
        this.updateRunMarker(m.nativeId, { busyRetryCount: busyCount + 1 });
        bridgeLog('claude', `autoResume skip session=${m.nativeId} reason=desktop-busy attempt=${busyCount + 1}`);
        retryBusy = true;
        continue;
      }
      const transcript = this.getParsedTranscript(rec.cliSessionId);
      if (transcript?.parsed.tailEnded) {
        this.updateRunMarker(m.nativeId, null);
        bridgeLog('claude', `autoResume skip session=${m.nativeId} reason=tail-ended`);
        continue; // turn had already finished cleanly before the bridge died
      }
      const mode: 'resume' | 'new' = transcript ? 'resume' : m.mode === 'new' ? 'new' : 'resume';
      try {
        bridgeLog(
          'claude',
          `autoResume start session=${m.nativeId} mode=${mode} count=${resumeCount + 1} markerStartedAt=${m.startedAt}`
        );
        this.spawnClaudeTurn(
          rec,
          CLAUDE_RESUME_PROMPT,
          mode,
          rec.model,
          rec.effort,
          rec.permissionMode,
          { autoResumeCount: resumeCount + 1 }
        );
      } catch (err) {
        this.updateRunMarker(m.nativeId, null);
        bridgeLog(
          'claude',
          `autoResume spawn-failed session=${m.nativeId} err=${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (retryBusy) this.scheduleInterruptedAutoResume(10_000);
  }

  private rememberClaudeAiTitle(cliSessionId: string, aiTitle: string | undefined): void {
    const t = String(aiTitle || '').trim();
    if (!cliSessionId || !t) return;
    if (this.aiTitleCache.size >= 500 && !this.aiTitleCache.has(cliSessionId)) {
      const oldest = this.aiTitleCache.keys().next().value;
      if (oldest) this.aiTitleCache.delete(oldest);
    }
    this.aiTitleCache.set(cliSessionId, t);
  }

  private getCachedTailProbe(cliSessionId: string): ClaudeTailProbe | null {
    const p = this.findTranscriptPath(cliSessionId);
    if (!p) return null;
    try {
      const st = fs.statSync(p);
      const cached = this.tailProbeCache.get(p);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        this.rememberClaudeAiTitle(cliSessionId, cached.aiTitle);
        if (cached.tailStatus === 'running' && Date.now() - st.mtimeMs > 120_000) {
          return { ...cached, tailStatus: 'idle', endedCleanly: false };
        }
        return cached;
      }
      const fresh = probeClaudeTranscriptTail(p);
      if (fresh) {
        this.rememberClaudeAiTitle(cliSessionId, fresh.aiTitle);
        if (this.tailProbeCache.size >= 400) {
          const oldest = this.tailProbeCache.keys().next().value;
          if (oldest) this.tailProbeCache.delete(oldest);
        }
        this.tailProbeCache.set(p, fresh);
      }
      return fresh;
    } catch {
      return null;
    }
  }

  private hasRunningSubagentMeta(cliSessionId: string): boolean {
    const p = this.findTranscriptPath(cliSessionId);
    if (!p) return false;
    const subDir = path.join(path.dirname(p), cliSessionId, 'subagents');
    try {
      if (!fs.existsSync(subDir)) return false;
      const files = fs
        .readdirSync(subDir)
        .filter((f) => f.startsWith('agent-') && f.endsWith('.meta.json'));
      if (files.length === 0) return false;
      let sig = '';
      const stats: Array<{ file: string; childMtimeMs: number }> = [];
      for (const file of files) {
        try {
          const metaSt = fs.statSync(path.join(subDir, file));
          let childMtimeMs = 0;
          let childSize = -1;
          try {
            const childSt = fs.statSync(path.join(subDir, file.replace(/\.meta\.json$/, '.jsonl')));
            childMtimeMs = childSt.mtimeMs;
            childSize = childSt.size;
          } catch {}
          sig += `${file}:${metaSt.mtimeMs}:${metaSt.size}:${childMtimeMs}:${childSize}|`;
          stats.push({ file, childMtimeMs: childMtimeMs || metaSt.mtimeMs });
        } catch {}
      }
      const nowMs = Date.now();
      const cached = this.subagentRunningCache.get(cliSessionId);
      if (cached && cached.sig === sig && nowMs - cached.computedAt < 60_000) return cached.running;
      let running = false;
      for (const it of stats) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(subDir, it.file), 'utf8')) as Record<string, unknown>;
          if (meta.finished === true) continue;
          // Foreground (synchronous) subagents never write `finished`; they live inside the parent turn.
          if (meta.requestShape === 'foreground') continue;
          // A background meta left unfinished after a crash must not pin the session to "running" forever.
          if (!it.childMtimeMs || nowMs - it.childMtimeMs > 30 * 60_000) continue;
          running = true;
          break;
        } catch {}
      }
      if (this.subagentRunningCache.size >= 300) {
        const oldest = this.subagentRunningCache.keys().next().value;
        if (oldest) this.subagentRunningCache.delete(oldest);
      }
      this.subagentRunningCache.set(cliSessionId, { sig, running, computedAt: nowMs });
      return running;
    } catch {
      return false;
    }
  }

  private extractPendingDesktopApproval(raw: Record<string, unknown>): NeedsInputInfo | undefined {
    const perms = raw.pendingToolPermissions;
    if (!Array.isArray(perms) || perms.length === 0) return undefined;
    const first = perms[0] as Record<string, unknown> | undefined;
    const tool = typeof first?.toolName === 'string' ? first.toolName : typeof first?.name === 'string' ? first.name : '';
    return {
      kind: 'approval',
      title: tool ? `需要你批准 ${tool} 操作` : '需要你批准操作',
      detail: typeof first?.description === 'string' ? first.description.slice(0, 200) : undefined,
      ts: Number(raw.lastActivityAt || Date.now()),
    };
  }

  private getClaude3pRoot(): string {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Claude-3p');
  }

  private getSessionsDir(): string | null {
    if (this.sessionsDirCache && Date.now() - this.sessionsDirCache.at < 1000) {
      return this.sessionsDirCache.dir;
    }
    const dir = this.resolveSessionsDir();
    this.sessionsDirCache = { at: Date.now(), dir };
    return dir;
  }

  private resolveSessionsDir(): string | null {
    const root = this.getClaude3pRoot();
    const base = path.join(root, 'claude-code-sessions');
    if (!fs.existsSync(base)) return null;
    // Prefer active account from Claude-3p/config.json if multiple accounts exist
    const cfg = readJsonSafe(path.join(root, 'config.json'));
    const preferredAcct = typeof cfg?.lastKnownAccountUuid === 'string' ? cfg.lastKnownAccountUuid : '';
    const accts = fs.readdirSync(base);
    if (preferredAcct && accts.includes(preferredAcct)) {
      accts.sort((a, b) => (a === preferredAcct ? -1 : b === preferredAcct ? 1 : 0));
    }
    for (const acct of accts) {
      const acctDir = path.join(base, acct);
      if (!fs.statSync(acctDir).isDirectory()) continue;
      for (const org of fs.readdirSync(acctDir)) {
        const orgDir = path.join(acctDir, org);
        if (fs.statSync(orgDir).isDirectory()) {
          return orgDir;
        }
      }
    }
    return null;
  }

  private findClaudeExe(): string | null {
    const ccRoot = path.join(this.getClaude3pRoot(), 'claude-code');
    if (fs.existsSync(ccRoot)) {
      const versions = fs
        .readdirSync(ccRoot)
        .filter((d) => fs.statSync(path.join(ccRoot, d)).isDirectory())
        .sort()
        .reverse();
      for (const ver of versions) {
        const verDir = path.join(ccRoot, ver);
        for (const sub of fs.readdirSync(verDir)) {
          const candidate = path.join(verDir, sub, 'claude.exe');
          if (fs.existsSync(candidate)) return candidate;
        }
        const direct = path.join(verDir, 'claude.exe');
        if (fs.existsSync(direct)) return direct;
      }
    }
    return 'claude';
  }

  private rebuildTranscriptIndex(): void {
    const now = Date.now();
    if (now - this.lastIndexAt < 5000 && this.transcriptIndex.size > 0) return;
    this.lastIndexAt = now;
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsDir)) return;
    for (const dir of fs.readdirSync(projectsDir)) {
      const fullDir = path.join(projectsDir, dir);
      try {
        if (!fs.statSync(fullDir).isDirectory()) continue;
        for (const fn of fs.readdirSync(fullDir)) {
          if (!fn.endsWith('.jsonl')) continue;
          const cliId = fn.slice(0, -6);
          this.transcriptIndex.set(cliId, path.join(fullDir, fn));
        }
      } catch {}
    }
  }

  private findTranscriptPath(cliSessionId: string): string | null {
    let p = this.transcriptIndex.get(cliSessionId);
    if (p && fs.existsSync(p)) return p;
    // Respect the 5s index throttle on misses too (rebuildTranscriptIndex enforces it); resetting
    // lastIndexAt=0 forced a full ~/.claude/projects rescan on every poll for a not-yet-written session.
    if (this.transcriptIndex.size === 0 || Date.now() - this.lastIndexAt >= 5000) {
      this.rebuildTranscriptIndex();
      p = this.transcriptIndex.get(cliSessionId);
    }
    return p && fs.existsSync(p) ? p : null;
  }

  private getLiveDesktopSessions(): Map<string, ClaudeLiveSessionInfo> {
    const nowMs = Date.now();
    if (this.liveDesktopSessionsCache && nowMs - this.liveDesktopSessionsCache.at < 800) {
      return this.liveDesktopSessionsCache.data;
    }
    const data = readClaudeLiveSessions(path.join(os.homedir(), '.claude', 'sessions'));
    this.liveDesktopSessionsCache = { at: nowMs, data };
    return data;
  }

  private hasPendingRunMarker(nativeId: string): boolean {
    return isClaudeAutoResumePending(this.readRunMarkers()[nativeId]);
  }

  private readDesktopSessionRecords(): ClaudeDesktopRecord[] {
    const dir = this.getSessionsDir();
    if (!dir) return [];
    const nowMs = Date.now();
    if (
      this.desktopRecordsCache &&
      this.desktopRecordsCache.dir === dir &&
      nowMs - this.desktopRecordsCache.at < 1200
    ) {
      return this.desktopRecordsCache.records;
    }
    const records: ClaudeDesktopRecord[] = [];
    const seenFiles = new Set<string>();
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      names = [];
    }
    for (const fn of names) {
      if (!fn.startsWith('local_') || !fn.endsWith('.json')) continue;
      const fp = path.join(dir, fn);
      seenFiles.add(fp);
      try {
        const st = fs.statSync(fp);
        const cached = this.desktopRecordFileCache.get(fp);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (cached.record) records.push(cached.record);
          continue;
        }
        let record: ClaudeDesktopRecord | null = null;
        try {
          const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, unknown>;
          const sessionId = String(raw.sessionId || fn.slice(0, -5));
          const cliSessionId = String(raw.cliSessionId || '');
          if (cliSessionId) {
            record = {
              filePath: fp,
              sessionId,
              cliSessionId,
              cwd: String(raw.cwd || raw.originCwd || ''),
              model: typeof raw.model === 'string' ? raw.model : undefined,
              effort: typeof raw.effort === 'string' ? raw.effort : undefined,
              permissionMode:
                typeof raw.permissionMode === 'string' && raw.permissionMode.trim()
                  ? raw.permissionMode.trim()
                  : undefined,
              title: typeof raw.title === 'string' ? raw.title : undefined,
              createdAt: Number(raw.createdAt || 0) || st.birthtimeMs,
              lastActivityAt:
                Number(raw.lastActivityAt || raw.lastTurnEdgeAt || raw.createdAt || 0) || st.mtimeMs,
              isArchived: Boolean(raw.isArchived),
              raw,
            };
          }
        } catch {}
        this.desktopRecordFileCache.set(fp, { mtimeMs: st.mtimeMs, size: st.size, record });
        if (this.desktopRecordFileCache.size > 600) {
          const firstKey = this.desktopRecordFileCache.keys().next().value;
          if (firstKey) this.desktopRecordFileCache.delete(firstKey);
        }
        if (record) records.push(record);
      } catch {}
    }
    for (const k of this.desktopRecordFileCache.keys()) {
      if (!seenFiles.has(k)) this.desktopRecordFileCache.delete(k);
    }
    const sorted = records.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    this.desktopRecordsCache = { at: nowMs, dir, records: sorted };
    return sorted;
  }

  private readDesktopUpstreamState(): ClaudeDesktopUpstreamResolution {
    return resolveClaudeDesktopUpstreamState();
  }

  private readDesktopUpstream(): ClaudeDesktopUpstream | null {
    return this.readDesktopUpstreamState().upstream;
  }

  private claudeSettingsSig(): string {
    const home = os.homedir();
    const ccDir = path.join(home, '.cc-switch');
    return [
      this.dataFileSig(path.join(ccDir, 'live-state.json')),
      this.dataFileSig(path.join(ccDir, 'settings.json')),
      this.dataFileSig(path.join(ccDir, 'cc-switch.db')),
      this.dataFileSig(path.join(ccDir, 'cc-switch.db-wal')),
      this.dataFileSig(path.join(home, '.claude', 'settings.json')),
    ].join('|');
  }

  private readClaudeSettings(): {
    activeModel?: string;
    opusModel?: string;
    sonnetModel?: string;
    fableModel?: string;
    haikuModel?: string;
    effort?: string;
    baseUrl?: string;
    providerIcon?: string;
    routed?: boolean;
    officialSelected?: boolean;
  } {
    const sig = this.claudeSettingsSig();
    if (this.claudeSettingsCache && this.claudeSettingsCache.sig === sig) {
      return { ...this.claudeSettingsCache.value };
    }
    const { upstream, officialSelected } = this.readDesktopUpstreamState();
    let effort: string | undefined;
    let fileEnv: Record<string, string> = {};
    try {
      const p = path.join(os.homedir(), '.claude', 'settings.json');
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8')) as { env?: Record<string, string> };
        fileEnv = data.env || {};
        effort = fileEnv.CLAUDE_CODE_EFFORT_LEVEL;
      }
    } catch {}

    const value = upstream
      ? {
          activeModel: upstream.longModel || undefined,
          opusModel: upstream.tierModels?.opus || upstream.longModel || undefined,
          sonnetModel: upstream.tierModels?.sonnet || upstream.longModel || undefined,
          fableModel: upstream.tierModels?.fable || upstream.longModel || undefined,
          haikuModel: upstream.tierModels?.haiku || upstream.defaultModel || undefined,
          effort: effort || 'max',
          baseUrl: upstream.baseUrl,
          providerIcon: upstream.providerIcon,
          routed: true,
          officialSelected: false,
        }
      : officialSelected
        ? {
            // CC Switch explicitly selected Official Claude Desktop: do not leak CLI ~/.claude/settings.json models.
            effort: effort || 'max',
            routed: false,
            officialSelected: true,
          }
        : {
            activeModel: fileEnv.ANTHROPIC_MODEL,
            opusModel: fileEnv.ANTHROPIC_DEFAULT_OPUS_MODEL,
            sonnetModel: fileEnv.ANTHROPIC_DEFAULT_SONNET_MODEL,
            fableModel: fileEnv.ANTHROPIC_DEFAULT_FABLE_MODEL,
            haikuModel: fileEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL,
            effort,
            baseUrl: fileEnv.ANTHROPIC_BASE_URL,
            routed: Boolean(fileEnv.ANTHROPIC_BASE_URL),
            officialSelected: false,
          };
    this.claudeSettingsCache = { sig, value };
    return { ...value };
  }

  private loadModels(records: ClaudeDesktopRecord[]): { models: ModelOption[]; defaultModelId?: string; recentModelId?: string } {
    const settings = this.readClaudeSettings();
    const models: ModelOption[] = [];
    const seen = new Set<string>();

    const defaultEfforts = [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High' },
      { id: 'xhigh', label: 'XHigh' },
      { id: 'max', label: 'Max' },
    ];

    const brandFor = (modelName?: string) => detectModelBrand(modelName, settings.providerIcon);
    // Real backend model routed by CC Switch for a Claude alias / catalog id (undefined when unrouted).
    const tierModelFor = (modelId: string): string | undefined => {
      const tier = claudeModelTier(modelId);
      if (!tier) return undefined;
      const tierModel =
        tier === 'opus'
          ? settings.opusModel
          : tier === 'fable'
            ? settings.fableModel
            : tier === 'sonnet'
              ? settings.sonnetModel
              : settings.haikuModel;
      return tierModel || settings.activeModel || undefined;
    };
    const contextTokensFor = (modelName: string | undefined, fallback: number) =>
      modelName && /\[1m\]|(?:^|[-_])1m(?:$|[-_])/i.test(modelName) ? 1_000_000 : fallback;

    const activeRoutedSet = new Set(
      [settings.activeModel, settings.sonnetModel, settings.opusModel, settings.fableModel, settings.haikuModel]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map((v) => v.trim().toLowerCase())
    );

    // 1. Read Claude Desktop's official model-catalog/catalog.json (`surfaces.ccd`).
    // Keep canonical Claude catalog IDs as `id` (so switching CC Switch providers never strands
    // old vendor-private model IDs in local_*.json), while relabeling each tier with the real
    // backend model & vendor icon routed by CC Switch.
    let loadedCatalog = false;
    let defaultSonnetId: string | undefined;
    try {
      const catPath = path.join(this.getClaude3pRoot(), 'model-catalog', 'catalog.json');
      if (fs.existsSync(catPath)) {
        const cat = JSON.parse(fs.readFileSync(catPath, 'utf8'));
        const ccdModels = cat?.surfaces?.ccd?.model_selector_config?.[0]?.models || [];
        for (const m of ccdModels as Array<Record<string, unknown>>) {
          const id = String(m.id || '');
          if (!id || seen.has(id)) continue;
          if (m.section === 'overflow' && !records.some((r) => r.model?.startsWith(id))) continue;
          seen.add(id);
          loadedCatalog = true;
          const thinking = (m.thinking as Record<string, unknown>) || {};
          const effortOpts = Array.isArray(thinking.effort_options)
            ? (thinking.effort_options as Array<Record<string, unknown>>).map((e) => ({
                id: String(e.id || ''),
                label: String(e.name || e.id || ''),
              }))
            : defaultEfforts;
          const tierModel = tierModelFor(id);
          const mapped = tierModel || id;
          const brand = brandFor(mapped);
          const isSonnet = claudeModelTier(id) === 'sonnet';
          if (isSonnet && !defaultSonnetId) defaultSonnetId = id;

          models.push({
            id,
            label: tierModel || `Claude ${String(m.name || id)}`,
            shortLabel: tierModel || String(m.name || id),
            tag: isSonnet && settings.routed && defaultSonnetId === id ? 'Active' : undefined,
            provider: brand?.provider || 'anthropic',
            providerIcon: brand?.icon,
            mappedBackend: mapped,
            maxContextTokens: contextTokensFor(mapped, 1_000_000),
            efforts: effortOpts,
            defaultEffort: settings.effort || effortOpts[effortOpts.length - 1]?.id || 'high',
            isDefault: defaultSonnetId === id,
          });
        }
      }
    } catch {}

    // 2. Fallback when catalog.json is absent: expose canonical tier aliases mapped to the active CC Switch routes.
    if (!loadedCatalog) {
      const fallbackTiers: Array<{ id: string; fallbackLabel: string; tier: ClaudeModelTier }> = [
        { id: 'claude-sonnet-5-5', fallbackLabel: 'Claude Sonnet', tier: 'sonnet' },
        { id: 'claude-opus-5-6', fallbackLabel: 'Claude Opus', tier: 'opus' },
        { id: 'claude-fable-5-2', fallbackLabel: 'Claude Fable', tier: 'fable' },
        { id: 'claude-haiku-4-5', fallbackLabel: 'Claude Haiku', tier: 'haiku' },
      ];
      for (const ft of fallbackTiers) {
        const tierModel = tierModelFor(ft.id);
        if (seen.has(ft.id)) continue;
        seen.add(ft.id);
        const mapped = tierModel || ft.id;
        const brand = brandFor(mapped);
        if (ft.tier === 'sonnet' && !defaultSonnetId) defaultSonnetId = ft.id;
        models.push({
          id: ft.id,
          label: tierModel || ft.fallbackLabel,
          shortLabel: tierModel || ft.fallbackLabel,
          tag: ft.tier === 'sonnet' && settings.routed ? 'Active' : undefined,
          provider: brand?.provider || 'anthropic',
          providerIcon: brand?.icon,
          mappedBackend: mapped,
          maxContextTokens: contextTokensFor(mapped, 1_000_000),
          efforts: defaultEfforts,
          defaultEffort: settings.effort || 'max',
          isDefault: ft.tier === 'sonnet',
        });
      }
    }

    // 3. Also include models used in recent Desktop sessions — when CC Switch routing is active, skip
    // stale vendor-private bare model IDs from previously used providers so they don't pollute the picker.
    for (const r of records.slice(0, 20)) {
      if (!r.model || seen.has(r.model)) continue;
      const tierModel = tierModelFor(r.model);
      if (
        settings.routed &&
        !tierModel &&
        !claudeModelTier(r.model) &&
        !activeRoutedSet.has(r.model.trim().toLowerCase())
      ) {
        continue;
      }
      if (settings.officialSelected && !claudeModelTier(r.model)) {
        continue;
      }
      seen.add(r.model);
      const mapped = tierModel || r.model;
      const brand = brandFor(mapped);
      models.push({
        id: r.model,
        label: mapped,
        shortLabel: mapped,
        provider: brand?.provider || 'anthropic',
        providerIcon: brand?.icon,
        mappedBackend: mapped,
        maxContextTokens: contextTokensFor(mapped, 200_000),
        efforts: defaultEfforts,
        defaultEffort: r.effort || settings.effort || 'max',
      });
    }

    const defaultModelId = defaultSonnetId || models[0]?.id;
    const recentRecModel = records[0]?.model;
    const recentModelUsable = recentRecModel && models.some((m) => m.id === recentRecModel);
    const recentModelId = recentModelUsable ? recentRecModel : defaultModelId;
    return { models, defaultModelId, recentModelId };
  }

  private loadProjects(records: ClaudeDesktopRecord[]): ProjectOption[] {
    const byPath = new Map<string, ProjectOption>();
    for (const r of records) {
      if (!r.cwd) continue;
      // 跳过 Claude Desktop「Start from scratch」的 scratch 工作区：它们不是用户项目，统一归入虚拟项「无项目」。
      if (isScratchWorkspaceCwd(r.cwd)) continue;
      // 跳过旧的 C 盘 / D 盘真实「无项目」文件夹：已由 Claude 内置的 scratch 无项目取代，不再作为可选项目。
      if (isLegacyNoProjectFolder(r.cwd)) continue;
      // 跳过磁盘上已不存在的旧目录：历史会话记录里仍会保留旧 cwd，
      // 若不过滤，新建会话的 Project 选择器会继续列出已删除的项目（如已迁走的 C 盘「无项目」）。
      if (!fs.existsSync(r.cwd)) continue;
      const norm = r.cwd.toLowerCase();
      const existing = byPath.get(norm);
      if (!existing || (existing.lastUsedAt || 0) < r.lastActivityAt) {
        byPath.set(norm, {
          id: r.cwd,
          agent: 'claude',
          name: basenameFromPath(r.cwd) || r.cwd,
          path: r.cwd,
          lastUsedAt: r.lastActivityAt,
        });
      }
    }
    // Also include folders inside ~/ClaudeProjects and the shared default projects root if present
    for (const root of Array.from(new Set([path.join(os.homedir(), 'ClaudeProjects'), getDefaultProjectsRoot()]))) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const name of fs.readdirSync(root)) {
          if (name === '无项目') continue;
          const full = path.join(root, name);
          if (!fs.statSync(full).isDirectory()) continue;
          const norm = full.toLowerCase();
          if (!byPath.has(norm)) {
            byPath.set(norm, { id: full, agent: 'claude', name, path: full });
          }
        }
      } catch {}
    }
    // Include folders opened from the phone (Claude Desktop has no external project-create RPC;
    // opened folders are persisted here and merged into the project list like desktop folders).
    for (const opened of listOpenedProjects('claude')) {
      try {
        if (!path.isAbsolute(opened) || !fs.statSync(opened).isDirectory()) continue;
      } catch {
        continue;
      }
      const resolved = path.resolve(opened);
      if (isLegacyNoProjectFolder(resolved)) continue;
      const norm = resolved.toLowerCase();
      if (!byPath.has(norm)) {
        byPath.set(norm, {
          id: resolved,
          agent: 'claude',
          name: basenameFromPath(resolved) || resolved,
          path: resolved,
        });
      }
    }
    const sorted = Array.from(byPath.values()).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    // Virtual 「无项目」 option matching Claude Desktop's Start from scratch (kept last, never used as recentProjectId).
    sorted.push({ id: CLAUDE_NO_FOLDER_ID, agent: 'claude', name: CLAUDE_NO_FOLDER_NAME, path: '' });
    return sorted;
  }

  async getDefaultProjectRoot(): Promise<string | undefined> {
    return getDefaultProjectsRoot();
  }

  async createProject(payload: { folderPath?: string; name?: string }): Promise<ProjectOption> {
    const available = Boolean(this.getSessionsDir() && this.findClaudeExe());
    if (!available) throw new Error('未找到本机 Claude Desktop 数据目录或可执行文件');
    let folderPath: string;
    let createdDir: string | null = null;
    if (payload.folderPath) {
      folderPath = normalizeExistingFolderPath(payload.folderPath);
    } else {
      const root = (await this.getDefaultProjectRoot()) || path.join(os.homedir(), 'ClaudeProjects');
      folderPath = ensureNewProjectDir(root, payload.name || '');
      createdDir = folderPath;
    }
    try {
      addOpenedProject('claude', folderPath);
    } catch (err) {
      removeCreatedProjectDir(createdDir);
      throw err;
    }
    this.events?.onSnapshotDirty();
    return {
      id: folderPath,
      agent: 'claude',
      name: payload.name?.trim().slice(0, 120) || basenameFromPath(folderPath) || folderPath,
      path: folderPath,
    };
  }

  private discoverPermissionModes(exe: string | null): PermissionModeOption[] {
    if (this.discoveredPermissionModes) return this.discoveredPermissionModes;
    let foundIds: string[] = [];
    if (exe) {
      try {
        const help = execFileSync(exe, ['--help'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 4000,
        });
        const m = help.match(/--permission-mode[\s\S]{0,220}?\(choices:\s*([^)]+)\)/i);
        if (m && m[1]) {
          foundIds = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1].trim()).filter(Boolean);
        }
      } catch {
        // fallback below
      }
    }
    const ids = foundIds.length > 0 ? foundIds : CLAUDE_PERMISSION_ORDER;
    const ordered = [
      ...CLAUDE_PERMISSION_ORDER.filter((id) => ids.includes(id)),
      ...ids.filter((id) => !CLAUDE_PERMISSION_ORDER.includes(id)),
    ];
    this.discoveredPermissionModes = ordered.map(
      (id) =>
        CLAUDE_PERMISSION_META[id] || {
          id,
          label: id,
          shortLabel: id,
          risk: 'medium' as const,
        }
    );
    return this.discoveredPermissionModes;
  }

  private readDefaultPermissionMode(records: ClaudeDesktopRecord[]): string {
    if (this.preferredNewPermissionMode) return this.preferredNewPermissionMode;
    try {
      const data = readJsonSafe(path.join(os.homedir(), '.claude', 'settings.json'));
      const perms = (data?.permissions as Record<string, unknown> | undefined) || {};
      if (typeof perms.defaultMode === 'string' && perms.defaultMode.trim()) {
        return perms.defaultMode.trim();
      }
    } catch {}
    const recentWithMode = records.find((r) => Boolean(r.permissionMode));
    return recentWithMode?.permissionMode || 'bypassPermissions';
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const dir = this.getSessionsDir();
    const exe = this.findClaudeExe();
    const records = this.readDesktopSessionRecords();
    const { models, defaultModelId, recentModelId } = this.loadModels(records);
    const projects = this.loadProjects(records);
    const defaultProjectRoot = await this.getDefaultProjectRoot().catch(() => undefined);
    const permissionModes = this.discoverPermissionModes(exe);
    const defaultPermissionModeId = this.readDefaultPermissionMode(records);
    const available = Boolean(dir && exe);

    const activeRecords = records.filter((r) => !r.isArchived);
    return {
      agent: 'claude',
      displayName: 'Claude Code',
      available,
      statusDetail: available
        ? `已接入本机 Claude Desktop 3p (${activeRecords.length} 个会话)`
        : '未找到本机 Claude Desktop 数据目录',
      canCreateSession: available,
      canSendMessage: available,
      canSwitchModel: available,
      canSwitchPermissionMode: available,
      canCancelTurn: true,
      canAttachImages: true,
      canPinSession: true,
      models,
      defaultModelId,
      recentModelId,
      permissionModes,
      defaultPermissionModeId,
      currentPermissionModeId: defaultPermissionModeId,
      projects,
      recentProjectId: projects.find(
        (p) => p.id !== CLAUDE_NO_FOLDER_ID && !isLegacyNoProjectFolder(p.path)
      )?.id,
      defaultProjectRoot,
      quotas: [],
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const records = this.readDesktopSessionRecords();
    const liveSessions = this.getLiveDesktopSessions();
    const runMarkers = this.readRunMarkers();
    const runOutcomes = this.readRunOutcomes();
    const out: SessionSummary[] = [];

    for (const r of records) {
      const prefixed = `claude:${r.sessionId}`;
      const localAnn = getLocalAnnotation(prefixed);
      if (r.isArchived || localAnn.archived) continue;

      const active = this.activeRuns.get(r.sessionId);
      const liveInfo = liveSessions.get(r.cliSessionId);
      const isLiveDesktop = Boolean(liveInfo);
      const desktopBusy = liveInfo?.status === 'busy';
      const pendingDesktopPerm = this.extractPendingDesktopApproval(r.raw);
      const pendingAutoResume = !active && isClaudeAutoResumePending(runMarkers[r.sessionId]);
      // Fast tail probe for every non-active session (detects external running/waiting, interrupted turns + ai-title)
      const tailProbe = !active ? this.getCachedTailProbe(r.cliSessionId) : null;
      const freshTail = Boolean(tailProbe && Date.now() - tailProbe.mtimeMs < 120_000);
      const rawOutcome = runOutcomes[r.sessionId];
      const latestOutcome =
        rawOutcome && rawOutcome.cliSessionId === r.cliSessionId && Date.now() - rawOutcome.at < 3 * 24 * 3600 * 1000
          ? rawOutcome
          : undefined;
      // A user-initiated Stop persisted as a cancelled outcome suppresses the interruption flag even if
      // the CLI exited before appending its `[Request interrupted by user]` marker.
      const cancelledByUser = Boolean(
        latestOutcome &&
          latestOutcome.kind === 'cancelled' &&
          (!tailProbe?.lastUserMs || tailProbe.lastUserMs <= latestOutcome.at + 5000)
      );
      // Only a genuinely busy desktop process (or pending input / auto-resume) suppresses the interrupted flag:
      // Claude Desktop keeps an idle claimed claude.exe alive per session, which used to mask every interruption.
      const interrupted = Boolean(
        !cancelledByUser && !active && !pendingDesktopPerm && !desktopBusy && !pendingAutoResume && tailProbe?.openWork
      );

      let status: RunStatus = 'idle';
      let needsInput: NeedsInputInfo | undefined;
      let pendingQuestion: PendingQuestion | undefined;
      if (active) {
        if (active.pendingNeedsInput) {
          status = 'waiting';
          needsInput = active.pendingNeedsInput;
          pendingQuestion = active.pendingQuestion;
        } else if (!active.turnCompleted && !active.resultDeferred) {
          status = 'running';
        }
      } else if (pendingDesktopPerm) {
        status = 'waiting';
        needsInput = pendingDesktopPerm;
      } else if (tailProbe?.tailStatus === 'waiting') {
        status = 'waiting';
        needsInput = tailProbe.needsInput;
        pendingQuestion = tailProbe.pendingQuestion;
      } else if (desktopBusy) {
        status = 'running';
      } else if (isLiveDesktop && liveInfo?.status === 'unknown' && tailProbe?.tailStatus === 'running' && freshTail) {
        // Only fall back to transcript freshness when the live process status is unknown; an idle
        // desktop claude.exe must not keep a dead bridge turn showing as "running" for 2 minutes.
        status = 'running';
      }

      const activeRunningSubagents = active
        ? Array.from(active.subagents.values()).some((sa) => sa.status === 'running') ||
          Array.from(active.backgroundTasks.values()).some((bg) => bg.status === 'running')
        : false;
      const externalRunningSubagents = !active ? this.hasRunningSubagentMeta(r.cliSessionId) : false;
      const hasRunningSubagents = activeRunningSubagents || externalRunningSubagents;
      // Outliving background tasks/subagents are surfaced via hasRunningSubagents, not by keeping the
      // main turn in `running` (the desktop shows the reply as finished while they keep running).
      if (status === 'idle' && pendingAutoResume) status = 'running';

      const effectiveTitle = resolveClaudeSessionTitle({
        recTitle: r.title,
        raw: r.raw,
        aiTitle: tailProbe?.aiTitle || this.aiTitleCache.get(r.cliSessionId),
        localTitle: localAnn.title,
        cwd: r.cwd,
      });
      const title = effectiveTitle.trim();
      const postSummary = (r.raw.postTurnSummary as Record<string, unknown> | undefined)?.status_detail;
      const lastFocusedAt = Number(r.raw.lastFocusedAt || 0) || undefined;
      const updatedAt =
        Math.max(
          Number(r.raw.latestUserFrameAt || 0) || 0,
          tailProbe?.lastUserMs || 0,
          active?.lastUserSentAt || 0
        ) || r.createdAt;
      // Claude Desktop can rewrite local_*.json right after a bridge-driven turn finishes (it stamps
      // `workedElsewhereAt` from its in-memory copy and reverts `lastActivityAt` to an older value), so
      // read state must also consider the real transcript activity and the closing bridge run — otherwise
      // listSessions reports unread=false for a reply the user never saw while detail says unread=true.
      const lastActivityForUnread = Math.max(
        Number(r.raw.lastActivityAt || 0) || 0,
        Number(r.raw.workedElsewhereAt || 0) || 0,
        tailProbe?.lastActivityMs || 0,
        active && (active.turnCompleted || active.resultDeferred) ? active.lastStdoutAt || 0 : 0,
        updatedAt
      );
      const unread = claudeUnreadFromFocus(lastFocusedAt, lastActivityForUnread);

      out.push({
        id: prefixed,
        agent: 'claude',
        nativeId: r.sessionId,
        title,
        preview: typeof postSummary === 'string' ? postSummary.slice(0, 160) : '',
        projectId: r.cwd || undefined,
        projectName:
          isScratchWorkspaceCwd(r.cwd) || isLegacyNoProjectFolder(r.cwd)
            ? CLAUDE_NO_FOLDER_NAME
            : basenameFromPath(r.cwd) || undefined,
        projectPath: r.cwd || undefined,
        modelId: r.model,
        modelLabel: r.model,
        effort: r.effort,
        permissionModeId: r.permissionMode || 'bypassPermissions',
        permissionModeLabel: claudePermissionLabel(r.permissionMode || 'bypassPermissions'),
        status,
        ...(hasRunningSubagents ? { hasRunningSubagents: true } : {}),
        ...(interrupted ? { interrupted: true, interruptReason: CLAUDE_INTERRUPTED_REASON } : {}),
        ...(pendingAutoResume ? { autoResumePending: true } : {}),
        needsInput,
        ...(pendingQuestion ? { pendingQuestion } : {}),
        ...(unread !== undefined ? { unread } : {}),
        lastViewedAt: lastFocusedAt,
        pinned: Boolean(localAnn.pinned),
        archived: false,
        createdAt: r.createdAt,
        // Sort strictly by the user's last sent message time (`latestUserFrameAt` / tail human user message),
        // NEVER by assistant replies, metadata-only appends, or `Date.now()` while running!
        updatedAt,
        isLiveDesktop,
      });
    }

    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private findRecord(nativeId: string): ClaudeDesktopRecord | null {
    const records = this.readDesktopSessionRecords();
    return records.find((r) => r.sessionId === nativeId || r.cliSessionId === nativeId) || null;
  }

  /**
   * Merges the real on-disk subagent metadata/transcripts (`<project>/<cliSessionId>/subagents/agent-*`)
   * with parsed tool-call entries: missing `finished` = still running, finished = completed, plus
   * type/description/preview and a read-only virtual sessionId so the drawer can open full subagent logs.
   */
  private enrichClaudeSubagents(
    rec: ClaudeDesktopRecord,
    transcriptPath: string | null,
    subagents: SubagentItem[]
  ): SubagentItem[] {
    const out = subagents.map((sa) => ({ ...sa }));
    if (!transcriptPath) return out;
    const subDir = path.join(path.dirname(transcriptPath), rec.cliSessionId, 'subagents');
    if (!fs.existsSync(subDir)) return out;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(subDir);
    } catch {
      return out;
    }
    const byTool = new Map<string, SubagentItem>();
    const byAgent = new Map<string, SubagentItem>();
    for (const sa of out) {
      byTool.set(sa.id, sa);
      if (sa.agentId) byAgent.set(sa.agentId, sa);
    }
    for (const file of entries) {
      if (!file.startsWith('agent-') || !file.endsWith('.meta.json')) continue;
      const agentId = file.slice('agent-'.length, -'.meta.json'.length);
      if (!agentId) continue;
      const metaPath = path.join(subDir, file);
      let meta: Record<string, unknown> = {};
      let metaMtime = 0;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
        metaMtime = fs.statSync(metaPath).mtimeMs;
      } catch {
        continue;
      }
      const toolUseId = typeof meta.toolUseId === 'string' ? meta.toolUseId : '';
      let sa = (toolUseId ? byTool.get(toolUseId) : undefined) || byAgent.get(agentId);
      const fromParser = Boolean(sa);
      const childPath = path.join(subDir, `agent-${agentId}.jsonl`);
      const childExists = fs.existsSync(childPath);
      let childMtimeMs = 0;
      if (childExists) {
        try {
          childMtimeMs = fs.statSync(childPath).mtimeMs;
        } catch {}
      }
      const tail = childExists ? readClaudeJsonlTailSnippet(childPath) : {};
      if (!sa) {
        if (!toolUseId && !childExists) continue;
        sa = {
          id: toolUseId || `cc-sub-${agentId}`,
          role: String(meta.description || meta.agentType || 'Subagent').trim(),
          typeName: typeof meta.agentType === 'string' ? meta.agentType : 'subagent',
          status: 'running',
          startedAt: metaMtime || undefined,
          updatedAt: metaMtime || undefined,
          agentId,
        };
        out.push(sa);
        byTool.set(sa.id, sa);
        byAgent.set(agentId, sa);
      }
      sa.agentId = agentId;
      if (typeof meta.description === 'string' && meta.description.trim()) sa.role = meta.description.trim();
      if (typeof meta.agentType === 'string' && meta.agentType) sa.typeName = meta.agentType;
      // Parser marks failed from task-notification / tool error; a meta.finished=true (or already completed parser state)
      // settles a running async agent to completed even before the transcript notification lands.
      // Foreground (sync) subagents never write `finished`: only treat one as running if the parser saw it running.
      if (sa.status !== 'failed') {
        const backgroundStale =
          meta.finished !== true &&
          meta.requestShape !== 'foreground' &&
          childExists &&
          Date.now() - childMtimeMs > 30 * 60_000;
        const metaSettled =
          meta.finished === true ||
          backgroundStale ||
          (meta.requestShape === 'foreground' && !(fromParser && sa.status === 'running'));
        sa.status = sa.status === 'completed' || metaSettled ? 'completed' : 'running';
      }
      if (!sa.preview && tail.preview) sa.preview = tail.preview;
      if (tail.lastTs && tail.lastTs > (sa.updatedAt || 0)) sa.updatedAt = tail.lastTs;
      if (!sa.updatedAt || metaMtime > sa.updatedAt) sa.updatedAt = metaMtime;
      if (!sa.startedAt) sa.startedAt = sa.updatedAt;
      if (childExists) {
        sa.sessionId = `claude:sub:${rec.cliSessionId}:${agentId}`;
        sa.canStop = false;
      }
    }
    return out;
  }

  /** Recover full initial assignment prompt from parent transcript when a child JSONL has no user line yet. */
  private findParentSubagentPrompt(
    parentTranscriptPath: string,
    meta: Record<string, unknown>,
    agentId: string
  ): string | undefined {
    try {
      const targetToolUseId = typeof meta.toolUseId === 'string' ? meta.toolUseId.trim() : '';
      const targetDesc = typeof meta.description === 'string' ? meta.description.trim() : '';
      const raw = fs.readFileSync(parentTranscriptPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      const descMatches: string[] = [];
      for (const line of lines) {
        if (!line || (!line.includes('"Agent"') && !line.includes('"Task"') && !line.includes(agentId))) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const msg = obj.message as { content?: unknown } | undefined;
          if (Array.isArray(msg?.content)) {
            for (const b of msg.content as Array<Record<string, unknown>>) {
              if (b?.type !== 'tool_use') continue;
              const name = String(b.name || '');
              if (name !== 'Agent' && name !== 'Task') continue;
              const inp = (b.input as Record<string, unknown>) || {};
              const prompt = typeof inp.prompt === 'string' ? inp.prompt.trim() : '';
              if (!prompt) continue;
              if (targetToolUseId && b.id === targetToolUseId) return prompt;
              if (!targetToolUseId && targetDesc) {
                const desc = typeof inp.description === 'string' ? inp.description.trim() : '';
                if (desc && desc === targetDesc) descMatches.push(prompt);
              }
            }
          }
          const tur = obj.toolUseResult as Record<string, unknown> | undefined;
          if (tur && tur.agentId === agentId && typeof tur.prompt === 'string' && tur.prompt.trim()) {
            return tur.prompt.trim();
          }
        } catch {}
      }
      // Only fall back to description match when it uniquely identifies a single Agent/Task spawn.
      return descMatches.length === 1 ? descMatches[0] : undefined;
    } catch {
      return undefined;
    }
  }

  /** Read-only detail view for a Claude background subagent (`claude:sub:<cliSessionId>:<agentId>`). */
  private async getSubagentSessionDetail(
    virtualNativeId: string,
    opts?: GetSessionDetailOptions
  ): Promise<SessionDetail> {
    const m = virtualNativeId.match(/^sub:([^:]+):([A-Za-z0-9_-]+)$/);
    if (!m) throw new Error(`找不到子 Agent 会话: ${virtualNativeId}`);
    const parentCli = m[1];
    const agentId = m[2];
    const transcriptPath = this.findTranscriptPath(parentCli);
    if (!transcriptPath) throw new Error(`找不到子 Agent 会话: ${virtualNativeId}`);
    const subDir = path.join(path.dirname(transcriptPath), parentCli, 'subagents');
    const metaPath = path.join(subDir, `agent-${agentId}.meta.json`);
    const childPath = path.join(subDir, `agent-${agentId}.jsonl`);
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    } catch {}
    if (!fs.existsSync(childPath)) throw new Error(`找不到子 Agent 会话记录: ${virtualNativeId}`);
    const rec = this.readDesktopSessionRecords().find(
      (r) => r.cliSessionId === parentCli || r.sessionId === parentCli
    );
    const st = fs.statSync(childPath);
    const cached = this.parsedCache.get(childPath);
    let parsed: ReturnType<typeof parseClaudeTranscriptJsonl>;
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      parsed = cached.parsed;
    } else {
      parsed = parseClaudeTranscriptJsonl(fs.readFileSync(childPath, 'utf8'));
      this.cacheParsedTranscript(childPath, st.mtimeMs, st.size, parsed);
    }
    let allMessages = parsed.messages;
    // Fallback when a newly-launched subagent transcript has not yet recorded its initial user prompt:
    // recover the full prompt from the parent transcript's matching Agent/Task tool_use (`meta.toolUseId`).
    if (!allMessages.some((msg) => msg.role === 'user')) {
      const parentPrompt = this.findParentSubagentPrompt(transcriptPath, meta, agentId);
      if (parentPrompt) {
        allMessages = [
          {
            id: `cc-sub-prompt-${agentId}`,
            role: 'user',
            content: parentPrompt,
            timestamp: allMessages[0]?.timestamp || st.birthtimeMs || st.mtimeMs || Date.now(),
          },
          ...allMessages,
        ];
      }
    }
    const totalMessages = allMessages.length;
    let sliceStart = 0;
    if (opts?.beforeIndex !== undefined && opts.beforeIndex >= 0 && opts.beforeIndex < totalMessages) {
      const limit = opts.limit && opts.limit > 0 ? opts.limit : 60;
      sliceStart = Math.max(0, opts.beforeIndex - limit);
      const messages = allMessages.slice(sliceStart, opts.beforeIndex);
      return this.buildVirtualSubagentDetail(virtualNativeId, parentCli, agentId, meta, parsed, messages, sliceStart, totalMessages, rec, st.mtimeMs);
    }
    // Mirror main-session semantics: an explicit positive limit slices the tail, `{}` returns everything.
    sliceStart =
      opts?.limit && opts.limit > 0 && totalMessages > opts.limit ? totalMessages - opts.limit : 0;
    const messages = allMessages.slice(sliceStart);
    return this.buildVirtualSubagentDetail(virtualNativeId, parentCli, agentId, meta, parsed, messages, sliceStart, totalMessages, rec, st.mtimeMs);
  }

  private buildVirtualSubagentDetail(
    virtualNativeId: string,
    parentCli: string,
    agentId: string,
    meta: Record<string, unknown>,
    parsed: ReturnType<typeof parseClaudeTranscriptJsonl>,
    messages: ChatMessage[],
    sliceStart: number,
    totalMessages: number,
    rec: ClaudeDesktopRecord | undefined,
    mtimeMs: number
  ): SessionDetail {
    const running = meta.finished !== true && parsed.tailEnded !== true;
    const firstTs = parsed.messages[0]?.timestamp;
    const lastTs = parsed.messages[parsed.messages.length - 1]?.timestamp;
    const createdAt = firstTs || mtimeMs || Date.now();
    const updatedAt = Math.max(lastTs || 0, mtimeMs || 0) || createdAt;
    const lastAssistant = [...parsed.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
    const modelId = typeof meta.model === 'string' ? meta.model : parsed.lastModel;
    const cwd = rec?.cwd || '';
    const title = String(meta.description || meta.agentType || `Subagent ${agentId}`).trim().slice(0, 90);
    const summary: SessionSummary = {
      id: `claude:${virtualNativeId}`,
      agent: 'claude',
      nativeId: virtualNativeId,
      title,
      preview: (lastAssistant?.content || '').trim().slice(0, 160),
      projectId: cwd || undefined,
      projectName: cwd ? basenameFromPath(cwd) || undefined : undefined,
      projectPath: cwd || undefined,
      modelId,
      modelLabel: modelId,
      status: running ? 'running' : 'idle',
      pinned: false,
      archived: false,
      createdAt,
      updatedAt,
      messageCount: totalMessages,
      isLiveDesktop: false,
    };
    return {
      summary,
      messages,
      totalMessages,
      hasMoreBefore: sliceStart > 0,
      oldestIndex: sliceStart,
      taskPlan: parsed.taskPlan,
      liveStatus: running
        ? deriveClaudeLiveStatus(parsed.messages[parsed.messages.length - 1])
        : undefined,
      capabilities: {
        canSendMessage: false,
        canSwitchModel: false,
        canCancelTurn: false,
        canAttachImages: false,
        note: '子 Agent 记录为只读视图，由桌面端主会话管理。',
      },
    };
  }

  async getSessionDetail(nativeId: string, opts?: GetSessionDetailOptions): Promise<SessionDetail> {
    if (nativeId.startsWith('sub:')) {
      return this.getSubagentSessionDetail(nativeId, opts);
    }
    const rec = this.findRecord(nativeId);
    if (!rec) {
      throw new Error(`找不到 Claude Desktop 会话: ${nativeId}`);
    }

    const transcriptPath = this.findTranscriptPath(rec.cliSessionId);
    const active = this.activeRuns.get(rec.sessionId);
    let fullMessages: ChatMessage[] = [];
    let contextWindow: ContextWindowInfo | undefined;
    let lastModel: string | undefined;
    let taskPlan: TaskPlanItem[] | undefined;
    let subagents: SubagentItem[] = [];
    let parsedBgTasks: BackgroundTaskItem[] = [];
    let parsedLimitAlert: LimitAlert | undefined;
    let parsedAiTitle: string | undefined;
    let parsedNeedsInput: NeedsInputInfo | undefined;
    let parsedPendingQuestion: PendingQuestion | undefined;
    let parsedNextStep: PendingQuestion | undefined;
    let parsedTailEnded = false;
    let transcriptMtimeMs = 0;
    let parsedTranscript: ReturnType<typeof parseClaudeTranscriptJsonl> | undefined;

    if (transcriptPath && fs.existsSync(transcriptPath)) {
      try {
        const st = fs.statSync(transcriptPath);
        transcriptMtimeMs = st.mtimeMs;
        const cached = this.parsedCache.get(transcriptPath);
        let parsed: ReturnType<typeof parseClaudeTranscriptJsonl>;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          parsed = cached.parsed;
        } else if (
          active &&
          cached &&
          st.size >= cached.size &&
          cached.size >= 4 * 1024 * 1024 &&
          Date.now() - cached.storedAt < 1800
        ) {
          // Large actively-streaming transcript: the live run state already carries the streaming text/steps,
          // so reuse the just-parsed JSONL for up to ~1.8s instead of synchronously reparsing 50-160MB on
          // every 450ms emit + 1.2s poll. Completion removes `active` and forces a fresh full parse.
          parsed = cached.parsed;
        } else {
          parsed = parseClaudeTranscriptJsonl(fs.readFileSync(transcriptPath, 'utf8'));
          this.cacheParsedTranscript(transcriptPath, st.mtimeMs, st.size, parsed);
        }
        parsedTranscript = parsed;
        fullMessages = mergeClaudeDesktopAsides([...parsed.messages], readClaudeDesktopAsides(rec.raw), {
          seenMessageUuids: parsed.asideMessageUuids,
          seenTexts: parsed.asideTexts,
          steerSourceMessageIds: parsed.steerSourceMessageIds,
        });
        contextWindow = parsed.contextWindow;
        lastModel = parsed.lastModel;
        taskPlan = parsed.taskPlan;
        subagents = parsed.subagents;
        parsedBgTasks = parsed.backgroundTasks || [];
        parsedLimitAlert = parsed.limitAlert;
        parsedAiTitle = parsed.aiTitle;
        this.rememberClaudeAiTitle(rec.cliSessionId, parsedAiTitle);
        parsedNeedsInput = parsed.needsInput;
        parsedPendingQuestion = parsed.pendingQuestion;
        parsedNextStep = parsed.nextStep;
        parsedTailEnded = Boolean(parsed.tailEnded);
      } catch {
        // Transcript vanished or is locked (scratch workspace cleaned, edit rewind racing a write):
        // degrade to the local record instead of failing the whole detail request.
        transcriptMtimeMs = 0;
      }
    }

    // Merge live streaming run cleanly WITHOUT EVER dropping JSONL-flushed messages or mid-turn steered user bubbles!
    let backgroundTasks: BackgroundTaskItem[] = parsedBgTasks;
    const mainTurnCompleted = Boolean(active && (active.turnCompleted || active.resultDeferred));
    if (active) {
      this.reconcileClaudeRunAsyncFromTranscript(rec, active, parsedTranscript);
      // Strictly use the live run's own taskPlan (never leak previous completed turn's TodoWrite!)
      taskPlan = active.taskPlan;
      if (active.subagents.size > 0) {
        const merged = new Map<string, SubagentItem>();
        for (const s of subagents) merged.set(s.id, s);
        for (const [k, v] of active.subagents.entries()) merged.set(k, v);
        subagents = Array.from(merged.values()).reverse();
      }
      const mergedBg = new Map<string, BackgroundTaskItem>(parsedBgTasks.map((t) => [t.id, t]));
      for (const [id, liveBg] of active.backgroundTasks) {
        const prev = mergedBg.get(id);
        mergedBg.set(id, {
          ...(prev || {}),
          ...liveBg,
          title: liveBg.title || prev?.title || 'Background task',
        });
      }
      backgroundTasks = Array.from(mergedBg.values());

      // Find which live user messages are NOT yet present in the JSONL tail after preSendMessageCount
      const postSendStart = Math.min(active.preSendMessageCount, fullMessages.length);
      const { missingUsers: rawMissingUsers, attachmentPatches } = matchClaudeLiveUserMessages(
        active.userMessages,
        fullMessages.slice(postSendStart)
      );
      const hasPersistedAssistant = fullMessages.some((m) => m.role === 'assistant');
      const missingUsers = rawMissingUsers.map((u) =>
        !u.steer && !u.editDisabledReason && !hasPersistedAssistant
          ? { ...u, editDisabledReason: 'Claude 桌面端不支持编辑首条消息' }
          : u
      );
      if (attachmentPatches.length > 0) {
        fullMessages = [...fullMessages];
        for (const patch of attachmentPatches) {
          const idx = postSendStart + patch.index;
          if (idx >= 0 && idx < fullMessages.length) {
            fullMessages[idx] = { ...fullMessages[idx], attachments: patch.attachments };
          }
        }
      }

      const lastMsg = fullMessages[fullMessages.length - 1];
      const hasNewLiveAssistant =
        Boolean(active.assistantMessage.content.trim()) ||
        (active.assistantMessage.steps?.length ?? 0) > 0 ||
        Boolean(active.assistantMessage.pending) ||
        Boolean(active.assistantMessage.error) ||
        Boolean(active.assistantMessage.limitAlert);

      if (missingUsers.length > 0) {
        // Keep ALL JSONL history intact, append un-flushed user message(s), then active tail assistant placeholder/stream
        const incomingSteer = missingUsers[0]?.steer === true;
        if (incomingSteer && fullMessages.length > 0 && fullMessages[fullMessages.length - 1]?.role === 'assistant') {
          // A steer / answered-question bubble not yet in JSONL cuts the preceding assistant segment:
          // it must not keep its end time or Worked-for duration while the turn is still running.
          const prevTail = fullMessages[fullMessages.length - 1];
          fullMessages = [
            ...fullMessages.slice(0, -1),
            { ...prevTail, turnFinal: false, turnComplete: false, durationMs: undefined },
          ];
        }
        fullMessages = [...fullMessages, ...missingUsers];
        if (hasNewLiveAssistant) {
          fullMessages.push({
            ...active.assistantMessage,
            turnComplete: mainTurnCompleted && !active.pendingNeedsInput,
          });
        }
      } else if (
        lastMsg &&
        lastMsg.role === 'assistant' &&
        lastMsg.turnFinal !== false &&
        fullMessages.length > active.preSendMessageCount
      ) {
        // JSONL already has the user message(s) AND an assistant entry for the current turn: merge richer live stream onto ONLY that tail entry
        const liveSteps = active.assistantMessage.steps || [];
        const diskSteps = lastMsg.steps || [];
        const liveHasMore =
          active.assistantMessage.content.length >= lastMsg.content.length &&
          liveSteps.length >= diskSteps.length;
        fullMessages[fullMessages.length - 1] = {
          ...lastMsg,
          content: liveHasMore ? active.assistantMessage.content : lastMsg.content,
          steps: liveSteps.length >= diskSteps.length ? liveSteps : diskSteps,
          segments: liveHasMore
            ? active.assistantMessage.segments || lastMsg.segments
            : lastMsg.segments || active.assistantMessage.segments,
          pending: !mainTurnCompleted && active.assistantMessage.pending,
          error: active.assistantMessage.error || lastMsg.error,
          limitAlert: active.assistantMessage.limitAlert || lastMsg.limitAlert,
          turnStartedAt: lastMsg.turnStartedAt || active.assistantMessage.turnStartedAt,
          ...((active.assistantMessage.autoResumed || lastMsg.autoResumed) ? { autoResumed: true } : {}),
          turnFinal: true,
          ...(mainTurnCompleted ? {} : { durationMs: undefined }),
          turnComplete: mainTurnCompleted && !active.pendingNeedsInput,
        };
        // A live tail after a pre-steer JSONL tail belongs to a new segment, not the pre-steer bubble.
      } else if (hasNewLiveAssistant) {
        fullMessages = [
          ...fullMessages,
          { ...active.assistantMessage, turnComplete: mainTurnCompleted && !active.pendingNeedsInput },
        ];
      }
    }

    if (subagents.length > 0) {
      subagents = this.enrichClaudeSubagents(rec, transcriptPath, subagents);
    }

    const settings = this.readClaudeSettings();
    // Dynamically resolve Desktop-synced Auto-compact Context Window (e.g. Auto 400K on 1M models, or live get_context_usage RPC!)
    if (contextWindow) {
      const policy = readClaudeAutoCompactPolicy(rec.cwd);
      const spec = resolveClaudeContextWindowSpec({
        transcriptModel: lastModel,
        recordModel: rec.model,
        settingsModel: settings.activeModel,
        usedInputTokens: contextWindow.inputTokens || contextWindow.usedTokens,
        policy,
        liveOverride: this.liveContextOverrides.get(rec.sessionId),
      });
      contextWindow = {
        ...contextWindow,
        maxTokens: spec.maxTokens,
        modelMaxTokens: spec.modelMaxTokens,
        autoCompactThreshold: spec.autoCompactThreshold,
        autoCompactLabel: spec.autoCompactLabel,
      };
    }

    const liveInfoNow = this.getLiveDesktopSessions().get(rec.cliSessionId);
    const liveDesktopNow = Boolean(liveInfoNow);
    const desktopBusyNow = liveInfoNow?.status === 'busy';
    const pendingAutoResume = !active && this.hasPendingRunMarker(rec.sessionId);
    const lastMergedMsg = fullMessages[fullMessages.length - 1];
    const rawOutcome = this.readRunOutcomes()[rec.sessionId];
    const outcome =
      rawOutcome && rawOutcome.cliSessionId === rec.cliSessionId && Date.now() - rawOutcome.at < 3 * 24 * 3600 * 1000
        ? rawOutcome
        : undefined;
    const latestRealUserTs = fullMessages.reduce(
      (mx, m) => (m.role === 'user' && !m.steer && m.timestamp > mx ? m.timestamp : mx),
      0
    );
    const outcomeMatchesLatestTurn = Boolean(outcome && latestRealUserTs <= outcome.at + 5000);
    const cancelledByUserOutcome = Boolean(outcome && outcome.kind === 'cancelled' && outcomeMatchesLatestTurn);
    // Only a busy desktop process (or pending input / silent auto-resume) suppresses interruption detection;
    // an idle desktop claude.exe kept alive by Claude Desktop must not mask a dead bridge-hosted turn.
    // A user-initiated Stop is never reported as an interruption.
    const interrupted = cancelledByUserOutcome
      ? false
      : computeClaudeInterrupted({
          hasActiveRun: Boolean(active),
          parsedNeedsInput: Boolean(parsedNeedsInput),
          desktopStatus: liveInfoNow?.status,
          pendingDesktopPerm: Boolean(this.extractPendingDesktopApproval(rec.raw)),
          pendingAutoResume,
          hasLastMessage: Boolean(lastMergedMsg),
          hasLimitAlert: Boolean(lastMergedMsg?.limitAlert),
          parsedTailEnded,
          transcriptMtimeMs,
        });
    // Attach a persisted outcome (abnormal result / API error / child crash) when the transcript itself
    // could not record it, so the reason survives after the live run object is gone. Never decorate a
    // currently live/auto-resuming placeholder, and copy messages first so parsedCache stays unmutated.
    if (outcome && outcome.kind !== 'cancelled' && outcomeMatchesLatestTurn && !active && !pendingAutoResume) {
      fullMessages = fullMessages.map((m) => ({ ...m }));
      applyClaudeRunOutcomeToMessages(fullMessages, outcome);
    }
    const interruptReason =
      [...fullMessages].reverse().find((m) => m.role === 'assistant' && m.interrupted)?.interruptReason ||
      (outcome && outcome.kind !== 'cancelled' && outcomeMatchesLatestTurn ? outcome.reason : undefined) ||
      CLAUDE_INTERRUPTED_REASON;

    const totalMessages = fullMessages.length;
    let sliceStart = 0;
    let sliceEnd = totalMessages;
    if (opts?.beforeIndex !== undefined && opts.beforeIndex >= 0 && opts.beforeIndex < totalMessages) {
      sliceEnd = opts.beforeIndex;
      const limit = opts.limit && opts.limit > 0 ? opts.limit : 120;
      sliceStart = Math.max(0, sliceEnd - limit);
    } else if (opts?.limit && opts.limit > 0 && totalMessages > opts.limit) {
      sliceStart = totalMessages - opts.limit;
    }
    const messages = fullMessages.slice(sliceStart, sliceEnd);

    const prefixed = `claude:${rec.sessionId}`;
    const localAnn = getLocalAnnotation(prefixed);
    const isLive = liveDesktopNow;
    const pendingDesktopPerm = this.extractPendingDesktopApproval(rec.raw);
    let status: RunStatus = 'idle';
    let needsInput: NeedsInputInfo | undefined;
    let pendingQuestion: PendingQuestion | undefined;
    if (active) {
      if (active.pendingNeedsInput) {
        status = 'waiting';
        needsInput = active.pendingNeedsInput;
        // A bridge-managed run may see the AskUserQuestion tool_use in stream-json a beat before the
        // `can_use_tool` control_request arrives: never fall back to the transcript's read-only card in between.
        pendingQuestion = active.pendingQuestion;
      } else if (!mainTurnCompleted) {
        status = 'running';
      }
    } else if (pendingDesktopPerm) {
      status = 'waiting';
      needsInput = pendingDesktopPerm;
    } else if (parsedNeedsInput) {
      status = 'waiting';
      needsInput = parsedNeedsInput;
      pendingQuestion = parsedPendingQuestion;
    } else if (desktopBusyNow) {
      status = 'running';
    } else if (
      isLive &&
      liveInfoNow?.status === 'unknown' &&
      !parsedTailEnded &&
      transcriptMtimeMs > 0 &&
      Date.now() - transcriptMtimeMs < 120_000
    ) {
      status = 'running';
    }
    if (!pendingQuestion && status === 'idle' && parsedNextStep) {
      pendingQuestion = parsedNextStep;
    }
    if (status === 'idle' && pendingAutoResume) status = 'running';
    const effectiveModel = rec.model || settings.activeModel || lastModel;
    const storedLimit = this.lastLimitAlerts.get(rec.sessionId);
    const freshStoredLimit =
      storedLimit &&
      Date.now() - storedLimit.at < 30 * 60_000 &&
      (!lastMergedMsg || lastMergedMsg.timestamp <= storedLimit.at + 5000)
        ? storedLimit.alert
        : undefined;
    const activeLimitAlert = active?.assistantMessage.limitAlert || freshStoredLimit || parsedLimitAlert;
    if (activeLimitAlert && messages.length > 0) {
      const tailIdx = messages.length - 1;
      const tail = messages[tailIdx];
      if (tail.role === 'assistant' && !tail.limitAlert) {
        // Replace instead of mutating: message objects can be shared with parsedCache across calls.
        messages[tailIdx] = { ...tail, limitAlert: activeLimitAlert };
      }
    }

    const effectiveTitle = resolveClaudeSessionTitle({
      recTitle: rec.title,
      raw: rec.raw,
      aiTitle: parsedAiTitle,
      localTitle: localAnn.title,
      cwd: rec.cwd,
    });
    const lastFocusedAt = Number(rec.raw.lastFocusedAt || 0) || undefined;
    const lastUserMessageTs = fullMessages.reduce(
      (mx, m) => (m.role === 'user' && m.timestamp > mx ? m.timestamp : mx),
      0
    );
    // A mid-turn steer does not restart the turn clock for desktop-typed asides; bridge-sent frames are
    // persisted by claude.exe as regular user records with a new turnIndex, so the newest user frame is
    // the settled anchor for the live Worked-for segment too.
    let activeTurnPromptTs = 0;
    if (active) {
      for (let i = active.userMessages.length - 1; i >= 0; i--) {
        if (active.userMessages[i].timestamp > 0) {
          activeTurnPromptTs = active.userMessages[i].timestamp;
          break;
        }
      }
    }
    const lastTurnAssistant = [...fullMessages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.turnFinal !== false);
    const lastRealUserPromptTs = fullMessages.reduce(
      (mx, m) => (m.role === 'user' && !m.steer && m.timestamp > mx ? m.timestamp : mx),
      0
    );
    const lastMessageTs = fullMessages.reduce((mx, m) => (m.timestamp > mx ? m.timestamp : mx), 0);
    const updatedAt =
      Math.max(
        lastUserMessageTs,
        Number(rec.raw.latestUserFrameAt || 0) || 0,
        active?.lastUserSentAt || 0
      ) || rec.createdAt;
    const unread = claudeUnreadFromFocus(
      lastFocusedAt,
      Math.max(
        Number(rec.raw.lastActivityAt || 0),
        Number(rec.raw.workedElsewhereAt || 0),
        lastMessageTs,
        updatedAt
      )
    );

    const summary: SessionSummary = {
      id: prefixed,
      agent: 'claude',
      nativeId: rec.sessionId,
      title: effectiveTitle,
      preview: '',
      projectId: rec.cwd || undefined,
      projectName:
        isScratchWorkspaceCwd(rec.cwd) || isLegacyNoProjectFolder(rec.cwd)
          ? CLAUDE_NO_FOLDER_NAME
          : basenameFromPath(rec.cwd) || undefined,
      projectPath: rec.cwd || undefined,
      modelId: effectiveModel,
      modelLabel: effectiveModel,
      effort: rec.effort || settings.effort,
      permissionModeId: rec.permissionMode || this.preferredNewPermissionMode || 'bypassPermissions',
      permissionModeLabel: claudePermissionLabel(rec.permissionMode || this.preferredNewPermissionMode || 'bypassPermissions'),
      status,
      ...(interrupted ? { interrupted: true, interruptReason } : {}),
      ...(pendingAutoResume ? { autoResumePending: true } : {}),
      needsInput,
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(unread !== undefined ? { unread } : {}),
      lastViewedAt: lastFocusedAt,
      pinned: Boolean(localAnn.pinned),
      archived: Boolean(rec.isArchived || localAnn.archived),
      createdAt: rec.createdAt,
      updatedAt,
      messageCount: totalMessages,
      isLiveDesktop: isLive,
      limitAlert: activeLimitAlert,
    };

    const hasRunningSubagents =
      subagents.some((sa) => sa.status === 'running') ||
      backgroundTasks.some((bg) => bg.status === 'running');
    if (hasRunningSubagents) {
      // Background work that outlived the main turn stays visible (capsule / Home indicator), but the
      // reply itself is already finished: keep status idle so no Thinking / Writing response placeholder spins.
      summary.hasRunningSubagents = true;
    }
    const effectiveStatus = summary.status;
    const liveStatusSource = active?.assistantMessage || (lastMergedMsg?.role === 'assistant' ? lastMergedMsg : undefined);
    const liveStatus =
      effectiveStatus === 'waiting'
        ? needsInput?.title || 'Waiting for your input...'
        : effectiveStatus === 'running'
          ? deriveClaudeLiveStatus(liveStatusSource)
          : undefined;

    const outputFiles = collectSessionOutputFiles({
      agent: 'claude',
      nativeId: rec.sessionId,
      messages: fullMessages,
      projectPath: rec.cwd,
    });

    return {
      summary,
      messages,
      totalMessages,
      hasMoreBefore: sliceStart > 0,
      oldestIndex: sliceStart,
      contextWindow,
      taskPlan,
      liveStatus,
      activeTurnStartedAt:
        effectiveStatus === 'running' || effectiveStatus === 'waiting'
          ? active?.assistantMessage.turnStartedAt ||
            activeTurnPromptTs ||
            // Desktop self-run turn: anchor on the latest non-steer user prompt (or the last completed
            // turn's start). Never derive it from steer/queued_command frames or latestUserFrameAt, which
            // desktop steers also update and which keep the original turn clock in the settled transcript.
            Math.max(lastTurnAssistant?.turnStartedAt || 0, lastRealUserPromptTs || 0) ||
            messages[messages.length - 1]?.timestamp
          : undefined,
      subagents: subagents.length > 0 ? subagents : undefined,
      backgroundTasks: backgroundTasks.length > 0 ? backgroundTasks : undefined,
      limitAlert: activeLimitAlert,
      needsInput,
      ...(pendingQuestion ? { pendingQuestion } : {}),
      outputFiles: outputFiles.length > 0 ? outputFiles : undefined,
      capabilities: {
        canSendMessage: true,
        canSwitchModel: true,
        canCancelTurn: true,
        canAttachImages: true,
        note: isLive
          ? '该会话在桌面端已打开：手机发送会写入真实对话记录，桌面端切换或刷新标签页即可看到完整对话。'
          : undefined,
      },
    };
  }

  private updateDesktopMetadata(rec: ClaudeDesktopRecord, patch: Record<string, unknown>): boolean {
    // Windows can transiently lock the desktop record while Claude Desktop rewrites it; a fixed `.tmp`
    // sibling can also collide with the desktop's own atomic write. Use a unique temp file and retry.
    for (let attempt = 0; attempt < 3; attempt++) {
      const tmp = `${rec.filePath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
      try {
        // Re-read current disk JSON first so concurrent desktop/mobile renames or archives are never clobbered by stale rec.raw!
        let latestRaw: Record<string, unknown> = rec.raw;
        if (fs.existsSync(rec.filePath)) {
          try {
            latestRaw = JSON.parse(fs.readFileSync(rec.filePath, 'utf8')) as Record<string, unknown>;
          } catch {}
        }
        const nextPatch = { ...patch };
        if (nextPatch.__incrementCompletedTurns) {
          delete nextPatch.__incrementCompletedTurns;
          nextPatch.completedTurns = Number(latestRaw.completedTurns || 0) + 1;
        }
        const updated = { ...latestRaw, ...nextPatch };
        rec.raw = updated;
        fs.writeFileSync(tmp, JSON.stringify(updated), 'utf8');
        fs.renameSync(tmp, rec.filePath);
        // Invalidate the directory-level TTL cache immediately after local metadata writes (rename/markRead/etc).
        this.desktopRecordsCache = null;
        return true;
      } catch {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
    bridgeLog('claude', `metadata-write-failed session=${rec.sessionId}`);
    return false;
  }

  private applyClaudeAutoTitle(rec: ClaudeDesktopRecord, genTitle: string): boolean {
    // Single synchronous read-guard-write so a desktop/mobile rename cannot slip between the
    // guard check and the write (updateDesktopMetadata would re-read and overwrite it).
    let latestRaw: Record<string, unknown>;
    try {
      // If the session file vanished or is unreadable/mid-write, bail instead of falling back
      // to rec.raw: writing that could resurrect a deleted session or clobber newer desktop data.
      if (!fs.existsSync(rec.filePath)) return false;
      const parsed = JSON.parse(fs.readFileSync(rec.filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      latestRaw = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
    const localTitle = getLocalAnnotation(`claude:${rec.sessionId}`).title?.trim();
    if (localTitle) {
      if (latestRaw.autoTitlePending !== false) this.updateDesktopMetadata(rec, { autoTitlePending: false });
      return false;
    }
    if (latestRaw.titleSource === 'user') {
      if (latestRaw.autoTitlePending !== false) this.updateDesktopMetadata(rec, { autoTitlePending: false });
      return false;
    }
    const diskTitle = String(latestRaw.title || '').trim();
    const recTitle = String(rec.title || '').trim();
    // Bridge-created sessions carry titleSource:'auto' + titleSetAtMs from creation (placeholder
    // title while autoTitlePending === true), so that marker only means "desktop already titled"
    // once pending is not explicitly true. A title that changed on disk mid-generation is always
    // treated as desktop-authored.
    const pendingAutoTitle = latestRaw.autoTitlePending === true;
    const desktopAlreadyTitled =
      latestRaw.autoTitlePending === false ||
      (!pendingAutoTitle && latestRaw.titleSource === 'auto' && latestRaw.titleSetAtMs !== undefined) ||
      (diskTitle.length > 0 && diskTitle !== recTitle);
    if (desktopAlreadyTitled) {
      if (latestRaw.autoTitlePending === true) this.updateDesktopMetadata(rec, { autoTitlePending: false });
      return false;
    }
    const updated: Record<string, unknown> = {
      ...latestRaw,
      title: genTitle,
      titleSource: 'auto',
      titleSetAtMs: Date.now(),
      autoTitlePending: false,
    };
    const tmp = `${rec.filePath}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(updated), 'utf8');
      fs.renameSync(tmp, rec.filePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      console.warn('[claude] auto title write failed:', err instanceof Error ? err.message : String(err));
      return false;
    }
    rec.raw = updated;
    rec.title = genTitle;
    this.events?.onSnapshotDirty();
    this.getSessionDetail(rec.sessionId, { limit: 60 })
      .then((d) => this.events?.onSessionUpdated(d))
      .catch(() => {});
    return true;
  }

  private spawnClaudeTurn(
    rec: ClaudeDesktopRecord,
    promptText: string,
    mode: 'resume' | 'new',
    modelId?: string,
    effort?: string,
    permissionMode?: string,
    opts?: {
      autoResumeCount?: number;
      forkFrom?: { cliSessionId: string; forkPoint: string };
      preSendMessageCount?: number;
      attachments?: ChatMessage['attachments'];
    }
  ): ActiveRun {
    const exe = this.findClaudeExe();
    if (!exe) throw new Error('未找到 Claude Desktop 内置 claude.exe');

    const cwd = rec.cwd && fs.existsSync(rec.cwd) ? rec.cwd : os.homedir();
    const rawPerm = permissionMode || rec.permissionMode || this.preferredNewPermissionMode || 'bypassPermissions';
    const effectivePerm =
      rawPerm === 'default' || Object.prototype.hasOwnProperty.call(CLAUDE_PERMISSION_META, rawPerm)
        ? rawPerm
        : 'bypassPermissions';
    // Persistent bidirectional NDJSON protocol matching Claude Desktop 3p (supports mid-turn steering + get_context_usage RPC!)
    const args = [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-mode',
      effectivePerm,
      ...(effectivePerm === 'bypassPermissions'
        ? ['--allow-dangerously-skip-permissions', '--permission-prompt-tool=stdio']
        : []),
      '--setting-sources',
      'user,project,local',
    ];

    if (mode === 'resume' && opts?.forkFrom) {
      args.push(
        '--resume',
        opts.forkFrom.cliSessionId,
        '--resume-session-at',
        opts.forkFrom.forkPoint,
        '--fork-session',
        '--session-id',
        rec.cliSessionId
      );
    } else if (mode === 'resume') {
      args.push('--resume', rec.cliSessionId);
    } else {
      args.push('--session-id', rec.cliSessionId);
    }
    const upstreamState = this.readDesktopUpstreamState();
    const { upstream, officialSelected } = upstreamState;
    const upstreamSig = claudeUpstreamSignature(upstreamState);
    // Claude CLI talks to the upstream directly (bypassing CC Switch's local proxy), so translate
    // Claude catalog/alias ids (e.g. claude-opus-5-6) to the real routed model (e.g. kimi-k3.1-pro[1M]).
    const cliModel = resolveClaudeUpstreamModelId(modelId, upstream, { officialSelected });
    if (cliModel && !cliModel.startsWith('-') && !/[\r\n\0]/.test(cliModel)) args.push('--model', cliModel);
    if (effort && /^(low|medium|high|max|xhigh|minimal)$/i.test(effort)) args.push('--effort', effort);

    const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
    let tempSettingsFile: string | null = null;
    if (upstream) {
      // Write temporary override settings file (instead of passing auth token on CLI argv) and remove on process exit
      const upstreamEnv = buildClaudeUpstreamEnv(upstream, cliModel);
      const overrideSettings = { env: upstreamEnv };
      const cfgDir = CLAUDE_TEMP_SETTINGS_DIR;
      fs.mkdirSync(cfgDir, { recursive: true });
      tempSettingsFile = path.join(cfgDir, `cfg-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tempSettingsFile, JSON.stringify(overrideSettings), { encoding: 'utf8', mode: 0o600 });
      this.activeTempSettings.add(tempSettingsFile);
      args.push('--settings', tempSettingsFile);
      Object.assign(spawnEnv, upstreamEnv);
      if (upstream.apiKeyField === 'ANTHROPIC_API_KEY') delete spawnEnv.ANTHROPIC_AUTH_TOKEN;
      else delete spawnEnv.ANTHROPIC_API_KEY;
    } else if (officialSelected) {
      // Explicit Official Claude Desktop: strip any third-party CLI env from ~/.claude/settings.json.
      const cleanEnv = buildClaudeOfficialCleanEnv();
      const cfgDir = CLAUDE_TEMP_SETTINGS_DIR;
      fs.mkdirSync(cfgDir, { recursive: true });
      tempSettingsFile = path.join(cfgDir, `cfg-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tempSettingsFile, JSON.stringify({ env: cleanEnv }), { encoding: 'utf8', mode: 0o600 });
      this.activeTempSettings.add(tempSettingsFile);
      args.push('--settings', tempSettingsFile);
      for (const key of Object.keys(cleanEnv)) delete spawnEnv[key];
    }

    const cleanupTempSettings = () => {
      if (tempSettingsFile) {
        try {
          fs.unlinkSync(tempSettingsFile);
        } catch {}
        this.activeTempSettings.delete(tempSettingsFile);
        tempSettingsFile = null;
      }
    };

    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
    });

    const existingTranscript = opts?.forkFrom ? null : this.findTranscriptPath(rec.cliSessionId);
    if (mode === 'resume' && !opts?.forkFrom && existingTranscript && fs.existsSync(existingTranscript)) {
      const dangling = detectClaudeDanglingTurnFile(existingTranscript);
      if (dangling.dangling) {
        bridgeLog(
          'claude',
          `dangling-before-resume session=${rec.sessionId} kind=${dangling.kind} at=${dangling.at ?? '?'} autoResume=${opts?.autoResumeCount || 0}`
        );
      }
    }
    let preSendMessageCount = typeof opts?.preSendMessageCount === 'number' ? opts.preSendMessageCount : 0;
    if (typeof opts?.preSendMessageCount !== 'number' && existingTranscript && fs.existsSync(existingTranscript)) {
      try {
        // Reuse/populate the parsed cache so the immediately following emitUpdate doesn't re-read a huge transcript.
        preSendMessageCount = this.getParsedTranscript(rec.cliSessionId)?.parsed.messages.length ?? 0;
      } catch {
        preSendMessageCount = 0;
      }
    }

    const now = Date.now();
    this.lastLimitAlerts.delete(rec.sessionId);
    const initialUuid = crypto.randomUUID();
    const isAutoResumePrompt = isAutoResumePromptText(promptText);
    const liveAttachments = opts?.attachments && opts.attachments.length > 0 ? opts.attachments : undefined;
    const liveDisplayPrompt = liveAttachments ? normalizeUploadedMediaDisplayText(promptText) : promptText;
    const needsAutoTitle = needsClaudeAutoTitle(rec.raw, rec.title, mode);
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    let exitedResolved = false;
    const markExited = () => {
      if (exitedResolved) return;
      exitedResolved = true;
      resolveExited();
    };
    const run: ActiveRun = {
      child,
      cliSessionId: rec.cliSessionId,
      preSendMessageCount,
      modelId: modelId || rec.model,
      effort: effort || rec.effort,
      upstreamSig,
      subagents: new Map(),
      asyncSubagents: new Set(),
      backgroundTasks: new Map(),
      unackedUserUuids: new Set([initialUuid]),
      lastUserSentAt: now,
      turnPromptTs: now,
      lastStdoutAt: now,
      turnCompleted: false,
      resultDeferred: false,
      closing: false,
      forkPending: Boolean(opts?.forkFrom),
      exited,
      markExited,
      closeTimer: null,
      forceKillTimer: null,
      watchdogTimer: null,
      contextRequested: false,
      contextDone: false,
      needsTitle: needsAutoTitle,
      titleRequested: false,
      titleDone: false,
      firstPrompt: isAutoResumePrompt
        ? rec.title || ''
        : liveDisplayPrompt || (liveAttachments ? CLAUDE_IMAGE_ONLY_PROMPT : promptText),
      pendingControlRequests: new Map(),
      userMessages: isAutoResumePrompt
        ? []
        : [
            {
              id: initialUuid,
              role: 'user',
              content: liveDisplayPrompt,
              timestamp: now,
              attachments: liveAttachments,
            },
          ],
      assistantMessage: {
        id: `cc-live-a-${now}`,
        role: 'assistant',
        content: '',
        timestamp: now,
        turnStartedAt: now,
        modelId: modelId || rec.model,
        modelLabel: modelId || rec.model,
        steps: [],
        segments: [],
        pending: true,
        ...(isAutoResumePrompt ? { autoResumed: true } : {}),
      },
    };
    this.activeRuns.set(rec.sessionId, run);
    this.updateRunMarker(rec.sessionId, {
      nativeId: rec.sessionId,
      cliSessionId: rec.cliSessionId,
      mode,
      startedAt: now,
      completed: false,
      autoResumeCount: opts?.autoResumeCount || 0,
      busyRetryCount: 0,
    });
    bridgeLog(
      'claude',
      `spawn session=${rec.sessionId} pid=${child.pid ?? '?'} mode=${mode} model=${modelId || rec.model || '-'} effort=${effort || rec.effort || '-'} resumeCount=${opts?.autoResumeCount || 0} promptLen=${promptText.length}`
    );

    const finalizeChildGracefully = (reason = 'graceful') => {
      if (run.closeTimer) {
        clearTimeout(run.closeTimer);
        run.closeTimer = null;
      }
      run.closing = true;
      bridgeLog('claude', `close-stdin session=${rec.sessionId} pid=${child.pid ?? '?'} reason=${reason}`);
      try {
        child.stdin?.end();
      } catch {}
      if (!run.forceKillTimer) {
        run.forceKillTimer = setTimeout(() => {
          if (this.activeRuns.get(rec.sessionId) === run) {
            bridgeLog('claude', `force-kill session=${rec.sessionId} pid=${child.pid ?? '?'} reason=${reason}`);
            try {
              child.kill();
            } catch {}
          }
        }, 6000);
      }
    };

    const maybeFinishShutdownNow = () => {
      if (!run.turnCompleted || run.unackedUserUuids.size > 0) return;
      if (run.contextDone && (!run.titleRequested || run.titleDone)) {
        finalizeChildGracefully();
      }
    };

    const settleRunPlan = () => {
      if (!run.taskPlan || run.taskPlan.length === 0) return;
      run.taskPlan = run.taskPlan.map((it) =>
        it.status === 'pending' || it.status === 'in_progress' ? { ...it, status: 'done' } : it
      );
    };

    const hasOutlivingAsyncWork = (): boolean =>
      Array.from(run.subagents.values()).some((sa) => sa.status === 'running') ||
      Array.from(run.backgroundTasks.values()).some((bg) => bg.status === 'running');

    const markLiveTurnActive = () => {
      if (markClaudeRunActive(run)) this.events?.onSnapshotDirty();
    };

    // Ask Claude Desktop's native title generator as soon as the first turn actually starts streaming
    // (desktop names new sessions within ~1s; waiting for turn end left long first turns on the raw
    // fallback title for many minutes). completeTurn keeps calling this as a retry/fallback.
    const requestClaudeTitle = (reason: 'early' | 'complete') => {
      if (!run.needsTitle || run.titleRequested || !child.stdin?.writable) return;
      if (reason === 'early' && run.titleEarlyFailed) return;
      run.titleRequested = true;
      run.titleDone = false;
      const tid = `title-${reason}-${Date.now()}`;
      run.titleReqId = tid;
      try {
        child.stdin.write(
          `${JSON.stringify({
            type: 'control_request',
            request_id: tid,
            request: {
              subtype: 'generate_session_title',
              description: run.firstPrompt.slice(0, 800),
              persist: true,
            },
          })}\n`
        );
      } catch {
        run.titleRequested = false;
        run.titleDone = true;
        run.titleReqId = undefined;
      }
    };

    const completeTurn = (nowTs: number, reason = 'result') => {
      bridgeLog('claude', `complete session=${rec.sessionId} pid=${child.pid ?? '?'} reason=${reason} hasReply=${Boolean(run.assistantMessage.content.trim())} steps=${run.assistantMessage.steps?.length ?? 0}`);
      this.reconcileClaudeRunAsyncFromTranscript(rec, run);
      // Old outcomes are cleared by the caller for a successful result only — clearing unconditionally
      // here wiped the error/interrupted outcome that the same result event had just recorded.
      if (hasOutlivingAsyncWork()) {
        // Async subagents / background commands outlive the main result: keep claude.exe alive until they settle.
        run.turnCompleted = false;
        run.resultDeferred = true;
        if (!run.resultDeferredAt) run.resultDeferredAt = nowTs;
        run.unackedUserUuids.clear();
        if (run.closeTimer) {
          clearTimeout(run.closeTimer);
          run.closeTimer = null;
        }
        this.updateRunMarker(rec.sessionId, { completed: false });
        this.events?.onSnapshotDirty();
        return;
      }
      run.unackedUserUuids.clear();
      run.turnCompleted = true;
      run.resultDeferred = false;
      run.resultDeferredAt = undefined;
      settleRunPlan();
      this.updateRunMarker(rec.sessionId, { completed: true });
      if (!run.contextRequested && child.stdin?.writable) {
        run.contextRequested = true;
        try {
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_request',
              request_id: `ctx-${nowTs}`,
              request: { subtype: 'get_context_usage' },
            })}\n`
          );
        } catch {
          run.contextDone = true;
        }
      } else if (!run.contextRequested) {
        run.contextDone = true;
      }
      // Trigger Claude Desktop's native AI title generation on first turn (fallback if early trigger missed).
      requestClaudeTitle('complete');
      if (run.closeTimer) clearTimeout(run.closeTimer);
      const waitMs = run.titleRequested && !run.titleDone ? 4500 : 1200;
      run.closeTimer = setTimeout(() => {
        if (run.turnCompleted && run.unackedUserUuids.size === 0) {
          finalizeChildGracefully(reason);
        }
      }, waitMs);
      this.events?.onSnapshotDirty();
    };

    // Watchdog: prevents Claude sessions from EVER staying stuck in 'running' if stdout stalled after JSONL end_turn!
    // Never treats a stale-mtime heuristic or an open tool/async subagent as turn completion.
    run.watchdogTimer = setInterval(() => {
      if (this.activeRuns.get(rec.sessionId) !== run) {
        if (run.watchdogTimer) clearInterval(run.watchdogTimer);
        return;
      }
      if (run.turnCompleted) return;
      if (run.closing) return;
      if (run.resultDeferred) {
        if (this.reconcileClaudeRunAsyncFromTranscript(rec, run)) {
          emitUpdate(true);
          this.events?.onSnapshotDirty();
        }
        const nowTs = Date.now();
        if (
          isClaudeDeferredWatchdogStale({
            resultDeferredAt: run.resultDeferredAt,
            lastStdoutAt: run.lastStdoutAt,
            asyncDoneAt: run.asyncDoneAt,
            lastUserSentAt: run.lastUserSentAt,
            now: nowTs,
          })
        ) {
          // Safety valve: an async subagent/task that never reports completion must not pin the session to running forever.
          for (const sa of run.subagents.values()) if (sa.status === 'running') sa.status = 'completed';
          for (const bg of run.backgroundTasks.values()) if (bg.status === 'running') bg.status = 'completed';
          run.asyncSubagents?.clear();
          run.unackedUserUuids.clear();
          run.resultDeferred = false;
          run.resultDeferredAt = undefined;
          const tp = this.findTranscriptPath(rec.cliSessionId);
          const probe = tp ? probeClaudeTranscriptTail(tp) : null;
          const dangling = tp ? detectClaudeDanglingTurnFile(tp) : { dangling: false };
          const hasOpenWork = Boolean(probe && (probe.openWork || !probe.endedCleanly)) || dangling.dangling;
          if (hasOpenWork) {
            // The transcript still has unfinished/dangling work: treat this like an unexpected interruption
            // and let the close handler auto-resume silently instead of marking a completed turn.
            const reason = CLAUDE_INTERRUPTED_REASON;
            run.turnCompleted = false;
            run.assistantMessage.interrupted = true;
            run.assistantMessage.interruptReason = reason;
            this.recordRunOutcome(rec.sessionId, {
              sessionId: rec.sessionId,
              cliSessionId: rec.cliSessionId,
              at: nowTs,
              afterUserTs: run.turnPromptTs,
              kind: 'interrupted',
              reason,
            });
            this.updateRunMarker(rec.sessionId, { completed: false });
            this.events?.onSnapshotDirty();
            emitUpdate(true);
            finalizeChildGracefully('deferred-30min-interrupted');
            return;
          }
          completeTurn(nowTs, 'watchdog:deferred-30min');
          return;
        }
      }
      if ((run.asyncSubagents?.size ?? 0) > 0 || hasOutlivingAsyncWork()) return;
      if (run.resultDeferred) {
        // Main result already arrived; async work settled but no follow-up stdout yet -> finish after a quiet grace.
        // Never close while a newer user turn is unacked, a live non-thinking tool step is running, or the transcript has open work.
        if (run.unackedUserUuids.size > 0) return;
        if ((run.assistantMessage.steps || []).some((s) => s.status === 'running' && s.kind !== 'thinking')) return;
        const tp = this.findTranscriptPath(rec.cliSessionId);
        if (tp) {
          const probe = probeClaudeTranscriptTail(tp);
          if (probe && probe.openWork && probe.mtimeMs >= run.lastUserSentAt) return;
        }
        const quietSince = Math.max(run.lastStdoutAt, run.asyncDoneAt || 0);
        if (Date.now() - quietSince >= 15_000) {
          run.resultDeferred = false;
          run.resultDeferredAt = undefined;
          run.asyncDoneAt = undefined;
          completeTurn(Date.now(), 'watchdog:deferred-settled');
        }
        return;
      }
      if (Date.now() - run.lastStdoutAt < 12_000) return;
      const tp = this.findTranscriptPath(rec.cliSessionId);
      if (!tp) return;
      const probe = probeClaudeTranscriptTail(tp);
      if (!probe || probe.tailStatus !== 'idle' || !probe.endedCleanly || probe.openWork) return;
      if (probe.mtimeMs < run.lastUserSentAt || run.unackedUserUuids.size > 0) return;
      if ((run.assistantMessage.steps || []).some((s) => s.status === 'running' && s.kind !== 'thinking')) return;
      completeTurn(Date.now(), 'watchdog:clean-tail');
    }, 4000);

    // Send initial user turn over live stdin NDJSON pipe (keeping stdin open for mid-turn steering!)
    try {
      const frame = {
        type: 'user',
        uuid: initialUuid,
        session_id: rec.cliSessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content: promptText },
      };
      child.stdin?.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // process error handler will surface spawn failures
    }

    let buffer = '';
    let lastEmit = 0;
    const emitUpdate = (force = false) => {
      // Skip building a full detail (transcript reparse + output scan) when no phone has this session open.
      if (this.events?.isSessionSubscribed && !this.events.isSessionSubscribed(rec.sessionId)) return;
      const t = Date.now();
      if (!force && t - lastEmit < 450) return;
      lastEmit = t;
      this.getSessionDetail(rec.sessionId, { limit: 60 })
        .then((d) => this.events?.onSessionUpdated(d))
        .catch(() => {});
    };

    child.on('error', (err) => {
      cleanupTempSettings();
      bridgeLog('claude', `child-error session=${rec.sessionId} pid=${child.pid ?? '?'} err=${err.message}`);
      this.recordRunOutcome(rec.sessionId, {
        sessionId: rec.sessionId,
        cliSessionId: rec.cliSessionId,
        at: Date.now(),
        afterUserTs: run.turnPromptTs,
        kind: 'error',
        reason: `启动 Claude Desktop 进程失败: ${err.message}`.slice(0, 400),
      });
      run.assistantMessage.pending = false;
      run.assistantMessage.error = `启动 Claude Desktop 进程失败: ${err.message}`;
      if (this.activeRuns.get(rec.sessionId) === run) {
        this.activeRuns.delete(rec.sessionId);
        this.updateRunMarker(rec.sessionId, null);
      }
      run.markExited();
      this.events?.onSnapshotDirty();
      this.getSessionDetail(rec.sessionId, { limit: 60 })
        .then((d) => this.events?.onSessionUpdated(d))
        .catch(() => {});
    });

    const toolStepById = new Map<string, ExecutionStep>();
    let stderrBuf = '';
    // Stream chunks can split a multi-byte UTF-8 character (Chinese/emoji) at any byte boundary;
    // Buffer#toString would turn those splits into U+FFFD silently, so decode with stateful decoders.
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    child.stdout?.on('data', (chunk: Buffer) => {
      run.lastStdoutAt = Date.now();
      buffer += stdoutDecoder.write(chunk);
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.type === 'stream_event') {
            requestClaudeTitle('early');
            const inner = (ev.event as Record<string, unknown>) || {};
            if (
              run.resultDeferred &&
              (inner.type === 'message_start' ||
                inner.type === 'content_block_start' ||
                inner.type === 'content_block_delta')
            ) {
              markLiveTurnActive();
            }
            if (inner.type === 'content_block_delta') {
              const delta = (inner.delta as Record<string, unknown>) || {};
              if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                markLiveTurnActive();
                run.pendingNeedsInput = undefined;
                if (run.pendingApprovalRequest) {
                  run.pendingApprovalRequest = undefined;
                  if (run.pendingQuestion?.source === 'approval') run.pendingQuestion = undefined;
                }
                // Close any still-running thinking step once assistant starts streaming final text
                for (const s of run.assistantMessage.steps || []) {
                  if (s.kind === 'thinking' && s.status === 'running') {
                    s.status = 'done';
                    s.completedAt = Date.now();
                    if (s.startedAt) s.durationMs = Math.max(0, s.completedAt - s.startedAt);
                  }
                }
                appendClaudeLiveTextDelta(run.assistantMessage, delta.text);
                run.assistantMessage.pending = false;
                run.assistantMessage.timestamp = Date.now();
                emitUpdate(false);
              } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                markLiveTurnActive();
                run.pendingNeedsInput = undefined;
                if (run.pendingApprovalRequest) {
                  run.pendingApprovalRequest = undefined;
                  if (run.pendingQuestion?.source === 'approval') run.pendingQuestion = undefined;
                }
                let thinkStep = run.assistantMessage.steps!.find((s) => s.kind === 'thinking' && s.status === 'running');
                if (!thinkStep) {
                  thinkStep = {
                    id: `cc-live-think-${Date.now()}`,
                    kind: 'thinking',
                    title: 'Thinking',
                    detail: '',
                    status: 'running',
                    startedAt: Date.now(),
                  };
                  run.assistantMessage.steps!.push(thinkStep);
                  appendClaudeLiveStep(run.assistantMessage, thinkStep.id);
                }
                thinkStep.detail = (thinkStep.detail || '') + delta.thinking;
                thinkStep.title = deriveThinkingHeadline(thinkStep.detail) || 'Thinking';
                emitUpdate(false);
              }
            }
          } else if (ev.type === 'user') {
            if (typeof ev.uuid === 'string') {
              run.unackedUserUuids.delete(ev.uuid);
            }
            // Pair streaming tool_result events to mark live tools / subagents / background tasks done!
            const uMsg = (ev.message as Record<string, unknown>) || {};
            const blocks = Array.isArray(uMsg.content) ? (uMsg.content as Array<Record<string, unknown>>) : [];
            if (
              typeof uMsg.content === 'string' &&
              isCancelMarkerUserText(uMsg.content)
            ) {
              run.cancelledByUser = true;
            }
            const evToolUseResult =
              ev.tool_use_result && typeof ev.tool_use_result === 'object'
                ? (ev.tool_use_result as Record<string, unknown>)
                : ev.toolUseResult && typeof ev.toolUseResult === 'object'
                  ? (ev.toolUseResult as Record<string, unknown>)
                  : undefined;
            let changed = false;
            // Background subagent / background bash completion notifications arrive as synthetic user text.
            const notifTexts: string[] = [];
            if (typeof uMsg.content === 'string') notifTexts.push(uMsg.content);
            else {
              for (const b of blocks) {
                if (b?.type === 'text' && typeof b.text === 'string' && b.text.includes('<task-notification')) {
                  notifTexts.push(b.text);
                }
              }
            }
            const notifBlob = notifTexts.join('\n').match(/<task-notification>[\s\S]*?<\/task-notification>/i)?.[0];
            const taskNotif = notifBlob ? parseClaudeTaskNotification(notifBlob) : null;
            if (taskNotif) {
              const nowTs = Date.now();
              const notifStatus = String(taskNotif.status || '').toLowerCase();
              const nextStatus: SubagentItem['status'] = /fail|error|cancel/.test(notifStatus)
                ? 'failed'
                : /run|progress|start|pending/.test(notifStatus)
                  ? 'running'
                  : 'completed';
              let matchedSub: SubagentItem | undefined;
              if (taskNotif.toolUseId) matchedSub = run.subagents.get(taskNotif.toolUseId);
              if (!matchedSub && taskNotif.taskId) {
                matchedSub = Array.from(run.subagents.values()).find(
                  (sa) => sa.agentId === taskNotif.taskId || sa.id === taskNotif.taskId
                );
              }
              if (matchedSub) {
                matchedSub.status = nextStatus;
                if (taskNotif.taskId) matchedSub.agentId = taskNotif.taskId;
                const previewText = (taskNotif.result || taskNotif.summary || '').trim();
                if (previewText) matchedSub.preview = previewText.slice(0, 360);
                matchedSub.updatedAt = nowTs;
                if (nextStatus !== 'running') {
                  run.asyncSubagents?.delete(matchedSub.id);
                  run.asyncDoneAt = nowTs;
                }
                changed = true;
              }
              let bgKey: string | undefined;
              if (taskNotif.toolUseId && run.backgroundTasks.has(taskNotif.toolUseId)) {
                bgKey = taskNotif.toolUseId;
              }
              if (!bgKey && taskNotif.taskId) {
                for (const [k, bg] of run.backgroundTasks.entries()) {
                  if (bg.id === taskNotif.taskId || bg.taskId === taskNotif.taskId || k === taskNotif.taskId) {
                    bgKey = k;
                    break;
                  }
                }
              }
              if (bgKey) {
                const bg = run.backgroundTasks.get(bgKey)!;
                if (taskNotif.taskId) bg.taskId = taskNotif.taskId;
                const bgPreview = (taskNotif.result || taskNotif.summary || '').trim();
                if (bgPreview) bg.preview = bgPreview.slice(0, 400);
                if (nextStatus !== 'running') {
                  bg.status = nextStatus === 'failed' ? 'failed' : 'completed';
                  bg.completedAt = nowTs;
                  run.asyncDoneAt = nowTs;
                  changed = true;
                }
              }
            }
            for (const b of blocks) {
              if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
              const tid = b.tool_use_id;
              const st = toolStepById.get(tid);
              const nowTs = Date.now();
              const outTxt =
                typeof b.content === 'string'
                  ? b.content
                  : Array.isArray(b.content)
                    ? (b.content as Array<Record<string, unknown>>)
                        .map((x) => (typeof x?.text === 'string' ? x.text : ''))
                        .filter(Boolean)
                        .join('\n')
                    : '';
              if (st) {
                st.status = b.is_error ? 'error' : 'done';
                st.completedAt = nowTs;
                if (st.startedAt) st.durationMs = Math.max(0, nowTs - st.startedAt);
                if (outTxt) st.output = outTxt.slice(0, 1400);
                const liveAtts = buildClaudeToolResultAttachments(
                  b.content,
                  evToolUseResult,
                  `cc-live-${tid}`,
                  st.filePath ? basenameFromPath(st.filePath) : undefined
                );
                if (liveAtts.length > 0) st.attachments = [...(st.attachments || []), ...liveAtts];
                changed = true;
              }
              const sa = run.subagents.get(tid);
              if (sa) {
                const isAsyncLaunch =
                  evToolUseResult?.isAsync === true ||
                  /^Async agent launched successfully\b/i.test(outTxt.trim());
                if (isAsyncLaunch && !b.is_error) {
                  sa.status = 'running';
                  run.asyncSubagents?.add(tid);
                  const asyncAgentId =
                    typeof evToolUseResult?.agentId === 'string' && evToolUseResult.agentId
                      ? evToolUseResult.agentId
                      : outTxt.match(/agentId:\s*([A-Za-z0-9_-]+)/)?.[1];
                  if (asyncAgentId) sa.agentId = asyncAgentId;
                } else {
                  sa.status = b.is_error ? 'failed' : 'completed';
                  run.asyncSubagents?.delete(tid);
                  if (outTxt && !/^Async agent launched successfully\b/i.test(outTxt.trim())) {
                    sa.preview = outTxt.trim().slice(0, 360);
                  }
                }
                sa.updatedAt = nowTs;
                changed = true;
              }
              const bg = run.backgroundTasks.get(tid);
              if (bg) {
                const launch = extractClaudeBackgroundLaunchInfo(evToolUseResult, outTxt);
                if (launch.taskId) bg.taskId = launch.taskId;
                if (launch.outputPath) bg.outputPath = launch.outputPath;
                if (launch.isLaunch && !b.is_error) {
                  bg.status = 'running';
                } else {
                  bg.status = b.is_error ? 'failed' : 'completed';
                  bg.completedAt = nowTs;
                  if (outTxt && !launch.isLaunch) bg.preview = outTxt.trim().slice(0, 400);
                }
                changed = true;
              }
              const stoppedTaskId = extractClaudeStoppedTaskId(evToolUseResult, outTxt);
              if (stoppedTaskId) {
                for (const task of run.backgroundTasks.values()) {
                  if (task.taskId === stoppedTaskId || task.id === stoppedTaskId) {
                    task.status = 'completed';
                    task.completedAt = nowTs;
                    task.preview = task.preview || 'Stopped';
                    run.asyncDoneAt = nowTs;
                    changed = true;
                  }
                }
              }
            }
            if (blocks.length > 0) {
              if (run.pendingAskRequest) {
                const askTid = run.pendingAskRequest.toolUseId;
                const resolved = blocks.some(
                  (b) =>
                    b?.type === 'tool_result' &&
                    typeof b.tool_use_id === 'string' &&
                    (!askTid || b.tool_use_id === askTid)
                );
                if (resolved) {
                  run.pendingAskRequest = undefined;
                  run.pendingQuestion = undefined;
                  run.pendingNeedsInput = undefined;
                  changed = true;
                }
              } else if (run.pendingApprovalRequest) {
                const apprTid = run.pendingApprovalRequest.toolUseId;
                const resolved = blocks.some(
                  (b) =>
                    b?.type === 'tool_result' &&
                    typeof b.tool_use_id === 'string' &&
                    (!apprTid || b.tool_use_id === apprTid)
                );
                if (resolved) {
                  run.pendingApprovalRequest = undefined;
                  run.pendingQuestion = undefined;
                  run.pendingNeedsInput = undefined;
                  changed = true;
                }
              } else if (run.pendingNeedsInput?.kind === 'question') {
                run.pendingNeedsInput = undefined;
                changed = true;
              }
            }
            if (changed) emitUpdate(true);
          } else if (ev.type === 'attachment') {
            const att = (ev.attachment as Record<string, unknown>) || {};
            const attText =
              typeof att.prompt === 'string'
                ? att.prompt
                : typeof att.text === 'string'
                  ? att.text
                  : '';
            const notifBlob = attText.match(/<task-notification>[\s\S]*?<\/task-notification>/i)?.[0];
            const taskNotif = notifBlob ? parseClaudeTaskNotification(notifBlob) : null;
            if (taskNotif) {
              const nowTs = Date.now();
              const notifStatus = String(taskNotif.status || '').toLowerCase();
              const nextStatus: SubagentItem['status'] = /fail|error|cancel/.test(notifStatus)
                ? 'failed'
                : /run|progress|start|pending/.test(notifStatus)
                  ? 'running'
                  : 'completed';
              let matchedSub: SubagentItem | undefined;
              if (taskNotif.toolUseId) matchedSub = run.subagents.get(taskNotif.toolUseId);
              if (!matchedSub && taskNotif.taskId) {
                matchedSub = Array.from(run.subagents.values()).find(
                  (sa) => sa.agentId === taskNotif.taskId || sa.id === taskNotif.taskId
                );
              }
              if (matchedSub) {
                matchedSub.status = nextStatus;
                if (taskNotif.taskId) matchedSub.agentId = taskNotif.taskId;
                const previewText = (taskNotif.result || taskNotif.summary || '').trim();
                if (previewText) matchedSub.preview = previewText.slice(0, 360);
                matchedSub.updatedAt = nowTs;
                if (nextStatus !== 'running') {
                  run.asyncSubagents?.delete(matchedSub.id);
                  run.asyncDoneAt = nowTs;
                }
              }
              let bgKey: string | undefined;
              if (taskNotif.toolUseId && run.backgroundTasks.has(taskNotif.toolUseId)) {
                bgKey = taskNotif.toolUseId;
              }
              if (!bgKey && taskNotif.taskId) {
                for (const [k, bg] of run.backgroundTasks.entries()) {
                  if (bg.id === taskNotif.taskId || bg.taskId === taskNotif.taskId || k === taskNotif.taskId) {
                    bgKey = k;
                    break;
                  }
                }
              }
              if (bgKey) {
                const bg = run.backgroundTasks.get(bgKey)!;
                if (taskNotif.taskId) bg.taskId = taskNotif.taskId;
                const bgPreview = (taskNotif.result || taskNotif.summary || '').trim();
                if (bgPreview) bg.preview = bgPreview.slice(0, 400);
                if (nextStatus !== 'running') {
                  bg.status = nextStatus === 'failed' ? 'failed' : 'completed';
                  bg.completedAt = nowTs;
                  run.asyncDoneAt = nowTs;
                }
              }
              emitUpdate(true);
            }
          } else if (ev.type === 'control_request') {
            // Live approval prompt from claude.exe (`can_use_tool`)
            const req = (ev.request as Record<string, unknown>) || {};
            const reqId = typeof ev.request_id === 'string' ? ev.request_id : '';
            if (req.subtype === 'can_use_tool') {
              const toolName = typeof req.tool_name === 'string' ? req.tool_name : 'Tool';
              if (toolName === 'AskUserQuestion' && reqId) {
                const input = (req.input as Record<string, unknown>) || {};
                const questions = parseClaudeAskQuestions(input);
                if (questions.length > 0) {
                  const ts = Date.now();
                  const pending: PendingQuestion = {
                    id: `cc-ctrl-${reqId}`,
                    source: 'tool',
                    title: questions[0].question.slice(0, 120),
                    ts,
                    answerable: true,
                    questions,
                  };
                  run.pendingAskRequest = {
                    requestId: reqId,
                    toolUseId: typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined,
                    input,
                    questions,
                    ts,
                  };
                  run.pendingQuestion = pending;
                  run.pendingNeedsInput = {
                    kind: 'question',
                    title: pending.title,
                    detail: pending.title.slice(0, 300),
                    ts,
                  };
                  this.events?.onSnapshotDirty();
                  emitUpdate(true);
                }
              } else {
                const ts = Date.now();
                const decisionReason = typeof req.decision_reason === 'string' ? req.decision_reason : undefined;
                const input = (req.input && typeof req.input === 'object' ? req.input : {}) as Record<string, unknown>;
                const permissionSuggestions = Array.isArray(req.permission_suggestions)
                  ? (req.permission_suggestions as unknown[])
                  : [];
                const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;
                if (reqId) {
                  run.pendingApprovalRequest = {
                    requestId: reqId,
                    ...(toolUseId ? { toolUseId } : {}),
                    toolName,
                    input,
                    permissionSuggestions,
                    ...(decisionReason ? { decisionReason } : {}),
                    ts,
                  };
                  const approvalQuestion = buildClaudeApprovalPendingQuestion({
                    requestId: reqId,
                    toolName,
                    input,
                    decisionReason,
                    permissionSuggestions,
                    requestDescription: typeof req.description === 'string' ? req.description : undefined,
                    ts,
                  });
                  run.pendingQuestion = approvalQuestion;
                  run.pendingNeedsInput = {
                    kind: 'approval',
                    title: approvalQuestion.title,
                    detail: decisionReason
                      ? decisionReason.slice(0, 200)
                      : buildClaudeApprovalPreview(toolName, input, 180),
                    ts,
                  };
                } else {
                  run.pendingNeedsInput = {
                    kind: 'approval',
                    title: `需要你批准 ${toolName} 操作`,
                    detail: decisionReason ? decisionReason.slice(0, 200) : undefined,
                    ts,
                  };
                }
                bridgeLog(
                  'claude',
                  `approval-request session=${rec.sessionId} tool=${toolName} requestId=${reqId || '-'} suggestions=${permissionSuggestions.length}`
                );
                this.events?.onSnapshotDirty();
                emitUpdate(true);
              }
            }
          } else if (ev.type === 'assistant') {
            const msg = (ev.message as Record<string, unknown>) || {};
            const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
            if (
              msg.model === '<synthetic>' &&
              blocks.some((b) => b?.type === 'text' && typeof b.text === 'string' && isClaudeNoResponseSyntheticText(b.text))
            ) {
              run.assistantMessage.interrupted = true;
              run.assistantMessage.interruptReason = CLAUDE_INTERRUPTED_REASON;
              emitUpdate(true);
              continue;
            }
            requestClaudeTitle('early');
            markLiveTurnActive();
            applyClaudeLiveAssistantBlocks(run.assistantMessage, blocks, (b) => {
                // Close any active thinking step once a tool call fires
                for (const s of run.assistantMessage.steps || []) {
                  if (s.kind === 'thinking' && s.status === 'running') {
                    s.status = 'done';
                    s.completedAt = Date.now();
                    if (s.startedAt) s.durationMs = Math.max(0, s.completedAt - s.startedAt);
                  }
                }
                const tid = String(b.id || `tool-${Date.now()}`);
                const tName = String(b.name || 'Tool');
                const tInput = (b.input as Record<string, unknown>) || {};
                if (tName === 'AskUserQuestion') {
                  const qs = Array.isArray(tInput.questions) ? (tInput.questions as Array<Record<string, unknown>>) : [];
                  const qText =
                    typeof qs[0]?.question === 'string'
                      ? qs[0].question.trim()
                      : typeof tInput.question === 'string'
                        ? tInput.question.trim()
                        : '需要你回答一个问题';
                  run.pendingNeedsInput = {
                    kind: 'question',
                    title: qText.slice(0, 120),
                    detail: qText.slice(0, 300),
                    ts: Date.now(),
                  };
                  this.events?.onSnapshotDirty();
                }
                if (isClaudePlanToolName(tName)) {
                  const nextPlan = applyClaudePlanToolUse(run.taskPlan || [], tName, tInput);
                  if (nextPlan && nextPlan.length > 0) run.taskPlan = nextPlan;
                }
                if (tName === 'Agent' || tName === 'Task') {
                  const promptText = typeof tInput.prompt === 'string' ? tInput.prompt.trim() : '';
                  run.subagents.set(tid, {
                    id: tid,
                    role: String(tInput.description || tInput.subagent_type || 'Subagent').trim(),
                    typeName: typeof tInput.subagent_type === 'string' ? tInput.subagent_type : undefined,
                    status: 'running',
                    promptPreview: promptText ? promptText.slice(0, 280) : undefined,
                    canStop: false,
                    startedAt: Date.now(),
                    updatedAt: Date.now(),
                  });
                }
                // Only mark Bash as a background task when explicitly run_in_background: true (NEVER flash normal foreground Bash calls!)
                if (isClaudeShellToolName(tName) && typeof tInput.command === 'string' && tInput.run_in_background === true) {
                  run.backgroundTasks.set(tid, {
                    id: tid,
                    title: String(tInput.description || tInput.command).slice(0, 120),
                    command: tInput.command.slice(0, 400),
                    status: 'running',
                    startedAt: Date.now(),
                    typeName: tName,
                  });
                }
                if (!toolStepById.has(tid)) {
                  const info = summarizeClaudeTool(tName, tInput);
                  const step: ExecutionStep = {
                    id: tid,
                    kind: mapClaudeToolKind(tName),
                    title: info.title,
                    detail: info.detail,
                    filePath: info.filePath,
                    toolName: tName,
                    status: 'running',
                    startedAt: Date.now(),
                  };
                  run.assistantMessage.steps!.push(step);
                  appendClaudeLiveStep(run.assistantMessage, step.id);
                  toolStepById.set(tid, step);
                }
            });
            emitUpdate(true);
          } else if (ev.type === 'control_response') {
            const resp = (ev.response as Record<string, unknown>) || {};
            const reqId = typeof resp.request_id === 'string' ? resp.request_id : '';
            const body = (resp.response as Record<string, unknown>) || resp;
            if (reqId && run.pendingControlRequests.has(reqId)) {
              const p = run.pendingControlRequests.get(reqId)!;
              run.pendingControlRequests.delete(reqId);
              clearTimeout(p.timer);
              if (resp.subtype === 'error') {
                p.reject(new Error(String(resp.error || 'Claude control_request failed')));
              } else {
                p.resolve(body);
              }
              continue;
            }
            // Handle native generate_session_title response!
            if (reqId && reqId === run.titleReqId) {
              run.titleDone = true;
              const isError = resp.subtype === 'error';
              const genTitle =
                !isError && typeof body.title === 'string'
                  ? body.title.trim().replace(/^["'“”]+|["'“”]+$/g, '')
                  : '';
              if (genTitle) {
                this.applyClaudeAutoTitle(rec, genTitle);
              } else {
                // Let a later turn retry while metadata still marks auto title pending.
                run.titleRequested = false;
                if (String(reqId).startsWith('title-early-')) run.titleEarlyFailed = true;
              }
              maybeFinishShutdownNow();
              continue;
            }
            const rawMax = Number(body.rawMaxTokens || body.maxTokens || 0);
            if (Number.isFinite(rawMax) && rawMax >= 100_000) {
              run.contextDone = true;
              this.liveContextOverrides.set(rec.sessionId, {
                rawMaxTokens: Math.floor(rawMax),
                autoWindow: typeof body.autoWindow === 'number' ? Math.floor(body.autoWindow) : undefined,
                autoCompactThreshold:
                  typeof body.autoCompactThreshold === 'number' ? Math.floor(body.autoCompactThreshold) : undefined,
                autocompactSource: typeof body.autocompactSource === 'string' ? body.autocompactSource : undefined,
                updatedAt: Date.now(),
              });
              maybeFinishShutdownNow();
            } else if (reqId.startsWith('ctx-')) {
              run.contextDone = true;
              maybeFinishShutdownNow();
            }
          } else if (ev.type === 'result') {
            const resultText = typeof ev.result === 'string' ? ev.result.trim() : '';
            const resultSubtype = typeof ev.subtype === 'string' ? ev.subtype : '';
            const resultStopReason = typeof ev.stop_reason === 'string' ? ev.stop_reason : '';
            const resultIsError = ev.is_error === true;
            if (
              isClaudeNonTerminalResult({
                isError: resultIsError,
                stopReason: resultStopReason,
                hasUnackedUser: run.unackedUserUuids.size > 0,
                resultText,
              })
            ) {
              // Intermediate / stale result for an earlier context: keep the turn alive and wait for the
              // real terminal `result` (or the watchdog/close handlers if claude.exe actually dies).
              bridgeLog(
                'claude',
                `result-nonterminal session=${rec.sessionId} pid=${child.pid ?? '?'} subtype=${resultSubtype || '-'} stop_reason=${resultStopReason || '-'} unacked=${run.unackedUserUuids.size} sinceSendMs=${Date.now() - run.lastUserSentAt}`
              );
              emitUpdate(true);
              continue;
            }
            if (resultText && !run.assistantMessage.content.trim()) {
              const finalText = resultText;
              run.assistantMessage.content = finalText;
              const segs = (run.assistantMessage.segments ||= []);
              if (!segs.some((s) => Boolean(s.text?.trim()))) segs.push({ text: finalText });
            }
            let resultLimitAlert = false;
            if (resultIsError) {
              const limitAlert = detectClaudeLimitAlert(resultText);
              if (limitAlert) {
                resultLimitAlert = true;
                run.assistantMessage.limitAlert = limitAlert;
                this.lastLimitAlerts.set(rec.sessionId, { alert: limitAlert, at: Date.now() });
              } else if (resultText) {
                run.assistantMessage.error = resultText.slice(0, 400);
              }
            }
            run.pendingNeedsInput = undefined;
            run.pendingQuestion = undefined;
            run.pendingAskRequest = undefined;
            run.pendingApprovalRequest = undefined;
            run.assistantMessage.pending = false;
            const nowTs = Date.now();
            for (const s of run.assistantMessage.steps || []) {
              if (s.status === 'running') {
                s.status = 'done';
                s.completedAt = nowTs;
                if (s.startedAt) s.durationMs = Math.max(0, nowTs - s.startedAt);
              }
            }
            for (const sa of run.subagents.values()) {
              // Background (async) subagents can outlive the main turn; only synchronous ones end with `result`.
              if (sa.status === 'running' && !run.asyncSubagents?.has(sa.id)) sa.status = 'completed';
            }
            // Background commands (run_in_background) and async subagents keep claude.exe alive past `result`:
            // wait for their task-notifications instead of closing stdin (which interrupts them mid-flight).
            this.reconcileClaudeRunAsyncFromTranscript(rec, run);
            const stillRunningAsync =
              Array.from(run.subagents.values()).some((sa) => sa.status === 'running') ||
              Array.from(run.backgroundTasks.values()).some((bg) => bg.status === 'running');
            if (stillRunningAsync) {
              if (!resultIsError && !run.assistantMessage.error && !run.cancelledByUser) {
                this.clearRunOutcome(rec.sessionId);
              }
              run.turnCompleted = false;
              run.resultDeferred = true;
              // Refresh the deferred clock for every new result so an old deferred timestamp can never
              // prematurely trip the idle safety valve on a still-active process.
              run.resultDeferredAt = nowTs;
              run.unackedUserUuids.clear();
              if (run.closeTimer) {
                clearTimeout(run.closeTimer);
                run.closeTimer = null;
              }
              this.updateRunMarker(rec.sessionId, { completed: false });
              bridgeLog('claude', `result-deferred session=${rec.sessionId} asyncWorkRunning`);
              this.events?.onSnapshotDirty();
              emitUpdate(true);
              continue;
            }
            const verdict = classifyClaudeTurnResult({
              subtype: resultSubtype,
              isError: resultIsError,
              stopReason: resultStopReason,
              resultText,
              assistantText: run.assistantMessage.content,
              cancelledByUser: Boolean(run.cancelledByUser),
            });
            bridgeLog(
              'claude',
              `result session=${rec.sessionId} pid=${child.pid ?? '?'} subtype=${resultSubtype || '-'} is_error=${resultIsError} stop_reason=${resultStopReason || '-'} textLen=${run.assistantMessage.content.trim().length} unacked=${run.unackedUserUuids.size} sinceSendMs=${nowTs - run.lastUserSentAt} verdict=${verdict}`
            );
            // A `result` arriving within 1.5s of a steer we sent is usually the abort of the pre-steer
            // command (error_during_execution / stop_reason=null, no reply) — claude.exe then continues
            // with the steered turn. Never mistake that for an abnormal end.
            const steerJustSent = run.unackedUserUuids.size > 0 && nowTs - run.lastUserSentAt <= 1500;
            if (!steerJustSent && verdict === 'abnormal_silent') {
              // The CLI closed the turn without end_turn, without a reply and without a usable error
              // (e.g. `error_during_execution` + empty result). Never silently drop the turn: surface an
              // interrupted notice, persist the reason, and let the close handler auto-resume it.
              const reason = `Claude 回合异常结束（未生成最终回复${resultSubtype ? `，${resultSubtype}` : ''}${resultStopReason ? `，stop_reason=${resultStopReason}` : ''}）`;
              run.assistantMessage.interrupted = true;
              run.assistantMessage.interruptReason = reason;
              this.recordRunOutcome(rec.sessionId, {
                sessionId: rec.sessionId,
                cliSessionId: rec.cliSessionId,
                at: nowTs,
                afterUserTs: run.turnPromptTs,
                kind: 'interrupted',
                reason,
                subtype: resultSubtype || undefined,
                stopReason: resultStopReason || undefined,
              });
              run.turnCompleted = false;
              run.resultDeferred = false;
              if (run.closeTimer) {
                clearTimeout(run.closeTimer);
                run.closeTimer = null;
              }
              this.updateRunMarker(rec.sessionId, { completed: false });
              this.events?.onSnapshotDirty();
              emitUpdate(true);
              finalizeChildGracefully('abnormal-result');
              continue;
            }
            if (!steerJustSent && verdict === 'error' && !resultLimitAlert) {
              this.recordRunOutcome(rec.sessionId, {
                sessionId: rec.sessionId,
                cliSessionId: rec.cliSessionId,
                at: nowTs,
                afterUserTs: run.turnPromptTs,
                kind: 'error',
                reason: (run.assistantMessage.error || `Claude 返回错误（${resultSubtype || resultStopReason || 'error'}）`).slice(0, 400),
                subtype: resultSubtype || undefined,
                stopReason: resultStopReason || undefined,
              });
            }
            // Note: when a mid-turn steer was absorbed by claude.exe into this single turn, claude.exe emits ONE `result` event.
            // If all sent user frames were already replayed (or > 1.5s passed since last send), this turn is genuinely DONE!
            if (!steerJustSent) {
              if (verdict === 'ok' && !run.cancelledByUser) this.clearRunOutcome(rec.sessionId);
              completeTurn(nowTs, `result:${verdict}`);
            } else {
              // Steer was just written < 1.5s ago: arm a fallback close timer in case claude.exe already folded
              // the steer into this result. Never close while the steered turn is still unacked or has open work.
              if (run.closeTimer) clearTimeout(run.closeTimer);
              run.closeTimer = setTimeout(() => {
                if (this.activeRuns.get(rec.sessionId) !== run) return;
                if (run.unackedUserUuids.size > 0) return; // steered turn still pending; the watchdog will settle it
                const tp = this.findTranscriptPath(rec.cliSessionId);
                if (tp) {
                  const probe = probeClaudeTranscriptTail(tp);
                  if (probe && probe.openWork) return; // new steered work still in progress
                }
                if (Date.now() - run.lastStdoutAt > 4000) completeTurn(Date.now(), 'steer-fallback');
              }, 5000);
            }
            emitUpdate(true);
          }
        } catch {
          // ignore non-JSON debug line
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += stderrDecoder.write(chunk);
      if (stderrBuf.length > 2000) stderrBuf = stderrBuf.slice(-2000);
    });

    child.on('close', (code, signal) => {
      const stderrTail = stderrBuf.trim().replace(/\s+/g, ' ').slice(0, 200);
      bridgeLog(
        'claude',
        `close session=${rec.sessionId} pid=${child.pid ?? '?'} code=${code ?? '-'} signal=${signal ?? '-'} turnCompleted=${run.turnCompleted} closing=${run.closing} stderr=${stderrTail || '-'}`
      );
      if (run.closeTimer) clearTimeout(run.closeTimer);
      if (run.forceKillTimer) clearTimeout(run.forceKillTimer);
      if (run.watchdogTimer) clearInterval(run.watchdogTimer);
      for (const p of run.pendingControlRequests.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Claude process closed'));
      }
      run.pendingControlRequests.clear();
      cleanupTempSettings();
      const finishedAt = Date.now();
      // Capture deterministic failures from result/spawn only; plain stderr diagnostics on a crash must
      // not suppress auto-resume for a genuinely recoverable interruption.
      const resultLevelFailure = Boolean(run.assistantMessage.limitAlert || run.assistantMessage.error);
      let stderrLimitAlert = false;
      if (code !== 0 && !run.assistantMessage.content.trim() && stderrBuf.trim()) {
        const limitAlert = detectClaudeLimitAlert(stderrBuf);
        if (limitAlert) {
          run.assistantMessage.limitAlert = limitAlert;
          this.lastLimitAlerts.set(rec.sessionId, { alert: limitAlert, at: Date.now() });
          stderrLimitAlert = true;
        } else {
          run.assistantMessage.error = stderrBuf.trim().slice(0, 400);
        }
      }
      const stillOwned = this.activeRuns.get(rec.sessionId) === run;
      const unexpectedMidTurn = stillOwned && !run.turnCompleted;
      const forkPending = Boolean(run.forkPending);
      const terminalFailure = resultLevelFailure || stderrLimitAlert;
      if (stillOwned) {
        this.activeRuns.delete(rec.sessionId);
        if (forkPending) {
          this.updateRunMarker(rec.sessionId, null);
        } else if (run.cancelledByUser) {
          // User-initiated Stop: never auto-resume or flag as interrupted; persist a cancelled outcome
          // as a fallback in case the CLI exited before writing its own cancel marker.
          run.turnCompleted = true;
          this.updateRunMarker(rec.sessionId, null);
          if (unexpectedMidTurn) {
            this.recordRunOutcome(rec.sessionId, {
              sessionId: rec.sessionId,
              cliSessionId: rec.cliSessionId,
              at: finishedAt,
              afterUserTs: run.turnPromptTs,
              kind: 'cancelled',
              reason: '用户已停止本轮',
              code: code ?? null,
              signal: signal ?? null,
            });
          }
        } else if (unexpectedMidTurn && terminalFailure) {
          // A deterministic startup/API failure (quota, auth, invalid config) is already surfaced as a
          // limit alert or error: persist it and clear the marker instead of auto-resuming a doomed turn.
          if (run.assistantMessage.error) {
            this.recordRunOutcome(rec.sessionId, {
              sessionId: rec.sessionId,
              cliSessionId: rec.cliSessionId,
              at: finishedAt,
              afterUserTs: run.turnPromptTs,
              kind: 'error',
              reason: run.assistantMessage.error.slice(0, 400),
              code: code ?? null,
              signal: signal ?? null,
            });
          }
          run.turnCompleted = true;
          this.updateRunMarker(rec.sessionId, null);
        } else if (unexpectedMidTurn) {
          // claude.exe died mid-turn on its own (crash / external kill / abnormal result): keep the marker
          // so the interrupted-run recovery resumes it, and persist why it ended for the UI notice.
          if (!run.assistantMessage.interrupted) {
            const reason = `Claude 进程意外结束（未生成最终回复${code != null ? `，退出码 ${code}` : ''}${signal ? `，${signal}` : ''}）`;
            run.assistantMessage.interrupted = true;
            run.assistantMessage.interruptReason = reason;
            this.recordRunOutcome(rec.sessionId, {
              sessionId: rec.sessionId,
              cliSessionId: rec.cliSessionId,
              at: finishedAt,
              afterUserTs: run.turnPromptTs,
              kind: 'interrupted',
              reason,
              code: code ?? null,
              signal: signal ?? null,
            });
          }
          this.scheduleInterruptedAutoResume();
        } else {
          this.updateRunMarker(rec.sessionId, null);
        }
      }
      run.markExited();
      this.lastIndexAt = 0; // force re-index for new transcripts
      if (!forkPending && stillOwned && !run.cancelledByUser) {
        this.updateDesktopMetadata(rec, {
          lastActivityAt: finishedAt,
          lastTurnEdgeAt: finishedAt,
          ...(modelId ? { model: modelId } : {}),
          ...(effort ? { effort } : {}),
          __incrementCompletedTurns: true,
        });
      }
      this.events?.onSnapshotDirty();
      this.getSessionDetail(rec.sessionId, { limit: 60 })
        .then((d) => this.events?.onSessionUpdated(d))
        .catch(() => {});
    });

    this.events?.onSnapshotDirty();
    emitUpdate(true);
    return run;
  }

  private persistUploadedImages(images?: Array<{ mimeType: string; base64: string; name?: string }>): string[] {
    if (!images || images.length === 0) return [];
    const dir = path.join(DEFAULT_UPLOADS_DIR, 'temp-images');
    fs.mkdirSync(dir, { recursive: true });
    // Prune stale temp uploads > 24h old
    try {
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const fn of fs.readdirSync(dir)) {
        const fp = path.join(dir, fn);
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
      }
    } catch {}
    const saved: string[] = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const ext = img.mimeType.includes('png') ? 'png' : img.mimeType.includes('webp') ? 'webp' : 'jpg';
      const safeBase = (img.name || `photo-${i + 1}`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
      const outPath = path.join(dir, `${Date.now()}-${i}-${safeBase}.${ext}`);
      fs.writeFileSync(outPath, Buffer.from(img.base64, 'base64'));
      saved.push(outPath);
    }
    return saved;
  }

  async sendMessage(nativeId: string, payload: SendMessagePayload): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const rec = this.findRecord(nativeId);
    if (!rec) throw new Error(`找不到 Claude Desktop 会话: ${nativeId}`);

    const autoResume = payload.autoResume === true;
    const modelId = payload.modelId || rec.model;
    const effort = payload.effort || rec.effort;
    const permissionMode = payload.permissionModeId || rec.permissionMode || 'bypassPermissions';

    // Support sending mid-turn directly over the live claude.exe `--input-format stream-json` stdin pipe (matching Claude Desktop)!
    let active = this.activeRuns.get(rec.sessionId);
    if (active && active.pendingAskRequest) {
      throw new Error('请先回答当前问题后再发送其他消息');
    }
    if (active && active.pendingApprovalRequest) {
      throw new Error('请先处理当前待审批请求后再发送其他消息');
    }
    if (active && (active.closing || !active.child.stdin?.writable || active.child.killed)) {
      let waitTimer: NodeJS.Timeout | null = null;
      await Promise.race([
        active.exited,
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, 7000);
        }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      if (this.activeRuns.get(rec.sessionId) === active) {
        // Stale run failed to exit cleanly; detach it so a fresh turn isn't blocked forever.
        this.activeRuns.delete(rec.sessionId);
        try {
          active.child.kill();
        } catch {}
      }
      active = undefined;
    }

    // Only mutate desktop metadata and persist images AFTER validation/waiting succeeds, so a rejected
    // send (pending question/approval, closing wait) never bumps unread/recency or leaves orphan images.
    const sendNow = Date.now();
    this.updateDesktopMetadata(rec, {
      lastActivityAt: sendNow,
      latestUserFrameAt: sendNow,
      ...(modelId ? { model: modelId } : {}),
      ...(effort ? { effort } : {}),
      permissionMode,
      bypassChosenInApp: permissionMode === 'bypassPermissions',
    });
    const verifiedDesktopPaths = (payload.desktopImages || [])
      .map((r) => path.resolve(r.path || ''))
      .filter((p) => isAllowedUploadPath(p) && fs.existsSync(p));
    const savedImgs = [...this.persistUploadedImages(payload.images), ...verifiedDesktopPaths];
    const imgPrefix =
      savedImgs.length > 0
        ? `${savedImgs.map((p) => `[Uploaded image saved at: ${p}]`).join('\n')}\n\n`
        : '';
    const finalPrompt = autoResume
      ? CLAUDE_RESUME_PROMPT
      : `${imgPrefix}${payload.text.trim() || CLAUDE_IMAGE_ONLY_PROMPT}`;
    const liveAttachments: NonNullable<ChatMessage['attachments']> = [
      ...buildUploadedPathImageAttachments(savedImgs),
      ...buildUploadedAttachmentsFromText(finalPrompt),
    ];
    const liveDisplayPrompt = liveAttachments.length > 0 ? normalizeUploadedMediaDisplayText(finalPrompt) : finalPrompt;

    // If an idle keep-alive child is still open but the user switched model, effort, or CC Switch
    // upstream provider, close it first so the next turn spawns with the newly requested env & flags.
    const currentUpstreamState = this.readDesktopUpstreamState();
    const currentUpstreamSig = claudeUpstreamSignature(currentUpstreamState);
    if (active && active.child.stdin?.writable && !active.child.killed) {
      const wasIdleKeepAlive = active.turnCompleted && !active.resultDeferred;
      const modelChanged = Boolean(modelId && modelId !== active.modelId);
      const effortChanged = Boolean(effort && effort !== active.effort);
      const upstreamChanged = Boolean(active.upstreamSig && active.upstreamSig !== currentUpstreamSig);
      if (wasIdleKeepAlive && (modelChanged || effortChanged || upstreamChanged)) {
        if (active.closeTimer) {
          clearTimeout(active.closeTimer);
          active.closeTimer = null;
        }
        active.closing = true;
        try {
          active.child.stdin.end();
        } catch {}
        let closeWait: NodeJS.Timeout | null = null;
        await Promise.race([
          active.exited,
          new Promise<void>((resolve) => {
            closeWait = setTimeout(resolve, 4000);
          }),
        ]);
        if (closeWait) clearTimeout(closeWait);
        if (this.activeRuns.get(rec.sessionId) === active) {
          this.activeRuns.delete(rec.sessionId);
          try {
            active.child.kill();
          } catch {}
        }
        active = undefined;
      }
    }

    if (active && active.child.stdin?.writable && !active.child.killed) {
      if (active.closeTimer) {
        clearTimeout(active.closeTimer);
        active.closeTimer = null;
      }
      const upstreamMatches = !active.upstreamSig || active.upstreamSig === currentUpstreamSig;
      if (upstreamMatches && modelId && modelId !== active.modelId) {
        const nextCliModel = resolveClaudeUpstreamModelId(modelId, currentUpstreamState.upstream, {
          officialSelected: currentUpstreamState.officialSelected,
        });
        if (nextCliModel) {
          try {
            active.child.stdin.write(
              `${JSON.stringify({
                type: 'control_request',
                request_id: `req_model_${crypto.randomUUID().slice(0, 8)}`,
                request: { subtype: 'set_model', model: nextCliModel },
              })}\n`
            );
            active.modelId = modelId;
          } catch {}
        }
      }
      const now = Date.now();
      const wasDeferred = active.resultDeferred;
      const wasCompleted = active.turnCompleted || wasDeferred;
      const msgUuid = crypto.randomUUID();
      active.unackedUserUuids.add(msgUuid);
      active.lastUserSentAt = now;
      active.turnCompleted = false;
      active.resultDeferred = false;
      active.resultDeferredAt = undefined;
      active.asyncDoneAt = undefined;
      active.pendingNeedsInput = undefined;
      active.pendingQuestion = undefined;
      active.pendingAskRequest = undefined;
      active.pendingApprovalRequest = undefined;
      if (!autoResume) {
        active.userMessages.push({
          id: msgUuid,
          role: 'user',
          content: liveDisplayPrompt,
          timestamp: now,
          ...(wasCompleted ? {} : { steer: true }),
          attachments: liveAttachments.length > 0 ? liveAttachments : undefined,
        });
      }
      // claude.exe persists every stdin user frame (including mid-turn priority:'now' steers) as a
      // regular user record with a fresh turnIndex, so the settled transcript starts its new Worked-for
      // segment at this prompt timestamp. Mirror that in the live run so the ticking timer matches.
      active.turnPromptTs = now;
      if (wasCompleted) {
        active.cancelledByUser = false;
        active.contextRequested = false;
        active.contextDone = false;
        active.taskPlan = undefined;
        if (!wasDeferred) {
          active.subagents.clear();
          active.asyncSubagents?.clear();
          // Background tasks can outlive their turn: keep still-running tasks until their notifications settle.
          for (const [k, bg] of Array.from(active.backgroundTasks.entries())) {
            if (bg.status !== 'running') active.backgroundTasks.delete(k);
          }
        } else {
          // Keep still-running outliving async work tracked (its task-notifications settle it); drop finished items.
          for (const [k, sa] of Array.from(active.subagents.entries())) {
            if (sa.status !== 'running') active.subagents.delete(k);
          }
          for (const [k, bg] of Array.from(active.backgroundTasks.entries())) {
            if (bg.status !== 'running') active.backgroundTasks.delete(k);
          }
          for (const id of Array.from(active.asyncSubagents || [])) {
            if (!active.subagents.has(id)) active.asyncSubagents?.delete(id);
          }
        }
        this.updateRunMarker(rec.sessionId, { completed: false, startedAt: now, autoResumeCount: 0, busyRetryCount: 0 });
      }
      // Every user frame starts a fresh visible segment clock (matching the settled transcript).
      const turnStartedAt = now;
      active.assistantMessage = {
        id: `cc-live-a-${now}`,
        role: 'assistant',
        content: '',
        timestamp: now,
        turnStartedAt,
        modelId: modelId || active.modelId,
        modelLabel: modelId || active.modelId,
        steps: [],
        segments: [],
        pending: true,
        ...(autoResume ? { autoResumed: true } : {}),
      };
      const frame: Record<string, unknown> = {
        type: 'user',
        uuid: msgUuid,
        session_id: rec.cliSessionId,
        parent_tool_use_id: null,
        ...(wasCompleted ? {} : { priority: 'now' }),
        message: { role: 'user', content: finalPrompt },
      };
      active.child.stdin.write(`${JSON.stringify(frame)}\n`);
      void this.getSessionDetail(rec.sessionId, { limit: 60 })
        .then((detail) => {
          if (detail) this.events?.onSessionUpdated(detail);
        })
        .catch(() => {});
      return { sessionId: `claude:${rec.sessionId}` };
    }

    this.spawnClaudeTurn(rec, finalPrompt, 'resume', modelId, effort, permissionMode, {
      attachments: liveAttachments.length > 0 ? liveAttachments : undefined,
    });
    void this.getSessionDetail(rec.sessionId, { limit: 60 })
      .then((detail) => {
        if (detail) this.events?.onSessionUpdated(detail);
      })
      .catch(() => {});
    return { sessionId: `claude:${rec.sessionId}` };
  }

  async answerQuestion(nativeId: string, payload: AnswerQuestionPayload): Promise<{ detail?: SessionDetail }> {
    const rec = this.findRecord(nativeId);
    if (!rec) throw new Error(`找不到 Claude Desktop 会话: ${nativeId}`);
    let active = this.activeRuns.get(rec.sessionId);
    if (active && !active.pendingAskRequest && active.pendingNeedsInput?.kind === 'question') {
      const deadline = Date.now() + 2000;
      while (
        Date.now() < deadline &&
        this.activeRuns.get(rec.sessionId) === active &&
        !active.pendingAskRequest &&
        active.pendingNeedsInput?.kind === 'question'
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (
        !active.pendingAskRequest &&
        this.activeRuns.get(rec.sessionId) === active &&
        active.pendingNeedsInput?.kind === 'question'
      ) {
        throw new Error('Claude 正在接收该问题，请稍后重试');
      }
    }
    if (active?.pendingApprovalRequest) {
      const appr = active.pendingApprovalRequest;
      const pending = active.pendingQuestion;
      if (!pending || pending.source !== 'approval' || !pending.approval) {
        throw new Error('该审批已失效，请刷新后重试');
      }
      const shapeErr = validateAnswerQuestionPayload(pending, payload);
      if (shapeErr) throw new Error(shapeErr);
      if (!active.child.stdin?.writable) {
        throw new Error('Claude 会话进程已关闭，无法提交审批');
      }
      const actionId = String(payload.actionId || '').trim();
      const frame = buildClaudeApprovalControlResponse(
        appr,
        actionId,
        typeof payload.text === 'string' ? payload.text : undefined
      );
      try {
        active.child.stdin.write(`${JSON.stringify(frame)}\n`);
      } catch (err) {
        throw new Error(`提交审批失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (active.closeTimer) {
        clearTimeout(active.closeTimer);
        active.closeTimer = null;
      }
      active.pendingApprovalRequest = undefined;
      active.pendingQuestion = undefined;
      active.pendingNeedsInput = undefined;
      bridgeLog('claude', `approval-answer session=${rec.sessionId} tool=${appr.toolName} action=${actionId}`);
      this.events?.onSnapshotDirty();
      const detail = await this.getSessionDetail(rec.sessionId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    }
    if (active?.pendingAskRequest) {
      const ask = active.pendingAskRequest;
      const pending = active.pendingQuestion;
      if (!pending) {
        throw new Error('该问题已失效，请刷新后重试');
      }
      const shapeErr = validateAnswerQuestionPayload(pending, payload);
      if (shapeErr) throw new Error(shapeErr);
      if (!active.child.stdin?.writable) {
        throw new Error('Claude 会话进程已关闭，无法提交回答');
      }
      const answersInput = payload.answers || [];
      const origQs = Array.isArray(ask.input.questions) ? (ask.input.questions as Array<Record<string, unknown>>) : [];
      const answers = buildClaudeAnswersMap(ask.questions, origQs, answersInput);
      const updatedInput = { ...ask.input, answers };
      const frame = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: ask.requestId,
          response: { behavior: 'allow', updatedInput },
        },
      };
      try {
        active.child.stdin.write(`${JSON.stringify(frame)}\n`);
      } catch (err) {
        throw new Error(`提交回答失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (active.closeTimer) {
        clearTimeout(active.closeTimer);
        active.closeTimer = null;
      }
      active.pendingAskRequest = undefined;
      active.pendingQuestion = undefined;
      active.pendingNeedsInput = undefined;
      const echoText = buildClaudeAnswerEchoText(pending.questions || [], answers);
      if (echoText) {
        const answeredAt = Date.now();
        const prevAssistant = active.assistantMessage;
        const turnStartedAt =
          prevAssistant.turnStartedAt ||
          active.userMessages.find((m) => !m.steer)?.timestamp ||
          answeredAt;
        const modelId = prevAssistant.modelId || active.modelId;
        // Show the submitted answer immediately as a user bubble; the CLI also persists the matching
        // AskUserQuestion tool_result so the transcript parser converges to the same split.
        active.userMessages.push({
          id: `cc-answer-${ask.requestId}-${answeredAt}`,
          role: 'user',
          content: echoText,
          timestamp: answeredAt,
          steer: true,
        });
        active.assistantMessage = {
          id: `cc-live-a-${answeredAt}`,
          role: 'assistant',
          content: '',
          timestamp: answeredAt,
          turnStartedAt,
          modelId,
          modelLabel: modelId,
          steps: [],
          segments: [],
          pending: true,
        };
      }
      this.events?.onSnapshotDirty();
      const detail = await this.getSessionDetail(rec.sessionId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    }
    const detailBefore = await this.getSessionDetail(rec.sessionId, { limit: 60 });
    const pq = detailBefore.pendingQuestion;
    if (!pq) throw new Error('该问题已失效或已在电脑端作答');
    if (pq.source === 'tool') {
      if (!pq.answerable) throw new Error(pq.readonlyReason || '该问题需要在电脑端回答');
      throw new Error('该问题已失效，请刷新后重试');
    }
    if (pq.source === 'approval') {
      if (!pq.answerable) throw new Error(pq.readonlyReason || '该审批需要在电脑端处理');
      throw new Error('该审批已失效，请刷新后重试');
    }
    const shapeErr = validateAnswerQuestionPayload(pq, payload);
    if (shapeErr) throw new Error(shapeErr);
    let text = '';
    if (payload.actionId) {
      const act = (pq.actions || []).find(
        (a) => a.id === payload.actionId || a.action === payload.actionId || a.label === payload.actionId
      );
      if (!act) throw new Error('该选项已失效，请刷新后重试');
      text = (act.message || act.label || '').trim();
    } else if (typeof payload.text === 'string' && payload.text.trim()) {
      text = payload.text.trim();
    }
    if (!text) throw new Error('请选择或填写回复内容');
    const res = await this.sendMessage(rec.sessionId, { sessionId: `claude:${rec.sessionId}`, text });
    return { detail: res.detail };
  }

  async editMessage(nativeId: string, payload: EditMessagePayload): Promise<{ detail?: SessionDetail }> {
    const text = payload.text.trim();
    if (!text) throw new Error('消息内容不能为空');
    const rec = this.findRecord(nativeId);
    if (!rec) throw new Error(`找不到 Claude Desktop 会话: ${nativeId}`);
    const active = this.activeRuns.get(rec.sessionId);
    if (active && !active.turnCompleted) throw new Error('当前回合仍在运行，请先停止后再编辑消息');
    if (active?.pendingAskRequest) throw new Error('请先回答当前问题后再编辑消息');
    if (active?.pendingApprovalRequest) throw new Error('请先处理当前待审批请求后再编辑消息');
    const liveInfo = this.getLiveDesktopSessions().get(rec.cliSessionId);
    if (liveInfo?.status === 'busy') throw new Error('该会话正在电脑端运行，请先在电脑端停止后再编辑消息');

    const transcriptPath = this.findTranscriptPath(rec.cliSessionId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) throw new Error('找不到会话记录，无法编辑消息');
    let rawRecords: Array<Record<string, unknown>> = [];
    try {
      rawRecords = parseClaudeTranscriptRecords(fs.readFileSync(transcriptPath, 'utf8'));
    } catch {
      throw new Error('读取会话记录失败');
    }
    const parsedNow = this.getParsedTranscript(rec.cliSessionId);
    const targetIdx = parsedNow ? parsedNow.parsed.messages.findIndex((m) => m.id === payload.messageId) : -1;
    if (targetIdx < 0 || !parsedNow) throw new Error('找不到要编辑的消息，请刷新会话后重试');
    if (parsedNow.parsed.messages[targetIdx].role !== 'user') throw new Error('只能编辑用户发送的消息');
    const rewind = resolveClaudeRewindPoint(rawRecords, payload.messageId);
    if (!rewind.forkPoint) {
      if (rewind.reason === 'no_previous_assistant') {
        throw new Error('Claude 桌面端不支持编辑首条消息');
      }
      throw new Error('找不到该消息对应的重发位置，请刷新会话后重试');
    }

    const exe = this.findClaudeExe();
    if (!exe) throw new Error('未找到 Claude Desktop 内置 claude.exe');
    const now = Date.now();
    const oldCli = rec.cliSessionId;
    const newCli = crypto.randomUUID();
    let latestRaw: Record<string, unknown> = rec.raw;
    try {
      if (fs.existsSync(rec.filePath)) {
        latestRaw = JSON.parse(fs.readFileSync(rec.filePath, 'utf8')) as Record<string, unknown>;
      }
    } catch {}
    const priorIds = Array.isArray(latestRaw.priorCliSessionIds)
      ? [...(latestRaw.priorCliSessionIds as unknown[])]
      : [];
    if (!priorIds.includes(oldCli)) priorIds.push(oldCli);
    const priorLeft = {
      ...((latestRaw.priorCliSessionLeftAt as Record<string, unknown> | undefined) || {}),
      [oldCli]: now,
    };
    const edges = Array.isArray(latestRaw.rewindEdges) ? [...(latestRaw.rewindEdges as unknown[])] : [];
    edges.push({
      id: crypto.randomUUID(),
      parent: oldCli,
      child: newCli,
      at: now,
      cwd: rec.cwd,
      forkPoint: rewind.forkPoint,
    });
    const modelId = payload.modelId || rec.model;
    const effort = payload.effort || rec.effort;
    const permissionMode = payload.permissionModeId || rec.permissionMode || this.preferredNewPermissionMode || 'bypassPermissions';
    const oldTranscriptDir = path.dirname(transcriptPath);
    const rollbackKeys = [
      'cliSessionId',
      'priorCliSessionIds',
      'priorCliSessionLeftAt',
      'rewindEdges',
      'turnWrapUp',
      'lastActivityAt',
      'lastTurnEdgeAt',
      'latestUserFrameAt',
      'lastFocusedAt',
      'permissionMode',
      'bypassChosenInApp',
      'model',
      'effort',
      'completedTurns',
    ];
    const restoreForkMetadata = () => {
      rec.cliSessionId = oldCli;
      this.transcriptIndex.delete(newCli);
      this.updateRunMarker(rec.sessionId, null);
      const rollback: Record<string, unknown> = {};
      for (const key of rollbackKeys) rollback[key] = latestRaw[key];
      this.updateDesktopMetadata(rec, rollback);
    };
    const saved = this.updateDesktopMetadata(rec, {
      cliSessionId: newCli,
      priorCliSessionIds: priorIds,
      priorCliSessionLeftAt: priorLeft,
      rewindEdges: edges,
      turnWrapUp: undefined,
      lastActivityAt: now,
      lastTurnEdgeAt: now,
      latestUserFrameAt: now,
      lastFocusedAt: now,
      permissionMode,
      bypassChosenInApp: permissionMode === 'bypassPermissions',
      ...(modelId ? { model: modelId } : {}),
      ...(effort ? { effort } : {}),
    });
    if (!saved) throw new Error('无法更新 Claude Desktop 会话元数据');
    rec.cliSessionId = newCli;
    const newTranscriptPath = path.join(oldTranscriptDir, `${newCli}.jsonl`);
    this.transcriptIndex.set(newCli, newTranscriptPath);
    let run: ActiveRun;
    try {
      run = this.spawnClaudeTurn(rec, text, 'resume', modelId, effort, permissionMode, {
        forkFrom: { cliSessionId: oldCli, forkPoint: rewind.forkPoint },
        preSendMessageCount: targetIdx,
      });
    } catch (err) {
      restoreForkMetadata();
      throw err;
    }

    let forkLastSig = '';
    let forkLastCount = 0;
    const hasForkedTranscript = (): boolean => {
      try {
        if (!fs.existsSync(newTranscriptPath)) return false;
        const st = fs.statSync(newTranscriptPath);
        if (st.size === 0) return false;
        const sig = `${st.mtimeMs}:${st.size}`;
        if (sig === forkLastSig) return forkLastCount > targetIdx;
        forkLastSig = sig;
        const cached = this.parsedCache.get(newTranscriptPath);
        let parsed: ReturnType<typeof parseClaudeTranscriptJsonl>;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          parsed = cached.parsed;
        } else {
          parsed = parseClaudeTranscriptJsonl(fs.readFileSync(newTranscriptPath, 'utf8'));
          this.cacheParsedTranscript(newTranscriptPath, st.mtimeMs, st.size, parsed);
        }
        forkLastCount = parsed.messages.length;
        return forkLastCount > targetIdx;
      } catch {
        return false;
      }
    };
    let forkReady = false;
    let forkFailure = '';
    const waitDeadline = Date.now() + 10_000;
    while (Date.now() < waitDeadline) {
      if (hasForkedTranscript()) {
        forkReady = true;
        break;
      }
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 220)),
        run.exited.then(() => true),
      ]);
      if (exited) {
        if (hasForkedTranscript()) {
          forkReady = true;
        } else {
          forkFailure = run.assistantMessage.error || 'Claude 进程已提前退出';
        }
        break;
      }
    }
    if (!forkReady) {
      if (run) run.forkPending = true;
      if (run && this.activeRuns.get(rec.sessionId) === run) {
        this.cancelTurn(rec.sessionId);
        await Promise.race([run.exited, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
      }
      restoreForkMetadata();
      try {
        if (fs.existsSync(newTranscriptPath)) fs.unlinkSync(newTranscriptPath);
      } catch {}
      throw new Error(`编辑消息失败：${forkFailure || '新会话记录未生成，已恢复原会话'}`);
    }
    if (run) run.forkPending = false;
    const detail = await this.getSessionDetail(rec.sessionId, { limit: 60 }).catch(() => undefined);
    if (detail) this.events?.onSessionUpdated(detail);
    return { detail };
  }

  async createSession(payload: CreateSessionPayload): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const dir = this.getSessionsDir();
    if (!dir) throw new Error('未找到本机 Claude Desktop 会话目录');

    const wantsNoFolder = payload.projectId === CLAUDE_NO_FOLDER_ID;
    let cwd = '';
    if (!wantsNoFolder) {
      for (const candidate of [payload.projectPath, payload.projectId]) {
        if (!candidate || candidate === CLAUDE_NO_FOLDER_ID) continue;
        if (isLegacyNoProjectFolder(candidate)) continue;
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            cwd = candidate;
            break;
          }
        } catch {}
      }
    }
    if (!cwd) {
      // 选「无项目」、未选项目或项目目录无效时一律落 Claude 内置 scratch 工作区（自动定期清理），
      // 不再回退到旧的 <默认项目根>/无项目 真实文件夹。
      const acct = path.basename(path.dirname(dir));
      const org = path.basename(dir);
      cwd = buildScratchWorkspaceDir(this.getClaude3pRoot(), acct, org);
    }

    if (!fs.existsSync(cwd)) {
      fs.mkdirSync(cwd, { recursive: true });
    }

    const now = Date.now();
    const sessionId = `local_${crypto.randomUUID()}`;
    const cliSessionId = crypto.randomUUID();
    const settings = this.readClaudeSettings();
    const model =
      payload.modelId ||
      this.loadModels(this.readDesktopSessionRecords()).defaultModelId ||
      'claude-sonnet-5-5';
    const effort = payload.effort || settings.effort || 'max';
    const permissionMode = payload.permissionModeId || this.preferredNewPermissionMode || 'bypassPermissions';
    const explicitTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    const title = explicitTitle || payload.text.trim().split(/\r?\n/)[0].slice(0, 42).trim() || '新会话';

    const filePath = path.join(dir, `${sessionId}.json`);
    const metaJson: Record<string, unknown> = {
      recordKind: 'ccd',
      sessionId,
      cliSessionId,
      cwd,
      originCwd: cwd,
      gitAnchorsFolderRealpath: cwd,
      folderPlace: { cwd, realPath: cwd },
      createdAt: now,
      lastActivityAt: now,
      latestUserFrameAt: now,
      lastTurnEdgeAt: now,
      lastFocusedAt: now,
      model,
      effort,
      isArchived: false,
      titleSetAtMs: now,
      title,
      titleSource: explicitTitle ? 'user' : 'auto',
      autoTitlePending: !explicitTitle,
      permissionMode,
      bypassChosenInApp: permissionMode === 'bypassPermissions',
      appSpokeLast: true,
      completedTurns: 0,
    };

    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(metaJson), 'utf8');
    fs.renameSync(tmp, filePath);
    this.desktopRecordsCache = null;

    const rec: ClaudeDesktopRecord = {
      filePath,
      sessionId,
      cliSessionId,
      cwd,
      model,
      effort,
      permissionMode,
      title,
      createdAt: now,
      lastActivityAt: now,
      isArchived: false,
      raw: metaJson,
    };

    const verifiedDesktopPaths = (payload.desktopImages || [])
      .map((r) => path.resolve(r.path || ''))
      .filter((p) => isAllowedUploadPath(p) && fs.existsSync(p));
    const savedImgs = [...this.persistUploadedImages(payload.images), ...verifiedDesktopPaths];
    const imgPrefix =
      savedImgs.length > 0
        ? `${savedImgs.map((p) => `[Uploaded image saved at: ${p}]`).join('\n')}\n\n`
        : '';
    const newPrompt = `${imgPrefix}${payload.text.trim() || CLAUDE_IMAGE_ONLY_PROMPT}`;
    const newAttachments: NonNullable<ChatMessage['attachments']> = [
      ...buildUploadedPathImageAttachments(savedImgs),
      ...buildUploadedAttachmentsFromText(newPrompt),
    ];
    this.spawnClaudeTurn(rec, newPrompt, 'new', model, effort, permissionMode, {
      attachments: newAttachments.length > 0 ? newAttachments : undefined,
    });
    void this.getSessionDetail(sessionId, { limit: 60 })
      .then((detail) => {
        if (detail) this.events?.onSessionUpdated(detail);
      })
      .catch(() => {});
    return { sessionId: `claude:${sessionId}` };
  }

  async cancelTurn(nativeId: string): Promise<void> {
    const run = this.activeRuns.get(nativeId);
    bridgeLog('claude', `cancelTurn session=${nativeId} hasRun=${Boolean(run)} pid=${run?.child.pid ?? '-'}`);
    if (!run) {
      // Also cancel a pending auto-resume marker so a stopped/failed turn does not resume later.
      if (this.hasPendingRunMarker(nativeId)) {
        this.updateRunMarker(nativeId, null);
        this.events?.onSnapshotDirty();
      }
      return;
    }
    run.cancelledByUser = true;
    if (run.closeTimer) clearTimeout(run.closeTimer);
    if (run.forceKillTimer) clearTimeout(run.forceKillTimer);
    if (run.watchdogTimer) clearInterval(run.watchdogTimer);
    const rec = this.findRecord(nativeId);
    const cliSessionId = run.cliSessionId || rec?.cliSessionId || '';
    // Record the user's Stop immediately: suppresses "interrupted" notices and list flags even if the
    // CLI is killed before it can append its own `[Request interrupted by user]` transcript marker.
    this.recordRunOutcome(nativeId, {
      sessionId: nativeId,
      cliSessionId,
      at: Date.now(),
      afterUserTs: run.turnPromptTs,
      kind: 'cancelled',
      reason: '用户已停止本轮',
    });
    this.updateRunMarker(nativeId, null);
    try {
      if (run.child.stdin?.writable) {
        run.child.stdin.write(
          `${JSON.stringify({
            type: 'control_request',
            request_id: `int-${Date.now()}`,
            request: { subtype: 'interrupt', cancel_queued: true },
          })}\n`
        );
        run.child.stdin.end();
      }
    } catch {}
    // Give claude.exe a short grace window to flush the cancel marker/result and exit gracefully;
    // only force-kill if it does not respond.
    let graceTimer: NodeJS.Timeout | null = null;
    const exitedGracefully = await Promise.race([
      run.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), 900);
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    if (!exitedGracefully) {
      try {
        run.child.kill();
      } catch {}
      await Promise.race([
        run.exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 350);
          t.unref?.();
        }),
      ]);
    }
    if (this.activeRuns.get(nativeId) === run) {
      // Close event did not fire (or is late): detach so the session is not stuck running.
      this.activeRuns.delete(nativeId);
      this.updateRunMarker(nativeId, null);
    }
    this.events?.onSnapshotDirty();
    const detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
    if (detail) this.events?.onSessionUpdated(detail);
  }

  async annotateSession(nativeId: string, payload: AnnotateSessionPayload): Promise<void> {
    const rec = this.findRecord(nativeId);
    const nextTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (typeof payload.unread === 'boolean') {
      if (!rec) throw new Error('找不到 Claude Desktop 会话记录，无法更新未读状态');
      if (payload.unread) {
        // Desktop criterion: unread while lastActivityAt > lastFocusedAt. Move the focus stamp just
        // before the last activity so both phone and desktop compute unread from native fields.
        const lastActivity = Number(rec.raw.lastActivityAt || 0) || rec.createdAt || Date.now();
        const focused = Math.max(1, lastActivity - 1);
        if (!this.updateDesktopMetadata(rec, { lastFocusedAt: focused })) {
          throw new Error('写入 Claude Desktop 未读状态失败');
        }
      } else {
        const now = Date.now();
        if (!this.updateDesktopMetadata(rec, { lastFocusedAt: now })) {
          throw new Error('写入 Claude Desktop 已读状态失败');
        }
      }
    }
    if (nextTitle || typeof payload.archived === 'boolean') {
      if (!rec) {
        throw new Error(nextTitle ? '重命名失败：找不到 Claude Desktop 会话记录' : '归档失败：找不到 Claude Desktop 会话记录');
      }
      const saved = this.updateDesktopMetadata(rec, {
        ...(nextTitle ? { title: nextTitle, titleSource: 'user', autoTitlePending: false } : {}),
        ...(typeof payload.archived === 'boolean' ? { isArchived: payload.archived } : {}),
      });
      if (!saved) {
        throw new Error(nextTitle ? '重命名失败：无法保存到 Claude Desktop 会话' : '归档失败：无法保存到 Claude Desktop 会话');
      }
    }
    setLocalAnnotation(`claude:${nativeId}`, {
      pinned: payload.pinned,
      ...(nextTitle ? { title: nextTitle } : {}),
      archived: payload.archived,
    });
    this.events?.onSnapshotDirty();
  }

  async setPermissionMode(
    nativeId: string | null,
    permissionModeId: string
  ): Promise<{ permissionModeId: string; label?: string }> {
    const allowed = this.discoverPermissionModes(this.findClaudeExe());
    if (!allowed.some((m) => m.id === permissionModeId)) {
      throw new Error(`不支持的 Claude Code 权限模式: ${permissionModeId}`);
    }
    this.preferredNewPermissionMode = permissionModeId;
    if (nativeId) {
      const rec = this.findRecord(nativeId);
      if (rec) {
        this.updateDesktopMetadata(rec, {
          permissionMode: permissionModeId,
          bypassChosenInApp: permissionModeId === 'bypassPermissions',
        });
        const active = this.activeRuns.get(rec.sessionId);
        if (active && active.child.stdin?.writable && !active.child.killed) {
          try {
            active.child.stdin.write(
              `${JSON.stringify({
                type: 'control_request',
                request_id: `perm-${Date.now()}`,
                request: { subtype: 'set_permission_mode', mode: permissionModeId },
              })}\n`
            );
          } catch {}
        }
      }
    }
    this.events?.onSnapshotDirty();
    return { permissionModeId, label: claudePermissionLabel(permissionModeId) };
  }

  async markRead(nativeId: string): Promise<void> {
    const rec = this.findRecord(nativeId);
    if (!rec) throw new Error('找不到 Claude Desktop 会话记录');
    const now = Date.now();
    if (!this.updateDesktopMetadata(rec, { lastFocusedAt: now })) {
      throw new Error('写入 Claude Desktop 已读状态失败');
    }
  }

  async askSideQuestion(nativeId: string, payload: SideQuestionPayload): Promise<SideQuestionResult> {
    const rec = this.findRecord(nativeId);
    if (!rec) throw new Error(`找不到 Claude Desktop 会话: ${nativeId}`);
    const rawQuestion = (payload.question || '').trim();
    const verifiedDesktopPaths = (payload.desktopImages || [])
      .map((r) => path.resolve(r.path || ''))
      .filter((p) => isAllowedUploadPath(p) && fs.existsSync(p));
    const savedImgs = [...this.persistUploadedImages(payload.images), ...verifiedDesktopPaths];
    const uploadedFilePaths = [
      ...extractUploadedFilesFromText(rawQuestion).map((r) => r.path),
      ...extractUploadedVideosFromText(rawQuestion).map((r) => r.path),
    ]
      .filter((p): p is string => Boolean(p))
      .map((p) => path.resolve(p))
      .filter((p) => isAllowedUploadPath(p) && fs.existsSync(p));
    const hasAttachments = savedImgs.length > 0 || uploadedFilePaths.length > 0;
    const question = rawQuestion || (savedImgs.length > 0 ? CLAUDE_IMAGE_ONLY_PROMPT : '');
    if (!question) throw new Error('请输入侧边问题内容');

    // 1. Fast path: if a bridge claude.exe child is live, use Claude Desktop's native `side_question` control_request!
    // It is text-only and inherits the live process's model/effort, so attachments or an explicit different
    // model/effort choice fall through to the isolated fork (which can Read uploaded images/files cleanly).
    const active = this.activeRuns.get(rec.sessionId);
    const currentUpstreamState = this.readDesktopUpstreamState();
    const currentUpstreamSig = claudeUpstreamSignature(currentUpstreamState);
    const wantsDifferentEffort = Boolean(payload.effort && active?.effort && payload.effort !== active.effort);
    const wantsDifferentModel = Boolean(payload.modelId && active?.modelId && payload.modelId !== active.modelId);
    const wantsDifferentUpstream = Boolean(active?.upstreamSig && active.upstreamSig !== currentUpstreamSig);
    if (
      active &&
      !hasAttachments &&
      !wantsDifferentEffort &&
      !wantsDifferentModel &&
      !wantsDifferentUpstream &&
      active.child.stdin?.writable &&
      !active.child.killed
    ) {
      const reqId = `sq-${crypto.randomUUID()}`;
      try {
        const res = await new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => {
            active.pendingControlRequests.delete(reqId);
            reject(new Error('Side question timed out'));
          }, 45_000);
          active.pendingControlRequests.set(reqId, { resolve, reject, timer });
          const historyPayload = (payload.history || []).map((h) => ({ role: h.role, content: h.content }));
          active.child.stdin!.write(
            `${JSON.stringify({
              type: 'control_request',
              request_id: reqId,
              request: {
                subtype: 'side_question',
                question,
                ...(historyPayload.length > 0 ? { history: historyPayload } : {}),
              },
            })}\n`
          );
        });
        if (typeof res.response === 'string' && res.response.trim()) {
          return {
            answer: res.response.trim(),
            modelLabel: payload.modelId || rec.model,
            synthetic: Boolean(res.synthetic),
          };
        }
      } catch {
        // Fall through cleanly to isolated fork below
      }
    }

    // 2. Isolated fork path (matching Claude Desktop `["fork","--fork-session","--no-session-persistence"]`!)
    const exe = this.findClaudeExe();
    if (!exe) throw new Error('未找到 Claude Desktop 内置 claude.exe');
    const cwd = rec.cwd && fs.existsSync(rec.cwd) ? rec.cwd : os.homedir();
    const historyCtx =
      payload.history && payload.history.length > 0
        ? `Previous side-question exchange:\n${payload.history
            .slice(-6)
            .map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 800)}`)
            .join('\n')}\n\n`
        : '';
    const imgPrefix =
      savedImgs.length > 0
        ? `${savedImgs.map((p) => `[Uploaded image saved at: ${p}]`).join('\n')}\n\n`
        : '';
    const prompt = `${historyCtx}[Side Question — answer concisely based on the current conversation context and any attached images/files without modifying files]\n${imgPrefix}${question}`;

    const args = [
      '--print',
      '--resume',
      rec.cliSessionId,
      '--fork-session',
      '--no-session-persistence',
      '--output-format',
      'json',
      '--max-turns',
      hasAttachments ? '6' : '3',
      '--permission-mode',
      'plan',
    ];
    if (hasAttachments) {
      const addDirs = new Set<string>();
      for (const p of [...savedImgs, ...uploadedFilePaths]) {
        const dir = path.dirname(p);
        if (dir && fs.existsSync(dir)) addDirs.add(dir);
      }
      if (fs.existsSync(DEFAULT_UPLOADS_DIR)) addDirs.add(DEFAULT_UPLOADS_DIR);
      for (const d of addDirs) {
        args.push('--add-dir', d);
      }
    }
    const effectiveModel = payload.modelId || rec.model;
    const { upstream, officialSelected } = currentUpstreamState;
    const cliModel = resolveClaudeUpstreamModelId(effectiveModel, upstream, { officialSelected });
    if (cliModel && !cliModel.startsWith('-') && !/[\r\n\0]/.test(cliModel)) args.push('--model', cliModel);
    const effectiveEffort = payload.effort || rec.effort;
    if (effectiveEffort && /^(low|medium|high|max|xhigh|minimal)$/i.test(effectiveEffort)) args.push('--effort', effectiveEffort);

    const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
    let tempSettingsFile: string | null = null;
    if (upstream) {
      const upstreamEnv = buildClaudeUpstreamEnv(upstream, cliModel);
      const overrideSettings = { env: upstreamEnv };
      const cfgDir = CLAUDE_TEMP_SETTINGS_DIR;
      fs.mkdirSync(cfgDir, { recursive: true });
      tempSettingsFile = path.join(cfgDir, `sq-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tempSettingsFile, JSON.stringify(overrideSettings), { encoding: 'utf8', mode: 0o600 });
      args.push('--settings', tempSettingsFile);
      Object.assign(spawnEnv, upstreamEnv);
      if (upstream.apiKeyField === 'ANTHROPIC_API_KEY') delete spawnEnv.ANTHROPIC_AUTH_TOKEN;
      else delete spawnEnv.ANTHROPIC_API_KEY;
    } else if (officialSelected) {
      const cleanEnv = buildClaudeOfficialCleanEnv();
      const cfgDir = CLAUDE_TEMP_SETTINGS_DIR;
      fs.mkdirSync(cfgDir, { recursive: true });
      tempSettingsFile = path.join(cfgDir, `sq-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tempSettingsFile, JSON.stringify({ env: cleanEnv }), { encoding: 'utf8', mode: 0o600 });
      args.push('--settings', tempSettingsFile);
      for (const key of Object.keys(cleanEnv)) delete spawnEnv[key];
    }

    const timeoutMs = hasAttachments ? 75_000 : 60_000;
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: spawnEnv });
        let out = '';
        let err = '';
        const outDecoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          reject(new Error('Side question 响应超时'));
        }, timeoutMs);
        child.stdout?.on('data', (c: Buffer) => {
          out += outDecoder.write(c);
        });
        child.stderr?.on('data', (c: Buffer) => {
          err += errDecoder.write(c);
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (out.trim()) resolve(out);
          else reject(new Error(err.trim().slice(0, 260) || `Claude side question exited (${code})`));
        });
        try {
          child.stdin?.end(prompt);
        } catch {}
      });
      let answer = stdout.trim();
      try {
        const parsed = JSON.parse(answer) as Record<string, unknown>;
        if (typeof parsed.result === 'string' && parsed.result.trim()) {
          answer = parsed.result.trim();
        }
      } catch {}
      return { answer, modelLabel: effectiveModel };
    } finally {
      if (tempSettingsFile) {
        try {
          fs.unlinkSync(tempSettingsFile);
        } catch {}
      }
    }
  }

  async deleteSession(nativeId: string): Promise<void> {
    await this.cancelTurn(nativeId).catch(() => {});
    this.updateRunMarker(nativeId, null);
    const rec = this.findRecord(nativeId);
    if (rec && fs.existsSync(rec.filePath)) {
      fs.unlinkSync(rec.filePath);
    }
    setLocalAnnotation(`claude:${nativeId}`, { archived: true });
    this.lastIndexAt = 0;
    this.events?.onSnapshotDirty();
  }
}
