import type {
  AgentId,
  AnnotateSessionPayload,
  AnswerQuestionPayload,
  CreateProjectPayload,
  CreateSessionPayload,
  EditMessagePayload,
  FilePreviewPdfPage,
  FilePreviewResult,
  FolderEntry,
  FolderListing,
  HostSnapshot,
  ProjectOption,
  SendMessagePayload,
  SessionDetail,
  SideQuestionPayload,
  SideQuestionResult,
  StepDetailResult,
} from '@shared/protocol';
import { apiUrlFor, resolveDeviceMediaUrls } from './devices';

/**
 * Pure non-media MIME wildcards so Chromium Android SelectFileDialog NEVER maps any extension
 * (like `.ts` -> `video/mp2ts`) or unknown extension to wildcard media types, routing Xiaomi HyperOS /
 * Android Chrome straight to the system File Manager (DocumentsUI) instead of Video/Photos!
 */
export const DOCUMENT_FILE_ACCEPT = 'application/*,text/*';

export interface StateResponse {
  snapshot: HostSnapshot | null;
  bridgeOnline: boolean;
  cachedAt: number | null;
  seq?: number;
  /** Present on lightweight /api/refresh acks: the snapshot itself is delivered over WS (or via GET /api/state). */
  updatedAt?: number;
  ack?: boolean;
}

let activeWriteRequests = 0;
let unauthorizedHandler: (() => void) | null = null;

/** Register a global handler invoked whenever any authenticated API call returns HTTP 401. */
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

function notifyUnauthorizedIfNeeded(status: number, url: string): void {
  if (status !== 401) return;
  if (url === '/api/auth/login' || url.startsWith('/api/auth/login?')) return;
  unauthorizedHandler?.();
}

/** True while a mutation/upload request is in flight (used to defer SW-triggered reloads safely). */
export function isAppBusy(): boolean {
  return activeWriteRequests > 0;
}

function trackXhrWrite(xhr: XMLHttpRequest): void {
  activeWriteRequests++;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    activeWriteRequests = Math.max(0, activeWriteRequests - 1);
  };
  xhr.addEventListener('loadend', finish);
  xhr.addEventListener('timeout', finish);
  xhr.addEventListener('error', finish);
  xhr.addEventListener('abort', finish);
}

async function reqJson<T>(url: string, init?: RequestInit, timeoutMs = 35000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const method = (init?.method || 'GET').toUpperCase();
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite) activeWriteRequests++;
  try {
    let res: Response;
    try {
      res = await fetch(apiUrlFor(url), {
        credentials: 'include',
        signal: controller.signal,
        ...init,
        headers: {
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers || {}),
        },
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error('请求超时，请稍后重试');
      }
      throw err;
    }
    // Keep the abort timer armed while reading the body: fetch() resolves on headers, so clearing it
    // here used to leave stalled response bodies (large detail/state) pending forever on flaky mobile links.
    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error('请求超时，请稍后重试');
      }
      data = {};
    }
    if (!res.ok) {
      notifyUnauthorizedIfNeeded(res.status, url);
      const errMsg = (data as { error?: string }).error || `请求失败 (${res.status})`;
      const err = new Error(errMsg) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return resolveDeviceMediaUrls(data as T);
  } finally {
    clearTimeout(timer);
    if (isWrite) activeWriteRequests = Math.max(0, activeWriteRequests - 1);
  }
}

export const api = {
  authStatus: () => reqJson<{ authenticated: boolean; configured: boolean }>('/api/auth/status'),
  login: (body: { passcode?: string; pairToken?: string }) =>
    reqJson<{ ok: boolean; authenticated: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  logout: () => reqJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  getState: () => reqJson<StateResponse>('/api/state', undefined, 6000),
  refresh: (opts?: { full?: boolean }) =>
    reqJson<StateResponse>(opts?.full ? '/api/refresh?full=1' : '/api/refresh', { method: 'POST' }, 15000),
  getSessionDetail: async (sessionId: string, opts?: { limit?: number; before?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.before !== undefined) qs.set('before', String(opts.before));
    const q = qs.toString() ? `?${qs.toString()}` : '';
    const res = await reqJson<{ ok: boolean; data?: SessionDetail; error?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}${q}`,
      undefined,
      20000
    );
    if (!res.ok || !res.data) throw new Error(res.error || '加载会话详情失败');
    return { detail: res.data };
  },
  getStepDetail: async (
    sessionId: string,
    messageId: string,
    stepId: string,
    hints?: { kind?: string; detailPrefix?: string }
  ): Promise<StepDetailResult | null> => {
    try {
      const res = await reqJson<{ ok: boolean; data?: StepDetailResult; error?: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/step-detail`,
        {
          method: 'POST',
          body: JSON.stringify({
            messageId,
            stepId,
            ...(hints?.kind ? { kind: hints.kind } : {}),
            ...(hints?.detailPrefix ? { detailPrefix: hints.detailPrefix } : {}),
          }),
        },
        45000
      );
      return res.ok && res.data ? res.data : null;
    } catch {
      return null;
    }
  },
  sendMessage: async (payload: SendMessagePayload) => {
    const res = await reqJson<{ ok: boolean; data?: { sessionId: string; detail?: SessionDetail }; error?: string }>(
      `/api/sessions/${encodeURIComponent(payload.sessionId)}/send`,
      { method: 'POST', body: JSON.stringify(payload) },
      15000
    );
    if (!res.ok) throw new Error(res.error || '发送失败');
    return res.data!;
  },
  createSession: async (payload: CreateSessionPayload) => {
    const res = await reqJson<{ ok: boolean; data?: { sessionId: string; detail?: SessionDetail }; error?: string }>(
      '/api/sessions/create',
      { method: 'POST', body: JSON.stringify(payload) }
    );
    if (!res.ok || !res.data) throw new Error(res.error || '创建会话失败');
    return res.data;
  },
  cancelTurn: async (sessionId: string) => {
    const res = await reqJson<{ ok: boolean; error?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { method: 'POST' }
    );
    if (!res.ok) throw new Error(res.error || '取消失败');
  },
  editMessage: async (payload: EditMessagePayload) => {
    const res = await reqJson<{ ok: boolean; data?: { ok: boolean; detail?: SessionDetail }; error?: string }>(
      `/api/sessions/${encodeURIComponent(payload.sessionId)}/edit`,
      { method: 'POST', body: JSON.stringify(payload) },
      60000
    );
    if (!res.ok) throw new Error(res.error || '编辑消息失败');
    return res.data || { ok: true };
  },
  answerQuestion: async (payload: AnswerQuestionPayload) => {
    const res = await reqJson<{ ok: boolean; data?: { ok: boolean; detail?: SessionDetail }; error?: string }>(
      `/api/sessions/${encodeURIComponent(payload.sessionId)}/answer`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
    if (!res.ok) throw new Error(res.error || '提交回答失败');
    return res.data || { ok: true };
  },
  annotateSession: async (payload: AnnotateSessionPayload) => {
    const res = await reqJson<{ ok: boolean; error?: string }>(
      `/api/sessions/${encodeURIComponent(payload.sessionId)}/annotate`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
    if (!res.ok) throw new Error(res.error || '更新失败');
  },
  deleteSession: async (sessionId: string) => {
    const res = await reqJson<{ ok: boolean; error?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
    if (!res.ok) throw new Error(res.error || '删除失败');
  },
  markSessionRead: async (sessionId: string): Promise<boolean> => {
    try {
      await reqJson<{ ok: boolean; error?: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/read`,
        { method: 'POST' },
        8000
      );
      return true;
    } catch {
      return false;
    }
  },
  markSessionsRead: async (sessionIds: string[]): Promise<boolean> => {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) return true;
    try {
      const res = await reqJson<{ ok: boolean; error?: string }>(
        '/api/sessions/mark-read-batch',
        { method: 'POST', body: JSON.stringify({ sessionIds }) },
        12000
      );
      return res.ok === true;
    } catch {
      return false;
    }
  },
  askSideQuestion: async (sessionId: string, payload: SideQuestionPayload) => {
    const res = await reqJson<{ ok: boolean; data?: SideQuestionResult; error?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/side-question`,
      { method: 'POST', body: JSON.stringify(payload) },
      80000
    );
    if (!res.ok || !res.data) throw new Error(res.error || 'Side Question 请求失败');
    return res.data;
  },
  setPermissionMode: async (params: { agent: AgentId; sessionId?: string; permissionModeId: string }) => {
    const res = await reqJson<{
      ok: boolean;
      data?: { permissionModeId: string; label?: string };
      error?: string;
    }>('/api/permissions/set', { method: 'POST', body: JSON.stringify(params) }, 35000);
    if (!res.ok) throw new Error(res.error || '切换权限模式失败');
    return res.data!;
  },
  listFolders: async (params: { path?: string; showHidden?: boolean }) => {
    const res = await reqJson<{ ok: boolean; data?: FolderListing; error?: string }>(
      '/api/folders/list',
      { method: 'POST', body: JSON.stringify(params) },
      20000
    );
    if (!res.ok || !res.data) throw new Error(res.error || '读取电脑文件夹失败');
    return res.data;
  },
  createFolder: async (params: { parentPath: string; name: string }) => {
    const res = await reqJson<{ ok: boolean; data?: FolderEntry; error?: string }>(
      '/api/folders/create',
      { method: 'POST', body: JSON.stringify(params) },
      15000
    );
    if (!res.ok || !res.data) throw new Error(res.error || '新建文件夹失败');
    return res.data;
  },
  createProject: async (payload: CreateProjectPayload) => {
    const res = await reqJson<{ ok: boolean; data?: { project?: ProjectOption }; error?: string }>(
      '/api/projects/create',
      { method: 'POST', body: JSON.stringify(payload) },
      50000
    );
    if (!res.ok || !res.data?.project) throw new Error(res.error || '创建项目失败');
    return res.data.project;
  },
  previewFile: async (params: { filePath: string; projectPath?: string; hintDirs?: string[] }) => {
    const res = await reqJson<{ ok: boolean; data?: FilePreviewResult; error?: string }>(
      '/api/files/preview',
      { method: 'POST', body: JSON.stringify(params) },
      65000
    );
    if (!res.ok || !res.data) throw new Error(res.error || '读取文件失败');
    return res.data;
  },
  renderPdfPage: async (params: { filePath: string; page: number; projectPath?: string }) => {
    const res = await reqJson<{ ok: boolean; data?: FilePreviewPdfPage; error?: string }>(
      '/api/files/pdf-page',
      { method: 'POST', body: JSON.stringify(params) },
      65000
    );
    if (!res.ok || !res.data) throw new Error(res.error || '加载 PDF 页面失败');
    return res.data;
  },
  renderPdfPages: async (params: { filePath: string; pages: number[]; projectPath?: string }) => {
    try {
      const res = await reqJson<{ ok: boolean; data?: FilePreviewPdfPage[]; error?: string }>(
        '/api/files/pdf-pages',
        { method: 'POST', body: JSON.stringify(params) },
        65000
      );
      if (res.ok && Array.isArray(res.data)) return res.data;
    } catch {
      // Fall back to legacy single-page endpoint if bridge/worker is older.
    }
    return Promise.all(
      params.pages.map((page) => api.renderPdfPage({ filePath: params.filePath, page, projectPath: params.projectPath }))
    );
  },
  buildFileDownloadUrl: (filePath: string, projectPath?: string, inline = false) => {
    const qs = new URLSearchParams({ path: filePath });
    if (projectPath) qs.set('projectPath', projectPath);
    if (inline) qs.set('inline', '1');
    return apiUrlFor(`/api/files/download?${qs.toString()}`);
  },
  uploadStart: async (params: { name: string; mimeType: string; totalSize: number }) => {
    const res = await reqJson<{
      ok: boolean;
      data?: {
        mode?: 'r2' | 'bridge';
        uploadId: string;
        chunkSize: number;
        r2Key?: string;
        multipart?: boolean;
      };
      error?: string;
    }>('/api/uploads/start', { method: 'POST', body: JSON.stringify(params) }, 15000);
    if (!res.ok || !res.data) throw new Error(res.error || '无法初始化电脑端上传');
    return res.data;
  },
  uploadR2Part: async (params: {
    r2Key: string;
    uploadId: string;
    partNumber: number;
    mimeType?: string;
    bytes: ArrayBuffer | Uint8Array;
    onProgress?: (loadedBytes: number) => void;
  }) => {
    const bodyPayload: ArrayBuffer =
      params.bytes instanceof Uint8Array
        ? (params.bytes.buffer.slice(params.bytes.byteOffset, params.bytes.byteOffset + params.bytes.byteLength) as ArrayBuffer)
        : params.bytes;

    return new Promise<{ partNumber: number; etag: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let lastReportAt = 0;
      xhr.open('POST', apiUrlFor('/api/uploads/r2/part'), true);
      xhr.withCredentials = true;
      xhr.timeout = 60000;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-R2-Key', params.r2Key);
      xhr.setRequestHeader('X-R2-Upload-Id', params.uploadId);
      xhr.setRequestHeader('X-Part-Number', String(params.partNumber));
      if (params.mimeType) xhr.setRequestHeader('X-File-Mime', params.mimeType);

      if (params.onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (!ev.lengthComputable) return;
          const now = Date.now();
          if (now - lastReportAt < 90 && ev.loaded < ev.total) return;
          lastReportAt = now;
          params.onProgress!(Math.min(ev.loaded, bodyPayload.byteLength));
        };
      }

      xhr.ontimeout = () => reject(new Error('R2 分片上传超时'));
      xhr.onerror = () => reject(new Error('网络中断，分片上传失败'));
      xhr.onload = () => {
        let data: { ok?: boolean; data?: { partNumber: number; etag: string }; error?: string } = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {}
        if (xhr.status < 200 || xhr.status >= 300 || !data.ok || !data.data) {
          notifyUnauthorizedIfNeeded(xhr.status, '/api/uploads/r2/part');
          reject(new Error(data.error || `R2 分片上传失败 (${xhr.status})`));
          return;
        }
        params.onProgress?.(bodyPayload.byteLength);
        resolve(data.data);
      };
      trackXhrWrite(xhr);
      xhr.send(bodyPayload);
    });
  },
  uploadR2Complete: async (params: {
    r2Key: string;
    uploadId: string;
    multipart: boolean;
    parts: Array<{ partNumber: number; etag: string }>;
    name: string;
    mimeType: string;
    totalSize: number;
  }) => {
    // Match the server's size-scaled R2 pull timeout (+15s slack) so slow uplinks don't fail while the
    // Worker/bridge are still legitimately downloading the finished multipart object.
    const completeTimeoutMs = Math.min(
      20 * 60_000 + 15_000,
      Math.max(95_000, Math.ceil(Math.max(1, params.totalSize) / 40_960) * 1000 + 15_000)
    );
    const res = await reqJson<{
      ok: boolean;
      data?: { desktopPath: string; name: string; mimeType: string; sizeBytes: number; durationMs?: number };
      error?: string;
    }>('/api/uploads/r2/complete', { method: 'POST', body: JSON.stringify(params) }, completeTimeoutMs);
    if (!res.ok || !res.data) throw new Error(res.error || 'R2 文件合并或电脑端拉取失败');
    return res.data;
  },
  uploadR2Abort: async (params: { r2Key: string; uploadId: string; multipart: boolean }) => {
    await reqJson<{ ok: boolean }>('/api/uploads/r2/abort', { method: 'POST', body: JSON.stringify(params) }, 8000).catch(
      () => {}
    );
  },
  uploadChunk: async (uploadId: string, offset: number, base64: string) => {
    const res = await reqJson<{ ok: boolean; data?: { receivedBytes: number }; error?: string }>(
      `/api/uploads/${encodeURIComponent(uploadId)}/chunk`,
      { method: 'POST', body: JSON.stringify({ offset, base64 }) },
      30000
    );
    if (!res.ok) throw new Error(res.error || '分片上传失败');
    return res.data!;
  },
  /** Raw binary chunk upload (0% Base64 overhead, 820 KB per chunk) with real byte-level XHR progress */
  uploadChunkBinary: async (
    uploadId: string,
    offset: number,
    bytes: ArrayBuffer | Uint8Array,
    onProgress?: (loadedBytes: number) => void
  ) => {
    const bodyPayload: ArrayBuffer =
      bytes instanceof Uint8Array
        ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
        : bytes;

    return new Promise<{ receivedBytes: number }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let lastReportAt = 0;
      xhr.open('POST', apiUrlFor(`/api/uploads/${encodeURIComponent(uploadId)}/chunk`), true);
      xhr.withCredentials = true;
      xhr.timeout = 35000;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Chunk-Offset', String(offset));

      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (!ev.lengthComputable) return;
          const now = Date.now();
          if (now - lastReportAt < 90 && ev.loaded < ev.total) return;
          lastReportAt = now;
          onProgress(Math.min(ev.loaded, bodyPayload.byteLength));
        };
      }

      xhr.ontimeout = () => reject(new Error('分片上传超时'));
      xhr.onerror = () => reject(new Error('网络中断，分片上传失败'));
      xhr.onload = () => {
        let data: { ok?: boolean; data?: { receivedBytes: number }; error?: string } = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {}
        if (xhr.status < 200 || xhr.status >= 300 || !data.ok || !data.data) {
          notifyUnauthorizedIfNeeded(xhr.status, `/api/uploads/${encodeURIComponent(uploadId)}/chunk`);
          reject(new Error(data.error || `分片上传失败 (${xhr.status})`));
          return;
        }
        onProgress?.(bodyPayload.byteLength);
        resolve(data.data);
      };
      trackXhrWrite(xhr);
      xhr.send(bodyPayload);
    });
  },
  uploadFinish: async (uploadId: string) => {
    const res = await reqJson<{
      ok: boolean;
      data?: { desktopPath: string; name: string; mimeType: string; sizeBytes: number };
      error?: string;
    }>(`/api/uploads/${encodeURIComponent(uploadId)}/finish`, { method: 'POST' }, 20000);
    if (!res.ok || !res.data) throw new Error(res.error || '文件合并校验失败');
    return res.data;
  },
  uploadAbort: async (uploadId: string) => {
    await reqJson<{ ok: boolean }>(`/api/uploads/${encodeURIComponent(uploadId)}/abort`, { method: 'POST' }, 8000).catch(
      () => {}
    );
  },
  getVapidPublicKey: () =>
    reqJson<{ publicKey: string; subscriptionCount: number }>('/api/push/vapid-public-key', undefined, 8000),
  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    reqJson<{ ok: boolean; subscriptionCount: number }>(
      '/api/push/subscribe',
      { method: 'POST', body: JSON.stringify(sub) },
      10000
    ),
  unsubscribePush: (body: { endpoint?: string; all?: boolean }) =>
    reqJson<{ ok: boolean; subscriptionCount: number }>(
      '/api/push/unsubscribe',
      { method: 'POST', body: JSON.stringify(body) },
      10000
    ),
  testPush: () =>
    reqJson<{
      ok: boolean;
      sent: number;
      failed: number;
      expiredRemoved: number;
      errors: string[];
      subscriptionCount: number;
    }>('/api/push/test', { method: 'POST' }, 15000),
};
