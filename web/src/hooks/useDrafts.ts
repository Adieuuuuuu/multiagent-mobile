import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes } from '@shared/format';
import { api } from '../api';

export interface PendingImage {
  id: string;
  mimeType: string;
  base64: string;
  dataUrl: string;
  name: string;
  sizeBytes?: number;
  desktopPath?: string;
  uploadStatus?: 'uploading' | 'ready' | 'error';
  uploadError?: string;
}

export interface PendingFile {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  kind?: 'video' | 'text' | 'binary';
  textContent?: string;
  desktopPath?: string;
  posterDataUrl?: string;
  durationSec?: number;
  uploadStatus?: 'uploading' | 'ready' | 'error';
  uploadPhase?: 'cloud' | 'pc';
  uploadProgress?: number; // 0..100
  uploadError?: string;
  uploadId?: string;
}

export function newClientMsgId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `m_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    }
  } catch {}
  return `m_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export interface QueuedMessage {
  id: string;
  text: string;
  images: PendingImage[];
  files: PendingFile[];
  modelId?: string;
  effort?: string;
  permissionModeId?: string;
  autoSendOnIdle: boolean;
  /** Queued while the host was offline: auto-dispatch as soon as the bridge is back and the session is idle. */
  sendWhenOnline?: boolean;
  /** Stable idempotency key so retrying a failed/queued send never duplicates the desktop message. */
  clientMsgId?: string;
  createdAt: number;
}

interface StoredDraftEntry {
  text: string;
  updatedAt: number;
}

interface StoredAttachmentsRecord {
  key: string;
  images: PendingImage[];
  files: PendingFile[];
  updatedAt: number;
}

interface StoredQueueRecord {
  key: string;
  items: QueuedMessage[];
  updatedAt: number;
}

const STORAGE_KEY = 'multiagent_drafts_v1';
const MAX_STORED_DRAFTS = 60;
const IDB_NAME = 'multiagent_draft_blobs_v1';
const IDB_STORE = 'attachments';
const IDB_QUEUE_STORE = 'queues';
const MAX_DESKTOP_FILE_BYTES = 200 * 1024 * 1024; // 200 MB
const INLINE_TEXT_MAX_BYTES = 64 * 1024; // small text files inline fast; larger/binary/video stream to PC!

// Synchronous in-memory mirror + IndexedDB persistence (survives backgrounding, reload, and full PWA kill!)
const pendingImagesBySession = new Map<string, PendingImage[]>();
const pendingFilesBySession = new Map<string, PendingFile[]>();
const attachmentListenersBySession = new Map<string, Set<() => void>>();
const draftTextListenersBySession = new Map<string, Set<() => void>>();

function notifyAttachmentListeners(sessionKey: string): void {
  const listeners = attachmentListenersBySession.get(sessionKey);
  if (!listeners || listeners.size === 0) return;
  for (const fn of listeners) fn();
}

function notifyDraftTextListeners(sessionKey: string): void {
  const listeners = draftTextListenersBySession.get(sessionKey);
  if (!listeners || listeners.size === 0) return;
  for (const fn of listeners) fn();
}
const hydratedAttachmentKeys = new Set<string>();
const inflightAttachmentHydrations = new Map<string, Promise<void>>();
const queuedMessagesBySession = new Map<string, QueuedMessage[]>();
const queueListenersBySession = new Map<string, Set<() => void>>();
const hydratedQueueKeys = new Set<string>();
const inflightQueueHydrations = new Map<string, Promise<void>>();

function notifyQueueListeners(sessionKey: string): void {
  const listeners = queueListenersBySession.get(sessionKey);
  if (!listeners || listeners.size === 0) return;
  for (const fn of listeners) fn();
}

function persistSessionQueue(sessionKey: string, next: QueuedMessage[]): void {
  if (!sessionKey) return;
  if (next.length === 0) queuedMessagesBySession.delete(sessionKey);
  else queuedMessagesBySession.set(sessionKey, next);
  const inflight = inflightQueueHydrations.get(sessionKey);
  if (inflight) {
    void inflight.then(() => {
      void idbSaveQueue(sessionKey, queuedMessagesBySession.get(sessionKey) || []);
    });
  } else {
    void idbSaveQueue(sessionKey, next);
  }
  notifyQueueListeners(sessionKey);
}
const modelChoiceBySession = new Map<string, { modelId?: string; effort?: string }>();
const permissionChoiceBySession = new Map<string, string>();
const activeUploadControllers = new Map<
  string,
  { abort: () => void; uploadId?: string; r2?: { r2Key: string; uploadId: string; multipart: boolean } }
>();

// --- IndexedDB helpers ---
let idbPromise: Promise<IDBDatabase | null> | null = null;

function openAttachmentsDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!idbPromise) {
    idbPromise = new Promise((resolve) => {
      let settled = false;
      const done = (db: IDBDatabase | null) => {
        if (settled) return;
        settled = true;
        if (!db) idbPromise = null;
        resolve(db);
      };
      const guardTimer = setTimeout(() => done(null), 4000);
      try {
        const req = indexedDB.open(IDB_NAME, 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(IDB_QUEUE_STORE)) {
            db.createObjectStore(IDB_QUEUE_STORE, { keyPath: 'key' });
          }
        };
        req.onblocked = () => {
          clearTimeout(guardTimer);
          done(null);
        };
        req.onsuccess = () => {
          clearTimeout(guardTimer);
          const db = req.result;
          db.onversionchange = () => {
            try {
              db.close();
            } catch {}
            idbPromise = null;
          };
          db.onclose = () => {
            idbPromise = null;
          };
          done(db);
        };
        req.onerror = () => {
          clearTimeout(guardTimer);
          done(null);
        };
      } catch {
        clearTimeout(guardTimer);
        done(null);
      }
    });
  }
  return idbPromise;
}

function mergeById<T extends { id: string }>(stored: T[], live: T[]): T[] {
  if (live.length === 0) return stored;
  if (stored.length === 0) return live;
  const seen = new Set(live.map((x) => x.id));
  return [...stored.filter((x) => !seen.has(x.id)), ...live];
}

function ensureAttachmentsHydrated(sessionKey: string): Promise<void> {
  if (!sessionKey || hydratedAttachmentKeys.has(sessionKey)) return Promise.resolve();
  const existing = inflightAttachmentHydrations.get(sessionKey);
  if (existing) return existing;
  const p = idbLoadAttachments(sessionKey)
    .then((stored) => {
      hydratedAttachmentKeys.add(sessionKey);
      if (!stored) return;
      const curImgs = pendingImagesBySession.get(sessionKey) || [];
      const curFiles = pendingFilesBySession.get(sessionKey) || [];
      const mergedImgs = mergeById(stored.images, curImgs);
      const mergedFiles = mergeById(stored.files, curFiles);
      if (mergedImgs.length > 0) pendingImagesBySession.set(sessionKey, mergedImgs);
      if (mergedFiles.length > 0) pendingFilesBySession.set(sessionKey, mergedFiles);
    })
    .finally(() => {
      inflightAttachmentHydrations.delete(sessionKey);
    });
  inflightAttachmentHydrations.set(sessionKey, p);
  return p;
}

function ensureQueueHydrated(sessionKey: string): Promise<void> {
  if (!sessionKey || hydratedQueueKeys.has(sessionKey)) return Promise.resolve();
  const existing = inflightQueueHydrations.get(sessionKey);
  if (existing) return existing;
  const p = idbLoadQueue(sessionKey)
    .then((stored) => {
      hydratedQueueKeys.add(sessionKey);
      if (!stored || stored.length === 0) return;
      const cur = queuedMessagesBySession.get(sessionKey) || [];
      const merged = mergeById(stored, cur);
      if (merged.length > 0) queuedMessagesBySession.set(sessionKey, merged);
      notifyQueueListeners(sessionKey);
    })
    .finally(() => {
      inflightQueueHydrations.delete(sessionKey);
    });
  inflightQueueHydrations.set(sessionKey, p);
  return p;
}

async function idbQueueKeys(): Promise<string[]> {
  const db = await openAttachmentsDb();
  if (!db || !db.objectStoreNames.contains(IDB_QUEUE_STORE)) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_QUEUE_STORE, 'readonly');
      const store = tx.objectStore(IDB_QUEUE_STORE);
      if (typeof store.getAllKeys === 'function') {
        const req = store.getAllKeys();
        req.onsuccess = () => resolve((req.result || []).filter((k): k is string => typeof k === 'string'));
        req.onerror = () => resolve([]);
        return;
      }
      const keys: string[] = [];
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve(keys);
          return;
        }
        if (typeof cursor.key === 'string') keys.push(cursor.key);
        cursor.continue();
      };
      cursorReq.onerror = () => resolve(keys);
    } catch {
      resolve([]);
    }
  });
}

async function hydrateAllQueues(): Promise<void> {
  const keys = new Set<string>([...queuedMessagesBySession.keys(), ...hydratedQueueKeys, ...(await idbQueueKeys())]);
  await Promise.all([...keys].map((key) => ensureQueueHydrated(key)));
}

const claimedOnlineItemIds = new Set<string>();
// One in-flight send per session across all dispatchers (Home background loop + open ChatView).
const inFlightSendSessions = new Set<string>();

export function isSessionSendInFlight(sessionId: string): boolean {
  return inFlightSendSessions.has(sessionId);
}

/** Mark a queued item as in-flight (crash-safe: the item stays persisted until complete/release). */
export function claimQueuedItem(sessionId: string, itemId: string): QueuedMessage | null {
  const cur = queuedMessagesBySession.get(sessionId) || [];
  const index = cur.findIndex((x) => x.id === itemId);
  if (index < 0 || claimedOnlineItemIds.has(itemId) || inFlightSendSessions.has(sessionId)) return null;
  let item = cur[index];
  claimedOnlineItemIds.add(itemId);
  inFlightSendSessions.add(sessionId);
  if (!item.clientMsgId) {
    item = { ...item, clientMsgId: newClientMsgId() };
    persistSessionQueue(
      sessionId,
      cur.map((x, i) => (i === index ? item : x))
    );
  } else {
    notifyQueueListeners(sessionId);
  }
  return item;
}

/**
 * Claims the next offline-queued ("send when online") item across all sessions so a message queued
 * while the host was offline still goes out after the user leaves the chat or reloads the PWA.
 * The item stays persisted in the queue until completeClaimedOnlineQueued (crash-safe: a killed PWA
 * re-claims it on next launch and reuses the same clientMsgId) and is locked in-memory while in flight.
 */
export async function claimNextSendWhenOnline(opts?: {
  excludeSessionIds?: ReadonlySet<string>;
  eligibleSessionIds?: ReadonlySet<string>;
}): Promise<{ sessionId: string; item: QueuedMessage } | null> {
  await hydrateAllQueues();
  const exclude = opts?.excludeSessionIds;
  const eligible = opts?.eligibleSessionIds;
  for (const [sessionId, items] of queuedMessagesBySession) {
    if (exclude?.has(sessionId)) continue;
    if (eligible && !eligible.has(sessionId)) continue;
    if (inFlightSendSessions.has(sessionId)) continue;
    const index = items.findIndex((item) => item.sendWhenOnline && !claimedOnlineItemIds.has(item.id));
    if (index < 0) continue;
    const item = claimQueuedItem(sessionId, items[index].id);
    if (item) return { sessionId, item };
  }
  return null;
}

export function completeClaimedOnlineQueued(sessionId: string, itemId: string): void {
  const cur = queuedMessagesBySession.get(sessionId) || [];
  const next = cur.filter((x) => x.id !== itemId);
  claimedOnlineItemIds.delete(itemId);
  inFlightSendSessions.delete(sessionId);
  if (next.length !== cur.length) persistSessionQueue(sessionId, next);
  else notifyQueueListeners(sessionId);
}

export function releaseClaimedOnlineQueued(sessionId: string, item: QueuedMessage, keepAuto: boolean): void {
  const cur = queuedMessagesBySession.get(sessionId) || [];
  const idx = cur.findIndex((x) => x.id === item.id);
  claimedOnlineItemIds.delete(item.id);
  inFlightSendSessions.delete(sessionId);
  if (idx < 0) {
    // Never resurrect an item the user deleted/replaced while it was in flight.
    notifyQueueListeners(sessionId);
    return;
  }
  const next = cur.slice();
  next[idx] = {
    ...cur[idx],
    clientMsgId: cur[idx].clientMsgId || item.clientMsgId,
    sendWhenOnline: keepAuto,
    autoSendOnIdle: false,
  };
  persistSessionQueue(sessionId, next);
}

async function idbLoadQueue(key: string): Promise<QueuedMessage[] | null> {
  const db = await openAttachmentsDb();
  if (!db || !db.objectStoreNames.contains(IDB_QUEUE_STORE)) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_QUEUE_STORE, 'readonly');
      const req = tx.objectStore(IDB_QUEUE_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredQueueRecord | undefined;
        resolve(rec ? rec.items || [] : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSaveQueue(key: string, items: QueuedMessage[]): Promise<void> {
  const db = await openAttachmentsDb();
  if (!db || !db.objectStoreNames.contains(IDB_QUEUE_STORE)) return;
  try {
    const tx = db.transaction(IDB_QUEUE_STORE, 'readwrite');
    const store = tx.objectStore(IDB_QUEUE_STORE);
    if (items.length === 0) {
      store.delete(key);
    } else {
      const sanitized = items.map((q) => ({
        ...q,
        images: q.images.map((img) =>
          img.uploadStatus === 'uploading'
            ? { ...img, uploadStatus: img.desktopPath ? ('ready' as const) : undefined }
            : img
        ),
        files: q.files.filter((f) => f.uploadStatus !== 'uploading'),
      }));
      const rec: StoredQueueRecord = { key, items: sanitized, updatedAt: Date.now() };
      store.put(rec);
    }
  } catch {
    // ignore storage errors
  }
}

async function idbLoadAttachments(key: string): Promise<{ images: PendingImage[]; files: PendingFile[] } | null> {
  const db = await openAttachmentsDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredAttachmentsRecord | undefined;
        if (!rec) {
          resolve(null);
          return;
        }
        // Sanitize any stale mid-flight 'uploading' status left over before a reload
        const cleanImages = (rec.images || []).map((img) =>
          img.uploadStatus === 'uploading'
            ? { ...img, uploadStatus: img.desktopPath ? ('ready' as const) : undefined }
            : img
        );
        resolve({ images: cleanImages, files: rec.files || [] });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSaveAttachments(key: string, images: PendingImage[], files: PendingFile[]): Promise<void> {
  const db = await openAttachmentsDb();
  if (!db) return;
  try {
    // Persist finalized images (strip transient uploading flag so reload never freezes) & finalized files
    const persistableImages = images.map((img) =>
      img.uploadStatus === 'uploading'
        ? { ...img, uploadStatus: img.desktopPath ? ('ready' as const) : undefined }
        : img
    );
    const persistableFiles = files.filter((f) => f.uploadStatus !== 'uploading');
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    if (persistableImages.length === 0 && persistableFiles.length === 0) {
      store.delete(key);
    } else {
      const rec: StoredAttachmentsRecord = {
        key,
        images: persistableImages,
        files: persistableFiles,
        updatedAt: Date.now(),
      };
      store.put(rec);
    }
  } catch {
    // ignore storage errors
  }
}

// --- localStorage text draft helpers ---
function readDraftMap(): Record<string, StoredDraftEntry> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, StoredDraftEntry>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function writeDraftMap(map: Record<string, StoredDraftEntry>): void {
  try {
    const entries = Object.entries(map).filter(([, v]) => Boolean(v?.text));
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    const pruned = Object.fromEntries(entries.slice(0, MAX_STORED_DRAFTS));
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
  } catch {
    // ignore QuotaExceededError / private mode
  }
}

let pendingDraftSave: { key: string; text: string } | null = null;
let pendingDraftTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingDraftSave(sessionKey: string): void {
  if (!pendingDraftSave || pendingDraftSave.key !== sessionKey) return;
  if (pendingDraftTimer) {
    clearTimeout(pendingDraftTimer);
    pendingDraftTimer = null;
  }
  pendingDraftSave = null;
}

export function getSavedDraftText(sessionKey: string): string {
  if (!sessionKey) return '';
  // Read the debounced in-memory value first so a quick back→re-enter sees the latest keystrokes.
  if (pendingDraftSave && pendingDraftSave.key === sessionKey) return pendingDraftSave.text;
  return readDraftMap()[sessionKey]?.text || '';
}

/** Flush any debounced draft write immediately (page hide / session switch / unmount). */
export function flushPendingDraftSave(): void {
  if (pendingDraftTimer) {
    clearTimeout(pendingDraftTimer);
    pendingDraftTimer = null;
  }
  const pending = pendingDraftSave;
  pendingDraftSave = null;
  if (pending) saveDraftText(pending.key, pending.text);
}

function scheduleDraftSave(sessionKey: string, text: string): void {
  if (pendingDraftSave && pendingDraftSave.key !== sessionKey) flushPendingDraftSave();
  pendingDraftSave = { key: sessionKey, text };
  if (pendingDraftTimer) clearTimeout(pendingDraftTimer);
  pendingDraftTimer = setTimeout(() => {
    pendingDraftTimer = null;
    const pending = pendingDraftSave;
    pendingDraftSave = null;
    if (pending) saveDraftText(pending.key, pending.text);
  }, 350);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPendingDraftSave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingDraftSave();
  });
}

export function saveDraftText(sessionKey: string, text: string): void {
  if (!sessionKey) return;
  const map = readDraftMap();
  if (text.length === 0) {
    if (sessionKey in map) {
      delete map[sessionKey];
      writeDraftMap(map);
    }
    return;
  }
  map[sessionKey] = { text, updatedAt: Date.now() };
  writeDraftMap(map);
}

export function saveSessionAttachments(sessionKey: string, images: PendingImage[], files: PendingFile[], persistToIdb = true): void {
  if (!sessionKey) return;
  if (images.length === 0) pendingImagesBySession.delete(sessionKey);
  else pendingImagesBySession.set(sessionKey, images);
  if (files.length === 0) pendingFilesBySession.delete(sessionKey);
  else pendingFilesBySession.set(sessionKey, files);
  if (!persistToIdb) return;
  const inflight = inflightAttachmentHydrations.get(sessionKey);
  if (inflight) {
    void inflight.then(() => {
      void idbSaveAttachments(
        sessionKey,
        pendingImagesBySession.get(sessionKey) || [],
        pendingFilesBySession.get(sessionKey) || []
      );
    });
  } else {
    void idbSaveAttachments(sessionKey, images, files);
  }
}

/** Background-safe patch for an uploading file even if the user switched views before upload finished! */
export function patchPendingFileInStore(
  sessionKey: string,
  fileId: string,
  patch: Partial<PendingFile>
): void {
  const curFiles = pendingFilesBySession.get(sessionKey);
  if (!curFiles) return;
  const next = curFiles.map((f) => (f.id === fileId ? { ...f, ...patch } : f));
  const curImgs = pendingImagesBySession.get(sessionKey) || [];
  // Skip redundant IDB transactions on intermediate progress ticks (persist on completion/error only!)
  const shouldPersist = Boolean(patch.desktopPath || patch.uploadStatus === 'ready' || patch.uploadStatus === 'error');
  saveSessionAttachments(sessionKey, curImgs, next, shouldPersist);
  // Always broadcast to any currently-mounted hook (survives leaving & re-entering the view mid-upload!)
  notifyAttachmentListeners(sessionKey);
}

/** Background-safe patch for an uploading image even if the user switched views before upload finished! */
export function patchPendingImageInStore(
  sessionKey: string,
  imageId: string,
  patch: Partial<PendingImage>
): void {
  const curImgs = pendingImagesBySession.get(sessionKey);
  if (!curImgs) return;
  const next = curImgs.map((img) => (img.id === imageId ? { ...img, ...patch } : img));
  const curFiles = pendingFilesBySession.get(sessionKey) || [];
  saveSessionAttachments(sessionKey, next, curFiles);
  notifyAttachmentListeners(sessionKey);
}

/** Normalize restored images so an aborted/interrupted upload never stays stuck spinning as `'uploading'`. */
export function sanitizeRestoredImages(images: PendingImage[]): PendingImage[] {
  return images.map((img) => {
    const done = completedImageUploads.get(img.id);
    if (done && !img.desktopPath) {
      return { ...img, desktopPath: done.desktopPath, uploadStatus: 'ready' as const, uploadError: undefined };
    }
    if (img.desktopPath && img.uploadStatus === 'uploading') {
      return { ...img, uploadStatus: 'ready' as const, uploadError: undefined };
    }
    if (img.uploadStatus === 'uploading' && !inflightImageUploads.has(img.id)) {
      return { ...img, uploadStatus: undefined };
    }
    return img;
  });
}

export function restoreFailedDraft(
  sessionKey: string,
  text: string,
  images: PendingImage[],
  files: PendingFile[]
): void {
  cancelPendingDraftSave(sessionKey);
  saveDraftText(sessionKey, text);
  saveSessionAttachments(sessionKey, sanitizeRestoredImages(images), files);
  notifyDraftTextListeners(sessionKey);
  notifyAttachmentListeners(sessionKey);
}

export function clearSavedDraft(sessionKey: string): void {
  cancelPendingDraftSave(sessionKey);
  saveDraftText(sessionKey, '');
  saveSessionAttachments(sessionKey, [], []);
}

export function listSessionIdsWithDrafts(): Set<string> {
  const map = readDraftMap();
  const out = new Set<string>();
  for (const [k, v] of Object.entries(map)) {
    if (v?.text?.trim()) out.add(k);
  }
  if (pendingDraftSave) {
    if (pendingDraftSave.text.trim()) out.add(pendingDraftSave.key);
    else out.delete(pendingDraftSave.key);
  }
  for (const [k, imgs] of pendingImagesBySession.entries()) {
    if (imgs.length > 0) out.add(k);
  }
  for (const [k, fls] of pendingFilesBySession.entries()) {
    if (fls.length > 0) out.add(k);
  }
  return out;
}

export function getSavedModelChoice(sessionKey: string): { modelId?: string; effort?: string } | undefined {
  return modelChoiceBySession.get(sessionKey);
}

export function saveModelChoice(sessionKey: string, modelId?: string, effort?: string): void {
  if (!sessionKey) return;
  modelChoiceBySession.set(sessionKey, { modelId, effort });
}

export function getSavedPermissionChoice(sessionKey: string): string | undefined {
  return permissionChoiceBySession.get(sessionKey);
}

export function savePermissionChoice(sessionKey: string, permissionModeId: string): void {
  if (!sessionKey || !permissionModeId) return;
  permissionChoiceBySession.set(sessionKey, permissionModeId);
}

export function cancelPendingFileUpload(fileId: string): void {
  const ctrl = activeUploadControllers.get(fileId);
  if (ctrl) {
    activeUploadControllers.delete(fileId);
    ctrl.abort();
    if (ctrl.r2) {
      void api.uploadR2Abort(ctrl.r2);
    } else if (ctrl.uploadId) {
      void api.uploadAbort(ctrl.uploadId);
    }
  }
}

export function formatVideoDuration(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Compress large phone camera photos via <canvas> so uploads ALWAYS stay under Cloudflare DO 1 MiB WS frame limit */
export async function compressImageFile(file: File, maxBytes = 160_000): Promise<PendingImage> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.readAsDataURL(file);
  });
  const comma0 = rawDataUrl.indexOf(',');
  const rawB64 = comma0 > 0 ? rawDataUrl.slice(comma0 + 1) : '';
  const safeMime = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type) ? file.type : 'image/jpeg';

  if (rawB64 && rawB64.length <= maxBytes) {
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      mimeType: safeMime,
      base64: rawB64,
      dataUrl: `data:${safeMime};base64,${rawB64}`,
      name: file.name || 'photo.jpg',
      sizeBytes: file.size,
    };
  }

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片解码失败'));
    el.src = rawDataUrl;
  });

  const maxDims = [1600, 1280, 960, 720];
  const qualities = [0.82, 0.68, 0.54];
  let bestUrl = rawDataUrl;

  for (const maxEdge of maxDims) {
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) break;
    ctx.drawImage(img, 0, 0, w, h);

    for (const q of qualities) {
      const candidate = canvas.toDataURL('image/jpeg', q);
      bestUrl = candidate;
      const b64Len = candidate.length - (candidate.indexOf(',') + 1);
      if (b64Len <= maxBytes) {
        const b64 = candidate.slice(candidate.indexOf(',') + 1);
        return {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          mimeType: 'image/jpeg',
          base64: b64,
          dataUrl: candidate,
          name: file.name || 'photo.jpg',
          sizeBytes: Math.floor((b64.length * 3) / 4),
        };
      }
    }
  }

  const finalComma = bestUrl.indexOf(',');
  const finalB64 = finalComma > 0 ? bestUrl.slice(finalComma + 1) : rawB64;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    mimeType: 'image/jpeg',
    base64: finalB64,
    dataUrl: bestUrl,
    name: file.name || 'photo.jpg',
    sizeBytes: Math.floor((finalB64.length * 3) / 4),
  };
}

/**
 * Compress multiple images with bounded concurrency while emitting results in original selection order
 * so thumbnails appear promptly and 1/N ordering matches what the user picked.
 */
export async function compressImageFilesConcurrent(
  files: File[],
  maxBytes = 150_000,
  concurrency = 3,
  onEach?: (compressed: PendingImage, index: number) => void,
  onError?: (err: unknown, file: File) => void
): Promise<PendingImage[]> {
  if (files.length === 0) return [];
  const slots = new Array<PendingImage | 'error' | undefined>(files.length);
  let nextIdx = 0;
  let nextEmit = 0;
  const flush = () => {
    while (nextEmit < files.length && slots[nextEmit] !== undefined) {
      const item = slots[nextEmit];
      if (item && item !== 'error') onEach?.(item, nextEmit);
      nextEmit++;
    }
  };
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), files.length) }, async () => {
    while (nextIdx < files.length) {
      const i = nextIdx++;
      const file = files[i];
      try {
        slots[i] = await compressImageFile(file, maxBytes);
      } catch (err) {
        slots[i] = 'error';
        onError?.(err, file);
      }
      flush();
    }
  });
  await Promise.all(workers);
  flush();
  return slots.filter((x): x is PendingImage => Boolean(x && x !== 'error'));
}

export function getPendingImageFromStore(sessionKey: string, imageId: string): PendingImage | undefined {
  return (pendingImagesBySession.get(sessionKey) || []).find((x) => x.id === imageId);
}

export function hasDraftOrAttachmentsInStore(sessionKey: string): boolean {
  const imgs = pendingImagesBySession.get(sessionKey);
  const files = pendingFilesBySession.get(sessionKey);
  if ((imgs && imgs.length > 0) || (files && files.length > 0)) return true;
  return getSavedDraftText(sessionKey).trim().length > 0;
}

/** Extract a lightweight JPEG poster thumbnail + duration from a local video file (fails gracefully after 2.5s) */
export async function extractVideoPoster(
  file: File
): Promise<{ posterDataUrl?: string; durationSec?: number }> {
  return new Promise((resolve) => {
    let settled = false;
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const finish = (res: { posterDataUrl?: string; durationSec?: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      video.src = '';
      resolve(res);
    };

    const timer = setTimeout(() => finish({}), 2500);

    video.onloadeddata = () => {
      const durationSec = Number.isFinite(video.duration) ? video.duration : undefined;
      try {
        const targetW = 160;
        const vw = video.videoWidth || 160;
        const vh = video.videoHeight || 160;
        const scale = Math.min(1, targetW / Math.max(vw, vh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          finish({ posterDataUrl: canvas.toDataURL('image/jpeg', 0.72), durationSec });
          return;
        }
      } catch {
        // fallback to duration only
      }
      finish({ durationSec });
    };
    video.onerror = () => finish({});
    video.src = url;
  });
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  return uint8ArrayToBase64(new Uint8Array(buf));
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Gentle 3-slot concurrency gate so uploading 18–50 screenshots at once never floods mobile radio or bridge!
let activeImageUploadSlots = 0;
const imageUploadWaiters: Array<() => void> = [];

function acquireImageUploadSlot(): Promise<void> {
  if (activeImageUploadSlots < 3) {
    activeImageUploadSlots++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    imageUploadWaiters.push(() => {
      activeImageUploadSlots++;
      resolve();
    });
  });
}

function releaseImageUploadSlot(): void {
  activeImageUploadSlots = Math.max(0, activeImageUploadSlots - 1);
  const next = imageUploadWaiters.shift();
  if (next) next();
}

// Deduplicate concurrent uploads AND remember recently completed uploads (closing the microtask gap
// between upload resolution and React setImages flushing into state).
const inflightImageUploads = new Map<
  string,
  Promise<{ desktopPath: string; name: string; mimeType: string; sizeBytes: number }>
>();
const completedImageUploads = new Map<
  string,
  { desktopPath: string; name: string; mimeType: string; sizeBytes: number }
>();

/**
 * Upload a compressed image directly to the desktop's Upload Files folder via chunked/R2 upload API,
 * enabling UNLIMITED photos per message (18, 30, 50+) with tiny ~2 KB WebSocket send frames!
 */
export function uploadImageToDesktop(
  img: PendingImage
): Promise<{ desktopPath: string; name: string; mimeType: string; sizeBytes: number }> {
  const alreadyDone = completedImageUploads.get(img.id);
  if (alreadyDone) return Promise.resolve(alreadyDone);
  const existing = inflightImageUploads.get(img.id);
  if (existing) return existing;

  const task = (async () => {
    let aborted = false;
    const ctrl: {
      abort: () => void;
      uploadId?: string;
      r2?: { r2Key: string; uploadId: string; multipart: boolean };
    } = {
      abort: () => {
        aborted = true;
      },
    };
    activeUploadControllers.set(img.id, ctrl);

    await acquireImageUploadSlot();
    try {
      if (aborted) throw new Error('已取消上传');
      const rawBytes = base64ToUint8Array(img.base64);
      if (rawBytes.byteLength === 0) throw new Error('图片数据为空');

      const safeExt = img.mimeType.includes('png') ? '.png' : img.mimeType.includes('webp') ? '.webp' : '.jpg';
      const fileName = /\.[a-z0-9]{2,5}$/i.test(img.name || '') ? img.name : `${img.name || 'photo'}${safeExt}`;
      const mimeType = img.mimeType || 'image/jpeg';

      const startRes = await api.uploadStart({
        name: fileName,
        mimeType,
        totalSize: rawBytes.byteLength,
      });
      const { uploadId, chunkSize } = startRes;
      ctrl.uploadId = uploadId;

      // Large images (>= 1 MB raw) come back in R2 mode; the binary WS chunk endpoint rejects chunks over ~940 KB.
      if (startRes.mode === 'r2' && startRes.r2Key) {
        const r2Key = startRes.r2Key;
        const multipart = Boolean(startRes.multipart);
        ctrl.r2 = { r2Key, uploadId, multipart };
        const abortR2 = () => api.uploadR2Abort(ctrl.r2!);
        const uploadedParts: Array<{ partNumber: number; etag: string }> = [];
        if (multipart) {
          const partBytes = Math.max(5 * 1024 * 1024, chunkSize || 5 * 1024 * 1024);
          for (let offset = 0, partNumber = 1; offset < rawBytes.byteLength; offset += partBytes, partNumber++) {
            if (aborted) {
              await abortR2();
              throw new Error('已取消上传');
            }
            const slice = rawBytes.subarray(offset, Math.min(rawBytes.byteLength, offset + partBytes));
            const part = await api.uploadR2Part({ r2Key, uploadId, partNumber, mimeType, bytes: slice });
            uploadedParts.push(part);
          }
        } else {
          if (aborted) {
            await abortR2();
            throw new Error('已取消上传');
          }
          await api.uploadR2Part({ r2Key, uploadId, partNumber: 0, mimeType, bytes: rawBytes });
        }
        if (aborted) {
          await abortR2();
          throw new Error('已取消上传');
        }
        return await api.uploadR2Complete({
          r2Key,
          uploadId,
          multipart,
          parts: uploadedParts,
          name: fileName,
          mimeType,
          totalSize: rawBytes.byteLength,
        });
      }

      if (aborted) {
        await api.uploadAbort(uploadId);
        throw new Error('已取消上传');
      }

      for (let offset = 0; offset < rawBytes.byteLength; offset += chunkSize) {
        const slice = rawBytes.subarray(offset, Math.min(rawBytes.byteLength, offset + chunkSize));
        let lastErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (aborted) throw new Error('已取消上传');
          try {
            await api.uploadChunkBinary(uploadId, offset, slice);
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
          }
        }
        if (lastErr) throw lastErr;
      }

      if (aborted) {
        await api.uploadAbort(uploadId);
        throw new Error('已取消上传');
      }

      return await api.uploadFinish(uploadId);
    } catch (err) {
      if (ctrl.r2) {
        void api.uploadR2Abort(ctrl.r2);
      } else if (ctrl.uploadId && !aborted) {
        void api.uploadAbort(ctrl.uploadId);
      }
      throw err;
    } finally {
      releaseImageUploadSlot();
      activeUploadControllers.delete(img.id);
    }
  })();

  inflightImageUploads.set(img.id, task);
  const cleanup = () => {
    if (inflightImageUploads.get(img.id) === task) {
      inflightImageUploads.delete(img.id);
    }
  };
  task.then(
    (result) => {
      completedImageUploads.set(img.id, result);
      if (completedImageUploads.size > 100) {
        const firstKey = completedImageUploads.keys().next().value;
        if (firstKey) completedImageUploads.delete(firstKey);
      }
      cleanup();
    },
    () => {
      cleanup();
    }
  );
  return task;
}

/** Return the already-uploaded desktop path, await an in-flight upload for img.id, or start uploading now. */
export async function awaitOrUploadImageToDesktop(
  img: PendingImage
): Promise<{ desktopPath: string; name: string; mimeType: string; sizeBytes: number }> {
  if (img.desktopPath) {
    return {
      desktopPath: img.desktopPath,
      name: img.name,
      mimeType: img.mimeType,
      sizeBytes: img.sizeBytes || Math.floor((img.base64.length * 3) / 4),
    };
  }
  const completed = completedImageUploads.get(img.id);
  if (completed) return completed;
  return uploadImageToDesktop(img);
}

/** Detect if a small file (<= 64 KB) is clean plain text/code that can be inlined directly without chunked disk upload */
export async function tryReadInlineTextFile(file: File): Promise<PendingFile | null> {
  if (file.size === 0 || file.size > INLINE_TEXT_MAX_BYTES) return null;
  if (file.type.startsWith('video/') || file.type.startsWith('audio/') || file.type === 'application/pdf') {
    return null;
  }
  const sampleBuf = await file.slice(0, 2048).arrayBuffer();
  const bytes = new Uint8Array(sampleBuf);
  let suspicious = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) return null;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  if (bytes.length > 0 && suspicious / bytes.length > 0.1) return null;
  const textContent = await file.text();
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name,
    mimeType: file.type || 'text/plain',
    sizeBytes: file.size,
    kind: 'text',
    textContent,
    uploadStatus: 'ready',
    uploadProgress: 100,
  };
}

/**
 * Stream ANY video or binary/large file (up to 200 MB) in 450 KB parallel chunks straight to the connected PC's disk!
 * Completely breaks Antigravity's 20 MB inline video upload limit by handing the real local Windows path to the desktop Agent.
 */
export async function uploadLargeFileToDesktop(
  fileId: string,
  file: File,
  onProgress: (pct: number, phase?: 'cloud' | 'pc') => void
): Promise<{ desktopPath: string; name: string; mimeType: string; sizeBytes: number }> {
  if (file.size <= 0) {
    throw new Error(`文件 ${file.name} 为空，无法上传`);
  }
  if (file.size > MAX_DESKTOP_FILE_BYTES) {
    throw new Error(`文件 ${file.name} (${formatBytes(file.size)}) 超过单文件 200 MB 上限`);
  }

  let aborted = false;
  const ctrl: {
    abort: () => void;
    uploadId?: string;
    r2?: { r2Key: string; uploadId: string; multipart: boolean };
  } = {
    abort: () => {
      aborted = true;
    },
  };
  activeUploadControllers.set(fileId, ctrl);

  try {
    const startRes = await api.uploadStart({
      name: file.name || 'upload.bin',
      mimeType: file.type || 'application/octet-stream',
      totalSize: file.size,
    });
    const { uploadId, chunkSize } = startRes;
    ctrl.uploadId = uploadId;

    // Fast path: Cloudflare R2 Multipart / Single PUT (0..85% phone -> R2, 85..99% R2 -> PC 6-way Range!)
    if (startRes.mode === 'r2' && startRes.r2Key) {
      const r2Key = startRes.r2Key;
      const multipart = Boolean(startRes.multipart);
      ctrl.r2 = { r2Key, uploadId, multipart };

      if (aborted) {
        await api.uploadR2Abort(ctrl.r2);
        throw new Error('已取消上传');
      }

      const uploadedParts: Array<{ partNumber: number; etag: string }> = [];
      let highWaterPct = 1;
      const emitCloudPct = (bytesDone: number) => {
        const nextPct = Math.min(85, Math.max(1, Math.round((bytesDone / file.size) * 85)));
        if (nextPct >= highWaterPct) {
          highWaterPct = nextPct;
          onProgress(nextPct, 'cloud');
        }
      };

      if (!multipart) {
        const buf = await file.arrayBuffer();
        if (aborted) {
          await api.uploadR2Abort(ctrl.r2);
          throw new Error('已取消上传');
        }
        onProgress(1, 'cloud');
        await api.uploadR2Part({
          r2Key,
          uploadId,
          partNumber: 0,
          mimeType: file.type || 'application/octet-stream',
          bytes: buf,
          onProgress: (loaded) => emitCloudPct(loaded),
        });
        emitCloudPct(file.size);
      } else {
        const partBytes = Math.max(5 * 1024 * 1024, chunkSize || 5 * 1024 * 1024);
        const totalParts = Math.ceil(file.size / partBytes);
        let nextPartIdx = 0;
        let completedBytes = 0;
        let uploadFailed = false;
        const inFlightByPart = new Map<number, number>();
        const reportTotal = () => {
          let inflight = 0;
          for (const v of inFlightByPart.values()) inflight += v;
          emitCloudPct(completedBytes + inflight);
        };

        const uploadOnePart = async (partIdx: number) => {
          const start = partIdx * partBytes;
          const end = Math.min(file.size, start + partBytes);
          const buf = await file.slice(start, end).arrayBuffer();
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (aborted) throw new Error('已取消上传');
            if (uploadFailed) throw new Error('上传失败');
            inFlightByPart.set(partIdx, 0);
            try {
              const part = await api.uploadR2Part({
                r2Key,
                uploadId,
                partNumber: partIdx + 1,
                bytes: buf,
                onProgress: (loaded) => {
                  inFlightByPart.set(partIdx, loaded);
                  reportTotal();
                },
              });
              inFlightByPart.delete(partIdx);
              uploadedParts.push(part);
              completedBytes += buf.byteLength;
              reportTotal();
              return;
            } catch (err) {
              inFlightByPart.delete(partIdx);
              reportTotal();
              lastErr = err;
              if (attempt < 2) await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
            }
          }
          throw lastErr;
        };

        const workers = Array.from({ length: Math.min(5, totalParts) }, async () => {
          while (!aborted && !uploadFailed) {
            const idx = nextPartIdx++;
            if (idx >= totalParts) break;
            try {
              await uploadOnePart(idx);
            } catch (err) {
              uploadFailed = true;
              throw err;
            }
          }
        });
        await Promise.all(workers);
        if (aborted) {
          await api.uploadR2Abort(ctrl.r2);
          throw new Error('已取消上传');
        }
      }

      // Stage 2: Merge in R2 + Desktop bridge parallel Range pull to PC disk (smooth live progress indicator 86% -> 98%!)
      let pcPct = 86;
      onProgress(pcPct, 'pc');
      const estPullMs = Math.max(2000, Math.min(20000, (file.size / (1024 * 1024)) * 380));
      const pullStartedAt = Date.now();
      const pcTimer = setInterval(() => {
        const elapsed = Date.now() - pullStartedAt;
        const frac = 1 - Math.exp(-elapsed / estPullMs);
        const nextPct = Math.min(98, 86 + Math.round(frac * 12));
        if (nextPct > pcPct) {
          pcPct = nextPct;
          onProgress(pcPct, 'pc');
        }
      }, 280);
      try {
        const finished = await api.uploadR2Complete({
          r2Key,
          uploadId,
          multipart,
          parts: uploadedParts.sort((a, b) => a.partNumber - b.partNumber),
          name: file.name || 'upload.bin',
          mimeType: file.type || 'application/octet-stream',
          totalSize: file.size,
        });
        clearInterval(pcTimer);
        onProgress(100, 'pc');
        return finished;
      } catch (err) {
        clearInterval(pcTimer);
        throw err;
      }
    }

    // Fallback path: direct 820 KB binary WS chunk pipeline (< 1 MB or when R2 binding absent) with real XHR progress
    if (aborted) {
      await api.uploadAbort(uploadId);
      throw new Error('已取消上传');
    }

    const totalChunks = Math.ceil(file.size / chunkSize);
    let nextChunkIdx = 0;
    let completedChunkBytes = 0;
    let highWaterChunkPct = 1;
    const inFlightByChunk = new Map<number, number>();
    const reportChunkTotal = () => {
      let inflight = 0;
      for (const v of inFlightByChunk.values()) inflight += v;
      const pct = Math.min(99, Math.max(1, Math.round(((completedChunkBytes + inflight) / file.size) * 99)));
      if (pct >= highWaterChunkPct) {
        highWaterChunkPct = pct;
        onProgress(pct, 'pc');
      }
    };

    const sendOneChunk = async (idx: number) => {
      const offset = idx * chunkSize;
      const end = Math.min(file.size, offset + chunkSize);
      const buf = await file.slice(offset, end).arrayBuffer();
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (aborted) throw new Error('已取消上传');
        inFlightByChunk.set(idx, 0);
        try {
          await api.uploadChunkBinary(uploadId, offset, buf, (loaded) => {
            inFlightByChunk.set(idx, loaded);
            reportChunkTotal();
          });
          inFlightByChunk.delete(idx);
          completedChunkBytes += buf.byteLength;
          reportChunkTotal();
          return;
        } catch (err) {
          inFlightByChunk.delete(idx);
          reportChunkTotal();
          lastErr = err;
          if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
      throw lastErr;
    };

    const workers = Array.from({ length: Math.min(6, totalChunks) }, async () => {
      while (!aborted) {
        const idx = nextChunkIdx++;
        if (idx >= totalChunks) break;
        await sendOneChunk(idx);
      }
    });

    await Promise.all(workers);
    if (aborted) {
      await api.uploadAbort(uploadId);
      throw new Error('已取消上传');
    }

    const finished = await api.uploadFinish(uploadId);
    onProgress(100, 'pc');
    return finished;
  } catch (err) {
    if (ctrl.r2) {
      void api.uploadR2Abort(ctrl.r2);
    } else if (ctrl.uploadId && !aborted) {
      void api.uploadAbort(ctrl.uploadId);
    }
    throw err;
  } finally {
    activeUploadControllers.delete(fileId);
  }
}

export function formatAttachedFilesForPrompt(files: PendingFile[]): string {
  return files
    .map((f) => {
      if (f.desktopPath) {
        const isVideo = f.kind === 'video' || (f.mimeType || '').startsWith('video/');
        const dur = formatVideoDuration(f.durationSec);
        const meta = [formatBytes(f.sizeBytes), f.mimeType, dur].filter(Boolean).join(', ');
        if (isVideo) {
          const hint =
            f.sizeBytes > 95 * 1024 * 1024
              ? '（视频超过 95 MB，建议先用 ffmpeg 转码压缩到 100 MB 以内再用原生视频工具读取）'
              : '（请直接读取该本机路径的视频内容）';
          return `[已从手机上传视频到电脑本机: "${f.desktopPath}" (${meta}) ${hint}]`;
        }
        return `[已从手机上传文件到电脑本机: "${f.desktopPath}" (${meta}) — 请直接读取该本机路径]`;
      }
      const body = (f.textContent || '').slice(0, 24000);
      const fence = body.includes('```') ? '````' : '```';
      return `[Attached local file: ${f.name} (${formatBytes(f.sizeBytes)})]\n${fence}\n${body}\n${fence}`;
    })
    .join('\n\n');
}

export function useSessionDraft(sessionKey: string) {
  const [text, setTextState] = useState<string>(() => getSavedDraftText(sessionKey));
  const [images, setImagesState] = useState<PendingImage[]>(() => pendingImagesBySession.get(sessionKey) || []);
  const [files, setFilesState] = useState<PendingFile[]>(() => pendingFilesBySession.get(sessionKey) || []);
  const [hydrated, setHydrated] = useState<boolean>(() => !sessionKey || hydratedAttachmentKeys.has(sessionKey));

  const textRef = useRef(text);
  textRef.current = text;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const filesRef = useRef(files);
  filesRef.current = files;

  useEffect(() => {
    let cancelled = false;
    setTextState(getSavedDraftText(sessionKey));
    const memImgs = pendingImagesBySession.get(sessionKey);
    const memFiles = pendingFilesBySession.get(sessionKey);
    setImagesState(memImgs || []);
    setFilesState(memFiles || []);
    setHydrated(!sessionKey || hydratedAttachmentKeys.has(sessionKey));

    void ensureAttachmentsHydrated(sessionKey).then(() => {
      if (cancelled) return;
      const hydratedImgs = pendingImagesBySession.get(sessionKey) || [];
      const hydratedFiles = pendingFilesBySession.get(sessionKey) || [];
      imagesRef.current = hydratedImgs;
      filesRef.current = hydratedFiles;
      setImagesState(hydratedImgs);
      setFilesState(hydratedFiles);
      setHydrated(true);
    });

    // Subscribe to live store updates so background upload progress & failed draft restore NEVER freeze!
    const onStoreChange = () => {
      if (cancelled) return;
      const liveImgs = pendingImagesBySession.get(sessionKey) || [];
      const liveFiles = pendingFilesBySession.get(sessionKey) || [];
      imagesRef.current = liveImgs;
      filesRef.current = liveFiles;
      setImagesState(liveImgs);
      setFilesState(liveFiles);
    };
    const onTextChange = () => {
      if (cancelled) return;
      const liveText = getSavedDraftText(sessionKey);
      textRef.current = liveText;
      setTextState(liveText);
    };
    let set = attachmentListenersBySession.get(sessionKey);
    if (!set) {
      set = new Set();
      attachmentListenersBySession.set(sessionKey, set);
    }
    set.add(onStoreChange);
    let textSet = draftTextListenersBySession.get(sessionKey);
    if (!textSet) {
      textSet = new Set();
      draftTextListenersBySession.set(sessionKey, textSet);
    }
    textSet.add(onTextChange);

    return () => {
      cancelled = true;
      // Flush this session's debounced text before switching sessions or unmounting (e.g. returning Home)
      // so drafts typed within the 350ms debounce window are never lost or left invisible in draft markers.
      if (pendingDraftSave?.key === sessionKey) flushPendingDraftSave();
      const curSet = attachmentListenersBySession.get(sessionKey);
      curSet?.delete(onStoreChange);
      if (curSet && curSet.size === 0) attachmentListenersBySession.delete(sessionKey);
      const curTextSet = draftTextListenersBySession.get(sessionKey);
      curTextSet?.delete(onTextChange);
      if (curTextSet && curTextSet.size === 0) draftTextListenersBySession.delete(sessionKey);
    };
  }, [sessionKey]);

  const setText = useCallback(
    (next: string | ((prev: string) => string)) => {
      const resolved = typeof next === 'function' ? next(textRef.current) : next;
      textRef.current = resolved;
      // Debounce localStorage writes: every keystroke used to parse+stringify the whole draft map.
      scheduleDraftSave(sessionKey, resolved);
      setTextState(resolved);
    },
    [sessionKey]
  );

  const setImages = useCallback(
    (next: PendingImage[] | ((prev: PendingImage[]) => PendingImage[])) => {
      const resolved = typeof next === 'function' ? next(imagesRef.current) : next;
      imagesRef.current = resolved;
      saveSessionAttachments(sessionKey, resolved, filesRef.current);
      setImagesState(resolved);
    },
    [sessionKey]
  );

  const setFiles = useCallback(
    (next: PendingFile[] | ((prev: PendingFile[]) => PendingFile[])) => {
      const resolved = typeof next === 'function' ? next(filesRef.current) : next;
      filesRef.current = resolved;
      saveSessionAttachments(sessionKey, imagesRef.current, resolved);
      setFilesState(resolved);
    },
    [sessionKey]
  );

  const clear = useCallback(() => {
    textRef.current = '';
    imagesRef.current = [];
    filesRef.current = [];
    clearSavedDraft(sessionKey);
    setTextState('');
    setImagesState([]);
    setFilesState([]);
  }, [sessionKey]);

  return { text, setText, images, setImages, files, setFiles, clear, hydrated };
}

/** Per-session durable message queue (IndexedDB backed — survives reload & app close!) */
export function useSessionQueue(sessionKey: string) {
  const [queue, setQueueState] = useState<QueuedMessage[]>(() => queuedMessagesBySession.get(sessionKey) || []);
  const [claimedIds, setClaimedIds] = useState<Set<string>>(() => {
    const cur = queuedMessagesBySession.get(sessionKey) || [];
    return new Set(cur.filter((q) => claimedOnlineItemIds.has(q.id)).map((q) => q.id));
  });
  const [hydrated, setHydrated] = useState<boolean>(() => !sessionKey || hydratedQueueKeys.has(sessionKey));
  const queueRef = useRef(queue);
  queueRef.current = queue;

  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      if (cancelled) return;
      const next = queuedMessagesBySession.get(sessionKey) || [];
      queueRef.current = next;
      setQueueState(next);
      const nextClaimed = new Set<string>();
      for (const id of claimedOnlineItemIds) {
        if (next.some((q) => q.id === id)) nextClaimed.add(id);
      }
      setClaimedIds((prev) => {
        if (prev.size === nextClaimed.size && [...nextClaimed].every((id) => prev.has(id))) return prev;
        return nextClaimed;
      });
    };
    sync();
    setHydrated(!sessionKey || hydratedQueueKeys.has(sessionKey));
    let listeners = queueListenersBySession.get(sessionKey);
    if (!listeners) {
      listeners = new Set();
      queueListenersBySession.set(sessionKey, listeners);
    }
    listeners.add(sync);

    void ensureQueueHydrated(sessionKey).then(() => {
      if (cancelled) return;
      sync();
      setHydrated(true);
    });
    return () => {
      cancelled = true;
      listeners?.delete(sync);
      if (listeners && listeners.size === 0) queueListenersBySession.delete(sessionKey);
    };
  }, [sessionKey]);

  const commit = useCallback(
    (next: QueuedMessage[]) => {
      queueRef.current = next;
      persistSessionQueue(sessionKey, next);
      setQueueState(next);
    },
    [sessionKey]
  );

  const enqueue = useCallback(
    (item: Omit<QueuedMessage, 'id' | 'createdAt'>) => {
      const full: QueuedMessage = {
        ...item,
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
      };
      commit([...queueRef.current, full]);
      return full;
    },
    [commit]
  );

  const updateQueued = useCallback(
    (id: string, patch: Partial<QueuedMessage>) => {
      commit(
        queueRef.current.map((x) => {
          if (x.id !== id) return x;
          const textChanged = patch.text !== undefined && patch.text !== x.text;
          const imagesChanged =
            patch.images !== undefined &&
            (patch.images.length !== x.images.length ||
              patch.images.some((img, i) => img.id !== x.images[i]?.id));
          const filesChanged =
            patch.files !== undefined &&
            (patch.files.length !== x.files.length ||
              patch.files.some(
                (f, i) =>
                  f.id !== x.files[i]?.id || f.name !== x.files[i]?.name || f.sizeBytes !== x.files[i]?.sizeBytes
              ));
          const next = { ...x, ...patch };
          // An edited payload is a new message: never replay the old payload's idempotency result.
          if (textChanged || imagesChanged || filesChanged) next.clientMsgId = undefined;
          return next;
        })
      );
    },
    [commit]
  );

  const removeQueued = useCallback(
    (id: string) => {
      commit(queueRef.current.filter((x) => x.id !== id));
    },
    [commit]
  );

  const reorderQueued = useCallback(
    (fromIndex: number, toIndex: number) => {
      const cur = queueRef.current;
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= cur.length ||
        toIndex >= cur.length
      ) {
        return;
      }
      const next = cur.slice();
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      commit(next);
    },
    [commit]
  );

  const clearQueue = useCallback(() => {
    commit([]);
  }, [commit]);

  return { queue, claimedIds, hydrated, enqueue, updateQueued, removeQueued, reorderQueued, clearQueue };
}
