import { useLayoutEffect, type RefObject } from 'react';
import { SIDEBAR_WIDTH_MIN } from './useWideLayout';

/** Gap between pills in the wide sidebar agent filter row (px). */
export const SIDEBAR_FILTER_GAP_PX = 3;
/** Horizontal padding of the sidebar agent filter row (px). */
export const SIDEBAR_FILTER_ROW_PAD_X_PX = 8;
/** Gap between the agent logo and its text label when the label is shown (px). */
export const SIDEBAR_FILTER_LOGO_GAP_PX = 4;
/**
 * "All" is a fixed capsule at every sidebar width. At the minimum sidebar width (240px) the four
 * pills split the row equally, so this equals (240 - 2*8 - 3*3) / 4 = 53px.
 */
export const SIDEBAR_FILTER_ALL_WIDTH_PX = Math.floor(
  (SIDEBAR_WIDTH_MIN - SIDEBAR_FILTER_ROW_PAD_X_PX * 2 - SIDEBAR_FILTER_GAP_PX * 3) / 4
);
/** Labels stay fully hidden until a pill is 2px wider than the equal-share minimum capsule. */
export const SIDEBAR_FILTER_LABEL_START_PX = SIDEBAR_FILTER_ALL_WIDTH_PX + 2;

export interface SidebarFilterPillMetrics {
  naturalWidth: number;
  minWidth: number;
}

export interface SidebarFilterLayout {
  allWidth: number;
  agentWidths: number[];
  /** 0 = icon only, 1 = full label; linear between SIDEBAR_FILTER_ALL_WIDTH_PX and naturalWidth. */
  labelOpacities: number[];
}

/**
 * Dynamic layout for the sidebar All / Antigravity / Claude / Codex pills:
 * - "All" keeps a fixed capsule width (it matches the agent icon pills at the minimum sidebar width).
 * - Agent pills share the remaining row equally (water-filling), shrinking smoothly down to their
 *   icon-only minimum and capping at their natural (logo + full label) width.
 * - Labels fade in linearly from 0 at the "All" capsule width to 1 at the pill's natural width.
 */
export function computeSidebarFilterLayout(
  rowContentWidth: number,
  agents: SidebarFilterPillMetrics[],
  opts: { gap?: number; allWidth?: number } = {}
): SidebarFilterLayout {
  const gap = opts.gap ?? SIDEBAR_FILTER_GAP_PX;
  const allWidth = opts.allWidth ?? SIDEBAR_FILTER_ALL_WIDTH_PX;
  const available = Math.max(0, rowContentWidth - allWidth - gap * agents.length);
  const widths = agents.map(() => 0);
  let remaining = available;
  const active = agents.map((_, i) => i);
  while (active.length > 0) {
    const share = remaining / active.length;
    let cappedAny = false;
    for (let k = active.length - 1; k >= 0; k--) {
      const idx = active[k];
      const nat = Math.max(agents[idx].minWidth, agents[idx].naturalWidth);
      if (share >= nat) {
        widths[idx] = nat;
        remaining -= nat;
        active.splice(k, 1);
        cappedAny = true;
      }
    }
    if (!cappedAny) {
      for (const idx of active) widths[idx] = Math.max(agents[idx].minWidth, share);
      break;
    }
  }
  const fadeStart = allWidth + (SIDEBAR_FILTER_LABEL_START_PX - SIDEBAR_FILTER_ALL_WIDTH_PX);
  const labelOpacities = agents.map((agent, i) => {
    const span = agent.naturalWidth - fadeStart;
    if (span <= 0) return 1;
    return Math.min(1, Math.max(0, (widths[i] - fadeStart) / span));
  });
  return {
    allWidth,
    agentWidths: widths.map((w) => Math.round(w * 100) / 100),
    labelOpacities: labelOpacities.map((o) => Math.round(o * 1000) / 1000),
  };
}

/**
 * Applies computeSidebarFilterLayout to the mounted sidebar filter row whenever its width changes
 * (sidebar drag, rotation, font load). Only active in the wide sidebar variant.
 */
export function useSidebarFilterPills(enabled: boolean, rowRef: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const row = rowRef.current;
    if (!row) return undefined;
    let raf = 0;

    const pills = () => Array.from(row.querySelectorAll<HTMLButtonElement>('.filter-pill'));

    const clearInline = () => {
      for (const pill of pills()) {
        pill.style.width = '';
        const label = pill.querySelector<HTMLElement>('.filter-pill-label');
        if (label) {
          label.style.opacity = '';
          label.style.maxWidth = '';
          label.style.marginLeft = '';
        }
      }
    };

    const layout = () => {
      const all = pills();
      if (all.length !== 4) return;
      // Reset inline sizing so intrinsic label widths can be measured before re-applying.
      clearInline();
      const rowStyle = getComputedStyle(row);
      const padL = parseFloat(rowStyle.paddingLeft) || 0;
      const padR = parseFloat(rowStyle.paddingRight) || 0;
      const gap = parseFloat(rowStyle.columnGap || rowStyle.gap) || SIDEBAR_FILTER_GAP_PX;
      const rowContentWidth = Math.max(0, row.clientWidth - padL - padR);
      const agents = all.slice(1).map((pill) => {
        const cs = getComputedStyle(pill);
        const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const border = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
        const logo = pill.querySelector('img');
        const logoW = logo ? Math.round(logo.getBoundingClientRect().width) : 0;
        const labelEl = pill.querySelector<HTMLElement>('.filter-pill-label');
        const labelW = labelEl ? Math.round(labelEl.getBoundingClientRect().width) : 0;
        const minWidth = Math.round(pad + border + logoW);
        const naturalWidth = minWidth + (labelW > 0 ? SIDEBAR_FILTER_LOGO_GAP_PX + labelW : 0);
        return { pill, labelEl, labelW, minWidth, naturalWidth };
      });
      const result = computeSidebarFilterLayout(rowContentWidth, agents, { gap, allWidth: SIDEBAR_FILTER_ALL_WIDTH_PX });
      all[0].style.width = `${result.allWidth}px`;
      agents.forEach((agent, i) => {
        const w = Math.max(agent.minWidth, result.agentWidths[i] ?? agent.minWidth);
        agent.pill.style.width = `${w}px`;
        const t = result.labelOpacities[i] ?? 0;
        if (agent.labelEl) {
          agent.labelEl.style.opacity = String(t);
          agent.labelEl.style.maxWidth = `${Math.round(agent.labelW * t)}px`;
          agent.labelEl.style.marginLeft = `${Math.round(SIDEBAR_FILTER_LOGO_GAP_PX * t)}px`;
        }
      });
    };

    const schedule = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        layout();
      });
    };

    layout();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(row);
    }
    window.addEventListener('resize', schedule);
    try {
      document.fonts?.ready?.then(schedule).catch(() => {});
    } catch {
      // ignore font loading API absence
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      clearInline();
    };
  }, [enabled, rowRef]);
}
