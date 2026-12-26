import { useEffect, useRef, useState } from 'react';
import { isMediaUrlLoaded, markMediaUrlLoaded, requestThumbLoadSlot } from '../media-loader';

interface MediaThumbImgProps {
  src: string;
  alt: string;
  className?: string;
  referrerPolicy?: React.HTMLAttributeReferrerPolicy;
  eager?: boolean;
}

/**
 * Viewport-aware, concurrency-queued thumbnail image:
 * - Always renders an `<img>` element (preserving DOM/CSS selectors) with `src` withheld until the tile
 *   enters the viewport margin AND receives one of the 4 active thumbnail slots (prevents 45-image
 *   horizontal strips from firing an HTTP/2 / Safari request storm on iPad).
 * - Tracks `grantedForSrc` so an in-place `src` swap can never accidentally fire an unqueued fetch on
 *   the render commit before effects run.
 * - Already-loaded URLs and inline `data:` URLs bypass the queue at 0ms and hit browser HTTP cache.
 */
export function MediaThumbImg({ src, alt, className, referrerPolicy, eager = false }: MediaThumbImgProps) {
  const alreadyLoaded = isMediaUrlLoaded(src);
  const [inViewForSrc, setInViewForSrc] = useState<string | null>(alreadyLoaded || eager ? src : null);
  const [grantedForSrc, setGrantedForSrc] = useState<string | null>(alreadyLoaded ? src : null);
  const [loadedForSrc, setLoadedForSrc] = useState<string | null>(alreadyLoaded ? src : null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const releaseSlotRef = useRef<(() => void) | null>(null);

  const inView = alreadyLoaded || eager || inViewForSrc === src;
  const granted = alreadyLoaded || grantedForSrc === src;
  const loaded = alreadyLoaded || loadedForSrc === src;

  useEffect(() => {
    if (inView) return;
    const el = imgRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInViewForSrc(src);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInViewForSrc(src);
          obs.disconnect();
        }
      },
      { rootMargin: '160px 200px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [inView, src]);

  // Acquire one concurrency slot once in view and HOLD it until onLoad / onError / unmount.
  useEffect(() => {
    if (!inView || !src) return;
    if (isMediaUrlLoaded(src)) {
      setGrantedForSrc(src);
      setLoadedForSrc(src);
      return;
    }
    let active = true;
    const targetSrc = src;
    const release = requestThumbLoadSlot(targetSrc, () => {
      if (active) setGrantedForSrc(targetSrc);
    });
    releaseSlotRef.current = release;
    return () => {
      active = false;
      release();
      if (releaseSlotRef.current === release) releaseSlotRef.current = null;
    };
  }, [inView, src]);

  const finishSlot = (ok: boolean) => {
    if (ok) markMediaUrlLoaded(src);
    setLoadedForSrc(src);
    const rel = releaseSlotRef.current;
    releaseSlotRef.current = null;
    rel?.();
  };

  return (
    <img
      ref={imgRef}
      src={granted ? src : undefined}
      alt={granted ? alt : ''}
      referrerPolicy={referrerPolicy}
      decoding="async"
      className={`media-thumb-img ${loaded ? 'is-loaded' : 'is-loading'}${className ? ` ${className}` : ''}`}
      onLoad={() => {
        if (granted) finishSlot(true);
      }}
      onError={() => {
        if (granted) finishSlot(false);
      }}
    />
  );
}
