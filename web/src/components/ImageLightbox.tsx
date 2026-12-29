import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes } from '@shared/format';
import { usePresence } from '../hooks/usePresence';
import {
  clampNumber,
  clampOffset,
  computeContainedSize,
  computePinchTransform,
  IDENTITY_TRANSFORM,
  isDoubleTap,
  isZoomedTransform,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  settleTransform,
  TAP_MAX_DURATION_MS,
  TAP_MAX_MOVE_PX,
  toggleDoubleTapZoom,
  zoomAtPoint,
  ZOOMED_EPSILON,
  type StageGeometry,
  type TapRecord,
  type ZoomTransform,
} from '../lightbox-zoom';
import {
  acquireForegroundMediaSlot,
  isMediaUrlLoaded,
  markMediaUrlLoaded,
  prefetchImageUrl,
} from '../media-loader';
import { IconBack, IconChevron, IconDownload, IconShare } from './BrandIcons';

export interface LightboxImage {
  dataUrl: string;
  thumbUrl?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

interface ImageLightboxProps {
  image: LightboxImage | null;
  gallery?: LightboxImage[];
  initialIndex?: number;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

type TouchGestureState =
  | { kind: 'none' }
  | {
      kind: 'single';
      startX: number;
      startY: number;
      startTime: number;
      startTx: number;
      startTy: number;
      moved: boolean;
      panning: boolean;
      hadMultiTouch: boolean;
      startedOnImage: boolean;
    }
  | {
      kind: 'pinch';
      startDist: number;
      startMidX: number;
      startMidY: number;
      startTransform: ZoomTransform;
    };

const SAFE_IMAGE_SRC_RE =
  /^(?:data:image\/(png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+|\/api\/media\/m_[0-9a-f]{12,24}(?:\?thumb=1)?|https:\/\/[^\s"'<>]+)$/i;

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, a'));
}

function isLightboxImageTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('img.lightbox-img, img.lightbox-thumb-preview'));
}

export function ImageLightbox(props: ImageLightboxProps) {
  const { image, gallery, initialIndex = 0 } = props;
  const { mounted, closing } = usePresence(Boolean(image), 190);
  const lastRef = useRef<{ image: LightboxImage; gallery?: LightboxImage[]; initialIndex: number } | null>(null);
  if (image) lastRef.current = { image, gallery, initialIndex };
  if (!mounted || !lastRef.current) return null;
  const snapshot = lastRef.current;
  return (
    <LightboxContent
      image={image || snapshot.image}
      gallery={image ? gallery : snapshot.gallery}
      initialIndex={image ? initialIndex : snapshot.initialIndex}
      onClose={props.onClose}
      onNotify={props.onNotify}
      closing={closing}
    />
  );
}

function LightboxContent({
  image,
  gallery,
  initialIndex = 0,
  onClose,
  onNotify,
  closing,
}: ImageLightboxProps & { closing: boolean }) {
  const validGallery = (gallery || []).filter((g) => SAFE_IMAGE_SRC_RE.test(g.dataUrl));
  const useGallery = validGallery.length > 0 && Boolean(image);
  const [activeIdx, setActiveIdx] = useState(initialIndex);
  const [transform, setTransform] = useState<ZoomTransform>(() => ({ ...IDENTITY_TRANSFORM }));
  const [animating, setAnimating] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const transformRef = useRef<ZoomTransform>({ ...IDENTITY_TRANSFORM });
  const gestureRef = useRef<TouchGestureState>({ kind: 'none' });
  const lastTapRef = useRef<TapRecord | null>(null);
  const lastTouchEndMsRef = useRef(0);
  const mouseDragRef = useRef<{ startX: number; startY: number; startTx: number; startTy: number } | null>(null);
  const mouseDownRef = useRef<{ x: number; y: number; onImage: boolean } | null>(null);
  // Consumers pass inline arrows; keep the latest callback without re-binding native gesture listeners.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Ignore repeat close requests while the fade-out animation is still on screen (backdrop keeps
  // swallowing pointer events during that window so a second tap never leaks to the UI underneath).
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    onCloseRef.current();
  }, []);

  const applyTransform = useCallback((next: ZoomTransform, withAnimation: boolean) => {
    transformRef.current = next;
    setAnimating(withAnimation);
    setTransform(next);
  }, []);

  const resetTransform = useCallback(() => {
    gestureRef.current = { kind: 'none' };
    lastTapRef.current = null;
    mouseDragRef.current = null;
    setDragging(false);
    applyTransform({ ...IDENTITY_TRANSFORM }, false);
  }, [applyTransform]);

  const getGeometry = useCallback((): StageGeometry => {
    const stageEl = stageRef.current;
    const imgEl = imgRef.current;
    const stageRect = stageEl?.getBoundingClientRect();
    const stageWidth = stageRect?.width || window.innerWidth || 1;
    const stageHeight = stageRect?.height || window.innerHeight || 1;
    const stageCenterX = stageRect ? stageRect.left + stageRect.width / 2 : stageWidth / 2;
    const stageCenterY = stageRect ? stageRect.top + stageRect.height / 2 : stageHeight / 2;
    const rawW = imgEl?.offsetWidth || stageWidth;
    const rawH = imgEl?.offsetHeight || stageHeight;
    const contained = computeContainedSize(rawW, rawH, imgEl?.naturalWidth || 0, imgEl?.naturalHeight || 0);
    return {
      stageWidth,
      stageHeight,
      stageCenterX,
      stageCenterY,
      baseWidth: contained.width || rawW,
      baseHeight: contained.height || rawH,
    };
  }, []);

  useEffect(() => {
    setActiveIdx(Math.max(0, Math.min(initialIndex, Math.max(0, validGallery.length - 1))));
    resetTransform();
  }, [initialIndex, image?.dataUrl, validGallery.length, resetTransform]);

  const currentImage = useGallery ? validGallery[activeIdx] || validGallery[0] : image;
  const safeDataUrl = currentImage && SAFE_IMAGE_SRC_RE.test(currentImage.dataUrl) ? currentImage.dataUrl : null;
  // Only show the thumbnail placeholder when it is ALREADY in browser cache (0ms hit); never fire an extra
  // ?thumb=1 network request that would compete with the high-priority full-res image fetch.
  const safeThumbUrl =
    currentImage?.thumbUrl &&
    currentImage.thumbUrl !== safeDataUrl &&
    SAFE_IMAGE_SRC_RE.test(currentImage.thumbUrl) &&
    isMediaUrlLoaded(currentImage.thumbUrl)
      ? currentImage.thumbUrl
      : null;
  const totalCount = useGallery ? validGallery.length : 1;

  const canPrev = useGallery && activeIdx > 0;
  const canNext = useGallery && activeIdx < validGallery.length - 1;
  const zoomed = isZoomedTransform(transform);

  const galleryNavRef = useRef({ useGallery, canPrev, canNext, galleryLen: validGallery.length });
  galleryNavRef.current = { useGallery, canPrev, canNext, galleryLen: validGallery.length };

  useEffect(() => {
    resetTransform();
    const cachedAlready =
      Boolean(safeDataUrl && isMediaUrlLoaded(safeDataUrl)) ||
      Boolean(imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0 && imgRef.current.getAttribute('src') === safeDataUrl);
    setImgLoaded(cachedAlready);
  }, [safeDataUrl, resetTransform]);

  // Pause background chat thumbnail fetches while full-res lightbox image is downloading so the clicked
  // image gets 100% network + bridge priority on iPad/mobile.
  useEffect(() => {
    if (!safeDataUrl || imgLoaded) return;
    return acquireForegroundMediaSlot();
  }, [safeDataUrl, imgLoaded]);

  // Once the active full-res image finishes loading, quietly prefetch the immediate next/prev gallery images.
  useEffect(() => {
    if (!imgLoaded || !useGallery) return;
    if (activeIdx + 1 < validGallery.length) prefetchImageUrl(validGallery[activeIdx + 1].dataUrl);
    if (activeIdx - 1 >= 0) prefetchImageUrl(validGallery[activeIdx - 1].dataUrl);
  }, [imgLoaded, useGallery, activeIdx, validGallery]);

  // Re-clamp pan bounds when the viewport resizes or rotates while zoomed.
  useEffect(() => {
    if (!safeDataUrl) return;
    const onResize = () => {
      if (!isZoomedTransform(transformRef.current)) return;
      applyTransform(settleTransform(transformRef.current, getGeometry()), false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [safeDataUrl, applyTransform, getGeometry]);

  // Native non-passive touch / WebKit gesture / wheel listeners on the stage:
  // - Single tap on the image: intentionally no-op (no zoom, no close).
  // - Single tap on the blank stage around the image: closes the lightbox.
  // - Double tap on the image: toggle zoom (2.5x around tap point <-> 1x).
  // - Two-finger pinch: continuous scale & pan around finger midpoint, snapping cleanly on release.
  // - Single-finger drag: pan when zoomed, prev/next gallery swipe when unzoomed.
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || !safeDataUrl) return;

    const startPinchFromTouches = (touches: TouchList) => {
      const t0 = touches[0];
      const t1 = touches[1];
      const startDist = Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      gestureRef.current = {
        kind: 'pinch',
        startDist,
        startMidX: (t0.clientX + t1.clientX) / 2,
        startMidY: (t0.clientY + t1.clientY) / 2,
        startTransform: { ...transformRef.current },
      };
      lastTapRef.current = null;
      setAnimating(false);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (closingRef.current || isInteractiveTarget(e.target)) return;
      if (e.touches.length >= 2) {
        e.preventDefault();
        startPinchFromTouches(e.touches);
        return;
      }
      if (e.touches.length === 1) {
        const t = e.touches[0];
        const cur = transformRef.current;
        setAnimating(false);
        gestureRef.current = {
          kind: 'single',
          startX: t.clientX,
          startY: t.clientY,
          startTime: Date.now(),
          startTx: cur.tx,
          startTy: cur.ty,
          moved: false,
          panning: isZoomedTransform(cur),
          hadMultiTouch: false,
          startedOnImage: isLightboxImageTarget(e.target),
        };
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (closingRef.current) return;
      const g = gestureRef.current;
      if (g.kind === 'none') return;

      if (e.touches.length >= 2) {
        e.preventDefault();
        if (g.kind !== 'pinch') {
          startPinchFromTouches(e.touches);
          return;
        }
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const currDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const currMidX = (t0.clientX + t1.clientX) / 2;
        const currMidY = (t0.clientY + t1.clientY) / 2;
        const next = computePinchTransform(
          g.startTransform,
          g.startMidX,
          g.startMidY,
          g.startDist,
          currMidX,
          currMidY,
          currDist,
          getGeometry()
        );
        applyTransform(next, false);
        return;
      }

      if (g.kind === 'single' && e.touches.length === 1) {
        const t = e.touches[0];
        const dx = t.clientX - g.startX;
        const dy = t.clientY - g.startY;
        if (!g.moved && Math.hypot(dx, dy) > TAP_MAX_MOVE_PX) {
          g.moved = true;
          lastTapRef.current = null;
        }
        if (g.panning) {
          e.preventDefault();
          const cur = transformRef.current;
          const clamped = clampOffset(g.startTx + dx, g.startTy + dy, cur.scale, getGeometry());
          applyTransform({ scale: cur.scale, tx: clamped.tx, ty: clamped.ty }, false);
        } else if (g.moved) {
          e.preventDefault();
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      lastTouchEndMsRef.current = Date.now();
      if (closingRef.current) return;
      const g = gestureRef.current;
      if (g.kind === 'none') return;

      if (g.kind === 'pinch') {
        if (e.touches.length >= 2) {
          startPinchFromTouches(e.touches);
          return;
        }
        if (e.touches.length === 1) {
          const remaining = e.touches[0];
          const cur = transformRef.current;
          const zoomedNow = isZoomedTransform(cur);
          gestureRef.current = {
            kind: 'single',
            startX: remaining.clientX,
            startY: remaining.clientY,
            startTime: Date.now(),
            startTx: cur.tx,
            startTy: cur.ty,
            moved: true,
            panning: zoomedNow,
            hadMultiTouch: true,
            startedOnImage: false,
          };
          return;
        }
        gestureRef.current = { kind: 'none' };
        const settled = settleTransform(transformRef.current, getGeometry());
        applyTransform(settled, true);
        return;
      }

      if (e.touches.length > 0) return;
      gestureRef.current = { kind: 'none' };

      if (e.type === 'touchcancel') {
        applyTransform(settleTransform(transformRef.current, getGeometry()), true);
        return;
      }

      if (g.hadMultiTouch) {
        applyTransform(settleTransform(transformRef.current, getGeometry()), true);
        return;
      }

      const touch = e.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;
      const dist = Math.hypot(dx, dy);
      const elapsed = Date.now() - g.startTime;

      if (!g.moved && dist <= TAP_MAX_MOVE_PX && elapsed <= TAP_MAX_DURATION_MS) {
        if (!g.startedOnImage) {
          // Tap on blank space around the image: close the preview immediately.
          lastTapRef.current = null;
          e.preventDefault();
          requestClose();
          return;
        }
        const now = Date.now();
        const currTap: TapRecord = { time: now, x: touch.clientX, y: touch.clientY };
        if (isDoubleTap(lastTapRef.current, currTap)) {
          lastTapRef.current = null;
          e.preventDefault();
          const next = toggleDoubleTapZoom(transformRef.current, touch.clientX, touch.clientY, getGeometry());
          applyTransform(next, true);
        } else {
          // Single tap on the image: record timestamp/position for potential double-tap, otherwise do nothing.
          lastTapRef.current = currTap;
        }
        return;
      }

      const nav = galleryNavRef.current;
      if (!g.panning && !isZoomedTransform(transformRef.current) && nav.useGallery) {
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          if (dx < 0 && nav.canNext) setActiveIdx((i) => Math.min(nav.galleryLen - 1, i + 1));
          else if (dx > 0 && nav.canPrev) setActiveIdx((i) => Math.max(0, i - 1));
        }
        return;
      }

      if (g.panning) {
        applyTransform(settleTransform(transformRef.current, getGeometry()), true);
      }
    };

    // Block WebKit proprietary page pinch-zoom inside the lightbox on iOS / iPadOS.
    const preventWebKitGesture = (e: Event) => {
      e.preventDefault();
    };

    // Support trackpad pinch (ctrlKey/metaKey + wheel) on desktop / iPad trackpad.
    const onWheel = (e: WheelEvent) => {
      if (closingRef.current || (!e.ctrlKey && !e.metaKey)) return;
      e.preventDefault();
      const cur = transformRef.current;
      const factor = Math.exp(-e.deltaY * 0.01);
      const nextScale = clampNumber(cur.scale * factor, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE);
      const next =
        nextScale <= ZOOMED_EPSILON
          ? { ...IDENTITY_TRANSFORM }
          : zoomAtPoint(cur, nextScale, e.clientX, e.clientY, getGeometry(), { clampBounds: true });
      applyTransform(next, false);
    };

    stageEl.addEventListener('touchstart', onTouchStart, { passive: false });
    stageEl.addEventListener('touchmove', onTouchMove, { passive: false });
    stageEl.addEventListener('touchend', onTouchEnd, { passive: false });
    stageEl.addEventListener('touchcancel', onTouchEnd, { passive: false });
    stageEl.addEventListener('gesturestart', preventWebKitGesture, { passive: false });
    stageEl.addEventListener('gesturechange', preventWebKitGesture, { passive: false });
    stageEl.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      stageEl.removeEventListener('touchstart', onTouchStart);
      stageEl.removeEventListener('touchmove', onTouchMove);
      stageEl.removeEventListener('touchend', onTouchEnd);
      stageEl.removeEventListener('touchcancel', onTouchEnd);
      stageEl.removeEventListener('gesturestart', preventWebKitGesture);
      stageEl.removeEventListener('gesturechange', preventWebKitGesture);
      stageEl.removeEventListener('wheel', onWheel);
    };
  }, [safeDataUrl, applyTransform, getGeometry, requestClose]);

  // Desktop mouse drag panning while zoomed.
  useEffect(() => {
    if (!dragging) return;
    const onMouseMove = (e: MouseEvent) => {
      const drag = mouseDragRef.current;
      if (!drag) return;
      const cur = transformRef.current;
      const clamped = clampOffset(
        drag.startTx + (e.clientX - drag.startX),
        drag.startTy + (e.clientY - drag.startY),
        cur.scale,
        getGeometry()
      );
      applyTransform({ scale: cur.scale, tx: clamped.tx, ty: clamped.ty }, false);
    };
    const onMouseUp = () => {
      mouseDragRef.current = null;
      setDragging(false);
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [dragging, applyTransform, getGeometry]);

  useEffect(() => {
    if (!safeDataUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Capture-phase so Escape closes only the lightbox, not the sheet underneath it.
        e.stopImmediatePropagation();
        e.stopPropagation();
        requestClose();
      } else if (e.key === 'ArrowLeft' && canPrev) {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight' && canNext) {
        e.preventDefault();
        setActiveIdx((i) => Math.min(validGallery.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [safeDataUrl, requestClose, canPrev, canNext, validGallery.length]);

  if (!currentImage || !safeDataUrl) return null;

  const fileName = currentImage.name || 'image.png';
  const sizeLabel = formatBytes(currentImage.sizeBytes);

  const handleShare = async () => {
    if (closingRef.current) return;
    try {
      if (navigator.share) {
        const res = await fetch(safeDataUrl, { credentials: 'include' });
        const blob = await res.blob();
        const file = new File([blob], fileName, { type: blob.type || currentImage.mimeType || 'image/png' });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file], title: fileName });
          return;
        }
      }
      await navigator.clipboard?.writeText(fileName);
      onNotify?.('已复制图片文件名');
    } catch {
      // user cancelled share
    }
  };

  return (
    <div
      className={`lightbox-backdrop ${closing ? 'is-closing' : 'is-open'}`}
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      data-testid="image-lightbox"
    >
      <div className="lightbox-top-bar">
        <button
          type="button"
          className="lightbox-circle-btn"
          aria-label="关闭预览"
          data-testid="lightbox-close-btn"
          onClick={requestClose}
        >
          <IconBack size={20} />
        </button>

        <div className="lightbox-meta">
          <div className="lightbox-name">{fileName}</div>
          <div className="lightbox-size">
            {totalCount > 1 ? `${activeIdx + 1} / ${totalCount}` : ''}
            {totalCount > 1 && sizeLabel ? ' · ' : ''}
            {sizeLabel}
          </div>
        </div>

        <div className="lightbox-actions">
          <button type="button" className="lightbox-circle-btn" aria-label="分享图片" onClick={handleShare}>
            <IconShare size={18} />
          </button>
          <a
            href={safeDataUrl}
            download={fileName}
            className="lightbox-circle-btn"
            aria-label="下载图片"
          >
            <IconDownload size={18} />
          </a>
        </div>
      </div>

      <div
        ref={stageRef}
        className={`lightbox-stage ${zoomed ? 'zoomed' : ''}`}
        data-testid="lightbox-stage"
        onClick={(e) => {
          const down = mouseDownRef.current;
          mouseDownRef.current = null;
          if (closing) return;
          if (isInteractiveTarget(e.target) || isLightboxImageTarget(e.target)) return;
          if (Date.now() - lastTouchEndMsRef.current < 500) return;
          // Press started on the image, or turned into a drag (pan / accidental mouse movement):
          // never treat that as a blank-area tap.
          if (down && (down.onImage || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6)) return;
          requestClose();
        }}
        onDoubleClick={(e) => {
          if (closing) return;
          if (isInteractiveTarget(e.target) || !isLightboxImageTarget(e.target)) return;
          if (Date.now() - lastTouchEndMsRef.current < 500) return;
          const next = toggleDoubleTapZoom(transformRef.current, e.clientX, e.clientY, getGeometry());
          applyTransform(next, true);
        }}
        onMouseDown={(e) => {
          mouseDownRef.current = e.button === 0
            ? { x: e.clientX, y: e.clientY, onImage: isLightboxImageTarget(e.target) }
            : null;
          if (closing || e.button !== 0 || isInteractiveTarget(e.target)) return;
          if (!isZoomedTransform(transformRef.current)) return;
          e.preventDefault();
          mouseDragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            startTx: transformRef.current.tx,
            startTy: transformRef.current.ty,
          };
          setAnimating(false);
          setDragging(true);
        }}
      >
        {canPrev && (
          <button
            type="button"
            className="lightbox-nav-btn prev"
            aria-label="上一张"
            onClick={(e) => {
              e.stopPropagation();
              setActiveIdx((i) => Math.max(0, i - 1));
            }}
          >
            <IconChevron dir="left" size={20} />
          </button>
        )}

        {!imgLoaded && safeThumbUrl && (
          <img
            src={safeThumbUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            referrerPolicy="no-referrer"
            className="lightbox-thumb-preview"
          />
        )}

        {!imgLoaded && (
          <div
            className={`lightbox-loading-spinner${safeThumbUrl ? ' has-preview' : ''}`}
            aria-label="加载原图中"
          >
            <span className="thumb-spinner" />
          </div>
        )}

        <img
          ref={imgRef}
          src={safeDataUrl}
          alt={fileName}
          draggable={false}
          referrerPolicy="no-referrer"
          fetchPriority="high"
          decoding="async"
          className={`lightbox-img ${zoomed ? 'zoomed' : ''} ${animating ? 'is-animating' : ''} ${dragging ? 'is-dragging' : ''}`}
          data-zoom-scale={transform.scale.toFixed(2)}
          style={{
            opacity: imgLoaded ? 1 : 0.01,
            transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0) scale(${transform.scale})`,
          }}
          onLoad={() => {
            markMediaUrlLoaded(safeDataUrl);
            setImgLoaded(true);
          }}
          onError={() => setImgLoaded(true)}
        />

        {canNext && (
          <button
            type="button"
            className="lightbox-nav-btn next"
            aria-label="下一张"
            onClick={(e) => {
              e.stopPropagation();
              setActiveIdx((i) => Math.min(validGallery.length - 1, i + 1));
            }}
          >
            <IconChevron dir="right" size={20} />
          </button>
        )}
      </div>

      {totalCount > 1 && (
        <div className="lightbox-counter-pill" data-testid="lightbox-counter">
          {activeIdx + 1} / {totalCount}
        </div>
      )}
    </div>
  );
}
