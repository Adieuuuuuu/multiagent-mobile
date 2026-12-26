import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_KEY_STEP,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from '../hooks/useWideLayout';

interface WideLayoutProps {
  sidebar: ReactNode;
  main: ReactNode;
}

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
}

/**
 * Wide-screen two-pane shell (>=1024px): fixed-position sidebar + resizable 1px divider + main pane.
 * The divider renders as a thin hairline; its invisible hit area is ~25px wide (pseudo-element),
 * so mouse users see a col-resize cursor near the seam and touch users can drag the edge directly
 * without any visible handle or long-press.
 */
export function WideLayout({ sidebar, main }: WideLayoutProps) {
  const [width, setWidth] = useState<number>(() => readStoredSidebarWidth());
  const widthRef = useRef(width);
  const dragRef = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState(false);

  const applyWidth = useCallback((raw: number) => {
    const next = clampSidebarWidth(raw);
    widthRef.current = next;
    setWidth(next);
  }, []);

  const commitWidth = useCallback(() => {
    writeStoredSidebarWidth(widthRef.current);
  }, []);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore capture failures (older browsers)
    }
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: widthRef.current };
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    applyWidth(drag.startWidth + (e.clientX - drag.startX));
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    commitWidth();
  };

  const resetWidth = () => {
    applyWidth(SIDEBAR_WIDTH_DEFAULT);
    commitWidth();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      applyWidth(widthRef.current + (e.key === 'ArrowRight' ? SIDEBAR_WIDTH_KEY_STEP : -SIDEBAR_WIDTH_KEY_STEP));
      commitWidth();
    } else if (e.key === 'Home') {
      e.preventDefault();
      resetWidth();
    }
  };

  return (
    <div
      className={`wide-layout ${dragging ? 'is-resizing' : ''}`}
      style={{ ['--sidebar-w' as string]: `${width}px` }}
      data-testid="wide-layout"
      data-sidebar-width={width}
    >
      <aside className="wide-sidebar" data-testid="wide-sidebar">
        {sidebar}
      </aside>
      <div
        className="wide-resizer"
        data-testid="wide-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整会话列表宽度"
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={SIDEBAR_WIDTH_MAX}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={resetWidth}
        onKeyDown={onKeyDown}
      />
      <main className="wide-main" data-testid="wide-main">
        {main}
      </main>
    </div>
  );
}
