import type {
  BridgeAlertEvent,
  BridgeRpcMethod,
  BridgeToHubMessage,
  ClientToHubMessage,
  HostSnapshot,
  HubToBridgeMessage,
  HubToClientMessage,
  SessionSummary,
  SnapshotPatchData,
  StatePatch,
} from '../../shared/protocol.js';
import { sessionSummaryListSignature } from '../../shared/format.js';
import { applySnapshotPatch, diffHostSnapshots, estimatePatchBytes } from '../../shared/snapshot-diff.js';
import {
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  isValidPushSubscriptionKeys,
  sendWebPush,
  type StoredPushSubscription,
  type StoredVapidKeys,
  type WebPushPayload,
} from './web-push.js';

interface PendingBridgeRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const STORAGE_SNAPSHOT_KEY = 'last_snapshot_v1';
const VALID_SESSION_ID = /^(antigravity|claude|codex):(?!\.\.?$)(?!.*\.\.)[^\s/\\]{1,180}$/;
const STORAGE_CACHED_AT_KEY = 'last_cached_at_v1';
const STORAGE_SNAPSHOT_PERSIST_AT_KEY = 'last_snapshot_persist_at_v1';
const STORAGE_VAPID_KEY = 'vapid_keys_v1';
const STORAGE_PUSH_SUBS_KEY = 'push_subs_v1';
const STORAGE_PUSH_DIAG_KEY = 'push_diag_v1';
const MAX_PUSH_SUBS = 8;
const MAX_PUSH_DIAG = 30;
const STORAGE_BRIDGE_WAKE_KEY = 'bridge_wake_v1';
const STORAGE_RATE_LIMIT_KEY = 'auth_rate_limit_v1';
const MAX_MULTI_SUBSCRIBED_SESSIONS = 16;

const IP_FAIL_LIMIT = 8;
const IP_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_FAIL_SOFT_LIMIT = 20;
const GLOBAL_FAIL_HARD_LIMIT = 40;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
const GLOBAL_SOFT_LOCK_MS = 15 * 60 * 1000;
const GLOBAL_HARD_LOCK_MS = 60 * 60 * 1000;

interface PersistedRateLimitState {
  ips: Record<string, { count: number; resetAt: number }>;
  globalCount: number;
  globalWindowResetAt: number;
  globalLockedUntil: number;
}

interface ClientMeta {
  subscribedSessionId: string | null;
  subscribedAt: number;
  supportsStatePatches: boolean;
}

interface SocketAttachment {
  role: 'bridge' | 'client';
  subscribedSessionId?: string | null;
  subscribedAt?: number;
  supportsStatePatches?: boolean;
  multiSubscribe?: boolean;
}

interface PushDiagEntry {
  id: string;
  sessionId?: string;
  kind: string;
  title: string;
  eventTs: number;
  sentAt: number;
  dispatchedAt?: number;
  sent: number;
  failed: number;
  errors: string[];
  receivedAt?: number;
  displayedAt?: number;
  displayError?: string;
  swVersion?: string;
}
const BRIDGE_STALE_MS = 40_000;
// After a hibernation wake the recovered bridge socket may be half-open and the persisted snapshot
// stale: give the bridge this long to send any frame (its 12s ping) before declaring it gone.
const BRIDGE_WAKE_CONFIRM_MS = 20_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function utf8Bytes(val: unknown): number {
  return textEncoder.encode(typeof val === 'string' ? val : JSON.stringify(val)).byteLength;
}

const MAX_BATCH_READ_SESSION_IDS = 1000;
const BATCH_SESSION_ID_RE = /^(antigravity|claude|codex):[^\s/\\]{1,180}$/;

function normalizeSessionIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of input) {
    if (typeof v !== 'string') continue;
    const sid = v.trim();
    if (!sid || sid.length > 200 || seen.has(sid) || !BATCH_SESSION_ID_RE.test(sid)) continue;
    seen.add(sid);
    out.push(sid);
    if (out.length >= MAX_BATCH_READ_SESSION_IDS) break;
  }
  return out;
}

export class RelayHub {
  private readonly bootAt = Date.now();
  private bridgeConnectedAt = 0;
  private bridgeDisconnectCount = 0;
  private bridgeWs: WebSocket | null = null;
  private bridgeLastSeenAt = 0;
  private bridgeSnapshotFresh = false;
  private bridgeWakeUnconfirmed = false;
  private bridgeWakeDeadlineAt = 0;
  private persistedWakeClearPending = false;
  private bridgeSupportsMultiSubscribe = false;
  private clients = new Map<WebSocket, ClientMeta>();
  private pending = new Map<string, PendingBridgeRpc>();
  private inflightMedia = new Map<string, Promise<{ bytes: Uint8Array; mimeType: string; name: string }>>();
  private snapshot: HostSnapshot | null = null;
  private cachedAt: number | null = null;
  private stateSeq = 0;
  private broadcastBaseline: HostSnapshot | null = null;
  private initPromise: Promise<void> | null = null;
  private snapshotPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSnapshotPersistAt = 0;
  private lastRequestSnapshotAt = 0;
  private closedSockets = new WeakSet<WebSocket>();
  private rateLimitMap = new Map<string, { count: number; resetAt: number }>();
  private globalAuthFailCount = 0;
  private globalAuthWindowResetAt = 0;
  private globalAuthLockedUntil = 0;
  private vapidKeys: StoredVapidKeys | null = null;
  private pushSubs: StoredPushSubscription[] = [];
  private pushDiag: PushDiagEntry[] = [];
  private sentAlertIds = new Set<string>();

  constructor(private readonly state: DurableObjectState) {}

  private async ensureLoaded(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const [snap, cachedAt, persistAt, vapid, subs, diag, bridgeWake, rateLimit] = await Promise.all([
          this.state.storage.get<HostSnapshot>(STORAGE_SNAPSHOT_KEY),
          this.state.storage.get<number>(STORAGE_CACHED_AT_KEY),
          this.state.storage.get<number>(STORAGE_SNAPSHOT_PERSIST_AT_KEY),
          this.state.storage.get<StoredVapidKeys>(STORAGE_VAPID_KEY),
          this.state.storage.get<StoredPushSubscription[]>(STORAGE_PUSH_SUBS_KEY),
          this.state.storage.get<PushDiagEntry[]>(STORAGE_PUSH_DIAG_KEY),
          this.state.storage.get<{ deadlineAt?: number }>(STORAGE_BRIDGE_WAKE_KEY),
          this.state.storage.get<PersistedRateLimitState>(STORAGE_RATE_LIMIT_KEY),
        ]);
        if (snap && !this.snapshot) this.snapshot = snap;
        if (typeof cachedAt === 'number' && !this.cachedAt) this.cachedAt = cachedAt;
        if (typeof persistAt === 'number') this.lastSnapshotPersistAt = Math.max(this.lastSnapshotPersistAt, persistAt);
        else if (typeof cachedAt === 'number') this.lastSnapshotPersistAt = Math.max(this.lastSnapshotPersistAt, cachedAt);
        if (vapid) this.vapidKeys = vapid;
        if (Array.isArray(subs)) this.pushSubs = subs;
        if (Array.isArray(diag)) this.pushDiag = diag;
        if (rateLimit && typeof rateLimit === 'object') {
          const now = Date.now();
          if (rateLimit.ips && typeof rateLimit.ips === 'object') {
            for (const [ip, rec] of Object.entries(rateLimit.ips)) {
              if (rec && typeof rec.count === 'number' && typeof rec.resetAt === 'number' && rec.resetAt > now) {
                this.rateLimitMap.set(ip, { count: rec.count, resetAt: rec.resetAt });
              }
            }
          }
          if (typeof rateLimit.globalWindowResetAt === 'number' && rateLimit.globalWindowResetAt > now) {
            this.globalAuthFailCount = typeof rateLimit.globalCount === 'number' ? rateLimit.globalCount : 0;
            this.globalAuthWindowResetAt = rateLimit.globalWindowResetAt;
          }
          if (typeof rateLimit.globalLockedUntil === 'number' && rateLimit.globalLockedUntil > now) {
            this.globalAuthLockedUntil = rateLimit.globalLockedUntil;
          }
        }
        // After a hibernation wake, websocket objects are re-provided by the runtime with their
        // attachments; recover the bridge socket + last snapshot as fresh so requests don't see offline.
        if (!this.bridgeWs) {
          for (const ws of this.getLiveSockets()) {
            const att = this.readAttachment(ws);
            if (att?.role !== 'bridge') continue;
            if (ws.readyState !== WebSocket.OPEN) continue;
            this.bridgeWs = ws;
            // Hibernation wake: the bridge pings every 12s (which itself wakes the DO), so don't ask
            // for a full snapshot here — that would rebuild ~300KB on every heartbeat. Keep a short
            // liveness grace until any bridge message arrives, serve the persisted snapshot as cache
            // and let client refresh / snapshot patches bring it up to date. Persist the first grace
            // deadline so repeated wakes (client pings) cannot keep extending it over a half-open bridge.
            this.bridgeLastSeenAt = 0;
            this.bridgeSupportsMultiSubscribe = Boolean(att.multiSubscribe);
            this.bridgeSnapshotFresh = false;
            const persistedDeadline =
              bridgeWake && typeof bridgeWake.deadlineAt === 'number' ? bridgeWake.deadlineAt : 0;
            this.bridgeWakeUnconfirmed = true;
            if (persistedDeadline > 0) {
              this.bridgeWakeDeadlineAt = persistedDeadline;
            } else {
              const deadline = Date.now() + BRIDGE_WAKE_CONFIRM_MS;
              this.bridgeWakeDeadlineAt = deadline;
              await this.state.storage.put(STORAGE_BRIDGE_WAKE_KEY, { deadlineAt: deadline }).catch(() => {});
            }
            break;
          }
        }
      })().catch((err) => {
        // Never cache a rejected init promise: one transient storage error would poison every later request.
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private clearPersistedBridgeWake(): Promise<void> {
    try {
      const del = (this.state.storage as unknown as { delete?: (key: string) => Promise<unknown> }).delete;
      if (typeof del !== 'function') {
        this.persistedWakeClearPending = false;
        return Promise.resolve();
      }
      return Promise.resolve(del.call(this.state.storage, STORAGE_BRIDGE_WAKE_KEY)).then(
        () => {
          this.persistedWakeClearPending = false;
        },
        (err) => {
          this.persistedWakeClearPending = true;
          console.warn('[hub-do] clear wake deadline failed:', err instanceof Error ? err.message : String(err));
        }
      );
    } catch (err) {
      this.persistedWakeClearPending = true;
      console.warn('[hub-do] clear wake deadline failed:', err instanceof Error ? err.message : String(err));
      return Promise.resolve();
    }
  }

  private async persistSnapshotNow(): Promise<void> {
    const snap = this.snapshot;
    if (!snap) return;
    const now = Date.now();
    this.lastSnapshotPersistAt = now;
    try {
      await this.state.storage.put(STORAGE_SNAPSHOT_KEY, snap);
      await this.state.storage.put(STORAGE_CACHED_AT_KEY, this.cachedAt ?? now);
      await this.state.storage.put(STORAGE_SNAPSHOT_PERSIST_AT_KEY, now);
    } catch (err) {
      console.warn('[hub-do] snapshot persist failed:', err instanceof Error ? err.message : String(err));
    }
  }

  private scheduleSnapshotPersist(delayMs = 8000): void {
    if (!this.snapshot) return;
    const elapsed = Date.now() - this.lastSnapshotPersistAt;
    if (elapsed >= delayMs) {
      // Persist right away when due: WebSocket-hibernated DO instances can be evicted before a timer fires.
      if (this.snapshotPersistTimer) {
        clearTimeout(this.snapshotPersistTimer);
        this.snapshotPersistTimer = null;
      }
      void this.persistSnapshotNow();
      return;
    }
    if (this.snapshotPersistTimer) return;
    this.snapshotPersistTimer = setTimeout(() => {
      this.snapshotPersistTimer = null;
      void this.persistSnapshotNow();
    }, Math.max(50, delayMs - elapsed));
    (this.snapshotPersistTimer as { unref?: () => void }).unref?.();
  }

  private async flushSnapshotPersistIfDue(delayMs = 8000): Promise<void> {
    if (!this.snapshot) return;
    if (Date.now() - this.lastSnapshotPersistAt < delayMs) return;
    if (this.snapshotPersistTimer) {
      clearTimeout(this.snapshotPersistTimer);
      this.snapshotPersistTimer = null;
    }
    await this.persistSnapshotNow();
  }

  private getLiveSockets(): WebSocket[] {
    try {
      const fn = (this.state as unknown as { getWebSockets?: () => WebSocket[] }).getWebSockets;
      if (typeof fn === 'function') return fn.call(this.state) || [];
    } catch {}
    return [];
  }

  private readAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      const fn = (ws as unknown as { deserializeAttachment?: () => unknown }).deserializeAttachment;
      if (typeof fn !== 'function') return null;
      const att = fn.call(ws);
      return att && typeof att === 'object' ? (att as SocketAttachment) : null;
    } catch {
      return null;
    }
  }

  private writeAttachment(ws: WebSocket, attachment: SocketAttachment): void {
    try {
      const fn = (ws as unknown as { serializeAttachment?: (v: unknown) => void }).serializeAttachment;
      if (typeof fn === 'function') fn.call(ws, attachment);
    } catch {}
  }

  private getBridgeSocket(): WebSocket | null {
    if (this.bridgeWs && this.bridgeWs.readyState === WebSocket.OPEN) return this.bridgeWs;
    for (const ws of this.getLiveSockets()) {
      const att = this.readAttachment(ws);
      if (att?.role !== 'bridge') continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      this.bridgeWs = ws;
      if (!this.bridgeLastSeenAt) this.bridgeLastSeenAt = Date.now();
      this.bridgeSupportsMultiSubscribe = Boolean(att.multiSubscribe);
      return ws;
    }
    return this.bridgeWs && this.bridgeWs.readyState === WebSocket.OPEN ? this.bridgeWs : null;
  }

  private getClientMeta(ws: WebSocket): ClientMeta {
    const existing = this.clients.get(ws);
    if (existing) return existing;
    const att = this.readAttachment(ws);
    const meta: ClientMeta = {
      subscribedSessionId: typeof att?.subscribedSessionId === 'string' ? att.subscribedSessionId : null,
      subscribedAt: typeof att?.subscribedAt === 'number' ? att.subscribedAt : 0,
      supportsStatePatches: att?.supportsStatePatches === true,
    };
    this.clients.set(ws, meta);
    return meta;
  }

  private updateClientMeta(ws: WebSocket, patch: Partial<ClientMeta>): ClientMeta {
    const next = { ...this.getClientMeta(ws), ...patch };
    this.clients.set(ws, next);
    this.writeAttachment(ws, { role: 'client', ...next });
    return next;
  }

  private getClientEntries(): Array<[WebSocket, ClientMeta]> {
    const merged = new Map<WebSocket, ClientMeta>();
    for (const [ws, meta] of this.clients.entries()) merged.set(ws, meta);
    for (const ws of this.getLiveSockets()) {
      const att = this.readAttachment(ws);
      if (att?.role !== 'client' || merged.has(ws)) continue;
      const meta: ClientMeta = {
        subscribedSessionId: typeof att.subscribedSessionId === 'string' ? att.subscribedSessionId : null,
        subscribedAt: typeof att.subscribedAt === 'number' ? att.subscribedAt : 0,
        supportsStatePatches: att.supportsStatePatches === true,
      };
      this.clients.set(ws, meta);
      merged.set(ws, meta);
    }
    for (const [ws] of merged) {
      if (ws.readyState !== WebSocket.OPEN) {
        merged.delete(ws);
        this.clients.delete(ws);
      }
    }
    return Array.from(merged.entries());
  }

  private acceptSocket(ws: WebSocket, attachment: SocketAttachment): void {
    const acceptHibernatable = (this.state as unknown as { acceptWebSocket?: (s: WebSocket) => void }).acceptWebSocket;
    if (typeof acceptHibernatable === 'function') {
      acceptHibernatable.call(this.state, ws);
      this.writeAttachment(ws, attachment);
      return;
    }
    // Legacy / test fallback (no Hibernation API): emulate class callbacks via socket listeners.
    this.writeAttachment(ws, attachment);
    try {
      (ws as unknown as { accept?: () => void }).accept?.();
    } catch {}
    try {
      ws.addEventListener('message', (ev: { data?: unknown }) => {
        void this.webSocketMessage(ws, ev?.data as string | ArrayBuffer);
      });
      ws.addEventListener('close', () => {
        void this.webSocketClose(ws);
      });
      ws.addEventListener('error', () => {
        void this.webSocketClose(ws);
      });
    } catch {}
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      await this.ensureLoaded();
      const att = this.readAttachment(ws);
      const isBridge = att?.role === 'bridge' || this.bridgeWs === ws;
      if (isBridge) {
        await this.handleBridgeMessage(ws, message as string | ArrayBuffer | ArrayBufferView | Blob);
      } else if (att?.role === 'client' || this.clients.has(ws)) {
        this.handleClientMessage(ws, message);
      }
      await this.flushSnapshotPersistIfDue().catch(() => {});
    } catch (err) {
      console.warn('[hub-do] websocket message error:', err instanceof Error ? err.message : String(err));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    if (this.closedSockets.has(ws)) return;
    this.closedSockets.add(ws);
    try {
      await this.ensureLoaded();
      const att = this.readAttachment(ws);
      const currentBridge = this.getBridgeSocket();
      if (att?.role === 'bridge' || this.bridgeWs === ws) {
        // Ignore late closes from a replaced/old bridge socket when another bridge is already active.
        if (!currentBridge || currentBridge === ws) {
          this.dropBridgeConnection('桌面桥连接已断开');
        }
        return;
      }
      if (this.clients.has(ws) || att?.role === 'client') {
        this.clients.delete(ws);
        this.syncActiveSubscriptionToBridge();
      }
    } catch {}
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /** Drop the current bridge connection, reject everything waiting on it and tell clients it went offline. */
  private dropBridgeConnection(reason: string, opts?: { announce?: boolean }): void {
    const ws = this.bridgeWs || this.getBridgeSocket();
    const hadWake = this.bridgeWakeUnconfirmed || this.bridgeWakeDeadlineAt > 0;
    this.bridgeWs = null;
    this.bridgeSnapshotFresh = false;
    this.bridgeWakeUnconfirmed = false;
    this.bridgeWakeDeadlineAt = 0;
    this.bridgeSupportsMultiSubscribe = false;
    if (hadWake) void this.clearPersistedBridgeWake();
    if (ws) {
      this.bridgeDisconnectCount += 1;
      this.closedSockets.add(ws);
      try {
        ws.close(1001, reason);
      } catch {}
    }
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
    if (opts?.announce !== false) {
      this.broadcastToClients({ type: 'bridge_status', online: false, updatedAt: Date.now() });
    }
  }

  private get bridgeOnline(): boolean {
    const ws = this.getBridgeSocket();
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (this.bridgeWakeUnconfirmed && this.bridgeWakeDeadlineAt > 0 && Date.now() > this.bridgeWakeDeadlineAt) {
      this.dropBridgeConnection('桌面桥唤醒后无响应');
      return false;
    }
    if (this.bridgeLastSeenAt > 0 && Date.now() - this.bridgeLastSeenAt > BRIDGE_STALE_MS) {
      // A getter must not silently sever the socket without rejecting pending RPCs / announcing offline.
      this.dropBridgeConnection('桌面桥心跳超时');
      return false;
    }
    return true;
  }

  private get liveSnapshot(): HostSnapshot | null {
    return this.bridgeOnline && this.bridgeSnapshotFresh ? this.snapshot : null;
  }

  /**
   * Patch a single session summary into the cached snapshot and broadcast it to all clients. Used for
   * immediate optimistic-ish updates right after mobile-initiated send/create/edit/answer (the RPC
   * response or session_update already carries authoritative detail, so Home doesn't wait for the next
   * snapshot poll).
   */
  private updateSnapshotFromSummary(
    summary: SessionSummary,
    opts?: { insertIfMissing?: boolean; broadcast?: boolean }
  ): void {
    if (!this.snapshot) return;
    const idx = this.snapshot.sessions.findIndex((s) => s.id === summary.id);
    let changed = false;
    if (idx < 0) {
      if (!opts?.insertIfMissing) return;
      this.snapshot = {
        ...this.snapshot,
        sessions: [...this.snapshot.sessions, summary].sort((a, b) => b.updatedAt - a.updatedAt),
      };
      changed = true;
    } else {
      const existing = this.snapshot.sessions[idx];
      if (sessionSummaryListSignature(existing) === sessionSummaryListSignature(summary)) return;
      const sessions = this.snapshot.sessions.slice();
      sessions[idx] = summary;
      sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      this.snapshot = { ...this.snapshot, sessions };
      changed = true;
    }
    if (!changed) return;
    this.scheduleSnapshotPersist();
    if (opts?.broadcast !== false && this.bridgeOnline && this.bridgeSnapshotFresh && this.snapshot) {
      this.broadcastStateSnapshot(this.snapshot);
    }
  }

  /** Send the initial/current state frame to one client (falls back to the cached read-only snapshot when offline). */
  private sendStateToClient(server: WebSocket): void {
    const online = this.bridgeOnline;
    const live = online && this.bridgeSnapshotFresh ? this.snapshot : null;
    const snapshot = live ?? this.snapshot;
    server.send(
      JSON.stringify({
        type: 'state',
        snapshot,
        bridgeOnline: online,
        cachedAt: snapshot ? this.cachedAt : null,
        seq: this.stateSeq,
      } satisfies HubToClientMessage)
    );
  }

  /**
   * Broadcast a new authoritative snapshot. Clients that negotiated `client_caps.statePatches` receive a
   * compact summary diff; legacy clients still receive the full state frame. Falls back to a full broadcast
   * when the diff is large (bulk changes) so patch frames stay small and cheap.
   */
  private broadcastStateSnapshot(snapshot: HostSnapshot): void {
    const prevSeq = this.stateSeq;
    const nextSeq = prevSeq + 1;
    const online = this.bridgeOnline;
    const cachedAt = this.cachedAt ?? Date.now();
    let patch: StatePatch | null = null;
    const prev = this.broadcastBaseline;
    if (prev) {
      const diff = diffHostSnapshots(prev, snapshot);
      const patchData: SnapshotPatchData = {
        updatedAt: snapshot.updatedAt,
        upserts: diff.upserts,
        removedIds: diff.removedIds,
        ...(diff.agents !== undefined ? { agents: diff.agents } : {}),
        ...(diff.recentAgent !== undefined ? { recentAgent: diff.recentAgent } : {}),
        ...(diff.hostName !== undefined ? { hostName: diff.hostName } : {}),
        ...(diff.bridgeVersion !== undefined ? { bridgeVersion: diff.bridgeVersion } : {}),
        ...(diff.online !== undefined ? { online: diff.online } : {}),
      };
      const tooLarge =
        estimatePatchBytes(diff.upserts, diff.removedIds, patchData) > 180_000 ||
        diff.upserts.length > 200 ||
        (prev.sessions.length > 40 && diff.upserts.length > Math.max(40, Math.floor(prev.sessions.length * 0.5)));
      if (!tooLarge) {
        patch = { baseSeq: prevSeq, seq: nextSeq, ...patchData };
      }
    }
    let patchRaw: string | null = null;
    let fullRaw: string | null = null;
    for (const [ws, meta] of this.getClientEntries()) {
      try {
        if (patch && meta.supportsStatePatches) {
          if (patchRaw === null) {
            patchRaw = JSON.stringify({
              type: 'state_patch',
              patch,
              bridgeOnline: online,
              cachedAt,
            } satisfies HubToClientMessage);
          }
          ws.send(patchRaw);
        } else {
          if (fullRaw === null) {
            fullRaw = JSON.stringify({
              type: 'state',
              snapshot,
              bridgeOnline: online,
              cachedAt,
              seq: nextSeq,
            } satisfies HubToClientMessage);
          }
          ws.send(fullRaw);
        }
      } catch {
        this.clients.delete(ws);
      }
    }
    this.stateSeq = nextSeq;
    this.broadcastBaseline = snapshot;
  }

  private applyBridgeFullSnapshot(snapshot: HostSnapshot): void {
    this.snapshot = snapshot;
    this.bridgeSnapshotFresh = true;
    this.cachedAt = Date.now();
    // Coalesce the (150–720 KB) snapshot writes: active runs push a snapshot every ~2.5s.
    this.scheduleSnapshotPersist();
    this.broadcastStateSnapshot(snapshot);
  }

  private requestBridgeFullSnapshot(): void {
    const now = Date.now();
    if (now - this.lastRequestSnapshotAt < 2000) return;
    this.lastRequestSnapshotAt = now;
    this.sendToBridge({ type: 'request_snapshot' });
  }

  private applyBridgeSnapshotPatch(baseUpdatedAt: number, patch: SnapshotPatchData): void {
    const base = this.snapshot;
    if (!base || base.updatedAt !== baseUpdatedAt) {
      // Missed a previous frame (e.g. DO/bridge restart race): ask the bridge for a full snapshot.
      this.requestBridgeFullSnapshot();
      return;
    }
    const next = applySnapshotPatch(base, patch);
    this.snapshot = next;
    this.bridgeSnapshotFresh = true;
    this.cachedAt = Date.now();
    this.scheduleSnapshotPersist();
    this.broadcastStateSnapshot(next);
  }

  /** Patch a session's unread flag in the cached snapshot without broadcasting a full state frame. */
  private patchSnapshotSessionUnread(sessionId: string, unread: boolean): void {
    this.patchSnapshotSessionsUnread([sessionId], unread);
  }

  private patchSnapshotSessionsUnread(sessionIds: string[], unread: boolean): void {
    if (!this.snapshot || sessionIds.length === 0) return;
    const targets = new Set(sessionIds);
    let changed = false;
    const sessions = this.snapshot.sessions.map((s) => {
      if (!targets.has(s.id) || s.unread === unread) return s;
      changed = true;
      return { ...s, unread };
    });
    if (!changed) return;
    this.snapshot = { ...this.snapshot, sessions };
    this.scheduleSnapshotPersist();
  }

  private broadcastToClients(msg: HubToClientMessage, filterSessionId?: string): void {
    const raw = JSON.stringify(msg);
    for (const [ws, meta] of this.getClientEntries()) {
      if (filterSessionId && meta.subscribedSessionId !== filterSessionId) continue;
      try {
        ws.send(raw);
      } catch {
        this.clients.delete(ws);
      }
    }
  }

  private sendToBridge(msg: HubToBridgeMessage): boolean {
    const ws = this.getBridgeSocket();
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private syncActiveSubscriptionToBridge(): void {
    if (!this.bridgeOnline) return;
    // Forward the union of all clients' subscribed sessions (multiple devices may watch different chats).
    const latestBySession = new Map<string, number>();
    for (const [, meta] of this.getClientEntries()) {
      if (!meta.subscribedSessionId) continue;
      latestBySession.set(meta.subscribedSessionId, Math.max(latestBySession.get(meta.subscribedSessionId) || 0, meta.subscribedAt));
    }
    const ids = Array.from(latestBySession.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([sid]) => sid)
      .slice(-MAX_MULTI_SUBSCRIBED_SESSIONS);
    if (this.bridgeSupportsMultiSubscribe) {
      this.callBridge('subscribe_sessions', { sessionIds: ids }, 5000).catch(() => {});
      return;
    }
    // Legacy single-subscription bridge: only the most recently opened session can be pushed live.
    const target = ids.length > 0 ? ids[ids.length - 1] : null;
    this.callBridge('subscribe_session', { sessionId: target }, 5000).catch(() => {});
  }

  private callBridgeBinaryChunk(
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
    timeoutMs = 30000
  ): Promise<{ receivedBytes: number }> {
    return new Promise((resolve, reject) => {
      const bridgeWs = this.bridgeOnline ? this.getBridgeSocket() : null;
      if (!bridgeWs) {
        reject(new Error('电脑桌面桥当前离线，请确认电脑已开机且桌面桥正在运行'));
        return;
      }
      const reqId = crypto.randomUUID();
      const metaBytes = textEncoder.encode(JSON.stringify({ reqId, uploadId, offset }));
      // Binary frame layout: [4B magic "MAGB"][4B uint32BE metaLen][meta JSON][raw chunk bytes]
      const frame = new Uint8Array(8 + metaBytes.byteLength + bytes.byteLength);
      frame[0] = 0x4d; // M
      frame[1] = 0x41; // A
      frame[2] = 0x47; // G
      frame[3] = 0x42; // B
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      view.setUint32(4, metaBytes.byteLength, false);
      frame.set(metaBytes, 8);
      frame.set(bytes, 8 + metaBytes.byteLength);

      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('桌面桥响应超时 (upload_chunk_bin)'));
      }, timeoutMs);

      this.pending.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        bridgeWs.send(frame.buffer);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new Error(`无法发送二进制分片到桌面桥: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  private callBridge<T = unknown>(method: BridgeRpcMethod, params: unknown, timeoutMs = 25000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.bridgeOnline) {
        reject(new Error('电脑桌面桥当前离线，请确认电脑已开机且桌面桥正在运行'));
        return;
      }
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`桌面桥响应超时 (${method})`));
      }, timeoutMs);

      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer });
      const sent = this.sendToBridge({ type: 'rpc_request', reqId, method, params });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new Error('无法发送请求到桌面桥'));
      }
    });
  }

  private async ensureVapidKeys(): Promise<StoredVapidKeys> {
    if (this.vapidKeys) return this.vapidKeys;
    const generated = await generateVapidKeyPair();
    this.vapidKeys = generated;
    await this.state.storage.put(STORAGE_VAPID_KEY, generated);
    return generated;
  }

  private async dispatchPushPayload(payload: WebPushPayload): Promise<{
    sent: number;
    failed: number;
    expiredRemoved: number;
    errors: string[];
  }> {
    if (this.pushSubs.length === 0) {
      return { sent: 0, failed: 0, expiredRemoved: 0, errors: [] };
    }
    const vapid = await this.ensureVapidKeys();
    const results = await Promise.all(
      this.pushSubs.map(async (sub) => ({ sub, res: await sendWebPush(sub, payload, vapid) }))
    );
    let sent = 0;
    let failed = 0;
    const expiredEndpoints = new Set<string>();
    const errors: string[] = [];
    for (const { sub, res } of results) {
      if (res.ok) {
        sent++;
      } else {
        failed++;
        if (res.expired) expiredEndpoints.add(sub.endpoint);
        if (res.error) errors.push(res.error);
      }
    }
    if (expiredEndpoints.size > 0) {
      this.pushSubs = this.pushSubs.filter((s) => !expiredEndpoints.has(s.endpoint));
      await this.state.storage.put(STORAGE_PUSH_SUBS_KEY, this.pushSubs).catch(() => {});
    }
    return { sent, failed, expiredRemoved: expiredEndpoints.size, errors };
  }

  /**
   * Dispatch a push and keep a delivery trace (worker sent time → push service result → SW received/displayed time)
   * so a delayed notification can be attributed to the right layer instead of guessing.
   */
  private async sendPushTracked(args: {
    id: string;
    sessionId?: string;
    kind: string;
    title: string;
    payload: WebPushPayload;
  }): Promise<{ sent: number; failed: number; expiredRemoved: number; errors: string[] }> {
    const entry: PushDiagEntry = {
      id: args.id,
      sessionId: args.sessionId,
      kind: args.kind,
      title: args.title.slice(0, 80),
      eventTs: args.payload.ts || Date.now(),
      sentAt: Date.now(),
      sent: 0,
      failed: 0,
      errors: [],
    };
    this.pushDiag = [entry, ...this.pushDiag.filter((e) => e.id !== entry.id)].slice(0, MAX_PUSH_DIAG);
    await this.state.storage.put(STORAGE_PUSH_DIAG_KEY, this.pushDiag).catch(() => {});

    let stats = { sent: 0, failed: 0, expiredRemoved: 0, errors: [] as string[] };
    try {
      stats = await this.dispatchPushPayload(args.payload);
    } catch (err) {
      stats.errors = [err instanceof Error ? err.message : String(err)];
    }
    entry.sent = stats.sent;
    entry.failed = stats.failed;
    entry.errors = stats.errors.slice(0, 3);
    entry.dispatchedAt = Date.now();
    await this.state.storage.put(STORAGE_PUSH_DIAG_KEY, this.pushDiag).catch(() => {});
    return stats;
  }

  private async handleBridgeAlertEvent(event: BridgeAlertEvent): Promise<void> {
    if (!event?.id || this.sentAlertIds.has(event.id)) return;
    if (this.sentAlertIds.size > 200) this.sentAlertIds.clear();
    this.sentAlertIds.add(event.id);
    this.broadcastToClients({ type: 'alert_event', event });
    const url = event.sessionId ? `/#chat/${encodeURIComponent(event.sessionId)}` : '/';
    await this.sendPushTracked({
      id: event.id,
      sessionId: event.sessionId,
      kind: event.kind,
      title: event.title,
      payload: {
        title: event.title,
        body: event.body,
        tag: event.sessionId ? `multiagent:${event.sessionId}` : `multiagent:${event.kind}`,
        url,
        sessionId: event.sessionId,
        agent: event.agent,
        kind: event.kind,
        ts: event.ts,
        alertId: event.id,
      },
    });
  }

  private async handleBridgeSocket(server: WebSocket): Promise<void> {
    const existingBridge = this.getBridgeSocket();
    if (existingBridge && existingBridge !== server) {
      // Reject RPCs that were awaiting the old connection instead of letting them hang until timeout.
      // No offline broadcast here: the replacement connection is online immediately.
      this.bridgeWs = null;
      try {
        existingBridge.close(1000, 'Replaced by newer bridge connection');
      } catch {}
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error('桌面桥连接已被新连接替换'));
        this.pending.delete(id);
      }
    }
    this.acceptSocket(server, { role: 'bridge', multiSubscribe: false });
    this.bridgeWs = server;
    this.bridgeConnectedAt = Date.now();
    this.bridgeLastSeenAt = Date.now();
    this.bridgeSnapshotFresh = false;
    this.bridgeWakeUnconfirmed = false;
    this.bridgeWakeDeadlineAt = 0;
    this.bridgeSupportsMultiSubscribe = false;

    // Advertise optional capabilities; the bridge keeps using full snapshots until it sees this hello.
    this.sendToBridge({ type: 'hub_hello', capabilities: { snapshotPatch: true } });
    this.broadcastToClients({ type: 'bridge_status', online: true, updatedAt: Date.now() });
    this.syncActiveSubscriptionToBridge();
    // Clear any stale persisted wake deadline before acknowledging the new bridge so a later hibernation
    // wake can never mistake it for this healthy connection.
    await this.clearPersistedBridgeWake();
  }

  private async handleBridgeMessage(
    ws: WebSocket,
    rawMessage: string | ArrayBuffer | ArrayBufferView | Blob
  ): Promise<void> {
    if (this.bridgeWs !== ws) {
      const current = this.getBridgeSocket();
      if (current && current !== ws) return;
      this.bridgeWs = ws;
    }
    this.bridgeLastSeenAt = Date.now();
    const hadWake = this.bridgeWakeUnconfirmed || this.bridgeWakeDeadlineAt > 0;
    this.bridgeWakeUnconfirmed = false;
    this.bridgeWakeDeadlineAt = 0;
    if (hadWake || this.persistedWakeClearPending) await this.clearPersistedBridgeWake();
    if (typeof rawMessage !== 'string') {
      let bytes: Uint8Array | null = null;
      if (rawMessage instanceof ArrayBuffer) {
        bytes = new Uint8Array(rawMessage);
      } else if (ArrayBuffer.isView(rawMessage)) {
        bytes = new Uint8Array(rawMessage.buffer, rawMessage.byteOffset, rawMessage.byteLength);
      } else if (typeof Blob !== 'undefined' && rawMessage instanceof Blob) {
        bytes = new Uint8Array(await rawMessage.arrayBuffer());
      } else if (rawMessage && typeof (rawMessage as { byteLength?: number }).byteLength === 'number') {
        bytes = new Uint8Array(rawMessage as unknown as ArrayBuffer);
      }
      if (bytes && bytes.byteLength >= 8 && bytes[0] === 0x4d && bytes[1] === 0x41 && bytes[2] === 0x47 && bytes[3] === 0x52) {
        const metaLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false);
        if (8 + metaLen <= bytes.byteLength) {
          let meta: { reqId: string; ok?: boolean; mimeType?: string; name?: string; error?: string };
          try {
            meta = JSON.parse(textDecoder.decode(bytes.subarray(8, 8 + metaLen))) as {
              reqId: string;
              ok?: boolean;
              mimeType?: string;
              name?: string;
              error?: string;
            };
          } catch {
            return;
          }
          const p = this.pending.get(meta.reqId);
          if (p) {
            this.pending.delete(meta.reqId);
            clearTimeout(p.timer);
            if (meta.ok !== false) {
              p.resolve({
                bytes: bytes.slice(8 + metaLen),
                mimeType: meta.mimeType || 'image/jpeg',
                name: meta.name || 'image.jpg',
              });
            } else {
              p.reject(new Error(meta.error || 'Media read failed'));
            }
          }
        }
      }
      return;
    }

    let msg: BridgeToHubMessage;
    try {
      msg = JSON.parse(rawMessage) as BridgeToHubMessage;
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      this.sendToBridge({ type: 'pong', ts: msg.ts });
    } else if (msg.type === 'hello') {
      this.bridgeSupportsMultiSubscribe = Boolean(msg.capabilities?.multiSubscribe);
      this.writeAttachment(ws, { role: 'bridge', multiSubscribe: this.bridgeSupportsMultiSubscribe });
      this.broadcastToClients({ type: 'bridge_status', online: true, updatedAt: msg.updatedAt });
      this.syncActiveSubscriptionToBridge();
    } else if (msg.type === 'snapshot') {
      this.applyBridgeFullSnapshot(msg.snapshot);
    } else if (msg.type === 'snapshot_patch') {
      this.applyBridgeSnapshotPatch(msg.baseUpdatedAt, msg.patch);
    } else if (msg.type === 'session_update') {
      this.updateSnapshotFromSummary(msg.detail.summary, { insertIfMissing: true, broadcast: false });
      this.broadcastToClients({ type: 'session_update', detail: msg.detail }, msg.detail.summary.id);
    } else if (msg.type === 'session_read') {
      this.patchSnapshotSessionUnread(msg.sessionId, false);
      this.broadcastToClients({ type: 'session_read', sessionId: msg.sessionId, ts: msg.ts });
    } else if (msg.type === 'alert_event') {
      void this.handleBridgeAlertEvent(msg.event);
    } else if (msg.type === 'rpc_response') {
      const p = this.pending.get(msg.reqId);
      if (p) {
        this.pending.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.error || 'Desktop bridge RPC error'));
      }
    }
  }

  private handleClientSocket(server: WebSocket): void {
    const initialMeta: ClientMeta = { subscribedSessionId: null, subscribedAt: 0, supportsStatePatches: false };
    this.clients.set(server, initialMeta);
    this.acceptSocket(server, { role: 'client', ...initialMeta });
    this.sendStateToClient(server);
  }

  private handleClientMessage(server: WebSocket, rawMessage: string | ArrayBuffer): void {
    if (typeof rawMessage !== 'string') return;
    // Touch liveness on every client message (including pings): a wake-uncorroborated or stale bridge
    // socket must be dropped and announced offline here instead of waiting for an HTTP state read.
    void this.bridgeOnline;
    let msg: ClientToHubMessage;
    try {
      msg = JSON.parse(rawMessage) as ClientToHubMessage;
    } catch {
      return;
    }
    if (msg.type === 'ping') {
      // Only answer the pinging client: broadcasting offline to every client on each ping caused N² traffic.
      server.send(JSON.stringify({ type: 'pong', ts: msg.ts } satisfies HubToClientMessage));
    } else if (msg.type === 'client_caps') {
      this.updateClientMeta(server, { supportsStatePatches: msg.statePatches === true });
    } else if (msg.type === 'resync') {
      this.sendStateToClient(server);
    } else if (msg.type === 'subscribe') {
      const sid = msg.sessionId || null;
      if (sid !== null && !VALID_SESSION_ID.test(sid)) return;
      this.updateClientMeta(server, { subscribedSessionId: sid, subscribedAt: Date.now() });
      this.syncActiveSubscriptionToBridge();
    } else if (msg.type === 'mark_read' && typeof msg.sessionId === 'string' && VALID_SESSION_ID.test(msg.sessionId)) {
      const ts = Date.now();
      this.patchSnapshotSessionUnread(msg.sessionId, false);
      this.broadcastToClients({ type: 'session_read', sessionId: msg.sessionId, ts });
      if (this.bridgeOnline) {
        this.callBridge('mark_session_read', { sessionId: msg.sessionId }, 5000).catch(() => {});
      }
    }
  }

  private async persistRateLimitState(now = Date.now()): Promise<void> {
    const ips: Record<string, { count: number; resetAt: number }> = {};
    let kept = 0;
    for (const [k, v] of this.rateLimitMap.entries()) {
      if (now >= v.resetAt) {
        this.rateLimitMap.delete(k);
        continue;
      }
      if (kept < 100) {
        ips[k] = v;
        kept += 1;
      }
    }
    const payload: PersistedRateLimitState = {
      ips,
      globalCount: now < this.globalAuthWindowResetAt ? this.globalAuthFailCount : 0,
      globalWindowResetAt: now < this.globalAuthWindowResetAt ? this.globalAuthWindowResetAt : 0,
      globalLockedUntil: now < this.globalAuthLockedUntil ? this.globalAuthLockedUntil : 0,
    };
    try {
      await this.state.storage.put(STORAGE_RATE_LIMIT_KEY, payload);
    } catch {}
  }

  private checkRateLimit(ip: string, now = Date.now()): { allowed: boolean; retryAfterSec?: number; scope?: 'ip' | 'global' } {
    if (this.rateLimitMap.size > 200) {
      for (const [k, v] of this.rateLimitMap.entries()) {
        if (now >= v.resetAt) this.rateLimitMap.delete(k);
      }
    }
    if (this.globalAuthLockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.ceil((this.globalAuthLockedUntil - now) / 1000),
        scope: 'global',
      };
    }
    const rec = this.rateLimitMap.get(ip);
    if (!rec || now >= rec.resetAt) {
      if (rec) this.rateLimitMap.delete(ip);
      return { allowed: true };
    }
    if (rec.count >= IP_FAIL_LIMIT) {
      return { allowed: false, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000), scope: 'ip' };
    }
    return { allowed: true };
  }

  private async recordFailedAuth(ip: string, now = Date.now()): Promise<void> {
    const rec = this.rateLimitMap.get(ip);
    if (!rec || now >= rec.resetAt) {
      this.rateLimitMap.set(ip, { count: 1, resetAt: now + IP_WINDOW_MS });
    } else {
      rec.count += 1;
    }
    if (now >= this.globalAuthWindowResetAt) {
      this.globalAuthFailCount = 1;
      this.globalAuthWindowResetAt = now + GLOBAL_WINDOW_MS;
    } else {
      this.globalAuthFailCount += 1;
    }
    if (this.globalAuthFailCount >= GLOBAL_FAIL_HARD_LIMIT) {
      this.globalAuthLockedUntil = Math.max(this.globalAuthLockedUntil, now + GLOBAL_HARD_LOCK_MS);
    } else if (this.globalAuthFailCount >= GLOBAL_FAIL_SOFT_LIMIT) {
      this.globalAuthLockedUntil = Math.max(this.globalAuthLockedUntil, now + GLOBAL_SOFT_LOCK_MS);
    }
    await this.persistRateLimitState(now);
  }

  private async clearAuthFailure(ip: string): Promise<void> {
    const hadAny =
      this.rateLimitMap.delete(ip) ||
      this.globalAuthFailCount > 0 ||
      this.globalAuthLockedUntil > 0;
    this.globalAuthFailCount = 0;
    this.globalAuthWindowResetAt = 0;
    this.globalAuthLockedUntil = 0;
    if (hadAny) {
      await this.persistRateLimitState();
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);

    // Rate-limit helper endpoints called by Worker auth handler
    if (url.pathname === '/internal/rate-limit/check' && request.method === 'POST') {
      const { ip } = (await request.json()) as { ip: string };
      return Response.json(this.checkRateLimit(ip || 'unknown'));
    }
    if (url.pathname === '/internal/rate-limit/fail' && request.method === 'POST') {
      const { ip } = (await request.json()) as { ip: string };
      await this.recordFailedAuth(ip || 'unknown');
      return Response.json({ ok: true });
    }
    if (url.pathname === '/internal/rate-limit/clear' && request.method === 'POST') {
      const { ip } = (await request.json()) as { ip: string };
      await this.clearAuthFailure(ip || 'unknown');
      return Response.json({ ok: true });
    }

    // Bridge WebSocket
    if (url.pathname === '/bridge/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      await this.handleBridgeSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Client PWA WebSocket
    if (url.pathname === '/client/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      this.handleClientSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Cached + live state
    if (url.pathname === '/state' && request.method === 'GET') {
      if (url.searchParams.get('diag') === '1') {
        return Response.json({
          diag: {
            bootAt: this.bootAt,
            now: Date.now(),
            bridgeConnectedAt: this.bridgeConnectedAt,
            bridgeDisconnects: this.bridgeDisconnectCount,
            bridgeOnline: this.bridgeOnline,
            clients: this.getClientEntries().length,
            bridgeSupportsMultiSubscribe: this.bridgeSupportsMultiSubscribe,
            sessionCount: this.snapshot?.sessions.length ?? 0,
          },
        });
      }
      const online = this.bridgeOnline;
      const live = online && this.bridgeSnapshotFresh ? this.snapshot : null;
      // Cold starts / hibernation wakes show the persisted snapshot right away as a cache while the
      // bridge resends a fresh one; details and follow-up state still come from the live bridge.
      const snapshot = live ?? this.snapshot;
      return Response.json({
        snapshot,
        bridgeOnline: online,
        cachedAt: snapshot ? this.cachedAt : null,
        seq: this.stateSeq,
      });
    }

    // Lazy image/media proxy (binary MAGR frame from desktop bridge -> direct image Response)
    if (url.pathname === '/media' && request.method === 'GET') {
      const mediaId = url.searchParams.get('id') || '';
      const thumb = url.searchParams.get('thumb') === '1';
      const preferWebp = url.searchParams.get('webp') === '1';
      if (!/^m_[0-9a-f]{12,24}$/i.test(mediaId)) {
        return Response.json({ error: 'Invalid mediaId' }, { status: 400 });
      }
      try {
        const key = `${mediaId}:${thumb ? 1 : 0}:${preferWebp ? 1 : 0}`;
        let inflight = this.inflightMedia.get(key);
        if (!inflight) {
          inflight = this.callBridge<{ bytes: Uint8Array; mimeType: string; name: string }>(
            'get_media',
            { mediaId, thumb, preferWebp },
            20000
          ).finally(() => {
            if (this.inflightMedia.get(key) === inflight) this.inflightMedia.delete(key);
          });
          this.inflightMedia.set(key, inflight);
        }
        const media = await inflight;
        return new Response(
          media.bytes.buffer.slice(media.bytes.byteOffset, media.bytes.byteOffset + media.bytes.byteLength) as ArrayBuffer,
          {
            status: 200,
            headers: {
              'Content-Type': media.mimeType || 'image/jpeg',
              'Content-Length': String(media.bytes.byteLength),
              'Cache-Control': 'private, max-age=86400, immutable',
              'X-Content-Type-Options': 'nosniff',
            },
          }
        );
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : 'Media load failed' },
          { status: this.bridgeOnline ? 404 : 503 }
        );
      }
    }

    // Web Push VAPID public key & subscription management
    if (url.pathname === '/push/vapid-key' && request.method === 'GET') {
      const vapid = await this.ensureVapidKeys();
      return Response.json({ publicKey: vapid.publicKey, subscriptionCount: this.pushSubs.length });
    }

    if (url.pathname === '/push/subscribe' && request.method === 'POST') {
      const body = (await request.json()) as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
        userAgent?: string;
      };
      if (
        !body.endpoint ||
        !body.keys?.p256dh ||
        !body.keys?.auth ||
        !isAllowedPushEndpoint(body.endpoint) ||
        !isValidPushSubscriptionKeys(body.keys.p256dh, body.keys.auth)
      ) {
        return Response.json({ ok: false, error: '无效的推送订阅参数' }, { status: 400 });
      }
      const next: StoredPushSubscription = {
        endpoint: body.endpoint,
        keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
        createdAt: Date.now(),
        userAgent: body.userAgent?.slice(0, 140),
      };
      this.pushSubs = [next, ...this.pushSubs.filter((s) => s.endpoint !== next.endpoint)].slice(0, MAX_PUSH_SUBS);
      await this.state.storage.put(STORAGE_PUSH_SUBS_KEY, this.pushSubs);
      return Response.json({ ok: true, subscriptionCount: this.pushSubs.length });
    }

    if (url.pathname === '/push/unsubscribe' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { endpoint?: string; all?: boolean };
      if (body.all) {
        this.pushSubs = [];
      } else if (body.endpoint) {
        this.pushSubs = this.pushSubs.filter((s) => s.endpoint !== body.endpoint);
      }
      await this.state.storage.put(STORAGE_PUSH_SUBS_KEY, this.pushSubs);
      return Response.json({ ok: true, subscriptionCount: this.pushSubs.length });
    }

    if (url.pathname === '/push/test' && request.method === 'POST') {
      const ts = Date.now();
      const stats = await this.sendPushTracked({
        id: `test:${ts}`,
        kind: 'test',
        title: 'MultiAgent 通知已就绪',
        payload: {
          title: 'MultiAgent 通知已就绪',
          body: '后台任务完成或需要你回复时，将通过此通道向你推送提醒。',
          tag: 'multiagent-test',
          url: '/',
          kind: 'test',
          ts,
          alertId: `test:${ts}`,
        },
      });
      return Response.json({ ok: stats.sent > 0, ...stats, subscriptionCount: this.pushSubs.length });
    }

    if (url.pathname === '/push/receipt' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
      }
      const alertId = typeof body.alertId === 'string' ? body.alertId.trim() : '';
      if (!alertId || alertId.length > 140) {
        return Response.json({ ok: false, error: 'Invalid alertId' }, { status: 400 });
      }
      const entry = this.pushDiag.find((e) => e.id === alertId);
      if (!entry) return Response.json({ ok: true, matched: false });
      if (typeof body.receivedAt === 'number' && Number.isFinite(body.receivedAt)) entry.receivedAt = body.receivedAt;
      if (typeof body.displayedAt === 'number' && Number.isFinite(body.displayedAt)) entry.displayedAt = body.displayedAt;
      if (typeof body.displayError === 'string' && body.displayError.trim()) {
        entry.displayError = body.displayError.trim().slice(0, 200);
      }
      if (typeof body.swVersion === 'string' && body.swVersion.trim()) {
        entry.swVersion = body.swVersion.trim().slice(0, 40);
      }
      await this.state.storage.put(STORAGE_PUSH_DIAG_KEY, this.pushDiag).catch(() => {});
      return Response.json({ ok: true, matched: true });
    }

    if (url.pathname === '/push/diag' && request.method === 'GET') {
      return Response.json({
        serverNow: Date.now(),
        subscriptionCount: this.pushSubs.length,
        subscriptions: this.pushSubs.map((s) => {
          let pushHost = '';
          try {
            pushHost = new URL(s.endpoint).host;
          } catch {}
          return { createdAt: s.createdAt, userAgent: s.userAgent || '', pushHost };
        }),
        entries: this.pushDiag,
      });
    }

    // Force refresh snapshot
    if (url.pathname === '/refresh' && request.method === 'POST') {
      const wantFull = url.searchParams.get('full') === '1';
      try {
        type RefreshAck = { ok: true; updatedAt: number; sessionCount: number };
        const result = await this.callBridge<HostSnapshot | RefreshAck>(
          'refresh_snapshot',
          { baseUpdatedAt: this.snapshot?.updatedAt ?? 0 },
          12_000
        );
        const isAck =
          Boolean(result) && typeof result === 'object' && (result as RefreshAck).ok === true && !Array.isArray((result as HostSnapshot).sessions);
        if (isAck) {
          const ack = result as RefreshAck;
          // The bridge pushed the fresh snapshot/patch over WS and only sent this lightweight ack
          // (avoids shipping ~300KB back over RPC+HTTP). With ordered frames the DO has normally
          // applied it already; if not (e.g. DO restarted mid-RPC), ask for a full resend.
          if (!this.snapshot || this.snapshot.updatedAt < ack.updatedAt) {
            this.requestBridgeFullSnapshot();
          } else {
            this.scheduleSnapshotPersist(0);
          }
          if (wantFull && this.snapshot && this.snapshot.updatedAt >= ack.updatedAt) {
            return Response.json({
              snapshot: this.snapshot,
              bridgeOnline: this.bridgeOnline,
              cachedAt: this.cachedAt,
              seq: this.stateSeq,
            });
          }
          return Response.json({
            snapshot: null,
            bridgeOnline: this.bridgeOnline,
            cachedAt: this.cachedAt,
            seq: this.stateSeq,
            updatedAt: ack.updatedAt,
            ack: true,
          });
        }
        const snap = result as HostSnapshot;
        // Legacy/fallback path (no WS push): self-heal if the fresh snapshot is newer than ours.
        if (!this.snapshot || snap.updatedAt > this.snapshot.updatedAt) {
          this.applyBridgeFullSnapshot(snap);
        }
        return Response.json({
          snapshot: this.snapshot ?? snap,
          bridgeOnline: true,
          cachedAt: this.cachedAt,
          seq: this.stateSeq,
        });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : 'Refresh failed', snapshot: null, bridgeOnline: this.bridgeOnline, cachedAt: null },
          { status: 503 }
        );
      }
    }

    // Fast raw-binary chunk proxy (0% Base64 overhead end-to-end!)
    if (url.pathname === '/upload-chunk-bin' && request.method === 'POST') {
      const uploadId = request.headers.get('x-upload-id') || '';
      const offset = Number(request.headers.get('x-chunk-offset') || '-1');
      if (!uploadId || !Number.isInteger(offset) || offset < 0) {
        return Response.json({ ok: false, error: '无效的二进制分片参数' }, { status: 400 });
      }
      try {
        const buf = new Uint8Array(await request.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > 940 * 1024) {
          return Response.json({ ok: false, error: '二进制分片大小超出允许范围' }, { status: 413 });
        }
        const data = await this.callBridgeBinaryChunk(uploadId, offset, buf, 30000);
        return Response.json({ ok: true, data });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : '分片转发失败' },
          { status: this.bridgeOnline ? 500 : 503 }
        );
      }
    }

    // Generic RPC bridge proxy
    if (url.pathname === '/rpc' && request.method === 'POST') {
      const body = (await request.json()) as { method: BridgeRpcMethod; params?: unknown };
      try {
        const pullTotalSize = Number(((body.params || {}) as Record<string, unknown>).totalSize || 0);
        const pullTimeoutMs =
          Number.isFinite(pullTotalSize) && pullTotalSize > 0
            ? Math.min(20 * 60_000, Math.max(90_000, Math.ceil(pullTotalSize / 40_960) * 1000))
            : 90_000;
        const rpcTimeoutMs =
          body.method === 'upload_pull_r2'
            ? pullTimeoutMs
            : body.method === 'ask_side_question'
              ? 90_000
              : body.method === 'edit_message' || body.method === 'file_preview' || body.method === 'file_pdf_page' || body.method === 'file_pdf_pages'
                ? 60_000
                : body.method === 'file_download_prep' || body.method === 'create_project' || body.method === 'get_step_detail'
                  ? 45_000
                  : 30_000;
        const data = await this.callBridge(body.method, body.params || {}, rpcTimeoutMs);
        const p = (body.params || {}) as Record<string, unknown>;
        if (body.method === 'mark_session_read' && typeof p.sessionId === 'string') {
          this.patchSnapshotSessionUnread(p.sessionId, false);
          this.broadcastToClients({ type: 'session_read', sessionId: p.sessionId, ts: Date.now() });
        } else if (body.method === 'mark_sessions_read') {
          const sessionIds = normalizeSessionIdList(p.sessionIds);
          if (sessionIds.length > 0) {
            this.patchSnapshotSessionsUnread(sessionIds, false);
            this.broadcastToClients({ type: 'sessions_read', sessionIds, ts: Date.now() });
          }
        } else if (body.method === 'delete_session' && typeof p.sessionId === 'string') {
          const sid = p.sessionId;
          if (this.snapshot) {
            this.snapshot = {
              ...this.snapshot,
              sessions: this.snapshot.sessions.filter((s) => s.id !== sid),
            };
            this.scheduleSnapshotPersist();
          }
        } else if (
          body.method === 'send_message' ||
          body.method === 'create_session' ||
          body.method === 'edit_message'
        ) {
          const detail = (data as { detail?: { summary?: SessionSummary } } | null)?.detail;
          if (detail?.summary) {
            this.updateSnapshotFromSummary(detail.summary, { insertIfMissing: true });
          }
        }
        return Response.json({ ok: true, data });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : 'Bridge RPC failed' },
          { status: this.bridgeOnline ? 500 : 503 }
        );
      }
    }

    return new Response('Not Found', { status: 404 });
  }
}
