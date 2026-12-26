/**
 * iOS / iPadOS standalone PWA viewport helpers.
 *
 * 1) WebKit standalone viewport behavior (iOS/iPadOS 26):
 *    - Translucent status bar (`black-translucent`, WebView starts at y=0 behind the status bar):
 *      `env(safe-area-inset-top)` > 0, while `100dvh`/`window.innerHeight`/`visualViewport.height`
 *      under-report by `safeAreaInsetTop` on cold start (leaving a bottom gap). Using `100vh`
 *      recovers the true full-screen height (WebKit bug 254868).
 *    - Opaque status bar (`black` / `default`, WebView starts below the status bar):
 *      `env(safe-area-inset-top)` === 0 and `window.innerHeight` IS the true visible WebView
 *      height (`screenHeight - statusBarHeight`), whereas `100vh` still equals the full physical
 *      screen height — using `100vh` pushes the bottom of the app off-screen by the status bar
 *      height (~32px on iPad, clipping the composer). Therefore `100vh` must ONLY be used when
 *      `safeAreaInsetTop > 0`; opaque installs use `window.innerHeight`.
 *    Keep in sync with the pre-paint bootstrap in `web/index.html`.
 *
 * 2) iPadOS 26 Liquid Glass scroll-edge blur: translucent edge-to-edge standalone web apps
 *    (`safeAreaInsetTop > 0`) get a system progressive blur drawn ~40px below the status bar over
 *    page content, so we reserve a solid top band (`--pwa-top-ramp`) to keep header controls below
 *    the blur zone. Opaque status bar installs (`safeAreaInsetTop === 0`) start below the status
 *    bar with zero blur and do not need the extra top ramp.
 *
 *    Ramp sizing (measured from translucent iPad screenshots): with env(safe-area-inset-top)=32px
 *    the blur fades out ~72-75px from the screen top (white title text at 48px keeps only ~55% peak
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
  /** Measured CSS `env(safe-area-inset-top)` in px (0 when WebView sits below an opaque status bar). */
  safeAreaInsetTop?: number;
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
 * Reserve the 36px iPad top blur ramp only when the standalone WebView extends behind a translucent
 * status bar (`safeAreaInsetTop > 0`). Opaque status bar installs already sit clear of the blur.
 */
export function shouldReserveIPadTopRamp(probe: PwaEnvProbe, safeAreaInsetTop: number): boolean {
  return isIPadStandalone(probe) && safeAreaInsetTop > 0;
}

/** Create a zero-size hidden probe element for measuring `env(safe-area-inset-top)` without layout churn. */
export function createSafeAreaTopProbe(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.documentElement) return null;
  const el = document.createElement('div');
  el.style.cssText =
    'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top, 0px);';
  document.documentElement.appendChild(el);
  return el;
}

/** Measure resolved CSS `env(safe-area-inset-top)` in px (0 when below an opaque status bar or on desktop). */
export function measureSafeAreaInsetTop(probeEl?: HTMLElement | null): number {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement) return 0;
  const ownsProbe = !probeEl;
  const el = probeEl || createSafeAreaTopProbe();
  if (!el) return 0;
  try {
    const px = parseFloat(window.getComputedStyle(el).paddingTop);
    return Number.isFinite(px) && px > 0 ? Math.round(px) : 0;
  } catch {
    return 0;
  } finally {
    if (ownsProbe) el.remove();
  }
}

/**
 * Value for the `--app-height` custom property.
 * - Keyboard open (`innerHeight - visualViewport.height > 120`): shrink to the visual viewport.
 * - Translucent iOS/iPadOS standalone (`safeAreaInsetTop > 0`): `100vh` (compensates for WebKit bug 254868).
 * - Opaque iOS/iPadOS standalone (`safeAreaInsetTop === 0`) and browser tabs / Android / desktop:
 *   pixel `innerHeight` (avoids 100vh overflowing past the bottom edge below an opaque status bar).
 * Returns null when the measurement is unusable (< 200px).
 */
export function resolveAppHeight({
  innerHeight,
  visualViewportHeight,
  iosStandalone,
  safeAreaInsetTop = 0,
}: AppHeightInput): string | null {
  const innerH = Math.round(innerHeight);
  const vvH = visualViewportHeight === null ? innerH : Math.round(visualViewportHeight);
  const keyboardOpen = visualViewportHeight !== null && innerH - vvH > 120;
  if (keyboardOpen) return vvH > 200 ? `${vvH}px` : null;
  if (iosStandalone && safeAreaInsetTop > 0) return '100vh';
  return innerH > 200 ? `${innerH}px` : null;
}

/**
 * Measured app-shell height in px for overlay clamping (menus/popovers). `window.innerHeight`
 * lies on translucent iPadOS 26 standalone and ignores the keyboard-open shrink applied to the shell.
 */
export function getAppViewportHeight(): number {
  if (typeof document !== 'undefined') {
    const rect = document.querySelector('.app-shell')?.getBoundingClientRect();
    if (rect && rect.height > 0) return Math.round(rect.height);
  }
  return typeof window !== 'undefined' ? window.innerHeight : 0;
}
