import { useCallback, useEffect, useLayoutEffect } from 'react';

/** Max composer textarea height before it scrolls (keep in sync with `.composer-textarea` max-height). */
export const COMPOSER_TEXTAREA_MAX_HEIGHT_PX = 148;
const COMPOSER_TEXTAREA_MIN_HEIGHT_PX = 24;
const COMPOSER_TEXTAREA_MOUNT_KEY = '__composer-textarea__';

let fieldSizingSupport: boolean | null = null;

/** CSS `field-sizing: content` (Chrome 123+ / Safari 26.2+): the browser grows the textarea from its DOM value. */
export function supportsFieldSizingContent(): boolean {
  if (fieldSizingSupport !== null) return fieldSizingSupport;
  try {
    fieldSizingSupport =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('field-sizing', 'content');
  } catch {
    fieldSizingSupport = false;
  }
  return fieldSizingSupport;
}

/**
 * Size a composer textarea from its live DOM value.
 * - With `field-sizing: content`, CSS owns the height; drop any stale inline height/overflow so it applies.
 * - Otherwise reset `height` so it can also shrink, measure `scrollHeight`, cap at 148px and switch to
 *   internal scrolling once the content overflows.
 */
export function resizeComposerTextarea(el: HTMLTextAreaElement | null | undefined): void {
  if (!el) return;
  if (supportsFieldSizingContent()) {
    if (el.style.height) el.style.height = '';
    if (el.style.overflowY) el.style.overflowY = '';
    return;
  }
  el.style.height = 'auto';
  const contentHeight = el.scrollHeight;
  const nextHeight = Math.min(
    COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    Math.max(COMPOSER_TEXTAREA_MIN_HEIGHT_PX, contentHeight)
  );
  el.style.height = `${nextHeight}px`;
  el.style.overflowY = contentHeight > COMPOSER_TEXTAREA_MAX_HEIGHT_PX ? 'auto' : 'hidden';
}

/**
 * Keep a controlled composer textarea auto-grown (ChatView + NewChatView).
 *
 * `mountKey` must change whenever the textarea node can (re)mount. ChatView only renders its composer
 * after session detail arrives, so it passes `detail ? 'ready' : 'loading'`: without that, a long draft
 * restored while detail was still loading left the fresh textarea at its one-row default — wrapped text
 * clipped, no scroll — until the next keystroke/newline.
 *
 * Native input/composition listeners on the node also resize directly from the DOM value, so text
 * inserted by an IME / voice input that did not round-trip through React state still expands at once.
 */
export function useComposerAutoSize(
  ref: { current: HTMLTextAreaElement | null },
  value: string,
  mountKey?: string | number | boolean | null
): void {
  const resize = useCallback(() => resizeComposerTextarea(ref.current), [ref]);
  const key = mountKey === undefined ? COMPOSER_TEXTAREA_MOUNT_KEY : mountKey;

  useLayoutEffect(() => {
    resize();
  }, [value, key, resize]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onNativeValue = () => resize();
    el.addEventListener('input', onNativeValue);
    el.addEventListener('change', onNativeValue);
    el.addEventListener('compositionupdate', onNativeValue);
    el.addEventListener('compositionend', onNativeValue);
    const onViewportChange = () => resize();
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', onViewportChange);
    // One post-layout pass for fonts/webview layout settling right after mount.
    const raf = requestAnimationFrame(resize);
    return () => {
      el.removeEventListener('input', onNativeValue);
      el.removeEventListener('change', onNativeValue);
      el.removeEventListener('compositionupdate', onNativeValue);
      el.removeEventListener('compositionend', onNativeValue);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      vv?.removeEventListener('resize', onViewportChange);
      cancelAnimationFrame(raf);
    };
  }, [key, resize]);
}
