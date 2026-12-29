import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type TouchEvent } from 'react';

interface BottomSheetProps {
  open: boolean;
  title?: string;
  subtitle?: string;
  centeredTitle?: boolean;
  showDoneButton?: boolean;
  fullScreen?: boolean;
  noEnterAnimation?: boolean;
  headerLeft?: ReactNode;
  headerRight?: ReactNode;
  backdropClassName?: string;
  onClose: () => void;
  testId?: string;
  footer?: ReactNode;
  children: ReactNode;
}

const EXIT_DURATION_MS = 200;
const SNAP_BACK_MS = 220;
const DISMISS_DISTANCE_PX = 84;
const DISMISS_VELOCITY_PX_MS = 0.55;
const EASE_STANDARD = 'cubic-bezier(0.22, 1, 0.36, 1)';
const EASE_EXIT = 'cubic-bezier(0.32, 0, 0.67, 0)';

function readPanelTranslateY(el: HTMLElement | null): number {
  if (!el) return 0;
  const t = window.getComputedStyle(el).transform;
  if (!t || t === 'none') return 0;
  try {
    return new DOMMatrixReadOnly(t).m42 || 0;
  } catch {
    return 0;
  }
}

function readDimOpacity(el: HTMLElement | null): number {
  if (!el) return 1;
  const v = parseFloat(window.getComputedStyle(el).opacity);
  if (!Number.isFinite(v)) return 1;
  return Math.min(1, Math.max(0, v));
}

export function BottomSheet({
  open,
  title,
  subtitle,
  centeredTitle = false,
  showDoneButton = false,
  fullScreen = false,
  noEnterAnimation = false,
  headerLeft,
  headerRight,
  backdropClassName,
  onClose,
  testId,
  footer,
  children,
}: BottomSheetProps) {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const [dismissTargetY, setDismissTargetY] = useState<number | null>(null);
  // Once the user drags, JS drives every transform/dim transition inline so the CSS enter
  // animations can never replay from translateY(100%) on snap-back or close.
  const [interacted, setInteracted] = useState(false);

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dimRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartXRef = useRef<number>(0);
  const dragStartTimeRef = useRef<number>(0);
  const dragFromBodyRef = useRef<boolean>(false);
  const dragFromNestedScrollRef = useRef<boolean>(false);
  const dragActiveRef = useRef<boolean>(false);
  const dragYRef = useRef<number>(0);
  const dragBaseYRef = useRef<number>(0);
  // Anchor dim opacity + offset at drag latch so grabbing mid-enter/mid-snap-back stays continuous.
  const dragDimBaseRef = useRef<number>(1);
  const dragDimBaseYRef = useRef<number>(0);
  const dismissedBySwipeRef = useRef<boolean>(false);

  const clearTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const clearSnapTimer = () => {
    if (snapTimerRef.current) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (open) {
      clearTimer();
      clearSnapTimer();
      dismissedBySwipeRef.current = false;
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setMounted(true);
      setClosing(false);
      setDragY(0);
      dragYRef.current = 0;
      setDragging(false);
      setSnapping(false);
      setDismissTargetY(null);
      setInteracted(false);
    } else if (mounted) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setClosing(true);
      setDragging(false);
      setSnapping(false);
      clearTimer();
      closeTimerRef.current = setTimeout(() => {
        setMounted(false);
        setClosing(false);
        setDragY(0);
        dragYRef.current = 0;
        dismissedBySwipeRef.current = false;
        setSnapping(false);
        setDismissTargetY(null);
        setInteracted(false);
      }, EXIT_DURATION_MS);
    }
    return () => {
      clearTimer();
      clearSnapTimer();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const requestSwipeClose = useCallback((targetPx: number) => {
    if (dismissedBySwipeRef.current) return;
    dismissedBySwipeRef.current = true;
    clearSnapTimer();
    setSnapping(false);
    setDismissTargetY(targetPx);
    setClosing(true);
    setDragging(false);
    onClose();
  }, [onClose]);

  // Any nested scrollable element (e.g. an expanded thinking card or 2D Excel grid) must keep its own touch scrolling.
  const isInsideNestedScroller = (target: EventTarget | null): boolean => {
    let node = target instanceof Element ? target : null;
    while (node && node !== bodyRef.current && node !== document.body) {
      if ((node as HTMLElement).dataset?.sheetNoDrag === 'true') return true;
      const cs = window.getComputedStyle(node);
      const overflowY = cs.overflowY;
      const overflowX = cs.overflowX;
      if (
        ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
          node.scrollHeight > node.clientHeight + 1) ||
        ((overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') &&
          node.scrollWidth > node.clientWidth + 1)
      ) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  };

  const beginDrag = (clientX: number, clientY: number, fromBody: boolean, target?: EventTarget | null) => {
    if (closing || !open) return;
    if (fromBody && bodyRef.current && bodyRef.current.scrollTop > 2) return;
    dragStartXRef.current = clientX;
    dragStartYRef.current = clientY;
    dragStartTimeRef.current = performance.now();
    dragFromBodyRef.current = fromBody;
    dragFromNestedScrollRef.current = fromBody && isInsideNestedScroller(target ?? null);
    dragActiveRef.current = false;
  };

  const moveDrag = (clientX: number, clientY: number, e: TouchEvent) => {
    if (closing || !open) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      return;
    }
    if (dragStartYRef.current === null) return;
    if (dragFromNestedScrollRef.current) {
      dragStartYRef.current = null;
      return;
    }
    const dy = clientY - dragStartYRef.current;
    const dx = clientX - dragStartXRef.current;

    if (!dragActiveRef.current) {
      // Wait for clear downward intent before latching drawer drag (never break horizontal sliders or inner scroll)
      if (dy < 6) {
        if (dy < -8 || Math.abs(dx) > 12) {
          dragStartYRef.current = null;
        }
        return;
      }
      if (Math.abs(dx) > dy * 1.1) {
        dragStartYRef.current = null;
        return;
      }
      if (dragFromBodyRef.current && bodyRef.current && bodyRef.current.scrollTop > 2) {
        dragStartYRef.current = null;
        return;
      }
      dragActiveRef.current = true;
      // Continue from wherever the panel currently is (e.g. re-grabbing during snap-back)
      const startOffset = Math.max(0, readPanelTranslateY(panelRef.current));
      dragBaseYRef.current = Math.max(0, startOffset - dy);
      dragDimBaseRef.current = readDimOpacity(dimRef.current);
      dragDimBaseYRef.current = startOffset;
      clearSnapTimer();
      setSnapping(false);
      setInteracted(true);
      setDragging(true);
    }

    if (e.cancelable) e.preventDefault();
    const clamped = Math.max(0, dragBaseYRef.current + dy);
    dragYRef.current = clamped;
    setDragY(clamped);
  };

  const endDrag = () => {
    dragFromNestedScrollRef.current = false;
    if (closing || !open) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setDragging(false);
      return;
    }
    if (dragStartYRef.current === null) return;
    const wasActive = dragActiveRef.current;
    const dist = dragYRef.current;
    const elapsed = Math.max(16, performance.now() - dragStartTimeRef.current);
    const velocity = dist / elapsed;
    dragStartYRef.current = null;
    dragActiveRef.current = false;
    setDragging(false);

    if (!wasActive) return;
    if (dist >= DISMISS_DISTANCE_PX || (dist >= 36 && velocity >= DISMISS_VELOCITY_PX_MS)) {
      const panelHeight = panelRef.current?.offsetHeight ?? 0;
      // Never move back up past the current drag offset (overshoot past the bottom edge
      // is already off-screen). Exactly 100% of the panel height puts its top at the viewport bottom.
      requestSwipeClose(Math.max(dist, panelHeight));
    } else if (dist > 0) {
      setSnapping(true);
      clearSnapTimer();
      snapTimerRef.current = setTimeout(() => {
        snapTimerRef.current = null;
        setSnapping(false);
        setDragY(0);
        dragYRef.current = 0;
      }, SNAP_BACK_MS + 20);
    } else {
      dragYRef.current = 0;
      setDragY(0);
    }
  };

  const cancelDrag = () => {
    dragFromNestedScrollRef.current = false;
    if (closing || !open) {
      dragStartYRef.current = null;
      dragActiveRef.current = false;
      setDragging(false);
      return;
    }
    if (dragStartYRef.current === null) return;
    const wasActive = dragActiveRef.current;
    const dist = dragYRef.current;
    dragStartYRef.current = null;
    dragActiveRef.current = false;
    setDragging(false);
    if (wasActive && dist > 0) {
      setSnapping(true);
      clearSnapTimer();
      snapTimerRef.current = setTimeout(() => {
        snapTimerRef.current = null;
        setSnapping(false);
        setDragY(0);
        dragYRef.current = 0;
      }, SNAP_BACK_MS + 20);
    } else {
      dragYRef.current = 0;
      setDragY(0);
    }
  };

  if (!mounted) return null;

  const isDragClosing = closing && dismissTargetY !== null;
  const dimOpacity = Math.max(
    0.12,
    Math.min(1, dragDimBaseRef.current - (dragY - dragDimBaseYRef.current) / 360)
  );
  // The dim lives on its own layer (.sheet-dim) so fading it never lowers the panel's opacity:
  // the drawer stays 100% opaque while the backdrop brightens behind it.
  const dimStyle: CSSProperties | undefined = dragging
    ? { opacity: dimOpacity, transition: 'none' }
    : isDragClosing
      ? { opacity: 0, transition: `opacity ${EXIT_DURATION_MS}ms ${EASE_EXIT}` }
      : snapping
        ? { opacity: 1, transition: `opacity ${SNAP_BACK_MS}ms ${EASE_STANDARD}` }
        : closing && interacted
          ? { opacity: 0, transition: `opacity ${EXIT_DURATION_MS}ms ${EASE_EXIT}` }
          : undefined;

  const panelStyle: CSSProperties | undefined = dragging
    ? { transform: `translate3d(0, ${Math.round(dragY)}px, 0)`, transition: 'none' }
    : isDragClosing && dismissTargetY !== null
      ? {
          transform: `translate3d(0, ${Math.round(dismissTargetY)}px, 0)`,
          transition: `transform ${EXIT_DURATION_MS}ms ${EASE_EXIT}`,
        }
      : snapping
        ? {
            transform: 'translate3d(0, 0px, 0)',
            transition: `transform ${SNAP_BACK_MS}ms ${EASE_STANDARD}`,
          }
        : closing && interacted
          ? {
              transform: 'translate3d(0, 100%, 0)',
              transition: `transform ${EXIT_DURATION_MS}ms ${EASE_EXIT}`,
            }
          : undefined;

  const suppressCssAnim = (noEnterAnimation && !closing) || interacted;
  const backdropClasses = [
    'sheet-backdrop',
    backdropClassName || '',
    suppressCssAnim ? 'no-enter-anim' : '',
    closing ? 'is-closing' : 'is-open',
  ]
    .filter(Boolean)
    .join(' ');

  const panelClasses = [
    'sheet-panel',
    fullScreen ? 'sheet-panel-fullscreen' : '',
    suppressCssAnim ? 'no-enter-anim' : '',
    isDragClosing ? 'is-drag-closing' : closing ? 'is-closing' : 'is-open',
    dragging ? 'is-dragging' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={backdropClasses}
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Sheet'}
      data-testid={testId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !closing) onClose();
      }}
    >
      <div ref={dimRef} className="sheet-dim" aria-hidden="true" style={dimStyle} />
      <div ref={panelRef} className={panelClasses} style={panelStyle}>
        <div
          className="sheet-drag-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1) beginDrag(e.touches[0].clientX, e.touches[0].clientY, false);
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 1) moveDrag(e.touches[0].clientX, e.touches[0].clientY, e);
          }}
          onTouchEnd={endDrag}
          onTouchCancel={cancelDrag}
        >
          <div className="sheet-handle" onClick={onClose} />
          {(title || headerLeft || headerRight || showDoneButton) && (
            <div className={`sheet-header ${centeredTitle ? 'centered' : ''}`}>
              {centeredTitle && (
                <div className="sheet-header-left">{headerLeft || <div className="sheet-header-spacer" />}</div>
              )}
              <div className="sheet-title-wrap">
                {title && <span className="sheet-title">{title}</span>}
                {subtitle && <span className="sheet-subtitle">{subtitle}</span>}
              </div>
              <div className="sheet-header-right">
                {headerRight}
                {showDoneButton && !headerRight && (
                  <button type="button" className="sheet-close-circle" aria-label="关闭" onClick={onClose}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <div
          ref={bodyRef}
          className="sheet-body"
          onTouchStart={(e) => {
            if (e.touches.length === 1) beginDrag(e.touches[0].clientX, e.touches[0].clientY, true, e.target);
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 1) moveDrag(e.touches[0].clientX, e.touches[0].clientY, e);
          }}
          onTouchEnd={endDrag}
          onTouchCancel={cancelDrag}
        >
          {children}
        </div>
        {footer && <div className="sheet-footer-slot">{footer}</div>}
      </div>
    </div>
  );
}
