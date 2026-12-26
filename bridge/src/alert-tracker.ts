import type { AgentId, BridgeAlertEvent, RunStatus, SessionSummary } from '../../shared/protocol.js';

export interface SessionTrackEntry {
  status: RunStatus;
  updatedAt: number;
  messageCount?: number;
  sentAt?: number;
  preSendUpdatedAt?: number;
  preSendMessageCount?: number;
  turnConfirmed: boolean;
  runningSince?: number;
  lastObservedRunningAt?: number;
  needsInputKey?: string;
  lastViewedAt?: number;
  unread?: boolean;
  autoResumePending?: boolean;
  lastCompletedAlertAt?: number;
  lastCompletedUpdatedAt?: number;
}

function agentDisplayName(agent: AgentId): string {
  if (agent === 'antigravity') return 'Antigravity';
  if (agent === 'codex') return 'Codex';
  return 'Claude Code';
}

/**
 * Multi-agent notification state machine modeled after Agent Usage Pet's TaskAlertGate:
 * 1. Emits ONLY `completed` and `needs_input` alerts (zero quota/limit spam).
 * 2. Prevents premature "任务已完成" immediately after send before the real turn starts.
 * 3. Suppresses stale ghost alerts discovered > 2 min after completion on reconnect/reopen.
 * 4. Respects desktop read timestamps (`lastViewedAt`) and emits read-sync events to retract phone notifications.
 */
export class SessionAlertTracker {
  private entries = new Map<string, SessionTrackEntry>();
  private recentCancels = new Map<string, number>();
  private seeded = false;

  isSeeded(): boolean {
    return this.seeded;
  }

  markSeeded(): void {
    this.seeded = true;
  }

  hasRecentSend(sessionId: string, now = Date.now(), windowMs = 60_000): boolean {
    const e = this.entries.get(sessionId);
    return Boolean(e?.sentAt && now - e.sentAt < windowMs);
  }

  hasAnyActiveOrRecentSend(now = Date.now()): boolean {
    for (const e of this.entries.values()) {
      if (e.status === 'running' || e.status === 'waiting') return true;
      if (e.sentAt && now - e.sentAt < 60_000) return true;
    }
    return false;
  }

  markSent(sessionId: string, now = Date.now(), preSendUpdatedAt?: number, preSendMessageCount?: number): void {
    const prev = this.entries.get(sessionId);
    this.entries.set(sessionId, {
      status: prev?.status || 'idle',
      updatedAt: preSendUpdatedAt ?? prev?.updatedAt ?? 0,
      messageCount: preSendMessageCount ?? prev?.messageCount,
      sentAt: now,
      preSendUpdatedAt: preSendUpdatedAt ?? prev?.updatedAt ?? 0,
      preSendMessageCount: preSendMessageCount ?? prev?.messageCount,
      turnConfirmed: false,
      runningSince: undefined,
      lastObservedRunningAt: undefined,
      needsInputKey: undefined,
      lastViewedAt: prev?.lastViewedAt,
      unread: prev?.unread,
      lastCompletedAlertAt: prev?.lastCompletedAlertAt,
      lastCompletedUpdatedAt: prev?.lastCompletedUpdatedAt,
    });
  }

  markCancelled(sessionId: string, now = Date.now()): void {
    this.recentCancels.set(sessionId, now);
    const prev = this.entries.get(sessionId);
    if (prev) {
      prev.turnConfirmed = false;
      prev.sentAt = undefined;
      prev.needsInputKey = undefined;
    }
  }

  markRead(sessionId: string, now = Date.now()): void {
    const prev = this.entries.get(sessionId);
    if (prev) {
      prev.lastViewedAt = Math.max(prev.lastViewedAt || 0, now);
    }
  }

  deleteSession(sessionId: string): void {
    this.entries.delete(sessionId);
    this.recentCancels.delete(sessionId);
  }

  observe(
    s: SessionSummary,
    opts?: { source?: 'snapshot' | 'detail'; now?: number }
  ): { alert?: BridgeAlertEvent; readSyncedAt?: number } {
    const now = opts?.now ?? Date.now();
    const prev = this.entries.get(s.id);
    let readSyncedAt: number | undefined;
    let alert: BridgeAlertEvent | undefined;

    if (prev && s.lastViewedAt && s.lastViewedAt > (prev.lastViewedAt || 0)) {
      readSyncedAt = s.lastViewedAt;
    }
    // Authoritative desktop read state (Codex read receipts / Antigravity annotations): unread true -> false
    if (prev && prev.unread === true && s.unread === false) {
      readSyncedAt = Math.max(readSyncedAt || 0, now);
    }

    // Prefer the stable pending-question id: list/detail timestamps can differ slightly for the same
    // prompt (e.g. Antigravity step createdAt vs session updatedAt), which used to flip this key every
    // poll and re-fire duplicate needs_input alerts / full detail pushes.
    const needsKey =
      s.status === 'waiting' || s.needsInput
        ? s.pendingQuestion?.id
          ? `${s.needsInput?.kind || 'approval'}:${s.pendingQuestion.id}`
          : `${s.needsInput?.kind || 'approval'}:${s.needsInput?.title || ''}:${Math.floor((s.needsInput?.ts || 0) / 5000)}`
        : undefined;

    const pendingAutoResume = Boolean(s.autoResumePending);
    if (!this.seeded) {
      this.entries.set(s.id, {
        status: s.status,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
        turnConfirmed: s.status === 'running' || s.status === 'waiting',
        runningSince: s.status === 'running' ? now : undefined,
        lastObservedRunningAt: s.status === 'running' || s.status === 'waiting' ? now : undefined,
        needsInputKey: needsKey,
        lastViewedAt: s.lastViewedAt,
        unread: s.unread,
        autoResumePending: pendingAutoResume || undefined,
      });
      return {};
    }

    const sentAt = prev?.sentAt;
    const isWithinSendGrace = Boolean(sentAt && now - sentAt < 12_000);
    const hasNewProgressSinceSend = Boolean(
      sentAt &&
        ((s.updatedAt > Math.max(prev?.preSendUpdatedAt || 0, sentAt + 250)) ||
          (typeof s.messageCount === 'number' &&
            typeof prev?.preSendMessageCount === 'number' &&
            s.messageCount >= prev.preSendMessageCount + 2))
    );

    // 1. Detect `waiting` / needs-input prompt across all 3 agents
    if ((s.status === 'waiting' || Boolean(s.needsInput)) && needsKey && needsKey !== prev?.needsInputKey) {
      const promptTs = s.needsInput?.ts || now;
      const viewedAfterPrompt = Boolean(s.lastViewedAt && s.lastViewedAt >= promptTs + 1000);
      const isStale = promptTs > 0 && now - promptTs > 180_000;
      if (!viewedAfterPrompt && !isStale) {
        const promptTitle = s.needsInput?.title?.trim() || '需要你的确认或输入';
        alert = {
          id: `input:${s.id}:${now}`,
          kind: 'needs_input',
          agent: s.agent,
          sessionId: s.id,
          title: `${agentDisplayName(s.agent)} 需要你的回复`,
          body: `${s.title || '当前会话'} · ${promptTitle}`,
          sessionTitle: s.title || '当前会话',
          projectName: s.projectName,
          ts: now,
        };
      }
    }

    // 2. Detect genuine turn completion (running/waiting -> idle) without false positives after send or stale reconnect bursts
    const wasActive = prev && (prev.status === 'running' || prev.status === 'waiting');
    if (!alert && s.status === 'idle' && !s.hasRunningSubagents && !s.interrupted && !pendingAutoResume) {
      const cancelledAt = this.recentCancels.get(s.id);
      const wasCancelled = Boolean(cancelledAt && now - cancelledAt < 20_000);
      const viewedOnDesktop = Boolean(
        s.lastViewedAt &&
          (prev?.lastObservedRunningAt
            ? s.lastViewedAt >= prev.lastObservedRunningAt - 1500
            : s.updatedAt && s.lastViewedAt >= s.updatedAt - 1500)
      );
      // Use lastObservedRunningAt when we watched the session run live so tasks lasting >2 min still notify when
      // s.updatedAt represents the last user message time, while ghost alerts after a >2 min sleep stay suppressed!
      const staleRefTs = prev?.lastObservedRunningAt || s.updatedAt;
      const isStaleCompletion = Boolean(staleRefTs > 0 && now - staleRefTs > 120_000);
      const sameCompletionAsLast = Boolean(
        prev?.lastCompletedUpdatedAt && s.updatedAt > 0 && prev.lastCompletedUpdatedAt === s.updatedAt
      );
      const inCooldown = Boolean(prev?.lastCompletedAlertAt && now - prev.lastCompletedAlertAt < 6_000);

      // Case 2a: Pre-send race (adapter returned old idle state right after user hit Send) -> DO NOT emit & keep sentAt!
      if (isWithinSendGrace && !hasNewProgressSinceSend && (!prev?.turnConfirmed || (prev?.runningSince && now - prev.runningSince < 1800))) {
        this.entries.set(s.id, {
          ...prev!,
          lastViewedAt: Math.max(prev?.lastViewedAt || 0, s.lastViewedAt || 0) || undefined,
          unread: s.unread !== undefined ? s.unread : prev?.unread,
          autoResumePending: pendingAutoResume || undefined,
        });
        return { readSyncedAt };
      }

      // Case 2b: Real completion (either confirmed running->idle OR fast completed turn with genuine new progress since send)
      const genuinelyFinished =
        (wasActive && prev.turnConfirmed && (!isWithinSendGrace || hasNewProgressSinceSend || (prev.runningSince !== undefined && now - prev.runningSince >= 1800))) ||
        (!wasActive && Boolean(sentAt) && hasNewProgressSinceSend);

      if (genuinelyFinished && !wasCancelled && !viewedOnDesktop && !isStaleCompletion && !sameCompletionAsLast && !inCooldown) {
        alert = {
          id: `done:${s.id}:${now}`,
          kind: 'completed',
          agent: s.agent,
          sessionId: s.id,
          title: `${agentDisplayName(s.agent)} 任务已完成`,
          body: s.title || '会话已生成回复',
          sessionTitle: s.title || '会话已生成回复',
          projectName: s.projectName,
          ts: now,
        };
      }
    }

    // Update tracked state
    let nextTurnConfirmed = prev?.turnConfirmed ?? false;
    let nextRunningSince = prev?.runningSince;
    let nextLastObservedRunningAt = prev?.lastObservedRunningAt;
    let nextSentAt = prev?.sentAt;
    const hasOutlivingSubagents = s.status === 'idle' && Boolean(s.hasRunningSubagents);

    if (s.status === 'running' || s.status === 'waiting' || hasOutlivingSubagents) {
      if (!nextRunningSince) nextRunningSince = now;
      nextLastObservedRunningAt = now;
      // Confirm turn as real once adapter reports running/waiting (or non-optimistic observation).
      // Idle-with-running-subagents keeps the turn open until the last subagent actually finishes.
      if (s.status === 'waiting' || hasOutlivingSubagents || !sentAt || now - sentAt >= 600 || hasNewProgressSinceSend || opts?.source === 'snapshot') {
        nextTurnConfirmed = true;
      }
    } else if (s.status === 'idle') {
      nextTurnConfirmed = false;
      nextRunningSince = undefined;
      nextLastObservedRunningAt = undefined;
      if (!isWithinSendGrace || hasNewProgressSinceSend) {
        nextSentAt = undefined;
      }
    }

    this.entries.set(s.id, {
      status: hasOutlivingSubagents ? 'running' : s.status,
      updatedAt: s.updatedAt,
      messageCount: s.messageCount ?? prev?.messageCount,
      sentAt: nextSentAt,
      preSendUpdatedAt: nextSentAt ? prev?.preSendUpdatedAt : undefined,
      preSendMessageCount: nextSentAt ? prev?.preSendMessageCount : undefined,
      turnConfirmed: nextTurnConfirmed,
      runningSince: nextRunningSince,
      lastObservedRunningAt: nextLastObservedRunningAt,
      needsInputKey: needsKey,
      lastViewedAt: Math.max(prev?.lastViewedAt || 0, s.lastViewedAt || 0) || undefined,
      unread: s.unread !== undefined ? s.unread : prev?.unread,
      autoResumePending: pendingAutoResume || undefined,
      lastCompletedAlertAt: alert?.kind === 'completed' ? now : prev?.lastCompletedAlertAt,
      lastCompletedUpdatedAt: alert?.kind === 'completed' ? s.updatedAt : prev?.lastCompletedUpdatedAt,
    });

    return { alert, readSyncedAt };
  }
}
