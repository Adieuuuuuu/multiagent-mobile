import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  ACTIVITY_ROLLUP_TOOL_NAME,
  compactUnifiedDiff,
  parsePrefixedSessionId,
  sessionSummaryListSignature,
  summarizeActivitySteps,
  summarizeCodexActivitySteps,
} from '../../shared/format.js';
import { diffHostSnapshots, estimatePatchBytes } from '../../shared/snapshot-diff.js';
import type {
  AgentCapabilities,
  AgentId,
  AnnotateSessionPayload,
  AnswerQuestionPayload,
  BridgeAlertEvent,
  BridgeRpcMethod,
  BridgeToHubMessage,
  CreateSessionPayload,
  EditMessagePayload,
  ExecutionStep,
  HostSnapshot,
  HubToBridgeMessage,
  MessageSegment,
  SendMessagePayload,
  SnapshotPatchData,
  SessionDetail,
  SessionSummary,
  SideQuestionPayload,
  StepDetailResult,
} from '../../shared/protocol.js';
import { SessionAlertTracker } from './alert-tracker.js';
import type { BridgeConfig } from './config.js';
import {
  disposePdfRenderWorker,
  isClaudeScratchWorkspacePath,
  isPlausibleProjectPath,
  prepareDesktopFileDownload,
  previewDesktopFile,
  renderDesktopPdfPage,
  renderDesktopPdfPages,
} from './file-reader.js';
import { createDesktopFolder, listDesktopFolders, resolveDefaultProjectsRoot } from './folders.js';
import { mediaStore } from './media-store.js';
import type { DesktopAdapter, GetSessionDetailOptions } from './types.js';
import { DesktopUploadManager } from './uploads.js';

// A socket stuck in the opening handshake (TCP/TLS up, upgrade unanswered) emits no error/close on its own,
// which used to wedge reconnection forever; abort and retry instead. ws's own timeout only starts once the
// TCP socket connects, so the watchdog covers DNS + TCP connect + upgrade as one wall-clock budget.
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const WS_CONNECT_WATCHDOG_MS = 12_000;
// A single hung adapter must not stall the whole snapshot/Home refresh for its own 15s+ RPC timeout.
const ADAPTER_LIST_TIMEOUT_MS = 5000;
const ADAPTER_CAPS_TIMEOUT_MS = 7000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
interface SubscribedSessionState {
  status: string;
  hasRunningSubagents: boolean;
  lastDetailHash: string;
  lastPollAt: number;
  unwatch: (() => void) | null;
  watchTimer: NodeJS.Timeout | null;
  watchTarget: string | null;
}

const SOFT_WS_PAYLOAD_BYTES = 240_000; // Keep initial mobile chat loads compact; full step text lazy-loads via get_step_detail.
const MAX_WS_PAYLOAD_BYTES = 680_000; // Strictly guaranteed under Cloudflare Durable Object 1 MiB WS limit (UTF-8 bytes!)
const MAX_SNAPSHOT_BYTES = 720_000;
const MAX_MEDIA_FRAME_BYTES = 960_000;
const MAX_STEP_DETAIL_BYTES = 300_000; // Per field, measured as JSON-encoded UTF-8 bytes (escapes included)
// detail + output are clamped separately, so the serialized rpc_response stays well under the 950 KB WS frame guard.

function jsonStringContentBytes(s: string): number {
  return Buffer.byteLength(JSON.stringify(s), 'utf8') - 2;
}

/** Clamp a string so its JSON-encoded UTF-8 size (escapes included) fits the budget; never splits a surrogate pair. */
function clampJsonUtf8(text: string | undefined, maxJsonBytes: number): { value?: string; truncated: boolean } {
  if (text === undefined) return { truncated: false };
  if (jsonStringContentBytes(text) <= maxJsonBytes) return { value: text, truncated: false };
  const suffix = '\n…';
  const endFor = (n: number) => {
    let end = n;
    if (end > 0 && end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    return end;
  };
  const fits = (n: number) => jsonStringContentBytes(`${text.slice(0, endFor(n))}${suffix}`) <= maxJsonBytes;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return { value: `${text.slice(0, endFor(lo))}${suffix}`, truncated: true };
}

/** Slice step detail/output and flag partial text so the mobile UI can lazily fetch the full chain. */
function trimStepText(s: ExecutionStep, maxDetail: number | undefined, maxOutput: number | undefined): ExecutionStep {
  const detail = s.detail ? (maxDetail === undefined ? undefined : s.detail.slice(0, maxDetail)) : undefined;
  const output = s.output ? (maxOutput === undefined ? undefined : s.output.slice(0, maxOutput)) : undefined;
  const partial = Boolean((s.detail && detail !== s.detail) || (s.output && output !== s.output) || s.detailPartial);
  return partial ? { ...s, detail, output, detailPartial: true } : { ...s, detail, output };
}

function utf8Bytes(val: unknown): number {
  return Buffer.byteLength(typeof val === 'string' ? val : JSON.stringify(val), 'utf8');
}

/**
 * Slim an old step down to the fields the timeline + activity strip actually need. Step ids and
 * segment links stay intact so older turns keep their "Ran N commands..." rows; heavy text stays
 * lazily fetchable through get_step_detail via `detailPartial`.
 */
function compactOldStepForTransport(s: ExecutionStep): ExecutionStep {
  const hasHiddenText = Boolean(s.detail || s.output || s.detailPartial);
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    status: s.status,
    ...(s.toolName ? { toolName: s.toolName } : {}),
    ...(s.filePath ? { filePath: s.filePath } : {}),
    ...(s.added !== undefined ? { added: s.added } : {}),
    ...(s.removed !== undefined ? { removed: s.removed } : {}),
    ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
    ...(s.itemCount !== undefined ? { itemCount: s.itemCount } : {}),
    ...(s.attachments?.length ? { attachments: s.attachments } : {}),
    ...(hasHiddenText ? { detailPartial: true } : {}),
  };
}

/**
 * Last-resort trim that still preserves every segment's activity summary: keep the newest
 * `keepCount` steps individually and fold older steps into one synthetic summary step per segment
 * (instead of truncating steps and stripping segment.stepIds, which made old activity rows vanish).
 */
function rollupMessageActivityForTransport(
  m: SessionDetail['messages'][number],
  keepCount: number
): { steps: ExecutionStep[]; segments: MessageSegment[] | undefined } {
  const steps = m.steps || [];
  if (steps.length === 0) return { steps, segments: m.segments };
  if (steps.length <= keepCount) return { steps, segments: m.segments };
  // Viewed-image runs are tiny metadata that power the Codex image gallery; never fold them away.
  const pinnedImageIds = steps.filter((s) => s.kind === 'image_view').map((s) => s.id);
  const keepIds = new Set([...pinnedImageIds, ...steps.slice(-keepCount).map((s) => s.id)]);
  const stepById = new Map(steps.map((s) => [s.id, s]));
  const rollups: ExecutionStep[] = [];
  const usedDropped = new Set<string>();
  let rollupSeq = 0;
  const makeRollup = (dropped: ExecutionStep[], preferCodex = false): ExecutionStep | null => {
    const codexSummary = preferCodex ? summarizeCodexActivitySteps(dropped) : null;
    const summary = codexSummary?.text ? codexSummary : summarizeActivitySteps(dropped);
    if (!summary.text) return null;
    rollupSeq += 1;
    return {
      id: `rollup-${rollupSeq}`,
      kind: 'tool',
      title: summary.text,
      status: dropped.some((s) => s.status === 'error') ? 'error' : 'done',
      toolName: ACTIVITY_ROLLUP_TOOL_NAME,
    };
  };
  let segments = m.segments;
  if (segments && segments.length > 0) {
    segments = segments
      .map((seg) => {
        if (!seg.stepIds || seg.stepIds.length === 0) return seg;
        const keptIds: string[] = [];
        const dropped: ExecutionStep[] = [];
        for (const id of seg.stepIds) {
          if (keepIds.has(id)) keptIds.push(id);
          else {
            const st = stepById.get(id);
            if (st) {
              dropped.push(st);
              usedDropped.add(id);
            }
          }
        }
        if (dropped.length === 0) return seg;
        const rollup = makeRollup(dropped, seg.activity === 'tools');
        if (rollup) rollups.push(rollup);
        const nextIds = rollup ? [rollup.id, ...keptIds] : keptIds;
        return { ...seg, stepIds: nextIds.length > 0 ? nextIds : undefined };
      })
      .filter(
        (seg) =>
          Boolean(seg.text?.trim()) || Boolean(seg.stepIds?.length) || Boolean(seg.imageIdxs?.length)
      );
    if (segments.length === 0) segments = undefined;
  }
  // Steps not referenced by any segment (unsegmented turns) still get a rollup summary so
  // Turn activity does not silently lose the earlier work.
  const unreferencedDropped = steps.filter((s) => !keepIds.has(s.id) && !usedDropped.has(s.id));
  if (unreferencedDropped.length > 0) {
    const rollup = makeRollup(unreferencedDropped);
    if (rollup) rollups.push(rollup);
  }
  const kept = steps.filter((s) => keepIds.has(s.id));
  return { steps: [...rollups, ...kept], segments };
}

function fitSnapshotForTransport(snapshot: HostSnapshot): HostSnapshot {
  // Always trim previews on older sessions beyond top 40 to keep mobile sync snappy (~3-5x smaller JSON)
  let shrunk: HostSnapshot = {
    ...snapshot,
    sessions: snapshot.sessions.map((s, idx) =>
      idx < 40
        ? (s.preview && s.preview.length > 140 ? { ...s, preview: s.preview.slice(0, 140) } : s)
        : (s.preview ? { ...s, preview: '' } : s)
    ),
  };
  if (utf8Bytes(shrunk) <= MAX_SNAPSHOT_BYTES) return shrunk;
  // Stage 1: Trim remaining previews
  shrunk = {
    ...shrunk,
    sessions: shrunk.sessions.map((s) => ({ ...s, preview: '' })),
  };
  if (utf8Bytes(shrunk) <= MAX_SNAPSHOT_BYTES) return shrunk;
  // Stage 2: Keep most recent sessions while fitting under UTF-8 limit
  while (utf8Bytes(shrunk) > MAX_SNAPSHOT_BYTES && shrunk.sessions.length > 50) {
    shrunk = { ...shrunk, sessions: shrunk.sessions.slice(0, Math.floor(shrunk.sessions.length * 0.75)) };
  }
  return shrunk;
}

function stripAttachmentDataUrls(
  attachments: ExecutionStep['attachments'],
  keepInlineBudget = true
): ExecutionStep['attachments'] {
  if (!attachments?.length) return attachments;
  return attachments.map((a) => {
    if (!a.dataUrl) return a;
    if (a.thumbUrl || a.mediaId) return { ...a, dataUrl: undefined };
    if (keepInlineBudget && utf8Bytes(a.dataUrl) <= 56_000) return a;
    return { ...a, dataUrl: undefined };
  });
}

function stripStepAttachmentDataUrls(
  steps: ExecutionStep[] | undefined,
  keepInlineBudget = true
): ExecutionStep[] | undefined {
  if (!steps || !steps.some((s) => s.attachments?.length)) return steps;
  return steps.map((s) =>
    s.attachments?.length
      ? { ...s, attachments: stripAttachmentDataUrls(s.attachments, keepInlineBudget) }
      : s
  );
}

/** Guarantee any SessionDetail payload mathematically fits under Cloudflare's 1 MiB WS frame limit (UTF-8 bytes!) */
export function fitDetailForTransport(detail: SessionDetail): SessionDetail {
  // Never transmit duplicate activeSteps copy — ChatView reads messages[].steps + taskPlan + liveStatus
  // Also strip large inline dataUrls whenever lazy HTTP mediaId/thumbUrl is available!
  let shrunk: SessionDetail = {
    ...detail,
    activeSteps: undefined,
    messages: detail.messages.map((m) => ({
      ...m,
      ...(m.attachments?.length ? { attachments: stripAttachmentDataUrls(m.attachments) } : {}),
      ...(m.steps?.some((s) => s.attachments?.length)
        ? { steps: stripStepAttachmentDataUrls(m.steps) }
        : {}),
    })),
  };
  if (utf8Bytes(shrunk) <= SOFT_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 1: Strip large inline base64 dataUrls (keeping lazy mediaId/thumbUrl/fullUrl!) & verbose file diff text from older messages
  shrunk = {
    ...shrunk,
    messages: shrunk.messages.map((m, idx) => {
      const isRecent = idx >= shrunk.messages.length - 4;
      return {
        ...m,
        attachments: m.attachments?.map((a) => ({
          ...a,
          dataUrl: !a.thumbUrl && isRecent && a.dataUrl && utf8Bytes(a.dataUrl) <= 56_000 ? a.dataUrl : undefined,
          name: a.name || '图片附件',
        })),
        fileChanges: m.fileChanges?.map((fc) => ({
          ...fc,
          diff: isRecent && fc.diff ? compactUnifiedDiff(fc.diff, 1400) : undefined,
        })),
      };
    }),
  };
  if (utf8Bytes(shrunk) <= SOFT_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 2: Clear/truncate step detail & output while keeping the full step timeline so long Claude turns
  // keep their interleaved segment->step links (tool strips + Turn activity) intact.
  shrunk = {
    ...shrunk,
    messages: shrunk.messages.map((m, idx) => {
      if (!m.steps) return m;
      const isRecent = idx >= shrunk.messages.length - 4;
      const detailedFrom = m.steps.length - (isRecent ? 30 : 0);
      return {
        ...m,
        steps: m.steps.map((s, si) => {
          if (si >= detailedFrom) {
            return trimStepText(s, isRecent ? 600 : 120, isRecent ? 600 : 100);
          }
          // Keep compact previews for the two rows users expand most: Thinking chains and raw commands.
          if (s.kind === 'thinking' && s.detail) return trimStepText(s, 240, undefined);
          if (s.kind === 'command' && s.detail) return trimStepText(s, 120, undefined);
          return trimStepText(s, undefined, undefined);
        }),
      };
    }),
  };
  if (utf8Bytes(shrunk) <= MAX_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 2a: Still too large — slim older steps to timeline-essential fields (keeping every step id
  // and segment link) instead of dropping old steps.
  shrunk = {
    ...shrunk,
    messages: shrunk.messages.map((m, idx) => {
      if (!m.steps) return m;
      const isRecent = idx >= shrunk.messages.length - 4;
      const detailedFrom = m.steps.length - (isRecent ? 30 : 0);
      return {
        ...m,
        steps: m.steps.map((s, si) => (si >= detailedFrom ? s : compactOldStepForTransport(s))),
      };
    }),
  };
  if (utf8Bytes(shrunk) <= MAX_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 2b: Extreme turns — keep the newest steps individually and fold older steps into one
  // summary step per segment so every activity row still has a step to render.
  shrunk = {
    ...shrunk,
    messages: shrunk.messages.map((m, idx) => {
      if (!m.steps || m.steps.length === 0) return m;
      const isRecent = idx >= shrunk.messages.length - 4;
      const { steps, segments } = rollupMessageActivityForTransport(m, isRecent ? 30 : 15);
      return { ...m, steps, segments };
    }),
  };
  if (utf8Bytes(shrunk) <= MAX_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 3: Strip step detail/output on older messages (keep concise step titles!)
  shrunk = {
    ...shrunk,
    messages: shrunk.messages.map((m, idx) => {
      const isRecent = idx >= shrunk.messages.length - 2;
      return {
        ...m,
        steps: m.steps?.map((s) => trimStepText(s, isRecent ? 300 : undefined, isRecent ? 300 : undefined)),
      };
    }),
  };
  if (utf8Bytes(shrunk) <= MAX_WS_PAYLOAD_BYTES) return shrunk;

  // Stage 4: Progressively slice oldest messages off the front while keeping oldestIndex + hasMoreBefore accurate!
  while (utf8Bytes(shrunk) > MAX_WS_PAYLOAD_BYTES && shrunk.messages.length > 6) {
    const drop = Math.max(2, Math.floor(shrunk.messages.length / 4));
    shrunk = {
      ...shrunk,
      messages: shrunk.messages.slice(drop),
      oldestIndex: shrunk.oldestIndex + drop,
      hasMoreBefore: true,
    };
  }

  // Stage 5: Final safety cap on giant message bodies, steps and duplicate segment text
  if (utf8Bytes(shrunk) > MAX_WS_PAYLOAD_BYTES) {
    const capText = (text: string | undefined, cap: number) => (text ? text.slice(0, cap) : text);
    shrunk = {
      ...shrunk,
      messages: shrunk.messages.map((m) => {
        const rolled = rollupMessageActivityForTransport(m, 10);
        const steps = rolled.steps.map((s) => trimStepText(s, undefined, undefined));
        const segments = rolled.segments?.map((seg) =>
          seg.text !== undefined ? { ...seg, text: capText(seg.text, 12_000) } : seg
        );
        return {
          ...m,
          content: m.content.slice(0, 12_000),
          steps: steps?.map((s) =>
            s.attachments?.length
              ? { ...s, attachments: s.attachments.map((a) => ({ ...a, dataUrl: undefined })) }
              : s
          ),
          segments,
          fileChanges: m.fileChanges?.map((fc) => ({ ...fc, diff: undefined })),
          attachments: m.attachments?.map((a) => ({ ...a, dataUrl: undefined })),
        };
      }),
    };
  }

  // Guarantee the 680 KB WS frame budget even for giant text bodies / many segments
  let guard = 0;
  while (utf8Bytes(shrunk) > MAX_WS_PAYLOAD_BYTES && guard < 24) {
    guard++;
    if (shrunk.messages.length > 2) {
      const drop = Math.max(1, Math.floor(shrunk.messages.length / 2));
      shrunk = {
        ...shrunk,
        messages: shrunk.messages.slice(drop),
        oldestIndex: shrunk.oldestIndex + drop,
        hasMoreBefore: true,
      };
      continue;
    }
    const cap = Math.max(32, Math.floor(12_000 / Math.pow(2, guard)));
    if (cap <= 32) {
      shrunk = {
        ...shrunk,
        messages: shrunk.messages.map((m) => ({
          ...m,
          content: m.content.slice(0, 2000),
          steps: m.steps?.slice(-5).map((s) => ({
            id: s.id,
            kind: s.kind,
            title: (s.title || '').slice(0, 160),
            status: s.status,
            ...(s.detail || s.output || s.detailPartial ? { detailPartial: true } : {}),
          })),
          segments: undefined,
          fileChanges: undefined,
          attachments: undefined,
          deliverables: undefined,
        })),
        taskPlan: undefined,
        outputFiles: undefined,
        subagents: undefined,
        backgroundTasks: undefined,
      };
      break;
    }
    shrunk = {
      ...shrunk,
      messages: shrunk.messages.map((m) => {
        const segments = m.segments
          ?.map((seg) => (seg.text !== undefined ? { ...seg, text: seg.text.slice(0, cap) } : seg))
          .filter(
            (seg) =>
              Boolean(seg.text?.trim()) || Boolean(seg.stepIds?.length) || Boolean(seg.imageIdxs?.length)
          );
        return {
          ...m,
          content: m.content.slice(0, cap),
          segments: segments && segments.length > 0 ? segments : undefined,
        };
      }),
    };
  }
  if (utf8Bytes(shrunk) > MAX_WS_PAYLOAD_BYTES) {
    shrunk = {
      ...shrunk,
      messages: shrunk.messages.slice(-1).map((m) => ({
        ...m,
        content: m.content.slice(0, 1000),
        steps: undefined,
        segments: undefined,
        fileChanges: undefined,
        attachments: undefined,
        deliverables: undefined,
      })),
      taskPlan: undefined,
      outputFiles: undefined,
      subagents: undefined,
      backgroundTasks: undefined,
    };
  }
  return shrunk;
}

type RecentSendResult = { sessionId: string; detail?: SessionDetail };

interface RecentSendEntry {
  at: number;
  settled: boolean;
  promise?: Promise<RecentSendResult>;
  result?: RecentSendResult;
}

const SEND_DEDUPE_TTL_MS = 24 * 60 * 60_000;
const SEND_DEDUPE_MAX = 60;

export class HubBridgeClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private reconnectAttempt = 0;
  private wsHandshakeTimeoutMs = WS_HANDSHAKE_TIMEOUT_MS;
  private wsConnectWatchdogMs = WS_CONNECT_WATCHDOG_MS;
  private connectWatchdogTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private activeSessionTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastPongAt = 0;
  // Legacy primary subscription id (newest subscribed session); the full set lives in subscribedSessions
  // so multiple devices can watch different conversations at the same time.
  private subscribedSessionId: string | null = null;
  private subscribedSessions = new Map<string, SubscribedSessionState>();
  private lastSnapshot: HostSnapshot | null = null;
  private lastSentSnapshot: HostSnapshot | null = null;
  private hubSupportsSnapshotPatch = false;
  private lastSessionsByAgent: Partial<Record<AgentId, SessionSummary[]>> = {};
  private lastSnapshotHash = '';
  private cachedCaps: { fetchedAt: number; agents: Record<AgentId, AgentCapabilities> } | null = null;
  private inflightCaps: Promise<Record<AgentId, AgentCapabilities>> | null = null;
  private inflightSnapshot: Promise<HostSnapshot> | null = null;
  private inflightDetail = new Map<string, Promise<SessionDetail>>();
  private snapshotDirtyQueued = false;
  private pollingSessionIds = new Set<string>();
  private answeringSessionIds = new Set<string>();
  private answerEpoch = 0;
  private recentlyAnsweredQuestions = new Map<string, { id: string; until: number }>();
  // clientMsgId idempotency cache: a retry after a lost response returns the same accepted send.
  // In-flight entries are never evicted or expired; settled entries are persisted (without detail)
  // so a bridge restart or a late draft retry does not duplicate a message accepted by the desktop.
  private recentSends = new Map<string, RecentSendEntry>();
  private recentCreates = new Map<string, RecentSendEntry>();
  private readonly dedupeFilePath: string | null;
  private isWatchingActive = false;
  private stopped = false;
  private capWatchers: fs.FSWatcher[] = [];
  private capRefreshTimers = new Map<AgentId, NodeJS.Timeout>();
  private lastCapRefreshAt = new Map<AgentId, number>();
  private readonly uploads = new DesktopUploadManager();
  private readonly alertTracker = new SessionAlertTracker();
  private emittedAlerts = new Map<string, number>();

  constructor(
    private readonly config: BridgeConfig,
    private readonly adapters: Record<AgentId, DesktopAdapter>,
    opts?: { dedupeFilePath?: string }
  ) {
    this.dedupeFilePath = opts?.dedupeFilePath ?? null;
    this.loadRecentSendsFromDisk();
  }

  private loadRecentSendsFromDisk(): void {
    if (!this.dedupeFilePath) return;
    try {
      if (!fs.existsSync(this.dedupeFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.dedupeFilePath, 'utf8')) as Record<
        string,
        { at?: unknown; result?: { sessionId?: unknown } }
      >;
      const now = Date.now();
      const entries = Object.entries(raw || {})
        .filter(
          (e): e is [string, { at: number; result: { sessionId: string } }] =>
            Boolean(
              e[1] &&
                typeof e[1].at === 'number' &&
                e[1].result &&
                typeof e[1].result.sessionId === 'string' &&
                now - (e[1].at as number) < SEND_DEDUPE_TTL_MS
            )
        )
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, SEND_DEDUPE_MAX);
      for (const [key, v] of entries) {
        if (key.startsWith('create:')) {
          this.recentCreates.set(key.slice('create:'.length), {
            at: v.at,
            settled: true,
            result: { sessionId: v.result.sessionId },
          });
        } else {
          this.recentSends.set(key, { at: v.at, settled: true, result: { sessionId: v.result.sessionId } });
        }
      }
    } catch {}
  }

  private persistRecentSends(): void {
    if (!this.dedupeFilePath) return;
    try {
      const out: Record<string, { at: number; result: { sessionId: string } }> = {};
      const sendEntries = Array.from(this.recentSends.entries())
        .filter(([, v]) => v.settled && v.result)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, SEND_DEDUPE_MAX);
      for (const [key, v] of sendEntries) {
        out[key] = { at: v.at, result: { sessionId: v.result!.sessionId } };
      }
      const createEntries = Array.from(this.recentCreates.entries())
        .filter(([, v]) => v.settled && v.result)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 40);
      for (const [key, v] of createEntries) {
        out[`create:${key}`] = { at: v.at, result: { sessionId: v.result!.sessionId } };
      }
      const tmp = `${this.dedupeFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
      fs.renameSync(tmp, this.dedupeFilePath);
    } catch {}
  }

  private pruneRecentSends(now = Date.now()): void {
    let changed = false;
    for (const [key, v] of this.recentSends) {
      if (v.settled && now - v.at > SEND_DEDUPE_TTL_MS) {
        this.recentSends.delete(key);
        changed = true;
      }
    }
    if (this.recentSends.size > SEND_DEDUPE_MAX) {
      for (const [key, v] of this.recentSends) {
        if (this.recentSends.size <= SEND_DEDUPE_MAX) break;
        // In-flight entries are never evicted; settled entries go oldest-first.
        if (v.settled) {
          this.recentSends.delete(key);
          changed = true;
        }
      }
    }
    if (changed) this.persistRecentSends();
  }

  private collectActiveSessionIds(): string[] {
    const ids: string[] = [];
    for (const a of Object.values(this.adapters)) {
      try {
        const got = a.getActiveSessionIds?.();
        if (got && got.length > 0) ids.push(...got);
      } catch {}
    }
    return ids;
  }

  getStatus() {
    return {
      cloudConnected: this.connected,
      cloudWsUrl: this.config.cloudWsUrl,
      hostName: this.config.hostName,
      subscribedSessionId: this.subscribedSessionId,
      subscribedSessionIds: Array.from(this.getSubscribedSessionIds()),
      activeSessions: this.collectActiveSessionIds(),
      sessionCount: this.lastSnapshot?.sessions.length ?? 0,
      updatedAt: this.lastSnapshot?.updatedAt ?? 0,
      agents: this.lastSnapshot
        ? Object.fromEntries(
            Object.entries(this.lastSnapshot.agents).map(([k, v]) => [
              k,
              { available: v.available, statusDetail: v.statusDetail, models: v.models.length, projects: v.projects.length },
            ])
          )
        : {},
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    const events = {
      onSessionUpdated: (detail: SessionDetail) => {
        if (this.getSubscribedState(detail.summary.id)) {
          this.pushSessionUpdate(detail);
        }
      },
      onSnapshotDirty: () => {
        this.pushSnapshotSoon();
      },
      onAlertEvent: (event: BridgeAlertEvent) => {
        this.emitAlert(event);
      },
      onSessionRead: (sessionId: string, ts: number) => {
        this.alertTracker.markRead(sessionId, ts);
        this.send({ type: 'session_read', sessionId, ts });
      },
      isSessionSubscribed: (sessionId: string) => this.connected && Boolean(this.getSubscribedState(sessionId)),
    };

    await Promise.all(Object.values(this.adapters).map((a) => a.start(events).catch(() => {})));
    this.connect();
    this.buildSnapshot(true).catch(() => {});
    this.startCapabilityWatchers();

    this.scheduleNextSnapshotPoll();
    this.scheduleNextSessionPoll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.connectWatchdogTimer) clearTimeout(this.connectWatchdogTimer);
    this.connectWatchdogTimer = null;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    if (this.activeSessionTimer) clearTimeout(this.activeSessionTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const t of this.capRefreshTimers.values()) clearTimeout(t);
    this.capRefreshTimers.clear();
    for (const state of this.subscribedSessions.values()) this.cleanupSubscribedState(state);
    this.subscribedSessions.clear();
    this.subscribedSessionId = null;
    for (const w of this.capWatchers) {
      try {
        w.close();
      } catch {}
    }
    this.capWatchers = [];
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.uploads.disposeAll();
    mediaStore.dispose();
    disposePdfRenderWorker();
    await Promise.all(Object.values(this.adapters).map((a) => a.stop().catch(() => {})));
  }

  // ---- Subscribed sessions (multi-device) state & live watchers ----

  private newSubscribedState(): SubscribedSessionState {
    return { status: 'idle', hasRunningSubagents: false, lastDetailHash: '', lastPollAt: 0, unwatch: null, watchTimer: null, watchTarget: null };
  }

  private cleanupSubscribedState(state: SubscribedSessionState): void {
    state.unwatch?.();
    state.unwatch = null;
    state.watchTarget = null;
    if (state.watchTimer) {
      clearTimeout(state.watchTimer);
      state.watchTimer = null;
    }
  }

  private getSubscribedSessionIds(): Set<string> {
    const out = new Set(this.subscribedSessions.keys());
    if (this.subscribedSessionId) out.add(this.subscribedSessionId);
    return out;
  }

  /** State for a subscribed session; lazily accepts legacy direct `subscribedSessionId` assignments. */
  private getSubscribedState(sid: string): SubscribedSessionState | undefined {
    const existing = this.subscribedSessions.get(sid);
    if (existing) return existing;
    if (this.subscribedSessionId === sid) {
      const created = this.newSubscribedState();
      this.subscribedSessions.set(sid, created);
      return created;
    }
    return undefined;
  }

  private setSubscribedSessionList(rawIds: string[]): string[] {
    const valid: string[] = [];
    for (const raw of rawIds) {
      if (typeof raw !== 'string') continue;
      if (!parsePrefixedSessionId(raw)) continue;
      if (valid.includes(raw)) continue;
      valid.push(raw);
      if (valid.length >= 16) break;
    }
    const next = new Set(valid);
    for (const [sid, state] of Array.from(this.subscribedSessions.entries())) {
      if (next.has(sid)) continue;
      this.cleanupSubscribedState(state);
      this.subscribedSessions.delete(sid);
    }
    for (const sid of valid) {
      if (!this.subscribedSessions.has(sid)) this.subscribedSessions.set(sid, this.newSubscribedState());
      this.updateSubscribedWatcher(sid);
    }
    this.subscribedSessionId = valid.length > 0 ? valid[valid.length - 1] : null;
    if (valid.length > 0) this.scheduleNextSessionPoll();
    return valid;
  }

  private addSubscribedSession(sid: string): SubscribedSessionState | null {
    if (!parsePrefixedSessionId(sid)) return null;
    let state = this.subscribedSessions.get(sid);
    if (!state) {
      state = this.newSubscribedState();
      this.subscribedSessions.set(sid, state);
      this.updateSubscribedWatcher(sid);
    }
    this.subscribedSessionId = sid;
    this.scheduleNextSessionPoll();
    return state;
  }

  private removeSubscribedSession(sid: string): void {
    const state = this.subscribedSessions.get(sid);
    if (state) {
      this.cleanupSubscribedState(state);
      this.subscribedSessions.delete(sid);
    }
    if (this.subscribedSessionId === sid) {
      const remaining = Array.from(this.subscribedSessions.keys());
      this.subscribedSessionId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
  }

  private updateSubscribedWatcher(sid: string): void {
    const state = this.subscribedSessions.get(sid);
    if (!state || state.watchTarget === sid) return;
    if (state.unwatch) {
      try {
        state.unwatch();
      } catch {}
      state.unwatch = null;
    }
    if (state.watchTimer) {
      clearTimeout(state.watchTimer);
      state.watchTimer = null;
    }
    state.watchTarget = sid;
    const parsed = parsePrefixedSessionId(sid);
    if (!parsed) return;
    const adapter = this.adapters[parsed.agent];
    if (!adapter?.watchSession) return;
    try {
      state.unwatch = adapter.watchSession(parsed.nativeId, () => {
        if (this.stopped || state.watchTimer || !this.subscribedSessions.has(sid)) return;
        // Coalesce bursts of filesystem events (transcript + companion files + streaming writes) into
        // one poll with a minimum gap, instead of stacking polls every ~200ms.
        const wait = Math.max(140, 520 - (Date.now() - state.lastPollAt));
        state.watchTimer = setTimeout(() => {
          state.watchTimer = null;
          if (this.subscribedSessions.has(sid) && this.connected) {
            this.pollSubscribedSession(sid).catch(() => {});
          }
        }, wait);
      });
    } catch {
      state.unwatch = null;
    }
  }

  // ---- Project/folder & model list real-time refresh (fs watch on each agent's own project sources) ----

  private startCapabilityWatchers(): void {
    const home = os.homedir();
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
    const dirs: Array<{ dir: string; recursive: boolean; agent: AgentId; match?: RegExp }> = [
      { dir: path.join(home, 'ClaudeProjects'), recursive: false, agent: 'claude' },
      { dir: resolveDefaultProjectsRoot(), recursive: false, agent: 'claude' },
      { dir: path.join(localApp, 'Claude-3p', 'claude-code-sessions'), recursive: true, agent: 'claude' },
      // Watch CC Switch + ~/.claude/settings.json so switching Claude Desktop model routes refreshes mobile immediately.
      { dir: path.join(home, '.cc-switch'), recursive: false, agent: 'claude', match: /live-state\.json|settings\.json|cc-switch\.db/i },
      { dir: path.join(home, '.claude'), recursive: false, agent: 'claude', match: /^settings\.json$/i },
      // Watch Antigravity Orchestrator/model preferences so desktop changes sync to mobile immediately.
      { dir: path.join(home, '.gemini', 'config'), recursive: false, agent: 'antigravity', match: /^config\.json$/i },
      { dir: path.join(home, '.gemini', 'antigravity'), recursive: false, agent: 'antigravity', match: /^antigravity_state\.pbtxt$/i },
      // Codex Desktop persists its project list / workspace roots in ~/.codex/.codex-global-state.json (+ config.toml defaults)
      { dir: codexHome, recursive: false, agent: 'codex', match: /global-state|config\.toml/i },
    ];
    for (const { dir: d, recursive, agent, match } of dirs) {
      if (!fs.existsSync(d)) continue;
      try {
        const w = fs.watch(d, { recursive, persistent: false }, (_event, filename) => {
          if (match && filename && !match.test(String(filename))) return;
          this.scheduleCapabilityRefresh(agent);
        });
        w.on('error', () => {});
        this.capWatchers.push(w);
      } catch {}
    }
  }

  private scheduleCapabilityRefresh(agent: AgentId): void {
    if (this.stopped || this.capRefreshTimers.has(agent)) return;
    const timer = setTimeout(() => {
      this.capRefreshTimers.delete(agent);
      this.lastCapRefreshAt.set(agent, Date.now());
      this.refreshAgentCapabilities(agent).catch(() => {});
    }, 900);
    timer.unref?.();
    this.capRefreshTimers.set(agent, timer);
  }

  /**
   * Refresh capabilities for all agents after a phone-initiated refresh (throttled per agent).
   * Antigravity projects live in the language server (no file to watch), so pull-to-refresh + the periodic
   * 60s stale-while-revalidate are its refresh triggers; Claude/Codex additionally have fs watchers above.
   */
  private refreshAllAgentCapabilities(): void {
    if (this.stopped || !this.cachedCaps) return;
    const now = Date.now();
    for (const agent of Object.keys(this.adapters) as AgentId[]) {
      if (this.capRefreshTimers.has(agent)) continue;
      const last = this.lastCapRefreshAt.get(agent) || 0;
      if (now - last < 2000) continue;
      this.lastCapRefreshAt.set(agent, now);
      this.refreshAgentCapabilities(agent).catch(() => {});
    }
  }

  private async refreshAgentCapabilities(agent: AgentId): Promise<void> {
    try {
      if (!this.cachedCaps) {
        await this.getAgentsCapabilities(false).catch(() => null);
        if (!this.cachedCaps) return;
      }
      const caps = await this.adapters[agent].getCapabilities();
      if (this.stopped || !this.cachedCaps) return;
      if (JSON.stringify(this.cachedCaps.agents[agent]) === JSON.stringify(caps)) return;
      this.cachedCaps.agents[agent] = caps;
      if (this.lastSnapshot) {
        this.lastSnapshot = {
          ...this.lastSnapshot,
          agents: { ...this.lastSnapshot.agents, [agent]: caps },
          updatedAt: Date.now(),
        };
        const fitted = fitSnapshotForTransport(this.lastSnapshot);
        this.lastSnapshotHash = this.snapshotSignature(this.lastSnapshot);
        this.sendSnapshotUpdate(fitted);
      }
    } catch {}
  }

  private scheduleNextSnapshotPoll(): void {
    if (this.stopped) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    // Active background watcher (independent of phone WS!):
    // Poll fast (2.5s) whenever any session is running/waiting or recently sent; calm (8s) when idle!
    const hasActive = this.alertTracker.hasAnyActiveOrRecentSend();
    const delay = hasActive ? 2500 : Math.min(8000, Math.max(5000, this.config.pollIntervalMs * 2));
    this.snapshotTimer = setTimeout(async () => {
      if (this.connected) {
        await this.refreshAndPushSnapshot(false, false).catch(() => {});
        await this.pollBackgroundActiveSessions().catch(() => {});
      }
      this.scheduleNextSnapshotPoll();
    }, delay);
  }

  private async pollBackgroundActiveSessions(): Promise<void> {
    if (this.isWatchingActive || !this.lastSnapshot) return;
    const subscribedIds = this.getSubscribedSessionIds();
    const activeSessions = this.lastSnapshot.sessions
      .filter(
        (s) =>
          (s.status === 'running' || s.status === 'waiting' || Boolean(s.hasRunningSubagents)) &&
          !subscribedIds.has(s.id)
      )
      .slice(0, 3);
    if (activeSessions.length === 0) return;
    this.isWatchingActive = true;
    try {
      for (const s of activeSessions) {
        const parsed = parsePrefixedSessionId(s.id);
        if (!parsed) continue;
        const detail = await this.adapters[parsed.agent].getSessionDetail(parsed.nativeId, { limit: 40 }).catch(() => null);
        if (!detail) continue;
        const { alert, readSyncedAt } = this.alertTracker.observe(detail.summary, { source: 'detail' });
        if (readSyncedAt) {
          this.send({ type: 'session_read', sessionId: detail.summary.id, ts: readSyncedAt });
        }
        if (alert) {
          // Push fresh detail to Cloud DO cache BEFORE firing push notification so tapping opens fresh output immediately!
          this.send({ type: 'session_update', detail: fitDetailForTransport(detail) });
          this.emitAlert(alert);
        }
      }
    } finally {
      this.isWatchingActive = false;
    }
  }

  private scheduleNextSessionPoll(): void {
    if (this.stopped) return;
    if (this.activeSessionTimer) clearTimeout(this.activeSessionTimer);
    // Poll fast (1.2s) when any subscribed session OR any of its subagents is running/waiting; calm (4s) when idle!
    const anyActive = Array.from(this.subscribedSessions.values()).some(
      (s) => s.status === 'running' || s.status === 'waiting' || s.hasRunningSubagents
    );
    const delay = anyActive ? 1200 : 4000;
    this.activeSessionTimer = setTimeout(async () => {
      if (this.getSubscribedSessionIds().size > 0 && this.connected) {
        await this.pollSubscribedSession().catch(() => {});
      }
      this.scheduleNextSessionPoll();
    }, delay);
  }

  private send(msg: BridgeToHubMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const raw = JSON.stringify(msg);
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > 950_000) {
      console.warn(`[bridge] oversized WS frame (${bytes} UTF-8 bytes, type=${msg.type})`);
      if (msg.type === 'rpc_response') {
        try {
          this.ws.send(
            JSON.stringify({
              type: 'rpc_response',
              reqId: msg.reqId,
              ok: false,
              error: '会话数据过大，请重试或缩小加载窗口',
            } satisfies BridgeToHubMessage)
          );
        } catch {}
      }
      return false;
    }
    try {
      this.ws.send(raw);
      return true;
    } catch {
      return false;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    if (!this.config.bridgeToken) {
      console.error('[bridge] BRIDGE_TOKEN is not configured; waiting before connecting...');
      this.scheduleReconnect();
      return;
    }

    let url: URL;
    let socket: WebSocket;
    try {
      url = new URL(this.config.cloudWsUrl);
      socket = new WebSocket(url.toString(), {
        headers: {
          Authorization: `Bearer ${this.config.bridgeToken}`,
          'User-Agent': 'MultiAgent-Bridge/1.0',
        },
        handshakeTimeout: this.wsHandshakeTimeoutMs,
      });
    } catch (err) {
      console.error('[bridge] ws connect setup failed:', err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    let connectTimedOut = false;
    if (this.connectWatchdogTimer) clearTimeout(this.connectWatchdogTimer);
    const watchdog = setTimeout(() => {
      if (this.connectWatchdogTimer === watchdog) this.connectWatchdogTimer = null;
      if (this.ws !== socket || socket.readyState === WebSocket.OPEN) return;
      connectTimedOut = true;
      console.warn(`[bridge] ws connect timed out after ${this.wsConnectWatchdogMs}ms — retrying`);
      try {
        socket.terminate();
      } catch {}
      this.scheduleReconnect();
    }, this.wsConnectWatchdogMs);
    this.connectWatchdogTimer = watchdog;
    const clearWatchdog = () => {
      clearTimeout(watchdog);
      if (this.connectWatchdogTimer === watchdog) this.connectWatchdogTimer = null;
    };

    socket.on('open', async () => {
      clearWatchdog();
      if (this.ws !== socket) {
        try {
          socket.close();
        } catch {}
        return;
      }
      this.connected = true;
      this.reconnectAttempt = 0;
      this.lastPongAt = Date.now();
      // Every fresh DO connection starts with a full snapshot; patch mode is enabled only after hub_hello.
      this.hubSupportsSnapshotPatch = false;
      this.lastSentSnapshot = null;
      console.log(`[bridge] connected to ${url.origin}${url.pathname}`);
      this.send({
        type: 'hello',
        hostName: this.config.hostName,
        bridgeVersion: '1.0.0',
        updatedAt: Date.now(),
        capabilities: { multiSubscribe: true },
      });
      this.startHeartbeat(socket);
      // One fresh snapshot per (re)connect: sending lastSnapshot first duplicated the exact payload the
      // forced refresh immediately re-sent (extra DO write + broadcast on every reconnect).
      this.refreshAndPushSnapshot(true, false).catch(() => {});
    });

    socket.on('message', async (raw, isBinary) => {
      this.lastPongAt = Date.now();
      if (isBinary) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (buf.length >= 8 && buf[0] === 0x4d && buf[1] === 0x41 && buf[2] === 0x47 && buf[3] === 0x42) {
          const metaLen = buf.readUInt32BE(4);
          if (8 + metaLen <= buf.length) {
            let meta: { reqId: string; uploadId: string; offset: number };
            try {
              meta = JSON.parse(buf.subarray(8, 8 + metaLen).toString('utf8')) as {
                reqId: string;
                uploadId: string;
                offset: number;
              };
            } catch {
              return;
            }
            try {
              const data = this.uploads.writeChunkBuffer({
                uploadId: meta.uploadId,
                offset: meta.offset,
                data: buf.subarray(8 + metaLen),
              });
              this.send({ type: 'rpc_response', reqId: meta.reqId, ok: true, data });
            } catch (err) {
              this.send({
                type: 'rpc_response',
                reqId: meta.reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        return;
      }
      let msg: HubToBridgeMessage;
      try {
        msg = JSON.parse(raw.toString()) as HubToBridgeMessage;
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        this.send({ type: 'pong', ts: msg.ts });
        return;
      }
      if (msg.type === 'pong') {
        this.lastPongAt = Date.now();
        return;
      }
      if (msg.type === 'hub_hello') {
        this.hubSupportsSnapshotPatch = Boolean(msg.capabilities?.snapshotPatch);
        return;
      }
      if (msg.type === 'request_snapshot') {
        // DO could not apply a patch (e.g. base mismatch after restart): resend a full snapshot.
        void this.refreshAndPushSnapshot(true, false, true).catch(() => {});
        return;
      }
      if (msg.type === 'rpc_request') {
        await this.handleRpc(msg.reqId, msg.method, msg.params);
      }
    });

    socket.on('close', (code) => {
      clearWatchdog();
      if (this.ws !== socket) return;
      this.connected = false;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.ws = null;
      console.log(`[bridge] disconnected (${code}), reconnecting...`);
      this.scheduleReconnect();
    });

    socket.on('error', (err) => {
      if (this.ws !== socket) return;
      this.connected = false;
      if (!connectTimedOut) console.error(`[bridge] ws error: ${err.message}`);
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      // If no message/pong received for > 32s, treat socket as half-open zombie and reconnect immediately!
      if (Date.now() - this.lastPongAt > 32_000) {
        console.warn('[bridge] heartbeat timeout — terminating zombie socket to reconnect');
        try {
          socket.terminate();
        } catch {}
        return;
      }
      this.send({ type: 'ping', ts: Date.now() });
    }, 12_000);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    // Fast first retry (~0.4s) so brief network/path blips heal after ~1-3s instead of ~8-10s.
    const base = Math.min(6000, 400 * Math.pow(1.6, this.reconnectAttempt++));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private sendBinaryMediaResponse(reqId: string, bytes: Buffer, mimeType: string, name: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const metaBuf = Buffer.from(JSON.stringify({ reqId, ok: true, mimeType, name }), 'utf8');
    const totalLen = 8 + metaBuf.length + bytes.length;
    if (totalLen > MAX_MEDIA_FRAME_BYTES) {
      this.send({
        type: 'rpc_response',
        reqId,
        ok: false,
        error: '图片体积超出传输限制，请在电脑端查看原图',
      });
      return false;
    }
    const frame = Buffer.allocUnsafe(totalLen);
    frame[0] = 0x4d; // M
    frame[1] = 0x41; // A
    frame[2] = 0x47; // G
    frame[3] = 0x52; // R
    frame.writeUInt32BE(metaBuf.length, 4);
    metaBuf.copy(frame, 8);
    bytes.copy(frame, 8 + metaBuf.length);
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private emitAlert(event: BridgeAlertEvent): void {
    const now = Date.now();
    const dedupeKey =
      event.kind === 'needs_input'
        ? `input:${event.sessionId}:${event.body.slice(0, 80)}`
        : `done:${event.sessionId}`;
    const ttlMs = event.kind === 'needs_input' ? 60_000 : 8_000;
    const prevTs = this.emittedAlerts.get(dedupeKey);
    if (prevTs && now - prevTs < ttlMs) return;
    if (this.emittedAlerts.size > 200) {
      for (const [k, ts] of this.emittedAlerts.entries()) {
        if (now - ts > 60 * 60_000) this.emittedAlerts.delete(k);
      }
    }
    this.emittedAlerts.set(dedupeKey, now);
    this.send({ type: 'alert_event', event });
  }

  private handleObservedTransition(
    s: SessionSummary,
    source: 'snapshot' | 'detail',
    readyDetail?: SessionDetail
  ): void {
    const { alert, readSyncedAt } = this.alertTracker.observe(s, { source });
    if (readSyncedAt) {
      this.send({ type: 'session_read', sessionId: s.id, ts: readSyncedAt });
    }
    if (!alert) return;

    if (readyDetail) {
      this.send({ type: 'session_update', detail: fitDetailForTransport(readyDetail) });
      this.emitAlert(alert);
      return;
    }

    // When completion or needs_input is detected from a snapshot poll, pre-fetch & push fresh detail FIRST
    // so tapping the notification opens the completed output immediately instead of stale cached running state!
    const parsed = parsePrefixedSessionId(s.id);
    if (!parsed) {
      this.emitAlert(alert);
      return;
    }
    void this.adapters[parsed.agent]
      .getSessionDetail(parsed.nativeId, { limit: 60 })
      .then((fresh) => {
        this.send({ type: 'session_update', detail: fitDetailForTransport(fresh) });
        // Double-check fresh status before blasting alert (prevents stale snapshot jitter)
        if (alert.kind === 'completed' && fresh.summary.status === 'running') {
          this.alertTracker.observe(fresh.summary, { source: 'detail' });
          return;
        }
        const refinedAlert: BridgeAlertEvent =
          alert.kind === 'needs_input' && fresh.needsInput?.title
            ? {
                ...alert,
                body: `${fresh.summary.title || s.title} · ${fresh.needsInput.title}`,
                sessionTitle: fresh.summary.title || s.title || alert.sessionTitle,
              }
            : alert;
        this.emitAlert(refinedAlert);
      })
      .catch(() => {
        this.emitAlert(alert);
      });
  }

  private detectSnapshotAlerts(sessions: SessionSummary[]): void {
    for (const s of sessions) {
      this.handleObservedTransition(s, 'snapshot');
    }
    if (!this.alertTracker.isSeeded() && sessions.length > 0) {
      this.alertTracker.markSeeded();
    }
  }

  private async fetchFreshCapabilities(): Promise<Record<AgentId, AgentCapabilities>> {
    if (this.inflightCaps) return this.inflightCaps;
    const run = (async () => {
      const entries = await Promise.all(
        (['antigravity', 'claude', 'codex'] as AgentId[]).map(async (id) => {
          const previous = this.cachedCaps?.agents[id];
          const caps = await withTimeout(
            this.adapters[id].getCapabilities(),
            ADAPTER_CAPS_TIMEOUT_MS,
            `${id}.getCapabilities`
          ).catch((e): AgentCapabilities => {
            // Keep the last known capabilities for a transient adapter failure/timeout: wiping them
            // made one agent show unavailable with empty models/projects for a full refresh cycle.
            if (previous) {
              console.warn(
                `[bridge] ${id} getCapabilities failed; keeping last known capabilities: ${e instanceof Error ? e.message : String(e)}`
              );
              return previous;
            }
            return {
              agent: id,
              displayName: id,
              available: false,
              statusDetail: e instanceof Error ? e.message : 'Adapter error',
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
          });
          return [id, caps] as const;
        })
      );
      const agents = Object.fromEntries(entries) as Record<AgentId, AgentCapabilities>;
      this.cachedCaps = { fetchedAt: Date.now(), agents };
      return agents;
    })();
    this.inflightCaps = run;
    try {
      return await run;
    } finally {
      if (this.inflightCaps === run) this.inflightCaps = null;
    }
  }

  /** Client-supplied projectPath is only honored when it matches a project the desktop agents actually know about. */
  private async resolveTrustedProjectPath(projectPath?: string): Promise<string | undefined> {
    if (typeof projectPath !== 'string' || !projectPath.trim()) return undefined;
    const wanted = projectPath.trim();
    if (!isPlausibleProjectPath(wanted)) return undefined;
    // Claude's virtual "无项目" scratch workspaces are valid session cwds even though they are not in caps.projects.
    if (isClaudeScratchWorkspacePath(wanted)) return wanted;
    let agents: Record<AgentId, AgentCapabilities>;
    try {
      agents = await this.getAgentsCapabilities(false);
    } catch {
      return undefined;
    }
    const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
    const target = norm(wanted);
    for (const caps of Object.values(agents)) {
      for (const proj of caps.projects || []) {
        if (proj.path && norm(proj.path) === target) return wanted;
      }
    }
    return undefined;
  }

  private async getAgentsCapabilities(force: boolean): Promise<Record<AgentId, AgentCapabilities>> {
    if (!force && this.cachedCaps) {
      // Stale-while-revalidate: never block Home refresh waiting on slow quota/capability probes!
      if (Date.now() - this.cachedCaps.fetchedAt >= 60_000 && !this.inflightCaps) {
        void this.fetchFreshCapabilities()
          .then((agents) => {
            if (this.lastSnapshot) {
              this.lastSnapshot = { ...this.lastSnapshot, agents, updatedAt: Date.now() };
              this.lastSnapshotHash = this.snapshotSignature(this.lastSnapshot);
              this.sendSnapshotUpdate(fitSnapshotForTransport(this.lastSnapshot));
            }
          })
          .catch(() => {});
      }
      return this.cachedCaps.agents;
    }
    return this.fetchFreshCapabilities();
  }

  async buildSnapshot(forceCaps = false): Promise<HostSnapshot> {
    if (this.inflightSnapshot && !forceCaps) {
      return this.inflightSnapshot;
    }

    const run = (async () => {
      const [agents, sessionLists] = await Promise.all([
        this.getAgentsCapabilities(forceCaps),
        Promise.all(
          (['antigravity', 'claude', 'codex'] as AgentId[]).map(async (id) => {
            try {
              const list = await withTimeout(
                this.adapters[id].listSessions(),
                ADAPTER_LIST_TIMEOUT_MS,
                `${id}.listSessions`
              );
              this.lastSessionsByAgent[id] = list;
              return list;
            } catch (err) {
              console.warn(
                `[bridge] ${id} listSessions failed/timed out; using last known sessions: ${err instanceof Error ? err.message : String(err)}`
              );
              return this.lastSessionsByAgent[id] || [];
            }
          })
        ),
      ]);

      const allSessions = sessionLists.flat().sort((a, b) => b.updatedAt - a.updatedAt);

      const snapshot: HostSnapshot = {
        hostName: this.config.hostName,
        bridgeVersion: '1.0.0',
        online: true,
        updatedAt: Date.now(),
        agents,
        sessions: allSessions,
        recentAgent: allSessions[0]?.agent || 'antigravity',
      };
      this.lastSnapshot = snapshot;
      this.detectSnapshotAlerts(allSessions);
      return snapshot;
    })();

    this.inflightSnapshot = run;
    try {
      return await run;
    } finally {
      if (this.inflightSnapshot === run) {
        this.inflightSnapshot = null;
        if (this.snapshotDirtyQueued && !this.stopped) {
          this.snapshotDirtyQueued = false;
          setTimeout(() => {
            if (this.stopped) return;
            if (this.inflightSnapshot) {
              this.snapshotDirtyQueued = true;
              return;
            }
            this.refreshAndPushSnapshot(false, false).catch(() => {});
          }, 0);
        }
      }
    }
  }

  private getCloudHttpOrigin(): string {
    const u = new URL(this.config.cloudWsUrl);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    return u.origin;
  }

  private pushSnapshotSoon(): void {
    if (this.stopped || !this.connected) return;
    if (this.inflightSnapshot) {
      this.snapshotDirtyQueued = true;
      return;
    }
    this.refreshAndPushSnapshot(false, false).catch(() => {});
  }

  private snapshotSignature(snapshot: HostSnapshot): string {
    return JSON.stringify({
      s: snapshot.sessions.map((x) => sessionSummaryListSignature(x)),
      a: Object.values(snapshot.agents).map((x) => [
        x.agent,
        x.available,
        x.models.map((m) => m.id).join(','),
        x.projects.map((p) => `${p.id}:${p.name}`).join(','),
        x.defaultModelId || '',
        x.recentProjectId || '',
        x.currentPermissionModeId || '',
      ]),
    });
  }

  /** Send a fitted snapshot as a compact summary patch when the DO supports it, else a full state frame. */
  private sendSnapshotUpdate(fitted: HostSnapshot, opts?: { forceFull?: boolean }): boolean {
    const MAX_PATCH_BYTES = 180_000;
    if (this.hubSupportsSnapshotPatch && !opts?.forceFull && this.lastSentSnapshot) {
      const diff = diffHostSnapshots(this.lastSentSnapshot, fitted);
      const patch: SnapshotPatchData = {
        updatedAt: fitted.updatedAt,
        upserts: diff.upserts,
        removedIds: diff.removedIds,
        ...(diff.agents !== undefined ? { agents: diff.agents } : {}),
        ...(diff.recentAgent !== undefined ? { recentAgent: diff.recentAgent } : {}),
        ...(diff.hostName !== undefined ? { hostName: diff.hostName } : {}),
        ...(diff.bridgeVersion !== undefined ? { bridgeVersion: diff.bridgeVersion } : {}),
        ...(diff.online !== undefined ? { online: diff.online } : {}),
      };
      const baseCount = this.lastSentSnapshot.sessions.length;
      const tooLarge =
        estimatePatchBytes(patch.upserts, patch.removedIds, patch) > MAX_PATCH_BYTES ||
        patch.upserts.length > 200 ||
        (baseCount > 40 && patch.upserts.length > Math.max(40, Math.floor(baseCount * 0.5)));
      if (!tooLarge) {
        const sent = this.send({
          type: 'snapshot_patch',
          baseUpdatedAt: this.lastSentSnapshot.updatedAt,
          patch,
        });
        if (sent) {
          this.lastSentSnapshot = fitted;
          return true;
        }
        // Fall through to a full frame if the patch could not be delivered.
      }
    }
    if (this.send({ type: 'snapshot', snapshot: fitted })) {
      this.lastSentSnapshot = fitted;
      return true;
    }
    return false;
  }

  async refreshAndPushSnapshot(
    forcePush: boolean,
    forceCaps = false,
    forceFull = false
  ): Promise<{ snapshot: HostSnapshot; pushed: boolean }> {
    const snapshot = await this.buildSnapshot(forceCaps);
    const sig = this.snapshotSignature(snapshot);
    const fitted = fitSnapshotForTransport(snapshot);
    let pushed = false;
    if (forcePush || forceFull || sig !== this.lastSnapshotHash) {
      this.lastSnapshotHash = sig;
      pushed = this.sendSnapshotUpdate(fitted, { forceFull });
    }
    return { snapshot: fitted, pushed };
  }

  private pushSessionUpdate(detail: SessionDetail): void {
    const safeDetail = fitDetailForTransport(detail);
    const sid = safeDetail.summary.id;
    const state = this.getSubscribedState(sid);
    if (!state) return;
    const answered = this.recentlyAnsweredQuestions.get(sid);
    if (answered) {
      if (Date.now() > answered.until) {
        this.recentlyAnsweredQuestions.delete(sid);
      } else if (safeDetail.pendingQuestion?.id === answered.id) {
        return;
      }
    }
    const prevStatus = state.status;
    const hadRunningSubagents = state.hasRunningSubagents;
    state.status = safeDetail.summary.status;
    state.hasRunningSubagents = Boolean(safeDetail.subagents?.some((x) => x.status === 'running'));
    const becameActive =
      prevStatus !== 'running' &&
      prevStatus !== 'waiting' &&
      (state.status === 'running' || state.status === 'waiting');
    if (becameActive || (!hadRunningSubagents && state.hasRunningSubagents)) {
      // Turn or background subagent started: switch to the fast 1.2s poll immediately.
      this.scheduleNextSessionPoll();
    }
    const lastMsg = safeDetail.messages[safeDetail.messages.length - 1];
    const lastStep = lastMsg?.steps?.[lastMsg.steps.length - 1];
    const sig = JSON.stringify({
      id: safeDetail.summary.id,
      tl: safeDetail.summary.title,
      st: safeDetail.summary.status,
      up: safeDetail.summary.updatedAt,
      mLen: safeDetail.messages.length,
      last: lastMsg?.content.length ?? 0,
      lastMeta: lastMsg
        ? `${lastMsg.id}:${lastMsg.timestamp}:${lastMsg.durationMs ?? ''}:${lastMsg.turnStartedAt ?? ''}:${lastMsg.turnFinal === false ? 0 : 1}:${lastMsg.steer ? 1 : 0}:${lastMsg.pending ? 1 : 0}`
        : '',
      ats: safeDetail.activeTurnStartedAt ?? 0,
      seg:
        lastMsg?.segments
          ?.map(
            (s) =>
              `${(s.text || '').length}:${s.role || ''}:${s.activity || ''}:${s.stepIds?.length ?? 0}:${
                s.stepIds?.[s.stepIds.length - 1] || ''
              }:${s.imageIdxs?.length ?? 0}:${s.imageIdxs?.join('.') || ''}`
          )
          .join(',') || '',
      fold: lastMsg?.workedForFold ? 1 : 0,
      att:
        lastMsg?.attachments
          ?.map((a) => `${a.mediaId || a.thumbUrl || a.fullUrl || a.sourcePath || ''}:${a.name || ''}:${a.kind}`)
          .join('|') || '',
      deliv:
        lastMsg?.deliverables
          ?.map((d) => `${d.path}:${d.sizeBytes ?? ''}`)
          .join('|') || '',
      steps: lastMsg?.steps?.length ?? 0,
      lastStepSt: lastStep?.status ?? '',
      lastStepLen: lastStep?.detail?.length ?? 0,
      lastStepOut: lastStep?.output?.length ?? 0,
      lastStepMeta: lastStep
        ? `${lastStep.kind}:${lastStep.title}:${lastStep.itemCount ?? 0}:${lastStep.attachments?.length ?? 0}`
        : '',
      img:
        lastMsg?.steps
          ?.filter((s) => s.kind === 'image_view')
          .map((s) => `${s.id}:${s.title}:${s.itemCount ?? 0}:${s.attachments?.length ?? 0}`)
          .join('|') || '',
      cw: safeDetail.contextWindow?.usedTokens ?? 0,
      cwm: safeDetail.contextWindow?.maxTokens ?? 0,
      ls: safeDetail.liveStatus || '',
      tp: safeDetail.taskPlan?.map((x) => `${x.status}:${x.title}`).join('|') || '',
      sa:
        safeDetail.subagents
          ?.map(
            (x) =>
              `${x.id}:${x.status}:${x.role}:${(x.preview || '').slice(0, 80)}:${(x.promptPreview || '').slice(0, 40)}:${x.agentId || ''}:${x.sessionId || ''}:${x.updatedAt || 0}`
          )
          .join('|') || '',
      bg:
        safeDetail.backgroundTasks
          ?.map(
            (x) =>
              `${x.id}:${x.status}:${x.taskId || ''}:${x.startedAt || 0}:${x.completedAt || 0}:${x.title}:${
                (x.preview || '').length
              }:${x.command?.length || 0}:${x.outputPath || ''}`
          )
          .join('|') || '',
      ni: safeDetail.needsInput?.title || '',
      pq: safeDetail.pendingQuestion
        ? `${safeDetail.pendingQuestion.id}:${safeDetail.pendingQuestion.source}:${safeDetail.pendingQuestion.answerable ? 1 : 0}:${safeDetail.pendingQuestion.title}:${safeDetail.pendingQuestion.readonlyReason || ''}:${safeDetail.pendingQuestion.ask || ''}`
        : '',
      of: safeDetail.outputFiles?.length ?? 0,
      la: safeDetail.limitAlert ? `${safeDetail.limitAlert.kind}:${safeDetail.limitAlert.message.slice(0, 60)}` : '',
      int: safeDetail.summary.interrupted ? 1 : 0,
      unr: safeDetail.summary.unread === undefined ? '' : safeDetail.summary.unread ? 1 : 0,
    });
    if (sig !== state.lastDetailHash) {
      state.lastDetailHash = sig;
      this.send({ type: 'session_update', detail: safeDetail });
    }
    this.handleObservedTransition(safeDetail.summary, 'detail', safeDetail);
  }

  /** Share concurrent identical detail reads (RPC + subscribed poll + watcher) instead of stacking them. */
  private getAdapterDetail(
    agent: AgentId,
    nativeId: string,
    opts: GetSessionDetailOptions
  ): Promise<SessionDetail> {
    const key = `${agent}:${nativeId}:${opts.limit ?? ''}:${opts.beforeIndex ?? ''}:${this.answerEpoch}`;
    const existing = this.inflightDetail.get(key);
    if (existing) return existing;
    let tracked: Promise<SessionDetail>;
    tracked = this.adapters[agent].getSessionDetail(nativeId, opts).finally(() => {
      if (this.inflightDetail.get(key) === tracked) this.inflightDetail.delete(key);
    });
    this.inflightDetail.set(key, tracked);
    return tracked;
  }

  private async pollSubscribedSession(onlySid?: string): Promise<void> {
    const targets = onlySid ? [onlySid] : Array.from(this.getSubscribedSessionIds());
    for (const sid of targets) {
      const state = this.getSubscribedState(sid);
      if (!state || this.pollingSessionIds.has(sid) || this.answeringSessionIds.has(sid)) continue;
      const parsed = parsePrefixedSessionId(sid);
      if (!parsed) continue;
      const epochAtStart = this.answerEpoch;
      this.pollingSessionIds.add(sid);
      try {
        const detail = await this.getAdapterDetail(parsed.agent, parsed.nativeId, { limit: 60 });
        if (epochAtStart !== this.answerEpoch || this.answeringSessionIds.has(sid) || !this.getSubscribedState(sid)) {
          continue;
        }
        this.pushSessionUpdate(detail);
      } catch {
        // transient adapter error for one session must not stop polling the other subscribed sessions
      } finally {
        this.pollingSessionIds.delete(sid);
        state.lastPollAt = Date.now();
      }
    }
  }

  private async handleRpc(reqId: string, method: BridgeRpcMethod, params: unknown): Promise<void> {
    try {
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
      let data: unknown;

      if (method === 'refresh_snapshot') {
        // Fast path: immediately refresh live session lists using cached capabilities (~0.4-0.6s);
        // stale capabilities refresh asynchronously in background via getAgentsCapabilities(false)
        const startedAt = Date.now();
        const hubBaseUpdatedAt = typeof p.baseUpdatedAt === 'number' ? p.baseUpdatedAt : undefined;
        const forceFull =
          hubBaseUpdatedAt !== undefined &&
          (!this.lastSentSnapshot || this.lastSentSnapshot.updatedAt !== hubBaseUpdatedAt);
        const { snapshot, pushed } = await this.refreshAndPushSnapshot(true, !this.cachedCaps, forceFull);
        this.refreshAllAgentCapabilities();
        console.log(
          `[bridge] refresh_snapshot ${Date.now() - startedAt}ms sessions=${snapshot.sessions.length} pushed=${pushed} full=${forceFull}`
        );
        // The WS push already carries the snapshot/patch to the DO (frames on one socket are ordered, so
        // the DO applies it before this RPC reply). Avoid echoing the whole ~300KB snapshot back over the
        // RPC + HTTP response: only attach it as a fallback when the WS frame could not be sent.
        data = pushed
          ? { ok: true, updatedAt: snapshot.updatedAt, sessionCount: snapshot.sessions.length }
          : snapshot;
      } else if (method === 'get_media') {
        const mediaId = typeof p.mediaId === 'string' ? p.mediaId.trim() : '';
        if (!/^m_[0-9a-f]{12,24}$/i.test(mediaId)) throw new Error('Invalid mediaId');
        const media = await mediaStore.getMediaBytes(mediaId, Boolean(p.thumb), Boolean(p.preferWebp));
        this.sendBinaryMediaResponse(reqId, media.bytes, media.mimeType, media.name);
        return;
      } else if (method === 'subscribe_session') {
        // Legacy single-subscription call (kept for older DOs / tests).
        const sid = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : null;
        if (sid) {
          const ids = this.setSubscribedSessionList([sid]);
          data = { subscribed: ids[0] || null };
        } else {
          this.setSubscribedSessionList([]);
          data = { subscribed: null };
        }
      } else if (method === 'subscribe_sessions') {
        const raw = Array.isArray(p.sessionIds) ? p.sessionIds.filter((x): x is string => typeof x === 'string') : [];
        const ids = this.setSubscribedSessionList(raw);
        data = { subscribedSessionIds: ids };
      } else if (method === 'get_session_detail') {
        const parsed = parsePrefixedSessionId(String(p.sessionId || ''));
        if (!parsed) throw new Error('Invalid sessionId');
        const opts: GetSessionDetailOptions = {
          limit: typeof p.limit === 'number' && p.limit > 0 ? Math.min(300, Math.floor(p.limit)) : 60,
        };
        if (typeof p.beforeIndex === 'number' && p.beforeIndex >= 0) opts.beforeIndex = p.beforeIndex;
        const rawDetail = await this.getAdapterDetail(parsed.agent, parsed.nativeId, opts);
        const detailState = this.getSubscribedState(String(p.sessionId || ''));
        if (detailState) {
          detailState.status = rawDetail.summary.status;
          detailState.hasRunningSubagents = Boolean(
            rawDetail.subagents?.some((x) => x.status === 'running') ||
              rawDetail.backgroundTasks?.some((x) => x.status === 'running')
          );
          if (
            rawDetail.summary.status === 'running' ||
            rawDetail.summary.status === 'cancelling' ||
            detailState.hasRunningSubagents
          ) {
            this.scheduleNextSessionPoll();
          }
        }
        data = fitDetailForTransport(rawDetail);
      } else if (method === 'get_step_detail') {
        // Lazy full-text fetch for a single step whose detail was trimmed by fitDetailForTransport
        // (e.g. long thinking chains). Works uniformly for all three adapters via getSessionDetail.
        const parsed = parsePrefixedSessionId(String(p.sessionId || ''));
        if (!parsed) throw new Error('Invalid sessionId');
        const messageId = typeof p.messageId === 'string' ? p.messageId.trim().slice(0, 300) : '';
        const stepId = typeof p.stepId === 'string' ? p.stepId.trim().slice(0, 300) : '';
        const kind = typeof p.kind === 'string' ? p.kind.trim().slice(0, 32) : '';
        const detailPrefix = typeof p.detailPrefix === 'string' ? p.detailPrefix.slice(0, 300) : '';
        if (!messageId || !stepId) throw new Error('messageId and stepId required');
        // Step IDs can shift between adapter reads (e.g. Claude live `cc-live-*` → persisted `cc-think-*`,
        // Codex live RPC ids ↔ rollout ids), so fall back to stepId-only then content-prefix matching.
        const findExactStep = (detail: SessionDetail): ExecutionStep | undefined =>
          detail.messages.find((m) => m.id === messageId)?.steps?.find((s) => s.id === stepId);
        const findFallbackStep = (detail: SessionDetail): ExecutionStep | undefined => {
          // Step ids are only unique per message (e.g. Claude `cc-think-0-0` repeats across turns),
          // so prefer the candidate whose preview text (and kind) matches before falling back to id alone.
          const allSteps = detail.messages.flatMap((m) => m.steps || []);
          const inMessageSteps = detail.messages.find((m) => m.id === messageId)?.steps;
          const pick = (cands: ExecutionStep[]) => cands.find((s) => inMessageSteps?.includes(s)) || cands[0];
          const matchesHint = (s: ExecutionStep) =>
            (!kind || s.kind === kind) &&
            (!detailPrefix || (typeof s.detail === 'string' && s.detail.startsWith(detailPrefix)));
          const sameId = allSteps.filter((s) => s.id === stepId);
          if (detailPrefix) {
            const sameIdHinted = sameId.filter(matchesHint);
            if (sameIdHinted.length) return pick(sameIdHinted);
            const prefixMatches = allSteps.filter(matchesHint);
            if (prefixMatches.length) return pick(prefixMatches);
          }
          if (sameId.length) {
            const sameKind = kind ? sameId.filter((s) => s.kind === kind) : [];
            return pick(sameKind.length ? sameKind : sameId);
          }
          return undefined;
        };
        let raw = await this.getAdapterDetail(parsed.agent, parsed.nativeId, { limit: 60 });
        let step = findExactStep(raw);
        if (!step) {
          // The message may sit earlier than the last 60 (loaded via "load earlier") — scan the full session
          // for an exact id match before accepting any heuristic fallback from the recent window.
          raw = await this.getAdapterDetail(parsed.agent, parsed.nativeId, {});
          step = findExactStep(raw);
        }
        if (!step) step = findFallbackStep(raw);
        if (!step) throw new Error('未找到该步骤（会话可能已更新）');
        const detailClamp = clampJsonUtf8(step.detail, MAX_STEP_DETAIL_BYTES);
        const outputClamp = clampJsonUtf8(step.output, MAX_STEP_DETAIL_BYTES);
        const truncated = detailClamp.truncated || outputClamp.truncated;
        const result: StepDetailResult = {
          title: step.title,
          ...(detailClamp.value !== undefined ? { detail: detailClamp.value } : {}),
          ...(outputClamp.value !== undefined ? { output: outputClamp.value } : {}),
          ...(truncated ? { detailPartial: true } : {}),
        };
        data = result;
      } else if (method === 'send_message') {
        const payload = p as unknown as SendMessagePayload;
        const parsed = parsePrefixedSessionId(payload.sessionId || '');
        if (!parsed) throw new Error('Invalid sessionId');
        if (payload.autoResume && parsed.agent !== 'claude') throw new Error('自动续跑仅支持 Claude 会话');
        if (!payload.text?.trim() && !(payload.images?.length) && !(payload.desktopImages?.length) && !payload.autoResume) {
          throw new Error('Message text or image required');
        }
        const clientMsgId =
          typeof payload.clientMsgId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(payload.clientMsgId)
            ? payload.clientMsgId
            : '';
        const dedupeKey = clientMsgId ? `${payload.sessionId}|${clientMsgId}` : '';
        const cached = dedupeKey ? this.recentSends.get(dedupeKey) : undefined;
        const cachedUsable = Boolean(cached && (!cached.settled || Date.now() - cached.at < SEND_DEDUPE_TTL_MS));
        if (cached && !cachedUsable && dedupeKey) {
          this.recentSends.delete(dedupeKey);
          this.persistRecentSends();
        }
        let res: RecentSendResult;
        if (cached && cachedUsable) {
          // Retry of an already accepted (or still in-flight) send: replay the result instead of sending twice.
          if (cached.result) res = cached.result;
          else if (cached.promise) res = await cached.promise;
          else res = { sessionId: payload.sessionId };
        } else {
          const runSend = (async () => {
            const prevSnap = this.lastSnapshot?.sessions.find((s) => s.id === payload.sessionId);
            this.alertTracker.markSent(payload.sessionId, Date.now(), prevSnap?.updatedAt, prevSnap?.messageCount);
            const sendState = this.addSubscribedSession(payload.sessionId);
            if (sendState) {
              sendState.status = 'running';
              sendState.lastDetailHash = '';
            }
            // Invalidate in-flight detail polls started before this send so a stale pre-send transcript
            // snapshot can't overwrite or flicker the optimistic bubble.
            this.answerEpoch++;
            this.scheduleNextSnapshotPoll();
            this.scheduleNextSessionPoll();
            const out = await this.adapters[parsed.agent].sendMessage(parsed.nativeId, payload);
            // The send is already accepted by the desktop; post-send bookkeeping must never turn it into a
            // failure that drops the idempotency entry.
            try {
              this.pushSnapshotSoon();
            } catch {}
            return { sessionId: out.sessionId, detail: out.detail };
          })();
          if (dedupeKey) {
            const rec: RecentSendEntry = { at: Date.now(), settled: false, promise: runSend };
            this.recentSends.set(dedupeKey, rec);
            void runSend.then(
              (result) => {
                if (this.recentSends.get(dedupeKey) !== rec) return;
                rec.settled = true;
                rec.at = Date.now();
                rec.result = result;
                rec.promise = undefined;
                this.pruneRecentSends();
                this.persistRecentSends();
              },
              () => {
                if (this.recentSends.get(dedupeKey) === rec) this.recentSends.delete(dedupeKey);
              }
            );
            this.pruneRecentSends();
          }
          res = await runSend;
        }
        data = { sessionId: res.sessionId, detail: res.detail ? fitDetailForTransport(res.detail) : undefined };
      } else if (method === 'create_session') {
        const payload = p as unknown as CreateSessionPayload;
        const adapter = this.adapters[payload.agent];
        if (!adapter) throw new Error(`Unsupported agent: ${String(payload.agent)}`);
        if (!payload.text?.trim() && !(payload.images?.length) && !(payload.desktopImages?.length)) {
          throw new Error('Initial message is required');
        }
        // A new session's cwd must be a known project (or empty for the virtual no-project option), not
        // an arbitrary client-supplied directory — same trust boundary as file preview.
        let trustedProjectPath: string | undefined;
        if (typeof payload.projectPath === 'string' && payload.projectPath.trim()) {
          trustedProjectPath = await this.resolveTrustedProjectPath(payload.projectPath);
          if (!trustedProjectPath) {
            throw new Error('项目路径不在已知项目列表中，请刷新项目列表后重试');
          }
        }
        const safePayload: CreateSessionPayload = {
          ...payload,
          ...(trustedProjectPath ? { projectPath: trustedProjectPath } : { projectPath: undefined }),
        };
        const clientCreateId =
          typeof payload.clientCreateId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(payload.clientCreateId)
            ? payload.clientCreateId
            : '';
        const createKey = clientCreateId ? `${payload.agent}|${clientCreateId}` : '';
        const cachedCreate = createKey ? this.recentCreates.get(createKey) : undefined;
        const createUsable = Boolean(cachedCreate && (!cachedCreate.settled || Date.now() - cachedCreate.at < SEND_DEDUPE_TTL_MS));
        if (cachedCreate && !createUsable && createKey) {
          this.recentCreates.delete(createKey);
          this.persistRecentSends();
        }
        let created: RecentSendResult;
        if (cachedCreate && createUsable) {
          if (cachedCreate.result) created = cachedCreate.result;
          else if (cachedCreate.promise) created = await cachedCreate.promise;
          else throw new Error('创建会话状态异常，请重试');
        } else {
          const runCreate = (async (): Promise<RecentSendResult> => {
            this.answerEpoch++;
            const out = await adapter.createSession(safePayload);
            try {
              this.alertTracker.markSent(out.sessionId, Date.now(), 0, 0);
              const createdState = this.addSubscribedSession(out.sessionId);
              if (createdState) {
                createdState.status = 'running';
                createdState.lastDetailHash = '';
              }
              this.scheduleNextSnapshotPoll();
              this.scheduleNextSessionPoll();
              this.pushSnapshotSoon();
            } catch {}
            return { sessionId: out.sessionId, detail: out.detail };
          })();
          if (createKey) {
            const rec: RecentSendEntry = { at: Date.now(), settled: false, promise: runCreate };
            this.recentCreates.set(createKey, rec);
            void runCreate.then(
              (result) => {
                if (this.recentCreates.get(createKey) !== rec) return;
                rec.settled = true;
                rec.at = Date.now();
                rec.result = result;
                rec.promise = undefined;
                if (this.recentCreates.size > 60) {
                  for (const [k, v] of this.recentCreates.entries()) {
                    if (v.settled && this.recentCreates.size > 40) this.recentCreates.delete(k);
                  }
                }
                this.persistRecentSends();
              },
              () => {
                if (this.recentCreates.get(createKey) === rec) this.recentCreates.delete(createKey);
              }
            );
          }
          created = await runCreate;
        }
        data = { sessionId: created.sessionId, detail: created.detail ? fitDetailForTransport(created.detail) : undefined };
      } else if (method === 'cancel_turn') {
        const sid = String(p.sessionId || '');
        const parsed = parsePrefixedSessionId(sid);
        if (!parsed) throw new Error('Invalid sessionId');
        this.alertTracker.markCancelled(sid, Date.now());
        await this.adapters[parsed.agent].cancelTurn(parsed.nativeId);
        this.pushSnapshotSoon();
        data = { ok: true };
      } else if (method === 'answer_question') {
        const payload = p as unknown as AnswerQuestionPayload;
        const parsed = parsePrefixedSessionId(payload.sessionId || '');
        if (!parsed) throw new Error('Invalid sessionId');
        const adapter = this.adapters[parsed.agent];
        if (!adapter.answerQuestion) {
          throw new Error(`${parsed.agent} 暂不支持在手机端回答该问题`);
        }
        const answerState = this.addSubscribedSession(payload.sessionId);
        if (answerState) answerState.lastDetailHash = '';
        this.answerEpoch++;
        this.answeringSessionIds.add(payload.sessionId);
        try {
          await adapter.answerQuestion(parsed.nativeId, payload);
          if (payload.questionId) {
            this.recentlyAnsweredQuestions.set(payload.sessionId, {
              id: payload.questionId,
              until: Date.now() + 15_000,
            });
          }
        } finally {
          this.answeringSessionIds.delete(payload.sessionId);
        }
        // The adapter already pushed the fresh detail via onSessionUpdated (WS session_update).
        // Keep this RPC response tiny so a slow phone link isn't sent the full session detail twice per answer.
        this.pushSnapshotSoon();
        data = { ok: true };
      } else if (method === 'edit_message') {
        const payload = p as unknown as EditMessagePayload;
        const parsed = parsePrefixedSessionId(payload.sessionId || '');
        if (!parsed) throw new Error('Invalid sessionId');
        const adapter = this.adapters[parsed.agent];
        if (!adapter.editMessage) {
          throw new Error(`${parsed.agent} 暂不支持编辑消息`);
        }
        const prevSnap = this.lastSnapshot?.sessions.find((s) => s.id === payload.sessionId);
        this.alertTracker.markSent(payload.sessionId, Date.now(), prevSnap?.updatedAt, prevSnap?.messageCount);
        const editState = this.addSubscribedSession(payload.sessionId);
        if (editState) {
          editState.status = 'running';
          editState.lastDetailHash = '';
        }
        this.scheduleNextSnapshotPoll();
        this.scheduleNextSessionPoll();
        this.answerEpoch++;
        this.answeringSessionIds.add(payload.sessionId);
        let res: { detail?: SessionDetail };
        try {
          res = await adapter.editMessage(parsed.nativeId, payload);
        } finally {
          this.answeringSessionIds.delete(payload.sessionId);
        }
        data = { ok: true, detail: res.detail ? fitDetailForTransport(res.detail) : undefined };
        this.pushSnapshotSoon();
      } else if (method === 'mark_session_read') {
        const sid = String(p.sessionId || '');
        const parsed = parsePrefixedSessionId(sid);
        if (!parsed) throw new Error('Invalid sessionId');
        const ts = Date.now();
        this.alertTracker.markRead(sid, ts);
        // Fast ack: acknowledge the phone immediately and sync the desktop read receipt / snapshot in the
        // background so opening a conversation never waits on slow adapter read writes.
        data = { ok: true, ts };
        void (async () => {
          try {
            await this.adapters[parsed.agent].markRead?.(parsed.nativeId);
          } catch (err) {
            // Best-effort desktop read sync: log sanitized reason so failures are diagnosable without leaking data.
            const reason = err instanceof Error ? err.message.slice(0, 160) : 'unknown error';
            console.warn(`[bridge] mark_read failed for ${parsed.agent} (${sid}): ${reason}`);
          }
          // Re-poll subscribed detail so phone UI reflects the desktop read state without waiting.
          if (this.getSubscribedState(sid)) {
            void this.pollSubscribedSession(sid).catch(() => {});
          }
          void this.refreshAndPushSnapshot(false, false).catch(() => {});
        })();
      } else if (method === 'mark_sessions_read') {
        const rawIds = Array.isArray(p.sessionIds) ? p.sessionIds : [];
        const grouped = new Map<AgentId, string[]>();
        const validSids: string[] = [];
        const seen = new Set<string>();
        for (const raw of rawIds) {
          if (typeof raw !== 'string' || seen.has(raw) || validSids.length >= 1000) continue;
          const parsed = parsePrefixedSessionId(raw);
          if (!parsed) continue;
          seen.add(raw);
          validSids.push(raw);
          const nativeIds = grouped.get(parsed.agent) || [];
          if (!nativeIds.includes(parsed.nativeId)) nativeIds.push(parsed.nativeId);
          grouped.set(parsed.agent, nativeIds);
        }
        const ts = Date.now();
        for (const sid of validSids) this.alertTracker.markRead(sid, ts);
        // Fast ack like mark_session_read; desktop canonical read sync runs in the background so one tap on the
        // phone never waits on dozens of adapter RPCs/writes.
        data = { ok: true, ts, count: validSids.length };
        if (validSids.length > 0) {
          const subscribedAffected = validSids.filter((sid) => Boolean(this.getSubscribedState(sid)));
          void (async () => {
            await Promise.all(
              Array.from(grouped.entries()).map(async ([agent, nativeIds]) => {
                const adapter = this.adapters[agent];
                if (adapter.markManyRead) {
                  try {
                    await adapter.markManyRead(nativeIds);
                  } catch (err) {
                    const reason = err instanceof Error ? err.message.slice(0, 160) : 'unknown error';
                    console.warn(`[bridge] mark_sessions_read batch failed for ${agent}: ${reason}`);
                  }
                  return;
                }
                if (!adapter.markRead) return;
                let failed = 0;
                for (const nativeId of nativeIds) {
                  try {
                    await adapter.markRead(nativeId);
                  } catch (err) {
                    failed++;
                    const reason = err instanceof Error ? err.message.slice(0, 160) : 'unknown error';
                    console.warn(`[bridge] mark_read failed for ${agent} (${nativeId}): ${reason}`);
                  }
                }
                if (failed > 0) {
                  console.warn(`[bridge] mark_sessions_read: ${failed}/${nativeIds.length} failed for ${agent}`);
                }
              })
            );
            for (const sid of subscribedAffected) {
              void this.pollSubscribedSession(sid).catch(() => {});
            }
            void this.refreshAndPushSnapshot(false, false).catch(() => {});
          })();
        }
      } else if (method === 'ask_side_question') {
        const payload = p as unknown as SideQuestionPayload;
        const parsed = parsePrefixedSessionId(payload.sessionId || '');
        if (!parsed) throw new Error('Invalid sessionId');
        const adapter = this.adapters[parsed.agent];
        if (!adapter.askSideQuestion) {
          throw new Error(`${parsed.agent} 暂不支持 Side Question`);
        }
        data = await adapter.askSideQuestion(parsed.nativeId, payload);
      } else if (method === 'annotate_session') {
        const payload = p as unknown as AnnotateSessionPayload;
        const parsed = parsePrefixedSessionId(payload.sessionId || '');
        if (!parsed) throw new Error('Invalid sessionId');
        await this.adapters[parsed.agent].annotateSession(parsed.nativeId, payload);
        data = { ok: true };
      } else if (method === 'delete_session') {
        const sid = String(p.sessionId || '');
        const parsed = parsePrefixedSessionId(sid);
        if (!parsed) throw new Error('Invalid sessionId');
        this.alertTracker.deleteSession(sid);
        await this.adapters[parsed.agent].deleteSession(parsed.nativeId);
        this.removeSubscribedSession(sid);
        void this.refreshAndPushSnapshot(true, false).catch(() => {});
        data = { ok: true };
      } else if (method === 'set_permission_mode') {
        const agent = String(p.agent || '') as AgentId;
        const permissionModeId = typeof p.permissionModeId === 'string' ? p.permissionModeId.trim() : '';
        const sid = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : null;
        const adapter = this.adapters[agent];
        if (!adapter || !permissionModeId) throw new Error('Invalid agent or permissionModeId');
        const parsed = sid ? parsePrefixedSessionId(sid) : null;
        const nativeId = parsed && parsed.agent === agent ? parsed.nativeId : null;
        if (adapter.setPermissionMode) {
          data = await adapter.setPermissionMode(nativeId, permissionModeId);
        } else {
          data = { permissionModeId };
        }
        this.cachedCaps = null;
        void this.refreshAndPushSnapshot(true, true).catch(() => {});
        if (nativeId && sid && this.getSubscribedState(sid)) {
          void this.adapters[agent]
            .getSessionDetail(nativeId, { limit: 60 })
            .then((d) => this.pushSessionUpdate(d))
            .catch(() => {});
        }
      } else if (method === 'list_folders') {
        data = listDesktopFolders({
          path: typeof p.path === 'string' ? p.path : '',
          showHidden: p.showHidden === true,
        });
      } else if (method === 'create_folder') {
        data = createDesktopFolder({
          parentPath: String(p.parentPath || ''),
          name: String(p.name || ''),
        });
      } else if (method === 'create_project') {
        const agent = String(p.agent || '') as AgentId;
        const adapter = this.adapters[agent];
        if (!adapter) throw new Error(`Unsupported agent: ${String(p.agent || '')}`);
        if (!adapter.createProject) throw new Error(`${agent} 暂不支持新建项目`);
        const folderPath = typeof p.folderPath === 'string' && p.folderPath.trim() ? p.folderPath.trim() : undefined;
        const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : undefined;
        if (!folderPath && !name) throw new Error('缺少项目文件夹路径或名称');
        // A client-registered project path also widens file-preview trust, so validate it here too.
        if (folderPath && !isPlausibleProjectPath(folderPath)) {
          throw new Error('该项目文件夹路径不被允许');
        }
        const project = await adapter.createProject({ folderPath, name });
        this.cachedCaps = null;
        await this.refreshAndPushSnapshot(true, true).catch(() => {});
        data = { project };
      } else if (method === 'file_preview') {
        data = await previewDesktopFile({
          filePath: String(p.filePath || ''),
          projectPath: await this.resolveTrustedProjectPath(typeof p.projectPath === 'string' ? p.projectPath : undefined),
          hintDirs: Array.isArray(p.hintDirs) ? p.hintDirs.map(String) : undefined,
        });
      } else if (method === 'file_pdf_page') {
        data = await renderDesktopPdfPage({
          filePath: String(p.filePath || ''),
          page: Number(p.page || 1),
          projectPath: await this.resolveTrustedProjectPath(typeof p.projectPath === 'string' ? p.projectPath : undefined),
        });
      } else if (method === 'file_pdf_pages') {
        data = await renderDesktopPdfPages({
          filePath: String(p.filePath || ''),
          pages: Array.isArray(p.pages) ? p.pages.map(Number) : [],
          projectPath: await this.resolveTrustedProjectPath(typeof p.projectPath === 'string' ? p.projectPath : undefined),
        });
      } else if (method === 'file_download_prep') {
        data = await prepareDesktopFileDownload({
          filePath: String(p.filePath || ''),
          projectPath: await this.resolveTrustedProjectPath(typeof p.projectPath === 'string' ? p.projectPath : undefined),
          r2Available: Boolean(p.r2Available),
          cloudBaseUrl: this.getCloudHttpOrigin(),
          bridgeToken: this.config.bridgeToken,
        });
      } else if (method === 'upload_start') {
        data = this.uploads.start({
          name: String(p.name || 'file'),
          mimeType: typeof p.mimeType === 'string' ? p.mimeType : undefined,
          totalSize: Number(p.totalSize || 0),
        });
      } else if (method === 'upload_chunk') {
        data = this.uploads.writeChunk({
          uploadId: String(p.uploadId || ''),
          offset: Number(p.offset || 0),
          base64: String(p.base64 || ''),
        });
      } else if (method === 'upload_finish') {
        data = this.uploads.finish(String(p.uploadId || ''));
      } else if (method === 'upload_abort') {
        data = this.uploads.abort(String(p.uploadId || ''));
      } else if (method === 'upload_pull_r2') {
        const r2Key = String(p.r2Key || '');
        const uuid = r2Key.startsWith('tmp/') ? r2Key.slice(4) : r2Key;
        if (!/^[0-9a-f-]{36}$/i.test(uuid)) {
          throw new Error('Invalid R2 key');
        }
        const downloadUrl = `${this.getCloudHttpOrigin()}/api/bridge/r2/${uuid}`;
        data = await this.uploads.pullFromUrl({
          url: downloadUrl,
          authHeader: `Bearer ${this.config.bridgeToken}`,
          name: String(p.name || 'upload.bin'),
          mimeType: typeof p.mimeType === 'string' ? p.mimeType : undefined,
          totalSize: Number(p.totalSize || 0),
        });
      } else {
        throw new Error(`Unknown RPC method: ${String(method)}`);
      }

      this.send({ type: 'rpc_response', reqId, ok: true, data });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[bridge] rpc ${String(method)} failed: ${message.slice(0, 180)}`);
      this.send({ type: 'rpc_response', reqId, ok: false, error: message });
    }
  }
}
