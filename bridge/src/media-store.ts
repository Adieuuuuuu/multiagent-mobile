import { execFile } from 'node:child_process';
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

const MAX_REGISTERED_MEDIA = 1200;
const MAX_INLINE_TOTAL_BYTES = 128 * 1024 * 1024; // hard cap on all resident inline base64 payloads
const VIDEO_THUMB_FAILURE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED_VIDEO_THUMBS = 200;
const THUMB_DIRECT_PASS_BYTES = 55_000;
const MAX_FULL_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB safety bound
const MAX_PREVIEW_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_BASE64_CHARS = Math.ceil((MAX_INLINE_IMAGE_BYTES * 4) / 3) + 1024;
export const THUMB_CACHE_DIR = path.join(BRIDGE_CACHE_DIR, 'media-thumbs');

function getAllowedImageRoots(): string[] {
  const home = os.homedir();
  return [
    path.resolve(home, '.gemini', 'antigravity', 'brain'),
    DEFAULT_UPLOADS_DIR,
    BRIDGE_CACHE_DIR,
    LEGACY_UPLOADS_DIR,
    path.resolve(os.tmpdir(), 'multiagent-uploads'),
    path.resolve(os.tmpdir(), 'multiagent-pdf-pages'),
    path.resolve(home, '.codex'),
    path.resolve(home, '.claude'),
  ].map((p) => `${p.toLowerCase()}${path.sep}`);
}

function isAllowedImagePath(filePath: string): boolean {
  const resolved = path.resolve(filePath).toLowerCase();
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

class BridgeMediaStore {
  private entries = new Map<string, RegisteredMedia>();
  private inlineBytes = 0;
  private inflightThumbs = new Map<string, Promise<Buffer | null>>();
  private failedVideoThumbs = new Map<string, number>();
  private activeResizes = 0;
  private resizeWaiters: Array<() => void> = [];

  private acquireResizeSlot(): Promise<void> {
    if (this.activeResizes < 4) {
      this.activeResizes++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.resizeWaiters.push(() => {
        this.activeResizes++;
        resolve();
      });
    });
  }

  private releaseResizeSlot(): void {
    this.activeResizes = Math.max(0, this.activeResizes - 1);
    const next = this.resizeWaiters.shift();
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
    let sizeBytes: number | undefined;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_PREVIEW_IMAGE_BYTES) return null;
      sizeBytes = st.size;
    } catch {
      return null;
    }
    const mime = mimeType && mimeType.startsWith('image/') ? mimeType : mimeFromImagePath(resolved);
    const id = makeMediaId(`file:${resolved.toLowerCase()}`);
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
    if (!fs.existsSync(resolved)) return null;
    let sizeBytes: number | undefined;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_PREVIEW_IMAGE_BYTES) return null;
      sizeBytes = st.size;
    } catch {
      return null;
    }
    const mime = mimeType && mimeType.startsWith('image/') ? mimeType : mimeFromImagePath(resolved);
    const id = makeMediaId(`preview:${resolved.toLowerCase()}:${sizeBytes}`);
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
    const mime = mimeType && mimeType.startsWith('image/') ? mimeType : 'image/jpeg';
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

  private async resizeWithPython(inputPath: string, outPath: string, maxEdge: number, quality: number): Promise<Buffer | null> {
    const tmpOut = `${outPath}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    const script = [
      'import os, sys',
      'from PIL import Image, ImageOps',
      'src, dst, tmp, max_e, q = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])',
      'im = Image.open(src)',
      'im = ImageOps.exif_transpose(im)',
      'if im.mode not in ("RGB", "L"):',
      '    im = im.convert("RGB")',
      'im.thumbnail((max_e, max_e), Image.Resampling.LANCZOS)',
      'im.save(tmp, "JPEG", quality=q, optimize=True)',
      'os.replace(tmp, dst)',
    ].join('\n');
    try {
      await this.acquireResizeSlot();
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await execFileAsync('python', ['-c', script, inputPath, outPath, tmpOut, String(maxEdge), String(quality)], {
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

  private async ensureVariant(
    id: string,
    srcPath: string | null,
    rawBuf: Buffer,
    variant: 'thumb' | 'web'
  ): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const cacheKey = `${id}_${variant}`;
    const cachePath = path.join(THUMB_CACHE_DIR, `${cacheKey}.jpg`);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = fs.readFileSync(cachePath);
        if (cached.length > 0) return { bytes: cached, mimeType: 'image/jpeg' };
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
          const maxEdge = variant === 'thumb' ? 360 : 1920;
          const quality = variant === 'thumb' ? 76 : 84;
          return await this.resizeWithPython(inputPath, cachePath, maxEdge, quality);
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
      return { bytes: resized, mimeType: 'image/jpeg' };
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
          await this.acquireResizeSlot();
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
    thumb: boolean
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
    if (thumb) {
      if (rawBytes.length <= THUMB_DIRECT_PASS_BYTES) {
        return { bytes: rawBytes, mimeType: entry.mimeType, name };
      }
      const thumbRes = await this.ensureVariant(entry.id, entry.filePath || null, rawBytes, 'thumb');
      if (thumbRes) return { ...thumbRes, name };
    }

    // For full-res lightbox: keep under ~850 KB WS binary frame cleanly via high-quality 1920px JPEG when huge (> 780 KB)
    if (rawBytes.length > 780_000) {
      const webRes = await this.ensureVariant(entry.id, entry.filePath || null, rawBytes, 'web');
      if (webRes && webRes.bytes.length <= 900_000) {
        return { ...webRes, name };
      }
      const fallbackThumb = await this.ensureVariant(entry.id, entry.filePath || null, rawBytes, 'thumb');
      if (fallbackThumb) return { ...fallbackThumb, name };
    }

    if (rawBytes.length > MAX_FULL_IMAGE_BYTES) {
      throw new Error('图片体积过大');
    }
    return { bytes: rawBytes, mimeType: entry.mimeType, name };
  }
}

export const mediaStore = new BridgeMediaStore();
