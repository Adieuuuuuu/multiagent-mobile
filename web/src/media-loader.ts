/**
 * Client-side media loading scheduler:
 * - Caps concurrent background thumbnail requests (default 4) so opening a chat with 45+ images
 *   never causes an HTTP/2 / WebKit request storm or starves visible thumbs on iPad Safari.
 * - Lets foreground views (ImageLightbox full-res & FileViewerSheet active page) pause queued
 *   background thumbnails so tapped images and Word/PPT/PDF pages get 100% network + bridge priority.
 * - Remembers loaded URLs so revisits and re-renders bypass the queue at 0ms and hit browser HTTP cache.
 */

const MAX_CONCURRENT_THUMBS = 4;
const MAX_LOADED_CACHE = 1500;
const SLOT_SAFETY_TIMEOUT_MS = 15_000;
const FOREGROUND_SAFETY_TIMEOUT_MS = 12_000;

interface PendingThumbTask {
  url: string;
  onGrant: () => void;
  granted: boolean;
  released: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const loadedUrls = new Set<string>();
const queue: PendingThumbTask[] = [];
let activeThumbCount = 0;
let foregroundHolders = 0;

function isImmediateUrl(url: string): boolean {
  return !url || url.startsWith('data:') || url.startsWith('blob:');
}

export function isMediaUrlLoaded(url: string | null | undefined): boolean {
  if (!url) return false;
  if (isImmediateUrl(url)) return true;
  return loadedUrls.has(url);
}

export function markMediaUrlLoaded(url: string | null | undefined): void {
  if (!url || isImmediateUrl(url)) return;
  if (loadedUrls.has(url)) return;
  if (loadedUrls.size >= MAX_LOADED_CACHE) {
    const oldest = loadedUrls.values().next().value;
    if (oldest) loadedUrls.delete(oldest);
  }
  loadedUrls.add(url);
}

function pumpQueue(): void {
  if (foregroundHolders > 0) return;
  while (activeThumbCount < MAX_CONCURRENT_THUMBS && queue.length > 0) {
    const task = queue.shift()!;
    if (task.released) continue;
    task.granted = true;
    activeThumbCount++;
    task.timer = setTimeout(() => {
      if (!task.released) {
        task.released = true;
        task.timer = null;
        activeThumbCount = Math.max(0, activeThumbCount - 1);
        pumpQueue();
      }
    }, SLOT_SAFETY_TIMEOUT_MS);
    task.onGrant();
  }
}

/**
 * Request a concurrency slot to start fetching a background thumbnail URL.
 * Returns a release/cancel callback to invoke on img onLoad, onError, or unmount.
 */
export function requestThumbLoadSlot(url: string, onGrant: () => void): () => void {
  if (!url) return () => {};
  if (isMediaUrlLoaded(url)) {
    onGrant();
    return () => {};
  }
  const task: PendingThumbTask = {
    url,
    onGrant,
    granted: false,
    released: false,
    timer: null,
  };
  queue.push(task);
  pumpQueue();

  return () => {
    if (task.released) return;
    task.released = true;
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    if (task.granted) {
      activeThumbCount = Math.max(0, activeThumbCount - 1);
      pumpQueue();
    } else {
      const idx = queue.indexOf(task);
      if (idx >= 0) queue.splice(idx, 1);
    }
  };
}

/**
 * Pause starting new background chat thumbnails while a foreground image (Lightbox full-res
 * or FileViewer page) is loading. Always call the returned release function when done/unmounted.
 */
export function acquireForegroundMediaSlot(): () => void {
  foregroundHolders++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(safetyTimer);
    foregroundHolders = Math.max(0, foregroundHolders - 1);
    if (foregroundHolders === 0) pumpQueue();
  };
  const safetyTimer = setTimeout(release, FOREGROUND_SAFETY_TIMEOUT_MS);
  return release;
}

const prefetchedUrls = new Set<string>();

/** Quietly warm browser + edge cache for adjacent gallery images after the active image loads. */
export function prefetchImageUrl(url: string | null | undefined): void {
  if (!url || isImmediateUrl(url) || loadedUrls.has(url) || prefetchedUrls.has(url)) return;
  if (typeof Image === 'undefined') return;
  if (prefetchedUrls.size >= 400) {
    const oldest = prefetchedUrls.values().next().value;
    if (oldest) prefetchedUrls.delete(oldest);
  }
  prefetchedUrls.add(url);
  const img = new Image();
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.onload = () => {
    markMediaUrlLoaded(url);
  };
  img.onerror = () => {
    prefetchedUrls.delete(url);
  };
  img.src = url;
}

/** Test-only helper to reset module state cleanly between unit tests. */
export function __resetMediaLoaderForTest(): void {
  for (const t of queue.splice(0)) {
    t.released = true;
    if (t.timer) clearTimeout(t.timer);
  }
  loadedUrls.clear();
  prefetchedUrls.clear();
  activeThumbCount = 0;
  foregroundHolders = 0;
}

export function __getMediaLoaderStatsForTest() {
  return {
    activeThumbCount,
    queuedCount: queue.length,
    foregroundHolders,
    loadedCount: loadedUrls.size,
  };
}
