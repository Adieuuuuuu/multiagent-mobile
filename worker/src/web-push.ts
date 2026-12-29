/**
 * Zero-dependency Web Push implementation for Cloudflare Workers using WebCrypto:
 * - RFC 8292 VAPID ES256 JWT authentication
 * - RFC 8291 + RFC 8188 aes128gcm payload encryption
 */

export interface StoredVapidKeys {
  publicKey: string; // base64url uncompressed 65-byte P-256 point
  privateJwk: JsonWebKey;
}

export interface StoredPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  createdAt: number;
  userAgent?: string;
}

export interface WebPushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  sessionId?: string;
  agent?: 'antigravity' | 'claude' | 'codex';
  kind?: 'completed' | 'needs_input' | 'test';
  ts?: number;
  alertId?: string;
}

// Keep the original 1-hour queue window: if iOS/APNs defers a push while the device is busy/asleep,
// we want it delivered late (labeled with its real finish time by the SW) rather than silently dropped.
export const WEB_PUSH_TTL_SECONDS = 3600;

const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'jmt17.google.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.samsungosp.com',
];

/**
 * SSRF guard for Web Push subscription endpoints: only allow standard browser push service hosts over
 * HTTPS on the default port with no embedded credentials and never the Worker's own origin.
 */
export function isAllowedPushEndpoint(endpoint: string, selfOrigin?: string): boolean {
  if (!endpoint || endpoint.length > 1000) return false;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  if (selfOrigin && parsed.origin === selfOrigin) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (ALLOWED_PUSH_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

/** Validate RFC 8291 PushSubscription key shapes (65-byte uncompressed P-256 point + 16-byte auth secret). */
export function isValidPushSubscriptionKeys(p256dh: string, auth: string): boolean {
  if (!p256dh || !auth || p256dh.length > 160 || auth.length > 64) return false;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(p256dh) || !/^[A-Za-z0-9_-]+={0,2}$/.test(auth)) return false;
  try {
    const pub = base64UrlDecode(p256dh);
    const secret = base64UrlDecode(auth);
    return pub.byteLength === 65 && pub[0] === 0x04 && secret.byteLength === 16;
  } catch {
    return false;
  }
}

const textEncoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  );
  return new Uint8Array(sig);
}

export async function generateVapidKeyPair(): Promise<StoredVapidKeys> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    publicKey: base64UrlEncode(rawPub),
    privateJwk,
  };
}

export async function createVapidAuthHeader(
  endpoint: string,
  vapid: StoredVapidKeys,
  subject = 'mailto:admin@example.com'
): Promise<string> {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = base64UrlEncode(textEncoder.encode(JSON.stringify({ aud, exp, sub: subject })));
  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);

  const privKey = await crypto.subtle.importKey(
    'jwk',
    vapid.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, signingInput)
  );
  const jwt = `${headerB64}.${payloadB64}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

/**
 * RFC 8291 + RFC 8188 aes128gcm encryption.
 * Optional deterministic overrides (`saltOverride`, `asKeyPairOverride`) exist only for RFC test vectors.
 */
export async function encryptWebPushPayload(
  plaintext: Uint8Array,
  uaPublicBase64Url: string,
  authBase64Url: string,
  opts?: {
    saltOverride?: Uint8Array;
    asKeyPairOverride?: CryptoKeyPair;
  }
): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlDecode(uaPublicBase64Url);
  const authSecret = base64UrlDecode(authBase64Url);
  if (uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid subscription p256dh public key');
  }
  if (authSecret.byteLength !== 16) {
    throw new Error('Invalid subscription auth secret');
  }

  const asKeyPair =
    opts?.asKeyPairOverride ||
    (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']));
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes.buffer.slice(uaPublicBytes.byteOffset, uaPublicBytes.byteOffset + uaPublicBytes.byteLength) as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256)
  );

  const salt = opts?.saltOverride || crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 §3.3: Derive IKM from ECDH shared secret + auth secret
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(textEncoder.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes, new Uint8Array([0x01]));
  const ikm = await hmacSha256(prkKey, keyInfo);

  // RFC 8291 §3.4: Derive CEK (16B) and NONCE (12B) from salt + IKM
  const prk = await hmacSha256(salt, ikm);
  const cekFull = await hmacSha256(prk, concatBytes(textEncoder.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([0x01])));
  const cek = cekFull.slice(0, 16);
  const nonceFull = await hmacSha256(prk, concatBytes(textEncoder.encode('Content-Encoding: nonce\0'), new Uint8Array([0x01])));
  const nonce = nonceFull.slice(0, 12);

  // RFC 8188 single final record: plaintext || 0x02
  const record = concatBytes(plaintext, new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey(
    'raw',
    cek.buffer.slice(cek.byteOffset, cek.byteOffset + cek.byteLength) as ArrayBuffer,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      aesKey,
      record.buffer.slice(record.byteOffset, record.byteOffset + record.byteLength) as ArrayBuffer
    )
  );

  // RFC 8188 header: salt(16) || rs(4 BE = 4096) || idlen(1 = 65) || asPublicBytes(65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.byteLength);
  header.set(salt, 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(16, 4096, false);
  header[20] = asPublicBytes.byteLength;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

export async function sendWebPush(
  subscription: StoredPushSubscription,
  payload: WebPushPayload,
  vapid: StoredVapidKeys
): Promise<{ ok: boolean; status: number; expired: boolean; error?: string }> {
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    return { ok: false, status: 0, expired: true, error: 'Blocked push endpoint' };
  }
  try {
    const plaintext = textEncoder.encode(JSON.stringify(payload));
    const body = await encryptWebPushPayload(plaintext, subscription.keys.p256dh, subscription.keys.auth);
    const authHeader = await createVapidAuthHeader(subscription.endpoint, vapid);
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: authHeader,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(WEB_PUSH_TTL_SECONDS),
        Urgency: 'high',
      },
      body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    });
    if (res.ok || res.status === 201) {
      return { ok: true, status: res.status, expired: false };
    }
    return {
      ok: false,
      status: res.status,
      expired: res.status === 404 || res.status === 410,
      error: `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      expired: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
