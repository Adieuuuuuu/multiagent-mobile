import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { isAppBusy } from './api';
import './styles/tokens.css';
import './styles/app.css';

// Register PWA Service Worker immediately on DOMContentLoaded (per global PWA rules)
if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  // A newly deployed SW calls skipWaiting()+clients.claim(); reload once so the open tab runs the new
  // bundle instead of stale JS against a new cache. Skip on first install (no previous controller),
  // and defer while a send/edit/answer/upload request is in flight so a deploy can't cut it off mid-request.
  let reloading = false;
  let reloadAttempts = 0;
  const reloadWhenIdle = () => {
    if (!hadController || reloading) return;
    // Never reload a visible page: after a deploy the freshly activated SW claims control right after
    // launch, and reloading here caused a visible second loading cycle ~0.x s after the session list had
    // already appeared. Navigation is network-first with content-hashed assets, so a fresh launch already
    // runs the latest bundle; the new SW simply takes over on the next launch (or silently if hidden).
    if (document.visibilityState !== 'hidden') return;
    if (isAppBusy() && reloadAttempts < 60) {
      reloadAttempts++;
      setTimeout(reloadWhenIdle, 1000);
      return;
    }
    reloading = true;
    window.location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', reloadWhenIdle);
  const register = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  };
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', register, { once: true });
  } else {
    register();
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
