import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ROOT = path.resolve(__dirname, '..');
export const PROJECT_ROOT = path.resolve(BRIDGE_ROOT, '..');
export const LEGACY_UPLOADS_DIR = path.resolve(os.homedir(), 'Downloads', 'MultiAgent-Uploads');
export const DEFAULT_UPLOADS_DIR = path.resolve(
  process.env.MULTIAGENT_UPLOAD_DIR || path.resolve(PROJECT_ROOT, 'Upload Files')
);

export function defaultBridgeCacheDir(uploadsDir = DEFAULT_UPLOADS_DIR): string {
  return path.join(uploadsDir, '.cache');
}

// Bridge scratch caches (image thumbnails, rendered PDF pages) live under Upload Files/.cache in the
// repo directory, not the system temp folder. MULTIAGENT_CACHE_DIR is only for explicit overrides.
export const BRIDGE_CACHE_DIR = path.resolve(
  process.env.MULTIAGENT_CACHE_DIR || defaultBridgeCacheDir()
);

export function pruneBridgeCacheDirs(maxAgeMs = 14 * 24 * 60 * 60_000, cacheDir = BRIDGE_CACHE_DIR): void {
  const cutoff = Date.now() - maxAgeMs;
  for (const sub of ['media-thumbs', 'pdf-pages', 'office-pdfs']) {
    const dir = path.join(cacheDir, sub);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const filePath = path.join(dir, name);
      try {
        const st = fs.statSync(filePath);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(filePath);
      } catch {}
    }
  }
}

export function isAllowedUploadPath(filePath: string): boolean {
  if (!filePath) return false;
  const resolved = path.resolve(filePath).toLowerCase();
  // Scratch caches live inside Upload Files/.cache but are never valid upload targets.
  const reservedCaches = [path.join(BRIDGE_CACHE_DIR), path.join(DEFAULT_UPLOADS_DIR, '.cache')].map(
    (r) => `${path.resolve(r).toLowerCase()}${path.sep}`
  );
  if (reservedCaches.some((root) => resolved.startsWith(root))) return false;
  const roots = [DEFAULT_UPLOADS_DIR, LEGACY_UPLOADS_DIR].map((r) => `${path.resolve(r).toLowerCase()}${path.sep}`);
  return roots.some((root) => resolved.startsWith(root));
}

export interface BridgeConfig {
  cloudWsUrl: string;
  bridgeToken: string;
  hostName: string;
  healthPort: number;
  codexWsUrl: string;
  pollIntervalMs: number;
  activePollIntervalMs: number;
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    result[k] = v;
  }
  return result;
}

export function loadBridgeConfig(): BridgeConfig {
  const devVars = parseEnvFile(path.join(PROJECT_ROOT, '.dev.vars'));
  const bridgeEnv = parseEnvFile(path.join(BRIDGE_ROOT, '.env'));

  const pick = (key: string, fallback = ''): string =>
    process.env[key] ?? bridgeEnv[key] ?? devVars[key] ?? fallback;

  // Project/folder and file-preview helpers read these lazily, so mirror .dev.vars / bridge/.env overrides into env.
  const projectsRoot = pick('MULTIAGENT_PROJECTS_ROOT', '').trim();
  if (projectsRoot) process.env.MULTIAGENT_PROJECTS_ROOT = projectsRoot;
  const extraReadRoots = pick('MULTIAGENT_EXTRA_READ_ROOTS', '').trim();
  if (extraReadRoots) process.env.MULTIAGENT_EXTRA_READ_ROOTS = extraReadRoots;

  const rawHost = pick('HOST_NAME', os.hostname());
  // Keep host pill clean and compact like Antigravity PWA
  const hostName = rawHost.trim() || 'desktop';

  return {
    cloudWsUrl: pick('CLOUD_WS_URL', 'ws://127.0.0.1:8797/api/bridge/ws'),
    bridgeToken: pick('BRIDGE_TOKEN', ''),
    hostName,
    healthPort: Number(pick('BRIDGE_HEALTH_PORT', '4320')) || 4320,
    codexWsUrl: pick('CODEX_WS_URL', 'ws://127.0.0.1:14567'),
    pollIntervalMs: Number(pick('POLL_INTERVAL_MS', '3000')) || 3000,
    activePollIntervalMs: Number(pick('ACTIVE_POLL_INTERVAL_MS', '700')) || 700,
  };
}
