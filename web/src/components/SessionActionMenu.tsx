import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@shared/protocol';
import {
  IconMarkRead,
  IconMarkUnread,
  IconMenuArchive,
  IconMenuDelete,
  IconMenuPin,
  IconMenuRename,
  IconMenuUnpin,
} from './BrandIcons';
import { getAppViewportHeight } from '../pwa-viewport';

export interface SessionMenuAnchor {
  left: number;
  top: number;
  bottom: number;
}

interface SessionActionMenuProps {
  session: SessionSummary;
  anchor: SessionMenuAnchor;
  isUnread: boolean;
  closing?: boolean;
  onClose: () => void;
  onRename: () => void;
  onTogglePin: () => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  onArchive: () => void;
  onDelete: () => void;
}

const MENU_WIDTH = 228;
const VIEWPORT_MARGIN = 8;
const ROW_GAP = 4;

/**
 * Long-press conversation menu (native Antigravity reference): opens just below the pressed row
 * (or above it when there is not enough room) and clamps inside the viewport.
 */
export function SessionActionMenu({
  session,
  anchor,
  isUnread,
  closing = false,
  onClose,
  onRename,
  onTogglePin,
  onMarkRead,
  onMarkUnread,
  onArchive,
  onDelete,
}: SessionActionMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  // A real touch long-press can synthesize its click on the freshly mounted transparent backdrop when
  // the finger lifts; only close when the press itself also started on the backdrop.
  const backdropPressedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (closing) return;
    const menu = menuRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = (): HTMLElement[] =>
      Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []);
    let cancelled = false;
    const focusFirst = () => {
      if (!cancelled) focusables()[0]?.focus({ preventScroll: true });
    };
    focusFirst();
    // The menu starts hidden until useLayoutEffect positions it; retry on the next frame once visible.
    const raf = requestAnimationFrame(focusFirst);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      const items = focusables();
      if (items.length === 0) return;
      const idx = Math.max(0, items.indexOf(document.activeElement as HTMLElement));
      let nextIndex = -1;
      if (e.key === 'ArrowDown') nextIndex = (idx + 1) % items.length;
      else if (e.key === 'ArrowUp') nextIndex = (idx - 1 + items.length) % items.length;
      else if (e.key === 'Home') nextIndex = 0;
      else if (e.key === 'End') nextIndex = items.length - 1;
      else if (e.key === 'Tab') nextIndex = (idx + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      if (nextIndex < 0) return;
      e.preventDefault();
      e.stopPropagation();
      items[nextIndex]?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus && previousFocus.isConnected) {
        try {
          previousFocus.focus({ preventScroll: true });
        } catch {}
      }
    };
  }, [closing]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const vw = window.innerWidth;
    const vh = getAppViewportHeight();
    const width = Math.min(MENU_WIDTH, vw - VIEWPORT_MARGIN * 2);
    const height = menu?.offsetHeight || 330;
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, anchor.left),
      Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN)
    );
    const below = anchor.bottom + ROW_GAP;
    const above = anchor.top - height - ROW_GAP;
    let top = below;
    if (below + height > vh - VIEWPORT_MARGIN) {
      top = above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
    }
    setPosition({ left, top });
  }, [anchor.left, anchor.top, anchor.bottom, session.id, isUnread]);

  return (
    <div
      className={`session-menu-backdrop ${closing ? 'is-closing' : 'is-open'}`}
      data-testid="session-menu-backdrop"
      onPointerDown={(e) => {
        backdropPressedRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const armed = backdropPressedRef.current;
        backdropPressedRef.current = false;
        if (e.target === e.currentTarget && armed && !closing) onClose();
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        ref={menuRef}
        className={`session-action-menu ${closing ? 'is-closing' : ''}`}
        role="menu"
        aria-label="Conversation actions"
        data-testid="session-action-menu"
        style={
          position
            ? { left: position.left, top: position.top }
            : { left: 0, top: 0, visibility: 'hidden' }
        }
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          role="menuitem"
          className="session-action-row"
          data-testid="session-menu-rename"
          onClick={onRename}
        >
          <span className="session-action-icon">
            <IconMenuRename size={20} />
          </span>
          <span className="session-action-label">Rename</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="session-action-row"
          data-testid="session-menu-pin"
          onClick={onTogglePin}
        >
          <span className="session-action-icon">
            {session.pinned ? <IconMenuUnpin size={20} /> : <IconMenuPin size={20} />}
          </span>
          <span className="session-action-label">{session.pinned ? 'Unpin' : 'Pin'}</span>
        </button>
        {isUnread ? (
          <button
            type="button"
            role="menuitem"
            className="session-action-row"
            data-testid="session-menu-mark-read"
            onClick={onMarkRead}
          >
            <span className="session-action-icon">
              <IconMarkRead size={20} />
            </span>
            <span className="session-action-label">Mark as Read</span>
          </button>
        ) : (
          <button
            type="button"
            role="menuitem"
            className="session-action-row"
            data-testid="session-menu-mark-unread"
            onClick={onMarkUnread}
          >
            <span className="session-action-icon">
              <IconMarkUnread size={20} />
            </span>
            <span className="session-action-label">Mark as Unread</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="session-action-row"
          data-testid="session-menu-archive"
          onClick={onArchive}
        >
          <span className="session-action-icon">
            <IconMenuArchive size={20} />
          </span>
          <span className="session-action-label">Archive</span>
        </button>
        <div className="session-action-divider" aria-hidden="true" />
        <button
          type="button"
          role="menuitem"
          className="session-action-row danger"
          data-testid="session-menu-delete"
          onClick={onDelete}
        >
          <span className="session-action-icon">
            <IconMenuDelete size={20} />
          </span>
          <span className="session-action-label">Delete</span>
        </button>
      </div>
    </div>
  );
}
