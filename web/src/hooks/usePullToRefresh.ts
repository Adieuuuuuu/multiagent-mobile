import { useEffect, useRef, useState, type RefObject } from 'react';

const TRIGGER_THRESHOLD = 30;
const MAX_PULL = 104;
const RESISTANCE = 0.65;
const SLOP_PX = 6;
const REFRESH_HOLD = 46;
const MIN_REFRESH_VISIBLE_MS = 420;
const COLLAPSE_DURATION_MS = 340;
const EDGE_GUARD_PX = 20;

export interface PullToRefreshState {
  /** Gesture-driven indicator/offset active (dragging, holding while refreshing, or snapping back). */
  active: boolean;
  dragging: boolean;
  readyToRelease: boolean;
}

export interface PullToRefreshOptions {
  rootRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  refreshing: boolean;
  enabled: boolean;
  onRefresh: () => void;
}

/**
 * Native-feeling whole-page touch pull-to-refresh.
 *
 * Visual updates are written straight to CSS custom properties on the root element
 * (`--ptr-offset`, `--ptr-progress`, `--ptr-opacity`, `--ptr-scale`, `data-ptr-dragging`)
 * via requestAnimationFrame so dragging never re-renders a long session list.
 * The touch listeners are attached natively with `{ passive: false }` so a downward drag
 * at scrollTop=0 can preventDefault() and never let the list scroll while the spinner is
 * being pulled out or retracted.
 */
export function usePullToRefresh({
  rootRef,
  scrollRef,
  refreshing,
  enabled,
  onRefresh,
}: PullToRefreshOptions): PullToRefreshState {
  const [dragging, setDragging] = useState(false);
  const [active, setActive] = useState(false);
  const [readyToRelease, setReadyToRelease] = useState(false);

  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const phaseRef = useRef<'idle' | 'pulling' | 'refreshing' | 'releasing'>('idle');
  const offsetRef = useRef(0);
  const rafRef = useRef(0);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggeredAtRef = useRef(0);
  const wasRefreshingRef = useRef(false);
  const readyRef = useRef(false);

  const writeVisual = () => {
    const root = rootRef.current;
    if (!root) return;
    const offset = offsetRef.current;
    const progress = Math.max(0, Math.min(1, offset / TRIGGER_THRESHOLD));
    const opacity = offset <= 0 ? 0 : Math.max(0, Math.min(1, offset / 14));
    const scale = 0.72 + 0.28 * progress;
    root.style.setProperty('--ptr-offset', `${offset.toFixed(2)}px`);
    root.style.setProperty('--ptr-progress', progress.toFixed(3));
    root.style.setProperty('--ptr-opacity', opacity.toFixed(3));
    root.style.setProperty('--ptr-scale', scale.toFixed(3));
  };

  const scheduleVisual = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      writeVisual();
    });
  };

  const setOffset = (next: number) => {
    offsetRef.current = Math.max(0, Math.min(MAX_PULL, next));
    scheduleVisual();
  };

  const setReady = (next: boolean) => {
    if (readyRef.current === next) return;
    readyRef.current = next;
    setReadyToRelease(next);
  };

  const clearTimers = () => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const collapseToIdle = () => {
    phaseRef.current = 'releasing';
    setActive(true);
    if (rootRef.current) rootRef.current.dataset.ptrDragging = 'false';
    setDragging(false);
    setOffset(0);
    setReady(false);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      if (phaseRef.current === 'releasing') {
        phaseRef.current = 'idle';
        setActive(false);
        triggeredAtRef.current = 0;
      }
    }, COLLAPSE_DURATION_MS);
  };

  useEffect(() => {
    clearTimers();
    if (refreshing) {
      wasRefreshingRef.current = true;
      if (triggeredAtRef.current > 0) {
        phaseRef.current = 'refreshing';
        setActive(true);
        if (rootRef.current) rootRef.current.dataset.ptrDragging = 'false';
        setDragging(false);
        setOffset(Math.max(offsetRef.current, REFRESH_HOLD));
        setReady(false);
      }
    } else if (wasRefreshingRef.current) {
      wasRefreshingRef.current = false;
      if (triggeredAtRef.current > 0) {
        const elapsed = Date.now() - triggeredAtRef.current;
        const wait = Math.max(0, MIN_REFRESH_VISIBLE_MS - elapsed);
        collapseTimerRef.current = setTimeout(() => {
          collapseTimerRef.current = null;
          collapseToIdle();
        }, wait);
      }
    }
    return () => {
      if (collapseTimerRef.current) {
        clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshing]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.style.setProperty('--ptr-offset', '0px');
    root.style.setProperty('--ptr-progress', '0');
    root.style.setProperty('--ptr-opacity', '0');
    root.style.setProperty('--ptr-scale', '0.72');

    if (!enabled) {
      if (phaseRef.current === 'pulling') {
        phaseRef.current = 'idle';
        setActive(false);
        setDragging(false);
        setReady(false);
      }
      return;
    }

    let startX = 0;
    let startY = 0;
    let tracking = false;
    let engaged = false;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        // A second finger while pulling must not leave the spinner/offset stuck active.
        if (tracking && engaged) {
          engaged = false;
          root.dataset.ptrDragging = 'false';
          setDragging(false);
          collapseToIdle();
        }
        tracking = false;
        return;
      }
      if (refreshingRef.current || triggeredAtRef.current > 0) {
        tracking = false;
        return;
      }
      const scroll = scrollRef.current;
      if (!scroll || scroll.scrollTop > 0.5) {
        tracking = false;
        return;
      }
      const touch = e.touches[0];
      if (touch.clientX < EDGE_GUARD_PX || touch.clientX > window.innerWidth - EDGE_GUARD_PX) {
        tracking = false;
        return;
      }
      // A brand-new downward gesture takes over any in-flight snap-back animation.
      if (phaseRef.current === 'releasing') {
        clearTimers();
        phaseRef.current = 'idle';
        offsetRef.current = 0;
        writeVisual();
        setActive(false);
      }
      startX = touch.clientX;
      startY = touch.clientY;
      tracking = true;
      engaged = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const scroll = scrollRef.current;
      if (!scroll) {
        tracking = false;
        return;
      }
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!engaged) {
        if (Math.abs(dx) > Math.abs(dy) * 1.1 && Math.abs(dx) > SLOP_PX) {
          tracking = false;
          return;
        }
        if (dy < -4) {
          // Upward drag = normal list scrolling; never hijack it.
          tracking = false;
          return;
        }
        if (dy <= SLOP_PX) return;
        if (scroll.scrollTop > 0.5) {
          tracking = false;
          return;
        }
        engaged = true;
        phaseRef.current = 'pulling';
        root.dataset.ptrDragging = 'true';
        setActive(true);
        setDragging(true);
      }

      // Keep the gesture captured from here to touchend: pushing the finger back up
      // retracts the spinner smoothly instead of scrolling the list underneath.
      if (e.cancelable) e.preventDefault();
      const raw = Math.max(0, dy - SLOP_PX);
      const next = Math.min(MAX_PULL, raw * RESISTANCE);
      setOffset(next);
      setReady(next >= TRIGGER_THRESHOLD);
    };

    const onTouchEnd = () => {
      if (!tracking) return;
      tracking = false;
      if (!engaged) return;
      engaged = false;
      const dist = offsetRef.current;
      root.dataset.ptrDragging = 'false';
      setDragging(false);
      if (dist >= TRIGGER_THRESHOLD) {
        triggeredAtRef.current = Date.now();
        phaseRef.current = 'refreshing';
        setOffset(REFRESH_HOLD);
        setReady(false);
        onRefreshRef.current();
        // Safety net: if the caller never flips `refreshing` (e.g. handler bailed early), still collapse.
        collapseTimerRef.current = setTimeout(() => {
          collapseTimerRef.current = null;
          if (triggeredAtRef.current > 0 && !refreshingRef.current && phaseRef.current === 'refreshing') {
            collapseToIdle();
          }
        }, 1800);
      } else {
        collapseToIdle();
      }
    };

    const onTouchCancel = () => {
      if (!tracking) return;
      tracking = false;
      if (!engaged) return;
      engaged = false;
      root.dataset.ptrDragging = 'false';
      setDragging(false);
      // Cancel during pull or while the spinner is held refreshing: collapse cleanly in both cases.
      if (phaseRef.current === 'pulling' || phaseRef.current === 'refreshing') collapseToIdle();
    };

    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchmove', onTouchMove, { passive: false });
    root.addEventListener('touchend', onTouchEnd, { passive: true });
    root.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchmove', onTouchMove);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', onTouchCancel);
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, scrollRef, rootRef]);

  useEffect(() => {
    return () => {
      clearTimers();
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, []);

  return { active, dragging, readyToRelease };
}
