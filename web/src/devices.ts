/**
 * Multi-computer ("Devices") support for the PWA shell.
 *
 * A browser tab stays on its current origin (so the installed PWA shell, service worker and settings
 * remain unchanged), while an active remote device redirects API / WebSocket / media requests to
 * another MultiAgent instance. Only same-site HTTPS origins are accepted because the session cookie
 * is host-only + SameSite=Lax; cross-site origins cannot send it reliably (especially on iOS Safari).
 *
 * Remote requests require the target Worker to list the current origin in DEVICE_ALLOWED_ORIGINS
 * (CORS + CSRF + WS origin allowlist).
 */

export const DEVICES_STORAGE_KEY = 'agm_devices_v1';
export const LOCAL_DEVICE_ID = 'local';

export interface SavedDevice {
  id: string;
  /** Origin without a trailing slash, e.g. https://multiagent-b.example.com */
  url: string;
  label: string;
  addedAt: number;
}

export interface DeviceRegistry {
  devices: SavedDevice[];
  activeId: string;
  localLabel?: string;
}

export interface DeviceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserStorage(): DeviceStorage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {}
  return null;
}

function getSessionStorage(): DeviceStorage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch {}
  return null;
}

export function getCurrentOrigin(): string {
  if (typeof window === 'undefined' || !window.location) return '';
  return window.location.origin;
}

/** Normalize user-entered URL to an origin (https required; http only for localhost/loopback dev). */
export function normalizeDeviceUrl(raw: string): string | null {
  let input = String(raw || '').trim();
  if (!input) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) input = `https://${input}`;
  try {
    const url = new URL(input);
    if (url.username || url.password) return null;
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    if (url.protocol !== 'https:' && !localHttp) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function isIpOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

export function baseSiteDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (isIpOrLocalHost(host)) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  return parts.slice(-2).join('.');
}

/** True when target and current origin are same-site (same host or share the registrable base domain). */
export function isSameSiteDeviceUrl(url: string, currentOrigin = getCurrentOrigin()): boolean {
  if (!currentOrigin) return false;
  try {
    const target = new URL(url);
    const current = new URL(currentOrigin);
    const targetLocalHttp = target.protocol === 'http:' && (target.hostname === 'localhost' || target.hostname === '127.0.0.1');
    if (target.protocol !== 'https:' && !targetLocalHttp) return false;
    if (target.hostname === current.hostname) return true;
    if (isIpOrLocalHost(target.hostname) || isIpOrLocalHost(current.hostname)) return false;
    const base = baseSiteDomain(current.hostname);
    return base.includes('.') && base === baseSiteDomain(target.hostname);
  } catch {
    return false;
  }
}

function sanitizeRegistry(raw: unknown, currentOrigin: string): DeviceRegistry {
  const out: DeviceRegistry = { devices: [], activeId: LOCAL_DEVICE_ID };
  if (!raw || typeof raw !== 'object') return out;
  const rec = raw as Record<string, unknown>;
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  for (const item of Array.isArray(rec.devices) ? rec.devices : []) {
    if (!item || typeof item !== 'object') continue;
    const it = item as Record<string, unknown>;
    const id = typeof it.id === 'string' ? it.id.trim() : '';
    const url = normalizeDeviceUrl(typeof it.url === 'string' ? it.url : '');
    if (!id || id === LOCAL_DEVICE_ID || !url) continue;
    if (seenIds.has(id) || seenUrls.has(url)) continue;
    if (url === currentOrigin || !isSameSiteDeviceUrl(url, currentOrigin)) continue;
    seenIds.add(id);
    seenUrls.add(url);
    const label = (typeof it.label === 'string' ? it.label.trim().slice(0, 80) : '') || new URL(url).hostname;
    out.devices.push({ id, url, label, addedAt: Number(it.addedAt) || Date.now() });
  }
  const activeId = typeof rec.activeId === 'string' ? rec.activeId : LOCAL_DEVICE_ID;
  out.activeId = activeId === LOCAL_DEVICE_ID || out.devices.some((d) => d.id === activeId) ? activeId : LOCAL_DEVICE_ID;
  if (typeof rec.localLabel === 'string' && rec.localLabel.trim()) out.localLabel = rec.localLabel.trim().slice(0, 80);
  return out;
}

export function loadDeviceRegistry(
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): DeviceRegistry {
  if (!storage) return { devices: [], activeId: LOCAL_DEVICE_ID };
  try {
    return sanitizeRegistry(JSON.parse(storage.getItem(DEVICES_STORAGE_KEY) || 'null'), currentOrigin);
  } catch {
    return { devices: [], activeId: LOCAL_DEVICE_ID };
  }
}

export function saveDeviceRegistry(
  registry: DeviceRegistry,
  storage: DeviceStorage | null = getBrowserStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(registry));
  } catch {}
}

function newDeviceId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
  } catch {}
  return `dev_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function getActiveDevice(
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): SavedDevice | null {
  const registry = loadDeviceRegistry(storage, currentOrigin);
  if (registry.activeId === LOCAL_DEVICE_ID) return null;
  return registry.devices.find((d) => d.id === registry.activeId) || null;
}

/** Empty string means same-origin (local device); otherwise the active remote device origin. */
export function getApiBaseUrl(
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): string {
  return getActiveDevice(storage, currentOrigin)?.url || '';
}

export function apiUrlFor(
  path: string,
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): string {
  const base = getApiBaseUrl(storage, currentOrigin);
  return base ? `${base}${path}` : path;
}

export function getWebSocketUrlFor(
  path = '/api/ws',
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): string {
  const base = getApiBaseUrl(storage, currentOrigin) || currentOrigin;
  const url = new URL(base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${url.origin}${path}`;
}

export function setActiveDeviceId(
  id: string,
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): boolean {
  const registry = loadDeviceRegistry(storage, currentOrigin);
  if (id !== LOCAL_DEVICE_ID && !registry.devices.some((d) => d.id === id)) return false;
  registry.activeId = id;
  saveDeviceRegistry(registry, storage);
  return true;
}

export function updateLocalDeviceLabel(
  label: string,
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): void {
  const clean = String(label || '').trim().slice(0, 80);
  if (!clean) return;
  const registry = loadDeviceRegistry(storage, currentOrigin);
  if (registry.localLabel === clean) return;
  registry.localLabel = clean;
  saveDeviceRegistry(registry, storage);
}

export function updateSavedDeviceLabel(
  id: string,
  label: string,
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): void {
  const clean = String(label || '').trim().slice(0, 80);
  if (!id || !clean || id === LOCAL_DEVICE_ID) return;
  const registry = loadDeviceRegistry(storage, currentOrigin);
  const device = registry.devices.find((d) => d.id === id);
  if (!device || device.label === clean) return;
  device.label = clean;
  saveDeviceRegistry(registry, storage);
}

export function addOrUpdateSavedDevice(
  input: { url: string; label?: string },
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): SavedDevice | null {
  const registry = loadDeviceRegistry(storage, currentOrigin);
  const url = normalizeDeviceUrl(input.url);
  if (!url || url === currentOrigin || !isSameSiteDeviceUrl(url, currentOrigin)) return null;
  const existing = registry.devices.find((d) => d.url === url);
  const cleanLabel = (input.label || '').trim().slice(0, 80);
  if (existing) {
    if (cleanLabel) existing.label = cleanLabel;
    saveDeviceRegistry(registry, storage);
    return existing;
  }
  const device: SavedDevice = {
    id: newDeviceId(),
    url,
    label: cleanLabel || new URL(url).hostname,
    addedAt: Date.now(),
  };
  registry.devices.push(device);
  saveDeviceRegistry(registry, storage);
  return device;
}

export function removeSavedDevice(
  id: string,
  storage: DeviceStorage | null = getBrowserStorage(),
  currentOrigin = getCurrentOrigin()
): DeviceRegistry {
  const registry = loadDeviceRegistry(storage, currentOrigin);
  registry.devices = registry.devices.filter((d) => d.id !== id);
  if (registry.activeId === id) registry.activeId = LOCAL_DEVICE_ID;
  saveDeviceRegistry(registry, storage);
  return registry;
}

const MEDIA_URL_KEYS = new Set(['thumbUrl', 'fullUrl']);

/**
 * Bridge adapters emit relative media URLs (`/api/media/...`). When a remote device is active those
 * URLs must be resolved against the remote origin so <img>/<video> requests carry the right host cookie.
 * Only media URL fields are rewritten (never message text/code blocks).
 */
export function resolveDeviceMediaUrls<T>(value: T, baseUrl = getApiBaseUrl()): T {
  if (!baseUrl) return value;
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      let changed = false;
      const out = input.map((item) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : input;
    }
    if (input && typeof input === 'object') {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
        let next = raw;
        if (MEDIA_URL_KEYS.has(key) && typeof raw === 'string' && raw.startsWith('/api/')) {
          next = `${baseUrl}${raw}`;
        } else {
          next = walk(raw);
        }
        if (next !== raw) changed = true;
        out[key] = next;
      }
      return changed ? out : input;
    }
    return input;
  };
  return walk(value) as T;
}

export interface ConnectedDeviceInfo {
  url: string;
  label: string;
}

export const SWITCHING_MARKER_KEY = 'agm_switching_v1';
const SWITCHING_MARKER_TTL_MS = 30000;

/** Persist the "Switching to X" label across the in-app navigation to "/" so the boot splash can explain it. */
export function markSwitchingTo(
  label: string,
  storage: DeviceStorage | null = getSessionStorage(),
  now = Date.now()
): void {
  if (!storage) return;
  try {
    storage.setItem(
      SWITCHING_MARKER_KEY,
      JSON.stringify({ label: String(label || '').trim().slice(0, 80), at: now })
    );
  } catch {}
}

export function readSwitchingMarker(
  storage: DeviceStorage | null = getSessionStorage(),
  now = Date.now()
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SWITCHING_MARKER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { label?: unknown; at?: unknown };
    const label = typeof parsed?.label === 'string' ? parsed.label.trim() : '';
    const at = Number(parsed?.at);
    if (!label || !Number.isFinite(at) || now - at < 0 || now - at > SWITCHING_MARKER_TTL_MS) {
      storage.removeItem(SWITCHING_MARKER_KEY);
      return null;
    }
    return label;
  } catch {
    return null;
  }
}

export function clearSwitchingMarker(storage: DeviceStorage | null = getSessionStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(SWITCHING_MARKER_KEY);
  } catch {}
}

/**
 * Warm DNS/TLS/HTTP connection to a valid same-site target while the user is typing the passcode.
 * Uses no-cors so a non-allowlisted origin never spams the console; failures are intentionally ignored.
 */
export function warmDeviceConnection(rawUrl: string, currentOrigin = getCurrentOrigin()): void {
  const url = normalizeDeviceUrl(rawUrl);
  if (!url || url === currentOrigin || !isSameSiteDeviceUrl(url, currentOrigin)) return;
  if (typeof fetch !== 'function') return;
  try {
    void fetch(`${url}/api/health`, {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
    }).catch(() => {});
  } catch {}
}

export interface ConnectDeviceOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  currentOrigin?: string;
}

function abortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Log in to another MultiAgent instance from the current origin (cross-origin fetch with credentials).
 * The target Worker stores its host-only session cookie; the passcode is never persisted locally.
 * Only one network request is made (login). The display name is learned from the target's snapshot
 * after the app switches, avoiding a slow pre-switch /api/state round-trip.
 */
export async function connectToDevice(
  rawUrl: string,
  passcode: string,
  opts: ConnectDeviceOptions = {}
): Promise<ConnectedDeviceInfo> {
  const url = normalizeDeviceUrl(rawUrl);
  if (!url) throw new Error('Enter a valid HTTPS address.');
  const currentOrigin = opts.currentOrigin ?? getCurrentOrigin();
  if (url === currentOrigin) throw new Error('This is the current computer.');
  if (!isSameSiteDeviceUrl(url, currentOrigin)) {
    throw new Error('Only MultiAgent instances on the same domain can be added.');
  }
  const cleanPasscode = String(passcode || '').trim();
  if (!cleanPasscode) throw new Error('Enter the passcode for this computer.');

  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  if (opts.signal?.aborted) throw abortError();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let res: Response;
  let data: { ok?: boolean; error?: string };
  try {
    res = await fetchImpl(`${url}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: cleanPasscode }),
    });
    data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  } catch {
    if (opts.signal?.aborted) throw abortError();
    if (timedOut) throw new Error('Connection timed out. Check your network and try again.');
    throw new Error('Could not reach this computer. Check the address, network, and cross-device access settings.');
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }

  if (!res.ok || !data.ok) {
    if (res.status === 403) throw new Error('This computer refused the connection from this address.');
    throw new Error(data.error || `Sign-in failed (${res.status}).`);
  }
  return { url, label: new URL(url).hostname };
}
