import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  basenameFromPath,
  computeLineDiffStats,
  deriveThinkingHeadline,
  estimateBase64Bytes,
  extractUploadedFilesFromText,
  extractUploadedVideosFromText,
  formatStepLiveStatus,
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
  MessageSegment,
  ModelOption,
  NeedsInputInfo,
  PendingApprovalOption,
  PendingQuestion,
  PermissionModeOption,
  ProjectOption,
  QuestionAnswerItem,
  QuestionItem,
  QuestionOption,
  QuotaBucket,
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
import { isAllowedUploadPath } from '../config.js';
import { previewDesktopFile } from '../file-reader.js';
import {
  ensureNewProjectDir,
  getDefaultProjectsRoot,
  normalizeExistingFolderPath,
  removeCreatedProjectDir,
} from '../folders.js';
import { mediaStore, mimeFromImagePath } from '../media-store.js';
import { buildUploadedAttachmentsFromText } from '../uploaded-media.js';
import { collectSessionOutputFiles } from '../output-files.js';
import type { AdapterEvents, DesktopAdapter, GetSessionDetailOptions } from '../types.js';

/** Run async mapper with a bounded worker pool (preserves input order). */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export const ANTIGRAVITY_PERMISSION_MODES: PermissionModeOption[] = [
  {
    id: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
    label: 'Request Review',
    shortLabel: 'Review',
    description: '执行终端命令与访问工作区外文件前先询问确认',
    risk: 'low',
  },
  {
    id: 'AGENT_PERMISSION_PRESET_DEFAULT',
    label: 'Default',
    shortLabel: 'Default',
    description: '沙箱内自动执行安全命令，外部文件访问先询问',
    risk: 'medium',
  },
  {
    id: 'AGENT_PERMISSION_PRESET_AUTO',
    label: 'Auto',
    shortLabel: 'Auto',
    description: '智能判断并自动执行沙箱命令，外部访问按需确认',
    risk: 'medium',
  },
  {
    id: 'AGENT_PERMISSION_PRESET_TURBO',
    label: 'Turbo',
    shortLabel: 'Turbo',
    description: '全自动执行命令并允许跨工作区文件读写',
    risk: 'high',
  },
];

function normalizeAgyPermissionPreset(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  if (raw === 'AGENT_PERMISSION_PRESET_UNSPECIFIED' || raw === 'AGENT_PERMISSION_PRESET_NONE') return undefined;
  if (raw === 'AGENT_PERMISSION_PRESET_VETTED') return 'AGENT_PERMISSION_PRESET_AUTO';
  if (ANTIGRAVITY_PERMISSION_MODES.some((m) => m.id === raw)) return raw;
  return undefined;
}

function agyPresetFromAutoExecPolicy(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.includes('EAGER')) return 'AGENT_PERMISSION_PRESET_TURBO';
  if (raw.includes('AUTO')) return 'AGENT_PERMISSION_PRESET_AUTO';
  if (raw.includes('PROCEED_IN_SANDBOX')) return 'AGENT_PERMISSION_PRESET_DEFAULT';
  if (raw.includes('OFF')) return 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW';
  return undefined;
}

function agyAutoExecPolicyForPreset(preset: string | undefined): string | undefined {
  if (preset === 'AGENT_PERMISSION_PRESET_TURBO') return 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER';
  if (preset === 'AGENT_PERMISSION_PRESET_AUTO') return 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO';
  if (preset === 'AGENT_PERMISSION_PRESET_DEFAULT') return 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX';
  if (preset === 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW') return 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF';
  return undefined;
}

function agyPermissionLabel(preset: string | undefined): string | undefined {
  return ANTIGRAVITY_PERMISSION_MODES.find((m) => m.id === preset)?.label;
}

interface HubInfo {
  pid: number;
  httpPort: number;
  csrfToken: string;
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

export function decodeFileUriToPath(uri: string | undefined): string {
  if (!uri) return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    let raw = decodeURIComponent(uri.replace(/^file:\/\//i, ''));
    if (/^\/[a-zA-Z]:/.test(raw)) {
      raw = raw.slice(1);
    }
    return raw.replace(/\//g, '\\');
  } catch {
    return uri;
  }
}

function parseIsoMs(iso: string | undefined, fallback = 0): number {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallback;
}

/**
 * Desktop Jetbox unread formula: `annotations.markedAsUnread || lastModifiedTime > lastUserViewTime`.
 * `localReadAt` bridges the short window after the phone marks a conversation read before the language server
 * annotations read path reflects it; it expires and stops overriding once lastUserViewTime catches up.
 */
export function antigravityUnreadFromAnnotations(
  annotations: Record<string, unknown> | undefined,
  lastModifiedTime: unknown,
  opts?: { localReadAt?: number; now?: number }
): boolean | undefined {
  if (!annotations || typeof annotations !== 'object') return undefined;
  const now = opts?.now ?? Date.now();
  const lastViewedMs = parseIsoMs(String(annotations.lastUserViewTime || ''), 0);
  const lastModifiedMs = parseIsoMs(String(lastModifiedTime || ''), 0);
  const localReadAt = opts?.localReadAt || 0;
  if (localReadAt > 0 && now - localReadAt < 30_000 && localReadAt >= lastModifiedMs && lastViewedMs < localReadAt - 500) {
    return false;
  }
  return Boolean(annotations.markedAsUnread) || (lastModifiedMs > 0 && lastModifiedMs > lastViewedMs);
}

function parseModelLabel(rawLabel: string): { label: string; tier?: string } {
  const m = rawLabel.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (m) {
    return { label: m[1].trim(), tier: m[2].trim() };
  }
  return { label: rawLabel.trim() };
}

export const ORCHESTRATOR_MODEL_PREFIX = 'orchestrator:';

export function isOrchestratorCompositeId(id: string | undefined): boolean {
  return typeof id === 'string' && id.startsWith(ORCHESTRATOR_MODEL_PREFIX) && id.length > ORCHESTRATOR_MODEL_PREFIX.length;
}

export function parseOrchestratorPlannerModelId(id: string | undefined): string | undefined {
  if (!isOrchestratorCompositeId(id)) return undefined;
  return id!.slice(ORCHESTRATOR_MODEL_PREFIX.length).trim() || undefined;
}

export function isLegacyOrchestratorModelConfig(modelId: string | undefined, rawLabel?: string): boolean {
  const normId = (modelId || '').trim().toLowerCase();
  if (normId) {
    return (
      normId === 'gemini-pro-coordinator' ||
      normId === 'gemini-pro-orchestrator' ||
      normId.startsWith('gemini-pro-orchestrator-')
    );
  }
  return /^orchestrator\b/i.test((rawLabel || '').trim());
}

const THINKING_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export function stripThinkingSuffix(modelId: string): string {
  return (modelId || '').trim().replace(THINKING_SUFFIX_RE, '');
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function normalizeEffortRank(raw: string | undefined): number {
  const low = (raw || '').trim().toLowerCase();
  if (low === 'low' || low === 'minimal') return 0;
  if (low === 'medium') return 1;
  if (low === 'high') return 2;
  if (low === 'xhigh' || low === 'extra' || low === 'extra high') return 3;
  if (low === 'max') return 4;
  return -1;
}

export interface OrchestratorModelRoles {
  orchestrators: string[];
  executors: string[];
}

export function parseOrchestratorModelRoles(mendelRes: unknown): OrchestratorModelRoles {
  if (!mendelRes || typeof mendelRes !== 'object') return { orchestrators: [], executors: [] };
  const root = mendelRes as Record<string, unknown>;
  const expCfg = root.experimentConfig && typeof root.experimentConfig === 'object'
    ? (root.experimentConfig as Record<string, unknown>)
    : undefined;
  const experiments = Array.isArray(expCfg?.experiments)
    ? (expCfg!.experiments as Array<Record<string, unknown>>)
    : Array.isArray(root.experiments)
      ? (root.experiments as Array<Record<string, unknown>>)
      : [];
  const entry = experiments.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      item.keyString === 'orchestrator-model-roles' &&
      item.disabled !== true &&
      typeof item.string === 'string' &&
      item.string.trim().length > 0
  );
  if (!entry) return { orchestrators: [], executors: [] };
  try {
    const parsed = JSON.parse(String(entry.string)) as Record<string, unknown>;
    const orchestrators = parsed.orchestrators;
    const executors = parsed.executors;
    if (
      Array.isArray(orchestrators) &&
      orchestrators.every((v) => typeof v === 'string') &&
      Array.isArray(executors) &&
      executors.every((v) => typeof v === 'string')
    ) {
      return { orchestrators, executors };
    }
  } catch {}
  return { orchestrators: [], executors: [] };
}

let cachedAgyUserSettings: {
  sig: string;
  value: { orchestratorModel?: string; orchestratorExecutorModel?: string };
} | null = null;

export function readAntigravityUserSettings(configPath?: string): {
  orchestratorModel?: string;
  orchestratorExecutorModel?: string;
} {
  const isDefault = !configPath;
  const target = configPath || path.join(os.homedir(), '.gemini', 'config', 'config.json');
  try {
    if (!fs.existsSync(target)) return {};
    const st = fs.statSync(target);
    const sig = `${st.mtimeMs}|${st.size}`;
    if (isDefault && cachedAgyUserSettings && cachedAgyUserSettings.sig === sig) {
      return cachedAgyUserSettings.value;
    }
    const raw = JSON.parse(fs.readFileSync(target, 'utf8')) as Record<string, unknown>;
    const us = raw.userSettings && typeof raw.userSettings === 'object'
      ? (raw.userSettings as Record<string, unknown>)
      : {};
    const pickModel = (v: unknown): string | undefined => {
      if (typeof v !== 'string') return undefined;
      const trimmed = v.trim();
      if (!trimmed || trimmed === 'MODEL_UNSPECIFIED') return undefined;
      return trimmed;
    };
    const value = {
      orchestratorModel: pickModel(us.orchestratorModel),
      orchestratorExecutorModel: pickModel(us.orchestratorExecutorModel),
    };
    if (isDefault) cachedAgyUserSettings = { sig, value };
    return value;
  } catch {
    return {};
  }
}

export function pickDefaultModelForRoles(
  candidates: Array<{ id: string; modelId: string; tier?: string }>,
  roleOrder: string[]
): string | undefined {
  const getEffort = (c: { modelId: string; tier?: string }): string => {
    const m = c.modelId.match(THINKING_SUFFIX_RE);
    if (m) return m[1].toLowerCase();
    const low = (c.tier || '').trim().toLowerCase();
    if (low === 'extra high' || low === 'extra') return 'xhigh';
    return low;
  };
  for (const family of roleOrder) {
    const matches = candidates.filter((c) => stripThinkingSuffix(c.modelId) === family);
    if (matches.length === 0) continue;
    const high = matches.find((c) => getEffort(c) === 'high');
    if (high) return high.id;
    let best = matches[0];
    let bestIdx = EFFORT_ORDER.indexOf(getEffort(best) as (typeof EFFORT_ORDER)[number]);
    for (let i = 1; i < matches.length; i++) {
      const idx = EFFORT_ORDER.indexOf(getEffort(matches[i]) as (typeof EFFORT_ORDER)[number]);
      if (idx > bestIdx) {
        best = matches[i];
        bestIdx = idx;
      }
    }
    return best.id;
  }
  return undefined;
}

export interface OrchestratorCandidateEntry {
  modelId: string;
  option: ModelOption;
}

export function buildOrchestratorModelOptions(
  baseCandidates: OrchestratorCandidateEntry[],
  roles: OrchestratorModelRoles,
  opts?: { tag?: string; description?: string }
): ModelOption[] {
  const allowed = new Set(roles.orchestrators);
  if (allowed.size === 0) return [];
  const familyOrder = new Map<string, number>();
  roles.orchestrators.forEach((fam, idx) => {
    if (!familyOrder.has(fam)) familyOrder.set(fam, idx);
  });
  const matching = baseCandidates.filter(
    (entry) =>
      Boolean(entry.modelId) &&
      !isLegacyOrchestratorModelConfig(entry.modelId, entry.option.shortLabel || entry.option.label) &&
      allowed.has(stripThinkingSuffix(entry.modelId))
  );
  matching.sort((a, b) => {
    const fa = familyOrder.get(stripThinkingSuffix(a.modelId)) ?? 999;
    const fb = familyOrder.get(stripThinkingSuffix(b.modelId)) ?? 999;
    if (fa !== fb) return fa - fb;
    const ra = normalizeEffortRank(a.modelId.match(THINKING_SUFFIX_RE)?.[1] || a.option.tier);
    const rb = normalizeEffortRank(b.modelId.match(THINKING_SUFFIX_RE)?.[1] || b.option.tier);
    return ra - rb;
  });
  return matching.map(({ option }) => ({
    id: `${ORCHESTRATOR_MODEL_PREFIX}${option.id}`,
    label: 'Orchestrator',
    subGroup: option.label,
    subGroupProvider: option.provider,
    tier: option.tier,
    shortLabel: option.tier ? `Orchestrator (${option.label} ${option.tier})` : `Orchestrator (${option.label})`,
    provider: 'google',
    ...(opts?.tag ? { tag: opts.tag } : {}),
    ...(opts?.description ? { description: opts.description } : {}),
    supportsImages: option.supportsImages,
    maxContextTokens: option.maxContextTokens,
    remainingFraction: option.remainingFraction,
    resetTime: option.resetTime,
  }));
}

function formatAntigravityModelLabel(modelInfo: ModelOption | undefined, fallbackId: string | undefined): string | undefined {
  if (!modelInfo) return fallbackId;
  if (modelInfo.subGroup) {
    return (
      modelInfo.shortLabel ||
      (modelInfo.tier
        ? `${modelInfo.label} (${modelInfo.subGroup} ${modelInfo.tier})`
        : `${modelInfo.label} (${modelInfo.subGroup})`)
    );
  }
  return modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label;
}

function parseProtoDurationMs(dur: unknown): number | undefined {
  if (typeof dur !== 'string') return undefined;
  const m = dur.trim().match(/^(\d+(?:\.\d+)?)s$/);
  if (!m) return undefined;
  const sec = Number(m[1]);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
}

/** Build a compact, line-numbered unified diff from Antigravity's unifiedDiff.lines array (matches Screenshot #35!) */
function formatAntigravityUnifiedDiff(
  rawLines: Array<Record<string, unknown>>,
  maxChars = 2800
): { diff: string; added: number; removed: number } {
  let added = 0;
  let removed = 0;
  const parsed: Array<{ kind: 'add' | 'del' | 'ctx'; text: string; oldLine: number; newLine: number }> = [];
  let oldLn = 0;
  let newLn = 0;
  for (const item of rawLines) {
    const t = String(item?.type || '');
    const text = typeof item?.text === 'string' ? item.text : '';
    if (t.includes('INSERT') || t.includes('ADDED')) {
      newLn++;
      added++;
      parsed.push({ kind: 'add', text, oldLine: oldLn, newLine: newLn });
    } else if (t.includes('DELETE') || t.includes('REMOVED')) {
      oldLn++;
      removed++;
      parsed.push({ kind: 'del', text, oldLine: oldLn, newLine: newLn });
    } else {
      oldLn++;
      newLn++;
      parsed.push({ kind: 'ctx', text, oldLine: oldLn, newLine: newLn });
    }
  }

  // Keep only changed lines + 2 lines of surrounding context
  const keep = new Array<boolean>(parsed.length).fill(false);
  for (let i = 0; i < parsed.length; i++) {
    if (parsed[i].kind !== 'ctx') {
      for (let j = Math.max(0, i - 2); j <= Math.min(parsed.length - 1, i + 2); j++) {
        keep[j] = true;
      }
    }
  }

  const out: string[] = [];
  let skipped = 0;
  for (let i = 0; i < parsed.length; i++) {
    if (!keep[i]) {
      skipped++;
      continue;
    }
    if (skipped > 0) {
      out.push(`@@ +${skipped} more lines @@`);
      skipped = 0;
    }
    const row = parsed[i];
    const ln = row.kind === 'del' ? row.oldLine : row.newLine;
    const prefix = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';
    out.push(`${prefix}${ln}|${row.text}`);
    if (out.join('\n').length >= maxChars) break;
  }
  if (skipped > 0 && out.length > 0 && out.join('\n').length < maxChars - 30) {
    out.push(`@@ +${skipped} more lines @@`);
  }

  return { diff: out.join('\n').slice(0, maxChars), added, removed };
}

function mapStepKind(stepType: string, toolName?: string): StepKind {
  if (stepType.includes('RUN_COMMAND') || toolName === 'run_command') return 'command';
  if (stepType.includes('VIEW_FILE') || toolName === 'read_file' || toolName === 'view_file') return 'file_read';
  if (
    stepType.includes('CODE_ACTION') ||
    stepType.includes('WRITE_TO_FILE') ||
    stepType.includes('REPLACE_FILE') ||
    toolName === 'write_file' ||
    toolName === 'edit_file'
  ) {
    return 'file_edit';
  }
  if (
    stepType.includes('GREP') ||
    stepType.includes('FIND') ||
    stepType.includes('SEARCH') ||
    toolName === 'search_web'
  ) {
    return 'search';
  }
  if (toolName === 'update_focus' || toolName === 'update_steps') return 'status';
  return 'tool';
}

function safeParseJson(str: string | undefined): Record<string, unknown> | null {
  if (!str) return null;
  try {
    const val = JSON.parse(str);
    return val && typeof val === 'object' ? (val as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function mapStepStatus(status: string | undefined): 'running' | 'done' | 'error' {
  if (!status) return 'done';
  if (status.includes('ERROR') || status.includes('FAILED') || status.includes('CANCELED')) return 'error';
  if (status.includes('DONE') || status.includes('COMPLETED') || status.includes('SKIPPED')) return 'done';
  return 'running';
}

function mergeFileChange(
  list: FileChangeSummary[],
  next: FileChangeSummary
): void {
  const norm = next.path.toLowerCase();
  const existing = list.find((f) => f.path.toLowerCase() === norm);
  if (existing) {
    existing.added = (existing.added || 0) + (next.added || 0);
    existing.removed = (existing.removed || 0) + (next.removed || 0);
    if (next.kind === 'edit' || (existing.removed || 0) > 0) existing.kind = 'edit';
    if (next.diff) {
      // Put latest edit hunk first so recent deletions/edits are never hidden behind initial full-file creation
      const combined = existing.diff ? `${next.diff}\n---\n${existing.diff}` : next.diff;
      existing.diff = combined.slice(0, 1600);
    }
  } else {
    list.push({ ...next, diff: next.diff?.slice(0, 1600) });
  }
}

function deriveLiveStatusFromStep(step: ExecutionStep | undefined): string | undefined {
  if (!step) return undefined;
  if (step.kind === 'status') return step.title || undefined;
  return formatStepLiveStatus(step);
}

interface DiskUploadedImage {
  filePath: string;
  index: number;
  tsMs: number;
  mimeType: string;
  name: string;
}

function scanConversationUploadedImages(nativeId: string | undefined): DiskUploadedImage[] {
  if (!nativeId || !/^[A-Za-z0-9_-]+$/.test(nativeId)) return [];
  const dir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', nativeId, '.user_uploaded');
  if (!fs.existsSync(dir)) return [];
  const out: DiskUploadedImage[] = [];
  try {
    for (const fn of fs.readdirSync(dir)) {
      if (!/\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(fn)) continue;
      const fullPath = path.join(dir, fn);
      let index = 0;
      let tsMs = 0;
      const m1 = fn.match(/^uploaded_media_(\d+)_(\d{12,15})\.[a-z0-9]+$/i);
      const m2 = fn.match(/^uploaded_media_(\d{12,15})\.[a-z0-9]+$/i);
      const m3 = fn.match(/^media_(\d{12,15})_[0-9a-f]+\.[a-z0-9]+$/i);
      if (m1) {
        index = Number(m1[1]);
        tsMs = Number(m1[2]);
      } else if (m2) {
        index = 0;
        tsMs = Number(m2[1]);
      } else if (m3) {
        index = 0;
        tsMs = Number(m3[1]);
      } else {
        try {
          tsMs = Math.round(fs.statSync(fullPath).mtimeMs);
        } catch {
          continue;
        }
      }
      if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
      out.push({
        filePath: fullPath,
        index,
        tsMs,
        mimeType: mimeFromImagePath(fullPath),
        name: fn,
      });
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => a.tsMs - b.tsMs || a.index - b.index);
}

function extractDesktopImagePathsFromText(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /"([A-Za-z]:\\[^"\r\n]+\.(?:jpg|jpeg|png|webp|gif|bmp|avif))"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].trim();
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(p);
    }
  }
  return found;
}

function parseDurationDelayMs(val: unknown): number | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'h') totalMs += n * 3_600_000;
    else if (unit === 'm') totalMs += n * 60_000;
    else if (unit === 's') totalMs += n * 1000;
    else if (unit === 'ms') totalMs += n;
    else if (unit === 'us' || unit === 'µs') totalMs += n / 1000;
    else if (unit === 'ns') totalMs += n / 1_000_000;
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : undefined;
}

function parseAntigravityErrorAlert(
  errObj: Record<string, unknown>,
  fallbackResetTime?: string,
  stepCreatedAt?: number
): LimitAlert | null {
  const errorCode = Number(errObj.errorCode || 0);
  const userMsg = typeof errObj.userErrorMessage === 'string' ? errObj.userErrorMessage.trim() : '';
  const shortMsg = typeof errObj.shortError === 'string' ? errObj.shortError.trim() : '';
  const detailsStr = typeof errObj.details === 'string' ? errObj.details : '';

  let reason = '';
  let resetIso: string | undefined;
  let retryDelayMs: number | undefined;

  if (detailsStr) {
    try {
      const parsed = JSON.parse(detailsStr) as Record<string, unknown>;
      const innerErr = (parsed.error as Record<string, unknown>) || parsed;
      if (typeof innerErr.reason === 'string' && !reason) reason = innerErr.reason;
      const detailsArr = Array.isArray(innerErr.details) ? (innerErr.details as Array<Record<string, unknown>>) : [];
      for (const d of detailsArr) {
        if (!d || typeof d !== 'object') continue;
        if (typeof d.reason === 'string' && !reason) reason = d.reason;
        if (typeof d.retryDelay === 'string') {
          retryDelayMs = parseDurationDelayMs(d.retryDelay);
        }
        const md = (d.metadata as Record<string, unknown>) || {};
        if (typeof md.quotaResetTimeStamp === 'string' && md.quotaResetTimeStamp) {
          resetIso = md.quotaResetTimeStamp;
        }
        if (!resetIso && typeof md.quotaResetDelay === 'string') {
          const ms = parseDurationDelayMs(md.quotaResetDelay);
          if (ms) resetIso = new Date((stepCreatedAt || Date.now()) + ms).toISOString();
        }
      }
    } catch {}
  }

  if (!resetIso && retryDelayMs && retryDelayMs >= 240_000) {
    resetIso = new Date((stepCreatedAt || Date.now()) + retryDelayMs).toISOString();
  }

  const lower = `${reason} ${userMsg} ${shortMsg}`.toLowerCase();
  const isCredits =
    reason === 'INSUFFICIENT_G1_CREDITS_BALANCE' ||
    reason === 'PREPAID_BALANCE_EXHAUSTED' ||
    lower.includes('credits balance');
  const isQuota =
    reason === 'QUOTA_EXHAUSTED' ||
    isCredits ||
    errorCode === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('usage limit') ||
    lower.includes('quota');
  const isRate = reason === 'RATE_LIMIT_EXCEEDED' || lower.includes('rate limit');

  if (!isQuota && !isRate && !userMsg && !shortMsg) return null;

  const effectiveReset = resetIso || (isQuota || isRate ? fallbackResetTime : undefined);
  const displayMsg = isCredits
    ? userMsg && /credits|balance/i.test(userMsg)
      ? `You've reached your usage limit. ${userMsg}`
      : "You've reached your usage limit. Your AI credits balance is too low to continue."
    : isQuota
      ? "You've reached your usage limit. Try again later."
      : isRate
        ? 'Rate limit reached. Please try again shortly.'
        : userMsg || shortMsg;

  return {
    kind: isCredits ? 'credits' : isQuota ? 'quota' : isRate ? 'rate_limit' : 'error',
    message: displayMsg,
    resetTime: effectiveReset,
    code: reason || (errorCode ? String(errorCode) : undefined),
  };
}

/** Pure parser for Antigravity trajectory steps -> clean ChatMessage[], ContextWindowInfo, live TaskPlan, subagents, backgroundTasks & limitAlert */
/**
 * Sets `turnComplete` for file-change cards on Antigravity assistant segments.
 * - idle: every turn ended, so all segments are complete.
 * - running/waiting/cancelling: the trailing segment and the segment right before the newest user
 *   message are conservatively incomplete (Antigravity represents mid-turn steers as USER_INPUT steps
 *   that cut the assistant bubble, so that segment may belong to the same still-running turn).
 */
export function markAntigravityTurnCompletion(messages: ChatMessage[], status: RunStatus): ChatMessage[] {
  const lastUserIdx = messages.reduce((last, m, i) => (m.role === 'user' ? i : last), -1);
  const lastAssistantIdx = messages.reduce((last, m, i) => (m.role === 'assistant' ? i : last), -1);
  return messages.map((m, i) => {
    if (m.role !== 'assistant') return m;
    let turnComplete = true;
    if (status !== 'idle') {
      if (i === lastAssistantIdx) {
        turnComplete = false;
      } else if (lastUserIdx >= 0 && i < lastUserIdx) {
        // Assistant segment immediately preceding the newest user message (possible pre-steer segment)
        const hasAssistantBetween = messages
          .slice(i + 1, lastUserIdx)
          .some((between) => between.role === 'assistant');
        if (!hasAssistantBetween) turnComplete = false;
      }
    }
    return m.turnComplete === turnComplete ? m : { ...m, turnComplete };
  });
}

function normalizeAgyQuestionOption(raw: unknown, idx: number): QuestionOption | null {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label ? { id: String(idx), label } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const label = typeof rec.text === 'string' ? rec.text.trim() : typeof rec.label === 'string' ? rec.label.trim() : '';
  if (!label) return null;
  const id = typeof rec.id === 'string' && rec.id ? rec.id : String(idx);
  const description = typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined;
  return { id, label, ...(description ? { description } : {}) };
}

function extractAgyRawQuestions(step: Record<string, unknown>): Array<Record<string, unknown>> {
  const aq = (step.askQuestion as Record<string, unknown>) || {};
  if (Array.isArray(aq.questions) && aq.questions.length > 0) {
    return aq.questions as Array<Record<string, unknown>>;
  }
  const meta = (step.metadata as Record<string, unknown>) || {};
  const toolCall = (meta.toolCall as Record<string, unknown>) || {};
  const args = safeParseJson(typeof toolCall.argumentsJson === 'string' ? toolCall.argumentsJson : undefined);
  return Array.isArray(args?.questions) ? (args.questions as Array<Record<string, unknown>>) : [];
}

export function buildAntigravityPendingQuestion(
  step: Record<string, unknown>,
  stepIndex: number,
  ts: number
): PendingQuestion | undefined {
  const type = String(step.type || '');
  const meta = (step.metadata as Record<string, unknown>) || {};
  const toolCall = (meta.toolCall as Record<string, unknown>) || {};
  const toolName = typeof toolCall.name === 'string' ? toolCall.name : '';
  if (type !== 'CORTEX_STEP_TYPE_ASK_QUESTION' && toolName !== 'ask_question') return undefined;
  const rawQuestions = extractAgyRawQuestions(step);
  const questions: QuestionItem[] = [];
  rawQuestions.forEach((q, qi) => {
    if (!q || typeof q !== 'object') return;
    const questionText = typeof q.question === 'string' ? q.question.trim() : '';
    if (!questionText) return;
    const optsRaw = Array.isArray(q.options) ? (q.options as unknown[]) : [];
    const options: QuestionOption[] = [];
    optsRaw.forEach((o, oi) => {
      const n = normalizeAgyQuestionOption(o, oi);
      if (n) options.push(n);
    });
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    const multi = q.isMultiSelect === true || q.multiSelect === true;
    questions.push({
      id: `q${qi}`,
      ...(header ? { header } : {}),
      question: questionText,
      options,
      ...(multi ? { multiSelect: true } : {}),
      allowOther: true,
      allowSkip: true,
    });
  });
  if (questions.length === 0) return undefined;
  return {
    id: `agy-ask-${stepIndex}`,
    source: 'tool',
    title: questions[0].question.slice(0, 120),
    ts,
    answerable: true,
    questions,
  };
}

/** Confirm-style requestedInteraction oneof keys whose response is `{ confirm: boolean }`. */
const AGY_CONFIRM_INTERACTION_KEYS = [
  'approvalInteraction',
  'runCommand',
  'deploy',
  'openBrowserUrl',
  'runExtensionCode',
  'executeBrowserJavascript',
  'captureBrowserScreenshot',
  'clickBrowserPixel',
  'browserAction',
  'openBrowserSetup',
  'confirmBrowserSetup',
  'sendCommandInput',
  'readUrlContent',
  'mcp',
] as const;

function agyApprovalOptions(): PendingApprovalOption[] {
  return [
    { id: 'allow', label: '批准', description: '仅允许这一次' },
    { id: 'deny', label: '拒绝', description: '拒绝这次操作，让 Antigravity 继续' },
  ];
}

/**
 * Build a phone approval card from a real Antigravity `CortexStep.requestedInteraction`
 * (permission / filePermission / confirm-style approval interactions) while the step is WAITING.
 * The response goes back through `HandleCascadeUserInteraction` using the same oneof key.
 */
export function buildAntigravityApprovalQuestion(
  step: Record<string, unknown>,
  stepIndex: number,
  ts: number
): PendingQuestion | undefined {
  const rawStatus = String(step.status || '');
  if (
    rawStatus !== 'CORTEX_STEP_STATUS_WAITING' &&
    rawStatus !== 'CORTEX_STEP_STATUS_RUNNING' &&
    rawStatus !== 'CORTEX_STEP_STATUS_PENDING'
  ) {
    return undefined;
  }
  const ri = step.requestedInteraction;
  if (!ri || typeof ri !== 'object') return undefined;
  const rec = ri as Record<string, unknown>;
  if (rec.askQuestion) return undefined;
  const meta = (step.metadata as Record<string, unknown>) || {};
  const toolCall = (meta.toolCall as Record<string, unknown>) || {};
  const toolName = typeof toolCall.name === 'string' ? toolCall.name : '';

  if (rec.permission && typeof rec.permission === 'object') {
    const spec = rec.permission as Record<string, unknown>;
    const resource = (spec.resource as Record<string, unknown>) || {};
    const action = typeof resource.action === 'string' ? resource.action.trim() : '';
    const target = typeof resource.target === 'string' ? resource.target.trim() : '';
    const actionDesc = typeof spec.actionDescription === 'string' ? spec.actionDescription.trim() : '';
    const reason = typeof spec.reason === 'string' ? spec.reason.trim() : '';
    const resourceLine = action && target ? `${action}: ${target}` : action || target;
    const detailLines = [actionDesc, resourceLine === actionDesc ? '' : resourceLine, reason].filter(Boolean);
    return {
      id: `agy-approval-${stepIndex}`,
      source: 'approval',
      title: (actionDesc || (action ? `需要你批准 ${action}` : '需要你批准操作')).slice(0, 120),
      ts,
      answerable: true,
      approval: {
        toolName: action || toolName || 'permission',
        ...(detailLines.length > 0 ? { preview: detailLines.join('\n').slice(0, 1200) } : {}),
        ...(reason ? { reason: reason.slice(0, 300) } : {}),
        options: agyApprovalOptions(),
      },
    };
  }

  if (rec.filePermission && typeof rec.filePermission === 'object') {
    const spec = rec.filePermission as Record<string, unknown>;
    const uri = typeof spec.absolutePathUri === 'string' ? spec.absolutePathUri.trim() : '';
    const blockReason = typeof spec.blockReason === 'string' ? spec.blockReason : '';
    const reasonText =
      blockReason === 'BLOCK_REASON_OUTSIDE_WORKSPACE'
        ? '该文件在工作区之外'
        : blockReason === 'BLOCK_REASON_GITIGNORED'
          ? '该文件被 .gitignore 忽略'
          : '';
    const pathText = uri ? decodeFileUriToPath(uri) || uri : '';
    return {
      id: `agy-approval-${stepIndex}`,
      source: 'approval',
      title: spec.isDirectory === true ? '需要你批准访问文件夹' : '需要你批准访问文件',
      ts,
      answerable: true,
      approval: {
        toolName: toolName || 'filePermission',
        ...(pathText ? { preview: pathText.slice(0, 1200) } : {}),
        ...(reasonText ? { reason: reasonText } : {}),
        options: agyApprovalOptions(),
      },
    };
  }

  const confirmKey = AGY_CONFIRM_INTERACTION_KEYS.find((k) => rec[k] !== undefined && rec[k] !== null);
  if (confirmKey) {
    const spec = rec[confirmKey];
    let preview: string | undefined;
    if (spec && typeof spec === 'object') {
      const s = spec as Record<string, unknown>;
      const text = [s.title, s.description, s.command, s.url, s.message, s.serverName].find(
        (v) => typeof v === 'string' && v.trim()
      );
      if (typeof text === 'string') preview = text.trim().slice(0, 1200);
    } else if (typeof spec === 'string' && spec.trim()) {
      preview = spec.trim().slice(0, 1200);
    }
    return {
      id: `agy-approval-${stepIndex}`,
      source: 'approval',
      title: confirmKey === 'approvalInteraction' ? '需要你确认操作' : '需要你批准操作',
      ts,
      answerable: true,
      approval: {
        toolName: toolName || confirmKey,
        ...(preview ? { preview } : {}),
        options: agyApprovalOptions(),
      },
    };
  }
  return undefined;
}

/** Build the `CascadeUserInteraction` oneof payload answering a pending approval step. */
export function buildAntigravityApprovalInteraction(
  step: Record<string, unknown>,
  actionId: string,
  denyMessage?: string
): Record<string, unknown> | undefined {
  const ri = step.requestedInteraction;
  if (!ri || typeof ri !== 'object') return undefined;
  const rec = ri as Record<string, unknown>;
  const allow = actionId === 'allow';
  const scope = 'PERMISSION_SCOPE_ONCE';
  if (rec.permission && typeof rec.permission === 'object') {
    return {
      permission: allow
        ? { allow: true, scope }
        : {
            allow: false,
            scope,
            ...(denyMessage && denyMessage.trim() ? { userDenyInstruction: denyMessage.trim().slice(0, 300) } : {}),
          },
    };
  }
  if (rec.filePermission && typeof rec.filePermission === 'object') {
    const spec = rec.filePermission as Record<string, unknown>;
    const uri = typeof spec.absolutePathUri === 'string' ? spec.absolutePathUri : '';
    return {
      filePermission: { allow, scope, ...(uri ? { absolutePathUri: uri } : {}) },
    };
  }
  const confirmKey = AGY_CONFIRM_INTERACTION_KEYS.find((k) => rec[k] !== undefined && rec[k] !== null);
  if (confirmKey) return { [confirmKey]: { confirm: allow } };
  return undefined;
}

export function buildAntigravityAskResponses(
  step: Record<string, unknown>,
  answers: QuestionAnswerItem[]
): Array<Record<string, unknown>> {
  const rawQuestions = extractAgyRawQuestions(step);
  return rawQuestions.map((q, qi) => {
    const qid = `q${qi}`;
    const item = answers.find((a) => a && a.questionId === qid) || answers[qi];
    const optionsRaw = Array.isArray(q.options) ? (q.options as unknown[]) : [];
    const normOpts = optionsRaw
      .map((o, oi) => normalizeAgyQuestionOption(o, oi))
      .filter((o): o is QuestionOption => Boolean(o));
    const multi = q.isMultiSelect === true || q.multiSelect === true;
    const picked: string[] = [];
    for (const oid of item?.optionIds || []) {
      const matched = normOpts.find((o) => o.id === oid);
      if (matched && !picked.includes(matched.id)) picked.push(matched.id);
    }
    const selectedOptionIds = multi ? picked : picked.slice(0, 1);
    const writeIn = typeof item?.text === 'string' ? item.text.trim() : '';
    const skipped = item?.skipped === true || (selectedOptionIds.length === 0 && !writeIn);
    const echoOptions = optionsRaw.map((o, oi) => {
      const norm = normalizeAgyQuestionOption(o, oi);
      if (o && typeof o === 'object') {
        const rec = o as Record<string, unknown>;
        const base = { ...rec };
        delete base.selectedOptionIds;
        delete base.writeInResponse;
        delete base.skipped;
        return {
          ...base,
          id: norm?.id || String(oi),
          text: typeof rec.text === 'string' ? rec.text : norm?.label || '',
        };
      }
      return { id: norm?.id || String(oi), text: norm?.label || String(o || '') };
    });
    return {
      question: String(q.question || ''),
      options: echoOptions,
      ...(multi ? { isMultiSelect: true } : {}),
      ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
      ...(writeIn ? { writeInResponse: writeIn } : {}),
      ...(skipped ? { skipped: true } : {}),
    };
  });
}

export function extractAntigravityAskResponses(step: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const pushFromAskQuestion = (aq: unknown) => {
    if (!aq || typeof aq !== 'object') return;
    const rec = aq as Record<string, unknown>;
    if (Array.isArray(rec.responses)) {
      for (const r of rec.responses) {
        if (r && typeof r === 'object') out.push(r as Record<string, unknown>);
      }
    }
  };
  const aq = (step.askQuestion as Record<string, unknown>) || {};
  pushFromAskQuestion(aq);
  // Desktop persists the answered interaction on the step (`completedInteractions[].response.askQuestion.responses`),
  // while `step.askQuestion` itself only keeps `questions` (with selectedOptionIds patched onto each question).
  if (Array.isArray(step.completedInteractions)) {
    for (const ci of step.completedInteractions) {
      if (!ci || typeof ci !== 'object') continue;
      const rec = ci as Record<string, unknown>;
      const resp = rec.response && typeof rec.response === 'object' ? (rec.response as Record<string, unknown>) : rec;
      pushFromAskQuestion(resp.askQuestion);
    }
  }
  if (out.length > 0) return out;
  const qs = Array.isArray(aq.questions) ? aq.questions : [];
  for (const q of qs) {
    if (!q || typeof q !== 'object') continue;
    const rec = q as Record<string, unknown>;
    if (Array.isArray(rec.selectedOptionIds) || typeof rec.writeInResponse === 'string' || rec.skipped === true) {
      out.push({
        question: rec.question,
        options: rec.options,
        selectedOptionIds: rec.selectedOptionIds,
        writeInResponse: rec.writeInResponse,
        skipped: rec.skipped,
      });
    }
  }
  return out;
}

export function buildAntigravityAskEchoText(step: Record<string, unknown>): string {
  const responses = extractAntigravityAskResponses(step);
  if (responses.length === 0) return '';
  const rawQuestions = extractAgyRawQuestions(step);
  const lines: string[] = [];
  responses.forEach((r, ri) => {
    if (!r || typeof r !== 'object') return;
    const rawQ = rawQuestions[ri] || {};
    const qText =
      typeof r.question === 'string' && r.question.trim()
        ? r.question.trim()
        : typeof rawQ.question === 'string'
          ? rawQ.question.trim()
          : '';
    const rawOpts = Array.isArray(rawQ.options)
      ? (rawQ.options as unknown[])
      : Array.isArray(r.options)
        ? (r.options as unknown[])
        : [];
    const normOpts = rawOpts
      .map((o, oi) => normalizeAgyQuestionOption(o, oi))
      .filter((o): o is QuestionOption => Boolean(o));
    const echoOpts = Array.isArray(r.options)
      ? (r.options as unknown[])
          .map((o, oi) => normalizeAgyQuestionOption(o, oi))
          .filter((o): o is QuestionOption => Boolean(o))
      : [];
    const picked: string[] = [];
    const selectedIds = Array.isArray(r.selectedOptionIds) ? (r.selectedOptionIds as unknown[]) : [];
    for (const oid of selectedIds) {
      const id = typeof oid === 'string' ? oid : String(oid);
      const opt =
        normOpts.find((o) => o.id === id || o.label === id) || echoOpts.find((o) => o.id === id || o.label === id);
      if (opt && !picked.includes(opt.label)) picked.push(opt.label);
    }
    const writeIn = typeof r.writeInResponse === 'string' ? r.writeInResponse.trim() : '';
    const skipped = r.skipped === true || (picked.length === 0 && !writeIn);
    const vals = skipped ? ['跳过'] : [...picked, ...(writeIn && !picked.includes(writeIn) ? [writeIn] : [])];
    if (qText || vals.length > 0) lines.push(qText ? `${qText}：${vals.join('，')}` : vals.join('，'));
  });
  return lines.join('\n');
}

export function resolveAntigravityTitle(annTitle: unknown, stateSummary: unknown): string {
  return String(annTitle || '').trim() || String(stateSummary || '').trim() || 'Untitled conversation';
}

/** True when an Antigravity `GetAllCascadeTrajectories` summary is actively running or holding live children/tasks. */
export function isAntigravityTrajectoryActive(traj: Record<string, unknown> | undefined): boolean {
  if (!traj || traj.killed === true) return false;
  const status = String(traj.status || '').toUpperCase();
  if (/RUNNING|GENERATING|BUSY|WAITING|PENDING|CANCEL/.test(status)) return true;
  if (Number(traj.backgroundTaskCount || 0) > 0) return true;
  if (traj.hasRunningSubagents === true) return true;
  return false;
}

function agySegmentsPushText(segments: MessageSegment[], text: string): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.text !== undefined && !(last.stepIds && last.stepIds.length > 0)) {
    last.text = last.text ? `${last.text}\n\n${text}` : text;
  } else {
    segments.push({ text });
  }
}

function agySegmentsPushStep(segments: MessageSegment[], stepId: string): void {
  if (!stepId) return;
  const last = segments[segments.length - 1];
  if (last) {
    if (!last.stepIds) last.stepIds = [];
    last.stepIds.push(stepId);
  } else {
    segments.push({ stepIds: [stepId] });
  }
}

function finalizeAgySegments(segments: MessageSegment[] | undefined): MessageSegment[] | undefined {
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

export function parseAntigravitySteps(
  steps: Array<Record<string, unknown>>,
  modelLookup: Map<string, ModelOption>,
  opts?: {
    nativeId?: string;
    /** Present ONLY when viewing a subagent child conversation (`GetConversation.metadata.parentConversationId`). */
    parentConversationId?: string;
    fallbackResetTime?: string;
    /** Stable fallback timestamp for steps missing metadata.createdAt (keeps list/detail summaries identical). */
    fallbackStepTs?: number;
    /** Mid-turn messages sent from this bridge (text + timestamp) so they group with the running turn. */
    steerMarks?: Array<{ text: string; ts: number }>;
  }
): {
  messages: ChatMessage[];
  contextWindow?: ContextWindowInfo;
  lastModelId?: string;
  lastModelIsOrchestrator: boolean;
  seenPlanExecute: boolean;
  lastStepHadPlannerModel: boolean;
  lastPermissionPreset?: string;
  taskPlan?: TaskPlanItem[];
  liveStatus?: string;
  subagents: SubagentItem[];
  backgroundTasks: BackgroundTaskItem[];
  lastTurnStartedAt?: number;
  limitAlert?: LimitAlert;
  needsInput?: NeedsInputInfo;
  pendingQuestion?: PendingQuestion;
} {
  const messages: ChatMessage[] = [];
  let currentAssistant: ChatMessage | null = null;
  let currentTurnStartMs = 0;
  let turnPromptStartMs = 0;
  let lastUserTimestamp = 0;
  let lastModelId: string | undefined;
  let lastModelIsOrchestrator = false;
  let seenPlanExecute = false;
  let lastStepHadPlannerModel = false;
  let lastPermissionPreset: string | undefined;
  let contextWindow: ContextWindowInfo | undefined;
  let latestTaskPlan: TaskPlanItem[] | undefined;
  let latestFocusText: string | undefined;
  let needsInput: NeedsInputInfo | undefined;
  let pendingQuestion: PendingQuestion | undefined;
  const subagentsById = new Map<string, SubagentItem>();
  const backgroundTasksById = new Map<string, BackgroundTaskItem>();
  const diskImages = scanConversationUploadedImages(opts?.nativeId);
  const claimedDiskFiles = new Set<string>();
  const steerMarks = opts?.steerMarks || [];
  const steerMarkUsed = new Array<boolean>(steerMarks.length).fill(false);
  let carriedFileChanges: FileChangeSummary[] = [];

  const flushAssistant = (opts?: { steerBoundary?: boolean }) => {
    if (
      currentAssistant &&
      (currentAssistant.content.trim() ||
        (currentAssistant.steps?.length ?? 0) > 0 ||
        Boolean(currentAssistant.limitAlert))
    ) {
      const startMs = currentTurnStartMs || turnPromptStartMs;
      if (startMs > 0) {
        currentAssistant.turnStartedAt = startMs;
      }
      if (opts?.steerBoundary) {
        // Mid-turn steer cuts the bubble but keeps the turn running: no duration / end timestamp here.
        currentAssistant.turnFinal = false;
        delete currentAssistant.durationMs;
        // Edits made before the steer belong to the turn's Files-changed card on the final segment.
        if (currentAssistant.fileChanges && currentAssistant.fileChanges.length > 0) {
          for (const fc of currentAssistant.fileChanges) mergeFileChange(carriedFileChanges, fc);
          currentAssistant.fileChanges = undefined;
        }
      } else {
        if (startMs > 0 && currentAssistant.timestamp > startMs) {
          const dur = currentAssistant.timestamp - startMs;
          if (dur >= 1000 && dur < 4 * 3600 * 1000) {
            currentAssistant.durationMs = dur;
          }
        }
        if (carriedFileChanges.length > 0) {
          if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
          for (const fc of carriedFileChanges) mergeFileChange(currentAssistant.fileChanges, fc);
          carriedFileChanges = [];
        }
      }
      if (currentAssistant.fileChanges && currentAssistant.fileChanges.length === 0) {
        currentAssistant.fileChanges = undefined;
      }
      // Trajectory steps alone can't tell every new user turn from a mid-turn steer (both are USER_INPUT);
      // getSessionDetail resolves completion for every assistant segment from runState + position.
      currentAssistant.segments = finalizeAgySegments(currentAssistant.segments);
      currentAssistant.turnComplete = false;
      messages.push(currentAssistant);
    }
    currentAssistant = null;
    currentTurnStartMs = 0;
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] || {};
    const type = String(step.type || '');
    const meta = (step.metadata as Record<string, unknown>) || {};
    const createdAt = parseIsoMs(String(meta.createdAt || meta.completedAt || ''), opts?.fallbackStepTs ?? 0);
    const rawStatus = String(step.status || '');
    const stepStatus = mapStepStatus(rawStatus);

    // 1. Genuine user input ONLY
    if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const source = String(meta.source || '');
      if (source && source !== 'CORTEX_STEP_SOURCE_USER_EXPLICIT' && !source.includes('USER')) {
        continue;
      }
      // NOTE: flush/reset happens after the message text is parsed so a mid-turn steer can be recognized
      // without restarting the turn clock.
      const ui = (step.userInput as Record<string, unknown>) || {};
      let text = typeof ui.userResponse === 'string' ? ui.userResponse : '';
      if (!text && Array.isArray(ui.items)) {
        text = ui.items
          .map((it: unknown) => {
            if (!it || typeof it !== 'object') return '';
            const rec = it as Record<string, unknown>;
            return typeof rec.text === 'string' ? rec.text : '';
          })
          .filter(Boolean)
          .join('\n');
      }
      const attachments: ChatMessage['attachments'] = [];
      const seenPaths = new Set<string>();
      if (Array.isArray(ui.media)) {
        for (let mi = 0; mi < (ui.media as Array<Record<string, unknown>>).length; mi++) {
          const m = (ui.media as Array<Record<string, unknown>>)[mi];
          const mime = typeof m.mimeType === 'string' && m.mimeType.startsWith('image/') ? m.mimeType : '';
          if (!mime) continue;
          const desc = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : '';
          const uriRaw = typeof m.uri === 'string' && m.uri.trim() ? m.uri.trim() : typeof m.sourceUri === 'string' ? m.sourceUri.trim() : '';
          const uriPath = uriRaw ? decodeFileUriToPath(uriRaw) : '';

          if (uriPath) {
            const reg = mediaStore.registerFile(uriPath, mime, desc || basenameFromPath(uriPath));
            if (reg) {
              seenPaths.add(uriPath.toLowerCase());
              claimedDiskFiles.add(uriPath.toLowerCase());
              attachments.push({
                kind: 'image',
                mimeType: reg.mimeType,
                mediaId: reg.mediaId,
                thumbUrl: reg.thumbUrl,
                fullUrl: reg.fullUrl,
                name: desc || basenameFromPath(uriPath) || '图片附件',
                sizeBytes: reg.sizeBytes,
              });
              continue;
            }
          }

          const rawInline =
            typeof m.inlineData === 'string' && m.inlineData.trim().length > 32
              ? m.inlineData.trim()
              : typeof m.thumbnail === 'string' && m.thumbnail.trim().length > 32
                ? m.thumbnail.trim()
                : '';
          if (rawInline) {
            const reg = mediaStore.registerInlineBase64(rawInline, mime, desc || `image-${mi + 1}`, `${opts?.nativeId || 'ag'}-${i}-${mi}`);
            if (reg) {
              attachments.push({
                kind: 'image',
                mimeType: reg.mimeType,
                mediaId: reg.mediaId,
                thumbUrl: reg.thumbUrl,
                fullUrl: reg.fullUrl,
                dataUrl: rawInline.length <= 24_000 ? `data:${mime};base64,${rawInline}` : undefined,
                name: desc || '图片附件',
                sizeBytes: reg.sizeBytes,
              });
              continue;
            }
          }

          attachments.push({
            kind: 'image',
            mimeType: mime,
            name: desc || '图片附件',
            sizeBytes: rawInline ? estimateBase64Bytes(rawInline) : undefined,
          });
        }
      }

      // Recover compacted historical Antigravity media straight from .user_uploaded/<uploaded_media_idx_tsMs> on disk!
      if (attachments.length === 0 && diskImages.length > 0 && createdAt > 0) {
        const matched = diskImages.filter(
          (img) =>
            !claimedDiskFiles.has(img.filePath.toLowerCase()) &&
            img.tsMs >= createdAt - 8000 &&
            img.tsMs <= createdAt + 3000
        );
        if (matched.length > 0) {
          matched.sort((a, b) => a.index - b.index || a.tsMs - b.tsMs);
          for (const img of matched) {
            const reg = mediaStore.registerFile(img.filePath, img.mimeType, img.name);
            if (reg) {
              claimedDiskFiles.add(img.filePath.toLowerCase());
              seenPaths.add(img.filePath.toLowerCase());
              attachments.push({
                kind: 'image',
                mimeType: reg.mimeType,
                mediaId: reg.mediaId,
                thumbUrl: reg.thumbUrl,
                fullUrl: reg.fullUrl,
                name: img.name,
                sizeBytes: reg.sizeBytes,
              });
            }
          }
        }
      }

      // Also recover any extra desktop-uploaded images passed via text paths (large batches >8 fallback)
      for (const diskPath of extractDesktopImagePathsFromText(text)) {
        if (seenPaths.has(diskPath.toLowerCase())) continue;
        const reg = mediaStore.registerFile(diskPath);
        if (reg) {
          seenPaths.add(diskPath.toLowerCase());
          attachments.push({
            kind: 'image',
            mimeType: reg.mimeType,
            mediaId: reg.mediaId,
            thumbUrl: reg.thumbUrl,
            fullUrl: reg.fullUrl,
            name: basenameFromPath(diskPath) || '图片附件',
            sizeBytes: reg.sizeBytes,
          });
        }
      }
      // Mobile-uploaded desktop videos/files are passed as local path markers in the prompt; expose cards in the bubble.
      attachments.push(...buildUploadedAttachmentsFromText(text));
      const userCfg = (ui.userConfig as Record<string, unknown>) || {};
      const plannerCfg = (userCfg.plannerConfig as Record<string, unknown>) || {};
      const planModel =
        typeof plannerCfg.planModel === 'string'
          ? plannerCfg.planModel
          : typeof (plannerCfg.requestedModel as Record<string, unknown> | undefined)?.model === 'string'
            ? String((plannerCfg.requestedModel as Record<string, unknown>).model)
            : undefined;
      const execModel = (plannerCfg.planExecuteConfig as Record<string, unknown> | undefined)?.executionModel;
      const hasPlanExecute =
        typeof execModel === 'string' && execModel.trim().length > 0 && execModel.trim() !== 'MODEL_UNSPECIFIED';
      if (planModel) {
        lastModelId = planModel;
        lastStepHadPlannerModel = true;
        if (hasPlanExecute) {
          seenPlanExecute = true;
          lastModelIsOrchestrator = true;
        } else {
          lastModelIsOrchestrator = false;
        }
      }
      const runCmdCfg = ((plannerCfg.toolConfig as Record<string, unknown> | undefined)?.runCommand as Record<string, unknown> | undefined)?.autoCommandConfig as Record<string, unknown> | undefined;
      const stepPreset = agyPresetFromAutoExecPolicy(runCmdCfg?.autoExecutionPolicy);
      if (stepPreset) lastPermissionPreset = stepPreset;

      const displayText = attachments.length > 0 ? normalizeUploadedMediaDisplayText(text) : text.trim();
      const normSteer = (s: string) => s.replace(/\s+/g, ' ').trim();
      // Desktop language server marks queued mid-turn user input with metadata.isInterruptingStep.
      // Bridge-sent steers also carry a recent mark, matched at most once and only shortly after send.
      let matchedMark = -1;
      if (displayText) {
        const normDisplay = normSteer(displayText);
        let bestDiff = Infinity;
        for (let mi = 0; mi < steerMarks.length; mi++) {
          if (steerMarkUsed[mi]) continue;
          const m = steerMarks[mi];
          if (normSteer(m.text) !== normDisplay) continue;
          if (createdAt < m.ts - 5000 || createdAt > m.ts + 120_000) continue;
          const diff = Math.abs(createdAt - m.ts);
          if (diff < bestDiff) {
            bestDiff = diff;
            matchedMark = mi;
          }
        }
      }
      if (matchedMark >= 0) steerMarkUsed[matchedMark] = true;
      const isSteer = meta.isInterruptingStep === true || matchedMark >= 0;
      if (isSteer) {
        flushAssistant({ steerBoundary: true });
        needsInput = undefined;
        pendingQuestion = undefined;
      } else {
        flushAssistant();
        carriedFileChanges = [];
        turnPromptStartMs = createdAt;
        // Scope taskPlan/focus strictly to the newest turn; background tasks are session-scoped so the
        // Background tasks sheet keeps both running tasks and already-settled history.
        latestTaskPlan = undefined;
        latestFocusText = undefined;
        needsInput = undefined;
        pendingQuestion = undefined;
      }
      lastUserTimestamp = createdAt;
      if (displayText || attachments.length > 0) {
        // Mirror editMessage(): the desktop Undo-to-here entry needs sourceTrajectoryStepInfo.stepIndex >= 1;
        // the first user step has no stepIndex (0 is omitted on the wire), so it cannot be edited in place.
        const srcInfo = (meta.sourceTrajectoryStepInfo as Record<string, unknown>) || {};
        const userStepIndex = typeof srcInfo.stepIndex === 'number' ? srcInfo.stepIndex : -1;
        let editDisabledReason: string | undefined;
        if (userStepIndex < 1) {
          let hasEarlierUser = false;
          for (let j = 0; j < i; j++) {
            if (String(steps[j]?.type || '') === 'CORTEX_STEP_TYPE_USER_INPUT') {
              hasEarlierUser = true;
              break;
            }
          }
          editDisabledReason = hasEarlierUser
            ? '该消息暂不支持在 Antigravity 中编辑'
            : 'Antigravity 桌面端不支持编辑首条消息';
        }
        messages.push({
          id: `agy-u-${i}`,
          role: 'user',
          content: displayText,
          timestamp: createdAt,
          ...(isSteer ? { steer: true } : {}),
          ...(editDisabledReason ? { editDisabledReason } : {}),
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      }
      continue;
    }

    // 1b. Subagent child conversations receive their initial assignment (and parent follow-ups) as
    // CORTEX_STEP_TYPE_SYSTEM_MESSAGE with eventType === 'agent_message'. Strictly scoped to subagent
    // conversations (`opts?.parentConversationId` non-empty) so main-session subagent reports never leak as user bubbles.
    if (type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && opts?.parentConversationId) {
      const sm = (step.systemMessage as Record<string, unknown>) || {};
      const eventType = String(sm.eventType || '').toLowerCase();
      const agentMsg = (sm.agentMessage as Record<string, unknown>) || {};
      const sender = typeof agentMsg.sender === 'string' ? agentMsg.sender.trim() : '';
      const srcTool = String(
        (((agentMsg.sourceMetadata as Record<string, unknown> | undefined)?.tool as Record<string, unknown> | undefined)
          ?.toolCall as Record<string, unknown> | undefined)?.name || ''
      ).toLowerCase();
      const isTaskSender = /\/task-/i.test(sender);
      const isInitialAssignment = !messages.some((m) => m.role === 'user');
      const isFromParent =
        eventType === 'agent_message' &&
        !isTaskSender &&
        Boolean(sender) &&
        (sender === opts.parentConversationId ||
          srcTool === 'invoke_subagent' ||
          (isInitialAssignment && srcTool !== 'send_message'));
      if (isFromParent) {
        let promptText = typeof agentMsg.content === 'string' ? agentMsg.content.trim() : '';
        if (!promptText) {
          const ri = (sm.renderInfo as Record<string, unknown>) || {};
          if (Array.isArray(ri.contentBlocks)) {
            promptText = (ri.contentBlocks as Array<Record<string, unknown>>)
              .map((b) => (typeof b?.markdown === 'string' ? b.markdown : typeof b?.text === 'string' ? b.text : ''))
              .filter(Boolean)
              .join('\n')
              .trim();
          }
        }
        if (!promptText && typeof sm.message === 'string') {
          const raw = sm.message.trim();
          const idx = raw.indexOf('content=');
          promptText = idx >= 0 ? raw.slice(idx + 8).trim() : raw;
        }
        if (promptText) {
          flushAssistant();
          carriedFileChanges = [];
          turnPromptStartMs = createdAt;
          latestTaskPlan = undefined;
          latestFocusText = undefined;
          needsInput = undefined;
          pendingQuestion = undefined;
          lastUserTimestamp = createdAt;
          messages.push({
            id: `agy-sub-u-${i}`,
            role: 'user',
            content: promptText,
            timestamp: createdAt,
            editDisabledReason: '子 Agent 指令为只读记录',
          });
        }
      }
      continue;
    }

    // 1c. Parent conversations receive subagent completion reports as CORTEX_STEP_TYPE_SYSTEM_MESSAGE
    // with eventType === 'agent_message' (excluding task notifications). Record them as interleaved tool
    // steps so tool-activity strips show "Message from <Role>" between narration paragraphs without
    // polluting user bubbles or adding per-segment "Worked for" labels.
    if (type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && !opts?.parentConversationId) {
      const sm = (step.systemMessage as Record<string, unknown>) || {};
      const eventType = String(sm.eventType || '').toLowerCase();
      const agentMsg = (sm.agentMessage as Record<string, unknown>) || {};
      const sender = typeof agentMsg.sender === 'string' ? agentMsg.sender.trim() : '';
      if (eventType === 'agent_message' && !/\/task-/i.test(sender)) {
        const ri = (sm.renderInfo as Record<string, unknown>) || {};
        const msgTitle =
          typeof ri.title === 'string' && ri.title.trim() ? ri.title.trim() : 'Message from Subagent';
        let msgDetail = typeof agentMsg.content === 'string' ? agentMsg.content.trim() : '';
        if (!msgDetail && Array.isArray(ri.contentBlocks)) {
          msgDetail = (ri.contentBlocks as Array<Record<string, unknown>>)
            .map((b) => (typeof b?.markdown === 'string' ? b.markdown : typeof b?.text === 'string' ? b.text : ''))
            .filter(Boolean)
            .join('\n')
            .trim();
        }
        if (msgDetail.length > 2400) msgDetail = msgDetail.slice(0, 2400);
        if (!currentAssistant) {
          const modelId = typeof meta.generatorModel === 'string' ? meta.generatorModel : lastModelId;
          const modelInfo = modelId ? modelLookup.get(modelId) : undefined;
          currentTurnStartMs = turnPromptStartMs || createdAt;
          currentAssistant = {
            id: `agy-a-${i}`,
            role: 'assistant',
            content: '',
            timestamp: createdAt,
            turnStartedAt: currentTurnStartMs,
            modelId,
            modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : modelId,
            steps: [],
            fileChanges: [],
          };
        } else if (!currentTurnStartMs) {
          currentTurnStartMs = turnPromptStartMs || createdAt;
          currentAssistant.turnStartedAt = currentTurnStartMs;
        }
        const subMsgStep: ExecutionStep = {
          id: `agy-submsg-${i}`,
          kind: 'tool',
          title: msgTitle,
          detail: msgDetail || undefined,
          status: 'done',
          startedAt: createdAt,
          completedAt: createdAt,
          toolName: 'subagent_message',
        };
        currentAssistant.steps!.push(subMsgStep);
        agySegmentsPushStep((currentAssistant.segments ||= []), subMsgStep.id);
      }
      continue;
    }

    // 2. Skip system/internal/cleared transient steps
    if (
      type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
      type === 'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE' ||
      type === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
      (type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' && rawStatus.includes('CLEARED'))
    ) {
      continue;
    }

    // 2a. Terminal / user-visible error steps (e.g. 429 usage limit / credits exhausted) -> structured limitAlert!
    if (type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
      const em = (step.errorMessage as Record<string, unknown>) || {};
      if (em.shouldShowUser === false) continue;
      const errObj = (em.error as Record<string, unknown>) || {};
      const errModelId = (typeof meta.generatorModel === 'string' && meta.generatorModel) || lastModelId;
      const modelInfo = errModelId ? modelLookup.get(errModelId) : undefined;
      const alert = parseAntigravityErrorAlert(
        errObj,
        modelInfo?.resetTime || opts?.fallbackResetTime,
        createdAt
      );
      if (alert) {
        if (!currentAssistant) {
          currentTurnStartMs = turnPromptStartMs || createdAt;
          currentAssistant = {
            id: `agy-a-${i}`,
            role: 'assistant',
            content: '',
            timestamp: createdAt,
            turnStartedAt: currentTurnStartMs,
            modelId: lastModelId,
            modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : lastModelId,
            steps: [],
            fileChanges: [],
          };
        }
        currentAssistant.limitAlert = alert;
        currentAssistant.timestamp = Math.max(currentAssistant.timestamp, createdAt);
      }
      continue;
    }

    // 2b. Capture real invoked subagents (both running and historical!) and attach to currentAssistant for inline message stream cards!
    if (type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' || step.invokeSubagent) {
      const inv = (step.invokeSubagent as Record<string, unknown>) || {};
      const specs = Array.isArray(inv.subagents) ? (inv.subagents as Array<Record<string, unknown>>) : [];
      const results = Array.isArray(inv.results) ? (inv.results as Array<Record<string, unknown>>) : [];
      if (!currentAssistant) {
        const modelId = typeof meta.generatorModel === 'string' ? meta.generatorModel : lastModelId;
        const modelInfo = modelId ? modelLookup.get(modelId) : undefined;
        currentTurnStartMs = turnPromptStartMs || createdAt;
        currentAssistant = {
          id: `agy-a-${i}`,
          role: 'assistant',
          content: '',
          timestamp: createdAt,
          turnStartedAt: currentTurnStartMs,
          modelId,
          modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : modelId,
          steps: [],
          fileChanges: [],
        };
      }
      if (!currentAssistant.subagentIds) currentAssistant.subagentIds = [];
      for (let k = 0; k < specs.length; k++) {
        const sp = specs[k] || {};
        const res = results[k] || {};
        const convId = typeof res.conversationId === 'string' ? res.conversationId : '';
        const key = convId || `agy-sub-${i}-${k}`;
        const role = String(sp.role || sp.typeName || 'Subagent').trim();
        const initialPrompt = typeof sp.initialPrompt === 'string' ? sp.initialPrompt.trim() : '';
        subagentsById.set(key, {
          id: key,
          sessionId: convId ? `antigravity:${convId}` : undefined,
          agentId: convId || undefined,
          role,
          typeName: typeof sp.typeName === 'string' ? sp.typeName : undefined,
          canStop: false,
          status: stepStatus === 'error' ? 'failed' : stepStatus === 'running' ? 'running' : 'completed',
          promptPreview: initialPrompt ? initialPrompt.slice(0, 280) : undefined,
          startedAt: parseIsoMs(String(meta.startedAt || meta.createdAt || ''), createdAt),
          updatedAt: parseIsoMs(String(meta.completedAt || ''), createdAt),
        });
        if (!currentAssistant.subagentIds.includes(key)) {
          currentAssistant.subagentIds.push(key);
        }
      }
    }

    // 3. Planner response (thinking + final assistant markdown + token usage)
    if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const pr = (step.plannerResponse as Record<string, unknown>) || {};
      const modelUsage = (meta.modelUsage as Record<string, unknown>) || {};
      const modelId =
        typeof meta.generatorModel === 'string'
          ? meta.generatorModel
          : typeof modelUsage.model === 'string'
            ? modelUsage.model
            : lastModelId;
      if (modelId) lastModelId = modelId;
      const modelInfo = modelId ? modelLookup.get(modelId) : undefined;

      const inputTokens = Number(modelUsage.inputTokens || 0);
      const outputTokens = Number(modelUsage.outputTokens || 0);
      const thinkingTokens = Number(modelUsage.thinkingOutputTokens || 0);
      const totalStepTokens = inputTokens + outputTokens;
      if (inputTokens > 0 && (!contextWindow || totalStepTokens >= contextWindow.usedTokens)) {
        contextWindow = {
          usedTokens: totalStepTokens,
          maxTokens: modelInfo?.maxContextTokens || 1_000_000,
          inputTokens,
          outputTokens,
          thinkingTokens,
        };
      }

      if (!currentAssistant) {
        currentTurnStartMs = turnPromptStartMs || createdAt;
        currentAssistant = {
          id: `agy-a-${i}`,
          role: 'assistant',
          content: '',
          timestamp: parseIsoMs(String(meta.completedAt || meta.finishedGeneratingAt || meta.createdAt || ''), createdAt),
          turnStartedAt: currentTurnStartMs,
          modelId,
          modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : modelId,
          steps: [],
          fileChanges: [],
        };
      } else {
        if (!currentTurnStartMs) {
          currentTurnStartMs = turnPromptStartMs || createdAt;
          currentAssistant.turnStartedAt = currentTurnStartMs;
        }
        currentAssistant.timestamp = parseIsoMs(
          String(meta.completedAt || meta.finishedGeneratingAt || meta.createdAt || ''),
          currentAssistant.timestamp
        );
        if (modelId) {
          currentAssistant.modelId = modelId;
          currentAssistant.modelLabel = modelInfo
            ? modelInfo.tier
              ? `${modelInfo.label} (${modelInfo.tier})`
              : modelInfo.label
            : modelId;
        }
      }

      const thinking = typeof pr.thinking === 'string' ? pr.thinking.trim() : '';
      if (thinking) {
        const completedMs = parseIsoMs(String(meta.completedAt || meta.finishedGeneratingAt || ''), createdAt);
        const exactThinkDur =
          parseProtoDurationMs(pr.thinkingDuration) ??
          (completedMs > createdAt ? completedMs - createdAt : undefined);
        const thinkStep: ExecutionStep = {
          id: `agy-think-${i}`,
          kind: 'thinking',
          title: deriveThinkingHeadline(thinking) || 'Thinking',
          detail: thinking,
          status: stepStatus,
          startedAt: createdAt,
          completedAt: stepStatus === 'running' ? undefined : completedMs,
          durationMs: exactThinkDur,
        };
        currentAssistant.steps!.push(thinkStep);
        agySegmentsPushStep((currentAssistant.segments ||= []), thinkStep.id);
      }

      const replyText =
        typeof pr.modifiedResponse === 'string' && pr.modifiedResponse.trim()
          ? pr.modifiedResponse
          : typeof pr.response === 'string'
            ? pr.response
            : '';
      if (replyText.trim()) {
        const trimmedReply = replyText.trim();
        currentAssistant.content = currentAssistant.content
          ? `${currentAssistant.content}\n\n${trimmedReply}`
          : trimmedReply;
        agySegmentsPushText((currentAssistant.segments ||= []), trimmedReply);
      }
      continue;
    }

    // 4. Tool execution steps
    const toolCall = (meta.toolCall as Record<string, unknown>) || {};
    const toolName = typeof toolCall.name === 'string' ? toolCall.name : '';
    const args = safeParseJson(typeof toolCall.argumentsJson === 'string' ? toolCall.argumentsJson : undefined);

    if (!currentAssistant) {
      const modelId = typeof meta.generatorModel === 'string' ? meta.generatorModel : lastModelId;
      const modelInfo = modelId ? modelLookup.get(modelId) : undefined;
      currentTurnStartMs = turnPromptStartMs || createdAt;
      currentAssistant = {
        id: `agy-a-${i}`,
        role: 'assistant',
        content: '',
        timestamp: createdAt,
        turnStartedAt: currentTurnStartMs,
        modelId,
        modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : modelId,
        steps: [],
        fileChanges: [],
      };
    } else if (!currentTurnStartMs) {
      currentTurnStartMs = turnPromptStartMs || createdAt;
      currentAssistant.turnStartedAt = currentTurnStartMs;
    }

    let title = toolName || type.replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase();
    let detail = '';
    let output = '';
    let filePath = '';
    let stepAdded: number | undefined;
    let stepRemoved: number | undefined;

    if (toolName === 'update_focus' && typeof args?.focus === 'string') {
      title = args.focus;
      latestFocusText = args.focus;
    } else if (toolName === 'update_steps' && Array.isArray(args?.steps)) {
      const parsedPlan: TaskPlanItem[] = [];
      for (const item of args.steps as Array<Record<string, unknown>>) {
        const t = typeof item?.title === 'string' ? item.title.trim() : '';
        if (!t) continue;
        const stRaw = String(item?.status || 'pending');
        const st: TaskPlanItem['status'] =
          stRaw === 'done' || stRaw === 'completed'
            ? 'done'
            : stRaw === 'in_progress'
              ? 'in_progress'
              : stRaw === 'failed'
                ? 'failed'
                : stRaw === 'skipped'
                  ? 'skipped'
                  : 'pending';
        parsedPlan.push({ title: t, status: st });
      }
      if (parsedPlan.length > 0) {
        // Ignore CLEARED update_steps from compacted older turns so stale "5/6" checklists never stick around!
        if (!rawStatus.includes('CLEARED')) {
          latestTaskPlan = parsedPlan;
        }
        const doneCount = parsedPlan.filter((x) => x.status === 'done').length;
        const curItem = parsedPlan.find((x) => x.status === 'in_progress');
        title = curItem ? `任务进度 (${doneCount}/${parsedPlan.length}): ${curItem.title}` : `任务进度 (${doneCount}/${parsedPlan.length})`;
      }
    } else if (toolName === 'run_command' || step.runCommand) {
      const rc = (step.runCommand as Record<string, unknown>) || {};
      const summary = typeof args?.toolSummary === 'string' ? args.toolSummary.trim() : '';
      const cmd = String(args?.CommandLine || rc.commandLine || rc.command || '');
      // Same convention as Claude's Bash description: human summary as title, raw command in detail.
      title = summary || cmd || 'Run command';
      detail = cmd;
      const outObj = (rc.combinedOutput as Record<string, unknown>) || {};
      output = String(outObj.full || rc.output || rc.stdout || '').slice(0, 1400);
      // Match Antigravity Desktop strictly: ONLY steps genuinely moved to background (step.taskDetails present & !isDaemon) belong in backgroundTasks — NEVER flash normal foreground commands!
      const td = (step.taskDetails as Record<string, unknown> | undefined) || undefined;
      if (td && !td.isDaemon && !args?.IsDaemon && !rc.isDaemon) {
        const bgId = String(td.id || `agy-bg-${i}`);
        const prevBg = backgroundTasksById.get(bgId);
        const bgTitle = String(td.title || summary || td.description || cmd.slice(0, 60) || 'Background task')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        const bgCommand = typeof td.description === 'string' && td.description.trim() ? td.description : cmd;
        const bgStartedAt =
          parseIsoMs(String(td.movedToBackgroundAt || meta.startedAt || ''), 0) ||
          prevBg?.startedAt ||
          createdAt ||
          undefined;
        const bgStatus: BackgroundTaskItem['status'] =
          stepStatus === 'error' ? 'failed' : stepStatus === 'running' ? 'running' : 'completed';
        const bgCompletedAt =
          bgStatus === 'running'
            ? undefined
            : parseIsoMs(String(meta.completedAt || ''), 0) || undefined;
        const bgDuration =
          bgCompletedAt && bgStartedAt && bgCompletedAt > bgStartedAt ? bgCompletedAt - bgStartedAt : undefined;
        const bgPreview =
          typeof td.progress === 'string' && td.progress.trim()
            ? td.progress.trim().slice(0, 400)
            : prevBg?.preview;
        backgroundTasksById.set(bgId, {
          ...(prevBg || {}),
          id: bgId,
          title: bgTitle || 'Background task',
          command: bgCommand ? bgCommand.slice(0, 400) : prevBg?.command,
          status: bgStatus,
          startedAt: bgStartedAt,
          ...(bgCompletedAt ? { completedAt: bgCompletedAt } : {}),
          ...(bgDuration ? { durationMs: bgDuration } : {}),
          ...(bgPreview ? { preview: bgPreview } : {}),
          ...(typeof td.logUri === 'string' && td.logUri ? { outputPath: td.logUri } : prevBg?.outputPath ? { outputPath: prevBg.outputPath } : {}),
          typeName: 'run_command',
        });
      }
    } else if (toolName === 'read_file' || step.viewFile) {
      const vf = (step.viewFile as Record<string, unknown>) || {};
      filePath = String(args?.Path || vf.absolutePathUri || '');
      title = `Viewed ${basenameFromPath(decodeFileUriToPath(filePath)) || 'file'}`;
      detail = decodeFileUriToPath(filePath);
    } else if (
      toolName === 'write_file' ||
      toolName === 'edit_file' ||
      step.writeToFile ||
      step.replaceFileContent ||
      step.codeAction
    ) {
      const ca = (step.codeAction as Record<string, unknown>) || {};
      const caResult = (ca.actionResult as Record<string, unknown>) || {};
      const caEdit = (caResult.edit as Record<string, unknown>) || {};
      const caUri = typeof caEdit.absoluteUri === 'string' ? caEdit.absoluteUri : '';
      filePath = decodeFileUriToPath(String(args?.Path || args?.TargetFile || caUri || ''));
      const fname = basenameFromPath(filePath) || 'file';
      const isCreate = toolName === 'write_file' || Boolean(step.writeToFile);
      title = `${isCreate ? 'Created' : 'Edited'} ${fname}`;
      detail = filePath;

      const caDiffObj = (caEdit.diff as Record<string, unknown>) || {};
      const caUnified = (caDiffObj.unifiedDiff as Record<string, unknown>) || {};
      const caLines = Array.isArray(caUnified.lines) ? (caUnified.lines as Array<Record<string, unknown>>) : [];
      const caStats = (ca.diffStats as Record<string, unknown>) || {};

      if (filePath && stepStatus !== 'error') {
        if (!currentAssistant.fileChanges) currentAssistant.fileChanges = [];
        if (caLines.length > 0) {
          const formatted = formatAntigravityUnifiedDiff(caLines, 2800);
          stepAdded = typeof caStats.additions === 'number' ? caStats.additions : formatted.added;
          stepRemoved = typeof caStats.deletions === 'number' ? caStats.deletions : formatted.removed;
          mergeFileChange(currentAssistant.fileChanges, {
            path: filePath,
            name: fname,
            kind: isCreate && (stepRemoved || 0) === 0 ? 'create' : 'edit',
            added: stepAdded,
            removed: stepRemoved,
            diff: formatted.diff || undefined,
          });
        } else if (isCreate) {
          const contentStr = typeof args?.Content === 'string' ? args.Content : typeof args?.CodeContent === 'string' ? args.CodeContent : '';
          const stats = computeLineDiffStats('', contentStr);
          stepAdded = typeof caStats.additions === 'number' ? caStats.additions : stats.added;
          stepRemoved = typeof caStats.deletions === 'number' ? caStats.deletions : 0;
          mergeFileChange(currentAssistant.fileChanges, {
            path: filePath,
            name: fname,
            kind: 'create',
            added: stepAdded || undefined,
            removed: stepRemoved,
            diff: stats.diff || undefined,
          });
        } else if (Array.isArray(args?.Edits)) {
          let totalAdd = 0;
          let totalRem = 0;
          const diffs: string[] = [];
          for (const ed of args.Edits as Array<Record<string, unknown>>) {
            const st = computeLineDiffStats(String(ed.Target || ''), String(ed.Replacement || ''), 500);
            totalAdd += st.added;
            totalRem += st.removed;
            if (st.diff) diffs.push(st.diff);
          }
          stepAdded = typeof caStats.additions === 'number' ? caStats.additions : totalAdd;
          stepRemoved = typeof caStats.deletions === 'number' ? caStats.deletions : totalRem;
          mergeFileChange(currentAssistant.fileChanges, {
            path: filePath,
            name: fname,
            kind: 'edit',
            added: stepAdded,
            removed: stepRemoved,
            diff: diffs.join('\n---\n').slice(0, 2400) || undefined,
          });
        } else {
          const oldStr = String(args?.Target || args?.TargetContent || '');
          const newStr = String(args?.Replacement || args?.ReplacementContent || '');
          const st = computeLineDiffStats(oldStr, newStr);
          stepAdded = typeof caStats.additions === 'number' ? caStats.additions : st.added;
          stepRemoved = typeof caStats.deletions === 'number' ? caStats.deletions : st.removed;
          mergeFileChange(currentAssistant.fileChanges, {
            path: filePath,
            name: fname,
            kind: 'edit',
            added: stepAdded,
            removed: stepRemoved,
            diff: st.diff || undefined,
          });
        }
      }
    } else if (toolName === 'invoke_subagent') {
      const role = typeof args?.Role === 'string' ? args.Role : 'Subagent';
      title = `Subagent: ${role}`;
      detail = typeof args?.Prompt === 'string' ? args.Prompt.slice(0, 1200) : '';
    } else if (args && Object.keys(args).length > 0) {
      const summary = typeof args.toolSummary === 'string' ? args.toolSummary.trim() : '';
      const query =
        typeof args.query === 'string'
          ? args.query.trim()
          : typeof args.Query === 'string'
            ? args.Query.trim()
            : '';
      if (toolName === 'search_web' && query) title = `Search: ${query.slice(0, 60)}`;
      else if (summary) title = summary;
      detail = JSON.stringify(args, null, 2).slice(0, 1200);
    }

    const startedMs = parseIsoMs(String(meta.startedAt || ''), createdAt);
    const completedMs = parseIsoMs(String(meta.completedAt || ''), 0) || undefined;
    const isWaitingStep =
      rawStatus === 'CORTEX_STEP_STATUS_WAITING' ||
      ((type === 'CORTEX_STEP_TYPE_ASK_QUESTION' || toolName === 'ask_question') && stepStatus === 'running');
    if (isWaitingStep) {
      const isAsk = type === 'CORTEX_STEP_TYPE_ASK_QUESTION' || toolName === 'ask_question';
      let waitTitle = isAsk ? '需要你回答问题' : '需要你批准操作';
      let waitDetail: string | undefined;
      if (isAsk) {
        const qs = Array.isArray(args?.questions) ? (args.questions as Array<Record<string, unknown>>) : [];
        const q0 = typeof qs[0]?.question === 'string' ? qs[0].question.trim() : '';
        if (q0) {
          waitTitle = q0.slice(0, 120);
          waitDetail = q0.slice(0, 300);
        }
      } else if (title) {
        waitTitle = `需要批准: ${title.slice(0, 80)}`;
        waitDetail = detail ? detail.slice(0, 260) : undefined;
      }
      needsInput = {
        kind: isAsk ? 'question' : 'approval',
        title: waitTitle,
        detail: waitDetail,
        ts: createdAt,
      };
      if (isAsk) {
        const builtQuestion = buildAntigravityPendingQuestion(step, i, createdAt);
        if (builtQuestion) pendingQuestion = builtQuestion;
      } else {
        const approvalQuestion = buildAntigravityApprovalQuestion(step, i, createdAt);
        if (approvalQuestion) {
          pendingQuestion = approvalQuestion;
          if (approvalQuestion.approval?.preview) {
            waitDetail = [needsInput.detail, approvalQuestion.approval.preview].filter(Boolean).join(' · ').slice(0, 300);
            needsInput = { ...needsInput, detail: waitDetail };
          }
        }
      }
    }
    const execStep: ExecutionStep = {
      id: `agy-step-${i}`,
      kind: mapStepKind(type, toolName),
      title,
      detail: detail || undefined,
      output: output || undefined,
      status: stepStatus,
      startedAt: startedMs,
      completedAt: completedMs,
      durationMs: completedMs && startedMs && completedMs > startedMs ? completedMs - startedMs : undefined,
      toolName: toolName || undefined,
      filePath: filePath ? decodeFileUriToPath(filePath) : undefined,
      added: stepAdded,
      removed: stepRemoved,
    };
    currentAssistant.steps!.push(execStep);
    agySegmentsPushStep((currentAssistant.segments ||= []), execStep.id);

    if (type === 'CORTEX_STEP_TYPE_ASK_QUESTION' || toolName === 'ask_question') {
      const echoText = buildAntigravityAskEchoText(step);
      if (echoText) {
        // Answered in-turn question: keep the same turn clock but split the bubble and surface the
        // user's real persisted response as a user message (like the desktop shows).
        flushAssistant({ steerBoundary: true });
        messages.push({
          id: `agy-answer-${i}`,
          role: 'user',
          content: echoText,
          timestamp: completedMs || createdAt,
          steer: true,
        });
      }
    }
  }

  flushAssistant();
  const lastMsg = messages[messages.length - 1];
  const lastStep =
    lastMsg?.role === 'assistant'
      ? [...(lastMsg.steps || [])].reverse().find((s) => s.kind !== 'status') ||
        lastMsg.steps?.[lastMsg.steps.length - 1]
      : undefined;
  const runningLive =
    lastStep && lastStep.status === 'running' ? deriveLiveStatusFromStep(lastStep) : undefined;
  const liveStatus =
    lastMsg?.role === 'user'
      ? 'Thinking'
      : (runningLive && !/^thinking\.{0,3}$/i.test(runningLive) ? runningLive : undefined) ||
        latestFocusText ||
        runningLive ||
        deriveLiveStatusFromStep(lastStep);
  const lastTurnStartedAt =
    lastMsg?.role === 'assistant'
      ? lastMsg.turnStartedAt || lastMsg.timestamp
      : turnPromptStartMs || lastUserTimestamp || lastMsg?.timestamp;
  const latestLimitAlert = lastMsg?.role === 'assistant' ? lastMsg.limitAlert : undefined;
  return {
    messages,
    contextWindow,
    lastModelId,
    lastModelIsOrchestrator,
    seenPlanExecute,
    lastStepHadPlannerModel,
    lastPermissionPreset,
    taskPlan: latestTaskPlan,
    liveStatus,
    subagents: Array.from(subagentsById.values()),
    backgroundTasks: Array.from(backgroundTasksById.values()),
    lastTurnStartedAt,
    limitAlert: latestLimitAlert,
    needsInput,
    pendingQuestion,
  };
}

function isAntigravityTransportError(err: unknown): boolean {
  const name =
    err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const msg = err instanceof Error ? err.message : String(err || '');
  return /language server is not running|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up/i.test(msg);
}

export class AntigravityAdapter implements DesktopAdapter {
  readonly agent = 'antigravity' as const;
  private hub: HubInfo | null = null;
  private modelCache = new Map<string, ModelOption>();
  private projectCache = new Map<string, ProjectOption>();
  private lastQuotas: QuotaBucket[] = [];
  private lastModels: ModelOption[] = [];
  private lastDefaultModelId: string | undefined;
  private legacyOrchestratorPlaceholderIds = new Set<string>();
  private orchestratorRoles: OrchestratorModelRoles = { orchestrators: [], executors: [] };
  private orchestratorPlannerIds = new Set<string>();
  private orchestratorExecutorIds = new Set<string>();
  private defaultOrchestratorPlannerId: string | undefined;
  private defaultOrchestratorExecutorId: string | undefined;
  private lastGlobalPermissionPreset = 'AGENT_PERMISSION_PRESET_DEFAULT';
  private terminalSubagentCache = new Map<string, { item: SubagentItem; cachedAt: number }>();
  private recentSends = new Map<
    string,
    Array<{ text: string; ts: number; attachments?: ChatMessage['attachments'] }>
  >();
  // Language server can report RUN_STATE_IDLE for a moment right after SendUserCascadeMessage/answer.
  // Keep the session visibly running until the LS reports active/waiting or shows real assistant output.
  private pendingTurnStarts = new Map<string, { sentAt: number; until: number; turnStartedAt?: number }>();
  // Fresh-turn sends whose new user step has not been indexed by the language server yet. While active,
  // the live Worked-for anchor stays at sentAt instead of falling back to the previous turn's steps.
  private freshTurnStarts = new Map<string, { sentAt: number; indexedSince?: number; until: number }>();
  private turnStartedAtCache = new Map<string, number>();
  private recentSteers = new Map<string, Array<{ text: string; ts: number }>>();
  private localReadAt = new Map<string, number>();
  private cascadeSummariesCache: { fetchedAt: number; data: Record<string, Record<string, unknown>> } | null = null;
  private editRevertIdleWaitMs = 4000;
  private cascadeSummariesInFlight: Promise<Record<string, Record<string, unknown>>> | null = null;
  private cascadeStepsCache = new Map<
    string,
    { sig: string; at: number; steps: Array<Record<string, unknown>> }
  >();
  private lastProjectsLoadedAt = 0;
  private events: AdapterEvents | null = null;

  async start(events: AdapterEvents): Promise<void> {
    this.events = events;
    await this.discoverHub();
  }

  async stop(): Promise<void> {
    this.events = null;
    this.pendingTurnStarts.clear();
    this.freshTurnStarts.clear();
    this.turnStartedAtCache.clear();
  }

  private getRecentSteerMarks(nativeId: string): Array<{ text: string; ts: number }> {
    const now = Date.now();
    const list = (this.recentSteers.get(nativeId) || []).filter((m) => now - m.ts < 15 * 60_000);
    if (list.length > 0) this.recentSteers.set(nativeId, list);
    else this.recentSteers.delete(nativeId);
    return list;
  }

  private markTurnPendingStart(
    nativeId: string,
    sentAt = Date.now(),
    ttlMs = 12_000,
    turnStartedAt?: number
  ): void {
    if (this.pendingTurnStarts.size > 200) {
      const now = Date.now();
      for (const [id, entry] of this.pendingTurnStarts.entries()) {
        if (now > entry.until) this.pendingTurnStarts.delete(id);
      }
    }
    const prev = this.pendingTurnStarts.get(nativeId);
    this.pendingTurnStarts.set(nativeId, {
      sentAt: prev ? Math.min(prev.sentAt, sentAt) : sentAt,
      until: Math.max(prev?.until ?? 0, sentAt + ttlMs),
      turnStartedAt,
    });
  }

  private resolvePendingTurnListStatus(
    nativeId: string,
    status: RunStatus,
    lastModified: unknown,
    now = Date.now()
  ): { status: RunStatus; pendingStartedAt?: number } {
    const pending = this.pendingTurnStarts.get(nativeId);
    if (!pending) return { status };
    if (now > pending.until) {
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    if (status === 'running' || status === 'cancelling') {
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    if (status !== 'idle') return { status };
    const lastModifiedMs = parseIsoMs(String(lastModified || ''), 0);
    if (lastModifiedMs > pending.sentAt) {
      // LS has already processed the send (idle now means it finished/rejected very quickly).
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    return { status: 'running', pendingStartedAt: pending.sentAt };
  }

  private resolvePendingTurnDetailStatus(
    nativeId: string,
    status: RunStatus,
    messages: ChatMessage[],
    now = Date.now()
  ): { status: RunStatus; pendingStartedAt?: number; turnStartedAt?: number } {
    const pending = this.pendingTurnStarts.get(nativeId);
    if (!pending) return { status };
    if (now > pending.until) {
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    if (status === 'running' || status === 'cancelling') {
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    if (status !== 'idle') return { status };
    const hasAssistantProgress = messages.some(
      (m) =>
        m.role === 'assistant' &&
        m.timestamp >= pending.sentAt &&
        (m.content.trim().length > 0 || (m.steps?.length ?? 0) > 0)
    );
    if (hasAssistantProgress) {
      this.pendingTurnStarts.delete(nativeId);
      return { status };
    }
    return { status: 'running', pendingStartedAt: pending.sentAt, turnStartedAt: pending.turnStartedAt };
  }

  private async discoverHub(): Promise<HubInfo | null> {
    // 1. Prefer still-alive cached hub
    if (this.hub && isPidAlive(this.hub.pid)) {
      return this.hub;
    }

    const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    if (!fs.existsSync(daemonDir)) {
      this.hub = null;
      return null;
    }

    let hubFiles: string[] = [];
    try {
      hubFiles = fs.readdirSync(daemonDir).filter((f) => /^hub_\d+\.json$/.test(f));
    } catch {
      this.hub = null;
      return null;
    }
    const candidates = hubFiles
      .flatMap((f) => {
        const full = path.join(daemonDir, f);
        try {
          return [{ full, mtime: fs.statSync(full).mtimeMs }];
        } catch {
          // File vanished (desktop exited) or is unreadable: skip instead of failing every RPC.
          return [];
        }
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const c of candidates) {
      try {
        const raw = JSON.parse(fs.readFileSync(c.full, 'utf8'));
        const pid = Number(raw.pid);
        const httpPort = Number(raw.httpPort);
        const csrfToken = String(raw.csrfToken || '');
        if (!httpPort || !csrfToken) continue;
        if (!isPidAlive(pid)) continue;
        // Quick reachability check
        const ok = await this.probePort(httpPort, csrfToken);
        if (ok) {
          this.hub = { pid, httpPort, csrfToken };
          return this.hub;
        }
      } catch {
        // skip invalid file
      }
    }

    this.hub = null;
    return null;
  }

  private async probePort(port: number, csrfToken: string): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify({ pageSize: 1 }),
        signal: AbortSignal.timeout(2500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async rpc<T = Record<string, unknown>>(
    service: string,
    method: string,
    body: unknown = {},
    opts?: { timeoutMs?: number }
  ): Promise<T> {
    const hub = await this.discoverHub();
    if (!hub) {
      throw new Error('Antigravity Desktop language server is not running');
    }
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${hub.httpPort}/${service}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': hub.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 15000),
      });
    } catch (err) {
      // Invalidate stale cached hub so next call re-discovers restarted language_server immediately.
      // Keep cascadeSummariesCache: callers fall back to the last known summaries instead of empty data.
      this.hub = null;
      throw err;
    }
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) this.hub = null;
      throw new Error(`Antigravity RPC ${method} failed (${res.status}): ${text.slice(0, 260)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private async getCascadeSummaries(maxAgeMs = 2500): Promise<Record<string, Record<string, unknown>>> {
    if (this.cascadeSummariesCache && Date.now() - this.cascadeSummariesCache.fetchedAt < maxAgeMs) {
      return this.cascadeSummariesCache.data;
    }
    if (this.cascadeSummariesInFlight) return this.cascadeSummariesInFlight;
    const run = (async () => {
      try {
        const res = await this.rpc<{ trajectorySummaries?: Record<string, Record<string, unknown>> }>(
          'exa.language_server_pb.LanguageServerService',
          'GetAllCascadeTrajectories',
          {}
        );
        const data = res.trajectorySummaries || {};
        this.cascadeSummariesCache = { fetchedAt: Date.now(), data };
        return data;
      } catch (err) {
        // A transient GetAllCascadeTrajectories failure must not masquerade as empty summaries
        // (it used to drop updatedAt/unread/pinned/projectPath for every Antigravity session).
        if (this.cascadeSummariesCache) return this.cascadeSummariesCache.data;
        throw err;
      }
    })();
    this.cascadeSummariesInFlight = run;
    try {
      return await run;
    } finally {
      if (this.cascadeSummariesInFlight === run) this.cascadeSummariesInFlight = null;
    }
  }

  private invalidateCascadeSteps(nativeId: string): void {
    this.cascadeStepsCache.delete(nativeId);
  }

  private cascadeStepsSignature(traj: Record<string, unknown> | undefined): string {
    if (!traj) return '';
    return `${String(traj.lastModifiedTime || '')}|${String(traj.stepCount ?? '')}|${String(traj.status || '')}`;
  }

  private async getCascadeSteps(
    nativeId: string,
    opts?: { sig?: string; maxAgeMs?: number }
  ): Promise<Array<Record<string, unknown>>> {
    const sig = opts?.sig || '';
    const nowMs = Date.now();
    const cached = this.cascadeStepsCache.get(nativeId);
    // The signature (lastModifiedTime|stepCount|status) is the freshness signal: when it still matches,
    // refetching every idle 4s poll was pure duplicate work. Keep a 30s ceiling when a signature is present,
    // but an explicit maxAgeMs: 0 (editMessage) must bypass the cache completely.
    const maxAge = !sig
      ? opts?.maxAgeMs ?? 1200
      : opts?.maxAgeMs === 0
        ? 0
        : Math.max(opts?.maxAgeMs ?? 1200, 30_000);
    if (cached && sig && cached.sig === sig && nowMs - cached.at < maxAge) {
      return cached.steps;
    }
    const stepsRes = await this.rpc<{ steps?: Array<Record<string, unknown>> }>(
      'exa.language_server_pb.LanguageServerService',
      'GetCascadeTrajectorySteps',
      { cascadeId: nativeId },
      { timeoutMs: 25_000 }
    );
    const steps = Array.isArray(stepsRes.steps) ? stepsRes.steps : [];
    if (sig) {
      this.cascadeStepsCache.set(nativeId, { sig, at: Date.now(), steps });
      if (this.cascadeStepsCache.size > 30) {
        const oldest = this.cascadeStepsCache.keys().next().value;
        if (oldest !== undefined) this.cascadeStepsCache.delete(oldest);
      }
    }
    return steps;
  }

  private readRecentModelFromState(): string | undefined {
    try {
      const pbtxt = path.join(os.homedir(), '.gemini', 'antigravity', 'antigravity_state.pbtxt');
      if (!fs.existsSync(pbtxt)) return undefined;
      const content = fs.readFileSync(pbtxt, 'utf8');
      const m = content.match(/last_selected_agent_model:\s*([A-Z0-9_]+)/);
      return m ? m[1] : undefined;
    } catch {
      return undefined;
    }
  }

  private resolveCanonicalModelId(rawModelId?: string): string | undefined {
    if (!rawModelId) return undefined;
    if (isOrchestratorCompositeId(rawModelId)) return rawModelId;
    if (this.legacyOrchestratorPlaceholderIds.has(rawModelId) && this.orchestratorPlannerIds.size > 0) {
      const userSettings = readAntigravityUserSettings();
      const planner =
        userSettings.orchestratorModel && this.orchestratorPlannerIds.has(userSettings.orchestratorModel)
          ? userSettings.orchestratorModel
          : this.defaultOrchestratorPlannerId;
      return planner ? `${ORCHESTRATOR_MODEL_PREFIX}${planner}` : rawModelId;
    }
    return rawModelId;
  }

  private resolveModelForSend(rawModelId?: string): {
    isOrchestrator: boolean;
    planModel?: string;
    executionModel?: string;
  } {
    if (isOrchestratorCompositeId(rawModelId)) {
      const planModel = parseOrchestratorPlannerModelId(rawModelId);
      const userSettings = readAntigravityUserSettings();
      const rawExec =
        userSettings.orchestratorExecutorModel &&
        (this.orchestratorExecutorIds.size === 0 ||
          this.orchestratorExecutorIds.has(userSettings.orchestratorExecutorModel))
          ? userSettings.orchestratorExecutorModel
          : this.defaultOrchestratorExecutorId;
      const executionModel = rawExec && rawExec !== planModel ? rawExec : undefined;
      return { isOrchestrator: true, planModel, executionModel };
    }
    if (rawModelId && this.legacyOrchestratorPlaceholderIds.has(rawModelId) && this.orchestratorPlannerIds.size > 0) {
      return this.resolveModelForSend(this.resolveCanonicalModelId(rawModelId));
    }
    return { isOrchestrator: false, planModel: rawModelId };
  }

  private async loadModelsAndQuotas(): Promise<{
    models: ModelOption[];
    defaultModelId?: string;
    quotas: QuotaBucket[];
  }> {
    const [cfgRes, availRes, quotaRes, mendelRes] = await Promise.allSettled([
      this.rpc<{
        clientModelConfigs?: Array<Record<string, unknown>>;
        defaultOverrideModelConfig?: { modelOrAlias?: { model?: string } };
      }>('exa.language_server_pb.LanguageServerService', 'GetCascadeModelConfigData', {}),
      this.rpc<{ response?: { models?: Record<string, Record<string, unknown>> } }>(
        'exa.language_server_pb.LanguageServerService',
        'GetAvailableModels',
        {}
      ),
      this.rpc<{
        response?: {
          groups?: Array<{
            displayName?: string;
            buckets?: Array<Record<string, unknown>>;
          }>;
        };
      }>('exa.language_server_pb.LanguageServerService', 'RetrieveUserQuotaSummary', {}),
      this.rpc<Record<string, unknown>>(
        'exa.language_server_pb.LanguageServerService',
        'GetMendelFlags',
        {},
        { timeoutMs: 4000 }
      ),
    ]);

    const maxTokensByModelId = new Map<string, number>();
    if (availRes.status === 'fulfilled' && availRes.value?.response?.models) {
      for (const info of Object.values(availRes.value.response.models)) {
        const mId = String(info.model || '');
        const maxT = Number(info.maxTokens || 0);
        if (mId && maxT > 0) maxTokensByModelId.set(mId, maxT);
      }
    }

    if (mendelRes.status === 'fulfilled') {
      const parsedRoles = parseOrchestratorModelRoles(mendelRes.value);
      if (parsedRoles.orchestrators.length > 0 || parsedRoles.executors.length > 0) {
        this.orchestratorRoles = parsedRoles;
      }
    }

    const rawEntries: Array<{ modelId: string; isLegacyOrchestrator: boolean; option: ModelOption }> = [];
    const nextLegacyIds = new Set<string>();
    let firstOrchIndex = -1;
    let firstOrchMeta: { tag?: string; description?: string } = {};
    let defaultModelId: string | undefined;
    if (cfgRes.status === 'fulfilled') {
      defaultModelId = cfgRes.value.defaultOverrideModelConfig?.modelOrAlias?.model;
      for (const item of cfgRes.value.clientModelConfigs || []) {
        const id = String((item.modelOrAlias as Record<string, unknown> | undefined)?.model || '');
        const modelIdStr = typeof item.modelId === 'string' ? item.modelId : '';
        const rawLabel = String(item.label || id);
        if (!id) continue;
        const parsed = parseModelLabel(rawLabel);
        const qi = (item.quotaInfo as Record<string, unknown>) || {};
        const provider = rawLabel.toLowerCase().includes('claude') ? 'anthropic' : 'google';
        const isLegacyOrchestrator = isLegacyOrchestratorModelConfig(modelIdStr, rawLabel);
        const opt: ModelOption = {
          id,
          label: parsed.label,
          shortLabel: rawLabel,
          tier: parsed.tier,
          tag: typeof item.tagTitle === 'string' && item.tagTitle ? item.tagTitle : undefined,
          description: typeof item.tagDescription === 'string' ? item.tagDescription : undefined,
          provider,
          supportsImages: Boolean(item.supportsImages),
          maxContextTokens: maxTokensByModelId.get(id) || 1_000_000,
          isDefault: id === defaultModelId,
          remainingFraction: typeof qi.remainingFraction === 'number' ? qi.remainingFraction : undefined,
          resetTime: typeof qi.resetTime === 'string' ? qi.resetTime : undefined,
        };
        if (isLegacyOrchestrator) {
          nextLegacyIds.add(id);
          if (firstOrchIndex < 0) {
            firstOrchIndex = rawEntries.length;
            firstOrchMeta = { tag: opt.tag, description: opt.description };
          }
        }
        rawEntries.push({ modelId: modelIdStr, isLegacyOrchestrator, option: opt });
        this.modelCache.set(id, opt);
      }
    }

    const quotas: QuotaBucket[] = [];
    if (quotaRes.status === 'fulfilled' && quotaRes.value?.response?.groups) {
      for (const grp of quotaRes.value.response.groups) {
        const groupName = String(grp.displayName || 'Models');
        for (const b of grp.buckets || []) {
          const frac = Number(b.remainingFraction);
          if (!Number.isFinite(frac)) continue;
          const window = String(b.window || '');
          quotas.push({
            id: `antigravity:${String(b.bucketId || window)}`,
            group: groupName,
            label: window === 'weekly' ? 'Weekly limit' : window === '5h' ? '5h limit' : String(b.displayName || window),
            window,
            remainingFraction: Math.max(0, Math.min(1, frac)),
            resetTime: typeof b.resetTime === 'string' ? b.resetTime : undefined,
            description: typeof b.description === 'string' ? b.description : undefined,
          });
        }
      }
    }

    // Per-model `quotaInfo` from GetCascadeModelConfigData is unreliable for third-party (Claude/GPT) models
    // (stays at 100%). The quota summary buckets are the source of truth: a model's remaining share is the
    // tightest bucket (5h / weekly) of the quota group it belongs to.
    for (const { option: m } of rawEntries) {
      const is3p = /claude|gpt|openai/i.test(m.shortLabel || m.label);
      const groupRe = is3p ? /claude|gpt|openai/i : /gemini/i;
      const buckets = quotas.filter((q) => groupRe.test(q.group));
      if (buckets.length === 0) continue;
      const tightest = buckets.reduce((a, b) => (b.remainingFraction < a.remainingFraction ? b : a));
      m.remainingFraction = tightest.remainingFraction;
      m.resetTime = tightest.resetTime || m.resetTime;
    }

    this.legacyOrchestratorPlaceholderIds = nextLegacyIds;
    const expandedOrch =
      firstOrchIndex >= 0 && this.orchestratorRoles.orchestrators.length > 0
        ? buildOrchestratorModelOptions(
            rawEntries.filter((e) => !e.isLegacyOrchestrator),
            this.orchestratorRoles,
            firstOrchMeta
          )
        : [];

    const models: ModelOption[] = [];
    if (expandedOrch.length > 0) {
      const plannerSet = new Set<string>();
      for (const opt of expandedOrch) {
        const inner = parseOrchestratorPlannerModelId(opt.id);
        if (inner) plannerSet.add(inner);
        this.modelCache.set(opt.id, opt);
      }
      const allowedExec = new Set(this.orchestratorRoles.executors);
      const execCandidates = rawEntries
        .filter((e) => !e.isLegacyOrchestrator && e.modelId && allowedExec.has(stripThinkingSuffix(e.modelId)))
        .map((e) => ({ id: e.option.id, modelId: e.modelId, tier: e.option.tier }));
      const plannerCandidates = rawEntries
        .filter((e) => !e.isLegacyOrchestrator && plannerSet.has(e.option.id))
        .map((e) => ({ id: e.option.id, modelId: e.modelId, tier: e.option.tier }));
      this.orchestratorPlannerIds = plannerSet;
      this.orchestratorExecutorIds = new Set(execCandidates.map((c) => c.id));
      this.defaultOrchestratorPlannerId = pickDefaultModelForRoles(
        plannerCandidates,
        this.orchestratorRoles.orchestrators
      );
      this.defaultOrchestratorExecutorId = pickDefaultModelForRoles(
        execCandidates,
        this.orchestratorRoles.executors
      );

      let inserted = false;
      for (const entry of rawEntries) {
        if (entry.isLegacyOrchestrator) {
          if (!inserted) {
            models.push(...expandedOrch);
            inserted = true;
          }
          continue;
        }
        models.push(entry.option);
      }
      const canonicalDefault = this.resolveCanonicalModelId(defaultModelId);
      if (canonicalDefault && canonicalDefault !== defaultModelId) {
        defaultModelId = canonicalDefault;
        for (const m of models) m.isDefault = m.id === defaultModelId;
      }
    } else {
      this.orchestratorPlannerIds = new Set();
      this.orchestratorExecutorIds = new Set();
      this.defaultOrchestratorPlannerId = undefined;
      this.defaultOrchestratorExecutorId = undefined;
      for (const entry of rawEntries) models.push(entry.option);
    }

    this.lastQuotas = quotas;
    this.lastModels = models;
    this.lastDefaultModelId = defaultModelId;
    return { models, defaultModelId, quotas };
  }

  private async loadProjects(force = false): Promise<ProjectOption[]> {
    if (!force && this.projectCache.size > 0 && Date.now() - this.lastProjectsLoadedAt < 60_000) {
      return Array.from(this.projectCache.values());
    }
    const lp = await this.rpc<{ projectIds?: string[] }>('exa.language_server_pb.LanguageServerService', 'ListProjects', {});
    const ids = lp.projectIds || [];
    const results = await Promise.allSettled(
      ids.map((id) =>
        this.rpc<{ project?: Record<string, unknown> }>('exa.language_server_pb.LanguageServerService', 'ReadProject', { id })
      )
    );
    const projects: ProjectOption[] = [];
    const seenIds = new Set<string>();
    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value?.project) continue;
      const proj = r.value.project;
      const id = String(proj.id || '');
      const name = String(proj.name || id);
      if (!id || proj.sidecar || id === 'default-cli-project') continue;
      const pr = (proj.projectResources as Record<string, unknown>) || {};
      const resources = Array.isArray(pr.resources) ? (pr.resources as Array<Record<string, unknown>>) : [];
      let uri = '';
      let branch = '';
      for (const res of resources) {
        if (typeof res.folderUri === 'string' && res.folderUri) {
          uri = res.folderUri;
          break;
        }
        const gf = res.gitFolder as Record<string, unknown> | undefined;
        if (gf && typeof gf.folderUri === 'string') {
          uri = gf.folderUri;
          branch = typeof gf.defaultBranch === 'string' ? gf.defaultBranch : '';
          break;
        }
      }
      const fsPath = decodeFileUriToPath(uri);
      const opt: ProjectOption = {
        id,
        agent: 'antigravity',
        name: name === 'Outside of Project' ? '无项目' : name,
        path: fsPath,
        uri: uri || undefined,
        branch: branch || undefined,
      };
      projects.push(opt);
      this.projectCache.set(id, opt);
      seenIds.add(id);
    }
    // Keep the previous entry for any project whose single ReadProject call failed transiently;
    // only drop projects the language server no longer lists.
    const idSet = new Set(ids);
    for (const id of ids) {
      if (seenIds.has(id)) continue;
      const existing = this.projectCache.get(id);
      if (existing) projects.push(existing);
    }
    for (const cachedId of Array.from(this.projectCache.keys())) {
      if (!idSet.has(cachedId)) this.projectCache.delete(cachedId);
    }
    this.lastProjectsLoadedAt = Date.now();
    return projects;
  }

  async getDefaultProjectRoot(): Promise<string | undefined> {
    return getDefaultProjectsRoot();
  }

  async createProject(payload: { folderPath?: string; name?: string }): Promise<ProjectOption> {
    let folderPath: string;
    let createdDir: string | null = null;
    if (payload.folderPath) {
      folderPath = normalizeExistingFolderPath(payload.folderPath);
      const existing = (await this.loadProjects()).find(
        (p) => p.path && path.resolve(p.path).toLowerCase() === folderPath.toLowerCase()
      );
      if (existing) return existing;
    } else {
      const hub = await this.discoverHub();
      if (!hub) throw new Error('桌面端未运行（未找到活跃 language_server）');
      const root = (await this.getDefaultProjectRoot()) || getDefaultProjectsRoot();
      folderPath = ensureNewProjectDir(root, payload.name || '');
      createdDir = folderPath;
    }
    const name = payload.name?.trim().slice(0, 120) || basenameFromPath(folderPath) || folderPath;
    const id = crypto.randomUUID();
    const uri = pathToFileURL(folderPath).href;
    try {
      await this.rpc('exa.language_server_pb.LanguageServerService', 'CreateProject', {
        project: {
          id,
          name,
          projectResources: { resources: [{ folderUri: uri }] },
          permissionGrants: { v2Migrated: true },
          settings: {},
        },
        backend: 'BACKEND_TYPE_LOCAL',
      });
    } catch (err) {
      removeCreatedProjectDir(createdDir);
      throw err;
    }
    this.projectCache.clear();
    this.lastProjectsLoadedAt = 0;
    const fresh = await this.loadProjects(true).catch(() => [] as ProjectOption[]);
    this.events?.onSnapshotDirty();
    return fresh.find((p) => p.id === id) || { id, agent: 'antigravity', name, path: folderPath, uri };
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const hub = await this.discoverHub();
    if (!hub) {
      return {
        agent: 'antigravity',
        displayName: 'Antigravity',
        available: false,
        statusDetail: '桌面端未运行（未找到活跃 language_server）',
        canCreateSession: false,
        canSendMessage: false,
        canSwitchModel: false,
        canCancelTurn: false,
        canAttachImages: false,
        canPinSession: false,
        models: [],
        projects: [],
        quotas: [],
      };
    }

    const [{ models, defaultModelId, quotas }, projects, defaultProjectRoot, latestConv, permRes] = await Promise.all([
      this.loadModelsAndQuotas().catch(() => ({
        models: this.lastModels,
        defaultModelId: this.lastDefaultModelId,
        quotas: this.lastQuotas,
      })),
      this.loadProjects().catch(() => Array.from(this.projectCache.values())),
      this.getDefaultProjectRoot().catch(() => undefined),
      this.rpc<{ conversations?: Array<Record<string, unknown>> }>('product.v1.ConversationService', 'ListConversations', {
        pageSize: 5,
        includeArchived: false,
      }).catch(() => ({ conversations: [] as Array<Record<string, unknown>> })),
      this.rpc<{ globalPreset?: string }>('exa.language_server_pb.LanguageServerService', 'GetPermissionSettings', {}).catch(
        () => ({} as { globalPreset?: string })
      ),
    ]);
    const liveGlobalPreset = normalizeAgyPermissionPreset(permRes.globalPreset) || this.lastGlobalPermissionPreset;
    this.lastGlobalPermissionPreset = liveGlobalPreset;
    const recentModelId =
      this.resolveCanonicalModelId(this.readRecentModelFromState()) ||
      this.resolveCanonicalModelId(defaultModelId) ||
      models[0]?.id;
    let recentProjectId = projects[0]?.id;
    for (const c of latestConv.conversations || []) {
      const pid = String((c.metadata as Record<string, unknown> | undefined)?.projectId || '');
      if (pid && projects.some((p) => p.id === pid)) {
        recentProjectId = pid;
        break;
      }
    }

    return {
      agent: 'antigravity',
      displayName: 'Antigravity',
      available: true,
      statusDetail: `已连接本机 Antigravity (port ${hub.httpPort})`,
      canCreateSession: true,
      canSendMessage: true,
      canSwitchModel: true,
      canSwitchPermissionMode: true,
      canCancelTurn: true,
      canAttachImages: true,
      canPinSession: true,
      models,
      defaultModelId,
      recentModelId,
      permissionModes: ANTIGRAVITY_PERMISSION_MODES,
      defaultPermissionModeId: liveGlobalPreset,
      currentPermissionModeId: liveGlobalPreset,
      projects,
      recentProjectId,
      defaultProjectRoot,
      quotas,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const hub = await this.discoverHub();
    if (!hub) return [];

    if (this.projectCache.size === 0) {
      await this.loadProjects().catch(() => {});
    }

    // Fetch ListConversations page 1 AND GetAllCascadeTrajectories in parallel (~2x faster Home refresh!)
    const [firstPage, summaries] = await Promise.all([
      this.rpc<{ conversations?: Array<Record<string, unknown>>; nextPageToken?: string }>(
        'product.v1.ConversationService',
        'ListConversations',
        { pageSize: 100, includeArchived: false }
      ),
      this.getCascadeSummaries(0).catch(() => ({} as Record<string, Record<string, unknown>>)),
    ]);

    const convs: Array<Record<string, unknown>> = Array.isArray(firstPage.conversations)
      ? [...firstPage.conversations]
      : [];
    let pageToken = firstPage.nextPageToken || '';
    for (let page = 1; page < 5 && pageToken; page++) {
      const resp = await this.rpc<{ conversations?: Array<Record<string, unknown>>; nextPageToken?: string }>(
        'product.v1.ConversationService',
        'ListConversations',
        { pageSize: 100, includeArchived: false, pageToken }
      );
      if (Array.isArray(resp.conversations)) {
        convs.push(...resp.conversations);
      }
      pageToken = resp.nextPageToken || '';
    }

    const out: SessionSummary[] = [];
    const runningSubagentParents = new Set<string>();
    for (const c of convs) {
      const cm = (c.metadata as Record<string, unknown>) || {};
      const parentId = typeof cm.parentConversationId === 'string' ? cm.parentConversationId : '';
      if (!parentId) continue;
      const cState = (c.state as Record<string, unknown>) || {};
      const subRunState = String(cState.runState || '').toUpperCase();
      if (/RUNNING|GENERATING|BUSY|WAITING|PENDING/.test(subRunState)) runningSubagentParents.add(parentId);
    }
    // `ListConversations` omits child subagent conversations (`withParent: 0` on current desktop builds);
    // `GetAllCascadeTrajectories` carries active/recent subagents AND the LS's own hasRunningSubagents/backgroundTaskCount.
    for (const [trajId, trajSummary] of Object.entries(summaries)) {
      if (!trajSummary || typeof trajSummary !== 'object') continue;
      if (trajSummary.hasRunningSubagents === true || Number(trajSummary.backgroundTaskCount || 0) > 0) {
        runningSubagentParents.add(trajId);
      }
      const trajMeta = (trajSummary.trajectoryMetadata as Record<string, unknown>) || {};
      const parentId = typeof trajMeta.parentConversationId === 'string' ? trajMeta.parentConversationId : '';
      const rootId = typeof trajMeta.rootConversationId === 'string' ? trajMeta.rootConversationId : '';
      if ((parentId || rootId) && isAntigravityTrajectoryActive(trajSummary)) {
        if (parentId) runningSubagentParents.add(parentId);
        if (rootId) runningSubagentParents.add(rootId);
      }
    }
    for (const c of convs) {
      const id = String(c.id || '');
      if (!id) continue;
      const meta = (c.metadata as Record<string, unknown>) || {};
      if (meta.parentConversationId) continue; // skip subagents
      const ann = (c.annotations as Record<string, unknown>) || {};
      const state = (c.state as Record<string, unknown>) || {};
      const traj = summaries[id] || {};
      const trajAnn =
        traj.annotations && typeof traj.annotations === 'object'
          ? (traj.annotations as Record<string, unknown>)
          : undefined;
      // ListConversations(includeArchived:false) should already exclude archived conversations; guard
      // explicitly so an archived one can never flash back into Home before the LS filter catches up.
      if (ann.archived === true || trajAnn?.archived === true) continue;

      const projectId = typeof meta.projectId === 'string' ? meta.projectId : undefined;
      let proj = projectId ? this.projectCache.get(projectId) : undefined;
      let projectPath = proj?.path || '';
      if (!projectPath && Array.isArray(traj.workspaces) && traj.workspaces.length > 0) {
        const ws0 = traj.workspaces[0] as Record<string, unknown>;
        projectPath = decodeFileUriToPath(String(ws0.workspaceFolderAbsoluteUri || ''));
      }
      const projectName = proj?.name || basenameFromPath(projectPath) || undefined;

      const rawTitle = resolveAntigravityTitle(ann.title || trajAnn?.title, state.summary);
      const rawPreview = String(state.summary || traj.summary || '').trim();
      const runState = `${String(state.runState || '')} ${String(traj.status || '')}`.toUpperCase();
      let status: RunStatus = 'idle';
      let needsInput: NeedsInputInfo | undefined;
      if (runState.includes('CANCELLING') || runState.includes('CANCELING')) status = 'cancelling';
      else if (runState.includes('WAITING')) {
        status = 'waiting';
        needsInput = {
          kind: 'approval',
          title: '需要你的输入或批准',
          ts: parseIsoMs(String(state.updateTime || traj.lastModifiedTime || ''), Date.now()),
        };
      } else if (runState.includes('RUNNING') || runState.includes('GENERATING') || runState.includes('BUSY')) {
        status = 'running';
      }
      const hasRunningSubagents =
        runningSubagentParents.has(id) ||
        traj.hasRunningSubagents === true ||
        Number(traj.backgroundTaskCount || 0) > 0;
      if (status === 'idle' && hasRunningSubagents) status = 'running';
      const pendingTurn = this.resolvePendingTurnListStatus(id, status, traj.lastModifiedTime);
      status = pendingTurn.status;

      const createdAt = parseIsoMs(String(meta.createTime || traj.createdTime || ''), Date.now());
      // Sort by the user's last sent message time (never jump running/active conversations up on assistant output!)
      let updatedAt = parseIsoMs(
        String(traj.lastUserInputTime || meta.createTime || traj.createdTime || state.updateTime || traj.lastModifiedTime || ''),
        createdAt
      );
      if (pendingTurn.pendingStartedAt) {
        updatedAt = Math.max(updatedAt, pendingTurn.pendingStartedAt);
      }
      const lastViewedAt =
        parseIsoMs(String(trajAnn?.lastUserViewTime || ann.lastUserViewTime || ''), 0) || undefined;
      const unread = antigravityUnreadFromAnnotations(trajAnn, traj.lastModifiedTime, {
        localReadAt: this.localReadAt.get(id),
      });
      const convPerm =
        normalizeAgyPermissionPreset(trajAnn?.permissionPreset) ||
        normalizeAgyPermissionPreset(ann.permissionPreset) ||
        this.lastGlobalPermissionPreset;

      out.push({
        id: `antigravity:${id}`,
        agent: 'antigravity',
        nativeId: id,
        title: rawTitle,
        preview: rawPreview.slice(0, 160),
        projectId,
        projectName,
        projectPath: projectPath || undefined,
        permissionModeId: convPerm,
        permissionModeLabel: agyPermissionLabel(convPerm),
        status,
        ...(hasRunningSubagents ? { hasRunningSubagents: true } : {}),
        needsInput,
        ...(unread !== undefined ? { unread } : {}),
        lastViewedAt,
        pinned: Boolean(ann.pinned ?? trajAnn?.pinned),
        archived: Boolean(ann.archived),
        createdAt,
        updatedAt,
        messageCount: typeof traj.stepCount === 'number' ? traj.stepCount : undefined,
        isLiveDesktop: true,
      });
    }

    const waitingSessions = out.filter((s) => s.status === 'waiting' && !s.pendingQuestion);
    if (waitingSessions.length > 0) {
      await mapWithConcurrency(waitingSessions, 5, async (s) => {
        try {
          const stepsRes = await this.getCascadeSteps(s.nativeId, {
            sig: this.cascadeStepsSignature(summaries[s.nativeId]),
            maxAgeMs: 1200,
          });
          const steps = Array.isArray(stepsRes) ? stepsRes : [];
          for (let i = steps.length - 1; i >= 0; i--) {
            const st = steps[i] || {};
            const rawSt = String(st.status || '');
            if (
              rawSt !== 'CORTEX_STEP_STATUS_WAITING' &&
              rawSt !== 'CORTEX_STEP_STATUS_RUNNING' &&
              rawSt !== 'CORTEX_STEP_STATUS_PENDING'
            ) {
              continue;
            }
            // Match parseAntigravitySteps(): question timestamp comes from the step's own createdAt,
            // not the session's last-user time, so list/detail summaries stay identical.
            const stMeta = (st.metadata as Record<string, unknown>) || {};
            const stepTs = parseIsoMs(
              String(stMeta.createdAt || stMeta.completedAt || ''),
              parseIsoMs(String(summaries[s.nativeId]?.lastModifiedTime || ''), 0)
            );
            const askPq = buildAntigravityPendingQuestion(st, i, stepTs);
            if (askPq) {
              s.pendingQuestion = askPq;
              s.needsInput = { kind: 'question', title: askPq.title, ts: askPq.ts };
              break;
            }
            const approvalPq = buildAntigravityApprovalQuestion(st, i, stepTs);
            if (approvalPq) {
              s.pendingQuestion = approvalPq;
              s.needsInput = {
                kind: 'approval',
                title: approvalPq.title,
                detail: approvalPq.approval?.preview || approvalPq.approval?.reason,
                ts: approvalPq.ts,
              };
              break;
            }
          }
        } catch {
          // keep generic waiting state when steps cannot be fetched
        }
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getSessionDetail(nativeId: string, opts?: GetSessionDetailOptions): Promise<SessionDetail> {
    if (this.modelCache.size === 0) {
      await this.loadModelsAndQuotas().catch(() => {});
    }
    if (this.projectCache.size === 0) {
      await this.loadProjects().catch(() => {});
    }

    const pendingFreshEntry = this.freshTurnStarts.get(nativeId);
    const freshTurn = pendingFreshEntry && Date.now() <= pendingFreshEntry.until ? pendingFreshEntry : undefined;
    if (pendingFreshEntry && !freshTurn) this.freshTurnStarts.delete(nativeId);
    const summaries = await this.getCascadeSummaries(freshTurn ? 0 : 1000).catch(
      () => ({} as Record<string, Record<string, unknown>>)
    );
    const stepsSig = this.cascadeStepsSignature(summaries[nativeId]);
    const [convRes, stepsRes] = await Promise.all([
      this.rpc<Record<string, unknown>>('product.v1.ConversationService', 'GetConversation', {
        conversationId: nativeId,
      }).catch(() => ({} as Record<string, unknown>)),
      // While a fresh turn is still being indexed, the summary signature can stay unchanged for up to 30s and
      // serve the previous turn's cached steps; bypass the cache until the new user step lands.
      this.getCascadeSteps(nativeId, freshTurn ? { maxAgeMs: 0 } : { sig: stepsSig, maxAgeMs: 1200 }),
    ]);

    const allSteps = Array.isArray(stepsRes) ? stepsRes : [];
    const fallback5hReset =
      this.lastQuotas.find((q) => q.window === '5h' && q.resetTime)?.resetTime ||
      this.lastQuotas.find((q) => q.resetTime)?.resetTime;
    const parentConversationId =
      typeof (convRes.metadata as Record<string, unknown> | undefined)?.parentConversationId === 'string' &&
      String((convRes.metadata as Record<string, unknown>).parentConversationId).trim()
        ? String((convRes.metadata as Record<string, unknown>).parentConversationId).trim()
        : undefined;
    const {
      messages: fullMessages,
      contextWindow,
      lastModelId,
      lastModelIsOrchestrator,
      seenPlanExecute,
      lastPermissionPreset,
      taskPlan,
      liveStatus,
      subagents: rawSubagents,
      backgroundTasks,
      lastTurnStartedAt,
      limitAlert,
      needsInput: parsedNeedsInput,
      pendingQuestion: parsedPendingQuestion,
    } = parseAntigravitySteps(allSteps, this.modelCache, {
      nativeId,
      parentConversationId,
      fallbackResetTime: fallback5hReset,
      fallbackStepTs: parseIsoMs(String(summaries[nativeId]?.lastModifiedTime || ''), 0),
      steerMarks: this.getRecentSteerMarks(nativeId),
    });

    const freshUserIndexed = Boolean(
      freshTurn &&
        fullMessages.some(
          (m) => m.role === 'user' && m.timestamp >= (freshTurn.indexedSince ?? freshTurn.sentAt) - 100
        )
    );
    const freshAssistantIndexed = Boolean(
      freshTurn &&
        fullMessages.some(
          (m) =>
            m.role === 'assistant' &&
            m.timestamp >= (freshTurn.indexedSince ?? freshTurn.sentAt) &&
            (m.content.trim().length > 0 || (m.steps?.length ?? 0) > 0)
        )
    );
    if (freshTurn && (freshUserIndexed || freshAssistantIndexed)) this.freshTurnStarts.delete(nativeId);
    const freshTurnPending = Boolean(freshTurn && !freshUserIndexed && !freshAssistantIndexed);

    // Hydrate REAL live status (running vs completed) for subagents with short TTL cache (10s) and zero caching for newly launched or recently messaged subagents!
    const sendMessageTargets = new Set<string>();
    const recentTailStart = Math.max(0, allSteps.length - 40);
    for (let si = recentTailStart; si < allSteps.length; si++) {
      const st = allSteps[si];
      const tc = (((st.metadata as Record<string, unknown> | undefined)?.toolCall) || st.toolCall) as
        | Record<string, unknown>
        | undefined;
      const fn = tc?.name || '';
      if (String(fn) === 'send_message') {
        const rawArgs = tc?.argumentsJson;
        if (typeof rawArgs === 'string') {
          try {
            const parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
            if (typeof parsedArgs.Recipient === 'string' && parsedArgs.Recipient) {
              sendMessageTargets.add(parsedArgs.Recipient);
            }
          } catch {}
        }
      }
    }

    const nowMs = Date.now();
    const prioritizedSubagents = [...rawSubagents]
      .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 60);
    const subagents: SubagentItem[] = await mapWithConcurrency(
      prioritizedSubagents,
      6,
      async (sa) => {
        if (!sa.sessionId) return sa;
        const subNativeId = sa.sessionId.replace(/^antigravity:/, '');
        const isFreshOrReawakened =
          (sa.startedAt ? nowMs - sa.startedAt < 30_000 : false) || sendMessageTargets.has(subNativeId);
        const subTraj = summaries[subNativeId];
        if (subTraj && typeof subTraj === 'object') {
          const trajActive = isAntigravityTrajectoryActive(subTraj);
          const trajUpdatedAt = parseIsoMs(String(subTraj.lastModifiedTime || ''), sa.updatedAt || nowMs);
          if (trajActive) {
            this.terminalSubagentCache.delete(sa.id);
            return { ...sa, status: 'running', updatedAt: trajUpdatedAt };
          }
          if (!isFreshOrReawakened || subTraj.killed === true) {
            const settled: SubagentItem = {
              ...sa,
              status: sa.status === 'failed' ? 'failed' : 'completed',
              updatedAt: trajUpdatedAt,
            };
            if (this.terminalSubagentCache.size >= 200) {
              const oldest = this.terminalSubagentCache.keys().next().value;
              if (oldest) this.terminalSubagentCache.delete(oldest);
            }
            this.terminalSubagentCache.set(sa.id, { item: settled, cachedAt: nowMs });
            return settled;
          }
        }
        const cached = this.terminalSubagentCache.get(sa.id);
        // Historical subagents outside GetAllCascadeTrajectories keep a bounded TTL (120s for old ones,
        // 10s for recent ones) so reawakened subagents are never permanently frozen as completed.
        const cacheTtlMs =
          cached && nowMs - (cached.item.updatedAt || 0) > 10 * 60_000 ? 120_000 : 10_000;
        if (cached && !isFreshOrReawakened && sa.status !== 'running' && nowMs - cached.cachedAt < cacheTtlMs) {
          return {
            ...sa,
            ...cached.item,
            role: sa.role || cached.item.role,
            promptPreview: sa.promptPreview || cached.item.promptPreview,
          };
        }
        try {
          const subConv = await this.rpc<Record<string, unknown>>('product.v1.ConversationService', 'GetConversation', {
            conversationId: subNativeId,
          });
          const subState = (subConv.state as Record<string, unknown>) || {};
          const subRun = String(subState.runState || '').toUpperCase();
          const isSubRunning = /RUNNING|GENERATING|PENDING|WAITING|BUSY/.test(subRun);
          const isSubFailed = /ERROR|FAILED/.test(subRun);
          const hydrated: SubagentItem = {
            ...sa,
            status: isSubRunning ? 'running' : isSubFailed || sa.status === 'failed' ? 'failed' : 'completed',
            updatedAt: parseIsoMs(String(subState.updateTime || ''), sa.updatedAt || Date.now()),
          };
          if (isSubRunning) {
            this.terminalSubagentCache.delete(sa.id);
          } else if (!isFreshOrReawakened) {
            if (this.terminalSubagentCache.size >= 200) {
              const oldest = this.terminalSubagentCache.keys().next().value;
              if (oldest) this.terminalSubagentCache.delete(oldest);
            }
            this.terminalSubagentCache.set(sa.id, { item: hydrated, cachedAt: nowMs });
          }
          return hydrated;
        } catch {
          return sa;
        }
      }
    );

    // Keep mid-turn / newly sent user messages immediately visible before trajectory steps finish indexing!
    let mergedFullMessages = fullMessages;
    const recentNow = Date.now();
    const recent = (this.recentSends.get(nativeId) || [])
      .filter((s) => recentNow - s.ts < 30_000)
      .sort((a, b) => a.ts - b.ts);
    if (recent.length > 0) {
      this.recentSends.set(nativeId, recent);
      mergedFullMessages = [...fullMessages];
      const usedPersistedIdx = new Set<number>();
      const extra: ChatMessage[] = [];
      for (const s of recent) {
        const norm = s.text.trim();
        let matchIdx = -1;
        for (let i = 0; i < mergedFullMessages.length; i++) {
          if (usedPersistedIdx.has(i)) continue;
          const m = mergedFullMessages[i];
          if (m.role !== 'user') continue;
          if (norm) {
            const content = m.content.trim();
            if (content !== norm && !content.startsWith(norm)) continue;
          } else if (!(m.attachments && m.attachments.length > 0)) {
            continue;
          }
          if (m.timestamp > 0 && m.timestamp < s.ts - 2000) continue;
          matchIdx = i;
          break;
        }
        if (matchIdx >= 0) {
          usedPersistedIdx.add(matchIdx);
          const persistedMsg = mergedFullMessages[matchIdx];
          if (
            s.attachments &&
            s.attachments.length > 0 &&
            !(persistedMsg.attachments && persistedMsg.attachments.length > 0)
          ) {
            mergedFullMessages[matchIdx] = { ...persistedMsg, attachments: s.attachments };
          }
          continue;
        }
        extra.push({
          id: `agy-pending-u-${s.ts}`,
          role: 'user',
          content: s.text,
          timestamp: s.ts,
          attachments: s.attachments && s.attachments.length > 0 ? s.attachments : undefined,
        });
      }
      if (extra.length > 0) mergedFullMessages = [...mergedFullMessages, ...extra];
    } else {
      this.recentSends.delete(nativeId);
    }

    const totalMessages = mergedFullMessages.length;

    const meta = (convRes.metadata as Record<string, unknown>) || {};
    const ann = (convRes.annotations as Record<string, unknown>) || {};
    const state = (convRes.state as Record<string, unknown>) || {};
    const projectId = typeof meta.projectId === 'string' ? meta.projectId : undefined;
    const proj = projectId ? this.projectCache.get(projectId) : undefined;
    const runState = String(state.runState || '');
    const isRunWaiting = runState.includes('WAITING');
    const isRunActive = runState.includes('RUNNING') || runState.includes('GENERATING') || runState.includes('BUSY');
    const effectiveNeedsInput: NeedsInputInfo | undefined =
      parsedNeedsInput ||
      (isRunWaiting
        ? {
            kind: 'approval',
            title: '需要你的输入或批准',
            ts: parseIsoMs(String(state.updateTime || ''), Date.now()),
          }
        : undefined);
    let status: RunStatus =
      runState.includes('CANCELLING') || runState.includes('CANCELING')
        ? 'cancelling'
        : effectiveNeedsInput && (isRunWaiting || isRunActive || Boolean(parsedNeedsInput))
          ? 'waiting'
          : isRunActive
            ? 'running'
            : 'idle';
    const pendingTurn = this.resolvePendingTurnDetailStatus(nativeId, status, mergedFullMessages);
    status = pendingTurn.status;
    if (pendingTurn.pendingStartedAt) {
      // Stale LS idle right after send/answer: hide any stale pending prompt while the new turn starts.
      status = 'running';
    }
    const traj = summaries[nativeId] || {};
    const trajHasBgOrSub =
      traj.hasRunningSubagents === true || Number(traj.backgroundTaskCount || 0) > 0;
    const runningSubCount = subagents.filter((s) => s.status === 'running').length;
    const runningBgCount = backgroundTasks.filter((t) => t.status === 'running').length;
    const hasRunningSubagents = runningSubCount > 0 || runningBgCount > 0 || trajHasBgOrSub;
    if (status === 'idle' && hasRunningSubagents) {
      status = 'running';
    }

    const effectivePendingQuestion = status === 'waiting' ? parsedPendingQuestion : undefined;
    mergedFullMessages = markAntigravityTurnCompletion(mergedFullMessages, status);
    let sliceStart = 0;
    let sliceEnd = totalMessages;
    if (opts?.beforeIndex !== undefined && opts.beforeIndex >= 0 && opts.beforeIndex < totalMessages) {
      sliceEnd = opts.beforeIndex;
      const limit = opts.limit && opts.limit > 0 ? opts.limit : 120;
      sliceStart = Math.max(0, sliceEnd - limit);
    } else if (opts?.limit && opts.limit > 0 && totalMessages > opts.limit) {
      sliceStart = totalMessages - opts.limit;
    }
    const messages = mergedFullMessages.slice(sliceStart, sliceEnd);

    const trajAnn =
      traj.annotations && typeof traj.annotations === 'object'
        ? (traj.annotations as Record<string, unknown>)
        : undefined;
    const convPlanExecute = ann.planExecute === true || trajAnn?.planExecute === true;
    const modelId =
      lastModelIsOrchestrator && lastModelId
        ? this.legacyOrchestratorPlaceholderIds.has(lastModelId)
          ? this.resolveCanonicalModelId(lastModelId)
          : `${ORCHESTRATOR_MODEL_PREFIX}${lastModelId}`
        : lastModelId && this.legacyOrchestratorPlaceholderIds.has(lastModelId)
          ? this.resolveCanonicalModelId(lastModelId)
          : !seenPlanExecute &&
              convPlanExecute &&
              lastModelId &&
              this.modelCache.has(`${ORCHESTRATOR_MODEL_PREFIX}${lastModelId}`)
            ? `${ORCHESTRATOR_MODEL_PREFIX}${lastModelId}`
            : lastModelId || this.resolveCanonicalModelId(this.readRecentModelFromState());
    const modelInfo = modelId ? this.modelCache.get(modelId) : undefined;
    const permPreset =
      normalizeAgyPermissionPreset(trajAnn?.permissionPreset) ||
      normalizeAgyPermissionPreset(ann.permissionPreset) ||
      lastPermissionPreset ||
      this.lastGlobalPermissionPreset;
    const lastViewedAt =
      parseIsoMs(String(trajAnn?.lastUserViewTime || ann.lastUserViewTime || ''), 0) || undefined;
    const unread = antigravityUnreadFromAnnotations(trajAnn, traj.lastModifiedTime, {
      localReadAt: this.localReadAt.get(nativeId),
    });

    const summaryUpdatedAt = Math.max(
      mergedFullMessages.reduce((mx, m) => (m.role === 'user' && m.timestamp > mx ? m.timestamp : mx), 0) ||
        parseIsoMs(String(meta.createTime || state.updateTime || ''), Date.now()),
      pendingTurn.pendingStartedAt ?? 0
    );
    const effectiveTurnStartedAt =
      pendingTurn.turnStartedAt ??
      pendingTurn.pendingStartedAt ??
      (freshTurnPending && freshTurn ? freshTurn.sentAt : lastTurnStartedAt);
    if ((status === 'running' || status === 'waiting') && effectiveTurnStartedAt && effectiveTurnStartedAt > 0) {
      if (this.turnStartedAtCache.size > 500) this.turnStartedAtCache.clear();
      this.turnStartedAtCache.set(nativeId, effectiveTurnStartedAt);
    }

    const summary: SessionSummary = {
      id: `antigravity:${nativeId}`,
      agent: 'antigravity',
      nativeId,
      title: resolveAntigravityTitle(ann.title || trajAnn?.title, state.summary),
      preview: String(state.summary || '').slice(0, 160),
      projectId,
      projectName: proj?.name,
      projectPath: proj?.path,
      modelId,
      modelLabel: formatAntigravityModelLabel(modelInfo, modelId),
      permissionModeId: permPreset,
      permissionModeLabel: agyPermissionLabel(permPreset),
      status,
      ...(hasRunningSubagents ? { hasRunningSubagents: true } : {}),
      needsInput: status === 'waiting' ? effectiveNeedsInput : undefined,
      ...(effectivePendingQuestion ? { pendingQuestion: effectivePendingQuestion } : {}),
      ...(unread !== undefined ? { unread } : {}),
      lastViewedAt,
      pinned: Boolean(ann.pinned ?? trajAnn?.pinned),
      archived: Boolean(ann.archived),
      createdAt: parseIsoMs(String(meta.createTime || ''), Date.now()),
      updatedAt: summaryUpdatedAt,
      messageCount: totalMessages,
      isLiveDesktop: true,
      limitAlert,
    };

    const outputFiles = collectSessionOutputFiles({
      agent: 'antigravity',
      nativeId,
      messages: mergedFullMessages,
      projectPath: proj?.path,
    });

    return {
      summary,
      messages,
      totalMessages,
      hasMoreBefore: sliceStart > 0,
      oldestIndex: sliceStart,
      contextWindow,
      taskPlan,
      liveStatus:
        status === 'waiting'
          ? effectiveNeedsInput?.title || 'Waiting for your input...'
          : status === 'running'
            ? pendingTurn.pendingStartedAt || freshTurnPending
              ? 'Thinking'
              : !isRunActive
                ? runningSubCount > 0
                  ? `${runningSubCount} ${runningSubCount === 1 ? 'subagent' : 'subagents'} running`
                  : runningBgCount > 0
                    ? `${runningBgCount} background ${runningBgCount === 1 ? 'task' : 'tasks'} running`
                    : liveStatus || 'Running subagents...'
                : liveStatus || 'Thinking'
            : undefined,
      activeTurnStartedAt:
        status === 'running' || status === 'waiting' ? effectiveTurnStartedAt || Date.now() : undefined,
      subagents: subagents.length > 0 ? subagents : undefined,
      backgroundTasks: backgroundTasks.length > 0 ? backgroundTasks : undefined,
      limitAlert,
      needsInput: status === 'waiting' ? effectiveNeedsInput : undefined,
      ...(effectivePendingQuestion ? { pendingQuestion: effectivePendingQuestion } : {}),
      outputFiles: outputFiles.length > 0 ? outputFiles : undefined,
      capabilities: {
        canSendMessage: true,
        canSwitchModel: true,
        canCancelTurn: true,
        canAttachImages: true,
        canEditWhileRunning: true,
      },
    };
  }

  async sendMessage(
    nativeId: string,
    payload: SendMessagePayload,
    internalOpts?: { isNewSession?: boolean; skipPermissionAnnotation?: boolean }
  ): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const baseText = payload.text.trim();
    const inlineMedia: Array<{ mimeType: string; inlineData: string; desktopPath?: string; name?: string }> = (
      payload.images || []
    ).map((img) => ({
      mimeType: img.mimeType,
      inlineData: img.base64,
      name: img.name,
    }));

    for (const ref of payload.desktopImages || []) {
      const resolved = path.resolve(ref.path || '');
      if (!isAllowedUploadPath(resolved) || !fs.existsSync(resolved)) continue;
      try {
        const buf = fs.readFileSync(resolved);
        inlineMedia.push({
          mimeType: ref.mimeType || 'image/jpeg',
          inlineData: buf.toString('base64'),
          desktopPath: resolved,
          name: ref.name || path.basename(resolved),
        });
      } catch {
        // skip unreadable file
      }
    }

    const pendingTurnEntry = this.pendingTurnStarts.get(nativeId);
    let wasRunning = false;
    if (pendingTurnEntry) {
      if (Date.now() <= pendingTurnEntry.until) wasRunning = true;
      else this.pendingTurnStarts.delete(nativeId);
    }
    const cachedPrevTrajAnn = this.cascadeSummariesCache?.data[nativeId]?.annotations;
    let prevTrajPlanExecute = Boolean(
      cachedPrevTrajAnn && typeof cachedPrevTrajAnn === 'object' && (cachedPrevTrajAnn as Record<string, unknown>).planExecute === true
    );
    if (!wasRunning && !internalOpts?.isNewSession) {
      try {
        // Force a fresh LS summary so a cached RUNNING right after turn completion can't mark a new turn as steer.
        this.cascadeSummariesCache = null;
        const summaries = await this.getCascadeSummaries(0);
        const traj = summaries[nativeId] || {};
        const trajAnn = traj.annotations && typeof traj.annotations === 'object'
          ? (traj.annotations as Record<string, unknown>)
          : undefined;
        prevTrajPlanExecute = trajAnn?.planExecute === true;
        const state = (traj.state as Record<string, unknown>) || {};
        const rs = `${String(state.runState || '')} ${String(traj.status || '')}`.toUpperCase();
        if (/RUNNING|GENERATING|BUSY|WAITING|CANCELLING|CANCELING/.test(rs)) wasRunning = true;
      } catch {}
    }

    const modelSel = this.resolveModelForSend(payload.modelId);

    const sendWithBody = async (
      text: string,
      mediaList: Array<{ mimeType: string; inlineData: string }>
    ): Promise<void> => {
      const items = text ? [{ text }] : [];
      const baseBody: Record<string, unknown> = {
        cascadeId: nativeId,
        items,
        ...(mediaList.length > 0 ? { media: mediaList } : {}),
      };

      // Pass selected model & permission mode via cascadeConfig.plannerConfig
      const autoExecPolicy = agyAutoExecPolicyForPreset(payload.permissionModeId);
      const toolCfgPatch = autoExecPolicy
        ? { toolConfig: { runCommand: { autoCommandConfig: { autoExecutionPolicy: autoExecPolicy } } } }
        : {};
      const annPatch: Record<string, unknown> = {};
      if (payload.permissionModeId && !internalOpts?.skipPermissionAnnotation) {
        const normPreset = normalizeAgyPermissionPreset(payload.permissionModeId);
        if (normPreset) annPatch.permissionPreset = normPreset;
      }
      if (modelSel.isOrchestrator) {
        annPatch.planExecute = true;
      } else if (modelSel.planModel && prevTrajPlanExecute) {
        annPatch.planExecute = false;
      }
      if (Object.keys(annPatch).length > 0) {
        await this.rpc('exa.language_server_pb.LanguageServerService', 'UpdateConversationAnnotations', {
          cascadeIds: [nativeId],
          annotations: annPatch,
          mergeAnnotations: true,
        }).catch(() => {});
      }

      const isSchemaReject = (e: unknown): boolean => {
        const msg = e instanceof Error ? e.message : String(e);
        return /unknown field|invalid argument|unexpected|unsupported|not supported|schema|bad request|\(400\)/i.test(msg);
      };

      if (modelSel.isOrchestrator) {
        const plannerCfg: Record<string, unknown> = {
          ...(modelSel.planModel ? { planModel: modelSel.planModel } : {}),
          ...(modelSel.executionModel ? { planExecuteConfig: { executionModel: modelSel.executionModel } } : {}),
          ...toolCfgPatch,
        };
        const withoutCustomAgentSpec = {
          ...baseBody,
          cascadeConfig: { plannerConfig: plannerCfg },
        };
        const primaryBody = modelSel.executionModel
          ? {
              ...withoutCustomAgentSpec,
              customAgentSpec: {
                builtinAgent: {
                  defaultAgent: {
                    isGoogle: false,
                    isInteractive: true,
                    planExecute: true,
                    surface: 'AGENT_SURFACE_HUB',
                  },
                },
              },
            }
          : withoutCustomAgentSpec;
        try {
          await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', primaryBody);
        } catch (err) {
          // Non-idempotent send: only fall back on explicit schema rejection, never on timeout/network errors.
          if (!isSchemaReject(err)) throw err;
          if (modelSel.executionModel) {
            try {
              await this.rpc(
                'exa.language_server_pb.LanguageServerService',
                'SendUserCascadeMessage',
                withoutCustomAgentSpec
              );
              return;
            } catch (err2) {
              if (!isSchemaReject(err2)) throw err2;
            }
          }
          await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', {
            ...baseBody,
            cascadeConfig: {
              plannerConfig: {
                ...(modelSel.planModel ? { planModel: modelSel.planModel } : {}),
                ...toolCfgPatch,
              },
            },
          });
        }
      } else if (modelSel.planModel || autoExecPolicy) {
        const withRequested = {
          ...baseBody,
          cascadeConfig: {
            plannerConfig: {
              ...(modelSel.planModel ? { requestedModel: { model: modelSel.planModel }, planModel: modelSel.planModel } : {}),
              ...toolCfgPatch,
            },
          },
        };
        try {
          await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', withRequested);
        } catch (err) {
          // Non-idempotent send: a timeout/network error may already have started the turn, so only retry
          // when the server explicitly rejected the request shape (never silently drop permissions on timeout).
          if (!isSchemaReject(err)) throw err;
          try {
            await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', {
              ...baseBody,
              cascadeConfig: {
                plannerConfig: {
                  ...(modelSel.planModel ? { planModel: modelSel.planModel } : {}),
                  ...toolCfgPatch,
                },
              },
            });
          } catch (err2) {
            if (!isSchemaReject(err2)) throw err2;
            console.warn('[antigravity] SendUserCascadeMessage rejected cascadeConfig twice; sending with default config');
            await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', baseBody);
          }
        }
      } else {
        await this.rpc('exa.language_server_pb.LanguageServerService', 'SendUserCascadeMessage', baseBody);
      }
    };

    const fullMedia = inlineMedia.map((m) => ({ mimeType: m.mimeType, inlineData: m.inlineData }));
    const totalB64Chars = fullMedia.reduce((sum, m) => sum + m.inlineData.length, 0);
    let batchHeadCount: number | null = null;
    // A single RPC caps inline base64 at ~10M chars; when over budget, only split into head images +
    // verified disk paths if every overflow image really has a path (never silently drop inline-only images).
    const computeBatchHeadCount = (): number | null => {
      if (totalB64Chars <= 10_000_000) return null;
      let headCount = 0;
      let headChars = 0;
      for (const m of inlineMedia) {
        const next = headChars + m.inlineData.length;
        if (next > 8_000_000) break;
        headChars = next;
        headCount++;
      }
      const rest = inlineMedia.slice(headCount);
      if (rest.length === 0 || !rest.every((m) => Boolean(m.desktopPath))) {
        throw new Error('图片总大小超出单次发送上限，请减少图片数量或分批发送');
      }
      return headCount;
    };
    // Recorded before the RPC so a slow send still matches the LS step timestamp it produces.
    const sendCallStartedAt = Date.now();

    try {
      batchHeadCount = computeBatchHeadCount();
      if (batchHeadCount !== null) {
        throw new Error('batch_too_large_for_single_rpc');
      }
      await sendWithBody(baseText, fullMedia);
    } catch (err) {
      // Non-idempotent send: only retry the overflow shape when the batch was intentionally split;
      // timeouts/schema/network errors from sendWithBody must propagate (no duplicate user messages).
      if (
        !(err instanceof Error) ||
        err.message !== 'batch_too_large_for_single_rpc' ||
        batchHeadCount === null
      ) {
        throw err;
      }
      const headCount = batchHeadCount;
      const headMedia = inlineMedia.slice(0, headCount).map((m) => ({ mimeType: m.mimeType, inlineData: m.inlineData }));
      const tailPaths = inlineMedia.slice(headCount).map((m, i) => `${i + headCount + 1}. "${m.desktopPath}"`);
      const extraNote = `[已从手机上传其余 ${tailPaths.length} 张图片到电脑本机，请用 read_file 全部查看：\n${tailPaths.join('\n')}]`;
      const mergedText = [baseText, extraNote].filter(Boolean).join('\n\n');
      await sendWithBody(mergedText, headMedia);
    }

    const initialText = payload.text?.trim() || '';
    const sentAt = Date.now();
    this.invalidateCascadeSteps(nativeId);
    this.cascadeSummariesCache = null;
    // A mid-turn steer keeps the running turn's original clock; only a fresh send arms a pending turn start.
    if (!wasRunning) {
      this.markTurnPendingStart(nativeId, sentAt);
      if (this.freshTurnStarts.size > 100) {
        const nowTs = Date.now();
        for (const [id, entry] of this.freshTurnStarts.entries()) {
          if (nowTs > entry.until) this.freshTurnStarts.delete(id);
        }
      }
      this.freshTurnStarts.set(nativeId, { sentAt, indexedSince: sendCallStartedAt, until: sentAt + 12_000 });
    }
    const recentAttachments: NonNullable<ChatMessage['attachments']> = [
      ...(this.buildRecentSendAttachments(inlineMedia, sentAt) || []),
      ...buildUploadedAttachmentsFromText(payload.text || initialText),
    ];
    const recentDisplayText = recentAttachments.some((a) => a.kind === 'video' || a.kind === 'file')
      ? normalizeUploadedMediaDisplayText(payload.text || initialText)
      : initialText;
    if (recentDisplayText || recentAttachments.length > 0) {
      const prev = (this.recentSends.get(nativeId) || []).filter((s) => sentAt - s.ts < 30_000);
      prev.push({
        text: recentDisplayText,
        ts: sentAt,
        attachments: recentAttachments.length > 0 ? recentAttachments : undefined,
      });
      this.recentSends.set(nativeId, prev.slice(-6));
    }
    const steerText = (recentDisplayText || initialText).trim();
    if (wasRunning && steerText) {
      const steerList = this.getRecentSteerMarks(nativeId);
      steerList.push({ text: steerText, ts: sentAt });
      this.recentSteers.set(nativeId, steerList.slice(-8));
    }

    this.events?.onSnapshotDirty();
    void this.getSessionDetail(nativeId, { limit: 60 })
      .then((detail) => {
        if (detail) this.events?.onSessionUpdated(detail);
      })
      .catch(() => {});
    return { sessionId: `antigravity:${nativeId}` };
  }

  /** Build previewable attachments for a just-sent Antigravity message so images show before steps index. */
  private buildRecentSendAttachments(
    mediaList: Array<{ mimeType: string; inlineData: string; desktopPath?: string; name?: string }>,
    ts: number
  ): ChatMessage['attachments'] {
    const out: NonNullable<ChatMessage['attachments']> = [];
    mediaList.forEach((m, idx) => {
      if (m.desktopPath) {
        const reg = mediaStore.registerFile(m.desktopPath, m.mimeType, m.name);
        if (reg) {
          out.push({
            kind: 'image',
            mimeType: reg.mimeType,
            mediaId: reg.mediaId,
            thumbUrl: reg.thumbUrl,
            fullUrl: reg.fullUrl,
            name: m.name || basenameFromPath(m.desktopPath) || '图片附件',
            sizeBytes: reg.sizeBytes,
          });
          return;
        }
      }
      const reg = mediaStore.registerInlineBase64(
        m.inlineData,
        m.mimeType,
        m.name || '图片附件',
        `agy-send-${ts}-${idx}`
      );
      const dataUrl = m.inlineData.length <= 24_000 ? `data:${m.mimeType};base64,${m.inlineData}` : undefined;
      out.push({
        kind: 'image',
        mimeType: m.mimeType,
        mediaId: reg?.mediaId,
        thumbUrl: reg?.thumbUrl,
        fullUrl: reg?.fullUrl,
        dataUrl,
        name: m.name || '图片附件',
        sizeBytes: reg?.sizeBytes ?? estimateBase64Bytes(m.inlineData),
      });
    });
    return out.length > 0 ? out : undefined;
  }

  async answerQuestion(nativeId: string, payload: AnswerQuestionPayload): Promise<{ detail?: SessionDetail }> {
    const steps = await this.getCascadeSteps(nativeId);
    let targetIdx = -1;
    const rawQuestionId = typeof payload.questionId === 'string' ? payload.questionId.trim() : '';
    if (rawQuestionId) {
      const idMatch = rawQuestionId.match(/^agy-(?:ask|approval)-(\d+)$/);
      const idx = idMatch ? Number(idMatch[1]) : -1;
      if (!idMatch || !Number.isInteger(idx) || idx < 0 || idx >= steps.length) {
        throw new Error('该问题已更新，请刷新后重试');
      }
      targetIdx = idx;
    } else {
      for (let i = steps.length - 1; i >= 0; i--) {
        const st = steps[i] || {};
        const rawSt = String(st.status || '');
        const type = String(st.type || '');
        const meta = (st.metadata as Record<string, unknown>) || {};
        const toolCall = (meta.toolCall as Record<string, unknown>) || {};
        const isAsk = type === 'CORTEX_STEP_TYPE_ASK_QUESTION' || toolCall.name === 'ask_question';
        const waiting = rawSt === 'CORTEX_STEP_STATUS_WAITING' || rawSt === 'CORTEX_STEP_STATUS_RUNNING' || rawSt === 'CORTEX_STEP_STATUS_PENDING';
        if ((isAsk || Boolean(st.requestedInteraction)) && waiting) {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx < 0 || targetIdx >= steps.length) {
      throw new Error('该问题已失效或已在电脑端作答');
    }
    const step = steps[targetIdx] || {};
    const rawStatus = String(step.status || '');
    const meta = (step.metadata as Record<string, unknown>) || {};
    const toolCall = (meta.toolCall as Record<string, unknown>) || {};
    const type = String(step.type || '');
    const isAsk = type === 'CORTEX_STEP_TYPE_ASK_QUESTION' || toolCall.name === 'ask_question';
    const stillWaiting =
      rawStatus === 'CORTEX_STEP_STATUS_WAITING' ||
      rawStatus === 'CORTEX_STEP_STATUS_RUNNING' ||
      rawStatus === 'CORTEX_STEP_STATUS_PENDING';
    const src = (meta.sourceTrajectoryStepInfo as Record<string, unknown>) || {};
    const trajectoryId = typeof src.trajectoryId === 'string' && src.trajectoryId ? src.trajectoryId : nativeId;
    const stepIndex = typeof src.stepIndex === 'number' ? src.stepIndex : targetIdx;

    if (!isAsk && stillWaiting) {
      const approvalPending = buildAntigravityApprovalQuestion(step, targetIdx, Date.now());
      if (!approvalPending) {
        throw new Error('该审批已失效或已在电脑端处理');
      }
      const shapeErr = validateAnswerQuestionPayload(approvalPending, payload);
      if (shapeErr) throw new Error(shapeErr);
      const actionId = String(payload.actionId || '').trim();
      const responsePayload = buildAntigravityApprovalInteraction(
        step,
        actionId,
        typeof payload.text === 'string' ? payload.text : undefined
      );
      if (!responsePayload) throw new Error('该审批已失效，请刷新后重试');
      await this.rpc('exa.language_server_pb.LanguageServerService', 'HandleCascadeUserInteraction', {
        cascadeId: nativeId,
        interaction: {
          trajectoryId,
          stepIndex,
          ...responsePayload,
        },
      });
      this.markTurnPendingStart(nativeId, Date.now(), 12_000, this.turnStartedAtCache.get(nativeId));
      this.invalidateCascadeSteps(nativeId);
      this.cascadeSummariesCache = null;
      this.events?.onSnapshotDirty();
      let detail: SessionDetail | undefined;
      for (let attempt = 0; attempt < 10; attempt++) {
        detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
        if (!detail?.pendingQuestion || detail.pendingQuestion.id !== approvalPending.id) break;
        if (attempt < 9) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (detail) this.events?.onSessionUpdated(detail);
      return { detail };
    }

    if (!isAsk || !stillWaiting) {
      throw new Error('该问题已失效或已在电脑端作答');
    }
    const rawQuestions = extractAgyRawQuestions(step);
    const pending = rawQuestions.length > 0 ? buildAntigravityPendingQuestion(step, targetIdx, Date.now()) : undefined;
    if (!pending) {
      throw new Error('该问题没有可回答的内容');
    }
    const shapeErr = validateAnswerQuestionPayload(pending, payload);
    if (shapeErr) throw new Error(shapeErr);
    const answers = payload.answers || [];
    const responses = buildAntigravityAskResponses(step, answers);
    await this.rpc('exa.language_server_pb.LanguageServerService', 'HandleCascadeUserInteraction', {
      cascadeId: nativeId,
      interaction: {
        trajectoryId,
        stepIndex,
        askQuestion: { responses },
      },
    });
    this.markTurnPendingStart(nativeId, Date.now(), 12_000, this.turnStartedAtCache.get(nativeId));
    this.invalidateCascadeSteps(nativeId);
    this.cascadeSummariesCache = null;
    this.events?.onSnapshotDirty();
    // Language server transitions the ask step WAITING -> DONE asynchronously; wait briefly so the UI
    // doesn't receive the answered card back with the same pendingQuestion id.
    let detail: SessionDetail | undefined;
    const answeredId = pending.id;
    for (let attempt = 0; attempt < 10; attempt++) {
      detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
      if (!detail?.pendingQuestion || (answeredId && detail.pendingQuestion.id !== answeredId)) break;
      if (attempt < 9) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (detail) this.events?.onSessionUpdated(detail);
    return { detail };
  }

  async editMessage(nativeId: string, payload: EditMessagePayload): Promise<{ detail?: SessionDetail }> {
    const text = payload.text.trim();
    if (!text) throw new Error('消息内容不能为空');
    const idMatch = payload.messageId.match(/^agy-u-(\d+)$/);
    if (!idMatch) throw new Error('消息尚未写入会话，请稍后再编辑');
    const arrIdx = Number(idMatch[1]);
    if (!Number.isInteger(arrIdx) || arrIdx < 0) throw new Error('找不到要编辑的消息，请刷新会话后重试');
    let requestedPermission: string | undefined;
    if (payload.permissionModeId) {
      requestedPermission = normalizeAgyPermissionPreset(payload.permissionModeId) || undefined;
      if (!requestedPermission) throw new Error(`不支持的 Antigravity 权限模式: ${payload.permissionModeId}`);
    }

    const summaries = await this.getCascadeSummaries(2500).catch(
      () => ({} as Record<string, Record<string, unknown>>)
    );
    const [convRes, steps] = await Promise.all([
      this.rpc<Record<string, unknown>>('product.v1.ConversationService', 'GetConversation', {
        conversationId: nativeId,
      }).catch(() => ({} as Record<string, unknown>)),
      this.getCascadeSteps(nativeId, {
        sig: this.cascadeStepsSignature(summaries[nativeId]),
        maxAgeMs: 0,
      }),
    ]);
    const state = (convRes.state as Record<string, unknown>) || {};
    const trajSummary = summaries[nativeId] || {};
    const runState = String(state.runState || trajSummary.status || '');
    const hasWaitingStep = steps.some((s) => String(s?.status || '') === 'CORTEX_STEP_STATUS_WAITING');
    // Desktop's Undo-to-here is available while a cascade is running: RevertToCascadeStep stops the
    // active turn and returns the cascade to idle (verified against the live language server).
    if (runState.includes('WAITING') || hasWaitingStep) {
      throw new Error('当前会话正在等待你的输入或确认，请先处理后再编辑消息');
    }
    const step = steps[arrIdx];
    if (!step || String(step.type || '') !== 'CORTEX_STEP_TYPE_USER_INPUT') {
      throw new Error('找不到要编辑的消息，请刷新会话后重试');
    }
    const meta = (step.metadata as Record<string, unknown>) || {};
    const source = String(meta.source || '');
    if (source && source !== 'CORTEX_STEP_SOURCE_USER_EXPLICIT' && !source.includes('USER')) {
      throw new Error('只能编辑用户发送的消息');
    }
    const src = (meta.sourceTrajectoryStepInfo as Record<string, unknown>) || {};
    const userStepIndex = typeof src.stepIndex === 'number' ? src.stepIndex : -1;
    if (userStepIndex < 1) {
      let hasEarlierUser = false;
      for (let j = 0; j < arrIdx; j++) {
        if (String(steps[j]?.type || '') === 'CORTEX_STEP_TYPE_USER_INPUT') {
          hasEarlierUser = true;
          break;
        }
      }
      throw new Error(
        !hasEarlierUser
          ? 'Antigravity 桌面端不支持编辑首条消息'
          : '该消息暂不支持在 Antigravity 中编辑，请刷新会话后重试'
      );
    }

    const parsed = parseAntigravitySteps(steps, this.modelCache, {
      nativeId,
      steerMarks: this.getRecentSteerMarks(nativeId),
    });
    const convAnn = (convRes.annotations as Record<string, unknown>) || {};
    const traj = summaries[nativeId] || {};
    const trajAnn =
      traj.annotations && typeof traj.annotations === 'object'
        ? (traj.annotations as Record<string, unknown>)
        : undefined;
    // Use the composer's selected preset or the conversation's current annotation — never a stale step preset.
    const currentPermission =
      requestedPermission ||
      normalizeAgyPermissionPreset(convAnn.permissionPreset) ||
      normalizeAgyPermissionPreset(trajAnn?.permissionPreset) ||
      undefined;
    await this.rpc('exa.language_server_pb.LanguageServerService', 'RevertToCascadeStep', {
      cascadeId: nativeId,
      stepIndex: userStepIndex - 1,
      conversationOnly: true,
    });
    this.pendingTurnStarts.delete(nativeId);
    this.freshTurnStarts.delete(nativeId);
    // The reverted user prompt may still be in the optimistic-send/steer buffers; if kept it would
    // resurface as a phantom pending bubble once revert removes it from the transcript.
    this.recentSends.delete(nativeId);
    this.recentSteers.delete(nativeId);
    this.invalidateCascadeSteps(nativeId);
    this.cascadeSummariesCache = null;
    // Revert cancels any active run; wait until the language server reports idle so the resent prompt
    // starts a fresh turn instead of being queued as a mid-turn steer.
    let becameIdle = false;
    const idleDeadline = Date.now() + this.editRevertIdleWaitMs;
    while (Date.now() < idleDeadline) {
      try {
        this.cascadeSummariesCache = null;
        const sums = await this.getCascadeSummaries(0);
        const traj = sums[nativeId] || {};
        const state = (traj.state as Record<string, unknown>) || {};
        const rs = `${String(state.runState || '')} ${String(traj.status || '')}`.toUpperCase();
        if (!/RUNNING|GENERATING|BUSY|WAITING|CANCELLING|CANCELING/.test(rs)) {
          becameIdle = true;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!becameIdle) {
      throw new Error('已回退到该消息，但当前回合尚未停止，请稍后重试');
    }
    try {
      await this.sendMessage(nativeId, {
        sessionId: `antigravity:${nativeId}`,
        text,
        modelId:
          payload.modelId ||
          (parsed.lastModelIsOrchestrator && parsed.lastModelId
            ? `${ORCHESTRATOR_MODEL_PREFIX}${parsed.lastModelId}`
            : parsed.lastModelId) ||
          this.readRecentModelFromState(),
        permissionModeId: currentPermission,
      });
      const detail = await this.getSessionDetail(nativeId, { limit: 60 }).catch(() => undefined);
      return { detail };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`已回退到该消息，但重新发送失败：${msg}`);
    }
  }

  async createSession(payload: CreateSessionPayload): Promise<{ sessionId: string; detail?: SessionDetail }> {
    const hasImages = (payload.images?.length ?? 0) > 0 || (payload.desktopImages?.length ?? 0) > 0;
    const modelSel = this.resolveModelForSend(payload.modelId);
    const req: Record<string, unknown> = {};
    if (payload.projectId && payload.projectId !== 'outside-of-project') {
      req.projectId = payload.projectId;
    }
    if (payload.title?.trim()) req.title = payload.title.trim();
    if (!modelSel.isOrchestrator && modelSel.planModel) req.model = modelSel.planModel;
    const deferPrompt =
      !hasImages &&
      Boolean(payload.text.trim()) &&
      (Boolean(payload.permissionModeId) || modelSel.isOrchestrator);
    if (!hasImages && payload.text.trim() && !deferPrompt) {
      req.prompt = [{ text: payload.text.trim() }];
    }

    const res = await this.rpc<{ conversation?: { id?: string } }>(
      'product.v1.ConversationService',
      'CreateConversation',
      req
    );
    const nativeId = res.conversation?.id;
    if (!nativeId) {
      throw new Error('CreateConversation did not return a conversation id');
    }

    if (payload.permissionModeId) {
      await this.setPermissionMode(nativeId, payload.permissionModeId).catch(() => {});
    }

    if (hasImages || deferPrompt) {
      await this.sendMessage(
        nativeId,
        {
          sessionId: `antigravity:${nativeId}`,
          text: payload.text,
          modelId: payload.modelId,
          permissionModeId: payload.permissionModeId,
          images: payload.images,
          desktopImages: payload.desktopImages,
        },
        { isNewSession: true, skipPermissionAnnotation: Boolean(payload.permissionModeId) }
      );
    }

    const initialText = payload.text?.trim() || '';
    if (!hasImages && !deferPrompt && initialText) {
      const sentAt = Date.now();
      this.markTurnPendingStart(nativeId, sentAt);
      const recentAttachments = buildUploadedAttachmentsFromText(payload.text || initialText);
      const recentDisplayText = recentAttachments.some((a) => a.kind === 'video' || a.kind === 'file')
        ? normalizeUploadedMediaDisplayText(payload.text || initialText)
        : initialText;
      const prev = (this.recentSends.get(nativeId) || []).filter((s) => sentAt - s.ts < 30_000);
      prev.push({
        text: recentDisplayText,
        ts: sentAt,
        attachments: recentAttachments.length > 0 ? recentAttachments : undefined,
      });
      this.recentSends.set(nativeId, prev.slice(-6));
    }

    this.events?.onSnapshotDirty();
    void this.getSessionDetail(nativeId, { limit: 60 })
      .then((detail) => {
        if (detail) this.events?.onSessionUpdated(detail);
      })
      .catch(() => {});
    return { sessionId: `antigravity:${nativeId}` };
  }

  async cancelTurn(nativeId: string): Promise<void> {
    await this.rpc('exa.language_server_pb.LanguageServerService', 'CancelCascadeInvocation', {
      cascadeId: nativeId,
    });
    this.pendingTurnStarts.delete(nativeId);
    this.freshTurnStarts.delete(nativeId);
    this.events?.onSnapshotDirty();
  }

  async annotateSession(nativeId: string, payload: AnnotateSessionPayload): Promise<void> {
    // Merge only the changed fields via UpdateConversationAnnotations: GetConversation returns a partial
    // annotations view (no lastUserViewTime/markedAsUnread), so writing it back via UpdateConversation
    // would wipe read state. mergeAnnotations preserves every untouched annotation on the shared LS.
    const annotations: Record<string, unknown> = {};
    const nextTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (nextTitle) annotations.title = nextTitle;
    if (typeof payload.pinned === 'boolean') annotations.pinned = payload.pinned;
    if (typeof payload.archived === 'boolean') annotations.archived = payload.archived;
    const normPreset = normalizeAgyPermissionPreset(payload.permissionModeId);
    if (normPreset) annotations.permissionPreset = normPreset;
    if (payload.unread === true) {
      annotations.markedAsUnread = true;
      this.localReadAt.delete(nativeId);
    } else if (payload.unread === false) {
      const now = Date.now();
      annotations.lastUserViewTime = new Date(now).toISOString();
      annotations.markedAsUnread = false;
      this.rememberLocalReadAt(nativeId, now);
    }
    if (Object.keys(annotations).length === 0) return;
    await this.rpc('exa.language_server_pb.LanguageServerService', 'UpdateConversationAnnotations', {
      cascadeIds: [nativeId],
      annotations,
      mergeAnnotations: true,
    });
    this.cascadeSummariesCache = null;
    this.events?.onSnapshotDirty();
  }

  async setPermissionMode(
    nativeId: string | null,
    permissionModeId: string
  ): Promise<{ permissionModeId: string; label?: string }> {
    const norm = normalizeAgyPermissionPreset(permissionModeId);
    if (!norm) {
      throw new Error(`不支持的 Antigravity 权限模式: ${permissionModeId}`);
    }
    if (nativeId) {
      await this.annotateSession(nativeId, {
        sessionId: `antigravity:${nativeId}`,
        permissionModeId: norm,
      });
    } else {
      await this.rpc('exa.language_server_pb.LanguageServerService', 'UpdatePermissionSettings', {
        preset: norm,
      });
      this.lastGlobalPermissionPreset = norm;
      this.events?.onSnapshotDirty();
    }
    return { permissionModeId: norm, label: agyPermissionLabel(norm) };
  }

  private rememberLocalReadAt(nativeId: string, now: number): void {
    this.localReadAt.set(nativeId, now);
    if (this.localReadAt.size > 2000) {
      const oldest = this.localReadAt.keys().next().value;
      if (oldest) this.localReadAt.delete(oldest);
    }
  }

  async markRead(nativeId: string): Promise<void> {
    try {
      const now = Date.now();
      await this.rpc('exa.language_server_pb.LanguageServerService', 'UpdateConversationAnnotations', {
        cascadeIds: [nativeId],
        annotations: {
          lastUserViewTime: new Date(now).toISOString(),
          markedAsUnread: false,
        },
        mergeAnnotations: true,
      });
      this.rememberLocalReadAt(nativeId, now);
      this.cascadeSummariesCache = null;
      this.events?.onSnapshotDirty();
    } catch (err) {
      // Non-fatal (e.g. remote/cloud cascades do not support annotations), but log a sanitized reason
      // so a silent phone-side read acknowledgement doesn't hide desktop read-sync failures.
      console.warn(
        `[antigravity] markRead failed (${nativeId}): ${err instanceof Error ? err.message.slice(0, 160) : 'unknown error'}`
      );
    }
  }

  async markManyRead(nativeIds: string[]): Promise<void> {
    const ids = Array.from(new Set(nativeIds.filter((id) => typeof id === 'string' && id.length > 0)));
    if (ids.length === 0) return;
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const chunkSize = 50;
    let anySuccess = false;
    let failed = 0;
    let transportAborted = false;
    const write = async (cascadeIds: string[]) => {
      await this.rpc('exa.language_server_pb.LanguageServerService', 'UpdateConversationAnnotations', {
        cascadeIds,
        annotations: {
          lastUserViewTime: iso,
          markedAsUnread: false,
        },
        mergeAnnotations: true,
      });
    };
    for (let i = 0; i < ids.length && !transportAborted; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      try {
        await write(chunk);
        for (const id of chunk) this.rememberLocalReadAt(id, now);
        anySuccess = true;
      } catch (err) {
        if (isAntigravityTransportError(err)) {
          failed += ids.length - i;
          transportAborted = true;
          console.warn('[antigravity] mark_sessions_read aborted: language server unavailable');
          break;
        }
        // Server rejected the batch (e.g. one unsupported remote cascade): retry per id with bounded concurrency.
        let cursor = 0;
        const worker = async () => {
          while (cursor < chunk.length && !transportAborted) {
            const id = chunk[cursor++];
            try {
              await write([id]);
              this.rememberLocalReadAt(id, now);
              anySuccess = true;
            } catch (perErr) {
              failed++;
              if (isAntigravityTransportError(perErr)) {
                transportAborted = true;
                console.warn('[antigravity] mark_sessions_read fallback aborted: language server unavailable');
                return;
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(5, chunk.length) }, () => worker()));
      }
    }
    if (anySuccess) {
      this.cascadeSummariesCache = null;
      this.events?.onSnapshotDirty();
    }
    if (failed > 0) {
      console.warn(`[antigravity] mark_sessions_read: ${failed}/${ids.length} failed`);
    }
  }

  /** Zero-pollution native Antigravity Side Question via `GetModelResponse` RPC (works even while main turn is running!) */
  async askSideQuestion(nativeId: string, payload: SideQuestionPayload): Promise<SideQuestionResult> {
    const rawQuestion = (payload.question || '').trim();
    const media: Array<{ mimeType: string; inlineData: string }> = [];
    const seenMediaPaths = new Set<string>();
    const MAX_INLINE_MEDIA_BYTES = 15 * 1024 * 1024;
    const MAX_TOTAL_MEDIA_BYTES = 24 * 1024 * 1024;
    let totalMediaBytes = 0;

    for (const img of payload.images || []) {
      if (!img?.base64) continue;
      const bytes = estimateBase64Bytes(img.base64);
      if (bytes <= 0 || bytes > MAX_INLINE_MEDIA_BYTES || totalMediaBytes + bytes > MAX_TOTAL_MEDIA_BYTES) continue;
      totalMediaBytes += bytes;
      media.push({ mimeType: img.mimeType || 'image/jpeg', inlineData: img.base64 });
    }

    for (const ref of payload.desktopImages || []) {
      const resolved = path.resolve(ref.path || '');
      const key = resolved.toLowerCase();
      if (seenMediaPaths.has(key) || !isAllowedUploadPath(resolved) || !fs.existsSync(resolved)) continue;
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_MEDIA_BYTES || totalMediaBytes + st.size > MAX_TOTAL_MEDIA_BYTES) {
          continue;
        }
        const buf = fs.readFileSync(resolved);
        seenMediaPaths.add(key);
        totalMediaBytes += st.size;
        media.push({
          mimeType: ref.mimeType || mimeFromImagePath(resolved),
          inlineData: buf.toString('base64'),
        });
      } catch {
        // skip unreadable image
      }
    }

    // GetModelResponse is a tool-less model call: inline eligible uploaded PDFs/images/videos into `media`,
    // and extract readable text for uploaded Office/text/large-PDF files so Antigravity can actually read them.
    const extractedFileBlocks: string[] = [];
    let fileTextBudget = 24_000;
    const uploadedFileRefs = extractUploadedFilesFromText(rawQuestion);
    const uploadedVideoRefs = extractUploadedVideosFromText(rawQuestion);
    const uploadedRefs = [
      ...uploadedFileRefs.map((r) => ({ ...r, isVideo: false })),
      ...uploadedVideoRefs.map((r) => ({ ...r, isVideo: true })),
    ];

    for (const ref of uploadedRefs) {
      if (!ref.path) continue;
      const resolved = path.resolve(ref.path);
      const key = resolved.toLowerCase();
      if (seenMediaPaths.has(key) || !isAllowedUploadPath(resolved) || !fs.existsSync(resolved)) continue;
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile() || st.size <= 0) continue;
        const ext = path.extname(resolved).toLowerCase();
        const mime = (ref.mimeType || '').toLowerCase();
        const isImage = mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(ext);
        const isPdf = mime === 'application/pdf' || ext === '.pdf';
        const isVideo = ref.isVideo || mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v|3gp)$/i.test(ext);

        if ((isImage || isPdf || isVideo) && st.size <= MAX_INLINE_MEDIA_BYTES && totalMediaBytes + st.size <= MAX_TOTAL_MEDIA_BYTES) {
          const buf = fs.readFileSync(resolved);
          seenMediaPaths.add(key);
          totalMediaBytes += st.size;
          media.push({
            mimeType: isImage ? (mime || mimeFromImagePath(resolved)) : isPdf ? 'application/pdf' : (mime || 'video/mp4'),
            inlineData: buf.toString('base64'),
          });
          continue;
        }

        if (isVideo) {
          extractedFileBlocks.push(
            `[Attached video "${ref.name || path.basename(resolved)}" (${Math.round(st.size / (1024 * 1024))} MB) exceeds the 15 MB inline limit for Side Question.]`
          );
          continue;
        }

        if (fileTextBudget > 200) {
          const preview = await previewDesktopFile({ filePath: resolved }).catch(() => null);
          if (preview) {
            let body = '';
            if (preview.text && preview.text.trim()) {
              body = preview.text.trim();
            } else if (preview.pdfText && preview.pdfText.trim()) {
              body = preview.pdfText.trim();
            } else if (preview.sheets && preview.sheets.length > 0) {
              body = preview.sheets
                .slice(0, 6)
                .map((s) => {
                  const rows = s.rows.slice(0, 80).map((r) => r.join('\t')).join('\n');
                  return `Sheet "${s.name}":\n${rows}`;
                })
                .join('\n\n');
            } else if (preview.slides && preview.slides.length > 0) {
              body = preview.slides
                .slice(0, 40)
                .map((s) => `Slide ${s.index}${s.title ? ` (${s.title})` : ''}:\n${s.lines.join('\n')}`)
                .join('\n\n');
            }
            if (body) {
              const clipped = body.slice(0, Math.min(fileTextBudget, 12_000));
              fileTextBudget -= clipped.length;
              extractedFileBlocks.push(`--- Attached file: ${ref.name || preview.name} ---\n${clipped}`);
            }
          }
        }
      } catch {
        // skip unreadable uploaded file
      }
    }

    const question = rawQuestion || (media.length > 0 ? '请查看附件内容并回答' : '');
    if (!question) throw new Error('请输入侧边问题内容');

    const detail = await this.getSessionDetail(nativeId, { limit: 20 }).catch(() => null);
    const contextLines: string[] = [];
    if (detail) {
      contextLines.push(`Main conversation title: ${detail.summary.title}`);
      if (detail.summary.projectPath) contextLines.push(`Workspace: ${detail.summary.projectPath}`);
      let budget = 12_000;
      const tail = detail.messages.slice(-14);
      const chunks: string[] = [];
      for (let i = tail.length - 1; i >= 0 && budget > 0; i--) {
        const m = tail[i];
        const body = (m.content || '').trim().slice(0, 1800);
        if (!body) continue;
        const line = `${m.role === 'user' ? 'User' : 'Assistant'}: ${body}`;
        chunks.unshift(line);
        budget -= line.length;
      }
      if (chunks.length > 0) {
        contextLines.push('--- Main conversation excerpt ---', ...chunks);
      }
    }
    if (payload.history && payload.history.length > 0) {
      contextLines.push(
        '--- Previous side-question turns ---',
        ...payload.history.slice(-8).map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 1200)}`)
      );
    }

    const systemPrompt = [
      'You are answering a Side Question based on the main conversation context below without interrupting or modifying the main task.',
      'Be concise, direct, and reply in the same language as the user question.',
      contextLines.join('\n'),
    ].join('\n\n');

    const userPrompt =
      extractedFileBlocks.length > 0 ? `${extractedFileBlocks.join('\n\n')}\n\n${question}` : question;
    const hasAttachments = media.length > 0 || extractedFileBlocks.length > 0 || uploadedRefs.length > 0;
    const timeoutMs = hasAttachments ? 75_000 : 60_000;

    const rawModel = payload.modelId || detail?.summary.modelId || this.readRecentModelFromState();
    const resolvedModel =
      parseOrchestratorPlannerModelId(rawModel) ||
      (rawModel && this.legacyOrchestratorPlaceholderIds.has(rawModel)
        ? parseOrchestratorPlannerModelId(this.resolveCanonicalModelId(rawModel)) || rawModel
        : rawModel);
    const modelId = resolvedModel;
    const modelInfo = modelId ? this.modelCache.get(modelId) : undefined;
    const reqBody: Record<string, unknown> = {
      prompt: userPrompt,
      systemPrompt,
      ...(modelId ? { model: modelId } : {}),
      ...(media.length > 0 ? { media } : {}),
    };

    let res: { response?: string };
    try {
      res = await this.rpc<{ response?: string }>(
        'exa.language_server_pb.LanguageServerService',
        'GetModelResponse',
        reqBody,
        { timeoutMs }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      // Timeouts/aborts may still be generating server-side: do not fire a duplicate slow request.
      if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('abort')) throw err;
      res = await this.rpc<{ response?: string }>(
        'exa.language_server_pb.LanguageServerService',
        'GetModelResponse',
        {
          prompt: `${systemPrompt}\n\nSide Question:\n${userPrompt}`,
          ...(modelId ? { model: modelId } : {}),
          ...(media.length > 0 ? { media } : {}),
        },
        { timeoutMs }
      );
    }

    const answer = typeof res.response === 'string' ? res.response.trim() : '';
    if (!answer) throw new Error('Antigravity Side Question 未返回内容');
    return {
      answer,
      modelLabel: modelInfo ? (modelInfo.tier ? `${modelInfo.label} (${modelInfo.tier})` : modelInfo.label) : modelId,
    };
  }

  async deleteSession(nativeId: string): Promise<void> {
    await this.rpc('product.v1.ConversationService', 'DeleteConversation', {
      conversationId: nativeId,
    });
    await this.rpc('exa.language_server_pb.LanguageServerService', 'DeleteCascadeTrajectory', {
      cascadeId: nativeId,
    }).catch(() => {});
    this.events?.onSnapshotDirty();
  }
}
