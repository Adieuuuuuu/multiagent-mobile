import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BRIDGE_CACHE_DIR, DEFAULT_UPLOADS_DIR, LEGACY_UPLOADS_DIR } from './config.js';

const execFileAsync = promisify(execFile);

interface RegisteredMedia {
  id: string;
  mimeType: string;
  name?: string;
  filePath?: string;
  inlineBase64?: string;
  sizeBytes?: number;
  isVideo?: boolean;
}

type ResizeFormat = 'webp' | 'jpeg';
type ResizePriority = 'high' | 'normal';

interface ResizeJob {
  inputPath: string;
  outPath: string;
  tmpOut: string;
  maxEdge: number;
  quality: number;
  format: ResizeFormat;
  resolve: (ok: boolean) => void;
}

const MAX_REGISTERED_MEDIA = 4000;
const MAX_INLINE_TOTAL_BYTES = 128 * 1024 * 1024; // hard cap on all resident inline base64 payloads
const VIDEO_THUMB_FAILURE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED_VIDEO_THUMBS = 200;
const THUMB_DIRECT_PASS_BYTES = 12_000; // Only skip resize when already tiny (<= 12 KB)
const FULL_WEBP_MIN_BYTES = 90_000; // Re-encode larger JPEGs to crisp WebP when smaller
const FULL_PNG_WEBP_MIN_BYTES = 50_000; // Screenshots in PNG shrink 5-8x as WebP
const MAX_FULL_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB safety bound
const MAX_PREVIEW_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_BASE64_CHARS = Math.ceil((MAX_INLINE_IMAGE_BYTES * 4) / 3) + 1024;
const WORKER_POOL_SIZE = 2;
const WORKER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const WORKER_JOB_TIMEOUT_MS = 8000;
export const THUMB_CACHE_DIR = path.join(BRIDGE_CACHE_DIR, 'media-thumbs');

const PYTHON_RESIZE_LOOP = [
  'import json, os, sys',
  'from PIL import Image, ImageOps',
  'for raw in sys.stdin:',
  '    line = raw.strip()',
  '    if not line:',
  '        continue',
  '    req_id = None',
  '    tmp = ""',
  '    try:',
  '        req = json.loads(line)',
  '        req_id = req.get("id")',
  '        src, dst, tmp = req["src"], req["dst"], req["tmp"]',
  '        max_e, q, fmt = int(req["maxEdge"]), int(req["quality"]), str(req.get("fmt", "WEBP")).upper()',
  '        with Image.open(src) as im:',
  '            im = ImageOps.exif_transpose(im)',
  '            if fmt == "WEBP":',
  '                if im.mode not in ("RGB", "RGBA", "L"):',
  '                    im = im.convert("RGB")',
  '                im.thumbnail((max_e, max_e), Image.Resampling.LANCZOS)',
  '                im.save(tmp, "WEBP", quality=q, method=4)',
  '            else:',
  '                if im.mode not in ("RGB", "L"):',
  '                    im = im.convert("RGB")',
  '                im.thumbnail((max_e, max_e), Image.Resampling.LANCZOS)',
  '                im.save(tmp, "JPEG", quality=q, optimize=True)',
  '        os.replace(tmp, dst)',
  '        sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\\n")',
  '        sys.stdout.flush()',
  '    except Exception as e:',
  '        if tmp and os.path.exists(tmp):',
  '            try:',
  '                os.unlink(tmp)',
  '            except OSError:',
  '                pass',
  '        sys.stdout.write(json.dumps({"id": req_id, "ok": False, "err": str(e)[:200]}) + "\\n")',
  '        sys.stdout.flush()',
].join('\n');

interface PersistentPythonWorker {
  proc: ChildProcess;
  busy: boolean;
  buffer: string;
  currentReqId: number | null;
  currentResolve: ((ok: boolean) => void) | null;
  jobTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
}

/**
 * Long-lived Python/Pillow worker pool with 2-tier priority scheduling (full-res Lightbox / FileViewer
 * images always preempt background chat thumbnail batches). Eliminates ~200-500ms Windows process
 * startup + PIL import overhead per image, cutting typical resize latency to ~10-30ms.
 */
class PersistentImageWorkerPool {
  private workers = new Set<PersistentPythonWorker>();
  private highQueue: ResizeJob[] = [];
  private normalQueue: ResizeJob[] = [];
  private nextReqId = 1;
  private disposed = false;

  enqueue(job: Omit<ResizeJob, 'resolve'>, priority: ResizePriority): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const fullJob: ResizeJob = { ...job, resolve };
      if (priority === 'high') this.highQueue.push(fullJob);
      else this.normalQueue.push(fullJob);
      this.pump();
    });
  }

  private dequeue(): ResizeJob | undefined {
    return this.highQueue.shift() || this.normalQueue.shift();
  }

  private killWorker(w: PersistentPythonWorker): void {
    if (w.jobTimer) {
      clearTimeout(w.jobTimer);
      w.jobTimer = null;
    }
    if (w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
    this.workers.delete(w);
    const pendingResolve = w.currentResolve;
    w.currentResolve = null;
    w.currentReqId = null;
    w.busy = false;
    try {
      w.proc.kill();
    } catch {}
    if (pendingResolve) pendingResolve(false);
    this.pump();
  }

  private scheduleIdleKill(w: PersistentPythonWorker): void {
    if (w.idleTimer) clearTimeout(w.idleTimer);
    w.idleTimer = setTimeout(() => {
      if (!w.busy) this.killWorker(w);
    }, WORKER_IDLE_TIMEOUT_MS);
    w.idleTimer.unref?.();
  }

  private spawnWorker(): PersistentPythonWorker | null {
    try {
      const proc = spawn('python', ['-X', 'utf8', '-u', '-c', PYTHON_RESIZE_LOOP], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const worker: PersistentPythonWorker = {
        proc,
        busy: false,
        buffer: '',
        currentReqId: null,
        currentResolve: null,
        jobTimer: null,
        idleTimer: null,
      };
      this.workers.add(worker);
      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        worker.buffer += chunk;
        let nl = worker.buffer.indexOf('\n');
        while (nl >= 0) {
          const line = worker.buffer.slice(0, nl).trim();
          worker.buffer = worker.buffer.slice(nl + 1);
          nl = worker.buffer.indexOf('\n');
          if (!line) continue;
          let parsed: { id?: number; ok?: boolean } | null = null;
          try {
            parsed = JSON.parse(line) as { id?: number; ok?: boolean };
          } catch {
            continue;
          }
          if (parsed && worker.currentReqId !== null && parsed.id === worker.currentReqId) {
            if (worker.jobTimer) {
              clearTimeout(worker.jobTimer);
              worker.jobTimer = null;
            }
            const done = worker.currentResolve;
            worker.currentResolve = null;
            worker.currentReqId = null;
            worker.busy = false;
            this.scheduleIdleKill(worker);
            done?.(Boolean(parsed.ok));
            this.pump();
          }
        }
      });
      const onDead = () => this.killWorker(worker);
      proc.on('error', onDead);
      proc.on('exit', onDead);
      proc.stdin?.on('error', onDead);
      this.scheduleIdleKill(worker);
      return worker;
    } catch {
      return null;
    }
  }

  private dispatch(worker: PersistentPythonWorker, job: ResizeJob): void {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    const reqId = this.nextReqId++;
    worker.busy = true;
    worker.currentReqId = reqId;
    worker.currentResolve = job.resolve;
    worker.jobTimer = setTimeout(() => {
      this.killWorker(worker);
    }, WORKER_JOB_TIMEOUT_MS);
    worker.jobTimer.unref?.();
    const payload = JSON.stringify({
      id: reqId,
      src: job.inputPath,
      dst: job.outPath,
      tmp: job.tmpOut,
      maxEdge: job.maxEdge,
      quality: job.quality,
      fmt: job.format === 'webp' ? 'WEBP' : 'JPEG',
    });
    try {
      fs.mkdirSync(path.dirname(job.outPath), { recursive: true });
      worker.proc.stdin?.write(`${payload}\n`);
    } catch {
      this.killWorker(worker);
    }
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.highQueue.length > 0 || this.normalQueue.length > 0) {
      let idle: PersistentPythonWorker | undefined;
      for (const w of this.workers) {
        if (!w.busy) {
          idle = w;
          break;
        }
      }
      if (!idle && this.workers.size < WORKER_POOL_SIZE) {
        idle = this.spawnWorker() || undefined;
      }
      if (!idle) return;
      const next = this.dequeue();
      if (!next) return;
      this.dispatch(idle, next);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const q of [this.highQueue, this.normalQueue]) {
      for (const job of q.splice(0)) job.resolve(false);
    }
    for (const w of Array.from(this.workers)) {
      this.killWorker(w);
    }
  }
}

const SAFE_RASTER_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);
const SAFE_VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.3gp', '.mpg', '.mpeg']);
const BLOCKED_MEDIA_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.cc-switch',
  'multiagent-claude-cfg',
]);

export function isSafeRasterImageMime(mimeType?: string): boolean {
  if (!mimeType) return false;
  return SAFE_RASTER_IMAGE_MIMES.has(mimeType.split(';')[0].trim().toLowerCase());
}

function normalizeSafeRasterImageMime(mimeType: string | undefined, filePath?: string): string | null {
  if (mimeType) {
    const base = mimeType.split(';')[0].trim().toLowerCase();
    if (base === 'image/jpg') return 'image/jpeg';
    if (SAFE_RASTER_IMAGE_MIMES.has(base)) return base;
    // Reject SVG and any non-raster image/non-image MIME explicitly (defense against same-origin SVG XSS).
    return null;
  }
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (!SAFE_RASTER_IMAGE_EXTS.has(ext)) return null;
    return mimeFromImagePath(filePath);
  }
  return null;
}

function hasBlockedMediaSegment(resolvedPath: string): boolean {
  const segments = resolvedPath.toLowerCase().split(/[\\/]+/).filter(Boolean);
  return segments.some((s) => BLOCKED_MEDIA_DIR_SEGMENTS.has(s));
}

function getAllowedImageRoots(): string[] {
  const home = os.homedir();
  return [
    path.resolve(home, '.gemini', 'antigravity', 'brain'),
    DEFAULT_UPLOADS_DIR,
    BRIDGE_CACHE_DIR,
    LEGACY_UPLOADS_DIR,
    path.resolve(os.tmpdir(), 'multiagent-uploads'),
    path.resolve(os.tmpdir(), 'multiagent-pdf-pages'),
    // Narrow to dedicated image subdirectories only — never expose whole ~/.codex or ~/.claude
    // (which contain auth.json, config.toml, .credentials.json, settings.json).
    path.resolve(home, '.codex', 'images'),
    path.resolve(home, '.codex', 'tmp'),
    path.resolve(home, '.codex', 'visualizations'),
    path.resolve(home, '.claude', 'image-cache'),
  ].map((p) => `${p.toLowerCase()}${path.sep}`);
}

function isAllowedImagePath(filePath: string): boolean {
  const resolved = path.resolve(filePath).toLowerCase();
  if (hasBlockedMediaSegment(resolved)) return false;
  return getAllowedImageRoots().some((root) => resolved.startsWith(root));
}

export function mimeFromImagePath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  if (ext === '.avif') return 'image/avif';
  return 'image/jpeg';
}

export function mimeFromVideoPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.avi') return 'video/x-msvideo';
  if (ext === '.m4v') return 'video/x-m4v';
  if (ext === '.3gp') return 'video/3gpp';
  if (ext === '.mpg' || ext === '.mpeg') return 'video/mpeg';
  return 'video/mp4';
}

function makeMediaId(seed: string): string {
  return `m_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 18)}`;
}

/** Canonical mediaId for any on-disk image so registerFile & registerPreviewImage share disk, edge & browser cache. */
function makeCanonicalFileMediaId(resolvedPath: string, sizeBytes: number, mtimeMs: number): string {
  return makeMediaId(`file:${resolvedPath.toLowerCase()}:${sizeBytes}:${Math.trunc(mtimeMs)}`);
}

class BridgeMediaStore {
  private entries = new Map<string, RegisteredMedia>();
  private inlineBytes = 0;
  private inflightThumbs = new Map<string, Promise<Buffer | null>>();
  private failedVideoThumbs = new Map<string, number>();
  private activeResizes = 0;
  private highResizeWaiters: Array<() => void> = [];
  private normalResizeWaiters: Array<() => void> = [];
  private resizePool = new PersistentImageWorkerPool();

  dispose(): void {
    this.resizePool.dispose();
  }

  private acquireResizeSlot(priority: ResizePriority = 'normal'): Promise<void> {
    if (this.activeResizes < 4) {
      this.activeResizes++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiter = () => {
        this.activeResizes++;
        resolve();
      };
      if (priority === 'high') this.highResizeWaiters.push(waiter);
      else this.normalResizeWaiters.push(waiter);
    });
  }

  private releaseResizeSlot(): void {
    this.activeResizes = Math.max(0, this.activeResizes - 1);
    const next = this.highResizeWaiters.shift() || this.normalResizeWaiters.shift();
    if (next) next();
  }

  private dropEntry(id: string): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    if (existing.inlineBase64) this.inlineBytes = Math.max(0, this.inlineBytes - existing.inlineBase64.length);
    this.entries.delete(id);
  }

  private put(entry: RegisteredMedia): RegisteredMedia {
    if (this.entries.has(entry.id)) {
      this.dropEntry(entry.id);
    } else if (this.entries.size >= MAX_REGISTERED_MEDIA) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.dropEntry(oldest);
    }
    this.entries.set(entry.id, entry);
    if (entry.inlineBase64) {
      this.inlineBytes += entry.inlineBase64.length;
      // Evict oldest inline payloads (never the entry just stored) once the resident byte budget is exceeded.
      if (this.inlineBytes > MAX_INLINE_TOTAL_BYTES) {
        for (const [id, e] of this.entries) {
          if (this.inlineBytes <= MAX_INLINE_TOTAL_BYTES) break;
          if (id === entry.id || !e.inlineBase64) continue;
          this.dropEntry(id);
        }
      }
    }
    return entry;
  }

  /** True while a previously registered media id is still resident (used by adapter-side caches). */
  hasMedia(id: string): boolean {
    return Boolean(id) && this.entries.has(id);
  }

  registerFile(filePath: string, mimeType?: string, name?: string): {
    mediaId: string;
    thumbUrl: string;
    fullUrl: string;
    mimeType: string;
    sizeBytes?: number;
  } | null {
    if (!filePath) return null;
    let resolved: string;
    try {
      resolved = fs.realpathSync(path.resolve(filePath));
    } catch {
      return null;
    }
    if (!isAllowedImagePath(resolved) || !fs.existsSync(resolved)) return null;
    const ext = path.extname(resolved).toLowerCase();
    if (!SAFE_RASTER_IMAGE_EXTS.has(ext)) return null;
    const mime = normalizeSafeRasterImageMime(mimeType, resolved);
    if (!mime) return null;
    let sizeBytes: number;
    let mtimeMs: number;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_PREVIEW_IMAGE_BYTES) return null;
      sizeBytes = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return null;
    }
    const id = makeCanonicalFileMediaId(resolved, sizeBytes, mtimeMs);
    this.put({
      id,
      mimeType: mime,
      name: name || path.basename(resolved),
      filePath: resolved,
      sizeBytes,
    });
    return {
      mediaId: id,
      thumbUrl: `/api/media/${id}?thumb=1`,
      fullUrl: `/api/media/${id}`,
      mimeType: mime,
      sizeBytes,
    };
  }

  /** Register a desktop video file so its poster frame can be lazily generated + served via /api/media/:id?thumb=1. */
  registerVideoFile(filePath: string, mimeType?: string, name?: string, _durationSec?: number): {
    mediaId: string;
    thumbUrl: string;
    mimeType: string;
    sizeBytes?: number;
  } | null {
    if (!filePath) return null;
    let resolved: string;
    try {
      resolved = fs.realpathSync(path.resolve(filePath));
    } catch {
      return null;
    }
    if (!isAllowedImagePath(resolved) || !fs.existsSync(resolved)) return null;
    if (!SAFE_VIDEO_EXTS.has(path.extname(resolved).toLowerCase())) return null;
    let sizeBytes: number | undefined;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0) return null;
      sizeBytes = st.size;
    } catch {
      return null;
    }
    const mime = mimeType && mimeType.startsWith('video/') ? mimeType : mimeFromVideoPath(resolved);
    const id = makeMediaId(`video:${resolved.toLowerCase()}`);
    this.put({
      id,
      mimeType: mime,
      name: name || path.basename(resolved),
      filePath: resolved,
      sizeBytes,
      isVideo: true,
    });
    return {
      mediaId: id,
      thumbUrl: `/api/media/${id}?thumb=1`,
      mimeType: mime,
      sizeBytes,
    };
  }

  /** Register an already-authorized preview image (e.g. rendered PDF page or verified workspace image) */
  registerPreviewImage(filePath: string, mimeType?: string, name?: string): {
    mediaId: string;
    thumbUrl: string;
    fullUrl: string;
    mimeType: string;
    sizeBytes?: number;
  } | null {
    if (!filePath) return null;
    let resolved: string;
    try {
      resolved = fs.realpathSync(path.resolve(filePath));
    } catch {
      return null;
    }
    if (!fs.existsSync(resolved) || hasBlockedMediaSegment(resolved)) return null;
    const ext = path.extname(resolved).toLowerCase();
    if (!SAFE_RASTER_IMAGE_EXTS.has(ext)) return null;
    const mime = normalizeSafeRasterImageMime(mimeType, resolved);
    if (!mime) return null;
    let sizeBytes: number;
    let mtimeMs: number;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_PREVIEW_IMAGE_BYTES) return null;
      sizeBytes = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return null;
    }
    const id = makeCanonicalFileMediaId(resolved, sizeBytes, mtimeMs);
    this.put({
      id,
      mimeType: mime,
      name: name || path.basename(resolved),
      filePath: resolved,
      sizeBytes,
    });
    return {
      mediaId: id,
      thumbUrl: `/api/media/${id}?thumb=1`,
      fullUrl: `/api/media/${id}`,
      mimeType: mime,
      sizeBytes,
    };
  }

  registerInlineBase64(base64: string, mimeType: string, name?: string, seedHint?: string): {
    mediaId: string;
    thumbUrl: string;
    fullUrl: string;
    mimeType: string;
    sizeBytes: number;
  } | null {
    const clean = (base64 || '').trim();
    if (!clean || clean.length < 32) return null;
    if (clean.length > MAX_INLINE_BASE64_CHARS) return null;
    const mime = normalizeSafeRasterImageMime(mimeType || 'image/jpeg');
    if (!mime) return null;
    const hashSeed = seedHint
      ? `b64:${seedHint}:${clean.length}:${clean.slice(0, 64)}:${clean.slice(-64)}`
      : `b64:${clean.length}:${clean.slice(0, 96)}:${clean.slice(-96)}`;
    const id = makeMediaId(hashSeed);
    const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    const sizeBytes = Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
    this.put({
      id,
      mimeType: mime,
      name: name || '图片附件',
      inlineBase64: clean,
      sizeBytes,
    });
    return {
      mediaId: id,
      thumbUrl: `/api/media/${id}?thumb=1`,
      fullUrl: `/api/media/${id}`,
      mimeType: mime,
      sizeBytes,
    };
  }

  private async resizeOneShotPython(
    inputPath: string,
    outPath: string,
    tmpOut: string,
    maxEdge: number,
    quality: number,
    format: ResizeFormat,
    priority: ResizePriority
  ): Promise<Buffer | null> {
    const fmt = format === 'webp' ? 'WEBP' : 'JPEG';
    const script = [
      'import os, sys',
      'from PIL import Image, ImageOps',
      'src, dst, tmp, max_e, q, fmt = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), sys.argv[6]',
      'im = Image.open(src)',
      'im = ImageOps.exif_transpose(im)',
      'if fmt == "WEBP":',
      '    if im.mode not in ("RGB", "RGBA", "L"):',
      '        im = im.convert("RGB")',
      '    im.thumbnail((max_e, max_e), Image.Resampling.LANCZOS)',
      '    im.save(tmp, "WEBP", quality=q, method=4)',
      'else:',
      '    if im.mode not in ("RGB", "L"):',
      '        im = im.convert("RGB")',
      '    im.thumbnail((max_e, max_e), Image.Resampling.LANCZOS)',
      '    im.save(tmp, "JPEG", quality=q, optimize=True)',
      'os.replace(tmp, dst)',
    ].join('\n');
    try {
      await this.acquireResizeSlot(priority);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await execFileAsync('python', ['-c', script, inputPath, outPath, tmpOut, String(maxEdge), String(quality), fmt], {
        windowsHide: true,
        timeout: 6000,
      });
      if (fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        if (buf.length > 0) return buf;
      }
    } catch {
      // fallback to raw file if python/PIL fails
    } finally {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {}
      this.releaseResizeSlot();
    }
    return null;
  }

  private async resizeWithPython(
    inputPath: string,
    outPath: string,
    maxEdge: number,
    quality: number,
    format: ResizeFormat,
    priority: ResizePriority
  ): Promise<Buffer | null> {
    const tmpOut = `${outPath}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      const ok = await this.resizePool.enqueue(
        { inputPath, outPath, tmpOut, maxEdge, quality, format },
        priority
      );
      if (ok && fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        if (buf.length > 0) return buf;
      }
    } catch {
      // fall through to one-shot fallback
    } finally {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {}
    }
    return this.resizeOneShotPython(inputPath, outPath, tmpOut, maxEdge, quality, format, priority);
  }

  private async ensureVariant(
    id: string,
    srcPath: string | null,
    rawBuf: Buffer,
    variant: 'thumb' | 'web',
    format: ResizeFormat,
    priority: ResizePriority
  ): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const ext = format === 'webp' ? 'webp' : 'jpg';
    const mimeType = format === 'webp' ? 'image/webp' : 'image/jpeg';
    const cacheKey = `${id}_${variant}2_${format}`;
    const cachePath = path.join(THUMB_CACHE_DIR, `${cacheKey}.${ext}`);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = fs.readFileSync(cachePath);
        if (cached.length > 0) return { bytes: cached, mimeType };
      } catch {}
    }

    let pending = this.inflightThumbs.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        let tempSrc: string | null = null;
        try {
          let inputPath = srcPath;
          if (!inputPath) {
            fs.mkdirSync(THUMB_CACHE_DIR, { recursive: true });
            tempSrc = path.join(THUMB_CACHE_DIR, `${cacheKey}.src`);
            fs.writeFileSync(tempSrc, rawBuf);
            inputPath = tempSrc;
          }
          // Thumbnails render at 66x66px CSS (~198px @3x): 240px WebP is ~2-4 KB (3-5x smaller than 360px JPEG).
          const maxEdge = variant === 'thumb' ? 240 : 1920;
          const quality = variant === 'thumb' ? (format === 'webp' ? 72 : 74) : format === 'webp' ? 82 : 84;
          return await this.resizeWithPython(inputPath, cachePath, maxEdge, quality, format, priority);
        } finally {
          if (tempSrc) {
            try {
              fs.unlinkSync(tempSrc);
            } catch {}
          }
        }
      })();
      this.inflightThumbs.set(cacheKey, pending);
      pending.finally(() => this.inflightThumbs.delete(cacheKey)).catch(() => {});
    }

    const resized = await pending;
    if (resized && resized.length > 0) {
      return { bytes: resized, mimeType };
    }
    return null;
  }

  private isVideoThumbFailureCached(id: string): boolean {
    const failedAt = this.failedVideoThumbs.get(id);
    if (!failedAt) return false;
    if (Date.now() - failedAt < VIDEO_THUMB_FAILURE_TTL_MS) return true;
    this.failedVideoThumbs.delete(id);
    return false;
  }

  private markVideoThumbFailure(id: string): void {
    if (this.failedVideoThumbs.size >= MAX_FAILED_VIDEO_THUMBS) {
      const oldest = this.failedVideoThumbs.keys().next().value;
      if (oldest) this.failedVideoThumbs.delete(oldest);
    }
    this.failedVideoThumbs.set(id, Date.now());
  }

  private async ensureVideoThumb(id: string, srcPath: string): Promise<Buffer | null> {
    const cachePath = path.join(THUMB_CACHE_DIR, `${id}_vthumb.jpg`);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = fs.readFileSync(cachePath);
        if (cached.length > 0) return cached;
      } catch {}
    }
    if (this.isVideoThumbFailureCached(id)) return null;
    const cacheKey = `${id}_vthumb`;
    let pending = this.inflightThumbs.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        try {
          await this.acquireResizeSlot('normal');
          fs.mkdirSync(THUMB_CACHE_DIR, { recursive: true });
          const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
          const tryFrame = async (seek: string): Promise<Buffer | null> => {
            const tmpOut = `${cachePath}.${crypto.randomBytes(3).toString('hex')}.jpg`;
            try {
              await execFileAsync(
                ffmpegBin,
                ['-y', '-loglevel', 'error', '-ss', seek, '-i', srcPath, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', tmpOut],
                { windowsHide: true, timeout: 8000 }
              );
              if (fs.existsSync(tmpOut)) {
                const buf = fs.readFileSync(tmpOut);
                if (buf.length > 0) {
                  fs.renameSync(tmpOut, cachePath);
                  return buf;
                }
              }
            } catch {
              // fall through to cleanup / retry
            } finally {
              try {
                if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
              } catch {}
            }
            return null;
          };
          const first = await tryFrame('0');
          if (first) {
            this.failedVideoThumbs.delete(id);
            return first;
          }
          const second = await tryFrame('1');
          if (second) {
            this.failedVideoThumbs.delete(id);
            return second;
          }
          this.markVideoThumbFailure(id);
          return null;
        } finally {
          this.releaseResizeSlot();
        }
      })();
      this.inflightThumbs.set(cacheKey, pending);
      pending.finally(() => this.inflightThumbs.delete(cacheKey)).catch(() => {});
    }
    return await pending;
  }

  async getMediaBytes(
    mediaId: string,
    thumb: boolean,
    preferWebp = false
  ): Promise<{ bytes: Buffer; mimeType: string; name: string }> {
    const entry = this.entries.get(mediaId);
    if (!entry) {
      throw new Error('图片缓存已过期，请刷新会话后重试');
    }
    if (entry.isVideo) {
      if (!thumb) throw new Error('视频仅支持缩略图预览');
      if (!entry.filePath || !fs.existsSync(entry.filePath)) {
        throw new Error('本机视频文件已不存在');
      }
      if (this.isVideoThumbFailureCached(entry.id)) {
        throw new Error('无法生成视频缩略图');
      }
      const poster = await this.ensureVideoThumb(entry.id, entry.filePath);
      if (poster && poster.length > 0) {
        return { bytes: poster, mimeType: 'image/jpeg', name: entry.name || 'video.jpg' };
      }
      throw new Error('无法生成视频缩略图');
    }

    let rawBytes: Buffer;
    if (entry.filePath) {
      if (!fs.existsSync(entry.filePath)) {
        throw new Error('本机图片文件已不存在');
      }
      try {
        const st = fs.statSync(entry.filePath);
        if (!st.isFile() || st.size > MAX_PREVIEW_IMAGE_BYTES) throw new Error('图片体积过大');
      } catch (err) {
        if (err instanceof Error && err.message === '图片体积过大') throw err;
        throw new Error('本机图片文件无法读取');
      }
      rawBytes = fs.readFileSync(entry.filePath);
    } else if (entry.inlineBase64) {
      rawBytes = Buffer.from(entry.inlineBase64, 'base64');
    } else {
      throw new Error('图片数据为空');
    }

    const name = entry.name || 'image.jpg';
    const targetFormat: ResizeFormat = preferWebp ? 'webp' : 'jpeg';

    if (thumb) {
      if (rawBytes.length <= THUMB_DIRECT_PASS_BYTES && (preferWebp || entry.mimeType !== 'image/webp')) {
        return { bytes: rawBytes, mimeType: entry.mimeType, name };
      }
      const thumbRes = await this.ensureVariant(
        entry.id,
        entry.filePath || null,
        rawBytes,
        'thumb',
        targetFormat,
        'normal'
      );
      if (thumbRes) return { ...thumbRes, name };
    }

    // Preserve animated GIFs when under the WS transfer budget.
    if (entry.mimeType === 'image/gif' && rawBytes.length <= 780_000) {
      return { bytes: rawBytes, mimeType: entry.mimeType, name };
    }

    // Already WebP (e.g. rendered PDF/Office page): pass straight through to WebP-capable browsers,
    // or transcode to JPEG on demand for non-WebP clients.
    if (entry.mimeType === 'image/webp' && rawBytes.length <= 780_000) {
      if (preferWebp) return { bytes: rawBytes, mimeType: 'image/webp', name };
      const jpgFallback = await this.ensureVariant(
        entry.id,
        entry.filePath || null,
        rawBytes,
        'web',
        'jpeg',
        'high'
      );
      if (jpgFallback && jpgFallback.bytes.length <= 900_000) return { ...jpgFallback, name };
      return { bytes: rawBytes, mimeType: 'image/webp', name };
    }

    // For full-res lightbox / file preview:
    // 1. Always compress > 780 KB to stay strictly under Cloudflare DO 1 MiB WS frame limit.
    // 2. When browser supports WebP, also compress > 90 KB images (and > 50 KB PNG screenshots) into
    //    crisp 1920px WebP (2x-8x smaller over cross-border links!), keeping it only when genuinely smaller.
    const shouldTryWebCompress =
      rawBytes.length > 780_000 ||
      (preferWebp &&
        (rawBytes.length > FULL_WEBP_MIN_BYTES ||
          (entry.mimeType === 'image/png' && rawBytes.length > FULL_PNG_WEBP_MIN_BYTES)));

    if (shouldTryWebCompress) {
      const webRes = await this.ensureVariant(
        entry.id,
        entry.filePath || null,
        rawBytes,
        'web',
        targetFormat,
        'high'
      );
      if (
        webRes &&
        webRes.bytes.length <= 900_000 &&
        (rawBytes.length > 780_000 || webRes.bytes.length < rawBytes.length * 0.92)
      ) {
        return { ...webRes, name };
      }
      if (rawBytes.length > 780_000) {
        const fallbackThumb = await this.ensureVariant(
          entry.id,
          entry.filePath || null,
          rawBytes,
          'thumb',
          targetFormat,
          'high'
        );
        if (fallbackThumb) return { ...fallbackThumb, name };
      }
    }

    if (rawBytes.length > MAX_FULL_IMAGE_BYTES) {
      throw new Error('图片体积过大');
    }
    return { bytes: rawBytes, mimeType: entry.mimeType, name };
  }
}

export const mediaStore = new BridgeMediaStore();
process.once('exit', () => {
  mediaStore.dispose();
});
