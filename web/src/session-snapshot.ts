import { sessionSummaryListSignature } from '@shared/format';
import type { HostSnapshot, RunStatus, SessionDetail, SessionSummary } from '@shared/protocol';

export const OPTIMISTIC_RUNNING_TTL_MS = 15_000;

export function isActiveRunStatus(status: RunStatus): boolean {
  return status === 'running' || status === 'waiting' || status === 'cancelling';
}

/** Matches the Home row/group unread-dot rule: running/waiting sessions show their own status, not an unread dot. */
export function canShowSessionUnreadDot(session: Pick<SessionSummary, 'status' | 'hasRunningSubagents'>): boolean {
  return (
    session.status !== 'running' &&
    session.status !== 'cancelling' &&
    session.status !== 'waiting' &&
    !session.hasRunningSubagents
  );
}

function sortSessionsByUpdatedAt(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Optimistic "this session just started running" overlay. It keeps Home (and ChatView's list-derived state)
 * showing the running spinner immediately after send / answer / edit, even before the bridge snapshot arrives,
 * and ignores stale pre-send snapshots (same updatedAt as before the action) while the mark is alive.
 */
export interface OptimisticRunningMark {
  sessionId: string;
  startedAt: number;
  optimisticUpdatedAt: number;
  baselineUpdatedAt: number;
  /** Keep the optimistic running state at least this long before trusting a progressed idle snapshot
   *  (covers adapters whose list API briefly lags after a send). */
  minVisibleUntil: number;
  expiresAt: number;
  clearPending: boolean;
  confirmedActive: boolean;
  prevSession: SessionSummary | null;
  /** Summary used to keep a just-created session visible if an older snapshot arrives without it. */
  optimisticSummary?: SessionSummary;
}

export function patchSnapshotSession(
  snapshot: HostSnapshot | null,
  sessionId: string,
  patch: Partial<SessionSummary>
): HostSnapshot | null {
  if (!snapshot) return snapshot;
  const idx = snapshot.sessions.findIndex((s) => s.id === sessionId);
  if (idx < 0) return snapshot;
  const existing = snapshot.sessions[idx];
  const next: SessionSummary = { ...existing, ...patch };
  if (sessionSummaryListSignature(existing) === sessionSummaryListSignature(next)) return snapshot;
  const sessions = snapshot.sessions.slice();
  sessions[idx] = next;
  return { ...snapshot, sessions: sortSessionsByUpdatedAt(sessions) };
}

/** Patch unread flags for a batch of sessions in one immutable snapshot update (one-click mark all read). */
export function patchSnapshotSessionsUnread(
  snapshot: HostSnapshot | null,
  sessionIds: Iterable<string>,
  unread: boolean
): HostSnapshot | null {
  if (!snapshot) return snapshot;
  const targets = sessionIds instanceof Set ? sessionIds : new Set(sessionIds);
  let changed = false;
  const sessions = snapshot.sessions.map((s) => {
    if (!targets.has(s.id) || s.unread === unread) return s;
    changed = true;
    return { ...s, unread };
  });
  return changed ? { ...snapshot, sessions } : snapshot;
}

export interface UnreadSyncState {
  /** Last observed status per session, used to detect running/waiting/cancelling -> idle completions. */
  statuses: Map<string, string>;
  /** False until the first snapshot has seeded `statuses` (no completion is inferred from the seed). */
  seeded: boolean;
  /** After a phone-side read: ignore authoritative unread=true frames until this time (stale pre-read snapshots). */
  readSuppressedUntil: Map<string, number>;
  /**
   * The session's `updatedAt` observed when the phone marked it read. While the suppression window is active,
   * an authoritative unread=true frame whose `updatedAt` advanced past this baseline is a genuine new reply
   * (a stale pre-read snapshot keeps the old `updatedAt`), so it must not be swallowed by the window.
   */
  readBaselineUpdatedAt: Map<string, number>;
  /** After "Mark as Unread": keep the local dot until the authoritative snapshot agrees or this time passes. */
  unreadHoldUntil: Map<string, number>;
}

export function createUnreadSyncState(): UnreadSyncState {
  return {
    statuses: new Map(),
    seeded: false,
    readSuppressedUntil: new Map(),
    readBaselineUpdatedAt: new Map(),
    unreadHoldUntil: new Map(),
  };
}

/**
 * Record the observed status of each session and return ids that just transitioned from an active
 * status (running / waiting / cancelling) to idle in this snapshot. The very first snapshot only seeds.
 */
export function detectNewlyCompletedSessions(state: UnreadSyncState, sessions: SessionSummary[]): string[] {
  const newlyCompleted: string[] = [];
  const firstSeed = !state.seeded;
  for (const s of sessions) {
    if (!firstSeed) {
      const prevStatus = state.statuses.get(s.id);
      if (
        (prevStatus === 'running' || prevStatus === 'waiting' || prevStatus === 'cancelling') &&
        s.status === 'idle'
      ) {
        newlyCompleted.push(s.id);
      }
    }
    state.statuses.set(s.id, s.status);
  }
  if (firstSeed) state.seeded = true;
  return newlyCompleted;
}

/**
 * Reconcile the phone-local unread set from a snapshot's sessions:
 * - Authoritative desktop unread state (Codex read receipts / Antigravity annotations / Claude focus stamps)
 *   wins in both directions, except while a phone-side read suppression window is active.
 * - Agents without an external unread source fall back to local completion tracking.
 * - A fresh completion observed in this snapshot (newlyCompleted) happened AFTER any earlier phone read, so it
 *   must NOT be swallowed by the read suppression window (otherwise short tasks flicker idle -> unread).
 */
export function mergeUnreadIdsFromSessions(
  prev: ReadonlySet<string>,
  sessions: SessionSummary[],
  newlyCompleted: string[],
  opts: { currentChatId: string | null; now: number; state: UnreadSyncState }
): { unreadIds: Set<string>; changed: boolean } {
  const { currentChatId, now, state } = opts;
  for (const [id, until] of state.readSuppressedUntil.entries()) {
    if (now >= until) {
      state.readSuppressedUntil.delete(id);
      state.readBaselineUpdatedAt.delete(id);
    }
  }
  for (const [id, until] of state.unreadHoldUntil.entries()) {
    if (now >= until) state.unreadHoldUntil.delete(id);
  }

  const next = new Set(prev);
  let changed = false;
  const hasAuthoritative = (id: string) => {
    const s = sessions.find((x) => x.id === id);
    return Boolean(s && typeof s.unread === 'boolean');
  };
  const freshCompletions = new Set(newlyCompleted);

  // Authoritative desktop unread state reconciles both ways.
  for (const s of sessions) {
    if (typeof s.unread !== 'boolean') continue;
    if (s.unread) {
      state.unreadHoldUntil.delete(s.id);
      if (currentChatId === s.id) continue;
      const freshCompletion = freshCompletions.has(s.id);
      const suppressionActive = now < (state.readSuppressedUntil.get(s.id) || 0);
      if (!freshCompletion && suppressionActive) {
        const baseline = state.readBaselineUpdatedAt.get(s.id);
        // A frame whose session activity is newer than the read-time baseline is a real new reply,
        // never the stale pre-read snapshot the suppression window exists to ignore.
        if (baseline === undefined || s.updatedAt <= baseline) continue;
      }
      if (freshCompletion || suppressionActive) {
        state.readSuppressedUntil.delete(s.id);
        state.readBaselineUpdatedAt.delete(s.id);
      }
      if (!next.has(s.id)) {
        next.add(s.id);
        changed = true;
      }
    } else {
      // Keep a local "Mark as Unread" alive until the authoritative snapshot catches up (or TTL expires).
      if (now < (state.unreadHoldUntil.get(s.id) || 0)) continue;
      if (next.has(s.id)) {
        next.delete(s.id);
        changed = true;
      }
    }
  }
  // Agents without an external unread source (Claude) fall back to local completion tracking.
  for (const id of newlyCompleted) {
    if (id === currentChatId || hasAuthoritative(id)) continue;
    state.readSuppressedUntil.delete(id);
    state.readBaselineUpdatedAt.delete(id);
    state.unreadHoldUntil.delete(id);
    if (!next.has(id)) {
      next.add(id);
      changed = true;
    }
  }
  return { unreadIds: next, changed };
}

export interface OptimisticFieldHold {
  title?: string;
  pinned?: boolean;
  expiresAt: number;
}

/**
 * Keeps an optimistic Home rename / pin visible while in-flight snapshots computed before the action
 * still carry the old value. Each field is released as soon as a snapshot agrees with it; entries are
 * dropped when expired or when the session disappears from the snapshot.
 */
export function applyOptimisticFieldHolds(
  snapshot: HostSnapshot | null,
  holds: Map<string, OptimisticFieldHold>,
  now = Date.now()
): HostSnapshot | null {
  if (!snapshot || holds.size === 0) return snapshot;
  const present = new Set(snapshot.sessions.map((s) => s.id));
  for (const [sid, hold] of holds) {
    if (now >= hold.expiresAt || !present.has(sid)) holds.delete(sid);
  }
  if (holds.size === 0) return snapshot;
  let changed = false;
  const sessions = snapshot.sessions.map((s) => {
    const hold = holds.get(s.id);
    if (!hold) return s;
    const patch: Partial<SessionSummary> = {};
    if (hold.title !== undefined) {
      if (s.title === hold.title) delete hold.title;
      else patch.title = hold.title;
    }
    if (hold.pinned !== undefined) {
      if (Boolean(s.pinned) === hold.pinned) delete hold.pinned;
      else patch.pinned = hold.pinned;
    }
    if (hold.title === undefined && hold.pinned === undefined) holds.delete(s.id);
    if (Object.keys(patch).length === 0) return s;
    changed = true;
    return { ...s, ...patch };
  });
  return changed ? { ...snapshot, sessions } : snapshot;
}

export function applyOptimisticRunningToSnapshot(
  snapshot: HostSnapshot | null,
  sessionId: string,
  startedAt: number,
  opts?: { clearPending?: boolean }
): HostSnapshot | null {
  if (!snapshot) return snapshot;
  const idx = snapshot.sessions.findIndex((s) => s.id === sessionId);
  if (idx < 0) return snapshot;
  const existing = snapshot.sessions[idx];
  const next: SessionSummary = {
    ...existing,
    status: 'running',
    updatedAt: Math.max(existing.updatedAt, startedAt),
    ...(opts?.clearPending ? { needsInput: undefined, pendingQuestion: undefined } : {}),
  };
  if (sessionSummaryListSignature(existing) === sessionSummaryListSignature(next)) return snapshot;
  const sessions = snapshot.sessions.slice();
  sessions[idx] = next;
  return { ...snapshot, sessions: sortSessionsByUpdatedAt(sessions) };
}

export function upsertSnapshotSession(
  snapshot: HostSnapshot | null,
  summary: SessionSummary,
  opts?: { insertIfMissing?: boolean }
): HostSnapshot | null {
  if (!snapshot) return snapshot;
  const idx = snapshot.sessions.findIndex((s) => s.id === summary.id);
  if (idx < 0) {
    if (!opts?.insertIfMissing) return snapshot;
    return { ...snapshot, sessions: sortSessionsByUpdatedAt([...snapshot.sessions, summary]) };
  }
  const existing = snapshot.sessions[idx];
  if (sessionSummaryListSignature(existing) === sessionSummaryListSignature(summary)) return snapshot;
  const sessions = snapshot.sessions.slice();
  sessions[idx] = summary;
  return { ...snapshot, sessions: sortSessionsByUpdatedAt(sessions) };
}

export interface OptimisticRunningReconcileResult {
  snapshot: HostSnapshot | null;
  /** Marks that are finished (expired, or server state advanced past baseline) and should be removed. */
  deleteIds: string[];
  /** Marks that saw an authoritative active snapshot and should remember `confirmedActive`. */
  confirmedActiveIds: string[];
}

/**
 * Reconcile an authoritative server snapshot with active optimistic running marks:
 * - An active session confirms the mark (so a later idle snapshot is trusted as completion).
 * - An idle session whose updatedAt advanced past the pre-action baseline is authoritative (trust it).
 * - An idle session at/before the baseline is a stale pre-send snapshot -> keep showing it as running.
 * - Missing newly-created sessions are re-inserted from their optimistic summary until the bridge catches up.
 */
export function reconcileSnapshotWithOptimisticRunning(
  snapshot: HostSnapshot | null,
  marks: ReadonlyMap<string, OptimisticRunningMark>,
  now = Date.now()
): OptimisticRunningReconcileResult {
  const deleteIds: string[] = [];
  const confirmedActiveIds: string[] = [];
  if (!snapshot || marks.size === 0) return { snapshot, deleteIds, confirmedActiveIds };

  let changed = false;
  const sessions = snapshot.sessions.slice();
  const indexById = new Map<string, number>();
  sessions.forEach((s, idx) => indexById.set(s.id, idx));

  for (const mark of marks.values()) {
    if (now > mark.expiresAt) {
      deleteIds.push(mark.sessionId);
      continue;
    }
    const idx = indexById.get(mark.sessionId);
    if (idx === undefined) {
      if (mark.optimisticSummary) {
        const inserted: SessionSummary = {
          ...mark.optimisticSummary,
          status: 'running',
          updatedAt: Math.max(mark.optimisticSummary.updatedAt, mark.optimisticUpdatedAt),
          ...(mark.clearPending ? { needsInput: undefined, pendingQuestion: undefined } : {}),
        };
        indexById.set(mark.sessionId, sessions.length);
        sessions.push(inserted);
        changed = true;
      }
      continue;
    }
    const current = sessions[idx];
    const serverActive = current.status === 'running' || current.status === 'cancelling';
    // A waiting snapshot is only stale when our action resumed the pending question (answer/edit);
    // a plain send while the desktop waits on a question leaves the question authoritative.
    const stalePendingSnapshot = current.status === 'waiting' && mark.clearPending;
    if (serverActive) {
      if (!mark.confirmedActive) confirmedActiveIds.push(mark.sessionId);
      continue;
    }
    if (current.status === 'waiting' && !stalePendingSnapshot) {
      // A genuine new question raised after our send/answer (updatedAt advanced past baseline) is honored at once.
      deleteIds.push(mark.sessionId);
      continue;
    }
    if (!stalePendingSnapshot) {
      // Once we saw the server active, trust its later idle completion immediately.
      // Otherwise only trust a non-active snapshot once the server actually advanced past the pre-action baseline
      // and the minimum visible window has passed.
      const advancedPastBaseline = current.updatedAt > mark.baselineUpdatedAt;
      if (mark.confirmedActive || (advancedPastBaseline && now >= mark.minVisibleUntil)) {
        deleteIds.push(mark.sessionId);
        continue;
      }
    }
    const next: SessionSummary = {
      ...current,
      status: 'running',
      updatedAt: Math.max(current.updatedAt, mark.optimisticUpdatedAt),
      ...(mark.clearPending ? { needsInput: undefined, pendingQuestion: undefined } : {}),
    };
    if (sessionSummaryListSignature(current) !== sessionSummaryListSignature(next)) {
      sessions[idx] = next;
      changed = true;
    }
  }

  return {
    snapshot: changed ? { ...snapshot, sessions: sortSessionsByUpdatedAt(sessions) } : snapshot,
    deleteIds,
    confirmedActiveIds,
  };
}

export function revertOptimisticRunningInSnapshot(
  snapshot: HostSnapshot | null,
  mark: OptimisticRunningMark | undefined
): HostSnapshot | null {
  if (!snapshot || !mark) return snapshot;
  const idx = snapshot.sessions.findIndex((s) => s.id === mark.sessionId);
  if (idx < 0) return snapshot;
  const current = snapshot.sessions[idx];
  if (mark.prevSession) {
    if (current.status !== 'running') return snapshot;
    const sessions = snapshot.sessions.slice();
    sessions[idx] = mark.prevSession;
    return { ...snapshot, sessions: sortSessionsByUpdatedAt(sessions) };
  }
  if (mark.optimisticSummary && current.status === 'running') {
    const sessions = snapshot.sessions.slice();
    sessions.splice(idx, 1);
    return { ...snapshot, sessions };
  }
  return snapshot;
}

/** True once an assistant message with real content/steps appeared at/after the user send timestamp. */
export function detailHasNewAssistantOutput(detail: SessionDetail, sinceMs: number): boolean {
  for (const m of detail.messages) {
    if (m.role !== 'assistant') continue;
    if (m.timestamp < sinceMs) continue;
    if (m.content.trim().length > 0 || (m.steps?.length ?? 0) > 0) return true;
  }
  return false;
}
