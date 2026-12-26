import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PIN_STORE_PATH = path.join(os.homedir(), '.multiagent-mobile-pins.json');

interface LocalAnnotationStore {
  pinned: Record<string, boolean>;
  titles: Record<string, string>;
  archived: Record<string, boolean>;
}

let storeCache: { sig: string; store: LocalAnnotationStore } | null = null;
let lastStatAt = 0;

function fileSig(p: string): string {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function emptyStore(): LocalAnnotationStore {
  return { pinned: {}, titles: {}, archived: {} };
}

function readStore(): LocalAnnotationStore {
  const now = Date.now();
  // listSessions calls getLocalAnnotation once per session (~130 statSyncs of the same file per poll).
  if (storeCache && now - lastStatAt < 250) return storeCache.store;
  lastStatAt = now;
  const sig = fileSig(PIN_STORE_PATH);
  if (storeCache && storeCache.sig === sig) return storeCache.store;
  if (sig !== 'missing') {
    try {
      const parsed = JSON.parse(fs.readFileSync(PIN_STORE_PATH, 'utf8'));
      const store: LocalAnnotationStore = {
        pinned: parsed.pinned && typeof parsed.pinned === 'object' ? parsed.pinned : {},
        titles: parsed.titles && typeof parsed.titles === 'object' ? parsed.titles : {},
        archived: parsed.archived && typeof parsed.archived === 'object' ? parsed.archived : {},
      };
      storeCache = { sig, store };
      return store;
    } catch {
      // ignore corrupt store
    }
  }
  const store = emptyStore();
  storeCache = { sig, store };
  return store;
}

function writeStore(store: LocalAnnotationStore): void {
  const tmp = `${PIN_STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, PIN_STORE_PATH);
  storeCache = { sig: fileSig(PIN_STORE_PATH), store };
  lastStatAt = Date.now();
}

export function getLocalAnnotation(sessionId: string): { pinned?: boolean; title?: string; archived?: boolean } {
  const s = readStore();
  return {
    pinned: sessionId in s.pinned ? s.pinned[sessionId] : undefined,
    title: sessionId in s.titles ? s.titles[sessionId] : undefined,
    archived: sessionId in s.archived ? s.archived[sessionId] : undefined,
  };
}

export function setLocalAnnotation(
  sessionId: string,
  patch: { pinned?: boolean; title?: string; archived?: boolean }
): void {
  const cur = readStore();
  const s: LocalAnnotationStore = {
    pinned: { ...cur.pinned },
    titles: { ...cur.titles },
    archived: { ...cur.archived },
  };
  if (typeof patch.pinned === 'boolean') s.pinned[sessionId] = patch.pinned;
  if (typeof patch.title === 'string') s.titles[sessionId] = patch.title;
  if (typeof patch.archived === 'boolean') s.archived[sessionId] = patch.archived;
  writeStore(s);
}
