import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_UPLOADS_DIR } from './config.js';

export const MAX_UPLOAD_SIZE_BYTES = 200 * 1024 * 1024; // 200 MB (breaks Antigravity's 20 MB inline limit!)
export const RECOMMENDED_CHUNK_BYTES = 820 * 1024; // 820 KB raw binary over binary WS frame (0% base64 bloat, safely < 1 MiB DO WS limit!)
const STALE_UPLOAD_MS = 15 * 60 * 1000;

interface ActiveUpload {
  id: string;
  fd: number;
  partPath: string;
  finalPath: string;
  name: string;
  mimeType: string;
  totalSize: number;
  writtenChunks: Map<number, number>; // offset -> byteLength (idempotent on retries!)
  lastTouchAt: number;
}

function sanitizeFileName(rawName: string): string {
  const base = path.basename(String(rawName || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const safe = base.replace(/^\.+/, '') || 'upload.bin';
  if (safe.length <= 100) return safe;
  const ext = path.extname(safe).slice(0, 16);
  const stem = safe.slice(0, 100 - ext.length);
  return `${stem}${ext}`;
}

function todayFolderName(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function timestampPrefix(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}${mm}${ss}-${crypto.randomBytes(2).toString('hex')}`;
}

export class DesktopUploadManager {
  private uploads = new Map<string, ActiveUpload>();
  private readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = rootDir || DEFAULT_UPLOADS_DIR;
  }

  private pruneOldFiles(): void {
    const now = Date.now();
    // Only abort stale incomplete uploads > 15 min idle (completed files live under Upload Files/ for the user to manage manually)
    for (const [id, up] of this.uploads.entries()) {
      if (now - up.lastTouchAt > STALE_UPLOAD_MS) {
        this.abort(id);
      }
    }
  }

  start(params: { name: string; mimeType?: string; totalSize: number }): {
    uploadId: string;
    chunkSize: number;
  } {
    this.pruneOldFiles();
    if (this.uploads.size >= 64) {
      throw new Error('同时上传的文件过多，请等待当前批次完成后重试');
    }
    const totalSize = Number(params.totalSize);
    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_UPLOAD_SIZE_BYTES) {
      throw new Error(`文件大小超出支持范围（最大 ${Math.round(MAX_UPLOAD_SIZE_BYTES / (1024 * 1024))} MB）`);
    }

    const safeName = sanitizeFileName(params.name);
    const dayDir = path.join(this.rootDir, todayFolderName());
    fs.mkdirSync(dayDir, { recursive: true });

    const uploadId = crypto.randomUUID();
    const finalName = `${timestampPrefix()}-${safeName}`;
    const finalPath = path.join(dayDir, finalName);
    const partPath = `${finalPath}.part`;

    const fd = fs.openSync(partPath, 'w+');
    this.uploads.set(uploadId, {
      id: uploadId,
      fd,
      partPath,
      finalPath,
      name: safeName,
      mimeType: String(params.mimeType || 'application/octet-stream').slice(0, 120),
      totalSize,
      writtenChunks: new Map(),
      lastTouchAt: Date.now(),
    });

    return { uploadId, chunkSize: RECOMMENDED_CHUNK_BYTES };
  }

  writeChunkBuffer(params: { uploadId: string; offset: number; data: Buffer }): { receivedBytes: number } {
    const up = this.uploads.get(String(params.uploadId || ''));
    if (!up) {
      throw new Error('上传会话已失效，请重新选择文件上传');
    }
    const offset = Number(params.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > up.totalSize) {
      throw new Error('无效的分片偏移量');
    }
    const buf = params.data;
    if (!buf || buf.length === 0) {
      throw new Error('分片数据为空');
    }
    if (offset + buf.length > up.totalSize) {
      throw new Error('分片写入超出文件声明大小');
    }

    fs.writeSync(up.fd, buf, 0, buf.length, offset);
    up.writtenChunks.set(offset, buf.length);
    up.lastTouchAt = Date.now();
    let receivedBytes = 0;
    for (const sz of up.writtenChunks.values()) receivedBytes += sz;
    return { receivedBytes };
  }

  writeChunk(params: { uploadId: string; offset: number; base64: string }): { receivedBytes: number } {
    if (typeof params.base64 !== 'string' || !params.base64) {
      throw new Error('分片数据为空');
    }
    return this.writeChunkBuffer({
      uploadId: params.uploadId,
      offset: params.offset,
      data: Buffer.from(params.base64, 'base64'),
    });
  }

  finish(uploadId: string): {
    desktopPath: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
  } {
    const up = this.uploads.get(String(uploadId || ''));
    if (!up) {
      throw new Error('上传会话不存在或已完成');
    }
    this.uploads.delete(up.id);
    try {
      fs.closeSync(up.fd);
    } catch {}

    let totalUniqueBytes = 0;
    for (const sz of up.writtenChunks.values()) totalUniqueBytes += sz;
    const st = fs.statSync(up.partPath);
    if (st.size !== up.totalSize || totalUniqueBytes !== up.totalSize) {
      try {
        fs.unlinkSync(up.partPath);
      } catch {}
      throw new Error(`文件传输不完整（收到 ${totalUniqueBytes} / ${up.totalSize} 字节），请重试`);
    }

    fs.renameSync(up.partPath, up.finalPath);
    return {
      desktopPath: up.finalPath,
      name: up.name,
      mimeType: up.mimeType,
      sizeBytes: st.size,
    };
  }

  abort(uploadId: string): { ok: true } {
    const up = this.uploads.get(String(uploadId || ''));
    if (up) {
      this.uploads.delete(up.id);
      try {
        fs.closeSync(up.fd);
      } catch {}
      try {
        if (fs.existsSync(up.partPath)) fs.unlinkSync(up.partPath);
      } catch {}
    }
    return { ok: true };
  }

  /**
   * Pull a staged file from Cloudflare R2 via 12-way parallel 512 KiB independent-socket HTTP Range
   * requests with aggressive TTFB/idle stall aborts + tail hedging, verify exact byte size, and
   * atomically rename into Upload Files\YYYY-MM-DD\.
   */
  async pullFromUrl(params: {
    url: string;
    authHeader: string;
    name: string;
    mimeType?: string;
    totalSize: number;
    concurrency?: number;
    rangeBytes?: number;
  }): Promise<{
    desktopPath: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number;
  }> {
    this.pruneOldFiles();
    const totalSize = Number(params.totalSize);
    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_UPLOAD_SIZE_BYTES) {
      throw new Error(`文件大小超出支持范围（最大 ${Math.round(MAX_UPLOAD_SIZE_BYTES / (1024 * 1024))} MB）`);
    }

    const safeName = sanitizeFileName(params.name);
    const dayDir = path.join(this.rootDir, todayFolderName());
    fs.mkdirSync(dayDir, { recursive: true });

    const finalName = `${timestampPrefix()}-${safeName}`;
    const finalPath = path.join(dayDir, finalName);
    const partPath = `${finalPath}.part`;

    const rangeBytes = Math.max(256 * 1024, params.rangeBytes || 512 * 1024); // 512 KiB per independent TCP flow
    const totalSegments = Math.ceil(totalSize / rangeBytes);
    const concurrency = Math.max(1, Math.min(params.concurrency || 12, totalSegments));
    const startedAt = Date.now();
    const parsedUrl = new URL(params.url);
    const transport = parsedUrl.protocol === 'http:' ? http : https;

    const fetchSegmentOnce = (
      start: number,
      end: number,
      expectedLen: number,
      abortState: { aborted: boolean; destroy?: () => void }
    ): Promise<Buffer> =>
      new Promise<Buffer>((resolve, reject) => {
        if (abortState.aborted) {
          reject(new Error('Segment cancelled'));
          return;
        }
        let settled = false;
        let ttfbTimer: NodeJS.Timeout | null = null;
        let idleTimer: NodeJS.Timeout | null = null;
        let totalTimer: NodeJS.Timeout | null = null;

        const clearTimers = () => {
          if (ttfbTimer) clearTimeout(ttfbTimer);
          if (idleTimer) clearTimeout(idleTimer);
          if (totalTimer) clearTimeout(totalTimer);
          ttfbTimer = idleTimer = totalTimer = null;
        };

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimers();
          try {
            req.destroy();
          } catch {}
          reject(err);
        };

        const req = transport.get(
          parsedUrl,
          {
            agent: false, // Dedicated TCP socket per segment defeats single-flow ISP throttling & stale sockets
            headers: {
              Authorization: params.authHeader,
              Range: `bytes=${start}-${end}`,
              Connection: 'close',
            },
          },
          (res) => {
            if (ttfbTimer) {
              clearTimeout(ttfbTimer);
              ttfbTimer = null;
            }
            const status = res.statusCode || 0;
            if (status !== 206 && !(status === 200 && totalSegments === 1)) {
              const errChunks: Buffer[] = [];
              res.on('data', (c: Buffer) => {
                if (errChunks.length < 4) errChunks.push(c);
              });
              res.on('end', () => {
                const bodyTxt = Buffer.concat(errChunks).toString('utf8').slice(0, 140);
                const err = new Error(`R2 Range 拉取失败 (${status}): ${bodyTxt}`) as Error & { fatal?: boolean };
                if (status === 401 || status === 403 || status === 404) err.fatal = true;
                fail(err);
              });
              res.on('error', (e) => fail(e));
              return;
            }

            const chunks: Buffer[] = [];
            let received = 0;
            const armIdle = () => {
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => fail(new Error('R2 分段数据流停滞超时')), 4500);
            };
            armIdle();

            res.on('data', (chunk: Buffer) => {
              if (abortState.aborted || settled) {
                req.destroy();
                return;
              }
              armIdle();
              chunks.push(chunk);
              received += chunk.length;
            });
            res.on('end', () => {
              if (settled) return;
              if (received !== expectedLen) {
                fail(new Error(`R2 分段字节不匹配（期望 ${expectedLen}，收到 ${received}）`));
                return;
              }
              settled = true;
              clearTimers();
              resolve(Buffer.concat(chunks, received));
            });
            res.on('error', (e) => fail(e));
            res.on('aborted', () => fail(new Error('R2 响应连接提前中断')));
          }
        );

        abortState.destroy = () => {
          abortState.aborted = true;
          fail(new Error('Segment cancelled'));
        };

        // Fast TTFB timeout (4.5s) kills dropped China->CF SYN/TLS handshakes immediately!
        ttfbTimer = setTimeout(() => fail(new Error('R2 连接握手超时 (4.5s)')), 4500);
        totalTimer = setTimeout(() => fail(new Error('R2 单段下载超时 (14s)')), 14_000);
        req.on('error', (e) => fail(e));
      });

    const fh = await fs.promises.open(partPath, 'w+');
    let pullAborted = false;
    try {
      let nextSeg = 0;
      let completedSegs = 0;

      const pullOneSegment = async (segIdx: number) => {
        const start = segIdx * rangeBytes;
        const end = Math.min(totalSize - 1, start + rangeBytes - 1);
        const expectedLen = end - start + 1;
        let lastErr: unknown;

        for (let attempt = 0; attempt < 5; attempt++) {
          if (pullAborted) throw new Error('已取消');
          const primaryState: { aborted: boolean; destroy?: () => void } = { aborted: false };
          const hedgeState: { aborted: boolean; destroy?: () => void } = { aborted: false };
          let hedgeTimer: NodeJS.Timeout | null = null;

          try {
            const buf = await new Promise<Buffer>((resolve, reject) => {
              let done = false;
              let pending = 1;
              let firstErr: unknown;

              const onSuccess = (b: Buffer, winner: 'primary' | 'hedge') => {
                if (done) return;
                done = true;
                if (hedgeTimer) clearTimeout(hedgeTimer);
                if (winner === 'primary') hedgeState.destroy?.();
                else primaryState.destroy?.();
                resolve(b);
              };

              const onFail = (err: unknown) => {
                if (done) return;
                if ((err as { fatal?: boolean })?.fatal) {
                  done = true;
                  if (hedgeTimer) clearTimeout(hedgeTimer);
                  primaryState.destroy?.();
                  hedgeState.destroy?.();
                  reject(err);
                  return;
                }
                firstErr = err;
                pending--;
                if (pending <= 0) {
                  done = true;
                  if (hedgeTimer) clearTimeout(hedgeTimer);
                  reject(firstErr);
                }
              };

              fetchSegmentOnce(start, end, expectedLen, primaryState)
                .then((b) => onSuccess(b, 'primary'))
                .catch(onFail);

              // Tail hedging: if a segment hasn't finished within 4.8s, race a fresh socket!
              const hedgeDelayMs = totalSegments - completedSegs <= 6 ? 3800 : 5200;
              hedgeTimer = setTimeout(() => {
                if (done) return;
                pending++;
                fetchSegmentOnce(start, end, expectedLen, hedgeState)
                  .then((b) => onSuccess(b, 'hedge'))
                  .catch(onFail);
              }, hedgeDelayMs);
            });

            if (pullAborted) throw new Error('已取消');
            // Node's FileHandle.write can legally perform a short write; loop until every byte lands.
            let written = 0;
            while (written < buf.length) {
              const { bytesWritten } = await fh.write(buf, written, buf.length - written, start + written);
              if (!bytesWritten) throw new Error('写入临时文件失败（磁盘已满或无写入权限）');
              written += bytesWritten;
            }
            completedSegs++;
            return;
          } catch (err) {
            if (hedgeTimer) clearTimeout(hedgeTimer);
            primaryState.destroy?.();
            hedgeState.destroy?.();
            if ((err as { fatal?: boolean })?.fatal) throw err;
            lastErr = err;
            if (attempt < 4 && !pullAborted) {
              await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
            }
          }
        }
        throw lastErr;
      };

      const workers = Array.from({ length: concurrency }, async () => {
        while (!pullAborted) {
          const idx = nextSeg++;
          if (idx >= totalSegments) break;
          try {
            await pullOneSegment(idx);
          } catch (err) {
            // Stop sibling workers from scheduling/retrying more Ranges after the first fatal failure.
            pullAborted = true;
            throw err;
          }
        }
      });
      await Promise.all(workers);

      await fh.close();
      const st = fs.statSync(partPath);
      if (st.size !== totalSize) {
        throw new Error(`R2 拉取校验失败（落盘 ${st.size} / 期望 ${totalSize} 字节）`);
      }
      fs.renameSync(partPath, finalPath);
      return {
        desktopPath: finalPath,
        name: safeName,
        mimeType: String(params.mimeType || 'application/octet-stream').slice(0, 120),
        sizeBytes: st.size,
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (err) {
      pullAborted = true;
      await fh.close().catch(() => {});
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {}
      throw err;
    }
  }

  disposeAll(): void {
    for (const id of Array.from(this.uploads.keys())) {
      this.abort(id);
    }
  }
}
