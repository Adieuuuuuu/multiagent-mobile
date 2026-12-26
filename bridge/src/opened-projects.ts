import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STORE_PATH = path.join(os.homedir(), '.multiagent-mobile-opened-projects.json');

let storeCache: { sig: string; store: Record<string, string[]> } | null = null;
let lastStatAt = 0;

function fileSig(): string {
  try {
    const st = fs.statSync(STORE_PATH);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function readStore(): Record<string, string[]> {
  const now = Date.now();
  if (storeCache && now - lastStatAt < 500) return storeCache.store;
  lastStatAt = now;
  const sig = fileSig();
  if (storeCache && storeCache.sig === sig) return storeCache.store;
  try {
    if (sig === 'missing') {
      storeCache = { sig, store: {} };
      return storeCache.store;
    }
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) as Record<string, unknown>;
    const out: Record<string, string[]> = {};
    if (parsed && typeof parsed === 'object') {
      for (const [agent, list] of Object.entries(parsed)) {
        if (Array.isArray(list)) {
          out[agent] = list.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      }
    }
    storeCache = { sig, store: out };
    return out;
  } catch {
    return storeCache?.store || {};
  }
}

function writeStore(store: Record<string, string[]>): void {
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_PATH);
  storeCache = { sig: fileSig(), store: { ...store } };
  lastStatAt = Date.now();
}

export function listOpenedProjects(agent: string): string[] {
  return readStore()[agent] || [];
}

export function addOpenedProject(agent: string, folderPath: string): void {
  const store = readStore();
  const list = store[agent] || [];
  const norm = folderPath.toLowerCase();
  if (!list.some((p) => path.resolve(p).toLowerCase() === norm)) {
    list.unshift(folderPath);
    store[agent] = list.slice(0, 200);
    writeStore(store);
  }
}
