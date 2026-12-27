const CACHE_NAME = 'multiagent-mobile-v62';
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

// Browser/Web Push system notifications are disabled: alerts are shown only as the in-app
// clickable capsule. Any lingering push (e.g. queued before the client unsubscribed) is swallowed
// and the subscription is dropped so future pushes stop; rotated subscriptions are never re-created.
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const sub = await self.registration.pushManager?.getSubscription?.();
        if (sub) await sub.unsubscribe();
      } catch {}
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        await event.subscription?.unsubscribe?.();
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
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
