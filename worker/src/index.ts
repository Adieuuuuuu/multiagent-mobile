import {
  buildClearCookieHeader,
  buildSessionCookieHeader,
  computeMediaCacheNamespace,
  constantTimeEqual,
  createSessionToken,
  extractCookie,
  verifyPairingToken,
  verifySessionToken,
} from './auth.js';
import { RelayHub } from './hub-do.js';
import { isAllowedPushEndpoint, isValidPushSubscriptionKeys } from './web-push.js';

export { RelayHub };

export interface Env {
  ASSETS: Fetcher;
  RELAY_HUB: DurableObjectNamespace;
  TEMP_UPLOADS?: R2Bucket;
  APP_PASSCODE: string;
  SESSION_SECRET: string;
  BRIDGE_TOKEN: string;
  /** Optional comma-separated origins allowed to call this Worker cross-origin as a remote Device. */
  DEVICE_ALLOWED_ORIGINS?: string;
}

const VALID_AGENTS = new Set(['antigravity', 'claude', 'codex']);
const VALID_SESSION_PREFIX = /^(antigravity|claude|codex):(?!\.\.?$)(?!.*\.\.)[^\s/\\]{1,180}$/;
const SAFE_MEDIA_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);
const ALLOWED_CORS_HEADERS =
  'content-type, x-r2-key, x-r2-upload-id, x-part-number, x-file-mime, x-chunk-offset, x-upload-id';
const VALID_UPLOAD_ID = /^[0-9a-f-]{16,64}$/i;
const VALID_MEDIA_ID = /^m_[0-9a-f]{12,24}$/i;
const VALID_R2_UUID = /^[0-9a-f-]{36}$/i;
const VALID_R2_KEY = /^tmp\/[0-9a-f-]{36}$/i;
const R2_MIN_UPLOAD_BYTES = 1024 * 1024; // >= 1 MB routes through R2 fast relay; < 1 MB stays on instant binary WS
const R2_MULTIPART_PART_BYTES = 5 * 1024 * 1024; // 5 MiB (R2 minimum multipart part size)
const R2_MAX_PART_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap per part request
const MAX_UPLOAD_PAYLOAD_BYTES = 780_000; // Strictly under Cloudflare DO 1 MiB WS limit
const MAX_JSON_BODY_BYTES = 1_200_000; // Hard cap before request.json() buffers arbitrary JSON bodies
const MAX_SESSION_DETAIL_LIMIT = 300;
const MAX_DESKTOP_FILE_BYTES = 200 * 1024 * 1024; // 200 MB chunked upload to desktop disk
const textEncoder = new TextEncoder();

function encodeContentDispositionFilename(name: string): string {
  const safeAscii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'download';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function parseSingleByteRange(header: string | null): { start: number; end?: number } | null {
  if (!header) return null;
  const m = header.trim().match(/^bytes=(\d+)-(\d*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : undefined;
  if (!Number.isInteger(start) || start < 0) return null;
  if (end !== undefined && (!Number.isInteger(end) || end < start)) return null;
  return { start, end };
}

function sanitizeImagesParam(raw: unknown): Array<{ mimeType: string; base64: string; name?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ mimeType: string; base64: string; name?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mimeType = typeof rec.mimeType === 'string' && /^image\/(png|jpeg|jpg|webp|gif)$/i.test(rec.mimeType)
      ? rec.mimeType
      : '';
    const base64 = typeof rec.base64 === 'string' ? rec.base64 : '';
    if (!mimeType || !base64) continue;
    out.push({
      mimeType,
      base64,
      ...(typeof rec.name === 'string' ? { name: rec.name.slice(0, 120) } : {}),
    });
  }
  return out;
}

function sanitizeDesktopImagesParam(raw: unknown): Array<{ path: string; mimeType: string; name?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ path: string; mimeType: string; name?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const p = typeof rec.path === 'string' ? rec.path.trim() : '';
    const mimeType = typeof rec.mimeType === 'string' && /^image\/(png|jpeg|jpg|webp|gif)$/i.test(rec.mimeType)
      ? rec.mimeType
      : 'image/jpeg';
    if (!p || p.length > 400) continue;
    out.push({
      path: p,
      mimeType,
      ...(typeof rec.name === 'string' ? { name: rec.name.slice(0, 120) } : {}),
    });
  }
  return out;
}

function getHubStub(env: Env): DurableObjectStub {
  const id = env.RELAY_HUB.idFromName('primary-desktop');
  return env.RELAY_HUB.get(id);
}

function getClientIp(req: Request): string {
  return req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || '127.0.0.1';
}

function isHttpsRequest(req: Request): boolean {
  const url = new URL(req.url);
  return url.protocol === 'https:' || req.headers.get('X-Forwarded-Proto') === 'https';
}

function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

/** Stream-read a request body with a hard byte cap (also protects against chunked bodies lacking Content-Length). */
async function readRequestBodyLimited(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const clHeader = request.headers.get('Content-Length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0 || cl > maxBytes) return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Inline rendering is only safe for passive media/PDF; HTML/SVG/JS/XML must always download as attachment. */
function isSafeInlineMime(mimeType: string): boolean {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if (mime === 'application/pdf') return true;
  if (mime === 'image/svg+xml') return false;
  if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) return true;
  return mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/csv';
}

/** Forward a DO JSON response without parsing/re-stringifying its (often hundreds of KB) body. */
async function proxyDoJson(res: Response): Promise<Response> {
  const ct = (res.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    return new Response(res.body, {
      status: res.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }
  let text = '';
  try {
    text = (await res.text()).trim().slice(0, 300);
  } catch {}
  return jsonNoStore({ error: text || `Upstream error (${res.status})` }, res.status >= 400 ? res.status : 502);
}

function normalizeAllowedOrigin(raw: string): string {
  try {
    const url = new URL(String(raw || '').trim());
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    if (url.protocol !== 'https:' && !localHttp) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function getDeviceAllowedOrigins(env: Env): string[] {
  const raw = env.DEVICE_ALLOWED_ORIGINS;
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map(normalizeAllowedOrigin)
    .filter(Boolean);
}

/** Same-origin requests plus exact origins explicitly listed in DEVICE_ALLOWED_ORIGINS. */
function isAllowedBrowserOrigin(origin: string | null, url: URL, env: Env): boolean {
  if (!origin) return false;
  if (origin === url.origin) return true;
  return getDeviceAllowedOrigins(env).includes(origin);
}

/** Origin to echo in Access-Control-* headers (cross-origin allowlisted origins only). */
function getCorsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  const url = new URL(request.url);
  if (origin === url.origin) return null;
  return getDeviceAllowedOrigins(env).includes(origin) ? origin : null;
}

function appendVaryOrigin(headers: Headers): void {
  const vary = headers.get('Vary');
  if (!vary) {
    headers.set('Vary', 'Origin');
    return;
  }
  if (!vary.split(',').map((v) => v.trim().toLowerCase()).includes('origin')) {
    headers.set('Vary', `${vary}, Origin`);
  }
}

function withDeviceCors(response: Response, origin: string | null): Response {
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Credentials', 'true');
  appendVaryOrigin(headers);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function isAuthenticated(req: Request, env: Env): Promise<boolean> {
  if (!env.APP_PASSCODE) return false;
  const cookie = extractCookie(req.headers.get('Cookie'));
  return verifySessionToken(cookie, env.SESSION_SECRET);
}

async function handleRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Static PWA assets for non-/api paths (never expose internal edge-cache key namespace)
    if (pathname.startsWith('/__media_cache/')) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (!pathname.startsWith('/api/')) {
      const assetRes = await env.ASSETS.fetch(request);
      // Hashed build assets must never fall back to the SPA HTML shell: a 200 text/html for a missing
      // /assets/*.js would be served as JS (and cached by the SW) and break the next boot.
      if (
        pathname.startsWith('/assets/') &&
        assetRes.ok &&
        (assetRes.headers.get('Content-Type') || '').toLowerCase().includes('text/html')
      ) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      return assetRes;
    }

    // 2. Public health check
    if (pathname === '/api/health' && request.method === 'GET') {
      return jsonNoStore({ ok: true, service: 'multiagent-mobile', ts: Date.now() });
    }

    // Reject oversized JSON bodies before request.json() buffers them into memory (R2 multipart parts are binary and excluded).
    if (request.method === 'POST' && pathname !== '/api/uploads/r2/part') {
      const contentLength = Number(request.headers.get('Content-Length') || '0');
      if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
        return jsonNoStore({ error: '请求体过大' }, 413);
      }
    }

    // 3. Bridge WebSocket upgrade & R2 relay endpoints (authenticated via BRIDGE_TOKEN)
    if (pathname === '/api/bridge/ws') {
      const authHeader = request.headers.get('Authorization') || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!env.BRIDGE_TOKEN || !bearer || !constantTimeEqual(bearer, env.BRIDGE_TOKEN)) {
        return jsonNoStore({ error: 'Unauthorized bridge token' }, 401);
      }
      const hub = getHubStub(env);
      return hub.fetch(new Request('https://hub/bridge/ws', request));
    }

    const bridgeR2Match = pathname.match(/^\/api\/bridge\/r2\/([^/]+)$/);
    if (bridgeR2Match && (request.method === 'GET' || request.method === 'PUT' || request.method === 'DELETE')) {
      const authHeader = request.headers.get('Authorization') || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!env.BRIDGE_TOKEN || !bearer || !constantTimeEqual(bearer, env.BRIDGE_TOKEN)) {
        return jsonNoStore({ error: 'Unauthorized bridge token' }, 401);
      }
      if (!env.TEMP_UPLOADS) {
        return jsonNoStore({ error: 'R2 TEMP_UPLOADS binding is not configured' }, 503);
      }
      const uuid = bridgeR2Match[1];
      if (!VALID_R2_UUID.test(uuid)) {
        return jsonNoStore({ error: 'Invalid R2 object id' }, 400);
      }
      const key = `tmp/${uuid}`;

      if (request.method === 'DELETE') {
        await env.TEMP_UPLOADS.delete(key).catch(() => {});
        return jsonNoStore({ ok: true });
      }

      if (request.method === 'PUT') {
        const len = Number(request.headers.get('Content-Length') || '0');
        if (len > MAX_DESKTOP_FILE_BYTES) {
          return jsonNoStore({ error: 'File exceeds maximum allowed size' }, 413);
        }
        const contentType = request.headers.get('Content-Type') || 'application/octet-stream';
        await env.TEMP_UPLOADS.put(key, request.body, {
          httpMetadata: { contentType },
        });
        return jsonNoStore({ ok: true, key });
      }

      // GET with explicit Range support (for 6-way parallel 2 MiB Range download from bridge!)
      const rangeHeader = request.headers.get('Range');
      const parsedRange = parseSingleByteRange(rangeHeader);
      if (parsedRange) {
        const head = await env.TEMP_UPLOADS.head(key);
        if (!head) return jsonNoStore({ error: 'Object not found' }, 404);
        if (parsedRange.start >= head.size) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${head.size}`, 'Cache-Control': 'no-store' },
          });
        }
        const actualEnd = Math.min(head.size - 1, parsedRange.end !== undefined ? parsedRange.end : head.size - 1);
        const actualLen = actualEnd - parsedRange.start + 1;
        const obj = await env.TEMP_UPLOADS.get(key, {
          range: { offset: parsedRange.start, length: actualLen },
        });
        if (!obj) return jsonNoStore({ error: 'Object not found' }, 404);
        return new Response(obj.body, {
          status: 206,
          headers: {
            'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
            'Content-Range': `bytes ${parsedRange.start}-${actualEnd}/${head.size}`,
            'Content-Length': String(actualLen),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          },
        });
      }

      const obj = await env.TEMP_UPLOADS.get(key);
      if (!obj) return jsonNoStore({ error: 'Object not found' }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }

    // 4. Auth status / login / logout
    // Defense-in-depth CSRF guard: reject cross-origin mutating browser requests to cookie-authenticated endpoints.
    if (
      (request.method === 'POST' || request.method === 'DELETE' || request.method === 'PUT') &&
      !pathname.startsWith('/api/bridge/')
    ) {
      const origin = request.headers.get('Origin');
      if (origin && !isAllowedBrowserOrigin(origin, url, env)) {
        return jsonNoStore({ error: 'Cross-origin request rejected' }, 403);
      }
    }

    if (pathname === '/api/auth/status' && request.method === 'GET') {
      const authed = await isAuthenticated(request, env);
      return jsonNoStore({ authenticated: authed, configured: Boolean(env.APP_PASSCODE && env.SESSION_SECRET) });
    }

    if (pathname === '/api/auth/login' && request.method === 'POST') {
      if (!env.APP_PASSCODE || !env.SESSION_SECRET) {
        return jsonNoStore({ error: 'Server auth secrets are not configured' }, 500);
      }
      const hub = getHubStub(env);
      const ip = getClientIp(request);
      const rlRes = await hub.fetch('https://hub/internal/rate-limit/check', {
        method: 'POST',
        body: JSON.stringify({ ip }),
      });
      const rl = (await rlRes.json()) as { allowed: boolean; retryAfterSec?: number };
      if (!rl.allowed) {
        return jsonNoStore(
          { error: `尝试次数过多，请 ${rl.retryAfterSec || 60} 秒后再试` },
          429,
          { 'Retry-After': String(rl.retryAfterSec || 60) }
        );
      }

      const rawLoginBody = await readRequestBodyLimited(request, 4096);
      if (!rawLoginBody) {
        return jsonNoStore({ error: '请求体过大' }, 413);
      }
      let body: { passcode?: string; pairToken?: string };
      try {
        body = JSON.parse(new TextDecoder().decode(rawLoginBody)) as { passcode?: string; pairToken?: string };
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }

      const passOk =
        typeof body.passcode === 'string' &&
        body.passcode.length > 0 &&
        body.passcode.length <= 256 &&
        constantTimeEqual(body.passcode, env.APP_PASSCODE);
      const pairOk =
        !passOk &&
        typeof body.pairToken === 'string' &&
        body.pairToken.length <= 256 &&
        (await verifyPairingToken(body.pairToken, env.APP_PASSCODE, env.SESSION_SECRET));

      if (!passOk && !pairOk) {
        await hub.fetch('https://hub/internal/rate-limit/fail', {
          method: 'POST',
          body: JSON.stringify({ ip }),
        });
        return jsonNoStore({ error: '口令不正确' }, 401);
      }

      await hub.fetch('https://hub/internal/rate-limit/clear', {
        method: 'POST',
        body: JSON.stringify({ ip }),
      });

      const token = await createSessionToken(env.SESSION_SECRET);
      return jsonNoStore(
        { ok: true, authenticated: true },
        200,
        { 'Set-Cookie': buildSessionCookieHeader(token, isHttpsRequest(request)) }
      );
    }

    if (pathname === '/api/auth/logout' && request.method === 'POST') {
      return jsonNoStore(
        { ok: true },
        200,
        { 'Set-Cookie': buildClearCookieHeader(isHttpsRequest(request)) }
      );
    }

    // 5. All remaining /api/* endpoints require valid session cookie
    if (!(await isAuthenticated(request, env))) {
      return jsonNoStore({ error: '未登录或登录已过期' }, 401);
    }

    const hub = getHubStub(env);

    // Client WebSocket (CSWSH protection: verify same-origin when Origin header is present)
    if (pathname === '/api/ws') {
      const origin = request.headers.get('Origin');
      if (origin && !isAllowedBrowserOrigin(origin, url, env)) {
        return jsonNoStore({ error: 'Cross-origin WebSocket rejected' }, 403);
      }
      return hub.fetch(new Request('https://hub/client/ws', request));
    }

    // Snapshot state
    if (pathname === '/api/state' && request.method === 'GET') {
      const res = await hub.fetch(new Request(`https://hub/state${url.search}`));
      return proxyDoJson(res);
    }

    // Force refresh
    if (pathname === '/api/refresh' && request.method === 'POST') {
      const res = await hub.fetch(`https://hub/refresh${url.search}`, { method: 'POST' });
      return proxyDoJson(res);
    }

    // Lazy media thumbnail & full-resolution proxy (Edge-cached on this zone's real hostname after auth so revisits & lightbox zoom hit POP in ~80-150ms)
    const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
    if (mediaMatch && request.method === 'GET') {
      const mediaId = mediaMatch[1];
      if (!VALID_MEDIA_ID.test(mediaId)) {
        return jsonNoStore({ error: 'Invalid mediaId' }, 400);
      }
      const thumb = url.searchParams.get('thumb') === '1' ? '1' : '0';
      const preferWebp = /\bimage\/webp\b/i.test(request.headers.get('Accept') || '');
      const fmt = preferWebp ? 'webp' : 'orig';
      const edgeCache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
      const cacheNs = await computeMediaCacheNamespace(env.SESSION_SECRET);
      // IMPORTANT: Cloudflare caches.default ONLY persists keys on the active zone's own hostname (`url.origin`).
      // Using a synthetic `.internal` hostname caused silent cache misses on every single request.
      // Prefix with a secret-derived namespace so cache keys are unguessable and invalidate on secret rotation.
      const cacheKey = new Request(
        `${url.origin}/__media_cache/v2/${cacheNs}/${mediaId}?thumb=${thumb}&fmt=${fmt}`,
        { method: 'GET' }
      );
      if (edgeCache) {
        const hit = await edgeCache.match(cacheKey).catch(() => undefined);
        if (hit) {
          const hitHeaders = new Headers(hit.headers);
          const hitCt = (hitHeaders.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
          if (!SAFE_MEDIA_IMAGE_MIMES.has(hitCt)) {
            hitHeaders.set('Content-Type', 'application/octet-stream');
            hitHeaders.set('Content-Disposition', 'attachment');
          }
          hitHeaders.set('Cache-Control', 'private, max-age=86400, immutable');
          hitHeaders.set('Vary', 'Accept');
          hitHeaders.set('X-Media-Cache', 'HIT');
          hitHeaders.set('X-Content-Type-Options', 'nosniff');
          hitHeaders.set('Content-Security-Policy', "default-src 'none'; sandbox");
          return new Response(hit.body, { status: 200, headers: hitHeaders });
        }
      }
      const res = await hub.fetch(
        `https://hub/media?id=${encodeURIComponent(mediaId)}&thumb=${thumb}&webp=${preferWebp ? '1' : '0'}`
      );
      if (!res.ok) {
        return proxyDoJson(res);
      }
      const bytes = await res.arrayBuffer();
      const rawCt = (res.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
      const isSafeRaster = SAFE_MEDIA_IMAGE_MIMES.has(rawCt);
      const ct = isSafeRaster ? rawCt : 'application/octet-stream';
      if (isSafeRaster && edgeCache && bytes.byteLength > 0 && bytes.byteLength <= 1_200_000 && ctx?.waitUntil) {
        ctx.waitUntil(
          edgeCache
            .put(
              cacheKey,
              new Response(bytes.slice(0), {
                status: 200,
                headers: {
                  'Content-Type': ct,
                  'Content-Length': String(bytes.byteLength),
                  'Cache-Control': 'public, max-age=86400, immutable',
                },
              })
            )
            .catch(() => {})
        );
      }
      const mediaHeaders: Record<string, string> = {
        'Content-Type': ct,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=86400, immutable',
        'Vary': 'Accept',
        'X-Media-Cache': 'MISS',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      };
      if (!isSafeRaster) mediaHeaders['Content-Disposition'] = 'attachment';
      return new Response(bytes, {
        status: 200,
        headers: mediaHeaders,
      });
    }

    // Web Push notifications (VAPID public key, subscribe, unsubscribe, test)
    if (pathname === '/api/push/vapid-public-key' && request.method === 'GET') {
      const res = await hub.fetch('https://hub/push/vapid-key');
      return proxyDoJson(res);
    }
    if (pathname === '/api/push/subscribe' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
      const keys = (body.keys && typeof body.keys === 'object' ? body.keys : {}) as Record<string, unknown>;
      const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
      const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
      if (!isAllowedPushEndpoint(endpoint, url.origin) || !isValidPushSubscriptionKeys(p256dh, auth)) {
        return jsonNoStore({ error: '无效的 Web Push 订阅数据' }, 400);
      }
      const res = await hub.fetch('https://hub/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint,
          keys: { p256dh, auth },
          userAgent: request.headers.get('User-Agent') || '',
        }),
      });
      return proxyDoJson(res);
    }
    if (pathname === '/api/push/unsubscribe' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const res = await hub.fetch('https://hub/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: typeof body.endpoint === 'string' ? body.endpoint : undefined,
          all: Boolean(body.all),
        }),
      });
      return proxyDoJson(res);
    }
    if (pathname === '/api/push/test' && request.method === 'POST') {
      const res = await hub.fetch('https://hub/push/test', { method: 'POST' });
      return proxyDoJson(res);
    }
    if (pathname === '/api/push/receipt' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const res = await hub.fetch('https://hub/push/receipt', {
        method: 'POST',
        body: JSON.stringify({
          alertId: typeof body.alertId === 'string' ? body.alertId : '',
          receivedAt: typeof body.receivedAt === 'number' ? body.receivedAt : undefined,
          displayedAt: typeof body.displayedAt === 'number' ? body.displayedAt : undefined,
          displayError: typeof body.displayError === 'string' ? body.displayError : undefined,
          swVersion: typeof body.swVersion === 'string' ? body.swVersion : undefined,
        }),
      });
      const text = await res.text();
      try {
        return jsonNoStore(JSON.parse(text), res.status);
      } catch {
        return jsonNoStore({ ok: false, error: '推送诊断暂不可用（等待 Durable Object 加载新版本）' }, 503);
      }
    }
    if (pathname === '/api/push/diag' && request.method === 'GET') {
      const res = await hub.fetch('https://hub/push/diag');
      const text = await res.text();
      try {
        return jsonNoStore(JSON.parse(text), res.status);
      } catch {
        return jsonNoStore({ error: '推送诊断暂不可用（等待 Durable Object 加载新版本）' }, 503);
      }
    }

    // Permission mode switch (real-time sync to desktop agent!)
    if (pathname === '/api/permissions/set' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const agent = String(body.agent || '');
      const permissionModeId = typeof body.permissionModeId === 'string' ? body.permissionModeId.trim().slice(0, 80) : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined;
      if (!VALID_AGENTS.has(agent) || !permissionModeId) {
        return jsonNoStore({ error: 'Invalid agent or permissionModeId' }, 400);
      }
      if (sessionId && !VALID_SESSION_PREFIX.test(sessionId)) {
        return jsonNoStore({ error: 'Invalid sessionId' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'set_permission_mode',
          params: { agent, sessionId, permissionModeId },
        }),
      });
      return proxyDoJson(res);
    }

    // Desktop folder browser & project creation (Open Folder / New Folder / Empty project)
    if (pathname === '/api/folders/list' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
      if (rawPath.length > 800 || rawPath.includes('\0')) {
        return jsonNoStore({ error: '无效的文件夹路径' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'list_folders',
          params: { path: rawPath, showHidden: body.showHidden === true },
        }),
      });
      return proxyDoJson(res);
    }

    if (pathname === '/api/folders/create' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const parentPath = typeof body.parentPath === 'string' ? body.parentPath.trim() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!parentPath || parentPath.length > 800 || parentPath.includes('\0')) {
        return jsonNoStore({ error: '无效的父文件夹路径' }, 400);
      }
      if (!name || name.length > 120) {
        return jsonNoStore({ error: '请输入有效的文件夹名称' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({ method: 'create_folder', params: { parentPath, name } }),
      });
      return proxyDoJson(res);
    }

    if (pathname === '/api/projects/create' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const agent = String(body.agent || '');
      if (!VALID_AGENTS.has(agent)) {
        return jsonNoStore({ error: 'Invalid agent' }, 400);
      }
      const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (folderPath.length > 800 || folderPath.includes('\0') || name.length > 120) {
        return jsonNoStore({ error: '无效的项目参数' }, 400);
      }
      if (!folderPath && !name) {
        return jsonNoStore({ error: '缺少项目文件夹路径或名称' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'create_project',
          params: { agent, ...(folderPath ? { folderPath } : {}), ...(name ? { name } : {}) },
        }),
      });
      return proxyDoJson(res);
    }

    // Desktop file preview, on-demand PDF page render, and fast download (R2-accelerated for large files!)
    if (pathname === '/api/files/preview' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim().slice(0, 800) : '';
      if (!filePath) return jsonNoStore({ error: '缺少文件路径' }, 400);
      const hintDirs = Array.isArray(body.hintDirs)
        ? body.hintDirs
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 8)
            .map((x) => x.slice(0, 400))
        : undefined;
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'file_preview',
          params: {
            filePath,
            ...(typeof body.projectPath === 'string' ? { projectPath: body.projectPath.slice(0, 500) } : {}),
            ...(hintDirs && hintDirs.length > 0 ? { hintDirs } : {}),
          },
        }),
      });
      return proxyDoJson(res);
    }

    if (pathname === '/api/files/pdf-pages' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim().slice(0, 800) : '';
      const pages = Array.isArray(body.pages)
        ? Array.from(
            new Set(
              body.pages
                .map((n) => Math.floor(Number(n)))
                .filter((n) => Number.isInteger(n) && n >= 1 && n <= 500)
            )
          ).slice(0, 6)
        : [];
      if (!filePath || pages.length === 0) {
        return jsonNoStore({ error: '无效的 PDF 页码参数' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'file_pdf_pages',
          params: {
            filePath,
            pages,
            ...(typeof body.projectPath === 'string' ? { projectPath: body.projectPath.slice(0, 500) } : {}),
          },
        }),
      });
      return proxyDoJson(res);
    }

    if (pathname === '/api/files/pdf-page' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim().slice(0, 800) : '';
      const page = Number(body.page || 1);
      if (!filePath || !Number.isInteger(page) || page < 1 || page > 500) {
        return jsonNoStore({ error: '无效的 PDF 页码参数' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'file_pdf_page',
          params: {
            filePath,
            page,
            ...(typeof body.projectPath === 'string' ? { projectPath: body.projectPath.slice(0, 500) } : {}),
          },
        }),
      });
      return proxyDoJson(res);
    }

    if (pathname === '/api/files/download' && request.method === 'GET') {
      const filePath = (url.searchParams.get('path') || '').trim().slice(0, 800);
      const projectPath = (url.searchParams.get('projectPath') || '').trim().slice(0, 500);
      const inline = url.searchParams.get('inline') === '1';
      if (!filePath) return jsonNoStore({ error: '缺少文件路径' }, 400);

      const prepRes = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'file_download_prep',
          params: {
            filePath,
            ...(projectPath ? { projectPath } : {}),
            r2Available: Boolean(env.TEMP_UPLOADS),
          },
        }),
      });
      const prepJson = (await prepRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        data?: {
          mode: 'inline' | 'r2';
          name: string;
          mimeType: string;
          sizeBytes: number;
          base64?: string;
          r2Key?: string;
        };
      };
      if (!prepRes.ok || !prepJson.ok || !prepJson.data) {
        return jsonNoStore({ error: prepJson.error || '文件下载准备失败' }, prepRes.ok ? 404 : prepRes.status);
      }

      const info = prepJson.data;
      const effectiveInline = inline && isSafeInlineMime(info.mimeType);
      const disp = `${effectiveInline ? 'inline' : 'attachment'}; ${encodeContentDispositionFilename(info.name)}`;

      if (info.mode === 'inline' && info.base64) {
        const binStr = atob(info.base64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        const dlMime = info.mimeType || 'application/octet-stream';
        const dlCsp = /^application\/pdf\b/i.test(dlMime) ? "default-src 'none'" : "default-src 'none'; sandbox";
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': dlMime,
            'Content-Disposition': disp,
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': dlCsp,
          },
        });
      }

      if (info.mode === 'r2' && info.r2Key && VALID_R2_KEY.test(info.r2Key) && env.TEMP_UPLOADS) {
        const r2Key = info.r2Key;
        const parsedRange = parseSingleByteRange(request.headers.get('Range'));
        if (parsedRange) {
          const head = await env.TEMP_UPLOADS.head(r2Key);
          if (!head) return jsonNoStore({ error: 'R2 临时下载对象不存在或已过期' }, 404);
          if (parsedRange.start >= head.size) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${head.size}`, 'Cache-Control': 'no-store' },
            });
          }
          const actualEnd = Math.min(head.size - 1, parsedRange.end !== undefined ? parsedRange.end : head.size - 1);
          const actualLen = actualEnd - parsedRange.start + 1;
          const rangeObj = await env.TEMP_UPLOADS.get(r2Key, {
            range: { offset: parsedRange.start, length: actualLen },
          });
          if (!rangeObj) return jsonNoStore({ error: 'R2 临时下载对象不存在或已过期' }, 404);
          const { readable, writable } = new FixedLengthStream(actualLen);
          const coversWholeObject = parsedRange.start === 0 && actualEnd === head.size - 1;
          const pipePromise = rangeObj.body
            .pipeTo(writable)
            .then(() => {
              // Only a range covering the whole object safely proves the download is complete; partial
              // ranges stay retryable/resumable until the R2 lifecycle rule expires them.
              if (coversWholeObject) void env.TEMP_UPLOADS?.delete(r2Key).catch(() => {});
            })
            .catch(() => {});
          if (ctx?.waitUntil) ctx.waitUntil(pipePromise);
          const rangeMime = info.mimeType || rangeObj.httpMetadata?.contentType || 'application/octet-stream';
          const rangeCsp = /^application\/pdf\b/i.test(rangeMime) ? "default-src 'none'" : "default-src 'none'; sandbox";
          return new Response(readable, {
            status: 206,
            headers: {
              'Content-Type': rangeMime,
              'Content-Disposition': disp,
              'Content-Range': `bytes ${parsedRange.start}-${actualEnd}/${head.size}`,
              'Content-Length': String(actualLen),
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private, no-store',
              'X-Content-Type-Options': 'nosniff',
              'X-Frame-Options': 'DENY',
              'Content-Security-Policy': rangeCsp,
            },
          });
        }
        const obj = await env.TEMP_UPLOADS.get(r2Key);
        if (!obj) return jsonNoStore({ error: 'R2 临时下载对象不存在或已过期' }, 404);
        const deleteLater = () => env.TEMP_UPLOADS?.delete(r2Key).catch(() => {});
        const { readable, writable } = new FixedLengthStream(obj.size);
        const pipePromise = obj.body
          .pipeTo(writable)
          .then(() => {
            // Only drop the temp R2 object after a complete download (aborted downloads stay retryable).
            void deleteLater();
          })
          .catch(() => {});
        if (ctx?.waitUntil) {
          ctx.waitUntil(pipePromise);
        }
        const fullMime = info.mimeType || obj.httpMetadata?.contentType || 'application/octet-stream';
        const fullCsp = /^application\/pdf\b/i.test(fullMime) ? "default-src 'none'" : "default-src 'none'; sandbox";
        return new Response(readable, {
          status: 200,
          headers: {
            'Content-Type': fullMime,
            'Content-Disposition': disp,
            'Content-Length': String(obj.size),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': fullCsp,
          },
        });
      }

      return jsonNoStore({ error: '暂不支持该文件传输方式' }, 502);
    }

    // Chunked Upload to Desktop Disk (R2 Fast Relay for >= 1 MB + Binary WS fallback for < 1 MB or no R2!)
    if (pathname === '/api/uploads/start' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 180) : '';
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.slice(0, 120) : 'application/octet-stream';
      const totalSize = Number(body.totalSize || 0);
      if (!name || !Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_DESKTOP_FILE_BYTES) {
        return jsonNoStore({ error: '文件名无效或超出单文件 200 MB 上限' }, 400);
      }

      if (env.TEMP_UPLOADS && totalSize >= R2_MIN_UPLOAD_BYTES) {
        const r2Key = `tmp/${crypto.randomUUID()}`;
        if (totalSize <= R2_MULTIPART_PART_BYTES) {
          return jsonNoStore({
            ok: true,
            data: {
              mode: 'r2',
              uploadId: crypto.randomUUID(),
              r2Key,
              multipart: false,
              chunkSize: totalSize,
            },
          });
        }
        try {
          const mp = await env.TEMP_UPLOADS.createMultipartUpload(r2Key, {
            httpMetadata: { contentType: mimeType },
            customMetadata: { name, totalSize: String(totalSize) },
          });
          return jsonNoStore({
            ok: true,
            data: {
              mode: 'r2',
              uploadId: mp.uploadId,
              r2Key,
              multipart: true,
              chunkSize: R2_MULTIPART_PART_BYTES,
            },
          });
        } catch (err) {
          console.warn('[worker] R2 createMultipartUpload failed, falling back to bridge WS:', err);
        }
      }

      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({
          method: 'upload_start',
          params: { name, mimeType, totalSize },
        }),
      });
      const json = (await res.json()) as { ok?: boolean; data?: Record<string, unknown>; error?: string };
      if (json.ok && json.data) {
        json.data.mode = 'bridge';
      }
      return jsonNoStore(json, res.status);
    }

    if (pathname === '/api/uploads/r2/part' && request.method === 'POST') {
      if (!env.TEMP_UPLOADS) {
        return jsonNoStore({ ok: false, error: 'R2 存储通道未配置' }, 503);
      }
      const r2Key = (request.headers.get('X-R2-Key') || '').trim();
      const uploadId = (request.headers.get('X-R2-Upload-Id') || '').trim();
      const partNumber = Number(request.headers.get('X-Part-Number') || '-1');
      if (!VALID_R2_KEY.test(r2Key) || !Number.isInteger(partNumber) || partNumber < 0 || partNumber > 10000) {
        return jsonNoStore({ ok: false, error: '无效的 R2 分片参数' }, 400);
      }
      if (partNumber > 0 && !uploadId) {
        return jsonNoStore({ ok: false, error: '缺少 R2 uploadId' }, 400);
      }
      try {
        const buf = await readRequestBodyLimited(request, R2_MAX_PART_BYTES);
        if (!buf || buf.byteLength === 0) {
          return jsonNoStore({ ok: false, error: 'R2 分片为空或超过 10 MiB 限制' }, 413);
        }
        if (partNumber === 0) {
          const mime = (request.headers.get('X-File-Mime') || 'application/octet-stream').slice(0, 120);
          await env.TEMP_UPLOADS.put(r2Key, buf, { httpMetadata: { contentType: mime } });
          return jsonNoStore({ ok: true, data: { partNumber: 0, etag: 'single' } });
        }
        const mp = env.TEMP_UPLOADS.resumeMultipartUpload(r2Key, uploadId);
        const part = await mp.uploadPart(partNumber, buf);
        return jsonNoStore({ ok: true, data: { partNumber: part.partNumber, etag: part.etag } });
      } catch (err) {
        return jsonNoStore(
          { ok: false, error: err instanceof Error ? err.message : 'R2 分片上传失败' },
          500
        );
      }
    }

    if (pathname === '/api/uploads/r2/complete' && request.method === 'POST') {
      if (!env.TEMP_UPLOADS) {
        return jsonNoStore({ ok: false, error: 'R2 存储通道未配置' }, 503);
      }
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ ok: false, error: 'Invalid JSON body' }, 400);
      }
      const r2Key = typeof body.r2Key === 'string' ? body.r2Key.trim() : '';
      const uploadId = typeof body.uploadId === 'string' ? body.uploadId.trim() : '';
      const multipart = Boolean(body.multipart);
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 180) : '';
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.slice(0, 120) : 'application/octet-stream';
      const totalSize = Number(body.totalSize || 0);
      if (!VALID_R2_KEY.test(r2Key) || !name || !Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_DESKTOP_FILE_BYTES) {
        return jsonNoStore({ ok: false, error: '无效的 R2 合并参数' }, 400);
      }

      let r2Pulled = false;
      try {
        if (multipart) {
          const rawParts = Array.isArray(body.parts) ? (body.parts as Array<Record<string, unknown>>) : [];
          const parts: R2UploadedPart[] = rawParts
            .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag || '') }))
            .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag.length > 0)
            .sort((a, b) => a.partNumber - b.partNumber);
          if (!uploadId || parts.length === 0) {
            return jsonNoStore({ ok: false, error: '缺少 R2 分片合并列表' }, 400);
          }
          const mp = env.TEMP_UPLOADS.resumeMultipartUpload(r2Key, uploadId);
          try {
            await mp.complete(parts);
          } catch (completeErr) {
            // Retrying /complete after a failed bridge pull re-uses the same uploadId; if the multipart
            // object was already assembled, continue straight to the pull instead of failing.
            const existing = await env.TEMP_UPLOADS.head(r2Key).catch(() => null);
            if (!existing) throw completeErr;
          }
        }

        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({
            method: 'upload_pull_r2',
            params: { r2Key, name, mimeType, totalSize },
          }),
        });
        r2Pulled = res.ok;
        return proxyDoJson(res);
      } catch (err) {
        return jsonNoStore(
          { ok: false, error: err instanceof Error ? err.message : 'R2 文件合并或电脑端拉取失败' },
          500
        );
      } finally {
        // Delete only after a confirmed successful pull. A timed-out/failed pull keeps the object so the
        // client can retry the same r2Key; the bucket's expire lifecycle rule cleans up leftovers.
        if (r2Pulled) await env.TEMP_UPLOADS.delete(r2Key).catch(() => {});
      }
    }

    if (pathname === '/api/uploads/r2/abort' && request.method === 'POST') {
      if (!env.TEMP_UPLOADS) {
        return jsonNoStore({ ok: true });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const r2Key = typeof body.r2Key === 'string' ? body.r2Key.trim() : '';
      const uploadId = typeof body.uploadId === 'string' ? body.uploadId.trim() : '';
      const multipart = Boolean(body.multipart);
      if (VALID_R2_KEY.test(r2Key)) {
        if (multipart && uploadId) {
          await env.TEMP_UPLOADS.resumeMultipartUpload(r2Key, uploadId).abort().catch(() => {});
        }
        await env.TEMP_UPLOADS.delete(r2Key).catch(() => {});
      }
      return jsonNoStore({ ok: true });
    }

    const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)\/(chunk|finish|abort)$/);
    if (uploadMatch && request.method === 'POST') {
      const uploadId = uploadMatch[1];
      const action = uploadMatch[2];
      if (!VALID_UPLOAD_ID.test(uploadId)) {
        return jsonNoStore({ error: 'Invalid uploadId' }, 400);
      }

      if (action === 'chunk') {
        const contentType = request.headers.get('Content-Type') || '';
        if (contentType.includes('application/octet-stream')) {
          try {
            const offsetHeader = request.headers.get('X-Chunk-Offset') || '';
            const offset = Number(offsetHeader);
            if (!Number.isInteger(offset) || offset < 0) {
              return jsonNoStore({ error: '无效的二进制分片偏移量' }, 400);
            }
            const rawBytes = await readRequestBodyLimited(request, 940 * 1024);
            if (!rawBytes || rawBytes.byteLength === 0) {
              return jsonNoStore({ error: '单个分片过大或为空' }, 413);
            }
            const doReq = new Request('https://hub/upload-chunk-bin', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'x-upload-id': uploadId,
                'x-chunk-offset': String(offset),
              },
              body: rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength) as ArrayBuffer,
            });
            const res = await hub.fetch(doReq);
            const resText = await res.text();
            try {
              return jsonNoStore(JSON.parse(resText), res.status);
            } catch {
              return jsonNoStore({ ok: false, error: `DO non-JSON (${res.status}): ${resText.slice(0, 180)}` }, 502);
            }
          } catch (err) {
            return jsonNoStore(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }

        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const offset = Number(body.offset);
        const base64 = typeof body.base64 === 'string' ? body.base64 : '';
        if (!Number.isInteger(offset) || offset < 0 || !base64) {
          return jsonNoStore({ error: '无效分片参数' }, 400);
        }
        const serialized = JSON.stringify({
          method: 'upload_chunk',
          params: { uploadId, offset, base64 },
        });
        if (textEncoder.encode(serialized).byteLength > MAX_UPLOAD_PAYLOAD_BYTES) {
          return jsonNoStore({ error: '单个分片过大' }, 413);
        }
        const res = await hub.fetch('https://hub/rpc', { method: 'POST', body: serialized });
        return proxyDoJson(res);
      }

      if (action === 'finish') {
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'upload_finish', params: { uploadId } }),
        });
        return proxyDoJson(res);
      }

      if (action === 'abort') {
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'upload_abort', params: { uploadId } }),
        });
        return proxyDoJson(res);
      }
    }

    // Create new session
    if (pathname === '/api/sessions/create' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      if (!VALID_AGENTS.has(String(body.agent || ''))) {
        return jsonNoStore({ error: 'Invalid agent' }, 400);
      }
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const images = sanitizeImagesParam(body.images);
      const desktopImages = sanitizeDesktopImagesParam(body.desktopImages);
      if (!text && images.length === 0 && desktopImages.length === 0) {
        return jsonNoStore({ error: '请输入首条消息内容' }, 400);
      }
      const clientCreateId =
        typeof body.clientCreateId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.clientCreateId)
          ? body.clientCreateId
          : undefined;
      const cleanParams = {
        agent: String(body.agent),
        text,
        ...(typeof body.projectId === 'string' ? { projectId: body.projectId.slice(0, 500) } : {}),
        ...(typeof body.projectPath === 'string' ? { projectPath: body.projectPath.slice(0, 500) } : {}),
        ...(typeof body.modelId === 'string' ? { modelId: body.modelId.slice(0, 160) } : {}),
        ...(typeof body.effort === 'string' ? { effort: body.effort.slice(0, 40) } : {}),
        ...(typeof body.permissionModeId === 'string' ? { permissionModeId: body.permissionModeId.slice(0, 80) } : {}),
        ...(typeof body.title === 'string' ? { title: body.title.slice(0, 120) } : {}),
        ...(clientCreateId ? { clientCreateId } : {}),
        ...(images.length > 0 ? { images } : {}),
        ...(desktopImages.length > 0 ? { desktopImages } : {}),
      };
      const serialized = JSON.stringify({ method: 'create_session', params: cleanParams });
      if (textEncoder.encode(serialized).byteLength > MAX_UPLOAD_PAYLOAD_BYTES) {
        return jsonNoStore({ error: '消息或图片附件过大，请减少图片数量后重试' }, 413);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: serialized,
      });
      return proxyDoJson(res);
    }

    // Batch mark-read (one-click mark all as read from the phone); placed before the generic session route
    // so `mark-read-batch` is never parsed as a sessionId.
    if (pathname === '/api/sessions/mark-read-batch' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonNoStore({ error: 'Invalid JSON body' }, 400);
      }
      const raw = Array.isArray(body.sessionIds) ? body.sessionIds : [];
      const sessionIds: string[] = [];
      const seen = new Set<string>();
      for (const v of raw) {
        if (typeof v !== 'string') continue;
        const sid = v.trim();
        if (!sid || sid.length > 200 || seen.has(sid) || !VALID_SESSION_PREFIX.test(sid)) continue;
        seen.add(sid);
        sessionIds.push(sid);
        if (sessionIds.length >= 1000) break;
      }
      if (sessionIds.length === 0) {
        return jsonNoStore({ error: '缺少有效的会话 ID' }, 400);
      }
      const res = await hub.fetch('https://hub/rpc', {
        method: 'POST',
        body: JSON.stringify({ method: 'mark_sessions_read', params: { sessionIds } }),
      });
      return proxyDoJson(res);
    }

    // Session detail / send / cancel / answer / annotate / read / side-question
    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+?)(?:\/(send|cancel|answer|edit|annotate|read|side-question|step-detail))?$/);
    if (sessionMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(sessionMatch[1]);
      } catch {
        return jsonNoStore({ error: 'Malformed sessionId encoding' }, 400);
      }
      const action = sessionMatch[2];
      if (!VALID_SESSION_PREFIX.test(sessionId)) {
        return jsonNoStore({ error: 'Invalid sessionId format' }, 400);
      }

      if (!action && request.method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') || '0');
        const limitParam = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), MAX_SESSION_DETAIL_LIMIT) : 0;
        const beforeParam = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({
            method: 'get_session_detail',
            params: {
              sessionId,
              ...(limitParam > 0 ? { limit: limitParam } : {}),
              ...(beforeParam !== undefined && Number.isFinite(beforeParam) ? { beforeIndex: beforeParam } : {}),
            },
          }),
        });
        return proxyDoJson(res);
      }

      if (!action && request.method === 'DELETE') {
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'delete_session', params: { sessionId } }),
        });
        return proxyDoJson(res);
      }

      if (action === 'send' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const images = sanitizeImagesParam(body.images);
        const desktopImages = sanitizeDesktopImagesParam(body.desktopImages);
        const autoResume = body.autoResume === true;
        if (autoResume && !sessionId.startsWith('claude:')) {
          return jsonNoStore({ error: '自动续跑仅支持 Claude 会话' }, 400);
        }
        const clientMsgId =
          typeof body.clientMsgId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.clientMsgId)
            ? body.clientMsgId
            : undefined;
        if (!text && !autoResume && images.length === 0 && desktopImages.length === 0) {
          return jsonNoStore({ error: '消息内容不能为空' }, 400);
        }
        const cleanParams = {
          sessionId,
          text,
          ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
          ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
          ...(typeof body.permissionModeId === 'string' ? { permissionModeId: body.permissionModeId.slice(0, 80) } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...(desktopImages.length > 0 ? { desktopImages } : {}),
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(autoResume ? { autoResume: true } : {}),
        };
        const serialized = JSON.stringify({ method: 'send_message', params: cleanParams });
        if (textEncoder.encode(serialized).byteLength > MAX_UPLOAD_PAYLOAD_BYTES) {
          return jsonNoStore({ error: '消息或图片附件过大，请减少图片数量后重试' }, 413);
        }
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: serialized,
        });
        return proxyDoJson(res);
      }

      if (action === 'cancel' && request.method === 'POST') {
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'cancel_turn', params: { sessionId } }),
        });
        return proxyDoJson(res);
      }

      if (action === 'answer' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const questionId = typeof body.questionId === 'string' ? body.questionId.trim().slice(0, 200) : '';
        const actionId = typeof body.actionId === 'string' ? body.actionId.trim().slice(0, 200) : '';
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, 8000) : '';
        const rawAnswers = Array.isArray(body.answers) ? body.answers.slice(0, 20) : [];
        const answers: Array<Record<string, unknown>> = [];
        for (const raw of rawAnswers) {
          if (!raw || typeof raw !== 'object') continue;
          const a = raw as Record<string, unknown>;
          const qid = typeof a.questionId === 'string' ? a.questionId.trim().slice(0, 200) : '';
          if (!qid) continue;
          const optionIds = Array.isArray(a.optionIds)
            ? a.optionIds
                .filter((x): x is string => typeof x === 'string')
                .map((x) => x.slice(0, 300))
                .slice(0, 30)
            : [];
          const aText = typeof a.text === 'string' ? a.text.trim().slice(0, 4000) : '';
          const skipped = a.skipped === true;
          answers.push({
            questionId: qid,
            ...(optionIds.length > 0 ? { optionIds } : {}),
            ...(aText ? { text: aText } : {}),
            ...(skipped ? { skipped: true } : {}),
          });
        }
        if (answers.length === 0 && !actionId && !text) {
          return jsonNoStore({ error: '回答内容不能为空' }, 400);
        }
        const cleanParams = {
          sessionId,
          ...(questionId ? { questionId } : {}),
          ...(answers.length > 0 ? { answers } : {}),
          ...(actionId ? { actionId } : {}),
          ...(text ? { text } : {}),
        };
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'answer_question', params: cleanParams }),
        });
        return proxyDoJson(res);
      }

      if (action === 'edit' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const messageId = typeof body.messageId === 'string' ? body.messageId.trim().slice(0, 300) : '';
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim().slice(0, 200) : '';
        const effort = typeof body.effort === 'string' ? body.effort.trim().slice(0, 80) : '';
        const permissionModeId = typeof body.permissionModeId === 'string' ? body.permissionModeId.trim().slice(0, 80) : '';
        if (!messageId) {
          return jsonNoStore({ error: '缺少要编辑的消息 ID' }, 400);
        }
        if (!text) {
          return jsonNoStore({ error: '消息内容不能为空' }, 400);
        }
        const cleanParams = {
          sessionId,
          messageId,
          text,
          ...(modelId ? { modelId } : {}),
          ...(effort ? { effort } : {}),
          ...(permissionModeId ? { permissionModeId } : {}),
        };
        const serialized = JSON.stringify({ method: 'edit_message', params: cleanParams });
        if (textEncoder.encode(serialized).byteLength > MAX_UPLOAD_PAYLOAD_BYTES) {
          return jsonNoStore({ error: '消息内容过大，请缩短后重试' }, 413);
        }
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: serialized,
        });
        return proxyDoJson(res);
      }

      if (action === 'read' && request.method === 'POST') {
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({ method: 'mark_session_read', params: { sessionId } }),
        });
        return proxyDoJson(res);
      }

      if (action === 'step-detail' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const messageId = typeof body.messageId === 'string' ? body.messageId.trim().slice(0, 300) : '';
        const stepId = typeof body.stepId === 'string' ? body.stepId.trim().slice(0, 300) : '';
        const kind = typeof body.kind === 'string' ? body.kind.trim().slice(0, 32) : '';
        const detailPrefix = typeof body.detailPrefix === 'string' ? body.detailPrefix.slice(0, 160) : '';
        if (!messageId || !stepId) {
          return jsonNoStore({ error: '缺少消息或步骤 ID' }, 400);
        }
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({
            method: 'get_step_detail',
            params: {
              sessionId,
              messageId,
              stepId,
              ...(kind ? { kind } : {}),
              ...(detailPrefix ? { detailPrefix } : {}),
            },
          }),
        });
        return proxyDoJson(res);
      }

      if (action === 'side-question' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        const images = sanitizeImagesParam(body.images);
        const desktopImages = sanitizeDesktopImagesParam(body.desktopImages);
        if (!question && images.length === 0 && desktopImages.length === 0) {
          return jsonNoStore({ error: '问题内容不能为空' }, 400);
        }
        const rawHist = Array.isArray(body.history) ? body.history : [];
        const history = rawHist
          .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
          .slice(-10)
          .map((h) => ({
            role: h.role === 'assistant' ? 'assistant' : 'user',
            content: typeof h.content === 'string' ? h.content.slice(0, 4000) : '',
          }))
          .filter((h) => h.content.length > 0);
        const serialized = JSON.stringify({
          method: 'ask_side_question',
          params: {
            sessionId,
            question: question.slice(0, 48_000),
            ...(history.length > 0 ? { history } : {}),
            ...(typeof body.modelId === 'string' && body.modelId.trim() ? { modelId: body.modelId.trim().slice(0, 120) } : {}),
            ...(typeof body.effort === 'string' && body.effort.trim() ? { effort: body.effort.trim().slice(0, 60) } : {}),
            ...(images.length > 0 ? { images } : {}),
            ...(desktopImages.length > 0 ? { desktopImages } : {}),
          },
        });
        if (textEncoder.encode(serialized).byteLength > MAX_UPLOAD_PAYLOAD_BYTES) {
          return jsonNoStore({ error: '问题或图片附件过大，请减少图片数量后重试' }, 413);
        }
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: serialized,
        });
        return proxyDoJson(res);
      }

      if (action === 'annotate' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonNoStore({ error: 'Invalid JSON body' }, 400);
        }
        const res = await hub.fetch('https://hub/rpc', {
          method: 'POST',
          body: JSON.stringify({
            method: 'annotate_session',
            params: {
              sessionId,
              ...(typeof body.title === 'string' ? { title: body.title.slice(0, 120) } : {}),
              ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
              ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
              ...(typeof body.unread === 'boolean' ? { unread: body.unread } : {}),
              ...(typeof body.permissionModeId === 'string' ? { permissionModeId: body.permissionModeId.slice(0, 80) } : {}),
            },
          }),
        });
        return proxyDoJson(res);
      }
    }

    return jsonNoStore({ error: 'Not Found' }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const corsOrigin = url.pathname.startsWith('/api/') ? getCorsOrigin(request, env) : null;

    // Cross-origin Device login/API calls from an allowlisted sibling origin need a CORS preflight
    // (application/json + custom upload headers are non-simple requests). Never use wildcard ACAO.
    if (url.pathname.startsWith('/api/') && request.method === 'OPTIONS') {
      if (!corsOrigin) {
        return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': ALLOWED_CORS_HEADERS,
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
          'Cache-Control': 'no-store',
        },
      });
    }

    try {
      const response = await handleRequest(request, env, ctx);
      // WebSocket upgrade responses (101) must not be re-wrapped.
      if (url.pathname === '/api/ws' || !corsOrigin) return response;
      return withDeviceCors(response, corsOrigin);
    } catch (err) {
      console.error('[worker] unhandled request error:', err instanceof Error ? err.message : String(err));
      return withDeviceCors(jsonNoStore({ error: '服务器内部错误' }, 500), corsOrigin);
    }
  },
};
