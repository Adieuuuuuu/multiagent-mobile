/**
 * iOS / iPadOS standalone PWA viewport helpers.
 *
 * 1) WebKit standalone viewport lie (iOS/iPadOS 26): on cold start (and while "undocked")
 *    `100dvh`, `100svh`, `window.innerHeight` and `visualViewport.height` report the screen
 *    height MINUS `env(safe-area-inset-top)`, leaving a bottom gap equal to the top safe area.
 *    In standalone mode there is no URL bar, so `100vh` / `100lvh` equal the real full-screen
 *    height (validated on iPhone 12/14/15 Pro and iPad Pro iOS 26.x in rcarmo/piclaw docs/PWA.md
 *    and WebKit bug 254868: "workaround confirmed: use vh in standalone").
 *    Keep in sync with the pre-paint bootstrap in `web/index.html`.
 *
 * 2) iPadOS 26 Liquid Glass scroll-edge blur: installed web apps get a system progressive blur
 *    drawn ~40px below the status bar over page content. Web content cannot switch it off in
 *    edge-to-edge standalone mode, so we reserve a solid top band (`--pwa-top-ramp`) so header
 *    controls sit below the blur zone. iPad standalone only — iPhone and browser tabs are untouched.
 *
 *    Ramp sizing (measured from iPad screenshots): with env(safe-area-inset-top)=32px the
 *    blur fades out ~72-75px from the screen top (white title text at 48px keeps only ~55% peak
 *    brightness, ~90% at 67px, 100% by 74px+). Header text sits ~9px inside --safe-top, so
 *    32 + 36 + 9 = 77px clears the blur while keeping the top bar as high as possible.
 */
export const PWA_TOP_RAMP_PX = 36;

export interface PwaEnvProbe {
  standalone?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

export interface AppHeightInput {
  innerHeight: number;
  visualViewportHeight: number | null;
  iosStandalone: boolean;
}

/** True only for iOS/iPadOS Home Screen web apps (`navigator.standalone` is iOS-specific). */
export function isIOSStandalone(probe: PwaEnvProbe): boolean {
  return probe.standalone === true;
}

/**
 * Any iOS/iPadOS touch device (iPhone, iPad incl. desktop-UA iPadOS, iPod) — independent of
 * standalone mode. Used to enable WebKit long-press hygiene (no text selection / callout menu).
 */
export function isIOSTouchDevice(probe: Pick<PwaEnvProbe, 'userAgent' | 'platform' | 'maxTouchPoints'>): boolean {
  if (probe.platform === 'MacIntel' && (probe.maxTouchPoints || 0) > 1) return true;
  return /iPad|iPhone|iPod/i.test(probe.userAgent || '');
}

/** iPadOS Safari reports a Macintosh UA with multi-touch; older iPad UA still contains "iPad". */
export function isIPadStandalone(probe: PwaEnvProbe): boolean {
  if (!isIOSStandalone(probe)) return false;
  if (/iPad/i.test(probe.userAgent || '')) return true;
  return probe.platform === 'MacIntel' && (probe.maxTouchPoints || 0) > 1;
}

/**
 * Value for the `--app-height` custom property.
 * - Keyboard open (`innerHeight - visualViewport.height > 120`): shrink to the visual viewport.
 * - iOS/iPadOS standalone: `100vh` (the only unit that reports the true full screen height).
 * - Otherwise (Safari tab / Android / desktop): pixel `innerHeight` as before.
 * Returns null when the measurement is unusable (< 200px).
 */
export function resolveAppHeight({
  innerHeight,
  visualViewportHeight,
  iosStandalone,
}: AppHeightInput): string | null {
  const innerH = Math.round(innerHeight);
  const vvH = visualViewportHeight === null ? innerH : Math.round(visualViewportHeight);
  const keyboardOpen = visualViewportHeight !== null && innerH - vvH > 120;
  if (keyboardOpen) return vvH > 200 ? `${vvH}px` : null;
  if (iosStandalone) return '100vh';
  return innerH > 200 ? `${innerH}px` : null;
}

/**
 * Measured app-shell height in px for overlay clamping (menus/popovers). `window.innerHeight`
 * lies on iPadOS 26 standalone and ignores the keyboard-open shrink applied to the shell.
 */
export function getAppViewportHeight(): number {
  if (typeof document !== 'undefined') {
    const rect = document.querySelector('.app-shell')?.getBoundingClientRect();
    if (rect && rect.height > 0) return Math.round(rect.height);
  }
  return typeof window !== 'undefined' ? window.innerHeight : 0;
}
