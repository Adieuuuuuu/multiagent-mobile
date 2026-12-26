import { useEffect, useState } from 'react';

/**
 * Width breakpoint (CSS px) for the two-pane wide layout.
 * iPad landscape (1390px) + desktop browsers (>=1024px) get sidebar + pane; iPad portrait (970px)
 * and phones keep the single-pane list → chat flow. Width-based, not OS-based: the same code runs
 * on desktop web and iPad landscape.
 */
export const WIDE_LAYOUT_MIN_WIDTH = 1024;

export const SIDEBAR_WIDTH_DEFAULT = 320;
export const SIDEBAR_WIDTH_MIN = 240;
export const SIDEBAR_WIDTH_MAX = 480;
export const SIDEBAR_WIDTH_KEY_STEP = 16;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'agm_sidebar_width_v1';

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

export function readStoredSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw != null && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n)) return clampSidebarWidth(n);
    }
  } catch {
    // ignore storage errors (private mode / disabled storage)
  }
  return SIDEBAR_WIDTH_DEFAULT;
}

export function writeStoredSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // ignore storage errors
  }
}

/** True while the viewport is wide enough for the two-pane sidebar layout (reactive to resize/rotation). */
export function useWideLayout(): boolean {
  const [wide, setWide] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(`(min-width: ${WIDE_LAYOUT_MIN_WIDTH}px)`).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(`(min-width: ${WIDE_LAYOUT_MIN_WIDTH}px)`);
    const onChange = () => setWide(mq.matches);
    onChange();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    // Older Safari (< 14) fallback.
    mq.addListener?.(onChange);
    return () => mq.removeListener?.(onChange);
  }, []);

  return wide;
}
