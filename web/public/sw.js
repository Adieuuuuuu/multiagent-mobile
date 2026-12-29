const CACHE_NAME = 'multiagent-mobile-v80';
// Filled at build time by vite.config.ts with the current hashed JS/CSS bundles, so the app shell
// (HTML + its JS/CSS) is fully available offline right after the very first load.
const PRECACHE_ASSETS = [];
const SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/agents/antigravity.png',
  '/icons/agents/claude-code.png',
  '/icons/agents/codex.png',
  ...PRECACHE_ASSETS,
];

let activeClientSessionId = '';
const recentAlertIds = new Set();

function rememberAlertId(alertId) {
  if (!alertId || typeof alertId !== 'string') return;
  if (recentAlertIds.size >= 60) {
    const oldest = recentAlertIds.values().next().value;
    if (oldest) recentAlertIds.delete(oldest);
  }
  recentAlertIds.add(alertId);
}

function agentIconFor(agent) {
  if (agent === 'antigravity') return '/icons/agents/antigravity.png';
  if (agent === 'claude') return '/icons/agents/claude-code.png';
  if (agent === 'codex') return '/icons/agents/codex.png';
  return '/icons/icon-192.png';
}

function formatClockTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Completion pushes carry the original finish time (`payload.ts`). If the push service / OS held the
 * message for a while, label it with when the turn actually finished instead of pretending it just
 * happened — and mark clearly delayed deliveries so old tasks don't look like fresh completions.
 */
function buildPushPresentation(payload, now = Date.now()) {
  const kind = payload.kind || 'completed';
  const doneAt = Number(payload.ts) > 0 ? Number(payload.ts) : 0;
  let body = payload.body;
  if (kind === 'completed' && doneAt > 0) {
    const clock = formatClockTime(doneAt);
    if (clock) {
      const delayed = now - doneAt > 60_000;
      body = `${clock} 完成${delayed ? '（延迟送达）' : ''} · ${payload.body}`;
    }
  }
  return { title: payload.title, body, doneAt };
}

function swUrlBase64ToUint8Array(base64Url) {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

function swArrayBufferToBase64Url(buf) {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function clearNotificationsForSession(sessionId, clearAll = false) {
  try {
    const list = await self.registration.getNotifications();
    for (const n of list) {
      const nSid = (n.data && n.data.sessionId) || '';
      if (clearAll || (sessionId && (nSid === sessionId || n.tag === `multiagent:${sessionId}`))) {
        n.close();
      }
    }
  } catch {}
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ACTIVE_SESSION') {
    activeClientSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (activeClientSessionId) {
      event.waitUntil(clearNotificationsForSession(activeClientSessionId, false));
    }
  } else if (msg.type === 'CLEAR_NOTIFICATIONS') {
    event.waitUntil(clearNotificationsForSession(msg.sessionId || '', Boolean(msg.all)));
  } else if (msg.type === 'MARK_ALERT_SHOWN') {
    rememberAlertId(msg.alertId);
  }
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keepPaths = new Set(
        [...SHELL_URLS, ...PRECACHE_ASSETS].map((u) => new URL(u, self.location.origin).pathname)
      );
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      // Drop stale hashed bundles from previous builds that share this cache name (they used to accumulate forever).
      const cache = await caches.open(CACHE_NAME);
      const requests = await cache.keys();
      await Promise.all(
        requests
          .filter((req) => {
            const pathname = new URL(req.url).pathname;
            return pathname.startsWith('/assets/') && !keepPaths.has(pathname);
          })
          .map((req) => cache.delete(req))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // NEVER cache /api/* requests or cross-origin requests
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  // Navigation requests: network first, fall back to the cached app shell on failure OR when the
  // network is slow (slow cross-border TTFB must not leave the user staring at a blank splash).
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cached = await caches.match('/');
        const network = fetch(req);
        // Register the cache update with waitUntil() synchronously so the SW stays alive even when
        // the 3s race returns the cached shell first (previously waitUntil was called too late).
        if (event.waitUntil) {
          event.waitUntil(
            network
              .then(async (res) => {
                if (res && res.ok) {
                  const copy = res.clone();
                  const cache = await caches.open(CACHE_NAME);
                  await cache.put('/', copy);
                }
              })
              .catch(() => {})
          );
        }
        if (!cached) {
          try {
            return await network;
          } catch {
            return new Response('Offline', { status: 503 });
          }
        }
        const timeout = new Promise((resolve) => setTimeout(() => resolve(cached), 3000));
        try {
          const res = await Promise.race([network, timeout]);
          return res || cached;
        } catch {
          return cached;
        }
      })()
    );
    return;
  }

  // Static assets: stale-while-revalidate with guaranteed Response fallback and awaited cache writes
  event.respondWith(
    (async () => {
      const cached = await caches.match(req);
      const network = fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          const put = caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          if (event.waitUntil) event.waitUntil(put);
          else void put;
        }
        return res;
      });
      if (event.waitUntil) {
        event.waitUntil(network.then(() => undefined).catch(() => undefined));
      }
      if (cached) return cached;
      try {
        return await network;
      } catch {
        return new Response('', { status: 504 });
      }
    })()
  );
});

// Web Push: show a real system notification even when the PWA is backgrounded or closed.
// Tapping it opens the installed PWA straight into the session (#chat/<sessionId>) via notificationclick.
self.addEventListener('push', (event) => {
  let payload = {
    title: 'MultiAgent 通知',
    body: '桌面 Agent 状态已更新',
    tag: 'multiagent-alert',
    url: '/',
    sessionId: '',
    agent: '',
    kind: 'completed',
    ts: 0,
    alertId: '',
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      const txt = event.data.text();
      if (txt) payload.body = txt;
    }
  }
  const receivedAt = Date.now();
  const presented = buildPushPresentation(payload, receivedAt);
  const options = {
    body: presented.body,
    icon: agentIconFor(payload.agent),
    badge: '/icons/icon-192.png',
    tag: payload.tag || (payload.sessionId ? `multiagent:${payload.sessionId}` : 'multiagent-alert'),
    renotify: true,
    data: {
      url: payload.url || '/',
      sessionId: payload.sessionId || '',
      agent: payload.agent || '',
      kind: payload.kind || 'completed',
      doneAt: presented.doneAt,
      alertId: payload.alertId || '',
    },
  };
  if (presented.doneAt > 0) options.timestamp = presented.doneAt;

  // Always show a visible notification (WebKit requires it; Chrome Android too), never silently skip.
  // If the page already showed this exact alert locally via the WebSocket (bypassing a delayed FCM push),
  // replace it quietly with the same tag instead of popping a second time.
  event.waitUntil(
    (async () => {
      let displayError = '';
      try {
        let alreadyShown = Boolean(payload.alertId && recentAlertIds.has(payload.alertId));
        if (!alreadyShown && payload.alertId) {
          try {
            const existing = await self.registration.getNotifications({ tag: options.tag });
            alreadyShown = existing.some((n) => n.data && n.data.alertId === payload.alertId);
          } catch {}
        }
        if (payload.alertId) rememberAlertId(payload.alertId);
        if (alreadyShown) {
          options.renotify = false;
          options.silent = true;
        }
        await self.registration.showNotification(presented.title, options);
      } catch (err) {
        displayError = err && err.message ? String(err.message) : String(err);
      }
      const displayedAt = Date.now();
      if (!payload.alertId) return;
      try {
        await fetch('/api/push/receipt', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            alertId: payload.alertId,
            receivedAt,
            displayedAt,
            displayError,
            swVersion: CACHE_NAME,
          }),
        });
      } catch {}
    })()
  );
});

// The browser may rotate the push subscription; re-subscribe and send the new endpoint to the Worker.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keyRes = await fetch('/api/push/vapid-public-key', { credentials: 'same-origin' });
        if (!keyRes.ok) return;
        const data = await keyRes.json();
        if (!data || !data.publicKey) return;
        const appKey = swUrlBase64ToUint8Array(data.publicKey);
        const sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        });
        const p256dh = swArrayBufferToBase64Url(sub.getKey('p256dh'));
        const auth = swArrayBufferToBase64Url(sub.getKey('auth'));
        await fetch('/api/push/subscribe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh, auth } }),
        });
      } catch {}
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client) {
          if (data.sessionId) {
            client.postMessage({ type: 'OPEN_SESSION', sessionId: data.sessionId });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        let safeUrl = '/';
        try {
          const parsed = new URL(targetUrl, self.location.origin);
          if (parsed.origin === self.location.origin) {
            safeUrl = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
          }
        } catch {}
        return self.clients.openWindow(safeUrl);
      }
      return undefined;
    })
  );
});
