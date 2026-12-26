import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface HorizontalMediaStripProps {
  className?: string;
  stripClassName?: string;
  wrapperClassName?: string;
  testId?: string;
  /** Number of items in the strip; re-measures overflow whenever attachments are added/removed. */
  itemCount?: number;
  children: ReactNode;
}

/**
 * Shared horizontal media strip (used across composer attachments, user message media,
 * assistant/tool output images, Turn Activity step images, and Codex viewed-image strips).
 * Renders a subtle monochrome scroll indicator track + proportional thumb underneath ONLY
 * when the row overflows horizontally (`scrollWidth > clientWidth + 2`).
 */
export function HorizontalMediaStrip({
  className,
  stripClassName,
  wrapperClassName = '',
  testId,
  itemCount = 0,
  children,
}: HorizontalMediaStripProps) {
  const effectiveClassName = stripClassName || className || 'composer-attachments-strip';
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollable, setScrollable] = useState(false);

  const syncIndicator = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sw = el.scrollWidth;
    const cw = el.clientWidth;
    const isScrollable = cw > 0 && sw > cw + 1;
    setScrollable((prev) => (prev === isScrollable ? prev : isScrollable));
    if (!isScrollable) return;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!track || !thumb) return;
    const trackW = track.clientWidth;
    if (trackW <= 0) return;
    const ratio = Math.min(1, cw / sw);
    const thumbW = Math.min(trackW, Math.max(24, Math.round(trackW * ratio)));
    const maxScroll = Math.max(1, sw - cw);
    const progress = Math.max(0, Math.min(1, Math.abs(el.scrollLeft) / maxScroll));
    const travel = Math.max(0, trackW - thumbW);
    thumb.style.width = `${thumbW}px`;
    thumb.style.transform = `translate3d(${(progress * travel).toFixed(2)}px, 0, 0)`;
  }, []);

  const scheduleSync = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      syncIndicator();
    });
  }, [syncIndicator]);

  useLayoutEffect(() => {
    syncIndicator();
    const id = window.requestAnimationFrame(syncIndicator);
    const el = scrollRef.current;
    let ro: ResizeObserver | null = null;
    let mo: MutationObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(el);
    }
    if (el && typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(scheduleSync);
      mo.observe(el, { childList: true });
    }
    window.addEventListener('resize', scheduleSync, { passive: true });
    return () => {
      window.cancelAnimationFrame(id);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [itemCount, scheduleSync, syncIndicator]);

  useLayoutEffect(() => {
    if (scrollable) syncIndicator();
  }, [scrollable, syncIndicator]);

  return (
    <div className={`media-strip-wrap${wrapperClassName ? ` ${wrapperClassName}` : ''}`}>
      <div
        ref={scrollRef}
        className={effectiveClassName}
        data-testid={testId}
        onScroll={scheduleSync}
        onLoadCapture={scheduleSync}
      >
        {children}
      </div>
      {scrollable && (
        <div className="media-strip-progress" ref={trackRef} aria-hidden="true" data-testid="media-strip-progress">
          <div className="media-strip-progress-thumb" ref={thumbRef} />
        </div>
      )}
    </div>
  );
}
