import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentId, ProjectOption } from '@shared/protocol';

export type NavView =
  | { kind: 'home' }
  | { kind: 'chat'; sessionId: string }
  | { kind: 'new'; agent?: AgentId; project?: ProjectOption };

interface SerializedNavView {
  kind: 'home' | 'chat' | 'new';
  sessionId?: string;
  agent?: AgentId;
}

export interface NavHistoryState {
  __agm: 3;
  depth: number;
  view: SerializedNavView;
  overlays: string[];
}

export function parseHashToView(hash: string): NavView {
  if (hash.startsWith('#chat/')) {
    const sid = decodeURIComponent(hash.slice('#chat/'.length));
    if (sid) return { kind: 'chat', sessionId: sid };
  }
  if (hash === '#new') {
    return { kind: 'new' };
  }
  return { kind: 'home' };
}

function serializeView(v: NavView): SerializedNavView {
  if (v.kind === 'chat') return { kind: 'chat', sessionId: v.sessionId };
  if (v.kind === 'new') return { kind: 'new', agent: v.agent };
  return { kind: 'home' };
}

function deserializeView(sv: SerializedNavView | undefined): NavView {
  if (!sv) return { kind: 'home' };
  if (sv.kind === 'chat' && sv.sessionId) return { kind: 'chat', sessionId: sv.sessionId };
  if (sv.kind === 'new') return { kind: 'new', agent: sv.agent };
  return { kind: 'home' };
}

function viewToUrl(v: NavView): string {
  const hash =
    v.kind === 'chat'
      ? `#chat/${encodeURIComponent(v.sessionId)}`
      : v.kind === 'new'
        ? '#new'
        : '';
  return `${window.location.pathname}${window.location.search}${hash}`;
}

export type NavTransitionDirection = 'push' | 'pop' | 'none';

export interface NavigationController {
  view: NavView;
  overlays: string[];
  topOverlay: string | null;
  direction: NavTransitionDirection;
  transitionSeq: number;
  hasOverlay: (prefixOrExact: string) => boolean;
  getOverlayParam: (prefix: string) => string | null;
  navigateTo: (next: NavView, opts?: { replace?: boolean; preserveOverlays?: boolean }) => void;
  navigateBack: () => void;
  navigateHome: () => void;
  pushOverlay: (overlayId: string) => void;
  replaceOverlay: (overlayId: string) => void;
  popOverlay: () => void;
  popOverlays: (count: number) => void;
  clearOverlays: () => void;
}

/**
 * Centralized browser-History-backed navigation + overlay stack.
 *
 * Every page transition AND every overlay (sheet, popover, search bar, lightbox, dialog)
 * occupies its own History entry so Android native edge-swipe Back ALWAYS closes ONLY the
 * topmost overlay and NEVER unexpectedly exits a chat or the PWA.
 */
export function useNavigationStack(): NavigationController {
  const initialView = parseHashToView(window.location.hash);
  const [view, setView] = useState<NavView>(initialView);
  const [overlays, setOverlays] = useState<string[]>([]);
  const [direction, setDirection] = useState<NavTransitionDirection>('none');
  const [transitionSeq, setTransitionSeq] = useState(0);

  const viewRef = useRef<NavView>(view);
  viewRef.current = view;
  const overlaysRef = useRef<string[]>(overlays);
  overlaysRef.current = overlays;

  const commitViewChange = useCallback((nextView: NavView, dir: NavTransitionDirection) => {
    const prev = viewRef.current;
    const samePage =
      prev.kind === nextView.kind &&
      (prev.kind !== 'chat' || (nextView.kind === 'chat' && prev.sessionId === nextView.sessionId));
    viewRef.current = nextView;
    setView(nextView);
    if (!samePage) {
      setDirection(dir);
      if (dir !== 'none') {
        setTransitionSeq((s) => s + 1);
      }
    }
  }, []);

  // Track exact history depth relative to Home base (depth 0)
  const depthRef = useRef<number>(initialView.kind === 'home' ? 0 : 1);
  // Stack of previous page entries underneath the current page (e.g. Home with `home-search` overlay
  // preserved underneath an opened Chat so Back returns to the search screen instead of clean Home).
  const returnStackRef = useRef<Array<{ depth: number; view: NavView; overlays: string[] }>>([]);

  // Race-free barrier for programmatic history.back() / history.go(-n) calls
  const pendingProgrammaticPopsRef = useRef<number>(0);
  const postPopQueueRef = useRef<Array<() => void>>([]);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // If browser popstate arrives after the 220ms fallback already drained queued replaceState ops
  // (e.g. main thread jank), consume it within a short grace window instead of treating it as a
  // user Back that bounces the freshly opened conversation back to Home.
  const latePopBudgetRef = useRef<number>(0);
  const latePopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const drainQueue = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    const queue = postPopQueueRef.current.splice(0, postPopQueueRef.current.length);
    for (const fn of queue) {
      try {
        fn();
      } catch {
        // ignore history API edge errors
      }
    }
  }, []);

  const runHistoryOp = useCallback((op: () => void) => {
    if (pendingProgrammaticPopsRef.current > 0) {
      postPopQueueRef.current.push(op);
    } else {
      op();
    }
  }, []);

  const scheduleProgrammaticBack = useCallback(
    (delta: number) => {
      if (delta <= 0) return;
      pendingProgrammaticPopsRef.current += 1;
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = setTimeout(() => {
        const remaining = pendingProgrammaticPopsRef.current;
        pendingProgrammaticPopsRef.current = 0;
        drainQueue();
        if (remaining > 0) {
          latePopBudgetRef.current = remaining;
          if (latePopTimerRef.current) clearTimeout(latePopTimerRef.current);
          latePopTimerRef.current = setTimeout(() => {
            latePopBudgetRef.current = 0;
            latePopTimerRef.current = null;
          }, 800);
        }
      }, 220);
      if (delta === 1) {
        window.history.back();
      } else {
        window.history.go(-delta);
      }
    },
    [drainQueue]
  );

  // Initialize History stack so even reloading inside #chat/... has Home underneath at depth 0
  useEffect(() => {
    const existing = window.history.state as Partial<NavHistoryState> | null;
    if (existing && existing.__agm === 3 && typeof existing.depth === 'number') {
      depthRef.current = existing.depth;
      setView(deserializeView(existing.view));
      setOverlays(Array.isArray(existing.overlays) ? existing.overlays : []);
    } else {
      const startView = parseHashToView(window.location.hash);
      const baseUrl = `${window.location.pathname}${window.location.search}`;
      const homeState: NavHistoryState = {
        __agm: 3,
        depth: 0,
        view: { kind: 'home' },
        overlays: [],
      };
      window.history.replaceState(homeState, '', baseUrl);
      if (startView.kind !== 'home') {
        const pageState: NavHistoryState = {
          __agm: 3,
          depth: 1,
          view: serializeView(startView),
          overlays: [],
        };
        window.history.pushState(pageState, '', viewToUrl(startView));
        depthRef.current = 1;
      } else {
        depthRef.current = 0;
      }
      setView(startView);
      setOverlays([]);
    }

    const onPopState = (e: PopStateEvent) => {
      // If this popstate was triggered by our own UI close button/backdrop, consume it and flush queued ops
      if (pendingProgrammaticPopsRef.current > 0) {
        pendingProgrammaticPopsRef.current -= 1;
        if (pendingProgrammaticPopsRef.current === 0) {
          drainQueue();
        }
        return;
      }
      if (latePopBudgetRef.current > 0) {
        latePopBudgetRef.current -= 1;
        if (latePopBudgetRef.current === 0 && latePopTimerRef.current) {
          clearTimeout(latePopTimerRef.current);
          latePopTimerRef.current = null;
        }
        return;
      }

      // User pressed Android edge-swipe Back or Browser Back/Forward!
      const prevDepth = depthRef.current;
      const prevView = viewRef.current;
      const st = e.state as Partial<NavHistoryState> | null;
      if (st && st.__agm === 3) {
        const nextDepth = Math.max(0, Number(st.depth) || 0);
        depthRef.current = nextDepth;
        returnStackRef.current = returnStackRef.current.filter((entry) => entry.depth < nextDepth);
        const nextView = deserializeView(st.view);
        const nextOverlays = Array.isArray(st.overlays) ? st.overlays : [];
        const dir: NavTransitionDirection =
          prevView.kind !== 'home' && nextView.kind === 'home'
            ? 'pop'
            : prevView.kind === 'home' && nextView.kind !== 'home'
              ? 'push'
              : nextDepth < prevDepth
                ? 'pop'
                : nextDepth > prevDepth
                  ? 'push'
                  : 'none';
        overlaysRef.current = nextOverlays;
        commitViewChange(nextView, dir);
        setOverlays(nextOverlays);
      } else {
        const parsed = parseHashToView(window.location.hash);
        const dir: NavTransitionDirection =
          prevView.kind !== 'home' && parsed.kind === 'home'
            ? 'pop'
            : prevView.kind === 'home' && parsed.kind !== 'home'
              ? 'push'
              : 'none';
        depthRef.current = parsed.kind === 'home' ? 0 : 1;
        returnStackRef.current = [];
        overlaysRef.current = [];
        commitViewChange(parsed, dir);
        setOverlays([]);
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
      if (latePopTimerRef.current) clearTimeout(latePopTimerRef.current);
    };
  }, [commitViewChange, drainQueue]);

  const navigateTo = useCallback(
    (next: NavView, opts?: { replace?: boolean; preserveOverlays?: boolean }) => {
      if (next.kind === 'home') {
        const curDepth = depthRef.current;
        const wasNonHome = viewRef.current.kind !== 'home';
        returnStackRef.current = [];
        overlaysRef.current = [];
        commitViewChange({ kind: 'home' }, wasNonHome ? 'pop' : 'none');
        setOverlays([]);
        if (curDepth > 0 && !opts?.replace) {
          depthRef.current = 0;
          scheduleProgrammaticBack(curDepth);
        } else {
          depthRef.current = 0;
          const homeState: NavHistoryState = { __agm: 3, depth: 0, view: { kind: 'home' }, overlays: [] };
          runHistoryOp(() => window.history.replaceState(homeState, '', viewToUrl({ kind: 'home' })));
        }
        return;
      }

      const replace = Boolean(opts?.replace);
      const preserveOverlays = Boolean(opts?.preserveOverlays);
      const prevDepth = depthRef.current;
      const prevView = viewRef.current;
      const prevOverlays = overlaysRef.current;
      const prevOverlaysCount = prevOverlays.length;
      const pushDir: NavTransitionDirection = replace ? 'none' : 'push';

      overlaysRef.current = [];
      commitViewChange(next, pushDir);
      setOverlays([]);

      if (replace) {
        returnStackRef.current = [];
        // NEVER overwrite depth-0 Home base entry with a subpage (e.g. if user backed to Home while createSession was in flight)
        if (depthRef.current === 0) {
          depthRef.current = 1;
          const state: NavHistoryState = {
            __agm: 3,
            depth: 1,
            view: serializeView(next),
            overlays: [],
          };
          runHistoryOp(() => window.history.pushState(state, '', viewToUrl(next)));
          return;
        }
        const targetDepth = 1;
        const state: NavHistoryState = {
          __agm: 3,
          depth: targetDepth,
          view: serializeView(next),
          overlays: [],
        };
        if (prevOverlaysCount > 0 && depthRef.current > targetDepth) {
          const stepsBack = depthRef.current - targetDepth;
          depthRef.current = targetDepth;
          scheduleProgrammaticBack(stepsBack);
          runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(next)));
        } else {
          depthRef.current = targetDepth;
          runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(next)));
        }
        return;
      }

      // If overlays were open on the current page and caller didn't ask to preserve them,
      // replace the top overlay entry directly with the new page so Back goes to clean Home.
      if (prevOverlaysCount > 0 && !preserveOverlays) {
        returnStackRef.current = [];
        const targetDepth = 1;
        const stepsToDrop = Math.max(0, depthRef.current - targetDepth);
        depthRef.current = targetDepth;
        const state: NavHistoryState = {
          __agm: 3,
          depth: targetDepth,
          view: serializeView(next),
          overlays: [],
        };
        if (stepsToDrop > 0) {
          scheduleProgrammaticBack(stepsToDrop);
          runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(next)));
        } else {
          runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(next)));
        }
        return;
      }

      // Preserve the current page (including overlays such as home-search when preserveOverlays is true)
      // underneath the new page so Back returns right back to it.
      returnStackRef.current = [
        ...returnStackRef.current.filter((entry) => entry.depth < prevDepth),
        { depth: prevDepth, view: prevView, overlays: [...prevOverlays] },
      ];
      const nextDepth = prevDepth + 1;
      depthRef.current = nextDepth;
      const state: NavHistoryState = {
        __agm: 3,
        depth: nextDepth,
        view: serializeView(next),
        overlays: [],
      };
      runHistoryOp(() => window.history.pushState(state, '', viewToUrl(next)));
    },
    [commitViewChange, runHistoryOp, scheduleProgrammaticBack]
  );

  const navigateHome = useCallback(() => {
    const curDepth = depthRef.current;
    const wasNonHome = viewRef.current.kind !== 'home';
    returnStackRef.current = [];
    overlaysRef.current = [];
    commitViewChange({ kind: 'home' }, wasNonHome ? 'pop' : 'none');
    setOverlays([]);

    if (curDepth > 0) {
      depthRef.current = 0;
      scheduleProgrammaticBack(curDepth);
    } else {
      const homeState: NavHistoryState = {
        __agm: 3,
        depth: 0,
        view: { kind: 'home' },
        overlays: [],
      };
      runHistoryOp(() => window.history.replaceState(homeState, '', viewToUrl({ kind: 'home' })));
    }
  }, [commitViewChange, runHistoryOp, scheduleProgrammaticBack]);

  const navigateBack = useCallback(() => {
    const prevEntry = returnStackRef.current.pop();
    if (!prevEntry) {
      navigateHome();
      return;
    }
    const delta = depthRef.current - prevEntry.depth;
    depthRef.current = prevEntry.depth;
    overlaysRef.current = prevEntry.overlays;
    commitViewChange(prevEntry.view, 'pop');
    setOverlays(prevEntry.overlays);
    if (delta > 0) {
      scheduleProgrammaticBack(delta);
    } else {
      const state: NavHistoryState = {
        __agm: 3,
        depth: prevEntry.depth,
        view: serializeView(prevEntry.view),
        overlays: prevEntry.overlays,
      };
      runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(prevEntry.view)));
    }
  }, [commitViewChange, navigateHome, runHistoryOp, scheduleProgrammaticBack]);

  const pushOverlay = useCallback(
    (overlayId: string) => {
      const cur = overlaysRef.current;
      // Avoid pushing identical top overlay twice on double-tap
      if (cur[cur.length - 1] === overlayId) return;
      const nextOverlays = [...cur, overlayId];
      overlaysRef.current = nextOverlays;
      setOverlays(nextOverlays);

      const nextDepth = depthRef.current + 1;
      depthRef.current = nextDepth;
      const curView = viewRef.current;
      const state: NavHistoryState = {
        __agm: 3,
        depth: nextDepth,
        view: serializeView(curView),
        overlays: nextOverlays,
      };
      runHistoryOp(() => window.history.pushState(state, '', viewToUrl(curView)));
    },
    [runHistoryOp]
  );

  const replaceOverlay = useCallback(
    (overlayId: string) => {
      const cur = overlaysRef.current;
      if (cur.length === 0) {
        pushOverlay(overlayId);
        return;
      }
      const nextOverlays = [...cur.slice(0, -1), overlayId];
      overlaysRef.current = nextOverlays;
      setOverlays(nextOverlays);

      const curView = viewRef.current;
      const state: NavHistoryState = {
        __agm: 3,
        depth: depthRef.current,
        view: serializeView(curView),
        overlays: nextOverlays,
      };
      runHistoryOp(() => window.history.replaceState(state, '', viewToUrl(curView)));
    },
    [pushOverlay, runHistoryOp]
  );

  const popOverlay = useCallback(() => {
    const cur = overlaysRef.current;
    if (cur.length === 0) return;
    const nextOverlays = cur.slice(0, -1);
    overlaysRef.current = nextOverlays;
    setOverlays(nextOverlays);

    if (depthRef.current > 0) {
      depthRef.current -= 1;
      scheduleProgrammaticBack(1);
    }
  }, [scheduleProgrammaticBack]);

  const popOverlays = useCallback(
    (count: number) => {
      const cur = overlaysRef.current;
      const n = Math.min(Math.max(0, Math.floor(count)), cur.length);
      if (n <= 0) return;
      const nextOverlays = cur.slice(0, cur.length - n);
      overlaysRef.current = nextOverlays;
      setOverlays(nextOverlays);

      const delta = Math.min(n, depthRef.current);
      if (delta > 0) {
        depthRef.current -= delta;
        scheduleProgrammaticBack(delta);
      }
    },
    [scheduleProgrammaticBack]
  );

  const clearOverlays = useCallback(() => {
    const cur = overlaysRef.current;
    if (cur.length === 0) return;
    const count = cur.length;
    overlaysRef.current = [];
    setOverlays([]);

    const delta = Math.min(count, depthRef.current);
    if (delta > 0) {
      depthRef.current -= delta;
      scheduleProgrammaticBack(delta);
    }
  }, [scheduleProgrammaticBack]);

  const hasOverlay = useCallback(
    (prefixOrExact: string) =>
      overlays.some((o) => o === prefixOrExact || o.startsWith(`${prefixOrExact}:`)),
    [overlays]
  );

  const getOverlayParam = useCallback(
    (prefix: string): string | null => {
      for (let i = overlays.length - 1; i >= 0; i--) {
        const o = overlays[i];
        if (o.startsWith(`${prefix}:`)) {
          return o.slice(prefix.length + 1);
        }
      }
      return null;
    },
    [overlays]
  );

  // Keep the returned controller identity stable across unrelated App re-renders (streaming updates,
  // snapshot polling) so consumers' useCallback([nav]) deps — and memoized MarkdownBody children —
  // do not invalidate on every detail push.
  return useMemo(
    () => ({
      view,
      overlays,
      topOverlay: overlays.length > 0 ? overlays[overlays.length - 1] : null,
      direction,
      transitionSeq,
      hasOverlay,
      getOverlayParam,
      navigateTo,
      navigateBack,
      navigateHome,
      pushOverlay,
      replaceOverlay,
      popOverlay,
      popOverlays,
      clearOverlays,
    }),
    [
      view,
      overlays,
      direction,
      transitionSeq,
      hasOverlay,
      getOverlayParam,
      navigateTo,
      navigateBack,
      navigateHome,
      pushOverlay,
      replaceOverlay,
      popOverlay,
      popOverlays,
      clearOverlays,
    ]
  );
}
