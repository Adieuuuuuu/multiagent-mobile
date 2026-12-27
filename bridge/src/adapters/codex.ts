import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import WebSocket from 'ws';
import {
  basenameFromPath,
  classifyCodexShellCommand,
  codexSkillNameFromPath,
  compactUnifiedDiff,
  computeUnifiedDiffStats,
  deriveThinkingHeadline,
  estimateBase64Bytes,
  extractUploadedFilesFromText,
  extractUploadedVideosFromText,
  formatCodexViewedImagesLabel,
  formatStepLiveStatus,
  isVisibleActivityStep,
  normalizeUploadedMediaDisplayText,
  parseCodexAgentMessage,
  summarizeShellCommandTitle,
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
  MessageDeliverable,
  MessageSegment,
  ModelOption,
  NeedsInputInfo,
  PendingApprovalOption,
  PendingQuestion,
  PermissionModeOption,
  ProjectOption,
  QuestionAnswerItem,
  QuestionItem,
  QuotaBucket,
  RunStatus,
  SendMessagePayload,
  SessionDetail,
  SessionSummary,
  SideQuestionPayload,
  SideQuestionResult,
  SubagentItem,
  TaskPlanItem,
} from '../../../shared/protocol.js';
import { isAllowedUploadPath } from '../config.js';
import { normalizeRawFileRef, resolveToolImagePreviewPath } from '../file-reader.js';
import {
  ensureNewProjectDir,
  getDefaultProjectsRoot,
  normalizeExistingFolderPath,
  removeCreatedProjectDir,
} from '../folders.js';
import { getLocalAnnotation, setLocalAnnotation } from '../local-annotations.js';
import { mediaStore } from '../media-store.js';
import { buildUploadedAttachmentsFromText } from '../uploaded-media.js';
import { collectSessionOutputFiles } from '../output-files.js';
import type { AdapterEvents, DesktopAdapter, GetSessionDetailOptions } from '../types.js';

export const CODEX_NO_PROJECT_ID = '__no_project__';

export const CODEX_PERMISSION_MODES: PermissionModeOption[] = [
  {
    id: 'read-only:on-request',
    label: 'Read-only',
    shortLabel: 'Read-only',
    description: '只读查看与分析代码，禁止修改文件或高风险执行',
    risk: 'low',
  },
  {
    id: 'workspace-write:on-request',
    label: 'Default permissions',
    shortLabel: 'Default',
    description: '工作区内可编辑，需要权限或跨目录操作前先询问',
    risk: 'medium',
  },
  {
    id: 'workspace-write:never',
    label: 'Auto (Workspace)',
    shortLabel: 'Auto',
    description: '工作区沙箱内免确认自动执行（当前桌面默认）',
    risk: 'medium',
  },
  {
    id: 'danger-full-access:never',
    label: 'Full access',
    shortLabel: 'Full access',
    description: '关闭沙箱限制与审批确认，允许完全本机访问',
    risk: 'high',
  },
];

function parseCodexPermissionId(modeId: string | undefined): {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'on-request' | 'never';
} {
  if (modeId === 'read-only:on-request') return { sandbox: 'read-only', approvalPolicy: 'on-request' };
  if (modeId === 'workspace-write:on-request') return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  if (modeId === 'danger-full-access:never') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  return { sandbox: 'workspace-write', approvalPolicy: 'never' };
}

/** v2 `turn/start.sandboxPolicy` uses camelCase type names, while `thread/start.sandbox` uses kebab-case. */
function codexTurnSandboxPolicy(sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'): {
  type: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess';
} {
  if (sandbox === 'read-only') return { type: 'readOnly' };
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  return { type: 'workspaceWrite' };
}

function normalizeCodexPermissionFromFields(sandboxRaw: unknown, approvalRaw: unknown): string {
  const sb =
    typeof sandboxRaw === 'string'
      ? sandboxRaw
      : sandboxRaw && typeof sandboxRaw === 'object' && typeof (sandboxRaw as Record<string, unknown>).type === 'string'
        ? String((sandboxRaw as Record<string, unknown>).type)
        : 'workspace-write';
  const ap = typeof approvalRaw === 'string' ? approvalRaw : 'never';
  if (sb === 'read-only') return 'read-only:on-request';
  if (sb === 'danger-full-access') return 'danger-full-access:never';
  return ap === 'never' ? 'workspace-write:never' : 'workspace-write:on-request';
}

function codexPermissionLabel(modeId: string | undefined): string | undefined {
  return CODEX_PERMISSION_MODES.find((m) => m.id === modeId)?.label;
}

function getCodexProjectlessRoot(): string {
  return path.join(os.homedir(), 'Documents', 'Codex');
}

function isCodexProjectlessCwd(cwd: string | undefined): boolean {
  if (!cwd) return true;
  const norm = path.resolve(cwd).toLowerCase();
  const root = getCodexProjectlessRoot().toLowerCase();
  const home = path.resolve(os.homedir()).toLowerCase();
  return (
    norm === root ||
    norm.startsWith(`${root}${path.sep}`) ||
    norm === home ||
    basenameFromPath(cwd) === '无项目'
  );
}

function createCodexProjectlessDir(promptText: string): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const dayDir = path.join(getCodexProjectlessRoot(), `${y}-${m}-${d}`);
  const words = (promptText || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const baseSlug = words || 'new-chat';
  let target = path.join(dayDir, baseSlug);
  if (fs.existsSync(target)) {
    target = path.join(dayDir, `${baseSlug}-${Date.now().toString(36).slice(-4)}`);
  }
  fs.mkdirSync(target, { recursive: true });
  return target;
}

/**
 * Codex enforces a cross-process single-writer lock per thread (`~/.codex/thread-writer-locks/<id>.lock`,
 * OS file lock shared by Desktop, CLI/TUI and any `codex app-server`). `0` is the minimum allowed unload delay:
 * the server evicts the thread and drops the lock as soon as our `thread/unsubscribe` arrives (measured ~10ms).
 */
const CODEX_THREAD_UNLOAD_CONFIG = { thread_unload_delay_secs: 0 };
const CODEX_RELEASING_GRACE_MS = 4000;
const CODEX_EXTERNAL_WRITER_REASON =
  '该会话正在电脑端 Codex 中打开或运行，请在电脑端停止该回合并退出 Codex（或归档该会话）后重试';
const CODEX_EXTERNAL_WRITER_ERROR =
  '该会话正在电脑端 Codex（桌面端或 CLI）中打开或运行，请在电脑端停止该回合并退出 Codex（或归档该会话）后重试';
const CODEX_EXTERNAL_STOP_ERROR =
  '该会话正在电脑端 Codex（桌面端或 CLI）中打开或运行，请在电脑端停止回合并退出 Codex（或归档该会话）后重试';

function getCodexHomeDir(): string {
  const env = process.env.CODEX_HOME?.trim();
  return env ? path.resolve(env) : path.join(os.homedir(), '.codex');
}

export function cleanCodexAutoTitle(raw: string): string {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('```'));
  for (const line of lines) {
    let title = line;
    for (let pass = 0; pass < 3; pass++) {
      const next = title
        .replace(/^title\s*[:：]\s*/i, '')
        .replace(/^#{1,6}\s*/, '')
        .replace(/^[-*+•]\s+/, '')
        .trim();
      if (next === title) break;
      title = next;
    }
    if (/^(?:here(?:'s| is)?(?: a)? title|conversation title|标题)\s*[:：]?\s*$/i.test(title)) continue;
    for (let pass = 0; pass < 3; pass++) {
      const next = title
        .replace(/^(\*\*|__)(.+)\1$/, '$2')
        .replace(/^[*_`"'“”‘’《》【】\s]+|[*_`"'“”‘’《》【】\s]+$/g, '')
        .trim();
      if (next === title) break;
      title = next;
    }
    if (title.length >= 2) return title.slice(0, 48).trim();
  }
  return '';
}

export function resolveCodexSessionTitle(name: unknown, localTitle: string | undefined, fallback: string): string {
  for (const cand of [name, localTitle, fallback]) {
    const s = typeof cand === 'string' ? cand.trim() : '';
    if (s) return s;
  }
  return 'Codex 会话';
}

interface CodexAutoTitleJob {
  prompt: string;
  model?: string;
  cwd?: string;
  rounds?: number;
  recoveries?: number;
  readRetries?: number;
}

/** Detects whether another Codex process currently holds the thread writer lock (Windows LockFileEx → EBUSY on read). */
export function isCodexThreadWriterLockHeld(threadId: string, codexHome = getCodexHomeDir()): boolean {
  if (!threadId || !/^[A-Za-z0-9_-]+$/.test(threadId)) return false;
  const lockPath = path.join(codexHome, 'thread-writer-locks', `${threadId}.lock`);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, 'r');
  } catch {
    return false;
  }
  try {
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EBUSY' || code === 'EAGAIN' || code === 'EACCES' || code === 'EPERM';
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

export interface CodexRolloutLiveState {
  active: boolean;
  turnId?: string;
  startedAtMs?: number;
}

function parseCodexLifecycleLine(lineBuf: Buffer): CodexRolloutLiveState | null {
  const line = lineBuf.toString('utf8').trim();
  if (!line.includes('"event_msg"')) return null;
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj.type !== 'event_msg') return null;
    const payload = (obj.payload as Record<string, unknown>) || {};
    const evType = String(payload.type || '');
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) || 0 : 0;
    if (evType === 'task_started' || evType === 'turn_started') {
      const started = toMs(payload.started_at, ts);
      return {
        active: true,
        turnId: typeof payload.turn_id === 'string' ? payload.turn_id : undefined,
        startedAtMs: started || ts || undefined,
      };
    }
    if (evType === 'task_complete' || evType === 'turn_complete' || evType === 'turn_aborted') {
      return { active: false };
    }
  } catch {
    // ignore partial/unparseable line
  }
  return null;
}

/**
 * Scans backwards from EOF down to `minOffset` for the latest turn lifecycle event. Returns null when no
 * lifecycle event exists in that byte range. Decodes complete lines from raw Buffers so multi-byte UTF-8
 * sequences split across chunk boundaries are never corrupted.
 */
function scanCodexRolloutLifecycle(filePath: string, minOffset: number): CodexRolloutLiveState | null {
  if (!filePath) return null;
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return null;
  }
  if (size <= minOffset) return null;
  const chunkSize = 64 * 1024;
  let fd: number | null = null;
  let pos = size;
  let carry = Buffer.alloc(0);
  try {
    fd = fs.openSync(filePath, 'r');
    while (pos > minOffset) {
      const readSize = Math.min(chunkSize, pos - minOffset);
      pos -= readSize;
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, pos);
      const combined = carry.length > 0 ? Buffer.concat([buf, carry]) : buf;
      const segs: Buffer[] = [];
      let start = 0;
      for (let i = 0; i < combined.length; i++) {
        if (combined[i] === 0x0a) {
          segs.push(combined.subarray(start, i));
          start = i + 1;
        }
      }
      const rest = combined.subarray(start);
      const atStart = pos <= minOffset;
      if (segs.length === 0 && !atStart) {
        carry = Buffer.from(combined);
        continue;
      }
      if (segs.length > 0 || atStart) {
        const restHit = parseCodexLifecycleLine(rest);
        if (restHit) return restHit;
      }
      for (let i = segs.length - 1; i >= (atStart ? 0 : 1); i--) {
        const hit = parseCodexLifecycleLine(segs[i]);
        if (hit) return hit;
      }
      if (atStart) break;
      carry = Buffer.from(segs[0]);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/** Tail-scans a rollout JSONL for the latest turn lifecycle event (`task_started` vs `task_complete`/`turn_aborted`). */
export function readCodexRolloutLiveState(filePath: string): CodexRolloutLiveState {
  return scanCodexRolloutLifecycle(filePath, 0) || { active: false };
}

function parseCodexTurnError(
  rawErr: unknown,
  fallbackResetTime?: string
): LimitAlert | null {
  if (!rawErr || typeof rawErr !== 'object') return null;
  const err = rawErr as Record<string, unknown>;
  const message = typeof err.message === 'string' ? err.message.trim() : '';
  const info = err.codexErrorInfo;
  const infoStr = typeof info === 'string' ? info : info && typeof info === 'object' ? JSON.stringify(info) : '';
  const lower = `${infoStr} ${message}`.toLowerCase();

  const isUsageLimit =
    info === 'usageLimitExceeded' ||
    info === 'sessionBudgetExceeded' ||
    info === 'apiKeySpendLimitExceeded' ||
    info === 'projectSpendLimitExceeded' ||
    info === 'organizationSpendLimitExceeded' ||
    info === 'gatewaySpendLimitExceeded' ||
    lower.includes('usage limit') ||
    lower.includes('usage_limit') ||
    lower.includes('spend limit') ||
    lower.includes('quota');
  const isRateLimit = info === 'rateLimitExceeded' || lower.includes('rate limit') || lower.includes('429');
  const isContext = info === 'contextWindowExceeded' || lower.includes('context window');

  if (!isUsageLimit && !isRateLimit && !isContext && !message) return null;

  return {
    kind: isUsageLimit ? 'quota' : isRateLimit ? 'rate_limit' : 'error',
    message: isUsageLimit
      ? message || "You've reached your Codex usage limit. Try again later."
      : isRateLimit
        ? message || 'Codex rate limit reached. Try again shortly.'
        : message || 'Codex turn failed.',
    resetTime: isUsageLimit || isRateLimit ? fallbackResetTime : undefined,
    code: typeof info === 'string' ? info : undefined,
  };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;

function sanitizeImageDataUrl(url: string | undefined, maxChars = 120_000): string | undefined {
  if (!url || url.length > maxChars) return undefined;
  return SAFE_IMAGE_DATA_URL_RE.test(url) ? url : undefined;
}

function toMs(ts: unknown, fallback = Date.now()): number {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // Codex timestamps can be Unix seconds (< 1e12) or ms
  return n < 1e12 ? n * 1000 : n;
}

function cleanCodexReasoningHeadline(text: string): string {
  return deriveThinkingHeadline(text) || 'Thinking';
}

function cleanCodexCommandDisplay(cmd: string): string {
  if (!cmd) return '';
  // Strip verbose WindowsApps / powershell.exe -Command wrapper so the real command is immediately readable!
  const psMatch = cmd.match(/(?:powershell|pwsh)(?:\.exe)?["']?\s+(?:-[A-Za-z]+\s+)*-Command\s+(.+)$/is);
  if (psMatch && psMatch[1]) {
    let inner = psMatch[1].trim();
    if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
      inner = inner.slice(1, -1).trim();
    }
    if (inner) return inner;
  }
  const cmdMatch = cmd.match(/cmd(?:\.exe)?["']?\s+\/c\s+(.+)$/is);
  if (cmdMatch && cmdMatch[1]) {
    return cmdMatch[1].trim();
  }
  return cmd.trim();
}

function unquoteCodexJsString(raw: string): string {
  if (raw.startsWith('"')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return raw.slice(1, -1).replace(/\\(["'`\\])/g, '$1');
}

/** Rollout stores newer Codex shell calls as JS snippets: `tools.exec_command({cmd:"..."})`. */
export function extractCodexExecCommand(source: string): string {
  // Scope to the exec_command/shell call when present so a `cmd:` inside an earlier string
  // literal cannot win; otherwise scan the whole snippet.
  const callMatch = /\b(?:exec_command|shell)\s*\(/.exec(source);
  const scope = callMatch ? source.slice(callMatch.index) : source;
  const scalar = /(?:^|[^\w$.])(?:"cmd"|'cmd'|cmd)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/.exec(
    scope
  );
  if (scalar) return unquoteCodexJsString(scalar[1]);
  const array = /(?:^|[^\w$.])(?:"cmd"|'cmd'|cmd)\s*:\s*\[([\s\S]*?)\]/.exec(scope);
  if (array) {
    const parts = array[1].match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g) || [];
    return parts.map(unquoteCodexJsString).join(' ').trim();
  }
  return '';
}

const CODEX_READ_RECEIPT_MIN_CREATED_AT_MS = Date.parse('2026-11-10T00:00:00Z');

export function codexUnreadFromReadState(readState: unknown, createdAtMs: number): boolean | undefined {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0 || createdAtMs < CODEX_READ_RECEIPT_MIN_CREATED_AT_MS) {
    return undefined;
  }
  if (!readState || typeof readState !== 'object') return undefined;
  const state = readState as Record<string, unknown>;
  if (typeof state.revision !== 'string' || !state.revision) return undefined;
  return state.firstUnread != null;
}

function extractCodexUserItemText(item: Record<string, unknown>): string {
  const contentArr = Array.isArray(item.content)
    ? (item.content as Array<Record<string, unknown>>)
    : Array.isArray(item.input)
      ? (item.input as Array<Record<string, unknown>>)
      : [];
  const parts: string[] = [];
  for (const c of contentArr) {
    if (c && c.type === 'text' && typeof c.text === 'string' && !isSyntheticEnvironmentBlock(c.text)) {
      parts.push(c.text);
    }
  }
  return parts.join('\n').trim();
}

export function findCodexTurnIdForUserMessage(
  turns: Array<Record<string, unknown>>,
  target: { id: string; content?: string; timestamp?: number }
): string | undefined {
  const direct = target.id.match(/^codex-u-(.+)-(\d+)$/);
  if (direct && turns.some((t) => String(t?.id || '') === direct[1])) return direct[1];

  const targetText = (target.content || '').trim();
  const targetTs = target.timestamp && target.timestamp > 0 ? target.timestamp : 0;
  let best: { turnId: string; textMatch: boolean; timeDiff: number; order: number } | undefined;
  let order = 0;
  for (const turn of turns) {
    const turnId = String(turn?.id || '');
    if (!turnId) continue;
    const items = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
    for (const item of items) {
      const type = String(item?.type || '');
      if (type !== 'userMessage' && type !== 'steeringUserMessage') continue;
      order++;
      const itemText = extractCodexUserItemText(item);
      const textMatch = Boolean(targetText) && itemText === targetText;
      const itemTs = toMs(item.completedAtMs || item.startedAtMs || turn.createdAt, 0);
      const timeDiff = targetTs > 0 && itemTs > 0 ? Math.abs(targetTs - itemTs) : Number.POSITIVE_INFINITY;
      if (!textMatch && !(timeDiff <= 2000)) continue;
      const cand = { turnId, textMatch, timeDiff, order };
      if (
        !best ||
        (cand.textMatch && !best.textMatch) ||
        (cand.textMatch === best.textMatch && cand.timeDiff < best.timeDiff) ||
        (cand.textMatch === best.textMatch && cand.timeDiff === best.timeDiff && cand.order > best.order)
      ) {
        best = cand;
      }
    }
  }
  return best?.turnId;
}

export function isSyntheticEnvironmentBlock(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith('<environment_context>') ||
    t.startsWith('<permissions instructions>') ||
    t.startsWith('# AGENTS.md instructions') ||
    t.startsWith('<collaboration_mode>') ||
    t.startsWith('<external_codex_apps_') ||
    t.startsWith('<recommended_plugins>') ||
    t.startsWith('<turn_aborted>') ||
    t.startsWith('<send_user_message_question_reply>') ||
    /^<image\b[^>]*>$/i.test(t) ||
    /^<\/image>$/i.test(t)
  );
}

function buildCodexQuestionItems(rawQuestions: unknown): QuestionItem[] {
  if (!Array.isArray(rawQuestions)) return [];
  const out: QuestionItem[] = [];
  rawQuestions.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') return;
    const q = raw as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) return;
    const id = typeof q.id === 'string' && q.id ? q.id : `q${i}`;
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    const optsRaw = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
    const options = optsRaw
      .map((o) => {
        if (!o || typeof o !== 'object') return null;
        const label = typeof o.label === 'string' ? o.label.trim() : '';
        if (!label) return null;
        const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
        return { id: label, label, ...(description ? { description } : {}) };
      })
      .filter((o): o is { id: string; label: string; description?: string } => Boolean(o));
    out.push({
      id,
      ...(header ? { header } : {}),
      question,
      options,
      ...(q.multiSelect === true || q.isMultiSelect === true ? { multiSelect: true } : {}),
      allowOther: q.isOther === true || options.length === 0,
      allowSkip: true,
      ...(q.isSecret === true ? { secret: true } : {}),
    });
  });
  return out;
}

export function buildCodexUserInputAnswers(
  question: PendingQuestion,
  answersInput: QuestionAnswerItem[]
): Record<string, { answers: string[] }> {
  const answers: Record<string, { answers: string[] }> = {};
  for (const q of question.questions || []) {
    const item = answersInput.find((a) => a && a.questionId === q.id);
    const labels: string[] = [];
    if (item && item.skipped !== true) {
      for (const oid of item.optionIds || []) {
        const opt = q.options.find((o) => o.id === oid);
        if (opt && !labels.includes(opt.label)) labels.push(opt.label);
      }
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (text && !labels.includes(text)) labels.push(text);
    }
    answers[q.id] = { answers: labels };
  }
  return answers;
}

export function buildCodexAsyncQuestions(rawQuestions: unknown): QuestionItem[] {
  if (!Array.isArray(rawQuestions)) return [];
  const out: QuestionItem[] = [];
  rawQuestions.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') return;
    const q = raw as Record<string, unknown>;
    const question =
      (typeof q.question === 'string' && q.question.trim()) ||
      (typeof q.title === 'string' && q.title.trim()) ||
      '';
    if (!question) return;
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    const optsRaw = Array.isArray(q.options) ? (q.options as unknown[]) : [];
    const options = optsRaw
      .map((o, oi) => {
        if (typeof o === 'string') {
          const label = o.trim();
          return label ? { id: `o${oi}`, label } : null;
        }
        if (!o || typeof o !== 'object') return null;
        const rec = o as Record<string, unknown>;
        const label =
          (typeof rec.label === 'string' && rec.label.trim()) ||
          (typeof rec.text === 'string' && rec.text.trim()) ||
          '';
        if (!label) return null;
        const description = typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined;
        return { id: typeof rec.id === 'string' && rec.id ? rec.id : `o${oi}`, label, ...(description ? { description } : {}) };
      })
      .filter((o): o is { id: string; label: string; description?: string } => Boolean(o));
    out.push({
      id: `q${i}`,
      ...(header ? { header } : {}),
      question,
      options,
      ...(q.multiSelect === true || q.isMultiSelect === true || q.multiple === true ? { multiSelect: true } : {}),
      allowOther: true,
      allowSkip: true,
    });
  });
  return out;
}

export function buildCodexAsyncReplyText(question: PendingQuestion, answersInput: QuestionAnswerItem[]): string {
  const lines: string[] = [];
  for (const q of question.questions || []) {
    const item = answersInput.find((a) => a && a.questionId === q.id);
    const parts: string[] = [];
    if (item && item.skipped !== true) {
      for (const oid of item.optionIds || []) {
        const opt = q.options.find((o) => o.id === oid);
        if (opt && !parts.includes(opt.label)) parts.push(opt.label);
      }
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (text && !parts.includes(text)) parts.push(text);
    }
    if (parts.length === 0) continue;
    lines.push(q.question ? `${q.question}：${parts.join('，')}` : parts.join('，'));
  }
  if (lines.length === 0) return '先跳过这个问题，按你的判断继续。';
  return lines.join('\n');
}

export function buildCodexPendingQuestion(
  params: Record<string, unknown>,
  requestId: string | number,
  ts: number,
  answerable = true
): PendingQuestion | undefined {
  const questions = buildCodexQuestionItems(params.questions);
  if (questions.length === 0) {
    const fallbackPrompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
    if (!fallbackPrompt) return undefined;
    questions.push({
      id: 'q0',
      question: fallbackPrompt,
      options: [],
      allowOther: true,
      allowSkip: true,
    });
  }
  return {
    id: `codex-req-${String(requestId)}`,
    source: 'tool',
    title: questions[0].question.slice(0, 120),
    ts,
    answerable,
    ...(answerable ? {} : { readonlyReason: '该问题由 Codex 桌面端发起，请在电脑端 Codex 中回答' }),
    questions,
  };
}

/**
 * Build the approval card + JSON-RPC result map from the real `availableDecisions` the Codex app-server
 * offers for this request (e.g. `accept`, `{acceptWithExecpolicyAmendment: ...}`, `cancel`).
 */
export function buildCodexApprovalRequestInfo(
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval',
  params: Record<string, unknown>,
  requestId: number | string,
  ts: number
): { question: PendingQuestion; decisions: Record<string, unknown> } {
  const isCommand = method === 'item/commandExecution/requestApproval';
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  const rawCommand = typeof params.command === 'string' ? params.command.trim() : '';
  const grantRoot = typeof params.grantRoot === 'string' ? params.grantRoot.trim() : '';
  const rawPreview = isCommand ? (rawCommand ? `$ ${rawCommand}` : '') : grantRoot ? `目录: ${grantRoot}` : '';
  const preview = rawPreview
    ? rawPreview.length > 1200
      ? `${rawPreview.slice(0, 1200)}\n…（已截断，共 ${rawPreview.length} 字符）`
      : rawPreview
    : undefined;

  const rawDecisions = Array.isArray(params.availableDecisions) ? (params.availableDecisions as unknown[]) : [];
  const offered =
    rawDecisions.length > 0
      ? rawDecisions
      : isCommand
        ? ['accept', 'decline']
        : ['accept', 'acceptForSession', 'decline', 'cancel'];

  const options: PendingApprovalOption[] = [];
  const decisions: Record<string, unknown> = {};
  const add = (id: string, label: string, description: string | undefined, result: Record<string, unknown>) => {
    if (decisions[id]) return;
    decisions[id] = result;
    options.push({ id, label, ...(description ? { description } : {}) });
  };
  for (const entry of offered) {
    if (entry === 'accept') {
      add('allow', '批准', '仅允许这一次', { decision: 'accept' });
    } else if (entry === 'acceptForSession') {
      add('accept_session', '本会话始终允许', '本会话内同类请求不再询问', { decision: 'acceptForSession' });
    } else if (entry === 'decline') {
      add('decline', '拒绝', '拒绝这次操作，让 Codex 继续', { decision: 'decline' });
    } else if (entry === 'cancel') {
      add('cancel', '拒绝并中断本轮', '拒绝这次操作并立即停止本回合', { decision: 'cancel' });
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      if ('acceptWithExecpolicyAmendment' in obj) {
        const rawAmend =
          (obj.acceptWithExecpolicyAmendment as Record<string, unknown> | undefined)?.execpolicy_amendment ??
          params.proposedExecpolicyAmendment;
        const amendment = Array.isArray(rawAmend) ? rawAmend : [];
        add('accept_execpolicy', '始终允许此命令', '以后匹配此命令时不再询问', {
          decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } },
        });
      }
    }
  }
  if (options.length === 0) {
    add('allow', '批准', '仅允许这一次', { decision: 'accept' });
    add('decline', '拒绝', '拒绝这次操作，让 Codex 继续', { decision: 'decline' });
  }

  const question: PendingQuestion = {
    id: `codex-approval-${String(requestId)}`,
    source: 'approval',
    title: isCommand ? '需要你批准执行命令' : '需要你批准修改文件',
    ts,
    answerable: true,
    approval: {
      toolName: isCommand ? 'command' : 'fileChange',
      ...(preview ? { preview } : {}),
      ...(reason ? { reason: reason.slice(0, 300) } : {}),
      options,
    },
  };
  return { question, decisions };
}

export function buildCodexApprovalPendingQuestion(
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval',
  params: Record<string, unknown>,
  requestId: number | string,
  ts: number
): PendingQuestion {
  return buildCodexApprovalRequestInfo(method, params, requestId, ts).question;
}

export function getCodexSubagentParentId(t: Record<string, unknown>): string {
  if (typeof t.parentThreadId === 'string' && t.parentThreadId.trim()) return t.parentThreadId.trim();
  if (typeof t.attachedThreadParentId === 'string' && t.attachedThreadParentId.trim()) {
    return t.attachedThreadParentId.trim();
  }
  const inspectSource = (raw: unknown): string => {
    let obj: Record<string, unknown> | null = null;
    if (raw && typeof raw === 'object') {
      obj = raw as Record<string, unknown>;
    } else if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
      } catch {
        return '';
      }
    }
    if (!obj) return '';
    const sub = (obj.subAgent || obj.subagent) as Record<string, unknown> | undefined;
    if (!sub || typeof sub !== 'object') return '';
    const spawn = (sub.thread_spawn || sub.threadSpawn) as Record<string, unknown> | undefined;
    if (!spawn || typeof spawn !== 'object') return '';
    const pid = spawn.parent_thread_id ?? spawn.parentThreadId;
    return typeof pid === 'string' && pid.trim() ? pid.trim() : '';
  };
  return inspectSource(t.source) || inspectSource(t.threadSource);
}

export function isCodexSubagentThread(t: Record<string, unknown>): boolean {
  if (getCodexSubagentParentId(t)) return true;
  const src = t.source;
  if (src && typeof src === 'object' && ('subAgent' in (src as Record<string, unknown>) || 'subagent' in (src as Record<string, unknown>))) {
    return true;
  }
  if (typeof src === 'string' && /subagent/i.test(src)) return true;
  const ts = t.threadSource;
  if (ts && typeof ts === 'object' && ('subAgent' in (ts as Record<string, unknown>) || 'subagent' in (ts as Record<string, unknown>))) {
    return true;
  }
  return false;
}

function codexCollabStatus(raw: unknown): SubagentItem['status'] | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (
    s === 'failed' ||
    s === 'errored' ||
    s === 'error' ||
    s === 'interrupted' ||
    s === 'notfound' ||
    s === 'not_found'
  ) {
    return 'failed';
  }
  if (
    s === 'running' ||
    s === 'inprogress' ||
    s === 'in_progress' ||
    s === 'pendinginit' ||
    s === 'pending_init' ||
    s === 'active' ||
    s === 'waiting' ||
    s === 'waitingonapproval' ||
    s === 'waitingonuserinput'
  ) {
    return 'running';
  }
  return 'completed';
}

function codexField(obj: Record<string, unknown>, camel: string, snake: string): unknown {
  if (obj[camel] !== undefined && obj[camel] !== null) return obj[camel];
  if (obj[snake] !== undefined && obj[snake] !== null) return obj[snake];
  return undefined;
}

interface CodexCollabUpdateResult {
  stepTitle: string;
  stepDetail?: string;
  stepStatus: 'running' | 'done' | 'error';
  changed: boolean;
}

/**
 * Applies a Codex `collabAgentToolCall` (new `agentsStates` schema + older `receiverAgents` shim)
 * onto the shared subagent map. Handles spawn/wait/send/close/resume calls so status transitions
 * (running -> completed/failed/interrupted) stay accurate across multiple tool calls.
 */
export function applyCodexCollabToolCall(
  item: Record<string, unknown>,
  itemTs: number,
  subagentsById: Map<string, SubagentItem>,
  turnSubagentIds: string[],
  fallbackKey: string
): CodexCollabUpdateResult | null {
  const toolRaw = codexField(item, 'tool', 'tool') ?? item.name ?? '';
  const tool = String(toolRaw || '').trim();
  const recvRaw = codexField(item, 'receiverThreadIds', 'receiver_thread_ids') ?? codexField(item, 'receiverThreadId', 'receiver_thread_id');
  const listedThreadIds: string[] = Array.isArray(recvRaw)
    ? (recvRaw as unknown[]).map((x) => String(x || '')).filter(Boolean)
    : typeof recvRaw === 'string' && recvRaw
      ? [recvRaw]
      : [];
  const statesRaw = codexField(item, 'agentsStates', 'agents_states');
  const states =
    statesRaw && typeof statesRaw === 'object' ? (statesRaw as Record<string, Record<string, unknown>>) : {};
  const stateThreadIds = Object.keys(states).filter(Boolean);
  const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
  const receiverAgentsRaw = codexField(item, 'receiverAgents', 'receiver_agents');
  const receiverAgents = Array.isArray(receiverAgentsRaw)
    ? (receiverAgentsRaw as Array<Record<string, unknown> | string>)
    : [];
  const roleByThread = new Map<string, string>();
  const roleTypeByThread = new Map<string, string>();
  const roleByIndex: string[] = [];
  for (const ra of receiverAgents) {
    if (typeof ra === 'string') {
      roleByIndex.push(ra.trim());
      continue;
    }
    if (!ra || typeof ra !== 'object') {
      roleByIndex.push('');
      continue;
    }
    const raObj = ra as Record<string, unknown>;
    const tid = String(raObj.threadId ?? raObj.thread_id ?? raObj.id ?? '').trim();
    const typeLabel = String(raObj.agentRole ?? raObj.agent_role ?? raObj.role ?? '').trim();
    const label = String(
      raObj.agentNickname ??
        raObj.agent_nickname ??
        raObj.nickname ??
        raObj.agentRole ??
        raObj.agent_role ??
        raObj.role ??
        raObj.name ??
        ''
    ).trim();
    roleByIndex.push(label);
    if (tid && label) roleByThread.set(tid, label);
    if (tid && typeLabel) roleTypeByThread.set(tid, typeLabel);
  }
  const isList = tool === 'listAgents' || tool === 'list_agents';
  const createsAgent =
    !tool ||
    tool === 'spawnAgent' ||
    tool === 'spawn_agent' ||
    tool === 'resumeAgent' ||
    tool === 'resume_agent' ||
    tool === 'subagent';
  let targetIds: string[] =
    listedThreadIds.length > 0
      ? listedThreadIds
      : stateThreadIds.length > 0
        ? stateThreadIds
        : createsAgent
          ? [fallbackKey]
          : [];
  if (isList) {
    // listAgents may report state for existing agents only; never create synthetic entries.
    targetIds = targetIds.filter((tid) => subagentsById.has(tid));
  }
  const itemStatus = codexCollabStatus(item.status);
  const itemStepStatus: 'running' | 'done' | 'error' =
    item.status === 'failed'
      ? 'error'
      : item.status === 'inProgress' || item.status === 'running'
        ? 'running'
        : 'done';
  let firstRole = '';
  let changed = false;
  for (let idx = 0; idx < targetIds.length; idx++) {
    const tid = targetIds[idx];
    const existing = subagentsById.get(tid);
    if (!existing && !createsAgent && !listedThreadIds.includes(tid) && !stateThreadIds.includes(tid)) continue;
    const isRealThread = !tid.startsWith('codex-sub-');
    const stateObj = states[tid];
    const stateStatus = codexCollabStatus(stateObj?.status);
    const stateMsg =
      stateObj && typeof stateObj.message === 'string' && stateObj.message.trim()
        ? stateObj.message.trim()
        : '';
    const receiverRole = roleByThread.get(tid) || roleByIndex[idx] || '';
    const itemRole = String(
      codexField(item, 'agentNickname', 'agent_nickname') ??
        codexField(item, 'agentRole', 'agent_role') ??
        item.role ??
        ''
    ).trim();
    const fallbackRole =
      tool && !/^(spawnAgent|spawn_agent|resumeAgent|resume_agent|wait|sendMessage|send_message|sendInput|send_input|closeAgent|close_agent|resume|subagent|subagentToolCall)$/i.test(tool)
        ? tool
        : '';
    const roleLabel = receiverRole || itemRole || fallbackRole || 'Subagent';
    if (!firstRole) firstRole = existing?.role && existing.role !== 'Subagent' ? existing.role : roleLabel;
    // `thread/read` rebuilds turns from persisted items and can return items out of chronological order
    // across turns; an older event must never overwrite a newer status/preview.
    const staleItem = Boolean(existing && itemTs > 0 && (existing.updatedAt || 0) > itemTs);
    const computedStatus: SubagentItem['status'] =
      stateStatus ||
      (existing && (tool === 'wait' || tool === 'listAgents' || tool === 'list_agents') ? existing.status : null) ||
      itemStatus ||
      existing?.status ||
      (createsAgent ? 'running' : 'completed');
    const status: SubagentItem['status'] = staleItem && existing ? existing.status : computedStatus;
    const startedRaw = codexField(item, 'startedAtMs', 'started_at_ms');
    const next: SubagentItem = {
      ...(existing || {}),
      id: tid,
      ...(isRealThread ? { sessionId: `codex:${tid}`, agentId: tid } : {}),
      role: existing && existing.role && existing.role !== 'Subagent' ? existing.role : roleLabel.slice(0, 80),
      typeName:
        roleTypeByThread.get(tid) ||
        (typeof itemRole === 'string' && itemRole) ||
        existing?.typeName ||
        'codex',
      canStop: false,
      status,
      ...(stateMsg && !staleItem ? { preview: stateMsg.slice(0, 360) } : {}),
      ...(prompt && !existing?.promptPreview ? { promptPreview: prompt.slice(0, 280) } : {}),
      startedAt: existing?.startedAt || toMs(startedRaw, itemTs),
      updatedAt: Math.max(existing?.updatedAt || 0, itemTs),
    };
    subagentsById.set(tid, next);
    if (!turnSubagentIds.includes(tid)) turnSubagentIds.push(tid);
    changed = changed || !existing || existing.status !== next.status || existing.preview !== next.preview;
  }
  if (isList && !changed) return null;
  return {
    stepTitle: `Subagent: ${firstRole || tool || 'subagent'}`,
    stepDetail: prompt ? prompt.slice(0, 1000) : undefined,
    stepStatus: itemStepStatus,
    changed,
  };
}

function applyCodexSubAgentActivity(
  item: Record<string, unknown>,
  itemTs: number,
  subagentsById: Map<string, SubagentItem>,
  turnSubagentIds: string[]
): void {
  const aid = String(codexField(item, 'agentThreadId', 'agent_thread_id') ?? '').trim();
  if (!aid) return;
  const kind = String(item.kind || '').trim().toLowerCase();
  const agentPath = String(codexField(item, 'agentPath', 'agent_path') ?? '').trim();
  const existing = subagentsById.get(aid);
  // Persisted items can arrive out of chronological order across turns in `thread/read`; keep the
  // newest event authoritative so a stale `interacted` never flips a completed subagent back to running.
  const staleEvent = Boolean(existing && itemTs > 0 && (existing.updatedAt || 0) > itemTs);
  let status: SubagentItem['status'] = existing?.status ?? 'running';
  if (!staleEvent) {
    status = 'running';
    if (kind === 'completed') status = 'completed';
    else if (kind === 'interrupted') status = 'failed';
  }
  const roleGuess =
    existing?.role && existing.role !== 'Subagent'
      ? existing.role
      : agentPath.split(/[\\/]/).filter(Boolean).pop() || 'Subagent';
  const next: SubagentItem = {
    ...(existing || {}),
    id: aid,
    sessionId: `codex:${aid}`,
    agentId: aid,
    role: roleGuess,
    typeName: existing?.typeName || 'codex',
    canStop: false,
    status,
    startedAt: existing?.startedAt || itemTs,
    updatedAt: Math.max(existing?.updatedAt || 0, itemTs),
  };
  subagentsById.set(aid, next);
  if (!turnSubagentIds.includes(aid)) turnSubagentIds.push(aid);
}

/**
 * Subagent activity events only say when the parent last observed a subagent. When the parent thread is
 * idle, a subagent still marked `running` is only genuinely alive if its own thread is currently held
 * (loaded by an app-server or writer-locked by Codex Desktop/CLI); otherwise the event is stale (e.g. the
 * parent turn was interrupted before Codex recorded the subagent's completion) and must not keep the
 * session "running" forever.
 */
export function reconcileCodexSubagentLiveness(
  subagents: SubagentItem[],
  opts: { turnActiveNow: boolean; isThreadLive: (threadId: string) => boolean }
): SubagentItem[] {
  if (opts.turnActiveNow) return subagents;
  return subagents.map((sa) => {
    if (sa.status !== 'running') return sa;
    const tid = (sa.agentId || (sa.id && !sa.id.startsWith('codex-sub-') ? sa.id : '')).trim();
    if (tid && opts.isThreadLive(tid)) return sa;
    return { ...sa, status: 'completed' };
  });
}

/** Internal Codex plumbing tools that must never appear as user-facing activity rows. */
const CODEX_HIDDEN_MCP_TOOLS = new Set([
  'load_workspace_dependencies',
  'update_running_summary',
  'update_plan',
  'update_focus',
  'update_steps',
  'request_user_input',
  'requestuserinput',
  'request_user_input_async',
  'requestuserinputasync',
]);

export interface CodexTimelineEntry {
  type: 'text' | 'step' | 'image' | 'inlineImages';
  phase?: 'commentary' | 'final_answer' | 'legacy';
  text?: string;
  stepId?: string;
  /** Inline message images (indices into the assistant message's `attachments`). */
  imageIdxs?: number[];
}

/**
 * Build Codex desktop-style segments from chronological turn entries:
 * commentary narration + tool groups + one aggregated viewed-images gallery live behind the
 * "Worked for" fold (`role: 'work'`), final_answer blocks stay outside (`role: 'final'`).
 * Inline final-answer images (`inlineImages` entries) become image segments in message order.
 * Legacy turns without explicit agentMessage phases return {} unless they carry inline images,
 * so existing rendering is untouched.
 */
export function buildCodexTurnSegments(
  entries: CodexTimelineEntry[],
  stepById: Map<string, ExecutionStep>
): { segments?: MessageSegment[]; workedForFold?: boolean } {
  const hasExplicitPhases = entries.some(
    (e) => e.type === 'text' && (e.phase === 'commentary' || e.phase === 'final_answer')
  );
  const hasInlineImages = entries.some(
    (e) => e.type === 'inlineImages' && (e.imageIdxs?.length ?? 0) > 0
  );
  if (!hasExplicitPhases && !hasInlineImages) return {};
  const imageStepIds: string[] = [];
  let firstImageIdx = -1;
  entries.forEach((e, idx) => {
    if (e.type === 'image' && e.stepId) {
      imageStepIds.push(e.stepId);
      if (firstImageIdx < 0) firstImageIdx = idx;
    }
  });
  const segments: MessageSegment[] = [];
  let currentSteps: string[] = [];
  let imagesInserted = false;
  let deferImagesUntilGroupEnd = false;

  const pushImagesSegment = () => {
    if (imagesInserted || imageStepIds.length === 0) return;
    const ids = imageStepIds.filter((id) => stepById.has(id));
    if (ids.length === 0) return;
    segments.push({ stepIds: ids, role: 'work', activity: 'images' });
    imagesInserted = true;
  };
  const flushGroup = () => {
    if (currentSteps.length > 0) {
      segments.push({ stepIds: currentSteps, role: 'work', activity: 'tools' });
      currentSteps = [];
    }
    if (deferImagesUntilGroupEnd && !imagesInserted) {
      pushImagesSegment();
      deferImagesUntilGroupEnd = false;
    }
  };

  entries.forEach((entry, idx) => {
    if (entry.type === 'text') {
      flushGroup();
      const text = (entry.text || '').trim();
      if (!text) return;
      const final = entry.phase !== 'commentary';
      segments.push({ text, role: final ? 'final' : 'work' });
      return;
    }
    if (entry.type === 'inlineImages') {
      flushGroup();
      const idxs = (entry.imageIdxs || []).filter((n) => Number.isInteger(n) && n >= 0);
      if (idxs.length === 0) return;
      const final = entry.phase !== 'commentary';
      segments.push({ imageIdxs: idxs, role: final ? 'final' : 'work' });
      return;
    }
    if (entry.type === 'image') {
      if (idx === firstImageIdx) {
        if (currentSteps.length > 0) deferImagesUntilGroupEnd = true;
        else pushImagesSegment();
      }
      return;
    }
    if (!entry.stepId) return;
    const step = stepById.get(entry.stepId);
    if (!step) return;
    if (step.kind === 'thinking' || step.kind === 'status' || !isVisibleActivityStep(step)) return;
    currentSteps.push(entry.stepId);
  });
  flushGroup();
  if (!imagesInserted && imageStepIds.length > 0) pushImagesSegment();
  if (segments.length === 0) return {};
  const hasWork = segments.some(
    (s) =>
      s.role === 'work' &&
      (Boolean(s.text?.trim()) || Boolean(s.stepIds?.length) || Boolean(s.imageIdxs?.length))
  );
  const hasFinal = segments.some(
    (s) => s.role === 'final' && (Boolean(s.text?.trim()) || Boolean(s.imageIdxs?.length))
  );
  return { segments, workedForFold: hasWork && hasFinal };
}

interface CodexCommandActionInfo {
  type: 'read' | 'search' | 'list_files' | 'unknown';
  command: string;
  path?: string;
  query?: string;
  name?: string;
}

function parseCodexCommandAction(item: Record<string, unknown>): CodexCommandActionInfo {
  const actions = Array.isArray(item.commandActions)
    ? (item.commandActions as Array<Record<string, unknown>>)
    : [];
  let fallbackCommand = '';
  for (const a of actions) {
    if (!a || typeof a !== 'object') continue;
    const t = String(a.type || '').toLowerCase();
    const command = typeof a.command === 'string' ? a.command : '';
    if (command && !fallbackCommand) fallbackCommand = command;
    if (t === 'read') {
      return {
        type: 'read',
        command,
        path: typeof a.path === 'string' ? a.path : undefined,
        name: typeof a.name === 'string' ? a.name : undefined,
      };
    }
    if (t === 'search') {
      return {
        type: 'search',
        command,
        path: typeof a.path === 'string' ? a.path : undefined,
        query: typeof a.query === 'string' ? a.query : undefined,
      };
    }
    if (t === 'list_files' || t === 'listfiles') {
      return {
        type: 'list_files',
        command,
        path: typeof a.path === 'string' ? a.path : undefined,
      };
    }
  }
  return { type: 'unknown', command: fallbackCommand };
}

function parseCodexFileChangeKind(raw: unknown): FileChangeSummary['kind'] {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const kindRaw = String(obj ? obj.type ?? obj.kind ?? '' : raw ?? 'edit').toLowerCase();
  if (kindRaw.includes('add') || kindRaw.includes('create')) return 'create';
  if (kindRaw.includes('del') || kindRaw.includes('remove')) return 'delete';
  return 'edit';
}

function normalizeCodexFileDiff(kind: FileChangeSummary['kind'], rawDiff: string): string {
  const body = rawDiff.replace(/\r?\n$/, '');
  if (!body) return '';
  if (kind === 'create') {
    return body
      .split(/\r?\n/)
      .map((line) => `+${line}`)
      .join('\n');
  }
  if (kind === 'delete') {
    return body
      .split(/\r?\n/)
      .map((line) => `-${line}`)
      .join('\n');
  }
  return rawDiff;
}

const codexImageViewAttachmentCache = new Map<
  string,
  { mtimeMs: number; size: number; att: MessageAttachment | null }
>();

function buildCodexImageViewAttachment(rawPath: string): MessageAttachment | null {
  if (!rawPath) return null;
  const normalized = normalizeRawFileRef(rawPath) || rawPath;
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(normalized);
  } catch {
    st = null;
  }
  if (st) {
    const cached = codexImageViewAttachmentCache.get(normalized);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      if (!cached.att) return null;
      if (mediaStore.hasMedia(cached.att.mediaId || '')) return cached.att;
    }
  }
  const safePath = resolveToolImagePreviewPath(normalized, CODEX_MAX_TOOL_IMAGE_BYTES);
  if (!safePath) {
    if (st) codexImageViewAttachmentCache.set(normalized, { mtimeMs: st.mtimeMs, size: st.size, att: null });
    return null;
  }
  const name = basenameFromPath(safePath) || 'image';
  const reg = mediaStore.registerPreviewImage(safePath, undefined, name);
  if (!reg) return null;
  const att: MessageAttachment = {
    kind: 'image',
    mimeType: reg.mimeType,
    mediaId: reg.mediaId,
    thumbUrl: reg.thumbUrl,
    fullUrl: reg.fullUrl,
    name,
    sizeBytes: reg.sizeBytes,
  };
  if (st) {
    if (codexImageViewAttachmentCache.size >= 600) {
      const oldest = codexImageViewAttachmentCache.keys().next().value;
      if (oldest) codexImageViewAttachmentCache.delete(oldest);
    }
    codexImageViewAttachmentCache.set(normalized, { mtimeMs: st.mtimeMs, size: st.size, att });
  }
  return att;
}

/**
 * Inspect a Codex subagent child rollout (`.jsonl` or archived `.jsonl.zst`) for its initial task prompt:
 * newer Codex `SubAgentActivity` child threads store the payload inside `response_item` `agent_message`
 * (`encrypted_content` when server-encrypted, or plaintext `input_text`/`text`).
 */
export function inspectCodexSubagentRolloutPrompt(
  rolloutPath: string
): { plaintext?: string; encrypted?: boolean } {
  if (!rolloutPath) return {};
  let text = '';
  try {
    const readHeadUtf8 = (fp: string, maxBytes = 512 * 1024): string => {
      const fd = fs.openSync(fp, 'r');
      try {
        const st = fs.fstatSync(fd);
        const len = Math.min(st.size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, 0);
        return buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    };
    const decompressZst = (fp: string): string => {
      const st = fs.statSync(fp);
      if (st.size > 16 * 1024 * 1024) return '';
      const fn = (zlib as unknown as { zstdDecompressSync?: (b: Buffer, opts?: { maxOutputLength?: number }) => Buffer })
        .zstdDecompressSync;
      if (!fn) return '';
      return fn(fs.readFileSync(fp), { maxOutputLength: 16 * 1024 * 1024 }).toString('utf8');
    };
    if (fs.existsSync(rolloutPath)) {
      text = rolloutPath.endsWith('.zst') ? decompressZst(rolloutPath) : readHeadUtf8(rolloutPath);
    } else if (!rolloutPath.endsWith('.zst') && fs.existsSync(`${rolloutPath}.zst`)) {
      text = decompressZst(`${rolloutPath}.zst`);
    }
  } catch {
    return {};
  }
  if (!text) return {};
  let sawEncrypted = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    const line = lines[i];
    if (!line || !line.includes('"response_item"')) continue;
    try {
      const obj = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
      if (obj.type !== 'response_item' || !obj.payload) continue;
      const p = obj.payload;
      const isSubagentPromptItem =
        p.type === 'agent_message' || (p.type === 'message' && String(p.role || '').toLowerCase() === 'user');
      if (!isSubagentPromptItem) continue;
      const contentArr = Array.isArray(p.content) ? (p.content as Array<Record<string, unknown>>) : [];
      const plainParts: string[] = [];
      let hasEnc = false;
      for (const c of contentArr) {
        if (c?.type === 'encrypted_content' && typeof c.encrypted_content === 'string' && c.encrypted_content.length > 0) {
          hasEnc = true;
        } else if ((c?.type === 'input_text' || c?.type === 'text') && typeof c.text === 'string') {
          const cleaned = c.text.trim();
          if (
            cleaned &&
            !isSyntheticEnvironmentBlock(cleaned) &&
            !/^Message Type:\s*NEW_TASK[\s\S]*Payload:\s*$/i.test(cleaned)
          ) {
            plainParts.push(cleaned);
          }
        }
      }
      if (plainParts.length > 0) return { plaintext: plainParts.join('\n').trim() };
      if (hasEnc) sawEncrypted = true;
    } catch {}
  }
  return sawEncrypted ? { encrypted: true } : {};
}

const codexInlineImageAttachmentCache = new Map<
  string,
  { mtimeMs: number; size: number; att: MessageAttachment | null }
>();

/**
 * Resolve a local markdown image embedded in a Codex assistant message (`![alt](path)`) into a registered
 * media attachment served by the bridge media store, so the phone reuses the shared thumbnail gallery +
 * lightbox instead of an attachment pill. Mirrors `buildCodexImageViewAttachment` with an alt-text name.
 */
function buildCodexInlineImageAttachment(alt: string, rawSrc: string): MessageAttachment | null {
  const rawPath = normalizeRawFileRef(rawSrc);
  if (!rawPath) return null;
  const cacheKey = `${rawPath.toLowerCase()}\u0000${alt || ''}`;
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(rawPath);
  } catch {
    st = null;
  }
  if (st) {
    const cached = codexInlineImageAttachmentCache.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      if (!cached.att) return null;
      if (mediaStore.hasMedia(cached.att.mediaId || '')) return cached.att;
    }
  }
  const safePath = resolveToolImagePreviewPath(rawPath, CODEX_MAX_TOOL_IMAGE_BYTES);
  if (!safePath) {
    if (st) codexInlineImageAttachmentCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, att: null });
    return null;
  }
  const baseName = basenameFromPath(safePath) || 'image';
  const name = (alt || '').trim().slice(0, 80) || baseName;
  const reg = mediaStore.registerPreviewImage(safePath, undefined, name);
  if (!reg) return null;
  const att: MessageAttachment = {
    kind: 'image',
    mimeType: reg.mimeType,
    mediaId: reg.mediaId,
    thumbUrl: reg.thumbUrl,
    fullUrl: reg.fullUrl,
    name,
    sizeBytes: reg.sizeBytes,
    sourcePath: safePath,
  };
  if (st) {
    if (codexInlineImageAttachmentCache.size >= 600) {
      const oldest = codexInlineImageAttachmentCache.keys().next().value;
      if (oldest) codexInlineImageAttachmentCache.delete(oldest);
    }
    codexInlineImageAttachmentCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, att });
  }
  return att;
}

/** Remote https raster markdown images are shown directly (no bridge media registration, no local path). */
function buildCodexRemoteImageAttachment(alt: string, rawSrc: string): MessageAttachment | null {
  const src = (rawSrc || '').trim();
  if (!/^https:\/\//i.test(src)) return null;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // keep raw
  }
  const extMatch = pathname.match(/\.(png|jpe?g|webp|gif|bmp|avif)$/i);
  if (!extMatch) return null;
  const ext = extMatch[1].toLowerCase();
  const mimeType =
    ext === 'png'
      ? 'image/png'
      : ext === 'webp'
        ? 'image/webp'
        : ext === 'gif'
          ? 'image/gif'
          : ext === 'bmp'
            ? 'image/bmp'
            : ext === 'avif'
              ? 'image/avif'
              : 'image/jpeg';
  const baseName = pathname.split('/').filter(Boolean).pop() || 'image';
  const name = (alt || '').trim().slice(0, 80) || baseName;
  return {
    kind: 'image',
    mimeType,
    thumbUrl: src,
    fullUrl: src,
    name,
  };
}

export type CodexAssistantChunk =
  | { type: 'text'; text: string }
  | { type: 'inlineImages'; attachments: MessageAttachment[] };

/**
 * Turn a raw Codex assistant message into ordered text / inline-image chunks plus output deliverables.
 * Unresolvable local images keep their original markdown so MarkdownBody's pill fallback still shows.
 */
export function buildCodexAssistantChunks(rawText: string): {
  chunks: CodexAssistantChunk[];
  deliverables: MessageDeliverable[];
} {
  const parsed = parseCodexAgentMessage(rawText);
  const chunks: CodexAssistantChunk[] = [];
  let textBuf = '';
  let imageBuf: MessageAttachment[] = [];
  const flushText = () => {
    const t = textBuf.replace(/\n{3,}/g, '\n\n').trim();
    if (t) chunks.push({ type: 'text', text: t });
    textBuf = '';
  };
  const flushImages = () => {
    if (imageBuf.length > 0) {
      chunks.push({ type: 'inlineImages', attachments: imageBuf });
      imageBuf = [];
    }
  };
  for (const block of parsed.blocks) {
    if (block.type === 'text') {
      flushImages();
      const t = (block.text || '').trim();
      if (!t) continue;
      textBuf = textBuf ? `${textBuf}\n\n${t}` : t;
      continue;
    }
    const att =
      buildCodexInlineImageAttachment(block.alt || '', block.src || '') ||
      buildCodexRemoteImageAttachment(block.alt || '', block.src || '');
    if (att) {
      flushText();
      imageBuf.push(att);
    } else if (block.raw) {
      textBuf = textBuf ? `${textBuf}\n\n${block.raw}` : block.raw;
    }
  }
  flushText();
  flushImages();
  const deliverables = parsed.deliverables.map((d) => {
    let sizeBytes: number | undefined;
    try {
      const st = fs.statSync(d.path);
      if (st.isFile()) sizeBytes = st.size;
    } catch {
      // file may be gone; still show the card so the user sees what was cited
    }
    return sizeBytes !== undefined ? { ...d, sizeBytes } : d;
  });
  return { chunks, deliverables };
}

function appendCodexDeliverable(list: MessageDeliverable[], next: MessageDeliverable): void {
  const key = next.path.replace(/\\/g, '/').toLowerCase();
  if (list.some((d) => d.path.replace(/\\/g, '/').toLowerCase() === key)) return;
  list.push(next);
}

/** Merge per-item change kinds: create wins over later edits, delete wins over everything. */
function mergeCodexFileChangeKind(
  existing: FileChangeSummary['kind'],
  next: FileChangeSummary['kind']
): FileChangeSummary['kind'] {
  if (existing === 'delete' || next === 'delete') return 'delete';
  if (existing === 'create' || next === 'create') return 'create';
  return 'edit';
}

/** Created-then-edited files report net lines vs an empty original (+N -0), matching Codex Desktop. */
function normalizeCodexTurnFileChanges(list: FileChangeSummary[]): FileChangeSummary[] {
  return list.map((fc) => {
    if (fc.kind === 'create') {
      const netAdded = Math.max(0, (fc.added || 0) - (fc.removed || 0));
      return { ...fc, added: netAdded || undefined, removed: undefined };
    }
    if (fc.kind === 'delete') {
      const netRemoved = Math.max(0, (fc.removed || 0) - (fc.added || 0));
      return { ...fc, added: undefined, removed: netRemoved || undefined };
    }
    return fc;
  });
}

/** Merge live `thread/backgroundTerminals/list` rows + command items + cached state into BackgroundTaskItem[]. */
export function mergeCodexBackgroundTasks(opts: {
  threadId: string;
  turns: Array<Record<string, unknown>>;
  parsedTasks: BackgroundTaskItem[];
  liveTerminals: Array<Record<string, unknown>>;
  liveListOk: boolean;
  cache: Map<string, Map<string, BackgroundTaskItem>>;
  now?: number;
}): BackgroundTaskItem[] {
  const { threadId, turns, parsedTasks, liveTerminals, liveListOk, cache } = opts;
  const now = opts.now ?? Date.now();
  let threadCache = cache.get(threadId);
  if (!threadCache) {
    threadCache = new Map();
    cache.set(threadId, threadCache);
    while (cache.size > 36) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined || oldest === threadId) break;
      cache.delete(oldest);
    }
  }
  const commandItemsById = new Map<string, Record<string, unknown>>();
  for (const turn of turns) {
    const items = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
    for (const it of items) {
      if (it && it.type === 'commandExecution' && typeof it.id === 'string' && it.id) {
        commandItemsById.set(it.id, it);
      }
    }
  }
  const seenLive = new Set<string>();
  if (liveListOk) {
    for (const term of liveTerminals) {
      const itemId = String(term.itemId || term.id || '').trim();
      const osPid = term.osPid ?? term.pid;
      const processId = term.processId ?? term.process_id;
      const id = itemId || (processId != null ? `codex-term-${processId}` : `codex-term-${osPid ?? seenLive.size}`);
      seenLive.add(id);
      const cmdItem = itemId ? commandItemsById.get(itemId) : undefined;
      const cleanCmd = cleanCodexCommandDisplay(String(cmdItem?.command || ''));
      const prev = threadCache.get(id);
      const previewParts: string[] = [];
      if (osPid != null && String(osPid).trim()) previewParts.push(`PID ${osPid}`);
      if (typeof term.cpuPercent === 'number' && Number.isFinite(term.cpuPercent)) {
        previewParts.push(`CPU ${term.cpuPercent.toFixed(1)}%`);
      }
      if (typeof term.rssKb === 'number' && Number.isFinite(term.rssKb)) {
        previewParts.push(`RSS ${(term.rssKb / 1024).toFixed(1)} MB`);
      }
      const startedAt =
        prev?.startedAt ||
        (cmdItem
          ? toMs(cmdItem.startedAtMs || cmdItem.createdAt, 0) || undefined
          : undefined);
      threadCache.set(id, {
        ...(prev || {}),
        id,
        ...(itemId ? { taskId: itemId } : {}),
        title: (cleanCmd.split(/\r?\n/)[0] || prev?.title || 'Background terminal').slice(0, 100),
        command: cleanCmd ? cleanCmd.slice(0, 400) : prev?.command,
        status: 'running',
        startedAt,
        ...(previewParts.length > 0 ? { preview: previewParts.join(' · ') } : prev?.preview ? { preview: prev.preview } : {}),
        typeName: 'terminal',
      });
    }
  }
  const parsedRunningIds = new Set<string>();
  for (const task of parsedTasks) {
    if (task.status === 'running') parsedRunningIds.add(task.id);
    const prev = threadCache.get(task.id);
    threadCache.set(task.id, {
      ...(prev || {}),
      ...task,
      title: task.title || prev?.title || 'Background task',
      command: task.command || prev?.command,
      startedAt: task.startedAt ?? prev?.startedAt,
      typeName: task.typeName || prev?.typeName || 'terminal',
    });
  }
  const nowMs = now;
  for (const [id, task] of Array.from(threadCache.entries())) {
    const cmdItem = commandItemsById.get(id) || (task.taskId ? commandItemsById.get(task.taskId) : undefined);
    if (cmdItem) {
      const st = String(cmdItem.status || '');
      const failed =
        st === 'failed' ||
        st === 'declined' ||
        (typeof cmdItem.exitCode === 'number' && cmdItem.exitCode !== 0 && (st === 'completed' || st === 'failed'));
      if (st === 'completed' || st === 'failed' || st === 'declined') {
        const completedAt =
          (cmdItem.completedAtMs ? toMs(cmdItem.completedAtMs, 0) : 0) || task.completedAt || nowMs;
        const output = typeof cmdItem.aggregatedOutput === 'string' ? cmdItem.aggregatedOutput.trim() : '';
        task.status = failed ? 'failed' : 'completed';
        task.completedAt = completedAt;
        if (task.startedAt && completedAt > task.startedAt) task.durationMs = completedAt - task.startedAt;
        if (output) task.preview = output.slice(-400);
      } else if (
        liveListOk &&
        !seenLive.has(id) &&
        task.status === 'running' &&
        !parsedRunningIds.has(id)
      ) {
        task.status = 'completed';
        task.completedAt = nowMs;
      }
    } else if (liveListOk && !seenLive.has(id) && task.status === 'running' && !parsedRunningIds.has(id)) {
      // Thread is loaded and the live terminal list no longer reports it: it finished (or was cleaned).
      task.status = 'completed';
      task.completedAt = nowMs;
    }
  }
  if (threadCache.size > 80) {
    const completed = Array.from(threadCache.values())
      .filter((t) => t.status !== 'running')
      .sort((a, b) => (a.completedAt || a.startedAt || 0) - (b.completedAt || b.startedAt || 0));
    while (threadCache.size > 80 && completed.length > 0) {
      const oldest = completed.shift();
      if (oldest) threadCache.delete(oldest.id);
    }
  }
  return Array.from(threadCache.values());
}

/** Parse Codex `thread/read` turns into clean ChatMessage[], activeTurnId, liveStatus, taskPlan, backgroundTasks & limitAlert */
export function parseCodexTurns(
  turns: Array<Record<string, unknown>>,
  modelId?: string,
  modelLabel?: string,
  fallbackResetTime?: string
): {
  messages: ChatMessage[];
  activeTurnId?: string;
  taskPlan?: TaskPlanItem[];
  liveStatus?: string;
  lastTurnStartedAt?: number;
  backgroundTasks: BackgroundTaskItem[];
  subagents: SubagentItem[];
  limitAlert?: LimitAlert;
  needsInput?: NeedsInputInfo;
  pendingQuestion?: PendingQuestion;
} {
  const messages: ChatMessage[] = [];
  let activeTurnId: string | undefined;
  let taskPlan: TaskPlanItem[] | undefined;
  let liveStatus: string | undefined;
  let lastTurnStartedAt: number | undefined;
  const backgroundTasksById = new Map<string, BackgroundTaskItem>();
  let needsInput: NeedsInputInfo | undefined;
  let pendingQuestion: PendingQuestion | undefined;
  let pendingAsyncQuestion: PendingQuestion | undefined;
  const subagentsById = new Map<string, SubagentItem>();

  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti] || {};
    const turnId = String(turn.id || `t-${ti}`);
    const turnStatus = String(turn.status || '');
    const isTurnActive = turnStatus === 'inProgress' || turnStatus === 'running';
    if (isTurnActive) {
      activeTurnId = turnId;
    }
    // Reset per-turn state so stale completed steps/timers/tasks NEVER leak into a newer turn!
    taskPlan = undefined;
    lastTurnStartedAt = undefined;
    needsInput = undefined;
    pendingQuestion = undefined;
    pendingAsyncQuestion = undefined;

    const items = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
    const steps: ExecutionStep[] = [];
    const fileChanges: FileChangeSummary[] = [];
    const turnSubagentIds: string[] = [];
    const assistantTexts: string[] = [];
    const timeline: CodexTimelineEntry[] = [];
    const hasExplicitPhases = items.some(
      (it) => it && it.type === 'agentMessage' && (it.phase === 'commentary' || it.phase === 'final_answer')
    );
    let openImageViewRun: { step: ExecutionStep; viewCount: number } | null = null;
    const closeImageViewRun = () => {
      if (!openImageViewRun) return;
      const { step, viewCount } = openImageViewRun;
      step.itemCount = viewCount;
      step.title = formatCodexViewedImagesLabel(viewCount);
      openImageViewRun = null;
    };
    const stepMapNow = () => new Map(steps.map((s) => [s.id, s]));
    const pushTimelineStep = (step: ExecutionStep) => {
      steps.push(step);
      timeline.push({ type: 'step', stepId: step.id });
    };
    const turnCreatedMs = toMs(turn.createdAt, 0);
    let assistantTs = turnCreatedMs;
    let turnStartMs = turnCreatedMs;
    let userEmitted = false;
    let hadSteerSplit = false;
    // Final-answer inline images (segment imageIdxs point into this list) and output file citations for this message.
    let turnAttachments: MessageAttachment[] = [];
    let turnDeliverables: MessageDeliverable[] = [];

    for (let ii = 0; ii < items.length; ii++) {
      const item = items[ii] || {};
      const type = String(item.type || '');
      const rawItemTs = toMs(item.completedAtMs || item.startedAtMs || item.createdAt || turn.createdAt, 0);
      const itemTs = rawItemTs || assistantTs || Date.now();
      const assistantTsBeforeItem = assistantTs;
      if (rawItemTs > 0 && rawItemTs > assistantTs) assistantTs = rawItemTs;
      if (type !== 'reasoning' && type !== 'imageView') closeImageViewRun();

      if (type === 'userMessage' || type === 'steeringUserMessage') {
        // Mid-turn steer (or a same-turn async question reply) cuts the assistant bubble without ending
        // the turn: emit the pre-steer segment (no Worked for / end time) and keep the original turn
        // clock for the final segment. File changes stay accumulated for the final segment's card.
        const hasPreSegment =
          assistantTexts.length > 0 ||
          steps.length > 0 ||
          turnAttachments.length > 0 ||
          turnDeliverables.length > 0;
        const isMidTurnUser = type === 'steeringUserMessage' || (userEmitted && hasPreSegment);
        if ((type === 'steeringUserMessage' || userEmitted) && hasPreSegment) {
          const preSegments = buildCodexTurnSegments(timeline, stepMapNow());
          messages.push({
            id: `codex-a-${turnId}-pre-${messages.length}`,
            role: 'assistant',
            content: assistantTexts.join('\n\n'),
            timestamp: assistantTsBeforeItem || rawItemTs || turnCreatedMs || Date.now(),
            turnStartedAt: turnStartMs || undefined,
            turnFinal: false,
            modelId,
            modelLabel,
            steps: steps.length > 0 ? [...steps] : undefined,
            ...(turnAttachments.length > 0 ? { attachments: [...turnAttachments] } : {}),
            ...(turnDeliverables.length > 0 ? { deliverables: [...turnDeliverables] } : {}),
            ...(preSegments.segments ? { segments: preSegments.segments } : {}),
            ...(preSegments.workedForFold ? { workedForFold: true } : {}),
            subagentIds: turnSubagentIds.length > 0 ? [...turnSubagentIds] : undefined,
            pending: false,
            turnComplete: false,
          });
          assistantTexts.length = 0;
          steps.length = 0;
          timeline.length = 0;
          turnAttachments = [];
          turnDeliverables = [];
          turnSubagentIds.length = 0;
          hadSteerSplit = true;
        }
        // Codex async user replies land as a new userMessage item inside the SAME turn after the question item
        if (pendingAsyncQuestion) {
          pendingAsyncQuestion = undefined;
          if (!pendingQuestion) needsInput = undefined;
        }
        const contentArr = Array.isArray(item.content)
          ? (item.content as Array<Record<string, unknown>>)
          : Array.isArray(item.input)
            ? (item.input as Array<Record<string, unknown>>)
            : [];
        const parts: string[] = [];
        const attachments: ChatMessage['attachments'] = [];
        for (let ci = 0; ci < contentArr.length; ci++) {
          const c = contentArr[ci];
          if (c.type === 'text' && typeof c.text === 'string') {
            if (!isSyntheticEnvironmentBlock(c.text)) parts.push(c.text);
          } else if (c.type === 'image' && typeof c.url === 'string') {
            const commaIdx = c.url.indexOf(',');
            const mimeMatch = c.url.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
            const mime = mimeMatch ? mimeMatch[1] : 'image/png';
            const b64 = commaIdx > 0 ? c.url.slice(commaIdx + 1) : '';
            const reg = b64 ? mediaStore.registerInlineBase64(b64, mime, `image-${ci + 1}`, `cx-${turnId}-${ii}-${ci}`) : null;
            const safeUrl = sanitizeImageDataUrl(c.url, 24_000);
            const sizeBytes = reg?.sizeBytes ?? (b64 ? estimateBase64Bytes(b64) : undefined);
            attachments.push({
              kind: 'image',
              mimeType: mime,
              mediaId: reg?.mediaId,
              thumbUrl: reg?.thumbUrl,
              fullUrl: reg?.fullUrl,
              dataUrl: safeUrl,
              name: '图片附件',
              sizeBytes,
            });
          } else if (c.type === 'localImage' && typeof c.path === 'string') {
            const reg = mediaStore.registerFile(c.path);
            if (reg) {
              attachments.push({
                kind: 'image',
                mimeType: reg.mimeType,
                mediaId: reg.mediaId,
                thumbUrl: reg.thumbUrl,
                fullUrl: reg.fullUrl,
                name: basenameFromPath(c.path) || '图片附件',
                sizeBytes: reg.sizeBytes,
              });
            } else {
              parts.push(`[图片: ${basenameFromPath(c.path)}]`);
            }
          }
        }
        const rawText = parts.join('\n').trim();
        attachments.push(...buildUploadedAttachmentsFromText(rawText));
        const text = attachments.length > 0 ? normalizeUploadedMediaDisplayText(rawText) : rawText;
        if (text || attachments.length > 0) {
          if (!turnStartMs && rawItemTs > 0) turnStartMs = rawItemTs;
          messages.push({
            id: `codex-u-${turnId}-${ii}`,
            role: 'user',
            content: text,
            timestamp: rawItemTs,
            ...(isMidTurnUser ? { steer: true } : {}),
            attachments: attachments.length > 0 ? attachments : undefined,
          });
          userEmitted = true;
        }
        continue;
      }

      if (type === 'reasoning') {
        const started = toMs(item.startedAtMs, rawItemTs);
        if (started > 0 && (!turnStartMs || started < turnStartMs)) turnStartMs = started;
        const summary = Array.isArray(item.summary) ? item.summary.map(String).filter(Boolean).join('\n') : '';
        const content = Array.isArray(item.content) ? item.content.map(String).filter(Boolean).join('\n') : '';
        const detail = [summary, content].filter(Boolean).join('\n\n').trim();
        if (detail) {
          const completedAt = item.completedAtMs ? toMs(item.completedAtMs) : undefined;
          steps.push({
            id: `codex-reason-${turnId}-${ii}`,
            kind: 'thinking',
            title: cleanCodexReasoningHeadline(detail),
            detail,
            status: completedAt ? 'done' : isTurnActive ? 'running' : 'done',
            startedAt: started || undefined,
            completedAt,
            durationMs: completedAt && started && completedAt > started ? completedAt - started : undefined,
          });
        }
        continue;
      }

      if (type === 'agentMessage') {
        const rawText = typeof item.text === 'string' ? item.text.trim() : '';
        if (rawText) {
          const parsedContent = buildCodexAssistantChunks(rawText);
          const rawPhase =
            item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : null;
          const phase: NonNullable<CodexTimelineEntry['phase']> = hasExplicitPhases
            ? rawPhase === 'commentary'
              ? 'commentary'
              : 'final_answer'
            : 'legacy';
          for (const chunk of parsedContent.chunks) {
            if (chunk.type === 'text') {
              assistantTexts.push(chunk.text);
              timeline.push({ type: 'text', phase, text: chunk.text });
            } else {
              const startIdx = turnAttachments.length;
              for (const att of chunk.attachments) turnAttachments.push(att);
              timeline.push({
                type: 'inlineImages',
                phase,
                imageIdxs: chunk.attachments.map((_, ci) => startIdx + ci),
              });
            }
          }
          for (const d of parsedContent.deliverables) appendCodexDeliverable(turnDeliverables, d);
        }
        if (rawItemTs > 0) assistantTs = rawItemTs;
        // Codex async question (`request_user_input_async`): agentMessage carries `questions` and waits for a normal user reply
        if (Array.isArray(item.questions) && item.questions.length > 0) {
          const questions = buildCodexAsyncQuestions(item.questions);
          if (questions.length > 0) {
            const ts = rawItemTs || assistantTs || Date.now();
            const pq: PendingQuestion = {
              id: `codex-async-${String(item.id || `${turnId}-${ii}`)}`,
              source: 'tool',
              title: questions[0].question.slice(0, 120),
              ts,
              answerable: true,
              questions,
            };
            pendingAsyncQuestion = pq;
            needsInput = { kind: 'question', title: pq.title, detail: pq.title.slice(0, 300), ts };
          }
        }
        continue;
      }

      if (type === 'commandExecution') {
        const rawCmd = String(item.command || '');
        const action = parseCodexCommandAction(item);
        // Server-side `commandActions[0].command` is already unescaped and stripped of the pwsh wrapper,
        // avoiding double-backslash Windows escaping noise from `item.command`.
        const cmd = (action.command || '').trim() || cleanCodexCommandDisplay(rawCmd);
        const status =
          item.status === 'failed' || item.status === 'declined'
            ? 'error'
            : item.status === 'inProgress' || item.status === 'running'
              ? 'running'
              : 'done';
        const startedAt = toMs(item.startedAtMs, rawItemTs);
        if (startedAt > 0 && (!turnStartMs || startedAt < turnStartMs)) turnStartMs = startedAt;
        const completedAt = item.completedAtMs ? toMs(item.completedAtMs) : undefined;
        const durationMs = completedAt && startedAt && completedAt > startedAt ? completedAt - startedAt : undefined;
        const aggregatedOutput =
          typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(0, 1400) : undefined;
        const stepId = `codex-cmd-${turnId}-${ii}`;
        // Failed commands keep their raw command/output (and get the Desktop "Command failed (...)" row),
        // rather than degrading into a silent failed file-read/search row.
        if (status !== 'error' && action.type === 'read') {
          const filePath = action.path && /^[a-zA-Z]:[\\/]|^\\\\|^\//.test(action.path) ? action.path : undefined;
          const skillName = codexSkillNameFromPath(filePath);
          const isSkill = Boolean(skillName) || /(?:^|[\\/])skills[\\/].*[\\/]SKILL\.md$/i.test(filePath || '');
          const base = basenameFromPath(filePath || '') || action.name || cmd.split(/\r?\n/)[0]?.slice(0, 80) || 'file';
          pushTimelineStep({
            id: stepId,
            kind: 'file_read',
            title: isSkill && skillName ? `Read ${skillName} skill` : `Read ${base}`,
            detail: (action.command || filePath || cmd).slice(0, 600),
            output: aggregatedOutput,
            filePath,
            toolName: isSkill ? 'load_skill' : 'read_file',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        if (status !== 'error' && action.type === 'search') {
          const query = action.query || cmd || action.name || '';
          pushTimelineStep({
            id: stepId,
            kind: 'search',
            title: `Searched files: ${query.replace(/\s+/g, ' ').slice(0, 120)}`,
            detail: (action.command || query).slice(0, 600),
            output: aggregatedOutput,
            toolName: 'search_files',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        if (status !== 'error' && action.type === 'list_files') {
          const folder = action.path ? basenameFromPath(action.path) || action.path : '';
          pushTimelineStep({
            id: stepId,
            kind: 'search',
            title: folder ? `Listed files in ${folder}` : 'Listed files',
            detail: (action.command || action.path || cmd).slice(0, 500),
            output: aggregatedOutput,
            toolName: 'list_files',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        const classified = classifyCodexShellCommand(cmd);
        if (status !== 'error' && classified.kind === 'file_read') {
          pushTimelineStep({
            id: stepId,
            kind: 'file_read',
            title: classified.title,
            detail: cmd.slice(0, 600),
            output: aggregatedOutput,
            filePath: classified.filePath,
            toolName: classified.toolName || 'read_file',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        if (status !== 'error' && classified.kind === 'search') {
          pushTimelineStep({
            id: stepId,
            kind: 'search',
            title: classified.title,
            detail: cmd.slice(0, 600),
            output: aggregatedOutput,
            toolName: classified.toolName || 'search_files',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        const failedRaw = (action.command || cmd || 'Run command').trim();
        const failedTitle = failedRaw.length > 100 || failedRaw.includes('\n') ? summarizeShellCommandTitle(failedRaw) : failedRaw;
        const okTitle =
          classified.kind === 'command' && classified.title && classified.title !== 'command'
            ? classified.title
            : cmd.length > 100 || cmd.includes('\n')
              ? summarizeShellCommandTitle(cmd)
              : cmd || 'Run command';
        pushTimelineStep({
          id: stepId,
          kind: 'command',
          title: status === 'error' ? failedTitle : okTitle,
          detail: cmd.slice(0, 1200),
          output: aggregatedOutput,
          status,
          startedAt: startedAt || undefined,
          completedAt,
          durationMs,
        });
        // Background commands: explicit isBackground markers, or unified-exec commands that outlived their
        // completed turn (Desktop keeps them as running background terminals with a processId).
        const procId = item.processId ?? item.process_id;
        const isBgItem =
          (item.isBackground === true || item.background === true) ||
          (!isTurnActive && procId != null && status === 'running');
        if (status === 'running' && isBgItem) {
          const itemId = typeof item.id === 'string' && item.id ? item.id : '';
          const bgId = itemId || `codex-bg-${turnId}-${ii}`;
          const bgTitle = (cmd.split(/\r?\n/)[0] || 'Background task').replace(/\s+/g, ' ').trim().slice(0, 100);
          backgroundTasksById.set(bgId, {
            ...(backgroundTasksById.get(bgId) || {}),
            id: bgId,
            ...(itemId ? { taskId: itemId } : {}),
            title: bgTitle || 'Background task',
            command: cmd ? cmd.slice(0, 400) : undefined,
            status: 'running',
            startedAt: startedAt || backgroundTasksById.get(bgId)?.startedAt || undefined,
            typeName: 'terminal',
          });
        }
        continue;
      }

      if (type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
        const startedAt = toMs(item.startedAtMs, rawItemTs);
        if (startedAt > 0 && (!turnStartMs || startedAt < turnStartMs)) turnStartMs = startedAt;
        const completedAt = item.completedAtMs ? toMs(item.completedAtMs) : undefined;
        const status: ExecutionStep['status'] =
          item.status === 'failed' ? 'error' : item.status === 'inProgress' || item.status === 'running' ? 'running' : 'done';
        const durationMs = completedAt && startedAt && completedAt > startedAt ? completedAt - startedAt : undefined;
        if (changes.length === 0) {
          pushTimelineStep({
            id: `codex-file-${turnId}-${ii}`,
            kind: 'file_edit',
            title: 'Edited file',
            toolName: 'file_change',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
          });
          continue;
        }
        for (let ci = 0; ci < changes.length; ci++) {
          const c = changes[ci];
          const p = String(c.path || '');
          if (!p) continue;
          const kind = parseCodexFileChangeKind(c.kind);
          const rawDiff =
            typeof c.diff === 'string'
              ? c.diff
              : typeof c.unified_diff === 'string'
                ? c.unified_diff
                : '';
          const normalizedDiff = normalizeCodexFileDiff(kind, rawDiff);
          const stats = normalizedDiff ? computeUnifiedDiffStats(normalizedDiff) : { added: 0, removed: 0 };
          const compactedDiff = normalizedDiff ? compactUnifiedDiff(normalizedDiff, 2600) : '';
          const existing = fileChanges.find((fc) => fc.path.toLowerCase() === p.toLowerCase());
          if (existing) {
            existing.added = (existing.added || 0) + stats.added;
            existing.removed = (existing.removed || 0) + stats.removed;
            // Files created during this turn stay "created": Codex Desktop reports their net line
            // count against an empty original (+65 -0), not every later edit as add+remove churn.
            existing.kind = mergeCodexFileChangeKind(existing.kind, kind);
            if (compactedDiff) {
              existing.diff = compactUnifiedDiff(`${existing.diff || ''}\n@@ next edit @@\n${compactedDiff}`.trim(), 2800);
            }
          } else {
            fileChanges.push({
              path: p,
              name: basenameFromPath(p) || p,
              kind,
              added: stats.added || undefined,
              removed: stats.removed || undefined,
              diff: compactedDiff || undefined,
            });
          }
          const base = basenameFromPath(p) || p;
          const verb = kind === 'create' ? 'Created' : kind === 'delete' ? 'Deleted' : 'Edited';
          pushTimelineStep({
            id: `codex-file-${turnId}-${ii}-${ci}`,
            kind: 'file_edit',
            title: `${verb} ${base}`,
            detail: `${kind} ${p}`.slice(0, 500),
            filePath: p,
            toolName: 'file_change',
            status,
            startedAt: startedAt || undefined,
            completedAt,
            durationMs,
            added: stats.added || undefined,
            removed: stats.removed || undefined,
          });
        }
        continue;
      }

      if (type === 'imageView') {
        const rawPath =
          typeof item.path === 'string' ? item.path : typeof item.url === 'string' ? item.url : '';
        let run: { step: ExecutionStep; viewCount: number } | null = openImageViewRun;
        if (!run) {
          const step: ExecutionStep = {
            id: `codex-img-${turnId}-${ii}`,
            kind: 'image_view',
            title: 'Viewed images',
            toolName: 'view_image',
            status: 'done',
            startedAt: itemTs || undefined,
            itemCount: 0,
          };
          steps.push(step);
          timeline.push({ type: 'image', stepId: step.id });
          run = { step, viewCount: 0 };
          openImageViewRun = run;
        }
        run.viewCount += 1;
        const att = buildCodexImageViewAttachment(rawPath);
        if (att) {
          if (!run.step.attachments) run.step.attachments = [];
          run.step.attachments.push(att);
        }
        continue;
      }

      if (type === 'collabAgentToolCall' || type === 'subagentToolCall') {
        const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
        const resInfo = applyCodexCollabToolCall(
          item,
          itemTs,
          subagentsById,
          turnSubagentIds,
          `codex-sub-${turnId}-${ii}`
        );
        if (resInfo) {
          pushTimelineStep({
            id: `codex-substep-${turnId}-${ii}`,
            kind: 'tool',
            title: resInfo.stepTitle,
            detail: resInfo.stepDetail ?? (prompt ? prompt.slice(0, 1000) : undefined),
            status: resInfo.stepStatus,
            startedAt: toMs(item.startedAtMs, itemTs),
          });
        }
        continue;
      }

      if (type === 'subAgentActivity') {
        applyCodexSubAgentActivity(item, itemTs, subagentsById, turnSubagentIds);
        continue;
      }

      if (type === 'webSearch') {
        const queryRaw = typeof item.query === 'string' ? item.query.trim() : '';
        const wsAction = (item.action && typeof item.action === 'object' ? (item.action as Record<string, unknown>) : null);
        const actionType = String(wsAction?.type || '').toLowerCase();
        const actionUrl = typeof wsAction?.url === 'string' ? wsAction.url.trim() : '';
        const actionPattern = typeof wsAction?.pattern === 'string' ? wsAction.pattern.trim() : '';
        let wsTitle = `Search: ${queryRaw.slice(0, 60)}`;
        if (actionType === 'openpage' || actionType === 'open_page') {
          const target = actionUrl || queryRaw;
          wsTitle = target ? `Opened ${target.replace(/^https?:\/\//i, '').slice(0, 80)}` : 'Opened page';
        } else if (actionType === 'findinpage' || actionType === 'find_in_page') {
          wsTitle = actionPattern ? `Found "${actionPattern.slice(0, 48)}" in page` : 'Found in page';
        }
        const resultsArr = Array.isArray(item.results) ? (item.results as Array<Record<string, unknown>>) : [];
        const resultsSummary = resultsArr
          .slice(0, 8)
          .map((r) => {
            const rt = typeof r.title === 'string' ? r.title.trim() : '';
            const ru = typeof r.url === 'string' ? r.url.trim() : '';
            return rt && ru ? `${rt}\n${ru}` : rt || ru;
          })
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 1600);
        pushTimelineStep({
          id: `codex-tool-${turnId}-${ii}`,
          kind: 'search',
          title: wsTitle,
          toolName: 'web_search',
          detail: (actionUrl || queryRaw).slice(0, 600) || undefined,
          output: resultsSummary || undefined,
          status:
            item.status === 'failed'
              ? 'error'
              : item.status === 'inProgress' || item.status === 'running'
                ? 'running'
                : 'done',
          startedAt: toMs(item.startedAtMs, itemTs),
        });
        continue;
      }

      if (type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'plan') {
        const parsePlanItems = (arr: Array<Record<string, unknown>>): TaskPlanItem[] => {
          const out: TaskPlanItem[] = [];
          for (const p of arr) {
            const title = String(p.step || p.title || '').trim();
            if (!title) continue;
            const rawSt = String(p.status || 'pending');
            const status: TaskPlanItem['status'] =
              rawSt === 'completed' || rawSt === 'done'
                ? 'done'
                : rawSt === 'in_progress' || rawSt === 'inProgress'
                  ? 'in_progress'
                  : 'pending';
            out.push({ title, status });
          }
          return out;
        };
        if (type === 'plan') {
          if (Array.isArray(item.plan)) {
            const parsedPlan = parsePlanItems(item.plan as Array<Record<string, unknown>>);
            if (parsedPlan.length > 0) taskPlan = parsedPlan;
          }
          continue;
        }
        const toolName = String(item.tool || item.server || item.query || type);
        let parsedArgs: Record<string, unknown> | null = null;
        if (item.arguments && typeof item.arguments === 'object') {
          parsedArgs = item.arguments as Record<string, unknown>;
        } else if (typeof item.arguments === 'string') {
          try {
            const p = JSON.parse(item.arguments);
            if (p && typeof p === 'object') parsedArgs = p as Record<string, unknown>;
          } catch {}
        }
        if (toolName === 'update_plan' && parsedArgs && Array.isArray(parsedArgs.plan)) {
          const parsedPlan = parsePlanItems(parsedArgs.plan as Array<Record<string, unknown>>);
          if (parsedPlan.length > 0) taskPlan = parsedPlan;
        }
        if (
          (toolName === 'request_user_input' || toolName === 'requestUserInput') &&
          (item.status === 'inProgress' || item.status === 'running' || item.status === 'pending' || (!item.result && isTurnActive))
        ) {
          const qs = Array.isArray(parsedArgs?.questions) ? (parsedArgs.questions as Array<Record<string, unknown>>) : [];
          const qText =
            typeof qs[0]?.question === 'string'
              ? qs[0].question.trim()
              : typeof parsedArgs?.prompt === 'string'
                ? parsedArgs.prompt.trim()
                : '需要你的输入';
          needsInput = {
            kind: 'question',
            title: qText.slice(0, 120),
            detail: qText.slice(0, 300),
            ts: itemTs,
          };
          const built = buildCodexPendingQuestion(
            parsedArgs || {},
            `item-${turnId}-${ii}`,
            itemTs,
            false
          );
          if (built) pendingQuestion = built;
        }
        if (CODEX_HIDDEN_MCP_TOOLS.has(toolName.toLowerCase()) || toolName.toLowerCase() === 'js_add_node_module_dir') continue;
        const serverStr = typeof item.server === 'string' ? item.server.trim() : '';
        let friendlyTitle = toolName;
        if (toolName === 'open_in_codex') {
          const fp = typeof parsedArgs?.path === 'string' ? parsedArgs.path : typeof parsedArgs?.file_path === 'string' ? parsedArgs.file_path : '';
          friendlyTitle = fp ? `Opened ${basenameFromPath(fp) || fp}` : 'Opened file';
        } else if (serverStr === 'node_repl' && toolName === 'js') {
          friendlyTitle = 'Ran JS script';
        } else if (serverStr === 'codex_apps' && toolName.includes('.')) {
          friendlyTitle = toolName.replace(/^microsoft_/, '').replace(/_/g, ' ');
        }
        const errorOutput =
          !item.result && item.error
            ? typeof item.error === 'string'
              ? item.error
              : typeof (item.error as Record<string, unknown>).message === 'string'
                ? String((item.error as Record<string, unknown>).message)
                : JSON.stringify(item.error, null, 2)
            : undefined;
        const toolStep: ExecutionStep = {
          id: `codex-tool-${turnId}-${ii}`,
          kind: 'tool',
          title: friendlyTitle,
          toolName,
          detail: parsedArgs ? JSON.stringify(parsedArgs, null, 2).slice(0, 1200) : undefined,
          output: item.result
            ? JSON.stringify(item.result, null, 2).slice(0, 2000)
            : errorOutput
              ? errorOutput.slice(0, 2000)
              : undefined,
          status: item.status === 'failed' ? 'error' : item.status === 'inProgress' || item.status === 'running' ? 'running' : 'done',
          startedAt: toMs(item.startedAtMs, itemTs),
        };
        const toolImages = extractCodexToolImageAttachments(item.result, `codex-th-${turnId}-${ii}`);
        if (toolImages.length > 0) toolStep.attachments = toolImages;
        pushTimelineStep(toolStep);
      }
    }

    closeImageViewRun();
    const turnLimitAlert = parseCodexTurnError(turn.error, fallbackResetTime);
    if (turnStartMs > 0) lastTurnStartedAt = turnStartMs;

    if (
      assistantTexts.length > 0 ||
      steps.length > 0 ||
      turnAttachments.length > 0 ||
      turnDeliverables.length > 0 ||
      Boolean(turnLimitAlert) ||
      (userEmitted && isTurnActive) ||
      (hadSteerSplit && !isTurnActive)
    ) {
      const turnDurationFromMeta =
        typeof turn.durationMs === 'number' && Number.isFinite(turn.durationMs) && turn.durationMs > 0
          ? turn.durationMs
          : (() => {
              const st = toMs(turn.startedAt, 0);
              const en = toMs(turn.completedAt, 0);
              return st > 0 && en > st ? en - st : 0;
            })();
      const computedDur = turnStartMs > 0 && assistantTs > turnStartMs ? assistantTs - turnStartMs : 0;
      const dur = turnDurationFromMeta > 0 ? turnDurationFromMeta : computedDur;
      const finalSegments = buildCodexTurnSegments(timeline, stepMapNow());
      const normalizedFileChanges = normalizeCodexTurnFileChanges(fileChanges);
      const runningStep = [...steps].reverse().find((s) => s.status === 'running');
      const lastSt = runningStep || steps[steps.length - 1];
      if (isTurnActive) {
        if (assistantTexts.length > 0 && !runningStep) {
          liveStatus = 'Writing response';
        } else {
          liveStatus = formatStepLiveStatus(lastSt);
        }
      }
      if (turnStartMs > 0) lastTurnStartedAt = turnStartMs;
      messages.push({
        id: `codex-a-${turnId}`,
        role: 'assistant',
        content: assistantTexts.join('\n\n'),
        timestamp: assistantTs,
        turnStartedAt: turnStartMs || undefined,
        durationMs: dur >= 1000 && dur < 4 * 3600 * 1000 ? dur : undefined,
        modelId,
        modelLabel,
        steps: steps.length > 0 ? steps : undefined,
        ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
        ...(turnDeliverables.length > 0 ? { deliverables: turnDeliverables } : {}),
        ...(finalSegments.segments ? { segments: finalSegments.segments } : {}),
        ...(finalSegments.workedForFold ? { workedForFold: true } : {}),
        fileChanges: normalizedFileChanges.length > 0 ? normalizedFileChanges : undefined,
        subagentIds: turnSubagentIds.length > 0 ? turnSubagentIds : undefined,
        pending: isTurnActive && assistantTexts.length === 0,
        turnComplete: !isTurnActive,
        limitAlert: turnLimitAlert || undefined,
      });
    }
  }

  const lastMsg = messages[messages.length - 1];
  const blockingPending = activeTurnId ? pendingQuestion : undefined;
  const effectivePending = blockingPending || pendingAsyncQuestion;
  const effectiveNeedsInput: NeedsInputInfo | undefined = blockingPending
    ? needsInput
    : pendingAsyncQuestion
      ? {
          kind: 'question',
          title: pendingAsyncQuestion.title,
          detail: pendingAsyncQuestion.title.slice(0, 300),
          ts: pendingAsyncQuestion.ts,
        }
      : undefined;
  return {
    messages,
    activeTurnId,
    taskPlan,
    liveStatus,
    lastTurnStartedAt,
    backgroundTasks: Array.from(backgroundTasksById.values()),
    subagents: Array.from(subagentsById.values()),
    limitAlert: lastMsg?.role === 'assistant' ? lastMsg.limitAlert : undefined,
    needsInput: effectiveNeedsInput,
    pendingQuestion: effectivePending,
  };
}

/** Fallback / supplement parser reading the FULL untruncated rollout-*.jsonl file on disk */
const CODEX_MAX_TOOL_IMAGE_BYTES = 25 * 1024 * 1024;
const CODEX_MAX_TOOL_IMAGE_BASE64_CHARS = Math.ceil((CODEX_MAX_TOOL_IMAGE_BYTES * 4) / 3) + 1024;

/**
 * Best-effort extraction of images from Codex tool output payloads (`mcpToolCall.result` /
 * `function_call_output.output`). Codex may represent image results as data URLs or image content
 * items; anything else is ignored. Real tool-image samples were not observed locally yet.
 */
export function extractCodexToolImageAttachments(value: unknown, seed: string): MessageAttachment[] {
  const out: MessageAttachment[] = [];
  const seen = new Set<string>();
  let idx = 0;
  const pushImage = (src: string, name?: string) => {
    const m = src.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (!m) return;
    const mime = m[1];
    if (!/^image\/(png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(mime)) return;
    if (m[2].length > CODEX_MAX_TOOL_IMAGE_BASE64_CHARS) return;
    const b64 = m[2].replace(/\s+/g, '');
    const n = idx + 1;
    const reg = mediaStore.registerInlineBase64(b64, mime, name || `tool-image-${n}`, `${seed}-${idx}`);
    if (!reg) return;
    const safeUrl = b64.length <= 24_000 ? `data:${mime};base64,${b64}` : undefined;
    const key = reg.mediaId;
    if (seen.has(key)) return;
    seen.add(key);
    idx++;
    out.push({
      kind: 'image',
      mimeType: mime,
      mediaId: reg?.mediaId,
      thumbUrl: reg?.thumbUrl,
      fullUrl: reg?.fullUrl,
      dataUrl: safeUrl,
      name: name || `tool-image-${n}`,
      sizeBytes: reg?.sizeBytes ?? estimateBase64Bytes(b64),
    });
  };
  const visit = (node: unknown, depth: number) => {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) {
      for (const x of node) visit(x, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const t = String(obj.type || '').toLowerCase();
    const urlCandidate =
      typeof obj.image_url === 'string'
        ? obj.image_url
        : typeof obj.imageUrl === 'string'
          ? obj.imageUrl
          : typeof obj.url === 'string'
            ? obj.url
            : '';
    if ((t.includes('image') || urlCandidate.startsWith('data:image/')) && urlCandidate.startsWith('data:image/')) {
      pushImage(urlCandidate);
      return;
    }
    if (t.includes('image') && typeof obj.path === 'string' && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(obj.path)) {
      const safePath = resolveToolImagePreviewPath(obj.path, CODEX_MAX_TOOL_IMAGE_BYTES);
      if (safePath) {
        const name = basenameFromPath(safePath) || '图片附件';
        const reg = mediaStore.registerPreviewImage(safePath, undefined, name);
        if (reg && !seen.has(reg.mediaId)) {
          seen.add(reg.mediaId);
          out.push({
            kind: 'image',
            mimeType: reg.mimeType,
            mediaId: reg.mediaId,
            thumbUrl: reg.thumbUrl,
            fullUrl: reg.fullUrl,
            name,
            sizeBytes: reg.sizeBytes,
          });
        }
        return;
      }
    }
    for (const k of ['content', 'items', 'result', 'output', 'parts', 'attachments']) {
      if (k in obj && obj[k] !== node) visit(obj[k], depth + 1);
    }
  };
  visit(value, 0);
  return out;
}

export function parseCodexRolloutJsonl(
  filePath: string,
  modelId?: string,
  modelLabel?: string
): {
  messages: ChatMessage[];
  contextWindow?: ContextWindowInfo;
  lastPermissionModeId?: string;
  liveState: CodexRolloutLiveState;
  liveStatus?: string;
  subagents?: SubagentItem[];
} {
  if (!filePath || !fs.existsSync(filePath)) return { messages: [], liveState: { active: false } };
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const messages: ChatMessage[] = [];
  let currentAssistant: ChatMessage | null = null;
  let contextWindow: ContextWindowInfo | undefined;
  let lastPermissionModeId: string | undefined;
  let turnActive = false;
  let activeTurnId: string | undefined;
  let turnStartedAtMs: number | undefined;
  let activeTurnStartedAtMs: number | undefined;
  let turnUserSeen = false;
  let lastItemKind: ExecutionStep['kind'] | 'assistant_text' | '' = '';
  const openToolCalls = new Map<string, ExecutionStep>();
  const rolloutSubagents = new Map<string, SubagentItem>();
  const rolloutTurnSubagentIds: string[] = [];
  let carriedFileChanges: FileChangeSummary[] = [];
  let rolloutTimeline: CodexTimelineEntry[] = [];
  let rolloutHasExplicitPhases = false;
  const mergeRolloutFileChange = (list: FileChangeSummary[], next: FileChangeSummary) => {
    const existing = list.find((f) => f.path.toLowerCase() === next.path.toLowerCase());
    if (existing) {
      existing.added = (existing.added || 0) + (next.added || 0);
      existing.removed = (existing.removed || 0) + (next.removed || 0);
      // Files created during this turn stay "create" (net +N -0 after flush), matching RPC/Desktop.
      existing.kind = mergeCodexFileChangeKind(existing.kind, next.kind);
      if (next.diff) existing.diff = next.diff;
    } else {
      list.push({ ...next });
    }
  };
  const attachCarriedToCurrent = () => {
    if (!currentAssistant || carriedFileChanges.length === 0) return;
    if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
    for (const fc of carriedFileChanges) mergeRolloutFileChange(currentAssistant.fileChanges, fc);
    carriedFileChanges = [];
  };

  const flushAssistant = (opts?: { closedByNextUser?: boolean; forceTurnComplete?: boolean; steerBoundary?: boolean }) => {
    if (
      currentAssistant &&
      (currentAssistant.content.trim() ||
        (currentAssistant.steps?.length ?? 0) > 0 ||
        (currentAssistant.attachments?.length ?? 0) > 0 ||
        (currentAssistant.deliverables?.length ?? 0) > 0)
    ) {
      // The final rollout assistant message's completion is resolved from the thread's live status in getSessionDetail.
      if (opts?.steerBoundary) {
        currentAssistant.turnFinal = false;
        currentAssistant.turnComplete = false;
        delete currentAssistant.durationMs;
        // Edits made before the steer belong to the turn's Files-changed card on the final segment.
        if (currentAssistant.fileChanges && currentAssistant.fileChanges.length > 0) {
          for (const fc of currentAssistant.fileChanges) mergeRolloutFileChange(carriedFileChanges, fc);
          delete currentAssistant.fileChanges;
        }
      } else {
        attachCarriedToCurrent();
        currentAssistant.turnComplete = opts?.forceTurnComplete ?? Boolean(opts?.closedByNextUser);
        if (currentAssistant.fileChanges && currentAssistant.fileChanges.length > 0) {
          currentAssistant.fileChanges = normalizeCodexTurnFileChanges(currentAssistant.fileChanges);
        }
      }
      const segInfo = buildCodexTurnSegments(
        rolloutTimeline,
        new Map((currentAssistant.steps || []).map((s) => [s.id, s]))
      );
      if (segInfo.segments) currentAssistant.segments = segInfo.segments;
      if (segInfo.workedForFold) currentAssistant.workedForFold = true;
      messages.push(currentAssistant);
    }
    currentAssistant = null;
    rolloutTimeline = [];
    rolloutHasExplicitPhases = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) || Date.now() : Date.now();
    const payload = (obj.payload as Record<string, unknown>) || {};

    if (obj.type === 'turn_context' && (payload.approval_policy || payload.sandbox_policy)) {
      lastPermissionModeId = normalizeCodexPermissionFromFields(payload.sandbox_policy, payload.approval_policy);
      continue;
    }

    if (obj.type === 'event_msg') {
      const evType = String(payload.type || '');
      if (evType === 'task_started' || evType === 'turn_started') {
        turnActive = true;
        activeTurnId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
        turnStartedAtMs = toMs(payload.started_at, ts) || ts;
        activeTurnStartedAtMs = turnStartedAtMs;
        turnUserSeen = false;
        lastItemKind = '';
        openToolCalls.clear();
        continue;
      }
      if (evType === 'task_complete' || evType === 'turn_complete' || evType === 'turn_aborted') {
        turnActive = false;
        const completedMs = toMs(payload.completed_at, ts) || ts;
        if (currentAssistant) {
          attachCarriedToCurrent();
          if (turnStartedAtMs && completedMs > turnStartedAtMs) {
            const dur = completedMs - turnStartedAtMs;
            if (dur >= 1000 && dur < 4 * 3600 * 1000) currentAssistant.durationMs = dur;
          }
        } else if (carriedFileChanges.length > 0) {
          // Steer landed while the assistant had only edits/steps (no post-steer reply): keep the turn's
          // total duration and Files-changed card on a final segment.
          const dur = turnStartedAtMs && completedMs > turnStartedAtMs ? completedMs - turnStartedAtMs : 0;
          messages.push({
            id: `codex-r-a-final-${i}`,
            role: 'assistant',
            content: '',
            timestamp: completedMs,
            turnStartedAt: turnStartedAtMs,
            durationMs: dur >= 1000 && dur < 4 * 3600 * 1000 ? dur : undefined,
            modelId,
            modelLabel,
            fileChanges: normalizeCodexTurnFileChanges(carriedFileChanges),
            turnComplete: true,
          });
          carriedFileChanges = [];
        }
        continue;
      }
      if (evType === 'token_count') {
        const info = (payload.info as Record<string, unknown>) || {};
        const lastUsage = (info.last_token_usage as Record<string, unknown>) || {};
        const total = Number(lastUsage.total_tokens || 0);
        const maxTokens = Number(info.model_context_window || 256_000);
        if (total > 0) {
          contextWindow = {
            usedTokens: total,
            maxTokens,
            inputTokens: Number(lastUsage.input_tokens || 0),
            outputTokens: Number(lastUsage.output_tokens || 0),
            cachedTokens: Number(lastUsage.cached_input_tokens || 0),
            thinkingTokens: Number(lastUsage.reasoning_output_tokens || 0),
          };
        }
        continue;
      }
      if (evType === 'item_started' || evType === 'item_completed') {
        const item = (payload.item as Record<string, unknown>) || {};
        const itemType = String(item.type || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
        const itemTs = toMs(payload.completed_at_ms || payload.started_at_ms, ts) || ts;
        if (itemType === 'collabagenttoolcall') {
          applyCodexCollabToolCall(item, itemTs, rolloutSubagents, rolloutTurnSubagentIds, `codex-sub-rollout-${i}`);
        } else if (itemType === 'subagentactivity') {
          applyCodexSubAgentActivity(item, itemTs, rolloutSubagents, rolloutTurnSubagentIds);
        }
        continue;
      }
      continue;
    }

    if (obj.type !== 'response_item') continue;
    const pType = String(payload.type || '');
    if (pType === 'collabAgentToolCall' || pType === 'collab_agent_tool_call') {
      applyCodexCollabToolCall(payload, ts, rolloutSubagents, rolloutTurnSubagentIds, `codex-sub-rollout-${i}`);
      continue;
    }
    if (pType === 'subAgentActivity' || pType === 'sub_agent_activity') {
      applyCodexSubAgentActivity(payload, ts, rolloutSubagents, rolloutTurnSubagentIds);
      continue;
    }

    if (pType === 'message') {
      const role = String(payload.role || '');
      const contentArr = Array.isArray(payload.content) ? (payload.content as Array<Record<string, unknown>>) : [];
      const textParts: string[] = [];
      const attachments: ChatMessage['attachments'] = [];
      for (const c of contentArr) {
        if ((c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') {
          if (role === 'user' && isSyntheticEnvironmentBlock(c.text)) continue;
          textParts.push(c.text);
        } else if (c.type === 'input_image' && typeof c.image_url === 'string') {
          const commaIdx = c.image_url.indexOf(',');
          const mimeMatch = c.image_url.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
          const mime = mimeMatch ? mimeMatch[1] : 'image/png';
          const b64 = commaIdx > 0 ? c.image_url.slice(commaIdx + 1) : '';
          const reg = b64 ? mediaStore.registerInlineBase64(b64, mime, '图片附件', `cxr-${i}-${b64.length}`) : null;
          const safeUrl = sanitizeImageDataUrl(c.image_url, 24_000);
          attachments.push({
            kind: 'image',
            mimeType: mime,
            mediaId: reg?.mediaId,
            thumbUrl: reg?.thumbUrl,
            fullUrl: reg?.fullUrl,
            dataUrl: safeUrl,
            name: '图片附件',
            sizeBytes: reg?.sizeBytes,
          });
        }
      }
      const joined = textParts.join('\n').trim();
      if (role === 'user') {
        attachments.push(...buildUploadedAttachmentsFromText(joined));
        const displayJoined = attachments.length > 0 ? normalizeUploadedMediaDisplayText(joined) : joined;
        if (displayJoined || attachments.length > 0) {
          // Within an active rollout turn only the first user message opens the turn; later ones are
          // mid-turn steering replies that cut the assistant bubble without ending the turn clock.
          const isSteer = turnActive && turnUserSeen;
          flushAssistant(isSteer ? { steerBoundary: true } : { closedByNextUser: true });
          if (!isSteer && carriedFileChanges.length > 0 && !currentAssistant) carriedFileChanges = [];
          turnUserSeen = true;
          messages.push({
            id: `codex-r-u-${i}`,
            role: 'user',
            content: displayJoined,
            timestamp: ts,
            ...(isSteer ? { steer: true } : {}),
            attachments: attachments.length > 0 ? attachments : undefined,
          });
        }
      } else if (role === 'assistant' && joined) {
        const parsedContent = buildCodexAssistantChunks(joined);
        if (parsedContent.chunks.length === 0 && parsedContent.deliverables.length === 0) continue;
        lastItemKind = 'assistant_text';
        const rawPhase =
          payload.phase === 'commentary' || payload.phase === 'final_answer' ? payload.phase : null;
        if (rawPhase) rolloutHasExplicitPhases = true;
        const entryPhase: NonNullable<CodexTimelineEntry['phase']> =
          rawPhase ?? (rolloutHasExplicitPhases ? 'final_answer' : 'legacy');
        if (!currentAssistant) {
          currentAssistant = {
            id: `codex-r-a-${i}`,
            role: 'assistant',
            content: '',
            timestamp: ts,
            turnStartedAt: turnStartedAtMs,
            modelId,
            modelLabel,
            steps: [],
          };
        }
        for (const chunk of parsedContent.chunks) {
          if (chunk.type === 'text') {
            currentAssistant.content = currentAssistant.content
              ? `${currentAssistant.content}\n\n${chunk.text}`
              : chunk.text;
            rolloutTimeline.push({ type: 'text', phase: entryPhase, text: chunk.text });
          } else {
            const startIdx = currentAssistant.attachments?.length ?? 0;
            currentAssistant.attachments = [
              ...(currentAssistant.attachments || []),
              ...chunk.attachments,
            ];
            rolloutTimeline.push({
              type: 'inlineImages',
              phase: entryPhase,
              imageIdxs: chunk.attachments.map((_, ci) => startIdx + ci),
            });
          }
        }
        if (parsedContent.deliverables.length > 0) {
          if (!currentAssistant.deliverables) currentAssistant.deliverables = [];
          for (const d of parsedContent.deliverables) {
            appendCodexDeliverable(currentAssistant.deliverables, d);
          }
        }
        currentAssistant.timestamp = ts;
      }
      continue;
    }

    if (pType === 'reasoning') {
      const summaryArr = Array.isArray(payload.summary) ? (payload.summary as Array<Record<string, unknown>>) : [];
      const text = summaryArr
        .map((s) => (typeof s.text === 'string' ? s.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (text) {
        lastItemKind = 'thinking';
        if (!currentAssistant) {
          currentAssistant = {
            id: `codex-r-a-${i}`,
            role: 'assistant',
            content: '',
            timestamp: ts,
            turnStartedAt: turnStartedAtMs,
            modelId,
            modelLabel,
            steps: [],
          };
        }
        currentAssistant.steps!.push({
          id: `codex-r-think-${i}`,
          kind: 'thinking',
          title: cleanCodexReasoningHeadline(text),
          detail: text,
          status: 'done',
          startedAt: ts,
        });
      }
      continue;
    }

    if (pType === 'function_call' || pType === 'custom_tool_call') {
      if (!currentAssistant) {
        currentAssistant = {
          id: `codex-r-a-${i}`,
          role: 'assistant',
          content: '',
          timestamp: ts,
          turnStartedAt: turnStartedAtMs,
          modelId,
          modelLabel,
          steps: [],
        };
      }
      const name = String(payload.name || 'tool');
      const lowName = name.toLowerCase();
      if (
        CODEX_HIDDEN_MCP_TOOLS.has(lowName) ||
        lowName === 'spawn_agent' ||
        lowName === 'spawnagent' ||
        lowName === 'wait' ||
        lowName === 'send_message' ||
        lowName === 'followup_task' ||
        lowName === 'list_agents'
      ) {
        continue;
      }
      const args = String(payload.arguments || payload.input || '');
      // New Codex rollout stores JS REPL calls as `custom_tool_call` name="exec"; classify internal tools.* instead of labeling all as "Ran exec"!
      if (lowName === 'exec') {
        const hasRealAction = /\btools\.(?:exec_command|apply_patch|view_image|web__run|mcp__|image_gen|write_stdin)\b/i.test(args);
        if (
          !hasRealAction &&
          (/\b(?:load_workspace_dependencies|update_running_summary|update_plan|request_user_input|ALL_TOOLS\.filter)\b/i.test(args))
        ) {
          continue;
        }
      }
      let stepFilePath: string | undefined;
      let stepAdded = 0;
      let stepRemoved = 0;
      if ((lowName.includes('patch') || (lowName === 'exec' && /\btools\.apply_patch\b/i.test(args))) && args.includes('*** ')) {
        // Split patch per file section so each file gets its own accurate +/- diff stats!
        const sections = args.split(/(?=^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+)/m);
        for (const sec of sections) {
          const m = sec.match(/^\*\*\*\s+(Add|Update|Delete)\s+File:\s+([^\r\n]+)/);
          if (!m) continue;
          const kind = m[1] === 'Add' ? 'create' : m[1] === 'Delete' ? 'delete' : 'edit';
          const fp = m[2].trim();
          if (!stepFilePath) stepFilePath = fp;
          if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
          const st = computeUnifiedDiffStats(sec);
          stepAdded += st.added;
          stepRemoved += st.removed;
          const existing = currentAssistant.fileChanges.find((f) => f.path.toLowerCase() === fp.toLowerCase());
          if (existing) {
            existing.added = (existing.added || 0) + st.added;
            existing.removed = (existing.removed || 0) + st.removed;
            existing.kind = mergeCodexFileChangeKind(existing.kind, kind);
            existing.diff = sec.slice(0, 1400);
          } else {
            currentAssistant.fileChanges.push({
              path: fp,
              name: basenameFromPath(fp) || fp,
              kind,
              added: st.added || undefined,
              removed: st.removed || undefined,
              diff: sec.slice(0, 1400),
            });
          }
        }
      }
      const isExecPatch = lowName.includes('patch') || (lowName === 'exec' && Boolean(stepFilePath) && !/\btools\.exec_command\b/i.test(args));
      const isExecViewImage =
        !isExecPatch &&
        (lowName === 'view_image' ||
          (lowName === 'exec' && /\btools\.view_image\b/i.test(args) && !/\btools\.exec_command\b/i.test(args)));
      const isExecWeb =
        !isExecPatch &&
        !isExecViewImage &&
        lowName === 'exec' &&
        /\btools\.web__run\b/i.test(args) &&
        !/\btools\.exec_command\b/i.test(args);
      const isCmd = !isExecViewImage && !isExecWeb && !isExecPatch && (lowName.includes('shell') || lowName.includes('exec'));
      let cleanDetail = args.slice(0, 1200);
      let cleanTitle = stepFilePath ? `Edited ${basenameFromPath(stepFilePath)}` : name;
      let stepKind: ExecutionStep['kind'] = isExecPatch ? 'file_edit' : isExecViewImage ? 'image_view' : isExecWeb ? 'search' : isCmd ? 'command' : 'tool';
      let resolvedToolName = isExecWeb ? 'web_search' : name;
      if (isExecViewImage) {
        cleanTitle = 'Viewed image';
      } else if (isExecWeb) {
        const qm = args.match(/(?:"q"|'q'|q)\s*:\s*(?:"([^"]+)"|'([^']+)')/);
        cleanTitle = qm ? `Search: ${(qm[1] || qm[2] || '').slice(0, 60)}` : 'Searched the web';
      } else if (isCmd) {
        let cmdStr = '';
        try {
          const parsed = JSON.parse(args) as Record<string, unknown>;
          cmdStr =
            typeof parsed.cmd === 'string'
              ? parsed.cmd
              : typeof parsed.command === 'string'
                ? parsed.command
                : Array.isArray(parsed.command)
                  ? parsed.command.map(String).join(' ')
                  : '';
        } catch {
          cmdStr = extractCodexExecCommand(args);
        }
        if (cmdStr) {
          const cleanCmd = cleanCodexCommandDisplay(cmdStr);
          cleanDetail = cleanCmd.slice(0, 1200);
          const classified = classifyCodexShellCommand(cleanCmd);
          stepKind = classified.kind;
          cleanTitle = classified.title;
          if (classified.filePath && !stepFilePath) stepFilePath = classified.filePath;
          if (classified.toolName) resolvedToolName = classified.toolName;
        } else if (lowName === 'exec' && /\btools\.mcp__node_repl__js\b/i.test(args)) {
          stepKind = 'tool';
          cleanTitle = 'Ran JS script';
        }
      }
      const callStep: ExecutionStep = {
        id: String(payload.call_id || `codex-r-call-${i}`),
        kind: stepKind,
        title: cleanTitle,
        detail: cleanDetail || undefined,
        filePath: stepFilePath,
        status: 'done',
        startedAt: ts,
        toolName: resolvedToolName,
        added: stepAdded || undefined,
        removed: stepRemoved || undefined,
      };
      const callKey = String(payload.call_id || '');
      if (callKey) openToolCalls.set(callKey, callStep);
      lastItemKind = stepKind;
      currentAssistant.steps!.push(callStep);
      rolloutTimeline.push({ type: 'step', stepId: callStep.id });
      continue;
    }

    if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const callId = String(payload.call_id || '');
      const rawOut = payload.output;
      const outText =
        typeof rawOut === 'string'
          ? rawOut
          : Array.isArray(rawOut)
            ? (rawOut as unknown[])
                .map((x) => (x && typeof x === 'object' && typeof (x as Record<string, unknown>).text === 'string' ? String((x as Record<string, unknown>).text) : ''))
                .filter(Boolean)
                .join('\n')
            : String(rawOut || '');
      const out = outText.slice(0, 3000);
      openToolCalls.delete(callId);
      if (currentAssistant && callId) {
        const matched = currentAssistant.steps?.find((s) => s.id === callId);
        if (matched) {
          if (out) matched.output = out;
          const toolImages = extractCodexToolImageAttachments(rawOut, `codex-ro-${i}`);
          if (toolImages.length > 0) matched.attachments = [...(matched.attachments || []), ...toolImages];
        }
      }
    }
  }

  flushAssistant({ forceTurnComplete: !turnActive });
  if (turnActive && activeTurnStartedAtMs !== undefined) {
    // Mid-turn steer splits one active turn into several assistant segments; none of them is finished yet.
    for (const m of messages) {
      if (m.role === 'assistant' && m.turnStartedAt === activeTurnStartedAtMs) m.turnComplete = false;
    }
  }
  let liveStatus: string | undefined;
  if (turnActive) {
    const runningSteps = Array.from(openToolCalls.values());
    for (const st of runningSteps) st.status = 'running';
    const lastRunning = runningSteps[runningSteps.length - 1];
    if (lastRunning) {
      liveStatus = formatStepLiveStatus(lastRunning);
    } else if (lastItemKind === 'assistant_text') {
      liveStatus = 'Writing response';
    } else {
      liveStatus = 'Thinking';
    }
  }
  return {
    messages,
    contextWindow,
    lastPermissionModeId,
    liveState: {
      active: turnActive,
      turnId: turnActive ? activeTurnId : undefined,
      startedAtMs: turnActive ? activeTurnStartedAtMs : undefined,
    },
    liveStatus,
    ...(rolloutSubagents.size > 0 ? { subagents: Array.from(rolloutSubagents.values()) } : {}),
  };
}

export class CodexAdapter implements DesktopAdapter {
  readonly agent = 'codex' as const;
  private ws: WebSocket | null = null;
  private initialized = false;
  private connecting: Promise<boolean> | null = null;
  private reqId = 1;
  private pending = new Map<number, PendingRpc>();
  private events: AdapterEvents | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private modelCache = new Map<string, ModelOption>();
  private activeTurnIds = new Map<string, string>();
  private loadedThreads = new Set<string>();
  private releasingThreads = new Map<string, number>();
  private releasePromises = new Map<string, Promise<void>>();
  private unsubscribeTimers = new Map<string, NodeJS.Timeout>();
  private turnStartCache = new Map<string, number>();
  private notifyDebounce = new Map<string, NodeJS.Timeout>();
  private rateLimitsCache: { fetchedAt: number; quotas: QuotaBucket[] } | null = null;
  private fetchingRateLimits = false;
  private rolloutCache = new Map<
    string,
    { mtimeMs: number; size: number; parsed: ReturnType<typeof parseCodexRolloutJsonl> }
  >();
  private bgTerminalsCache = new Map<string, Map<string, BackgroundTaskItem>>();
  private rolloutLiveCache = new Map<string, { mtimeMs: number; size: number; state: CodexRolloutLiveState }>();
  private olderThreadsCache: {
    fetchedAt: number;
    threads: Array<Record<string, unknown>>;
    readStates: Record<string, unknown>;
  } | null = null;
  private readStateOverrides = new Map<string, { unread: boolean; ts: number }>();
  private fetchingOlderThreads = false;
  private threadListSortKey: 'recency_at' | 'updated_at' = 'recency_at';
  private inflightListSessions: Promise<SessionSummary[]> | null = null;
  private olderThreadsTimer: NodeJS.Timeout | null = null;
  private sessionPermissionOverrides = new Map<string, string>();
  private lastGlobalPermissionModeId = 'workspace-write:never';
  private livePermissionModes: PermissionModeOption[] = CODEX_PERMISSION_MODES;
  private ephemeralThreadIds = new Set<string>();
  private pendingNeedsInput = new Map<string, NeedsInputInfo>();
  private pendingQuestionRequests = new Map<
    string,
    { requestId: number | string; threadId: string; question: PendingQuestion; ts: number }
  >();
  private pendingApprovalRequests = new Map<
    string,
    {
      requestId: number | string;
      threadId: string;
      method: string;
      question: PendingQuestion;
      decisions: Record<string, unknown>;
      ts: number;
    }
  >();
  private asyncQuestionCache = new Map<string, PendingQuestion>();
  private suppressParsedReadonlyQuestionUntil = new Map<string, number>();
  private recentSends = new Map<
    string,
    Array<{ text: string; ts: number; attachments?: ChatMessage['attachments'] }>
  >();
  private pendingAutoTitle = new Map<string, CodexAutoTitleJob>();
  private autoTitleInFlight = new Set<string>();
  private autoTitleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private autoTitleRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly autoTitleStatePath: string;
  /** Bumped on every user rename so an in-flight auto title can never overwrite the user's choice. */
  private titleWriteEpoch = new Map<string, number>();
  private explicitTitleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private ephemeralTurnTexts = new Map<string, string>();
  private ephemeralTurnFinished = new Set<string>();
  private ephemeralWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private turnCompletedWaiters = new Map<string, Array<() => void>>();
  private nativeProjectsCache: Array<{ id: string; name: string; path: string; lastUsedAt?: number }> = [];
  private subagentThreadInfo = new Map<string, { nickname?: string; role?: string; preview?: string }>();
  // Fallback title text learned from full thread details (first user message) so list + detail agree
  // even when thread/list returns no preview for a conversation.
  private titleFallbackCache = new Map<string, string>();
  private codexGlobalStateCache: {
    sig: string;
    projects: ProjectOption[];
    pinnedIds: Set<string>;
    defaultModel?: string;
    defaultEffort?: string;
  } | null = null;

  constructor(private readonly wsUrl: string, opts?: { autoTitleStatePath?: string }) {
    this.autoTitleStatePath =
      opts?.autoTitleStatePath || path.join(os.homedir(), '.multiagent-mobile-codex-pending-titles.json');
  }

  async start(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.stopped = false;
    this.loadPersistedPendingAutoTitles();
    const connected = await this.ensureConnected().catch(() => false);
    if (connected && this.pendingAutoTitle.size > 0) this.schedulePendingAutoTitleRecovery();
  }

  private setSessionPermissionOverride(threadId: string, permissionModeId: string): void {
    this.sessionPermissionOverrides.delete(threadId);
    this.sessionPermissionOverrides.set(threadId, permissionModeId);
    if (this.sessionPermissionOverrides.size > 500) {
      const oldest = this.sessionPermissionOverrides.keys().next().value;
      if (oldest) this.sessionPermissionOverrides.delete(oldest);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.olderThreadsTimer) {
      clearTimeout(this.olderThreadsTimer);
      this.olderThreadsTimer = null;
    }
    if (this.autoTitleRecoveryTimer) {
      clearTimeout(this.autoTitleRecoveryTimer);
      this.autoTitleRecoveryTimer = null;
    }
    for (const t of this.autoTitleTimers.values()) clearTimeout(t);
    this.autoTitleTimers.clear();
    for (const t of this.explicitTitleTimers.values()) clearTimeout(t);
    this.explicitTitleTimers.clear();
    for (const t of this.notifyDebounce.values()) clearTimeout(t);
    this.notifyDebounce.clear();
    for (const t of this.unsubscribeTimers.values()) clearTimeout(t);
    this.unsubscribeTimers.clear();
    // Cleanly release any idle threads loaded by our bridge before disconnecting so Codex Desktop never sees a writer lock!
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.initialized) {
      const idleThreads = Array.from(this.loadedThreads).filter((tid) => !this.activeTurnIds.has(tid));
      await Promise.allSettled(
        idleThreads.map((tid) => this.rawCall('thread/unsubscribe', { threadId: tid }, 2000).catch(() => {}))
      );
    }
    this.loadedThreads.clear();
    this.releasingThreads.clear();
    this.releasePromises.clear();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.initialized = false;
  }

  private cancelScheduledUnsubscribe(threadId: string): void {
    const t = this.unsubscribeTimers.get(threadId);
    if (t) {
      clearTimeout(t);
      this.unsubscribeTimers.delete(threadId);
    }
  }

  /**
   * Releases the cross-process `thread-writer-locks/<threadId>.lock` held by our separate `codex app-server`
   * once a turn is over. `thread/unsubscribe` stops the subscription and, with `thread_unload_delay_secs: 0`,
   * the server evicts the thread and drops the lock almost immediately; the grace window below covers slow
   * eviction so our own lock is never reported as an external writer.
   */
  private scheduleThreadRelease(threadId: string, delayMs = 0): void {
    this.cancelScheduledUnsubscribe(threadId);
    const timer = setTimeout(() => {
      this.unsubscribeTimers.delete(threadId);
      if (this.activeTurnIds.has(threadId)) return;
      const run = (async () => {
        try {
          await this.rpc('thread/unsubscribe', { threadId });
          this.releasingThreads.set(threadId, Date.now() + CODEX_RELEASING_GRACE_MS);
          this.loadedThreads.delete(threadId);
        } catch {
          // Unsubscribe failed on a live connection: keep loadedThreads so our own lock is not reported as external.
        }
      })();
      this.releasePromises.set(threadId, run);
      void run.finally(() => {
        if (this.releasePromises.get(threadId) === run) this.releasePromises.delete(threadId);
      });
    }, delayMs);
    this.unsubscribeTimers.set(threadId, timer);
  }

  /** Lets an in-flight release finish before resuming so a stale `thread/unsubscribe` cannot land after `thread/resume`. */
  private async waitForPendingRelease(threadId: string): Promise<void> {
    const pending = this.releasePromises.get(threadId);
    if (pending) await pending.catch(() => {});
  }

  private async releaseStaleIdleLoadedThreads(): Promise<void> {
    try {
      const loaded = await this.rawCall<{ data?: string[] }>('thread/loaded/list', {}, 4000);
      for (const tid of loaded.data || []) {
        if (!tid || this.activeTurnIds.has(tid)) continue;
        // Verify thread is truly idle before unsubscribing
        const info = await this.rawCall<{ thread?: { status?: { type?: string } } }>(
          'thread/read',
          { threadId: tid, includeTurns: false },
          3000
        ).catch(() => null);
        const stType = info?.thread?.status?.type || 'idle';
        if (stType !== 'active' && stType !== 'running') {
          try {
            await this.rawCall('thread/unsubscribe', { threadId: tid }, 2500);
            this.releasingThreads.set(tid, Date.now() + CODEX_RELEASING_GRACE_MS);
            this.loadedThreads.delete(tid);
          } catch {
            // keep loadedThreads so our own held lock is not mistaken for an external writer
          }
        }
      }
    } catch {
      // ignore if server doesn't support thread/loaded/list
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const attempt = this.reconnectAttempt++;
    const base = Math.min(15_000, 400 * Math.pow(1.7, attempt));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected().catch(() => {});
    }, delay);
  }

  /** Whether a subagent thread still has a live writer: loaded by our app-server or writer-locked by Desktop/CLI. */
  private isCodexSubagentThreadLive(threadId: string): boolean {
    if (!threadId) return false;
    if (this.activeTurnIds.has(threadId) || this.loadedThreads.has(threadId)) return true;
    return isCodexThreadWriterLockHeld(threadId, getCodexHomeDir());
  }

  /** Whether another Codex process (Desktop / CLI / another app-server) holds this thread's writer lock. */
  private isWriterLockHeldExternally(threadId: string): boolean {
    if (!threadId) return false;
    if (this.activeTurnIds.has(threadId) || this.loadedThreads.has(threadId)) return false;
    const releasingUntil = this.releasingThreads.get(threadId);
    if (releasingUntil) {
      if (releasingUntil > Date.now()) return false;
      this.releasingThreads.delete(threadId);
    }
    return isCodexThreadWriterLockHeld(threadId, getCodexHomeDir());
  }

  private getRolloutLiveStateForFile(filePath: string): CodexRolloutLiveState {
    if (!filePath) return { active: false };
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      return { active: false };
    }
    const cached = this.rolloutLiveCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.state;
    let state: CodexRolloutLiveState;
    if (cached && cached.state.active && st.size > cached.size) {
      // Appended bytes only: rescan a small overlap so a line split at the previous EOF is still parsed whole.
      const inc = scanCodexRolloutLifecycle(filePath, Math.max(0, cached.size - 2048));
      state = inc || cached.state;
    } else {
      state = readCodexRolloutLiveState(filePath);
    }
    if (this.rolloutLiveCache.size >= 1000) {
      const oldest = this.rolloutLiveCache.keys().next().value;
      if (oldest) this.rolloutLiveCache.delete(oldest);
    }
    this.rolloutLiveCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, state });
    return state;
  }

  /**
   * Cached async questions (`request_user_input_async`) can be answered from Codex Desktop without notifying
   * our standalone app-server; once the thread has newer activity than the question, it is stale.
   */
  private getFreshAsyncQuestion(threadId: string, threadRecencyMs: number): PendingQuestion | undefined {
    const cached = this.asyncQuestionCache.get(threadId);
    if (!cached) return undefined;
    if (threadRecencyMs > 0 && cached.ts < threadRecencyMs) {
      this.asyncQuestionCache.delete(threadId);
      return undefined;
    }
    return cached;
  }

  /**
   * Detect a turn running in Codex Desktop / CLI / another app-server process. Those turns never notify our
   * standalone app-server, so we combine the rollout tail (`task_started` without completion) with the
   * cross-process writer lock being held by another process.
   */
  private isCodexTurnRunningElsewhere(threadId: string, rolloutPath: string): boolean {
    if (!threadId || !rolloutPath) return false;
    if (this.activeTurnIds.has(threadId) || this.loadedThreads.has(threadId)) return false;
    if (!this.getRolloutLiveStateForFile(rolloutPath).active) return false;
    return this.isWriterLockHeldExternally(threadId);
  }

  private async ensureConnected(): Promise<boolean> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.initialized) return true;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true;
          this.connecting = null;
          resolve(ok);
        }
      };

      const socket = new WebSocket(this.wsUrl);
      let opened = false;
      const connectTimeout = setTimeout(() => {
        try {
          socket.terminate();
        } catch {}
        done(false);
      }, 4000);

      socket.on('open', async () => {
        clearTimeout(connectTimeout);
        opened = true;
        this.ws = socket;
        try {
          await this.rawCall('initialize', {
            clientInfo: { name: 'multiagent-mobile', version: '1.0.0' },
            capabilities: { experimentalApi: true },
          });
          socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
          this.initialized = true;
          this.reconnectAttempt = 0;
          void this.releaseStaleIdleLoadedThreads();
          done(true);
        } catch {
          this.initialized = false;
          try {
            socket.close();
          } catch {}
          done(false);
        }
      });

      socket.on('message', (data) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (typeof msg.method === 'string') {
          const params = (msg.params as Record<string, unknown>) || {};
          if (msg.id !== undefined && msg.id !== null) {
            // Server-initiated JSON-RPC request (e.g. item/tool/requestUserInput) — must be answered with a response carrying the same id
            this.handleServerRequest(msg.id as number | string, msg.method, params);
          } else {
            // Server notification (live streaming turn/item events!)
            this.handleNotification(msg.method, params);
          }
          return;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) {
            const e = msg.error as Record<string, unknown>;
            p.reject(new Error(String(e.message || JSON.stringify(e))));
          } else {
            p.resolve(msg.result);
          }
        }
      });

      socket.on('close', () => {
        clearTimeout(connectTimeout);
        if (opened && this.ws !== socket) {
          // Late close event from a replaced/timed-out socket: never tear down the live connection's state.
          done(false);
          return;
        }
        this.initialized = false;
        if (this.ws === socket) this.ws = null;
        // Turn tracking is bound to the old connection; stale ids would block later lock cleanup.
        this.activeTurnIds.clear();
        this.loadedThreads.clear();
        this.releasingThreads.clear();
        this.releasePromises.clear();
        this.pendingNeedsInput.clear();
        for (const [id, p] of this.pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error('Codex app-server disconnected'));
          this.pending.delete(id);
        }
        this.pendingQuestionRequests.clear();
        this.pendingApprovalRequests.clear();
        this.asyncQuestionCache.clear();
        done(false);
        this.scheduleReconnect();
      });

      socket.on('error', () => {
        clearTimeout(connectTimeout);
        done(false);
      });
    });

    return this.connecting;
  }

  private sendServerError(requestId: number | string | undefined, code: number, message: string): void {
    if (requestId === undefined) return;
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code, message } }));
      }
    } catch {}
  }

  private handleServerRequest(requestId: number | string, method: string, params: Record<string, unknown>): void {
    if (method === 'item/tool/requestUserInput') {
      const threadId = typeof params.threadId === 'string' ? params.threadId : '';
      if (threadId) {
        if (this.pendingQuestionRequests.has(threadId) || this.pendingApprovalRequests.has(threadId)) {
          // Never overwrite an existing pending request: its JSON-RPC id would be lost and the turn would hang.
          this.sendServerError(requestId, -32002, '当前会话已有待处理的审批/提问，请先回答当前卡片');
          return;
        }
        const ts = Date.now();
        const question = buildCodexPendingQuestion(params, requestId, ts, true);
        if (question) {
          this.pendingQuestionRequests.set(threadId, { requestId, threadId, question, ts });
        }
      }
      // Existing notification path still drives pendingNeedsInput badges, snapshot dirty flags and debounced detail push.
      this.handleNotification(method, params);
      return;
    }
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const threadId = typeof params.threadId === 'string' ? params.threadId : '';
      if (threadId) {
        if (this.pendingQuestionRequests.has(threadId) || this.pendingApprovalRequests.has(threadId)) {
          this.sendServerError(requestId, -32002, '当前会话已有待处理的审批/提问，请先回答当前卡片');
          return;
        }
        const ts = Date.now();
        const { question, decisions } = buildCodexApprovalRequestInfo(
          method as 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval',
          params,
          requestId,
          ts
        );
        this.pendingApprovalRequests.set(threadId, { requestId, threadId, method, question, decisions, ts });
      }
      this.handleNotification(method, params);
      return;
    }
    // Approval / option-picker server requests expect a JSON-RPC response; without one the bridge-driven turn
    // hangs forever under on-request permission modes. Unsupported requests get an explicit error so Codex
    // fails fast with a readable message instead of waiting indefinitely.
    this.sendServerError(
      requestId,
      -32001,
      'MultiAgent 手机端暂不支持在回合中处理该请求（审批/选项），请在电脑端操作或改用无需审批的权限模式'
    );
    // Do NOT run the notification path for requests we answered with an error: it would leave a
    // dangling pendingNeedsInput/waiting state with no actionable card.
  }

  private sendServerResponse(id: number | string, result: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Codex app-server WebSocket is not connected');
    }
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const threadId =
      typeof params.threadId === 'string'
        ? params.threadId
        : typeof (params.thread as Record<string, unknown> | undefined)?.id === 'string'
          ? String((params.thread as Record<string, unknown>).id)
          : '';
    if (!threadId) return;

    if (this.ephemeralThreadIds.has(threadId)) {
      if (method === 'turn/completed' || method === 'turn/aborted' || method === 'turn/failed') {
        if (method === 'turn/completed') {
          const turn = (params.turn as Record<string, unknown> | undefined) || {};
          const items = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
          const lastAgent = [...items]
            .reverse()
            .find((it) => it.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim());
          const text = String(lastAgent?.text || turn.lastAgentMessage || '').trim();
          if (text) this.ephemeralTurnTexts.set(threadId, text);
        }
        this.ephemeralTurnFinished.add(threadId);
        const waiters = this.turnCompletedWaiters.get(threadId);
        if (waiters) {
          this.turnCompletedWaiters.delete(threadId);
          for (const fn of waiters) fn();
        }
      }
      return;
    }

    if (method === 'turn/started') {
      const turnId = String((params.turn as Record<string, unknown> | undefined)?.id || params.turnId || '');
      if (turnId) {
        this.activeTurnIds.set(threadId, turnId);
        const turnKey = `${threadId}:${turnId}`;
        if (!this.turnStartCache.has(turnKey)) this.turnStartCache.set(turnKey, Date.now());
      }
      this.pendingNeedsInput.delete(threadId);
      this.pendingQuestionRequests.delete(threadId);
      this.pendingApprovalRequests.delete(threadId);
      this.asyncQuestionCache.delete(threadId);
      this.cancelScheduledUnsubscribe(threadId);
      // Like Claude's early title request: name the new thread as soon as its first turn starts
      // instead of waiting for a long turn to finish; turn/completed stays as the retry/fallback.
      const earlyTitleJob = this.pendingAutoTitle.get(threadId);
      if (earlyTitleJob?.prompt && !this.autoTitleInFlight.has(threadId)) {
        void this.generateCodexAutoTitle(threadId, earlyTitleJob).catch((err) => {
          console.warn('[codex] auto title failed:', err instanceof Error ? err.message : String(err));
        });
      }
      this.events?.onSnapshotDirty();
    } else if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/tool/requestUserInput'
    ) {
      const isQ = method.includes('requestUserInput');
      const qs = Array.isArray(params.questions) ? (params.questions as Array<Record<string, unknown>>) : [];
      const q0 = typeof qs[0]?.question === 'string' ? qs[0].question.trim() : '';
      const cmdHint = typeof params.command === 'string' ? params.command.slice(0, 80) : '';
      const title = isQ
        ? q0 || '需要你的输入'
        : method.includes('commandExecution')
          ? cmdHint ? `需要批准执行: ${cmdHint}` : '需要批准执行命令'
          : method.includes('fileChange')
            ? '需要批准修改文件'
            : '需要批准权限请求';
      this.pendingNeedsInput.set(threadId, {
        kind: isQ ? 'question' : 'approval',
        title: title.slice(0, 120),
        detail: typeof params.reason === 'string' ? params.reason.slice(0, 240) : undefined,
        ts: Date.now(),
      });
      this.events?.onSnapshotDirty();
    } else if (method === 'turn/completed' || method === 'turn/aborted' || method === 'turn/failed') {
      this.activeTurnIds.delete(threadId);
      this.pendingNeedsInput.delete(threadId);
      this.pendingQuestionRequests.delete(threadId);
      this.pendingApprovalRequests.delete(threadId);
      if (this.loadedThreads.has(threadId)) {
        this.scheduleThreadRelease(threadId);
      }
      const titleJob = this.pendingAutoTitle.get(threadId);
      if (titleJob) {
        void this.generateCodexAutoTitle(threadId, titleJob).catch((err) => {
          console.warn('[codex] auto title failed:', err instanceof Error ? err.message : String(err));
        });
      }
      this.events?.onSnapshotDirty();
    }

    if (method.startsWith('turn/') || method.startsWith('item/') || method.startsWith('thread/')) {
      if (this.notifyDebounce.has(threadId)) return;
      const timer = setTimeout(async () => {
        this.notifyDebounce.delete(threadId);
        // Skip expensive rollout/detail rebuilds while no phone has this session open.
        if (this.events?.isSessionSubscribed && !this.events.isSessionSubscribed(threadId)) return;
        try {
          const detail = await this.getSessionDetail(threadId, { limit: 60 });
          this.events?.onSessionUpdated(detail);
        } catch {
          // ignore transient poll errors
        }
      }, 450);
      this.notifyDebounce.set(threadId, timer);
    }
  }

  private rawCall<T = unknown>(method: string, params: unknown, timeoutMs = 15000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Codex app-server WebSocket is not connected'));
        return;
      }
      const id = this.reqId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  private async rpc<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> {
    const ok = await this.ensureConnected();
    if (!ok) {
      throw new Error(`无法连接本机 Codex app-server (${this.wsUrl})`);
    }
    return this.rawCall<T>(method, params, timeoutMs);
  }

  private noteReadState(threadId: string, unread: boolean): void {
    if (!threadId) return;
    this.readStateOverrides.set(threadId, { unread, ts: Date.now() });
    if (this.readStateOverrides.size > 2000) {
      const oldest = this.readStateOverrides.keys().next().value;
      if (oldest) this.readStateOverrides.delete(oldest);
    }
  }

  private async refreshNativeProjects(): Promise<void> {
    try {
      const res = await this.rpc<{ data?: Array<Record<string, unknown>> }>('project/list', {});
      if (!Array.isArray(res.data)) return;
      const list: Array<{ id: string; name: string; path: string; lastUsedAt?: number }> = [];
      for (const raw of res.data) {
        const id = String(raw.id || '');
        const roots = Array.isArray(raw.roots) ? (raw.roots as Array<Record<string, unknown>>) : [];
        const p0 = roots.map((r) => (typeof r.path === 'string' ? r.path : '')).find(Boolean) || '';
        if (!id || !p0) continue;
        const ts = toMs(raw.updatedAt || raw.createdAt || 0, 0);
        list.push({
          id,
          name: String(raw.name || basenameFromPath(p0) || p0),
          path: p0,
          lastUsedAt: ts > 0 ? ts : undefined,
        });
      }
      this.nativeProjectsCache = list;
    } catch {
      // keep previous cache when project/list is unavailable
    }
  }

  private readCodexGlobalState(): {
    projects: ProjectOption[];
    pinnedIds: Set<string>;
    defaultModel?: string;
    defaultEffort?: string;
  } {
    const codexHome = getCodexHomeDir();
    const cfgPath = path.join(codexHome, 'config.toml');
    const gsPath = path.join(codexHome, '.codex-global-state.json');
    const sigOf = (p: string): string => {
      try {
        const st = fs.statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return 'missing';
      }
    };
    const sig = `${sigOf(cfgPath)}|${sigOf(gsPath)}`;
    if (!this.codexGlobalStateCache || this.codexGlobalStateCache.sig !== sig) {
      this.codexGlobalStateCache = this.loadCodexGlobalStateFiles(cfgPath, gsPath, sig);
    }
    const base = this.codexGlobalStateCache;
    const projects: ProjectOption[] = [...base.projects];
    const seenPaths = new Set(projects.map((p) => p.path.toLowerCase()).filter(Boolean));

    for (const np of this.nativeProjectsCache) {
      const norm = np.path.toLowerCase();
      if (!norm || seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      projects.push({
        id: np.id,
        agent: 'codex',
        name: np.name,
        path: np.path,
        lastUsedAt: np.lastUsedAt,
      });
    }

    return {
      projects,
      pinnedIds: new Set(base.pinnedIds),
      defaultModel: base.defaultModel,
      defaultEffort: base.defaultEffort,
    };
  }

  private loadCodexGlobalStateFiles(
    cfgPath: string,
    gsPath: string,
    sig: string
  ): {
    sig: string;
    projects: ProjectOption[];
    pinnedIds: Set<string>;
    defaultModel?: string;
    defaultEffort?: string;
  } {
    const projects: ProjectOption[] = [
      {
        id: CODEX_NO_PROJECT_ID,
        agent: 'codex',
        name: '无项目',
        path: '',
      },
    ];
    const seenPaths = new Set<string>();
    const pinnedIds = new Set<string>();
    let defaultModel: string | undefined;
    let defaultEffort: string | undefined;

    try {
      if (fs.existsSync(cfgPath)) {
        const txt = fs.readFileSync(cfgPath, 'utf8');
        const m = txt.match(/^\s*model\s*=\s*"([^"]+)"/m);
        const e = txt.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
        if (m) defaultModel = m[1];
        if (e) defaultEffort = e[1];
      }
    } catch {}

    try {
      if (fs.existsSync(gsPath)) {
        const gs = JSON.parse(fs.readFileSync(gsPath, 'utf8')) as Record<string, unknown>;
        if (Array.isArray(gs['pinned-thread-ids'])) {
          for (const id of gs['pinned-thread-ids']) pinnedIds.add(String(id));
        }
        // Codex Desktop migrated its native pins into electron-owner-value entries
        // (`electron-owner-value:app-server-migrated-pinned-thread-ids-by-host:<hash>`); read those too so
        // conversations pinned on the desktop show up in Home's Pinned section (union with the legacy key).
        for (const [key, val] of Object.entries(gs)) {
          if (!key.includes('app-server-migrated-pinned-thread-ids-by-host:')) continue;
          if (Array.isArray(val)) {
            for (const id of val) pinnedIds.add(String(id));
          } else if (val && typeof val === 'object') {
            for (const hostIds of Object.values(val as Record<string, unknown>)) {
              if (!Array.isArray(hostIds)) continue;
              for (const id of hostIds) pinnedIds.add(String(id));
            }
          }
        }

        const localProjects = (gs['local-projects'] as Record<string, Record<string, unknown>>) || {};
        for (const proj of Object.values(localProjects)) {
          const roots = Array.isArray(proj.rootPaths) ? (proj.rootPaths as string[]) : [];
          const p0 = roots[0];
          if (!p0) continue;
          const norm = p0.toLowerCase();
          if (seenPaths.has(norm)) continue;
          seenPaths.add(norm);
          projects.push({
            id: String(proj.id || p0),
            agent: 'codex',
            name: String(proj.name || basenameFromPath(p0)),
            path: p0,
            lastUsedAt: Number(proj.updatedAt || proj.createdAt || 0) || undefined,
          });
        }

        for (const [key, val] of Object.entries(gs)) {
          if ((key.includes('saved-workspace-roots') || key.includes('active-workspace-roots')) && Array.isArray(val)) {
            for (const root of val) {
              const p = String(root || '');
              if (!p) continue;
              const norm = p.toLowerCase();
              if (seenPaths.has(norm)) continue;
              seenPaths.add(norm);
              projects.push({
                id: p,
                agent: 'codex',
                name: basenameFromPath(p) || p,
                path: p,
              });
            }
          }
        }
      }
    } catch {}

    return { sig, projects, pinnedIds, defaultModel, defaultEffort };
  }

  async getDefaultProjectRoot(): Promise<string | undefined> {
    return getDefaultProjectsRoot();
  }

  async createProject(payload: { folderPath?: string; name?: string }): Promise<ProjectOption> {
    if (!(await this.ensureConnected())) {
      throw new Error(`无法连接本机 Codex app-server (${this.wsUrl})`);
    }
    let folderPath: string;
    let createdDir: string | null = null;
    if (payload.folderPath) {
      folderPath = normalizeExistingFolderPath(payload.folderPath);
      const norm = folderPath.toLowerCase();
      const existingState = this.readCodexGlobalState().projects.find(
        (p) => p.id !== CODEX_NO_PROJECT_ID && p.path && path.resolve(p.path).toLowerCase() === norm
      );
      if (existingState) return existingState;
      await this.refreshNativeProjects();
      const nativeExisting = this.nativeProjectsCache.find((np) => path.resolve(np.path).toLowerCase() === norm);
      if (nativeExisting) {
        return {
          id: nativeExisting.id,
          agent: 'codex',
          name: nativeExisting.name,
          path: nativeExisting.path,
          lastUsedAt: nativeExisting.lastUsedAt,
        };
      }
    } else {
      const root = (await this.getDefaultProjectRoot()) || getDefaultProjectsRoot();
      folderPath = ensureNewProjectDir(root, payload.name || '');
      createdDir = folderPath;
    }
    const name = payload.name?.trim().slice(0, 120) || basenameFromPath(folderPath) || folderPath;
    let res: { project?: Record<string, unknown> };
    try {
      res = await this.rpc<{ project?: Record<string, unknown> }>('project/create', {
        idempotencyKey: crypto.randomUUID(),
        name,
        roots: [{ path: folderPath }],
      });
    } catch (err) {
      removeCreatedProjectDir(createdDir);
      throw err;
    }
    const proj = res.project || {};
    const id = String(proj.id || '');
    if (!id) throw new Error('Codex project/create did not return a project id');
    const returnedRoots = Array.isArray(proj.roots) ? (proj.roots as Array<Record<string, unknown>>) : [];
    const p0 = returnedRoots.map((r) => (typeof r.path === 'string' ? r.path : '')).find(Boolean) || folderPath;
    await this.refreshNativeProjects();
    this.events?.onSnapshotDirty();
    return { id, agent: 'codex', name: String(proj.name || name), path: p0 };
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const connected = await this.ensureConnected();
    if (connected) await this.refreshNativeProjects();
    const state = this.readCodexGlobalState();

    if (!connected) {
      return {
        agent: 'codex',
        displayName: 'Codex',
        available: false,
        statusDetail: `未连接到本机 codex app-server (${this.wsUrl})`,
        canCreateSession: false,
        canSendMessage: false,
        canSwitchModel: false,
        canCancelTurn: false,
        canAttachImages: false,
        canPinSession: true,
        models: [],
        projects: state.projects,
        quotas: [],
      };
    }

    const parseRateLimitsResponse = (val: Record<string, unknown> | undefined): QuotaBucket[] => {
      const out: QuotaBucket[] = [];
      if (!val) return out;
      const rl = (val.rateLimits as Record<string, unknown>) || {};
      const addWin = (winObj: unknown, key: string, defaultLabel: string) => {
        if (!winObj || typeof winObj !== 'object') return;
        const w = winObj as Record<string, unknown>;
        const used = Number(w.usedPercent);
        if (!Number.isFinite(used)) return;
        const mins = Number(w.windowDurationMins || 0);
        const winLabel =
          mins >= 40000 ? 'Monthly limit' : mins >= 9000 ? 'Weekly limit' : mins > 0 ? `${Math.round(mins / 60)}h limit` : defaultLabel;
        out.push({
          id: `codex:${key}`,
          group: 'Codex',
          label: winLabel,
          window: mins >= 40000 ? 'monthly' : mins >= 9000 ? 'weekly' : mins > 0 && mins <= 360 ? '5h' : key,
          remainingFraction: Math.max(0, Math.min(1, 1 - used / 100)),
          resetTime: w.resetsAt ? new Date(toMs(w.resetsAt)).toISOString() : undefined,
        });
      };
      addWin(rl.primary, 'primary', 'Primary limit');
      addWin(rl.secondary, 'secondary', 'Secondary limit');
      return out;
    };

    const modelsPromise = this.rpc<{ data?: Array<Record<string, unknown>> }>('model/list', { limit: 50 });
    const cfgPromise = this.rpc<{ config?: Record<string, unknown> }>('config/read', {}).catch(
      () => ({} as { config?: Record<string, unknown> })
    );
    const reqsPromise = this.rpc<{ requirements?: Record<string, unknown> }>('configRequirements/read', {}).catch(
      () => ({} as { requirements?: Record<string, unknown> })
    );

    // `account/rateLimits/read` hits OpenAI over the network (~2s): cache for 3m and refresh in background so Home refresh stays < 0.5s!
    const rateLimitsFresh = this.rateLimitsCache && Date.now() - this.rateLimitsCache.fetchedAt < 180_000;
    if (!rateLimitsFresh && !this.fetchingRateLimits) {
      this.fetchingRateLimits = true;
      void this.rpc<Record<string, unknown>>('account/rateLimits/read', {})
        .then((val) => {
          this.rateLimitsCache = { fetchedAt: Date.now(), quotas: parseRateLimitsResponse(val) };
          this.events?.onSnapshotDirty();
        })
        .catch(() => {})
        .finally(() => {
          this.fetchingRateLimits = false;
        });
    }

    const [modelsRes, cfgRes, reqsRes] = await Promise.allSettled([modelsPromise, cfgPromise, reqsPromise]);

    const liveCfg = cfgRes.status === 'fulfilled' ? cfgRes.value?.config || {} : {};
    const liveReqs = reqsRes.status === 'fulfilled' ? reqsRes.value?.requirements || {} : {};
    const allowedSandboxes = Array.isArray(liveReqs.allowedSandboxModes)
      ? new Set((liveReqs.allowedSandboxModes as unknown[]).map(String))
      : null;
    const allowedApprovals = Array.isArray(liveReqs.allowedApprovalPolicies)
      ? new Set((liveReqs.allowedApprovalPolicies as unknown[]).map(String))
      : null;
    const filteredPerms = CODEX_PERMISSION_MODES.filter((opt) => {
      const parsed = parseCodexPermissionId(opt.id);
      if (allowedSandboxes && !allowedSandboxes.has(parsed.sandbox)) return false;
      if (allowedApprovals && !allowedApprovals.has(parsed.approvalPolicy)) return false;
      return true;
    });
    this.livePermissionModes = filteredPerms.length > 0 ? filteredPerms : CODEX_PERMISSION_MODES;
    if (liveCfg.sandbox_mode || liveCfg.approval_policy) {
      this.lastGlobalPermissionModeId = normalizeCodexPermissionFromFields(
        liveCfg.sandbox_mode,
        liveCfg.approval_policy
      );
    }

    const models: ModelOption[] = [];
    if (modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value?.data)) {
      for (const m of modelsRes.value.data) {
        if (m.hidden) continue;
        const id = String(m.model || m.id || '');
        if (!id) continue;
        const efforts = Array.isArray(m.supportedReasoningEfforts)
          ? (m.supportedReasoningEfforts as Array<Record<string, unknown>>).map((e) => {
              const eid = String(e.reasoningEffort || '');
              return { id: eid, label: eid.charAt(0).toUpperCase() + eid.slice(1) };
            })
          : [];
        const opt: ModelOption = {
          id,
          label: String(m.displayName || id),
          shortLabel: String(m.displayName || id),
          description: typeof m.description === 'string' ? m.description : undefined,
          provider: 'openai',
          supportsImages: Array.isArray(m.inputModalities) && m.inputModalities.includes('image'),
          efforts,
          defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : state.defaultEffort,
          isDefault: Boolean(m.isDefault) || id === state.defaultModel,
        };
        models.push(opt);
        this.modelCache.set(id, opt);
      }
    }

    const quotas: QuotaBucket[] = this.rateLimitsCache?.quotas || [];

    const defaultModelId = state.defaultModel || models.find((m) => m.isDefault)?.id || models[0]?.id;
    const recentRealProject = state.projects.find((p) => p.id !== CODEX_NO_PROJECT_ID);
    const defaultProjectRoot = await this.getDefaultProjectRoot().catch(() => undefined);

    return {
      agent: 'codex',
      displayName: 'Codex',
      available: true,
      statusDetail: `已连接本机 codex app-server (${this.wsUrl})`,
      canCreateSession: true,
      canSendMessage: true,
      canSwitchModel: true,
      canSwitchPermissionMode: true,
      canCancelTurn: true,
      canAttachImages: true,
      canPinSession: true,
      models,
      defaultModelId,
      recentModelId: defaultModelId,
      permissionModes: this.livePermissionModes,
      defaultPermissionModeId: this.lastGlobalPermissionModeId,
      currentPermissionModeId: this.lastGlobalPermissionModeId,
      projects: state.projects,
      recentProjectId: recentRealProject?.id || CODEX_NO_PROJECT_ID,
      defaultProjectRoot,
      quotas,
    };
  }

  private rememberCodexThreadInfo(t: Record<string, unknown>): void {
    const id = String(t.id || '');
    if (!id) return;
    const isSub = isCodexSubagentThread(t);
    const nickname =
      typeof t.agentNickname === 'string' && t.agentNickname.trim() ? t.agentNickname.trim() : undefined;
    const role = typeof t.agentRole === 'string' && t.agentRole.trim() ? t.agentRole.trim() : undefined;
    const preview = typeof t.preview === 'string' && t.preview.trim() ? t.preview.trim().slice(0, 160) : undefined;
    if (!isSub && !nickname && !role) return;
    const prev = this.subagentThreadInfo.get(id);
    const next = {
      nickname: nickname || prev?.nickname,
      role: role || prev?.role,
      preview: preview || prev?.preview,
    };
    if (this.subagentThreadInfo.size >= 1000 && !this.subagentThreadInfo.has(id)) {
      const oldest = this.subagentThreadInfo.keys().next().value;
      if (oldest) this.subagentThreadInfo.delete(oldest);
    }
    this.subagentThreadInfo.set(id, next);
  }

  private enrichCodexSubagents(list: SubagentItem[]): SubagentItem[] {
    return list.map((sa) => {
      const tid = sa.agentId || (sa.id && !sa.id.startsWith('codex-sub-') ? sa.id : '');
      if (!tid) return sa;
      const info = this.subagentThreadInfo.get(tid);
      if (!info) return sa;
      const role = info.nickname || info.role;
      return {
        ...sa,
        role: role && role.trim() ? role.trim() : sa.role,
        typeName: info.role || sa.typeName,
        preview: sa.preview || info.preview,
        ...(!sa.promptPreview && info.preview ? { promptPreview: info.preview } : {}),
      };
    });
  }

  private async listThreadsRpc(params: { limit: number; cursor?: string }): Promise<{
    data?: Array<Record<string, unknown>>;
    readStates?: Record<string, unknown>;
    nextCursor?: string | null;
  }> {
    try {
      return await this.rpc('thread/list', {
        ...params,
        sortKey: this.threadListSortKey,
        sortDirection: 'desc',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        this.threadListSortKey === 'recency_at' &&
        /unknown variant|invalid.*sortKey|recency_at/i.test(msg)
      ) {
        this.threadListSortKey = 'updated_at';
        return await this.rpc('thread/list', {
          ...params,
          sortKey: 'updated_at',
          sortDirection: 'desc',
        });
      }
      throw err;
    }
  }

  async listSessions(): Promise<SessionSummary[]> {
    if (this.inflightListSessions) return this.inflightListSessions;
    const run = this.listSessionsInner();
    this.inflightListSessions = run;
    try {
      return await run;
    } finally {
      if (this.inflightListSessions === run) this.inflightListSessions = null;
    }
  }

  private async listSessionsInner(): Promise<SessionSummary[]> {
    const connected = await this.ensureConnected();
    if (!connected) return [];

    const state = this.readCodexGlobalState();
    const projectByPath = new Map<string, ProjectOption>();
    for (const p of state.projects) projectByPath.set(p.path.toLowerCase(), p);

    const threads: Array<Record<string, unknown>> = [];
    // Fetch fresh top 25 threads by recency_at (avoids scanning huge ancient rollout files whose updated_at
    // got bumped by desktop sync) and defer background older-page refreshes so Refresh stays fast.
    const listRequestStartedAt = Date.now();
    const page1 = await this.listThreadsRpc({ limit: 25 });
    if (Array.isArray(page1.data)) threads.push(...page1.data);
    const freshReadStates: Record<string, unknown> =
      page1.readStates && typeof page1.readStates === 'object' ? page1.readStates : {};
    const mergedReadStates: Record<string, unknown> = {
      ...(this.olderThreadsCache?.readStates || {}),
      ...freshReadStates,
    };

    if (this.olderThreadsCache) {
      const seen = new Set(threads.map((x) => String(x.id || '')));
      for (const old of this.olderThreadsCache.threads) {
        if (!seen.has(String(old.id || ''))) threads.push(old);
      }
    }

    const cacheStale = !this.olderThreadsCache || Date.now() - this.olderThreadsCache.fetchedAt > 900_000;
    if (page1.nextCursor && cacheStale && !this.fetchingOlderThreads && !this.olderThreadsTimer) {
      const startCursor = page1.nextCursor;
      this.olderThreadsTimer = setTimeout(() => {
        this.olderThreadsTimer = null;
        if (this.stopped || this.fetchingOlderThreads) return;
        this.fetchingOlderThreads = true;
        void (async () => {
          try {
            const older: Array<Record<string, unknown>> = [];
            const olderReadStates: Record<string, unknown> = {};
            let cursor: string | null = startCursor;
            for (let page = 1; page <= 4 && cursor && !this.stopped; page++) {
              const resp = await this.listThreadsRpc({ limit: 50, cursor });
              if (Array.isArray(resp.data)) older.push(...resp.data);
              if (resp.readStates && typeof resp.readStates === 'object') Object.assign(olderReadStates, resp.readStates);
              cursor = resp.nextCursor || null;
              if (cursor && page < 4 && !this.stopped) {
                await new Promise((resolve) => setTimeout(resolve, 250));
              }
            }
            if (this.stopped) return;
            // Keep read-state overrides created after pagination STARTED (e.g. a Mark as Unread racing this
            // background fetch); the cache is stamped with the start time so those newer overrides still win.
            this.olderThreadsCache = { fetchedAt: listRequestStartedAt, threads: older, readStates: olderReadStates };
            for (const old of older) this.rememberCodexThreadInfo(old);
            for (const [tid, entry] of this.readStateOverrides) {
              if (entry.ts <= listRequestStartedAt) this.readStateOverrides.delete(tid);
            }
            this.events?.onSnapshotDirty();
          } catch {
            // ignore background pagination errors
          } finally {
            this.fetchingOlderThreads = false;
          }
        })();
      }, 1_500);
      this.olderThreadsTimer.unref?.();
    }

    for (const t of threads) this.rememberCodexThreadInfo(t);
    const runningSubagentParents = new Set<string>();
    for (const t of threads) {
      if (!isCodexSubagentThread(t)) continue;
      const parent = getCodexSubagentParentId(t);
      if (!parent) continue;
      const subId = String(t.id || '');
      const stType = String((t.status as Record<string, unknown> | undefined)?.type || '');
      if (
        stType === 'active' ||
        stType === 'running' ||
        (subId && this.activeTurnIds.has(subId)) ||
        (subId && this.isCodexTurnRunningElsewhere(subId, typeof t.path === 'string' ? t.path : ''))
      ) {
        runningSubagentParents.add(parent);
      }
    }
    const out: SessionSummary[] = [];
    const emittedIds = new Set<string>();
    for (const t of threads) {
      const id = String(t.id || '');
      if (!id || t.ephemeral || this.ephemeralThreadIds.has(id) || emittedIds.has(id)) continue;
      // Subagent threads belong inside their parent session's Subagents drawer, never as top-level Home conversations.
      if (isCodexSubagentThread(t)) continue;
      emittedIds.add(id);
      const prefixed = `codex:${id}`;
      const localAnn = getLocalAnnotation(prefixed);
      if (localAnn.archived) continue;

      const cwd = String(t.cwd || '');
      const isNoProject = isCodexProjectlessCwd(cwd);
      const proj = isNoProject ? undefined : projectByPath.get(cwd.toLowerCase());
      const modelId = typeof t.model === 'string' ? t.model : undefined;
      const modelInfo = modelId ? this.modelCache.get(modelId) : undefined;
      const statusType = String((t.status as Record<string, unknown> | undefined)?.type || 'idle');
      const liveNeeds = this.pendingNeedsInput.get(id);
      const livePendingQuestion =
        this.pendingApprovalRequests.get(id)?.question ||
        this.pendingQuestionRequests.get(id)?.question ||
        this.getFreshAsyncQuestion(id, toMs(t.recencyAt || t.updatedAt || t.createdAt));
      const liveNeedsInput =
        liveNeeds ||
        (livePendingQuestion
          ? { kind: 'question' as const, title: livePendingQuestion.title, detail: livePendingQuestion.title.slice(0, 300), ts: livePendingQuestion.ts }
          : undefined);
      const status: RunStatus = liveNeedsInput || livePendingQuestion
        ? 'waiting'
        : statusType === 'active' || statusType === 'running' || this.activeTurnIds.has(id)
          ? 'running'
          : this.isCodexTurnRunningElsewhere(id, typeof t.path === 'string' ? t.path : '') ||
              runningSubagentParents.has(id)
            ? 'running'
            : 'idle';
      const titleFallback = String(t.preview || '') || this.titleFallbackCache.get(id) || '';
      const titleRaw = resolveCodexSessionTitle(t.name, localAnn.title, titleFallback);
      const firstLine = titleRaw.split(/\r?\n/)[0].trim() || 'Codex 会话';
      const createdAtMs = toMs(t.createdAt);
      let unread: boolean | undefined;
      const readOverride = this.readStateOverrides.get(id);
      if (readOverride && readOverride.ts > listRequestStartedAt) {
        // A Mark as Read/Unread made after this thread/list request started must beat the stale receipt.
        unread = createdAtMs >= CODEX_READ_RECEIPT_MIN_CREATED_AT_MS ? readOverride.unread : undefined;
      } else if (Object.prototype.hasOwnProperty.call(freshReadStates, id)) {
        unread = codexUnreadFromReadState(freshReadStates[id], createdAtMs);
      } else if (readOverride && readOverride.ts > (this.olderThreadsCache?.fetchedAt || 0)) {
        unread = createdAtMs >= CODEX_READ_RECEIPT_MIN_CREATED_AT_MS ? readOverride.unread : undefined;
      } else {
        unread = codexUnreadFromReadState(mergedReadStates[id], createdAtMs);
      }

      out.push({
        id: prefixed,
        agent: 'codex',
        nativeId: id,
        title: firstLine,
        preview: String(t.preview || '').slice(0, 160),
        projectId: isNoProject ? CODEX_NO_PROJECT_ID : proj?.id || cwd || undefined,
        projectName: isNoProject ? '无项目' : proj?.name || basenameFromPath(cwd) || undefined,
        projectPath: cwd || undefined,
        modelId,
        modelLabel: modelInfo?.label || modelId,
        effort: typeof t.reasoningEffort === 'string' ? t.reasoningEffort : undefined,
        permissionModeId: this.sessionPermissionOverrides.get(id) || this.lastGlobalPermissionModeId,
        permissionModeLabel: codexPermissionLabel(
          this.sessionPermissionOverrides.get(id) || this.lastGlobalPermissionModeId
        ),
        status,
        ...(runningSubagentParents.has(id) ? { hasRunningSubagents: true } : {}),
        needsInput: liveNeedsInput,
        ...(livePendingQuestion ? { pendingQuestion: livePendingQuestion } : {}),
        ...(unread !== undefined ? { unread } : {}),
        pinned: localAnn.pinned ?? state.pinnedIds.has(id),
        archived: Boolean(localAnn.archived),
        createdAt: createdAtMs,
        // recencyAt reflects Codex's last user prompt timestamp (unlike updatedAt which shifts on metadata writes)
        updatedAt: toMs(t.recencyAt || t.updatedAt || t.createdAt),
        isLiveDesktop: true,
      });
    }

    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getSessionDetail(nativeId: string, opts?: GetSessionDetailOptions): Promise<SessionDetail> {
    const res = await this.rpc<{ thread?: Record<string, unknown>; readState?: unknown }>('thread/read', {
      threadId: nativeId,
      includeTurns: true,
    });
    const t = res.thread || {};
    const createdAtMs = toMs(t.createdAt);
    const unread = codexUnreadFromReadState(res.readState, createdAtMs);
    if (unread !== undefined) this.noteReadState(nativeId, unread);
    const modelId = typeof t.model === 'string' ? t.model : undefined;
    const modelLabel = (modelId && this.modelCache.get(modelId)?.label) || modelId;

    const turns = Array.isArray(t.turns) ? (t.turns as Array<Record<string, unknown>>) : [];
    const statusType = String((t.status as Record<string, unknown> | undefined)?.type || 'idle');
    const threadReportedActive = statusType === 'active' || statusType === 'running';
    const trackedBeforeRpc = this.activeTurnIds.get(nativeId);
    const trackedBeforeStart = trackedBeforeRpc ? this.turnStartCache.get(`${nativeId}:${trackedBeforeRpc}`) : undefined;
    const trackedTurnFresh = Boolean(trackedBeforeStart && Date.now() - trackedBeforeStart < 15_000);
    const parsedFromRpc = parseCodexTurns(turns, modelId, modelLabel, this.rateLimitsCache?.quotas[0]?.resetTime);
    const rpcReachedTrackedTurn = Boolean(
      trackedBeforeStart &&
        parsedFromRpc.lastTurnStartedAt &&
        parsedFromRpc.lastTurnStartedAt >= trackedBeforeStart - 1000
    );
    if (parsedFromRpc.activeTurnId) {
      this.activeTurnIds.set(nativeId, parsedFromRpc.activeTurnId);
    } else if (!threadReportedActive && !(trackedTurnFresh && !rpcReachedTrackedTurn)) {
      // A lagging thread/read (idle or not listing the new turn yet) must not erase the turn id from turn/start
      // while that send is still fresh and thread/read has not caught up to it.
      this.activeTurnIds.delete(nativeId);
    }

    // Also inspect rollout-*.jsonl on disk (cached by mtime+size) for token usage & FULL untruncated history!
    const rolloutPath = typeof t.path === 'string' ? t.path : '';
    let rollout: ReturnType<typeof parseCodexRolloutJsonl> = { messages: [], liveState: { active: false } };
    if (rolloutPath && fs.existsSync(rolloutPath)) {
      try {
        const st = fs.statSync(rolloutPath);
        const cached = this.rolloutCache.get(rolloutPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          rollout = cached.parsed;
        } else {
          rollout = parseCodexRolloutJsonl(rolloutPath, modelId, modelLabel);
          if (this.rolloutCache.size >= 12) {
            const oldest = this.rolloutCache.keys().next().value;
            if (oldest) this.rolloutCache.delete(oldest);
          }
          this.rolloutCache.set(rolloutPath, { mtimeMs: st.mtimeMs, size: st.size, parsed: rollout });
        }
      } catch {
        // Rollout file can vanish/rotate mid-read; degrade to the RPC view instead of failing the whole detail.
      }
    }

    const locallyRunning =
      threadReportedActive ||
      Boolean(parsedFromRpc.activeTurnId) ||
      this.activeTurnIds.has(nativeId);
    // Per-turn state (`task_started` vs `task_complete`) + external writer lock: the standalone app-server's
    // `thread/list`/`thread/read` only know turns loaded in THIS process, so Desktop/CLI turns need rollout+lock detection.
    const externalRunning =
      !locallyRunning && rollout.liveState.active && this.isWriterLockHeldExternally(nativeId);

    // Choose whichever has MORE complete history, and backfill exact ISO timestamps from rollout.messages onto RPC messages!
    // Never replace rich RPC messages (fileChange/imageView/commandActions) with rollout just because of split counts;
    // only fall back to rollout when RPC is empty, externally running, or clearly missing real user turns.
    const rpcUserCount = parsedFromRpc.messages.filter((m) => m.role === 'user').length;
    const rolloutUserCount = rollout.messages.filter((m) => m.role === 'user').length;
    let fullMessages: ChatMessage[];
    if (externalRunning && rollout.messages.length > 0) {
      fullMessages = rollout.messages;
    } else if (parsedFromRpc.messages.length === 0 && rollout.messages.length > 0) {
      fullMessages = rollout.messages;
    } else if (rolloutUserCount > rpcUserCount && !parsedFromRpc.activeTurnId) {
      fullMessages = rollout.messages;
    } else if (parsedFromRpc.messages.length > 0) {
      fullMessages = parsedFromRpc.messages;
    } else {
      fullMessages = rollout.messages;
    }

    // For Codex subagent child threads with no plaintext user message (new SubAgentActivity protocol),
    // inspect the child rollout (including `.jsonl.zst` archives) for either a plaintext assignment or
    // server-encrypted `encrypted_content` so the phone UI can surface an honest explanation.
    let subagentEncryptedPromptNote: string | undefined;
    if (isCodexSubagentThread(t) && !fullMessages.some((m) => m.role === 'user')) {
      const inspected = inspectCodexSubagentRolloutPrompt(rolloutPath);
      if (inspected.plaintext) {
        fullMessages = [
          {
            id: `codex-sub-prompt-${nativeId}`,
            role: 'user',
            content: inspected.plaintext,
            timestamp: fullMessages[0]?.timestamp || createdAtMs || Date.now(),
          },
          ...fullMessages,
        ];
      } else if (inspected.encrypted) {
        subagentEncryptedPromptNote = '派活指令由 Codex 服务端加密，桌面端未提供明文。';
      }
    }

    const fallbackThreadTs = toMs(t.recencyAt || t.updatedAt || t.createdAt, Date.now());
    if (fullMessages === parsedFromRpc.messages) {
      fullMessages = parsedFromRpc.messages.map((m, idx) => {
        if (m.timestamp > 0) return m;
        const rMatch = rollout.messages[idx];
        const ts = rMatch && rMatch.role === m.role && rMatch.timestamp > 0 ? rMatch.timestamp : fallbackThreadTs;
        return { ...m, timestamp: ts };
      });
    }

    // Keep freshly sent user messages visible immediately before Codex persists them into turn items!
    const recentCutoff = Date.now() - 30_000;
    const recent = (this.recentSends.get(nativeId) || []).filter((s) => s.ts >= recentCutoff);
    if (recent.length > 0) {
      this.recentSends.set(nativeId, recent);
      const usedPersistedIdx = new Set<number>();
      const extra: ChatMessage[] = [];
      fullMessages = [...fullMessages];
      // Pair oldest send with oldest persisted match so repeated identical sends never swap or duplicate.
      for (const s of [...recent].sort((a, b) => a.ts - b.ts)) {
        const norm = s.text.trim();
        let matchIdx = -1;
        for (let i = 0; i < fullMessages.length; i++) {
          if (usedPersistedIdx.has(i)) continue;
          const m = fullMessages[i];
          if (m.role !== 'user') continue;
          if (norm) {
            if (m.content.trim() !== norm) continue;
          } else if (!(m.attachments && m.attachments.length > 0)) {
            // Image-only send: match the persisted user item that carries image attachments.
            continue;
          }
          if (m.timestamp > 0 && m.timestamp < s.ts - 1000) continue;
          matchIdx = i;
          break;
        }
        if (matchIdx >= 0) {
          usedPersistedIdx.add(matchIdx);
          const persistedMsg = fullMessages[matchIdx];
          if (
            s.attachments &&
            s.attachments.length > 0 &&
            !(persistedMsg.attachments && persistedMsg.attachments.length > 0)
          ) {
            fullMessages[matchIdx] = { ...persistedMsg, attachments: s.attachments };
          }
          continue;
        }
        extra.push({
          id: `codex-pending-u-${s.ts}`,
          role: 'user',
          content: norm,
          timestamp: s.ts,
          attachments: s.attachments && s.attachments.length > 0 ? s.attachments : undefined,
        });
      }
      if (extra.length > 0) {
        fullMessages = [...fullMessages, ...extra];
      }
    } else {
      this.recentSends.delete(nativeId);
    }

    const totalMessages = fullMessages.length;

    const state = this.readCodexGlobalState();
    const cwd = String(t.cwd || '');
    const isNoProject = isCodexProjectlessCwd(cwd);
    const proj = isNoProject ? undefined : state.projects.find((p) => p.path && p.path.toLowerCase() === cwd.toLowerCase());
    const prefixed = `codex:${nativeId}`;
    const localAnn = getLocalAnnotation(prefixed);
    const suppressUntil = this.suppressParsedReadonlyQuestionUntil.get(nativeId) || 0;
    const suppressParsedQuestion = suppressUntil > Date.now();
    if (suppressUntil > 0 && !suppressParsedQuestion) {
      this.suppressParsedReadonlyQuestionUntil.delete(nativeId);
    }
    const parsedPendingQuestion =
      parsedFromRpc.pendingQuestion && !(suppressParsedQuestion && !parsedFromRpc.pendingQuestion.answerable)
        ? parsedFromRpc.pendingQuestion
        : undefined;
    const parsedNeedsInput =
      suppressParsedQuestion && parsedFromRpc.needsInput?.kind === 'question'
        ? undefined
        : parsedFromRpc.needsInput;
    const needsInput = externalRunning ? undefined : this.pendingNeedsInput.get(nativeId) || parsedNeedsInput;
    const livePendingQuestion =
      this.pendingApprovalRequests.get(nativeId)?.question || this.pendingQuestionRequests.get(nativeId)?.question;
    const status: RunStatus = externalRunning
      ? 'running'
      : needsInput
        ? 'waiting'
        : locallyRunning
          ? 'running'
          : 'idle';
    let pendingQuestion = status === 'waiting' ? livePendingQuestion || parsedPendingQuestion : undefined;
    if (pendingQuestion?.answerable && this.isWriterLockHeldExternally(nativeId)) {
      pendingQuestion = { ...pendingQuestion, answerable: false, readonlyReason: CODEX_EXTERNAL_WRITER_REASON };
    }
    if (parsedPendingQuestion) {
      this.asyncQuestionCache.set(nativeId, parsedPendingQuestion);
    } else if (!livePendingQuestion) {
      this.asyncQuestionCache.delete(nativeId);
    }

    const lastMsgIdx = fullMessages.length - 1;
    if (lastMsgIdx >= 0 && fullMessages[lastMsgIdx]?.role === 'assistant') {
      fullMessages = [...fullMessages];
      fullMessages[lastMsgIdx] = {
        ...fullMessages[lastMsgIdx],
        turnComplete: status === 'idle',
      };
    }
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

    const effectivePermId =
      this.sessionPermissionOverrides.get(nativeId) ||
      rollout.lastPermissionModeId ||
      this.lastGlobalPermissionModeId;

    const firstUserText = fullMessages.find((m) => m.role === 'user' && m.content.trim())?.content.trim() || '';
    const titleFallback = String(t.preview || '') || firstUserText;
    if (titleFallback) {
      if (this.titleFallbackCache.size >= 500 && !this.titleFallbackCache.has(nativeId)) {
        const oldest = this.titleFallbackCache.keys().next().value;
        if (oldest) this.titleFallbackCache.delete(oldest);
      }
      this.titleFallbackCache.set(nativeId, titleFallback);
    }
    const titleRaw = resolveCodexSessionTitle(t.name, localAnn.title, titleFallback);
    const summary: SessionSummary = {
      id: prefixed,
      agent: 'codex',
      nativeId,
      title: titleRaw.split(/\r?\n/)[0].trim() || 'Codex 会话',
      preview: String(t.preview || '').slice(0, 160),
      projectId: isNoProject ? CODEX_NO_PROJECT_ID : proj?.id || cwd || undefined,
      projectName: isNoProject ? '无项目' : proj?.name || basenameFromPath(cwd) || undefined,
      projectPath: cwd || undefined,
      modelId,
      modelLabel,
      effort: typeof t.reasoningEffort === 'string' ? t.reasoningEffort : undefined,
      permissionModeId: effectivePermId,
      permissionModeLabel: codexPermissionLabel(effectivePermId),
      status,
      needsInput,
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(unread !== undefined ? { unread } : {}),
      pinned: localAnn.pinned ?? state.pinnedIds.has(nativeId),
      archived: Boolean(localAnn.archived),
      createdAt: createdAtMs,
      updatedAt: toMs(t.recencyAt || t.updatedAt || t.createdAt),
      messageCount: totalMessages,
      isLiveDesktop: true,
      limitAlert: parsedFromRpc.limitAlert,
    };

    const trackedActiveTurnId = this.activeTurnIds.get(nativeId);
    const activeTurnIdForStatus = externalRunning
      ? rollout.liveState.turnId
      : parsedFromRpc.activeTurnId || trackedActiveTurnId;
    let stableTurnStart: number | undefined;
    if (externalRunning) {
      stableTurnStart =
        rollout.liveState.startedAtMs || (parsedFromRpc.activeTurnId ? parsedFromRpc.lastTurnStartedAt : undefined);
    } else if (parsedFromRpc.activeTurnId) {
      stableTurnStart = parsedFromRpc.lastTurnStartedAt;
    } else if (trackedActiveTurnId) {
      // Active turn not surfaced by thread/read yet: anchor on the send-time value recorded at turn/start
      // instead of parsedFromRpc.lastTurnStartedAt (which still belongs to the previous completed turn).
      stableTurnStart = this.turnStartCache.get(`${nativeId}:${trackedActiveTurnId}`);
    } else {
      stableTurnStart = parsedFromRpc.lastTurnStartedAt;
    }
    if (status === 'running' || status === 'waiting') {
      const turnKey = `${nativeId}:${activeTurnIdForStatus || 'active'}`;
      if (stableTurnStart && stableTurnStart > 0) {
        this.turnStartCache.set(turnKey, stableTurnStart);
        if (this.turnStartCache.size > 600) {
          const oldestKey = this.turnStartCache.keys().next().value;
          if (oldestKey !== undefined) this.turnStartCache.delete(oldestKey);
        }
      } else {
        const cachedStart = this.turnStartCache.get(turnKey) || Date.now();
        this.turnStartCache.set(turnKey, cachedStart);
        stableTurnStart = cachedStart;
      }
    }

    const outputFiles = collectSessionOutputFiles({
      agent: 'codex',
      nativeId,
      messages: fullMessages,
      projectPath: cwd,
    });

    const mergedSubagentMap = new Map<string, SubagentItem>();
    for (const sa of parsedFromRpc.subagents) mergedSubagentMap.set(sa.id, sa);
    for (const sa of rollout.subagents || []) {
      if (!mergedSubagentMap.has(sa.id)) mergedSubagentMap.set(sa.id, sa);
    }
    const turnActiveNow =
      threadReportedActive || Boolean(parsedFromRpc.activeTurnId) || this.activeTurnIds.has(nativeId) || externalRunning;
    const subagents = reconcileCodexSubagentLiveness(
      this.enrichCodexSubagents(Array.from(mergedSubagentMap.values())),
      { turnActiveNow, isThreadLive: (tid) => this.isCodexSubagentThreadLive(tid) }
    ).sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        (b.updatedAt || 0) - (a.updatedAt || 0)
    );
    // Codex background terminals live in app-server memory for loaded threads; best-effort list + merge with
    // commandExecution items (and cache so settled tasks remain visible in the Background tasks sheet).
    let liveTerminals: Array<Record<string, unknown>> = [];
    let liveListOk = false;
    try {
      const bgRes = await this.rawCall<{
        data?: unknown;
        items?: unknown;
        terminals?: unknown;
      }>('thread/backgroundTerminals/list', { threadId: nativeId }, 1500);
      const arr = Array.isArray(bgRes?.data)
        ? bgRes.data
        : Array.isArray(bgRes?.items)
          ? bgRes.items
          : Array.isArray(bgRes?.terminals)
            ? bgRes.terminals
            : [];
      liveTerminals = (arr || []).filter(
        (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object'
      );
      liveListOk = true;
    } catch {
      // Thread not loaded in this app-server instance (or older server): fall back to turn-item detection.
    }
    const backgroundTasks = mergeCodexBackgroundTasks({
      threadId: nativeId,
      turns,
      parsedTasks: parsedFromRpc.backgroundTasks,
      liveTerminals,
      liveListOk,
      cache: this.bgTerminalsCache,
    });
    const hasRunningSubagents = subagents.some((sa) => sa.status === 'running');
    const hasRunningBgTasks = backgroundTasks.some((t) => t.status === 'running');
    if (summary.status === 'idle' && (hasRunningSubagents || hasRunningBgTasks)) {
      summary.status = 'running';
      summary.hasRunningSubagents = true;
    } else if (hasRunningSubagents || hasRunningBgTasks) {
      summary.hasRunningSubagents = true;
    }
    const effectiveStatus = summary.status;

    return {
      summary,
      messages,
      totalMessages,
      hasMoreBefore: sliceStart > 0,
      oldestIndex: sliceStart,
      contextWindow: rollout.contextWindow,
      taskPlan: parsedFromRpc.taskPlan,
      liveStatus:
        effectiveStatus === 'waiting'
          ? needsInput?.title || 'Waiting for your input...'
          : effectiveStatus === 'running'
            ? (externalRunning ? rollout.liveStatus : parsedFromRpc.liveStatus) || 'Thinking'
            : undefined,
      activeTurnStartedAt: effectiveStatus === 'running' || effectiveStatus === 'waiting' ? stableTurnStart : undefined,
      subagents: subagents.length > 0 ? subagents : undefined,
      backgroundTasks: backgroundTasks.length > 0 ? backgroundTasks : undefined,
      limitAlert: parsedFromRpc.limitAlert,
      needsInput,
      ...(pendingQuestion ? { pendingQuestion } : {}),
      outputFiles: outputFiles.length > 0 ? outputFiles : undefined,
      capabilities: {
        canSendMessage: true,
        canSwitchModel: true,
        canCancelTurn: true,
        canAttachImages: true,
        ...(subagentEncryptedPromptNote ? { note: subagentEncryptedPromptNote } : {}),
      },
    };
  }

  async sendMessage(
    nativeId: string,
    payload: SendMessagePayload,
    internalOpts?: { alreadyLoaded?: boolean }
  ): Promise<{ sessionId: string; detail?: SessionDetail }> {
    if (this.pendingQuestionRequests.has(nativeId)) {
      throw new Error('请先回答当前问题后再发送其他消息');
    }
    if (this.pendingApprovalRequests.has(nativeId)) {
      throw new Error('请先处理当前待审批请求后再发送其他消息');
    }
    this.cancelScheduledUnsubscribe(nativeId);
    await this.waitForPendingRelease(nativeId);
    const sendStartedAt = Date.now();

    const input: Array<Record<string, unknown>> = [];
    if (payload.text.trim()) {
      input.push({ type: 'text', text: payload.text.trim() });
    }
    for (const img of payload.images || []) {
      input.push({ type: 'image', url: `data:${img.mimeType};base64,${img.base64}` });
    }
    for (const ref of payload.desktopImages || []) {
      const resolved = path.resolve(ref.path || '');
      if (isAllowedUploadPath(resolved) && fs.existsSync(resolved)) {
        input.push({ type: 'localImage', path: resolved });
      }
    }
    const recentAttachments = this.buildRecentSendAttachments(payload);

    // If a turn is already actively running on this thread, steer it cleanly via `turn/steer` (matching Codex Desktop)!
    let activeTurnId = this.activeTurnIds.get(nativeId);
    if (activeTurnId) {
      try {
        const steered = await this.rpc<{ turnId?: string }>('turn/steer', {
          threadId: nativeId,
          expectedTurnId: activeTurnId,
          input,
        });
        if (steered?.turnId) {
          this.activeTurnIds.set(nativeId, steered.turnId);
          const prevStart = this.turnStartCache.get(`${nativeId}:${activeTurnId}`);
          if (prevStart) this.turnStartCache.set(`${nativeId}:${steered.turnId}`, prevStart);
        }
        this.recordRecentUserSend(nativeId, payload.text, sendStartedAt, recentAttachments);
        this.loadedThreads.add(nativeId);
        this.events?.onSnapshotDirty();
        void this.getSessionDetail(nativeId, { limit: 60 })
          .then((detail) => {
            if (detail) this.events?.onSessionUpdated(detail);
          })
          .catch(() => {});
        return { sessionId: `codex:${nativeId}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const match = msg.match(/but found\s+`([^`]+)`/i);
        if (match && match[1]) {
          activeTurnId = match[1];
          this.activeTurnIds.set(nativeId, activeTurnId);
          const retried = await this.rpc<{ turnId?: string }>('turn/steer', {
            threadId: nativeId,
            expectedTurnId: activeTurnId,
            input,
          });
          if (retried?.turnId) {
            this.activeTurnIds.set(nativeId, retried.turnId);
            const prevStart = this.turnStartCache.get(`${nativeId}:${activeTurnId}`);
            if (prevStart) this.turnStartCache.set(`${nativeId}:${retried.turnId}`, prevStart);
          }
          this.recordRecentUserSend(nativeId, payload.text, sendStartedAt, recentAttachments);
          this.loadedThreads.add(nativeId);
          this.events?.onSnapshotDirty();
          void this.getSessionDetail(nativeId, { limit: 60 })
            .then((detail) => {
              if (detail) this.events?.onSessionUpdated(detail);
            })
            .catch(() => {});
          return { sessionId: `codex:${nativeId}` };
        }
        // If the turn just completed before steer arrived, fall through cleanly to thread/resume + turn/start!
        if (msg.toLowerCase().includes('no active turn')) {
          this.activeTurnIds.delete(nativeId);
        } else {
          throw err;
        }
      }
    }

    // Resume/load thread in app-server before starting turn (skip when createSession just ran thread/start!).
    if (!internalOpts?.alreadyLoaded) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.rpc('thread/resume', {
            threadId: nativeId,
            config: CODEX_THREAD_UNLOAD_CONFIG,
            ...(payload.modelId ? { model: payload.modelId } : {}),
          });
          this.loadedThreads.add(nativeId);
          break;
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
          if ((msg.includes('is closing') || msg.includes('already has an active writer') || msg.includes('live local writer')) && attempt === 0) {
            await new Promise((r) => setTimeout(r, 700));
            continue;
          }
          if (msg.includes('already has an active writer') || msg.includes('live local writer')) {
            throw new Error(CODEX_EXTERNAL_WRITER_ERROR);
          }
          // Thread not found / timeout / protocol error: surface the real failure instead of calling turn/start
          // on a thread the app-server never loaded (which would also miss thread_unload_delay_secs=0).
          throw err;
        }
      }
    }

    return this.startTurnOnLoadedThread(nativeId, payload, input, sendStartedAt, recentAttachments);
  }

  private async startTurnOnLoadedThread(
    nativeId: string,
    payload: Pick<SendMessagePayload, 'text' | 'modelId' | 'effort' | 'permissionModeId'>,
    input: Array<Record<string, unknown>>,
    sendStartedAt: number,
    recentAttachments?: ChatMessage['attachments']
  ): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const effectivePermId =
      payload.permissionModeId || this.sessionPermissionOverrides.get(nativeId) || this.lastGlobalPermissionModeId;
    if (payload.permissionModeId) {
      this.setSessionPermissionOverride(nativeId, payload.permissionModeId);
    }
    const permSpec = parseCodexPermissionId(effectivePermId);

    const turnParams: Record<string, unknown> = {
      threadId: nativeId,
      input,
      approvalPolicy: permSpec.approvalPolicy,
      sandboxPolicy: codexTurnSandboxPolicy(permSpec.sandbox),
      ...(payload.modelId ? { model: payload.modelId } : {}),
      ...(payload.effort ? { effort: payload.effort } : {}),
    };
    let res: { turn?: { id?: string } };
    try {
      try {
        res = await this.rpc<{ turn?: { id?: string } }>('turn/start', turnParams);
      } catch (firstErr) {
        const msg = (firstErr instanceof Error ? firstErr.message : String(firstErr)).toLowerCase();
        // Only legacy schemas reject `sandboxPolicy` (unknown variant / unknown field); map it to the old `sandbox`
        // field and keep the constraint.
        if (!msg.includes('sandbox') && !msg.includes('unknown variant') && !msg.includes('unknown field')) throw firstErr;
        const { sandboxPolicy: _sp, ...rest } = turnParams;
        res = await this.rpc<{ turn?: { id?: string } }>('turn/start', {
          ...rest,
          sandbox: permSpec.sandbox,
        });
      }
    } catch (err) {
      // turn/start failed after the thread was resumed: unsubscribe right away so the writer lock is not kept.
      if (this.loadedThreads.has(nativeId)) this.scheduleThreadRelease(nativeId, 0);
      throw err;
    }
    this.loadedThreads.add(nativeId);
    if (res.turn?.id) {
      this.activeTurnIds.set(nativeId, res.turn.id);
      // Anchor the fresh turn before thread/read or the rollout file catches up; otherwise the first live
      // polls would borrow the previous turn's lastTurnStartedAt as this turn's Worked-for clock.
      const turnKey = `${nativeId}:${res.turn.id}`;
      this.turnStartCache.set(turnKey, sendStartedAt);
      if (this.turnStartCache.size > 600) {
        const oldestKey = this.turnStartCache.keys().next().value;
        if (oldestKey !== undefined) this.turnStartCache.delete(oldestKey);
      }
    }
    this.recordRecentUserSend(nativeId, payload.text, sendStartedAt, recentAttachments);

    this.events?.onSnapshotDirty();
    void this.getSessionDetail(nativeId, { limit: 60 })
      .then((detail) => {
        if (detail) this.events?.onSessionUpdated(detail);
      })
      .catch(() => {});
    return { sessionId: `codex:${nativeId}` };
  }

  async answerQuestion(nativeId: string, payload: AnswerQuestionPayload): Promise<{ detail?: SessionDetail }> {
    const appr = this.pendingApprovalRequests.get(nativeId);
    if (appr) {
      const shapeErr = validateAnswerQuestionPayload(appr.question, payload);
      if (shapeErr) throw new Error(shapeErr);
      const actionId = String(payload.actionId || '').trim();
      const result = appr.decisions[actionId];
      if (!result) throw new Error('该选项已失效，请刷新后重试');
      try {
        this.sendServerResponse(appr.requestId, result);
      } catch (err) {
        throw new Error(`提交审批失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.pendingApprovalRequests.delete(nativeId);
      this.pendingNeedsInput.delete(nativeId);
      this.events?.onSnapshotDirty();
      const detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    }
    const req = this.pendingQuestionRequests.get(nativeId);
    if (req) {
      const shapeErr = validateAnswerQuestionPayload(req.question, payload);
      if (shapeErr) throw new Error(shapeErr);
      const answersInput = payload.answers || [];
      const answers = buildCodexUserInputAnswers(req.question, answersInput);
      this.sendServerResponse(req.requestId, { answers });
      this.pendingQuestionRequests.delete(nativeId);
      this.pendingNeedsInput.delete(nativeId);
      this.asyncQuestionCache.delete(nativeId);
      this.suppressParsedReadonlyQuestionUntil.set(nativeId, Date.now() + 4000);
      this.events?.onSnapshotDirty();
      const detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    }
    // Async question (`request_user_input_async`): the reply is simply a new user message carrying the selected answer(s).
    const detailBefore = await this.getSessionDetail(nativeId, { limit: 60 });
    const pq = detailBefore.pendingQuestion;
    if (!pq) {
      throw new Error('该问题已失效或已在电脑端作答');
    }
    if (!pq.answerable) {
      throw new Error(pq.readonlyReason || '该问题需要在电脑端回答');
    }
    if (pq.source === 'approval') {
      throw new Error('该审批已失效，请刷新后重试');
    }
    const shapeErr = validateAnswerQuestionPayload(pq, payload);
    if (shapeErr) throw new Error(shapeErr);
    const answersInput = payload.answers || [];
    const text = buildCodexAsyncReplyText(pq, answersInput);
    this.asyncQuestionCache.delete(nativeId);
    const res = await this.sendMessage(nativeId, { sessionId: `codex:${nativeId}`, text });
    const detail = res.detail ?? (await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined));
    return { detail };
  }

  async editMessage(nativeId: string, payload: EditMessagePayload): Promise<{ detail?: SessionDetail }> {
    const text = payload.text.trim();
    if (!text) throw new Error('消息内容不能为空');
    if (payload.messageId.startsWith('codex-pending-u-')) throw new Error('消息尚未写入会话，请稍后再编辑');
    if (this.activeTurnIds.has(nativeId)) throw new Error('当前回合仍在运行，请先停止后再编辑消息');
    if (this.pendingQuestionRequests.has(nativeId)) throw new Error('请先回答当前问题后再编辑消息');
    if (this.pendingApprovalRequests.has(nativeId)) throw new Error('请先处理当前待审批请求后再编辑消息');

    const read = await this.rpc<{ thread?: Record<string, unknown>; readState?: unknown }>('thread/read', {
      threadId: nativeId,
      includeTurns: true,
    });
    const t = read.thread || {};
    if (t.ephemeral === true || this.ephemeralThreadIds.has(nativeId)) {
      throw new Error('临时会话不支持编辑消息');
    }
    if (String(t.historyMode || '') !== 'paginated') {
      throw new Error('该会话为旧版历史格式，暂不支持编辑消息');
    }
    const turns = Array.isArray(t.turns) ? (t.turns as Array<Record<string, unknown>>) : [];
    const activeTurn = turns.find((x) => {
      const s = String(x?.status || '');
      return s === 'inProgress' || s === 'running';
    });
    if (activeTurn) throw new Error('当前回合仍在运行，请先停止后再编辑消息');

    const direct = payload.messageId.match(/^codex-u-(.+)-(\d+)$/);
    let turnId = direct && turns.some((x) => String(x?.id || '') === direct[1]) ? direct[1] : undefined;
    if (!turnId) {
      const detail = await this.getSessionDetail(nativeId);
      const target = detail.messages.find((m) => m.id === payload.messageId);
      if (!target) throw new Error('找不到要编辑的消息，请刷新会话后重试');
      if (target.role !== 'user') throw new Error('只能编辑用户发送的消息');
      turnId = findCodexTurnIdForUserMessage(turns, {
        id: target.id,
        content: target.content,
        timestamp: target.timestamp,
      });
      if (!turnId) throw new Error('找不到该消息对应的回合，请刷新会话后重试');
    }

    this.cancelScheduledUnsubscribe(nativeId);
    await this.waitForPendingRelease(nativeId);
    this.activeTurnIds.delete(nativeId);
    const threadModel =
      payload.modelId || (typeof t.model === 'string' && t.model ? t.model : undefined);
    const threadEffort =
      payload.effort || (typeof t.reasoningEffort === 'string' ? t.reasoningEffort : undefined);
    let rolloutPermission: string | undefined;
    const rolloutPath = typeof t.path === 'string' ? t.path : '';
    if (rolloutPath && fs.existsSync(rolloutPath)) {
      try {
        const st = fs.statSync(rolloutPath);
        const cached = this.rolloutCache.get(rolloutPath);
        const parsedRollout =
          cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size
            ? cached.parsed
            : parseCodexRolloutJsonl(rolloutPath);
        rolloutPermission = parsedRollout.lastPermissionModeId;
      } catch {}
    }
    const effectivePermissionModeId =
      payload.permissionModeId ||
      this.sessionPermissionOverrides.get(nativeId) ||
      rolloutPermission ||
      this.lastGlobalPermissionModeId;
    let resumed: { thread?: { status?: { type?: string } } } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        resumed = await this.rpc<{ thread?: { status?: { type?: string } } }>('thread/resume', {
          threadId: nativeId,
          config: CODEX_THREAD_UNLOAD_CONFIG,
          ...(threadModel ? { model: threadModel } : {}),
        });
        this.loadedThreads.add(nativeId);
        break;
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        if (
          (msg.includes('is closing') || msg.includes('already has an active writer') || msg.includes('live local writer')) &&
          attempt === 0
        ) {
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        if (msg.includes('already has an active writer') || msg.includes('live local writer')) {
          throw new Error(CODEX_EXTERNAL_WRITER_ERROR);
        }
        throw err;
      }
    }
    const resumedStatus = String(resumed?.thread?.status?.type || '');
    if (resumedStatus === 'active' || resumedStatus === 'running') {
      if (this.loadedThreads.has(nativeId)) this.scheduleThreadRelease(nativeId, 0);
      throw new Error('当前回合仍在运行，请先停止后再编辑消息');
    }
    try {
      await this.rpc('thread/revert', { threadId: nativeId, beforeTurnId: turnId }, 60_000);
    } catch (err) {
      if (this.loadedThreads.has(nativeId)) this.scheduleThreadRelease(nativeId, 0);
      throw err;
    }
    this.rolloutCache.clear();
    this.rolloutLiveCache.clear();
    this.recentSends.delete(nativeId);
    this.activeTurnIds.delete(nativeId);
    try {
      await this.startTurnOnLoadedThread(
        nativeId,
        {
          text,
          modelId: threadModel,
          effort: threadEffort,
          permissionModeId: effectivePermissionModeId,
        },
        [{ type: 'text', text }],
        Date.now()
      );
      const detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`已回退到该消息，但重新发送失败：${msg}`);
    }
  }

  async markRead(nativeId: string): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.rpc<{ readState?: { firstUnread?: unknown; revision?: string } | null }>('thread/read', {
        threadId: nativeId,
        includeTurns: false,
      });
      const state = res?.readState;
      if (!state || typeof state !== 'object') return;
      if (state.firstUnread == null) {
        this.noteReadState(nativeId, false);
        return;
      }
      const revision = typeof state.revision === 'string' ? state.revision : '';
      if (!revision) throw new Error('Codex readState 缺少 revision');
      try {
        await this.rpc('thread/readState/update', {
          threadId: nativeId,
          expectedRevision: revision,
          operation: { type: 'read' },
        });
        this.noteReadState(nativeId, false);
        this.events?.onSnapshotDirty();
        return;
      } catch (err) {
        // revision conflict: reread current readState once and retry
        lastErr = err;
      }
    }
    const reason = lastErr instanceof Error ? lastErr.message.slice(0, 120) : 'revision conflict';
    throw new Error(`Codex 已读同步失败: ${reason}`);
  }

  async markUnread(nativeId: string): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.rpc<{ readState?: { firstUnread?: unknown; revision?: string } | null }>('thread/read', {
        threadId: nativeId,
        includeTurns: false,
      });
      const state = res?.readState;
      if (!state || typeof state !== 'object') throw new Error('Codex 会话不支持未读状态');
      if (state.firstUnread != null) {
        this.noteReadState(nativeId, true);
        return;
      }
      const revision = typeof state.revision === 'string' ? state.revision : '';
      if (!revision) throw new Error('Codex readState 缺少 revision');
      try {
        await this.rpc('thread/readState/update', {
          threadId: nativeId,
          expectedRevision: revision,
          operation: { type: 'unread' },
        });
        this.noteReadState(nativeId, true);
        this.events?.onSnapshotDirty();
        return;
      } catch (err) {
        // revision conflict: reread current readState once and retry
        lastErr = err;
      }
    }
    const reason = lastErr instanceof Error ? lastErr.message.slice(0, 120) : 'revision conflict';
    throw new Error(`Codex 未读同步失败: ${reason}`);
  }

  async createSession(payload: CreateSessionPayload): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const state = this.readCodexGlobalState();
    const wantsNoProject =
      payload.projectId === CODEX_NO_PROJECT_ID || (!payload.projectPath && !payload.projectId);
    let cwd = '';
    if (wantsNoProject) {
      cwd = createCodexProjectlessDir(payload.text || payload.title || '');
    } else {
      cwd = payload.projectPath || '';
      if (!cwd && payload.projectId) {
        const matched = state.projects.find((p) => p.id === payload.projectId || p.path === payload.projectId);
        cwd = matched?.path || payload.projectId;
      }
      if (!cwd || !fs.existsSync(cwd)) {
        cwd = createCodexProjectlessDir(payload.text || payload.title || '');
      }
    }

    const permSpec = parseCodexPermissionId(payload.permissionModeId || this.lastGlobalPermissionModeId);
    const nativeProjectId = wantsNoProject
      ? undefined
      : this.nativeProjectsCache.find((np) => np.id === payload.projectId)?.id ||
        this.nativeProjectsCache.find((np) => path.resolve(np.path).toLowerCase() === path.resolve(cwd).toLowerCase())?.id;
    const started = await this.rpc<{ thread?: { id?: string } }>('thread/start', {
      cwd,
      config: CODEX_THREAD_UNLOAD_CONFIG,
      ...(nativeProjectId ? { projectId: nativeProjectId } : {}),
      ...(payload.modelId ? { model: payload.modelId } : {}),
      approvalPolicy: permSpec.approvalPolicy,
      sandbox: permSpec.sandbox,
    });
    const threadId = started.thread?.id;
    if (!threadId) throw new Error('Codex thread/start did not return a thread id');
    this.loadedThreads.add(threadId);
    if (payload.permissionModeId) {
      this.setSessionPermissionOverride(threadId, payload.permissionModeId);
    }

    const explicitTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    const hasImages = (payload.images?.length ?? 0) > 0 || (payload.desktopImages?.length ?? 0) > 0;
    if (explicitTitle) {
      setLocalAnnotation(`codex:${threadId}`, { title: explicitTitle });
      this.setCodexThreadNameWithRetry(threadId, explicitTitle);
    } else {
      const promptForTitle = payload.text.trim();
      if (promptForTitle) {
        this.setPendingAutoTitle(threadId, { prompt: promptForTitle, model: payload.modelId, cwd });
      } else if (hasImages) {
        // Image-only first message: wait for the assistant's reply and title from that instead of a placeholder.
        this.setPendingAutoTitle(threadId, { prompt: '', model: payload.modelId, cwd });
      }
    }

    try {
      return await this.sendMessage(
        threadId,
        {
          sessionId: `codex:${threadId}`,
          text: payload.text,
          modelId: payload.modelId,
          effort: payload.effort,
          permissionModeId: payload.permissionModeId,
          images: payload.images,
          desktopImages: payload.desktopImages,
        },
        { alreadyLoaded: true }
      );
    } catch (err) {
      this.clearPendingAutoTitle(threadId);
      if (this.loadedThreads.has(threadId)) this.scheduleThreadRelease(threadId, 0);
      throw err;
    }
  }

  async cancelTurn(nativeId: string): Promise<void> {
    let turnId = this.activeTurnIds.get(nativeId);
    if (!turnId) {
      const res = await this.rpc<{ thread?: { turns?: Array<Record<string, unknown>> } }>('thread/read', {
        threadId: nativeId,
        includeTurns: true,
      });
      const turns = res.thread?.turns || [];
      const active = [...turns].reverse().find((x) => x.status === 'inProgress' || x.status === 'running');
      turnId = active ? String(active.id || '') : '';
    }
    if (turnId) {
      await this.rpc('turn/interrupt', { threadId: nativeId, turnId });
      this.activeTurnIds.delete(nativeId);
      if (this.loadedThreads.has(nativeId)) {
        this.scheduleThreadRelease(nativeId);
      }
      this.events?.onSnapshotDirty();
    } else if (this.isWriterLockHeldExternally(nativeId)) {
      throw new Error(CODEX_EXTERNAL_STOP_ERROR);
    }
  }

  getActiveSessionIds(): string[] {
    return Array.from(new Set(this.activeTurnIds.keys())).map((id) => `codex:${id}`);
  }

  async annotateSession(nativeId: string, payload: AnnotateSessionPayload): Promise<void> {
    const nextTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (nextTitle) {
      // Invalidate any auto-title generation that read the old title before this rename.
      this.bumpTitleWriteEpoch(nativeId);
      await this.rpc('thread/name/set', { threadId: nativeId, name: nextTitle });
    }
    if (payload.archived === true) {
      await this.rpc('thread/archive', { threadId: nativeId });
    } else if (payload.archived === false) {
      await this.rpc('thread/unarchive', { threadId: nativeId });
    }
    if (payload.unread === true) {
      await this.markUnread(nativeId);
    } else if (payload.unread === false) {
      await this.markRead(nativeId);
    }
    setLocalAnnotation(`codex:${nativeId}`, {
      pinned: payload.pinned,
      ...(nextTitle ? { title: nextTitle } : {}),
      archived: payload.archived,
    });
    if (nextTitle) this.clearPendingAutoTitle(nativeId);
    this.events?.onSnapshotDirty();
  }

  private recordRecentUserSend(
    nativeId: string,
    text: string,
    ts = Date.now(),
    attachments?: ChatMessage['attachments']
  ): void {
    const trimmed = text.trim();
    const atts = attachments && attachments.length > 0 ? attachments : undefined;
    if (!trimmed && !atts) return;
    const displayText = atts?.some((a) => a.kind === 'video' || a.kind === 'file')
      ? normalizeUploadedMediaDisplayText(text)
      : trimmed;
    const cutoff = Date.now() - 30_000;
    const prev = (this.recentSends.get(nativeId) || []).filter((s) => s.ts >= cutoff);
    prev.push({ text: displayText, ts, ...(atts ? { attachments: atts } : {}) });
    this.recentSends.set(nativeId, prev.slice(-6));
  }

  /** Build previewable attachments for a just-sent Codex message so images show immediately while turn/read lags. */
  private buildRecentSendAttachments(
    payload: Pick<SendMessagePayload, 'text' | 'images' | 'desktopImages'>
  ): ChatMessage['attachments'] {
    const out: NonNullable<ChatMessage['attachments']> = [];
    const sentAt = Date.now();
    (payload.images || []).forEach((img, idx) => {
      const reg = mediaStore.registerInlineBase64(
        img.base64,
        img.mimeType,
        img.name || '图片附件',
        `codex-send-${sentAt}-${idx}`
      );
      const safeUrl = sanitizeImageDataUrl(`data:${img.mimeType};base64,${img.base64}`, 24_000);
      out.push({
        kind: 'image',
        mimeType: img.mimeType,
        mediaId: reg?.mediaId,
        thumbUrl: reg?.thumbUrl,
        fullUrl: reg?.fullUrl,
        dataUrl: safeUrl,
        name: img.name || '图片附件',
        sizeBytes: reg?.sizeBytes ?? estimateBase64Bytes(img.base64),
      });
    });
    for (const ref of payload.desktopImages || []) {
      const resolved = path.resolve(ref.path || '');
      if (!isAllowedUploadPath(resolved) || !fs.existsSync(resolved)) continue;
      const reg = mediaStore.registerFile(resolved, ref.mimeType, ref.name);
      if (!reg) continue;
      out.push({
        kind: 'image',
        mimeType: reg.mimeType,
        mediaId: reg.mediaId,
        thumbUrl: reg.thumbUrl,
        fullUrl: reg.fullUrl,
        name: ref.name || basenameFromPath(resolved) || '图片附件',
        sizeBytes: reg.sizeBytes,
      });
    }
    out.push(...buildUploadedAttachmentsFromText(payload.text || ''));
    return out.length > 0 ? out : undefined;
  }

  private waitForEphemeralTurn(threadId: string, timeoutMs = 45_000): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.ephemeralWaitTimers.get(threadId) === timer) {
          this.ephemeralWaitTimers.delete(threadId);
        }
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.ephemeralWaitTimers.set(threadId, timer);
      const list = this.turnCompletedWaiters.get(threadId) || [];
      list.push(finish);
      this.turnCompletedWaiters.set(threadId, list);
    });
  }

  private cancelEphemeralWait(threadId: string): void {
    const timer = this.ephemeralWaitTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.ephemeralWaitTimers.delete(threadId);
    }
    const waiters = this.turnCompletedWaiters.get(threadId);
    if (waiters) {
      this.turnCompletedWaiters.delete(threadId);
      for (const fn of waiters) fn();
    }
  }

  private setPendingAutoTitle(threadId: string, job: CodexAutoTitleJob): void {
    this.pendingAutoTitle.set(threadId, job);
    this.persistPendingAutoTitles();
  }

  private bumpTitleWriteEpoch(threadId: string): number {
    const next = (this.titleWriteEpoch.get(threadId) || 0) + 1;
    // Refresh recency so eviction drops the least recently renamed threads.
    this.titleWriteEpoch.delete(threadId);
    this.titleWriteEpoch.set(threadId, next);
    if (this.titleWriteEpoch.size > 500) {
      const oldest = this.titleWriteEpoch.keys().next().value;
      if (oldest !== undefined && oldest !== threadId) this.titleWriteEpoch.delete(oldest);
    }
    return next;
  }

  private setCodexThreadNameWithRetry(threadId: string, name: string, attempt = 0, epoch?: number): void {
    const epochAtWrite = epoch ?? (this.titleWriteEpoch.get(threadId) || 0);
    // A later user rename bumped the epoch: never let a stale retry overwrite the newer name.
    if ((this.titleWriteEpoch.get(threadId) || 0) !== epochAtWrite) return;
    void this.rpc('thread/name/set', { threadId, name })
      .then(() => {
        if ((this.titleWriteEpoch.get(threadId) || 0) !== epochAtWrite) return;
        this.events?.onSnapshotDirty();
      })
      .catch(() => {
        if (this.stopped || attempt >= 3) return;
        if ((this.titleWriteEpoch.get(threadId) || 0) !== epochAtWrite) return;
        const prev = this.explicitTitleTimers.get(threadId);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          this.explicitTitleTimers.delete(threadId);
          if (!this.stopped) this.setCodexThreadNameWithRetry(threadId, name, attempt + 1, epochAtWrite);
        }, 3000 * (attempt + 1));
        timer.unref?.();
        this.explicitTitleTimers.set(threadId, timer);
      });
  }

  private clearPendingAutoTitle(threadId: string): void {
    const timer = this.autoTitleTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.autoTitleTimers.delete(threadId);
    }
    if (this.pendingAutoTitle.delete(threadId)) {
      this.persistPendingAutoTitles();
    }
  }

  private loadPersistedPendingAutoTitles(): void {
    try {
      if (!fs.existsSync(this.autoTitleStatePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.autoTitleStatePath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [threadId, raw] of Object.entries(parsed)) {
        if (!threadId || this.pendingAutoTitle.has(threadId)) continue;
        const val = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        this.pendingAutoTitle.set(threadId, {
          prompt: '',
          ...(typeof val.model === 'string' && val.model ? { model: val.model } : {}),
          ...(typeof val.cwd === 'string' && val.cwd ? { cwd: val.cwd } : {}),
          ...(Number.isFinite(Number(val.rounds)) && Number(val.rounds) > 0 ? { rounds: Number(val.rounds) } : {}),
          ...(Number.isFinite(Number(val.recoveries)) && Number(val.recoveries) > 0
            ? { recoveries: Number(val.recoveries) }
            : {}),
        });
      }
    } catch {
      // ignore corrupt store
    }
  }

  private persistPendingAutoTitles(): void {
    try {
      const out: Record<string, unknown> = {};
      for (const [threadId, job] of this.pendingAutoTitle.entries()) {
        out[threadId] = {
          ...(job.model ? { model: job.model } : {}),
          ...(job.cwd ? { cwd: job.cwd } : {}),
          ...(job.rounds ? { rounds: job.rounds } : {}),
          ...(job.recoveries ? { recoveries: job.recoveries } : {}),
        };
      }
      fs.mkdirSync(path.dirname(this.autoTitleStatePath), { recursive: true });
      const tmp = `${this.autoTitleStatePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
      fs.renameSync(tmp, this.autoTitleStatePath);
    } catch {
      // non-fatal
    }
  }

  private schedulePendingAutoTitleRecovery(delayMs = 1500): void {
    if (this.stopped || this.autoTitleRecoveryTimer) return;
    this.autoTitleRecoveryTimer = setTimeout(() => {
      this.autoTitleRecoveryTimer = null;
      if (this.stopped) return;
      for (const [threadId, job] of Array.from(this.pendingAutoTitle.entries())) {
        if (job.prompt) {
          void this.generateCodexAutoTitle(threadId, job).catch(() => {});
        } else {
          void this.recoverPendingCodexTitle(threadId, job).catch(() => {});
        }
      }
    }, delayMs);
    this.autoTitleRecoveryTimer.unref?.();
  }

  private schedulePendingAutoTitleRetry(threadId: string, job: CodexAutoTitleJob, delayMs = 6000): void {
    if (this.stopped) return;
    this.pendingAutoTitle.set(threadId, job);
    this.persistPendingAutoTitles();
    if (this.autoTitleTimers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.autoTitleTimers.delete(threadId);
      if (this.stopped) return;
      const current = this.pendingAutoTitle.get(threadId);
      if (!current) return;
      if (current.prompt) {
        void this.generateCodexAutoTitle(threadId, current).catch(() => {});
      } else {
        void this.recoverPendingCodexTitle(threadId, current).catch(() => {});
      }
    }, delayMs);
    timer.unref?.();
    this.autoTitleTimers.set(threadId, timer);
  }

  private async recoverPendingCodexTitle(threadId: string, job: CodexAutoTitleJob): Promise<void> {
    if (this.stopped || this.autoTitleInFlight.has(threadId)) return;
    if (getLocalAnnotation(`codex:${threadId}`).title) {
      this.clearPendingAutoTitle(threadId);
      return;
    }
    let thread: Record<string, unknown>;
    try {
      const cur = await this.rpc<{ thread?: Record<string, unknown> }>('thread/read', {
        threadId,
        includeTurns: false,
      });
      thread = cur.thread || {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found|does not exist|unknown thread/i.test(msg)) {
        this.clearPendingAutoTitle(threadId);
        return;
      }
      const tries = Number(job.recoveries || 0);
      if (tries < 30) {
        this.schedulePendingAutoTitleRetry(threadId, { ...job, recoveries: tries + 1 }, 5000);
      }
      return;
    }
    if (String(thread.name || '').trim()) {
      this.clearPendingAutoTitle(threadId);
      return;
    }
    const statusType = String((thread.status as Record<string, unknown> | undefined)?.type || '');
    const pathStr = typeof thread.path === 'string' ? thread.path : '';
    const running =
      statusType === 'active' ||
      statusType === 'running' ||
      this.activeTurnIds.has(threadId) ||
      this.isCodexTurnRunningElsewhere(threadId, pathStr);
    if (running) {
      const tries = Number(job.recoveries || 0);
      if (tries < 30) {
        this.schedulePendingAutoTitleRetry(threadId, { ...job, recoveries: tries + 1 }, 4000);
      }
      return;
    }
    await this.generateCodexAutoTitle(threadId, job);
  }

  private async ensureCodexTitleModelCache(): Promise<void> {
    if (this.modelCache.size > 0) return;
    try {
      const res = await this.rpc<{ data?: Array<Record<string, unknown>> }>('model/list', { limit: 50 });
      if (!Array.isArray(res?.data)) return;
      for (const m of res.data) {
        if (!m || m.hidden) continue;
        const id = String(m.model || m.id || '');
        if (!id) continue;
        const label = String(m.displayName || id);
        this.modelCache.set(id, { id, label, shortLabel: label, provider: 'openai' } as ModelOption);
      }
    } catch {
      // fall back to requested model when model/list is unavailable
    }
  }

  private handleCodexAutoTitleFailure(threadId: string, job: CodexAutoTitleJob): void {
    const rounds = Number(job.rounds || 0);
    if (rounds < 1) {
      this.schedulePendingAutoTitleRetry(threadId, { ...job, rounds: rounds + 1 }, 6000);
    } else {
      this.clearPendingAutoTitle(threadId);
    }
  }

  private async generateEphemeralCodexTitle(
    info: { prompt: string; model?: string; cwd?: string },
    model?: string
  ): Promise<string> {
    let ephId = '';
    let turnId = '';
    try {
      const cwd = info.cwd && fs.existsSync(info.cwd) ? info.cwd : os.homedir();
      const started = await this.rpc<{ thread?: { id?: string } }>('thread/start', {
        cwd,
        config: CODEX_THREAD_UNLOAD_CONFIG,
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        baseInstructions:
          'You generate concise conversation titles. Reply with the title only: plain text, no quotes, no markdown, no trailing punctuation.',
        ...(model ? { model } : {}),
      });
      ephId = started.thread?.id || '';
      if (!ephId) return '';
      this.ephemeralThreadIds.add(ephId);
      this.ephemeralTurnTexts.delete(ephId);
      this.ephemeralTurnFinished.delete(ephId);
      const waitP = this.waitForEphemeralTurn(ephId, 90_000);
      const turnRes = await this.rpc<{ turn?: { id?: string } }>('turn/start', {
        threadId: ephId,
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly' },
        effort: 'low',
        ...(model ? { model } : {}),
        input: [
          {
            type: 'text',
            text: `Generate a concise conversation title (max 16 Chinese chars or 5 English words, matching the user's language, plain text only, no quotes or markdown) summarizing this user message:\n\n${info.prompt.slice(0, 600)}`,
          },
        ],
      });
      turnId = turnRes.turn?.id || '';
      await waitP;
      if (!this.ephemeralTurnFinished.has(ephId)) {
        if (turnId) {
          await this.rpc('turn/interrupt', { threadId: ephId, turnId }).catch(() => {});
        }
        return '';
      }
      return (this.ephemeralTurnTexts.get(ephId) || '').trim();
    } finally {
      if (ephId) {
        this.cancelEphemeralWait(ephId);
        this.ephemeralTurnTexts.delete(ephId);
        this.ephemeralTurnFinished.delete(ephId);
        await this.rpc('thread/unsubscribe', { threadId: ephId }).catch(() => {});
        await this.rpc('thread/delete', { threadId: ephId }).catch(() => {});
        this.ephemeralThreadIds.delete(ephId);
      }
    }
  }

  /** Matches Codex Desktop's ephemeral low-effort title generator + `thread/name/set` persistence */
  private async generateCodexAutoTitle(
    threadId: string,
    info: CodexAutoTitleJob
  ): Promise<void> {
    if (this.stopped || this.autoTitleInFlight.has(threadId)) return;
    if (getLocalAnnotation(`codex:${threadId}`).title) {
      this.clearPendingAutoTitle(threadId);
      return;
    }
    let job = this.pendingAutoTitle.get(threadId) || { ...info };
    let prompt = (info.prompt || job.prompt || '').trim();
    if (!prompt) {
      const detail = await this.getSessionDetail(threadId, { limit: 60 }).catch(() => undefined);
      prompt =
        detail?.messages.find((m) => m.role === 'user' && m.content.trim())?.content.trim() ||
        detail?.messages.find((m) => m.role === 'assistant' && m.content.trim())?.content.trim().slice(0, 400) ||
        '';
      if (!prompt) {
        const tries = Number(job.recoveries || 0);
        if (tries < 30) {
          this.schedulePendingAutoTitleRetry(threadId, { ...job, prompt: '', recoveries: tries + 1 }, 6000);
        } else {
          this.clearPendingAutoTitle(threadId);
        }
        return;
      }
    }
    if (!job.prompt) {
      job = { ...job, prompt };
      this.pendingAutoTitle.set(threadId, job);
    }
    this.autoTitleInFlight.add(threadId);
    const epochAtStart = this.titleWriteEpoch.get(threadId) || 0;
    const titleSuperseded = () =>
      Boolean(getLocalAnnotation(`codex:${threadId}`).title) ||
      (this.titleWriteEpoch.get(threadId) || 0) !== epochAtStart;
    try {
      if (this.modelCache.size === 0) await this.ensureCodexTitleModelCache();
      const modelsToTry: Array<string | undefined> = [];
      const addModel = (m: string | undefined) => {
        if (!modelsToTry.includes(m)) modelsToTry.push(m);
      };
      if (this.modelCache.has('gpt-6-luna')) addModel('gpt-6-luna');
      if (this.modelCache.has('gpt-5.6-luna')) addModel('gpt-5.6-luna');
      const requestedModel = job.model ?? info.model;
      if (requestedModel) addModel(requestedModel);
      if (modelsToTry.length === 0) addModel(undefined);

      let rawTitle = '';
      for (let attempt = 0; attempt < modelsToTry.length && !rawTitle; attempt++) {
        const model = modelsToTry[attempt];
        try {
          rawTitle = await this.generateEphemeralCodexTitle({ ...job, prompt }, model);
        } catch (err) {
          console.warn(
            `[codex] auto title attempt ${attempt + 1} failed:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      const cleanTitle = cleanCodexAutoTitle(rawTitle);
      if (!cleanTitle) {
        console.warn('[codex] auto title returned empty result');
        this.handleCodexAutoTitleFailure(threadId, { ...job, prompt });
        return;
      }
      if (this.stopped) return;
      // Respect manual renames that happened while the title was generating. If the epoch moved
      // but no local title landed yet, the rename may still fail — keep a retry scheduled and let
      // annotateSession's clearPendingAutoTitle cancel it once the rename succeeds.
      const superseded = () => {
        if (!titleSuperseded()) return null;
        if (getLocalAnnotation(`codex:${threadId}`).title) {
          this.clearPendingAutoTitle(threadId);
          return 'cleared';
        }
        this.schedulePendingAutoTitleRetry(threadId, { ...job, prompt }, 6000);
        return 'deferred';
      };
      if (superseded()) return;
      let desktopName = '';
      try {
        const cur = await this.rpc<{ thread?: { name?: string } }>('thread/read', {
          threadId,
          includeTurns: false,
        });
        desktopName = String(cur.thread?.name || '').trim();
      } catch (err) {
        if (this.stopped) return;
        // Never write a title when we cannot confirm the desktop has not already named the thread.
        // Keep read retries separate from generation rounds so a transient read timeout does not
        // consume the generation retry budget.
        console.warn(
          '[codex] auto title deferred: thread/read failed:',
          err instanceof Error ? err.message : String(err)
        );
        const readRetries = Number(job.readRetries || 0);
        if (readRetries < 2) {
          this.schedulePendingAutoTitleRetry(threadId, { ...job, prompt, readRetries: readRetries + 1 }, 6000);
        } else {
          this.clearPendingAutoTitle(threadId);
        }
        return;
      }
      if (this.stopped) return;
      if (desktopName) {
        this.clearPendingAutoTitle(threadId);
        return;
      }
      // Re-check right before writing (closes the window while thread/read was in flight).
      if (superseded()) return;
      await this.rpc('thread/name/set', { threadId, name: cleanTitle });
      this.clearPendingAutoTitle(threadId);
      this.events?.onSnapshotDirty();
      const detail = await this.getSessionDetail(threadId, { limit: 60 }).catch(() => undefined);
      if (detail) this.events?.onSessionUpdated(detail);
    } catch (err) {
      console.warn('[codex] auto title failed:', err instanceof Error ? err.message : String(err));
      this.handleCodexAutoTitleFailure(threadId, { ...job, prompt });
    } finally {
      this.autoTitleInFlight.delete(threadId);
    }
  }

  /** Native Codex Side Question via ephemeral `thread/fork` (zero pollution to main conversation!) */
  async askSideQuestion(nativeId: string, payload: SideQuestionPayload): Promise<SideQuestionResult> {
    const rawQuestion = (payload.question || '').trim();
    const imageInputs: Array<Record<string, unknown>> = [];
    for (const img of payload.images || []) {
      if (!img?.base64) continue;
      imageInputs.push({ type: 'image', url: `data:${img.mimeType || 'image/jpeg'};base64,${img.base64}` });
    }
    for (const ref of payload.desktopImages || []) {
      const resolved = path.resolve(ref.path || '');
      if (isAllowedUploadPath(resolved) && fs.existsSync(resolved)) {
        imageInputs.push({ type: 'localImage', path: resolved });
      }
    }
    const hasUploadedFiles =
      extractUploadedFilesFromText(rawQuestion).length > 0 || extractUploadedVideosFromText(rawQuestion).length > 0;
    const hasAttachments = imageInputs.length > 0 || hasUploadedFiles;
    const question = rawQuestion || (imageInputs.length > 0 ? '请查看附件图片并回答' : '');
    if (!question) throw new Error('请输入侧边问题内容');

    let forkedId = '';
    let isEphemeral = true;
    try {
      let forkRes: { thread?: { id?: string; model?: string } };
      try {
        forkRes = await this.rpc<{ thread?: { id?: string; model?: string } }>('thread/fork', {
          threadId: nativeId,
          config: CODEX_THREAD_UNLOAD_CONFIG,
          ephemeral: true,
        });
      } catch {
        isEphemeral = false;
        forkRes = await this.rpc<{ thread?: { id?: string; model?: string } }>('thread/fork', {
          threadId: nativeId,
          config: CODEX_THREAD_UNLOAD_CONFIG,
        });
      }
      forkedId = forkRes.thread?.id || '';
      if (!forkedId) throw new Error('Codex thread/fork 未返回会话 ID');
      this.ephemeralThreadIds.add(forkedId);

      const historyCtx =
        payload.history && payload.history.length > 0
          ? `Previous side-question exchange:\n${payload.history
              .slice(-6)
              .map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 800)}`)
              .join('\n')}\n\n`
          : '';
      const waitP = this.waitForEphemeralTurn(forkedId, hasAttachments ? 75_000 : 60_000);
      await this.rpc('turn/start', {
        threadId: forkedId,
        approvalPolicy: 'never',
        sandboxPolicy: codexTurnSandboxPolicy('read-only'),
        effort: payload.effort || 'medium',
        ...(payload.modelId ? { model: payload.modelId } : {}),
        input: [
          {
            type: 'text',
            text: `${historyCtx}[Side Question — answer concisely based on the forked conversation context and any attached images/files without modifying files]\n${question}`,
          },
          ...imageInputs,
        ],
      });
      await waitP;
      const readRes = await this.rpc<{ thread?: { turns?: Array<Record<string, unknown>>; model?: string } }>('thread/read', {
        threadId: forkedId,
        includeTurns: true,
      });
      const turns = readRes.thread?.turns || [];
      const lastTurn = turns[turns.length - 1];
      const parsed = parseCodexTurns(lastTurn ? [lastTurn] : []);
      const lastAssistant = [...parsed.messages].reverse().find((m) => m.role === 'assistant');
      const answer = (lastAssistant?.content || '').trim();
      if (!answer) throw new Error('Codex Side Question 未返回内容');
      const mId = payload.modelId || readRes.thread?.model || forkRes.thread?.model;
      return {
        answer,
        modelLabel: (mId && this.modelCache.get(mId)?.label) || mId,
      };
    } finally {
      if (forkedId) {
        this.cancelEphemeralWait(forkedId);
        await this.rpc('thread/unsubscribe', { threadId: forkedId }).catch(() => {});
        if (!isEphemeral) {
          await this.rpc('thread/delete', { threadId: forkedId }).catch(() =>
            this.rpc('thread/archive', { threadId: forkedId }).catch(() => {})
          );
        }
        this.ephemeralThreadIds.delete(forkedId);
      }
    }
  }

  async setPermissionMode(
    nativeId: string | null,
    permissionModeId: string
  ): Promise<{ permissionModeId: string; label?: string }> {
    if (!this.livePermissionModes.some((m) => m.id === permissionModeId)) {
      throw new Error(`不支持的 Codex 权限模式: ${permissionModeId}`);
    }
    if (nativeId) {
      this.setSessionPermissionOverride(nativeId, permissionModeId);
    } else {
      this.lastGlobalPermissionModeId = permissionModeId;
      const spec = parseCodexPermissionId(permissionModeId);
      await this.rpc('config/value/write', { keyPath: 'approval_policy', value: spec.approvalPolicy }).catch(() => {});
      await this.rpc('config/value/write', { keyPath: 'sandbox_mode', value: spec.sandbox }).catch(() => {});
    }
    this.events?.onSnapshotDirty();
    return { permissionModeId, label: codexPermissionLabel(permissionModeId) };
  }

  async deleteSession(nativeId: string): Promise<void> {
    await this.cancelTurn(nativeId).catch(() => {});
    try {
      await this.rpc('thread/delete', { threadId: nativeId });
    } catch (deleteErr) {
      try {
        await this.rpc('thread/archive', { threadId: nativeId });
      } catch {
        const reason = deleteErr instanceof Error ? deleteErr.message.slice(0, 160) : String(deleteErr || '');
        throw new Error(`删除 Codex 会话失败${reason ? `：${reason}` : ''}`);
      }
    }
    if (this.olderThreadsCache) {
      this.olderThreadsCache.threads = this.olderThreadsCache.threads.filter((t) => String(t.id || '') !== nativeId);
    }
    setLocalAnnotation(`codex:${nativeId}`, { archived: true });
    this.events?.onSnapshotDirty();
  }
}
