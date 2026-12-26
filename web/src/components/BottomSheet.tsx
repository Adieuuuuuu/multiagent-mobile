import { useCallback, useEffect, useRef, useState, type ReactNode, type TouchEvent } from 'react';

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
const DISMISS_DISTANCE_PX = 84;
const DISMISS_VELOCITY_PX_MS = 0.55;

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

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartXRef = useRef<number>(0);
  const dragStartTimeRef = useRef<number>(0);
  const dragFromBodyRef = useRef<boolean>(false);
  const dragFromNestedScrollRef = useRef<boolean>(false);
  const dragActiveRef = useRef<boolean>(false);
  const dragYRef = useRef<number>(0);
  const dismissedBySwipeRef = useRef<boolean>(false);

  const clearTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (open) {
      clearTimer();
      dismissedBySwipeRef.current = false;
      setMounted(true);
      setClosing(false);
      setDragY(0);
      dragYRef.current = 0;
      setDragging(false);
    } else if (mounted) {
      setClosing(true);
      setDragging(false);
      clearTimer();
      closeTimerRef.current = setTimeout(() => {
        setMounted(false);
        setClosing(false);
        setDragY(0);
        dragYRef.current = 0;
        dismissedBySwipeRef.current = false;
      }, EXIT_DURATION_MS);
    }
    return clearTimer;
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

  const requestSwipeClose = useCallback(() => {
    if (dismissedBySwipeRef.current) return;
    dismissedBySwipeRef.current = true;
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
      setDragging(true);
    }

    if (e.cancelable) e.preventDefault();
    const clamped = Math.max(0, dy);
    dragYRef.current = clamped;
    setDragY(clamped);
  };

  const endDrag = () => {
    dragFromNestedScrollRef.current = false;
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
      requestSwipeClose();
    } else {
      dragYRef.current = 0;
      setDragY(0);
    }
  };

  if (!mounted) return null;

  const backdropStyle =
    dragging && dragY > 0
      ? { opacity: Math.max(0.12, 1 - dragY / 360), transition: 'none' as const }
      : undefined;

  const isDragClosing = closing && dragY > 0;
  const panelStyle =
    dragging && dragY > 0
      ? { transform: `translate3d(0, ${Math.round(dragY)}px, 0)`, transition: 'none' as const }
      : isDragClosing
        ? {
            transform: 'translate3d(0, 100%, 0)',
            transition: `transform ${EXIT_DURATION_MS}ms cubic-bezier(0.32, 0, 0.67, 0)`,
          }
        : undefined;

  const backdropClasses = [
    'sheet-backdrop',
    backdropClassName || '',
    noEnterAnimation && !closing ? 'no-enter-anim' : '',
    closing ? 'is-closing' : 'is-open',
  ]
    .filter(Boolean)
    .join(' ');

  const panelClasses = [
    'sheet-panel',
    fullScreen ? 'sheet-panel-fullscreen' : '',
    noEnterAnimation && !closing ? 'no-enter-anim' : '',
    isDragClosing ? 'is-drag-closing' : closing ? 'is-closing' : 'is-open',
    dragging ? 'is-dragging' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={backdropClasses}
      style={backdropStyle}
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Sheet'}
      data-testid={testId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !closing) onClose();
      }}
    >
      <div className={panelClasses} style={panelStyle}>
        <div
          className="sheet-drag-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1) beginDrag(e.touches[0].clientX, e.touches[0].clientY, false);
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 1) moveDrag(e.touches[0].clientX, e.touches[0].clientY, e);
          }}
          onTouchEnd={endDrag}
          onTouchCancel={endDrag}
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
          onTouchCancel={endDrag}
        >
          {children}
        </div>
        {footer && <div className="sheet-footer-slot">{footer}</div>}
      </div>
    </div>
  );
}
