const COOKIE_NAME = 'agm_agy_session';
const SESSION_TTL_SEC = 365 * 24 * 60 * 60; // 365 days

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(sig);
}

export async function createSessionToken(secret: string, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const exp = nowSec + SESSION_TTL_SEC;
  const payload = `v1.${exp}`;
  const sig = await hmacHex(secret, payload);
  return `${payload}.${sig}`;
}

export async function verifySessionToken(
  token: string | undefined,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!token || !secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= nowSec) return false;
  const expected = await hmacHex(secret, `${parts[0]}.${parts[1]}`);
  return constantTimeEqual(parts[2], expected);
}

/** Deterministic one-tap pairing token derived from passcode + secret (invalidates if either rotates). */
export async function computePairingToken(passcode: string, secret: string): Promise<string> {
  return hmacHex(secret, `pair:v1:${passcode}`);
}

export async function verifyPairingToken(
  token: string,
  passcode: string,
  secret: string
): Promise<boolean> {
  if (!token || !passcode || !secret) return false;
  const expected = await computePairingToken(passcode, secret);
  return constantTimeEqual(token.trim(), expected);
}

let cachedMediaNsSecret = '';
let cachedMediaNsValue = '';

/**
 * Secret-derived edge-cache namespace so internal Cloudflare `caches.default` keys cannot be guessed
 * even if a mediaId were known, and rotate automatically whenever SESSION_SECRET changes.
 * Cached per isolate (0ms overhead on subsequent media requests).
 */
export async function computeMediaCacheNamespace(secret: string): Promise<string> {
  if (!secret) return 'default';
  if (cachedMediaNsSecret === secret && cachedMediaNsValue) return cachedMediaNsValue;
  const hex = await hmacHex(secret, 'media-cache-ns:v1');
  const ns = hex.slice(0, 24);
  cachedMediaNsSecret = secret;
  cachedMediaNsValue = ns;
  return ns;
}

export function extractCookie(cookieHeader: string | null, name = COOKIE_NAME): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function buildSessionCookieHeader(token: string, isHttps: boolean): string {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearCookieHeader(isHttps: boolean): string {
  const attrs = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}
