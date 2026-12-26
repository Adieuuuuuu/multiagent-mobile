import type { HostSnapshot, SessionSummary } from './protocol.js';
import { sessionSummaryListSignature } from './format.js';

export interface SnapshotPatchFields {
  updatedAt: number;
  upserts: SessionSummary[];
  removedIds: string[];
  agents?: HostSnapshot['agents'];
  recentAgent?: HostSnapshot['recentAgent'];
  hostName?: string;
  bridgeVersion?: string;
  online?: boolean;
}

export interface SnapshotDiff extends SnapshotPatchFields {
  /** True when any top-level field or session summary differs from the base snapshot. */
  changed: boolean;
}

/** Compute a minimal summary-level diff between two host snapshots. */
export function diffHostSnapshots(base: HostSnapshot | null, next: HostSnapshot): SnapshotDiff {
  if (!base) {
    return {
      updatedAt: next.updatedAt,
      upserts: next.sessions,
      removedIds: [],
      agents: next.agents,
      recentAgent: next.recentAgent,
      hostName: next.hostName,
      bridgeVersion: next.bridgeVersion,
      online: next.online,
      changed: true,
    };
  }
  const baseSignatures = new Map<string, string>();
  for (const s of base.sessions) baseSignatures.set(s.id, sessionSummaryListSignature(s));
  const nextIds = new Set<string>();
  const upserts: SessionSummary[] = [];
  for (const s of next.sessions) {
    nextIds.add(s.id);
    if (baseSignatures.get(s.id) !== sessionSummaryListSignature(s)) upserts.push(s);
  }
  const removedIds: string[] = [];
  for (const s of base.sessions) {
    if (!nextIds.has(s.id)) removedIds.push(s.id);
  }
  const agentsChanged = JSON.stringify(base.agents) !== JSON.stringify(next.agents);
  const recentAgentChanged = (base.recentAgent || '') !== (next.recentAgent || '');
  const hostNameChanged = base.hostName !== next.hostName;
  const bridgeVersionChanged = base.bridgeVersion !== next.bridgeVersion;
  const onlineChanged = base.online !== next.online;
  return {
    updatedAt: next.updatedAt,
    upserts,
    removedIds,
    ...(agentsChanged ? { agents: next.agents } : {}),
    ...(recentAgentChanged ? { recentAgent: next.recentAgent } : {}),
    ...(hostNameChanged ? { hostName: next.hostName } : {}),
    ...(bridgeVersionChanged ? { bridgeVersion: next.bridgeVersion } : {}),
    ...(onlineChanged ? { online: next.online } : {}),
    changed:
      upserts.length > 0 ||
      removedIds.length > 0 ||
      agentsChanged ||
      recentAgentChanged ||
      hostNameChanged ||
      bridgeVersionChanged ||
      onlineChanged,
  };
}

/**
 * Apply a summary-level snapshot patch onto a base snapshot. Used by the DO (bridge patches),
 * clients (state_patch frames), and tests; keeps the same updatedAt-desc ordering as full snapshots.
 */
export function applySnapshotPatch<T extends HostSnapshot>(base: T, patch: SnapshotPatchFields): T {
  const removed = new Set(patch.removedIds);
  const upsertIds = new Set<string>();
  const upserts: SessionSummary[] = [];
  for (const s of patch.upserts) {
    if (!upsertIds.has(s.id)) {
      upsertIds.add(s.id);
      upserts.push(s);
    }
  }
  const sessions = base.sessions.filter((s) => !removed.has(s.id) && !upsertIds.has(s.id));
  for (const s of upserts) sessions.push(s);
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    ...base,
    ...(patch.hostName !== undefined ? { hostName: patch.hostName } : {}),
    ...(patch.bridgeVersion !== undefined ? { bridgeVersion: patch.bridgeVersion } : {}),
    ...(patch.online !== undefined ? { online: patch.online } : {}),
    ...(patch.agents !== undefined ? { agents: patch.agents } : {}),
    ...(patch.recentAgent !== undefined ? { recentAgent: patch.recentAgent } : {}),
    updatedAt: patch.updatedAt,
    sessions,
  };
}

/** Rough JSON UTF-8-agnostic size estimate for guarding individual patch payloads. */
export function estimatePatchBytes(upserts: SessionSummary[], removedIds: string[], extra?: unknown): number {
  return JSON.stringify({ u: upserts, r: removedIds, x: extra ?? null }).length;
}
