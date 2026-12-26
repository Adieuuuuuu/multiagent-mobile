import { useId } from 'react';
import type { AgentId } from '@shared/protocol';
import { renderProviderIconSvg } from '../provider-icons';

/** Monochrome MultiAgent three-cat stack logo */
export function AppLogo({ size = 28 }: { size?: number }) {
  return (
    <img
      src="/icons/icon-192.png"
      alt="MultiAgent"
      width={size}
      height={size}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.235),
        display: 'block',
        flexShrink: 0,
      }}
      draggable={false}
    />
  );
}

const AGENT_ICON_SRC: Record<AgentId, { src: string; label: string }> = {
  antigravity: { src: '/icons/agents/antigravity.png', label: 'Antigravity' },
  claude: { src: '/icons/agents/claude-code.png', label: 'Claude Code' },
  codex: { src: '/icons/agents/codex.png', label: 'Codex' },
};

/** Transparent, optically normalized brand icons (all 3 cut out cleanly to match Claude size) */
export function AgentLogo({ agent, size = 18 }: { agent: AgentId; size?: number }) {
  const { src, label } = AGENT_ICON_SRC[agent];
  return (
    <img
      src={src}
      alt={label}
      width={size}
      height={size}
      className={`agent-brand-img agent-brand-${agent}`}
      style={{
        width: size,
        height: size,
        objectFit: 'contain',
        display: 'block',
        flexShrink: 0,
      }}
      draggable={false}
    />
  );
}

/** Models served by Antigravity (Opus/Sonnet) are Claude models: show the Claude logo, not the host agent's. */
export function modelLogoAgent(agent: AgentId, modelName?: string): AgentId {
  return modelName && /claude|opus|sonnet|haiku/i.test(modelName) ? 'claude' : agent;
}

/**
 * Model brand logo: renders the real provider's bundled logo when the adapter resolved one
 * (e.g. a Claude Code model routed by CC Switch to DeepSeek / Kimi / Gemini), otherwise falls
 * back to the existing agent/Claude model logo.
 */
export function ModelLogo({
  agent,
  providerIcon,
  modelName,
  size = 16,
}: {
  agent: AgentId;
  providerIcon?: string;
  modelName?: string;
  size?: number;
}) {
  const icon = providerIcon ? renderProviderIconSvg(providerIcon) : null;
  if (icon) {
    return (
      <span
        className="model-provider-logo"
        aria-hidden="true"
        style={{ width: size, height: size }}
        dangerouslySetInnerHTML={{ __html: icon.svg }}
      />
    );
  }
  return <AgentLogo agent={modelLogoAgent(agent, modelName)} size={size} />;
}

/** Circular progress ring for context window, quota & pull-to-refresh */
export function ProgressRing({
  fraction,
  size = 18,
  strokeWidth = 2.2,
  color,
  trackColor = 'var(--border-strong)',
}: {
  fraction: number;
  size?: number;
  strokeWidth?: number;
  color?: string;
  trackColor?: string;
}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped);
  const stroke = color || (clamped > 0.85 ? 'var(--warn)' : 'var(--text-secondary)');
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={trackColor} strokeWidth={strokeWidth} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

export function IconSearch({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20L16.2 16.2" />
    </svg>
  );
}

export function IconSettings({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function IconFilter({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M4 6h16" />
      <path d="M7 12h10" />
      <path d="M10 18h4" />
    </svg>
  );
}

/** Group by icon: two stacked grouped rows, monochrome line style */
export function IconGroupBy({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="4" width="17" height="6.5" rx="2" />
      <path d="M7 7.25h4" />
      <rect x="3.5" y="13.5" width="17" height="6.5" rx="2" />
      <path d="M7 16.75h4" />
    </svg>
  );
}

export function IconRefresh({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

export function IconBack({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 18l-6-6 6-6" />
    </svg>
  );
}

export function IconClose({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M18 6L6 18" />
      <path d="M6 6l12 12" />
    </svg>
  );
}

export function IconMore({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5.5" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="12" cy="18.5" r="1.6" />
    </svg>
  );
}

export function IconPlus({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function IconChevron({ dir = 'down', size = 15 }: { dir?: 'down' | 'right' | 'up' | 'left'; size?: number }) {
  const rot = dir === 'right' ? -90 : dir === 'left' ? 90 : dir === 'up' ? 180 : 0;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ transform: `rotate(${rot}deg)`, transition: 'transform 0.14s ease', flexShrink: 0 }}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function IconArrowUp({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 19V5" />
      <path d="M6 11l6-6 6 6" />
    </svg>
  );
}

export function IconArrowRight({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
      <path d="M13 6l6 6-6 6" />
    </svg>
  );
}

export function IconCopy({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function IconCheck({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

/** Session action menu icons (traced from the native Antigravity long-press menu screenshots) */
export function IconMenuRename({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.4 19.6l1-4.1L16.2 4.7a2.25 2.25 0 0 1 3.2 3.2L8.5 18.6l-4.1 1z" />
      <path d="M15.4 5.5l.8-.8a2.25 2.25 0 0 1 3.2 3.2l-.8.8z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconMenuPin({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 4.5h8" />
      <path d="M9.8 4.5v6.4c0 .5-.25.9-.7 1.1L7 13a1 1 0 0 0-.6.9v.5h11.2v-.5a1 1 0 0 0-.6-.9l-2.1-1c-.45-.2-.7-.6-.7-1.1V4.5" />
      <path d="M12 14.4v6.2" />
    </svg>
  );
}

export function IconMenuUnpin({ size = 20 }: { size?: number }) {
  const maskId = `unpin-cut-${useId().replace(/:/g, '')}`;
  const slash = 'M4.4 4.4l15.2 15.2';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect x="0" y="0" width="24" height="24" fill="#fff" />
        <path d={slash} stroke="#000" strokeWidth="4.6" fill="none" strokeLinecap="round" />
      </mask>
      <g mask={`url(#${maskId})`}>
        <path d="M8 4.5h8" />
        <path d="M9.8 4.5v6.4c0 .5-.25.9-.7 1.1L7 13a1 1 0 0 0-.6.9v.5h11.2v-.5a1 1 0 0 0-.6-.9l-2.1-1c-.45-.2-.7-.6-.7-1.1V4.5" />
        <path d="M12 14.4v6.2" />
      </g>
      <path d={slash} />
    </svg>
  );
}

/** Speech bubble + check — also used as the Mark all as read icon in the Home filter popover */
export function IconMarkRead({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 20.4V6.6a2.1 2.1 0 0 1 2.1-2.1h10.8a2.1 2.1 0 0 1 2.1 2.1v5" />
      <path d="M4.5 20.4l2.3-3h4.7" />
      <path d="M13.6 17.3l2.1 2.1 4.8-5.1" />
    </svg>
  );
}

export function IconMarkUnread({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.6 4.5H6.6a2.1 2.1 0 0 0-2.1 2.1v13.8l2.3-3h10.1a2.1 2.1 0 0 0 2.1-2.1v-5.1" />
      <circle cx="18.4" cy="6.6" r="2.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconMenuArchive({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.9 4.3h8.2l3.2 4v9.5a2.2 2.2 0 0 1-2.2 2.2H6.9a2.2 2.2 0 0 1-2.2-2.2V8.3l3.2-4z" />
      <path d="M4.7 8.6h14.6" />
      <path d="M12 11v5" strokeWidth="2.1" />
      <path d="M9.4 13.4l2.6 2.6 2.6-2.6" strokeWidth="2.1" />
    </svg>
  );
}

export function IconMenuDelete({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.6 6.4h14.8" strokeWidth="2.1" />
      <path d="M9.3 6.4V5.1a1.2 1.2 0 0 1 1.2-1.2h3a1.2 1.2 0 0 1 1.2 1.2v1.3" />
      <path d="M6.7 6.4v11.2a2.2 2.2 0 0 0 2.2 2.2h6.2a2.2 2.2 0 0 0 2.2-2.2V6.4" />
      <path d="M10 10v6.2" />
      <path d="M14 10v6.2" />
    </svg>
  );
}

export function IconGauge({ size = 19 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.6 17a8.5 8.5 0 1 1 14.8 0" />
      <path d="M12 13l4-4" />
      <circle cx="12" cy="14" r="1.5" fill="currentColor" />
    </svg>
  );
}

/** Half-filled circle for Settings → Appearance */
export function IconAppearance({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="12" r="8" />
      <path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconFolder({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    </svg>
  );
}

/** Open-folder outline (distinct from the closed folder icon used for existing projects) */
export function IconFolderOpen({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

export function IconFolderPlus({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      <path d="M12 11v5" />
      <path d="M9.5 13.5h5" />
    </svg>
  );
}

export function IconFolderUp({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      <path d="M12 17v-6" />
      <path d="M9 13.5l3-3 3 3" />
    </svg>
  );
}

export function IconEye({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Permission mode shield icon matching native Antigravity composer bar */
export function IconShield({
  variant = 'check',
  size = 18,
}: {
  variant?: 'alert' | 'check' | 'lock';
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.95"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 2.8L4.5 6v5.4c0 5.1 3.2 8.9 7.5 10.4 4.3-1.5 7.5-5.3 7.5-10.4V6L12 2.8z" />
      {variant === 'alert' ? (
        <>
          <line x1="12" y1="8.2" x2="12" y2="12.8" />
          <circle cx="12" cy="15.9" r="0.9" fill="currentColor" stroke="none" />
        </>
      ) : variant === 'lock' ? (
        <>
          <rect x="9.3" y="11.2" width="5.4" height="4.4" rx="1" />
          <path d="M10.4 11.2V9.8a1.6 1.6 0 0 1 3.2 0v1.4" />
        </>
      ) : (
        <path d="M8.8 12.2l2.2 2.2 4.3-4.5" />
      )}
    </svg>
  );
}

export function IconFile({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

export function IconTerminal({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 17l6-6-6-6" />
      <path d="M12 19h8" />
    </svg>
  );
}


export function IconEdit({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
    </svg>
  );
}

export function IconSparkle({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l2.2 6.2L20 11.5l-5.8 2.3L12 20l-2.2-6.2L4 11.5l5.8-2.3L12 3z" />
    </svg>
  );
}

export function IconImage({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M21 15l-4.5-4.5L9 18" />
    </svg>
  );
}

export function IconCamera({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  );
}

export function IconDownload({ size = 19 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="M7 10l5 5 5-5" />
      <path d="M12 15V3" />
    </svg>
  );
}

export function IconFullscreenEnter({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 9V6a2 2 0 0 1 2-2h3" />
      <path d="M15 4h3a2 2 0 0 1 2 2v3" />
      <path d="M20 15v3a2 2 0 0 1-2 2h-3" />
      <path d="M9 20H6a2 2 0 0 1-2-2v-3" />
    </svg>
  );
}

export function IconFullscreenExit({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 9h3a2 2 0 0 0 2-2V4" />
      <path d="M20 9h-3a2 2 0 0 1-2-2V4" />
      <path d="M15 20v-3a2 2 0 0 1 2-2h3" />
      <path d="M9 20v-3a2 2 0 0 0-2-2H4" />
    </svg>
  );
}

export function IconShare({ size = 19 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <path d="M16 6l-4-4-4 4" />
      <path d="M12 2v13" />
    </svg>
  );
}

export function IconMonitor({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="3" width="20" height="14" rx="2.5" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  );
}

export function IconPin({ size = 17, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h1V4H7v1h1a1 1 0 0 1 1 1v4.76z" />
    </svg>
  );
}

export function IconExternalLink({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6" />
      <path d="M10 14L21 3" />
    </svg>
  );
}

/** Stacked layers / files badge icon matching Screenshot 3 & 4 top-right pill */
export function IconLayers({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 12 12 17 22 12" />
      <polyline points="2 17 12 22 22 17" />
    </svg>
  );
}

/** Animated 2x2 four-dot matrix spinner matching the native desktop/mobile four-circle loader */
export function DotsMatrixSpinner({ size = 14 }: { size?: number }) {
  return (
    <svg className="dots-matrix-spinner" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <circle className="dm-dot d1" cx="4.4" cy="4.4" r="2.2" fill="currentColor" />
      <circle className="dm-dot d2" cx="11.6" cy="4.4" r="2.2" fill="currentColor" />
      <circle className="dm-dot d3" cx="11.6" cy="11.6" r="2.2" fill="currentColor" />
      <circle className="dm-dot d4" cx="4.4" cy="11.6" r="2.2" fill="currentColor" />
    </svg>
  );
}

/** Circle check icon for completed checklist steps (Screenshot 4) */
export function IconCircleCheck({ size = 16, bold = false }: { size?: number; bold?: boolean }) {
  const sw = bold ? 2.6 : 1.9;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path d={bold ? 'M8.1 12.3l2.6 2.5 5.2-5.2' : 'M8.5 12.2l2.3 2.3 4.7-4.8'} />
    </svg>
  );
}

/** Empty circle icon for pending checklist steps (Screenshot 4) */
export function IconCircleEmpty({ size = 16, bold = false }: { size?: number; bold?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={bold ? 2.6 : 1.8}>
      <circle cx="12" cy="12" r={bold ? 9 : 8.5} />
    </svg>
  );
}

/** Warning triangle for failed steps / activity summary (Screenshots #1, #5, #6) */
export function IconWarningTriangle({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

/** Subagents icon (Screenshot #4) */
export function IconSubagents({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="7.5" r="3" />
      <path d="M3 19v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1" />
      <circle cx="17" cy="9" r="2.2" />
      <path d="M17 13.5a4 4 0 0 1 4 4v1.5" />
    </svg>
  );
}

/** Archive inbox icon (Screenshot #4) */
export function IconArchive({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 8v6" />
      <path d="M9 11.5L12 14.5l3-3" />
    </svg>
  );
}

/** Queue / Schedule clock icon for long-press Send -> 排队发送 */
export function IconClock({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15.5 14" />
    </svg>
  );
}

/** Activity pulse icon for Status grouping */
export function IconStatus({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 12.5h4l2.5-6 4.6 12 2.5-6h3.4" />
    </svg>
  );
}

/** Counterclockwise history clock icon matching native usage limit alert */
export function IconHistoryClock({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <polyline points="12 7 12 12 15.5 14" />
    </svg>
  );
}

/** Bell icon for Web Push notifications settings */
export function IconBell({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

/** Expand diagonal arrows for Turn activity sh code block (Screenshots #13, #18) */
export function IconExpand({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  );
}

/** Down arrow for scroll-to-bottom floating button (Screenshot #32) */
export function IconArrowDown({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 5v14" />
      <path d="M6 13l6 6 6-6" />
    </svg>
  );
}

/** Trash icon for deleting queued messages */
export function IconTrash({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6" />
      <path d="M8 6V4a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 4v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </svg>
  );
}

/** Side Question split-panel icon matching native menu reference */
export function IconSideQuestion({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M14 4v16" />
      <path d="M17.5 10.5h.01" />
      <path d="M17.5 14h.01" />
    </svg>
  );
}

/** Git diff / Review Changes icon matching native menu reference */
export function IconGitDiff({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M9.5 12.5h5" />
      <path d="M12 10v5" />
      <path d="M9.5 17.5h5" />
    </svg>
  );
}

/** Three horizontal grip lines for press-and-drag queue reordering */
export function IconGripLines({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M5 7.5h14" />
      <path d="M5 12h14" />
      <path d="M5 16.5h14" />
    </svg>
  );
}

/** Single crisp monochrome pull-to-refresh ring (no outer pill, no double ring, no blue) */
export function IconRefreshCircle({
  size = 24,
  progress = 1,
  spinning = false,
}: {
  size?: number;
  progress?: number;
  spinning?: boolean;
}) {
  const r = 9;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0.14, Math.min(0.82, spinning ? 0.72 : 0.16 + progress * 0.66));
  const dashOffset = c * (1 - clamped);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={spinning ? 'ptr-circle-svg spinning' : 'ptr-circle-svg'}
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r={r}
        stroke="currentColor"
        strokeWidth="2.35"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={dashOffset}
        transform={spinning ? undefined : `rotate(${-90 + progress * 240} 12 12)`}
      />
    </svg>
  );
}

export type FileIconKind =
  | 'md'
  | 'pdf'
  | 'ppt'
  | 'doc'
  | 'xls'
  | 'html'
  | 'css'
  | 'js'
  | 'ts'
  | 'react'
  | 'py'
  | 'json'
  | 'config'
  | 'db'
  | 'sh'
  | 'image'
  | 'media'
  | 'zip'
  | 'generic';

const FILE_EXT_KIND_MAP: Record<string, { kind: FileIconKind; label: string }> = {
  md: { kind: 'md', label: 'Markdown' },
  markdown: { kind: 'md', label: 'Markdown' },
  mdx: { kind: 'md', label: 'Markdown' },
  pdf: { kind: 'pdf', label: 'PDF' },
  ppt: { kind: 'ppt', label: 'PPT' },
  pptx: { kind: 'ppt', label: 'PPT' },
  potx: { kind: 'ppt', label: 'PPT' },
  ppsx: { kind: 'ppt', label: 'PPT' },
  dps: { kind: 'ppt', label: 'PPT' },
  doc: { kind: 'doc', label: 'DOC' },
  docx: { kind: 'doc', label: 'DOC' },
  wps: { kind: 'doc', label: 'DOC' },
  rtf: { kind: 'doc', label: 'DOC' },
  xls: { kind: 'xls', label: 'XLS' },
  xlsx: { kind: 'xls', label: 'XLS' },
  xlsm: { kind: 'xls', label: 'XLS' },
  et: { kind: 'xls', label: 'XLS' },
  csv: { kind: 'xls', label: 'CSV' },
  tsv: { kind: 'xls', label: 'TSV' },
  html: { kind: 'html', label: 'HTML' },
  htm: { kind: 'html', label: 'HTML' },
  xml: { kind: 'html', label: 'XML' },
  css: { kind: 'css', label: 'CSS' },
  scss: { kind: 'css', label: 'SCSS' },
  less: { kind: 'css', label: 'CSS' },
  js: { kind: 'js', label: 'JS' },
  mjs: { kind: 'js', label: 'JS' },
  cjs: { kind: 'js', label: 'JS' },
  ts: { kind: 'ts', label: 'TS' },
  mts: { kind: 'ts', label: 'TS' },
  cts: { kind: 'ts', label: 'TS' },
  tsx: { kind: 'react', label: 'TSX' },
  jsx: { kind: 'react', label: 'JSX' },
  py: { kind: 'py', label: 'PY' },
  pyw: { kind: 'py', label: 'PY' },
  ipynb: { kind: 'py', label: 'PY' },
  json: { kind: 'json', label: 'JSON' },
  jsonc: { kind: 'json', label: 'JSON' },
  jsonl: { kind: 'json', label: 'JSONL' },
  toml: { kind: 'config', label: 'TOML' },
  yaml: { kind: 'config', label: 'YAML' },
  yml: { kind: 'config', label: 'YAML' },
  ini: { kind: 'config', label: 'INI' },
  conf: { kind: 'config', label: 'CONF' },
  sqlite: { kind: 'db', label: 'DB' },
  sqlite3: { kind: 'db', label: 'DB' },
  db: { kind: 'db', label: 'DB' },
  sql: { kind: 'db', label: 'SQL' },
  sh: { kind: 'sh', label: 'SH' },
  bash: { kind: 'sh', label: 'SH' },
  zsh: { kind: 'sh', label: 'SH' },
  ps1: { kind: 'sh', label: 'PS1' },
  bat: { kind: 'sh', label: 'BAT' },
  cmd: { kind: 'sh', label: 'CMD' },
  png: { kind: 'image', label: 'IMG' },
  jpg: { kind: 'image', label: 'IMG' },
  jpeg: { kind: 'image', label: 'IMG' },
  webp: { kind: 'image', label: 'IMG' },
  gif: { kind: 'image', label: 'IMG' },
  svg: { kind: 'image', label: 'SVG' },
  ico: { kind: 'image', label: 'IMG' },
  bmp: { kind: 'image', label: 'IMG' },
  mp4: { kind: 'media', label: 'VIDEO' },
  mov: { kind: 'media', label: 'VIDEO' },
  webm: { kind: 'media', label: 'VIDEO' },
  mp3: { kind: 'media', label: 'AUDIO' },
  wav: { kind: 'media', label: 'AUDIO' },
  m4a: { kind: 'media', label: 'AUDIO' },
  zip: { kind: 'zip', label: 'ZIP' },
  rar: { kind: 'zip', label: 'ZIP' },
  '7z': { kind: 'zip', label: 'ZIP' },
  tar: { kind: 'zip', label: 'ZIP' },
  gz: { kind: 'zip', label: 'ZIP' },
  zst: { kind: 'zip', label: 'ZIP' },
};

export function resolveFileIconMeta(nameOrPath: string): { kind: FileIconKind; label: string } {
  const cleaned = (nameOrPath || '')
    .trim()
    .replace(/#L?\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .split(/[?#]/)[0];
  const base = cleaned.split(/[\\/]/).pop() || cleaned;
  const lower = base.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  return FILE_EXT_KIND_MAP[ext] || { kind: 'generic', label: ext ? ext.toUpperCase().slice(0, 4) : 'FILE' };
}

/**
 * Colored pure-SVG file-type icons (Antigravity desktop-inspired, zero gray pill/box container).
 * Explicitly kept colorful per user request for instant visual file-type recognition across all 3 agents.
 */
export function FileTypeIcon({
  name,
  size = 15,
  className,
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const { kind } = resolveFileIconMeta(name);
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className,
    'aria-hidden': true as const,
    'data-file-icon': kind,
  };

  switch (kind) {
    case 'md':
      // Antigravity-style blue M↓ symbol
      return (
        <svg {...common}>
          <path
            d="M3.2 16.8V7.2h2.4l2.7 3.8 2.7-3.8h2.4v9.6h-2.3v-5.7l-2.8 3.9-2.8-3.9v5.7H3.2z"
            fill="#4F8CF7"
          />
          <path
            d="M18.2 7.2v6.4l-2-2-1.5 1.5 4.5 4.4 4.4-4.4-1.5-1.5-1.9 2V7.2h-2z"
            fill="#4F8CF7"
          />
        </svg>
      );
    case 'html':
      // Antigravity-style orange </> symbol
      return (
        <svg {...common}>
          <path d="M8.5 7.5L3.2 12l5.3 4.5" stroke="#E45C2E" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M15.5 7.5L20.8 12l-5.3 4.5" stroke="#E45C2E" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M13.6 6.2l-3.2 11.6" stroke="#E45C2E" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case 'py':
      // Dual-tone Python snakes (frameless)
      return (
        <svg {...common}>
          <path
            d="M11.9 3C8.5 3 8.8 4.5 8.8 4.5V7h3.2v.8H6.5S4 7.5 4 11.2c0 3.7 2.2 3.6 2.2 3.6h1.3v-1.8s-.1-2.2 2.2-2.2h3.7s2.1 0 2.1-2V5.3S15.8 3 11.9 3zm-1.8 1.4a.85.85 0 1 1 0 1.7.85.85 0 0 1 0-1.7z"
            fill="#3584B5"
          />
          <path
            d="M12.1 21c3.4 0 3.1-1.5 3.1-1.5V17H12v-.8h5.5s2.5.3 2.5-3.4c0-3.7-2.2-3.6-2.2-3.6h-1.3V11s.1 2.2-2.2 2.2h-3.7s-2.1 0-2.1 2v3.5S8.2 21 12.1 21zm1.8-1.4a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7z"
            fill="#E5B62C"
          />
        </svg>
      );
    case 'ppt':
      // Microsoft 365 PowerPoint-style layered coral pie circle + deep-orange P tile
      return (
        <svg {...common}>
          <circle cx="13.2" cy="12" r="8.8" fill="#C43E1C" />
          <path d="M13.2 3.2A8.8 8.8 0 0 0 4.4 12h8.8V3.2z" fill="#ED6C47" />
          <path d="M13.2 3.2A8.8 8.8 0 0 1 22 12h-8.8V3.2z" fill="#FF8F6B" />
          <rect x="7" y="7" width="6.8" height="11.2" rx="1.6" fill="#000" fillOpacity="0.2" />
          <rect x="2" y="6.5" width="11" height="11" rx="2.1" fill="#B73518" />
          <path
            d="M5.6 14.8V9.2h2.4c1.2 0 1.9.7 1.9 1.75S9.2 12.7 8 12.7H5.6"
            stroke="#fff"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'doc':
      // Microsoft 365 Word-style layered blue bands + deep-blue W tile
      return (
        <svg {...common}>
          <rect x="7.5" y="3" width="14" height="18" rx="2.2" fill="#103F91" />
          <path d="M9.7 3h9.6A2.2 2.2 0 0 1 21.5 5.2V7.5h-14V5.2A2.2 2.2 0 0 1 9.7 3z" fill="#41A5EE" />
          <rect x="7.5" y="7.5" width="14" height="4.5" fill="#2B7CD3" />
          <rect x="7.5" y="12" width="14" height="4.5" fill="#185ABD" />
          <rect x="7.5" y="7" width="6.3" height="11.2" rx="1.6" fill="#000" fillOpacity="0.2" />
          <rect x="2" y="6.5" width="11" height="11" rx="2.1" fill="#185ABD" />
          <path
            d="M4.2 9.5l1.35 5.1L7.5 10.7l1.95 3.9 1.35-5.1"
            stroke="#fff"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'xls':
      // Microsoft 365 Excel-style layered emerald grid + deep-green X tile
      return (
        <svg {...common}>
          <rect x="7.5" y="3" width="14" height="18" rx="2.2" fill="#185C37" />
          <path d="M9.7 3h4.8v6H7.5V5.2A2.2 2.2 0 0 1 9.7 3z" fill="#21A366" />
          <path d="M14.5 3h4.8A2.2 2.2 0 0 1 21.5 5.2V9h-7V3z" fill="#33C481" />
          <rect x="7.5" y="9" width="7" height="6" fill="#107C41" />
          <rect x="14.5" y="9" width="7" height="6" fill="#21A366" />
          <path d="M14.5 15h7v3.8a2.2 2.2 0 0 1-2.2 2.2h-4.8v-6z" fill="#107C41" />
          <rect x="7.5" y="7" width="6.3" height="11.2" rx="1.6" fill="#000" fillOpacity="0.2" />
          <rect x="2" y="6.5" width="11" height="11" rx="2.1" fill="#107C41" />
          <path d="M5.1 9.4l4.8 5.2M9.9 9.4l-4.8 5.2" stroke="#fff" strokeWidth="1.95" strokeLinecap="round" />
        </svg>
      );
    case 'pdf':
      // Folded red document outline + crisp crimson PDF ribbon badge (Option B)
      return (
        <svg {...common}>
          <path
            d="M6.5 2.5h7.3L18.5 7.2V20a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 20V4a1.5 1.5 0 0 1 1-1.5z"
            fill="#DC2626"
            fillOpacity="0.10"
            stroke="#DC2626"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
          <path
            d="M13.6 2.5V7.3h4.9"
            stroke="#DC2626"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="2.5" y="11" width="19" height="7.6" rx="1.8" fill="#DC2626" />
          <path
            d="M5.1 17V12.6h1.6c.9 0 1.4.5 1.4 1.25S7.6 15.1 6.7 15.1H5.1"
            stroke="#fff"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M10.4 17V12.6h1.35c1.25 0 2.05.85 2.05 2.2s-.8 2.2-2.05 2.2H10.4z"
            stroke="#fff"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M16.1 17V12.6h2.7M16.1 14.75h2.1"
            stroke="#fff"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'image':
      // Antigravity-style purple image frame icon
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="3" stroke="#9B6EF3" strokeWidth="1.9" fill="#9B6EF3" fillOpacity="0.14" />
          <circle cx="8.8" cy="9.2" r="1.55" fill="#9B6EF3" />
          <path d="M4.8 17.5l4.4-4.5 3.1 3 2.5-2.6 4.4 4.1" stroke="#9B6EF3" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'json':
      // Antigravity-style amber braces {}
      return (
        <svg {...common}>
          <path
            d="M8.5 5C6.8 5 6 5.9 6 7.4v2.3c0 1-.6 1.8-1.8 2.3 1.2.5 1.8 1.3 1.8 2.3v2.3C6 18.1 6.8 19 8.5 19"
            stroke="#E5A21B"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M15.5 5c1.7 0 2.5.9 2.5 2.4v2.3c0 1 .6 1.8 1.8 2.3-1.2.5-1.8 1.3-1.8 2.3v2.3c0 1.5-.8 2.4-2.5 2.4"
            stroke="#E5A21B"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'config':
      // Symmetric 8-tooth slate gear centered mathematically at (12, 12) (toml / yaml / ini)
      return (
        <svg {...common}>
          <path
            d="M10.56 5.56L10.7 3.09L13.3 3.09L13.44 5.56L15.54 6.43L17.38 4.78L19.22 6.62L17.57 8.46L18.44 10.56L20.91 10.7L20.91 13.3L18.44 13.44L17.57 15.54L19.22 17.38L17.38 19.22L15.54 17.57L13.44 18.44L13.3 20.91L10.7 20.91L10.56 18.44L8.46 17.57L6.62 19.22L4.78 17.38L6.43 15.54L5.56 13.44L3.09 13.3L3.09 10.7L5.56 10.56L6.43 8.46L4.78 6.62L6.62 4.78L8.46 6.43Z"
            fill="#7B8BA1"
            fillOpacity="0.16"
            stroke="#7B8BA1"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="2.9" stroke="#7B8BA1" strokeWidth="1.75" />
        </svg>
      );
    case 'db':
      // Antigravity-style rose database cylinder (sqlite / db / sql)
      return (
        <svg {...common}>
          <ellipse cx="12" cy="6.5" rx="7" ry="2.8" fill="#E66996" fillOpacity="0.2" stroke="#E66996" strokeWidth="1.9" />
          <path d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11" stroke="#E66996" strokeWidth="1.9" />
          <path d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8" stroke="#E66996" strokeWidth="1.8" />
        </svg>
      );
    case 'ts':
      // Frameless bold geometric TS monogram (matches frameless MD M↓ style)
      return (
        <svg {...common}>
          <path d="M3.1 7h8.2M7.2 7v10.5" stroke="#3B82D6" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
          <path
            d="M19.8 8.4c-.7-1-1.9-1.6-3.3-1.6-1.9 0-3.2 1-3.2 2.5 0 1.6 1.2 2.3 3.3 2.8 2.2.5 3.5 1.3 3.5 3 0 1.6-1.4 2.5-3.5 2.5-1.6 0-2.9-.6-3.7-1.7"
            stroke="#3B82D6"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'react':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="2.1" fill="#00B8D9" />
          <ellipse cx="12" cy="12" rx="9" ry="3.7" stroke="#00B8D9" strokeWidth="1.7" />
          <ellipse cx="12" cy="12" rx="9" ry="3.7" stroke="#00B8D9" strokeWidth="1.7" transform="rotate(60 12 12)" />
          <ellipse cx="12" cy="12" rx="9" ry="3.7" stroke="#00B8D9" strokeWidth="1.7" transform="rotate(120 12 12)" />
        </svg>
      );
    case 'js':
      // Frameless bold geometric JS monogram (matches frameless MD M↓ style)
      return (
        <svg {...common}>
          <path
            d="M9.6 6.8v7.8c0 1.9-1.2 3-3 3-1.2 0-2.1-.6-2.7-1.4"
            stroke="#E5A910"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M19.7 8.4c-.7-1-1.9-1.6-3.3-1.6-1.9 0-3.2 1-3.2 2.5 0 1.6 1.2 2.3 3.3 2.8 2.2.5 3.5 1.3 3.5 3 0 1.6-1.4 2.5-3.5 2.5-1.6 0-2.9-.6-3.7-1.7"
            stroke="#E5A910"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'css':
      return (
        <svg {...common}>
          <path d="M6.5 8.5h11M5.5 15.5h11M9.5 5l-2 14M16.5 5l-2 14" stroke="#3B82F6" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
    case 'sh':
      return (
        <svg {...common}>
          <path d="M4.5 7.5L10 12l-5.5 4.5" stroke="#22A559" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.5 16.5h7" stroke="#22A559" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
      );
    case 'media':
      // Translucent violet play-circle badge
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.8" fill="#8B5CF6" fillOpacity="0.14" stroke="#8B5CF6" strokeWidth="1.85" />
          <path d="M10 8.8l5.8 3.2L10 15.2V8.8z" fill="#8B5CF6" />
        </svg>
      );
    case 'zip':
      // Outlined warm-amber archive document with zipper teeth
      return (
        <svg {...common}>
          <path
            d="M6.5 3h7.3L19 8.2V19.5A1.5 1.5 0 0 1 17.5 21h-11A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z"
            fill="#D48A28"
            fillOpacity="0.14"
            stroke="#D48A28"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path d="M13.6 3v5.3H19" stroke="#D48A28" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M10.2 6.8h1.7M12.1 9.6h1.7M10.2 12.4h1.7" stroke="#D48A28" strokeWidth="1.7" strokeLinecap="round" />
          <rect x="10.2" y="14.9" width="3.6" height="3.2" rx="0.9" fill="#D48A28" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <path
            d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"
            stroke="#6B85A8"
            strokeWidth="1.85"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="#6B85A8"
            fillOpacity="0.12"
          />
          <path d="M14 3v5h5" stroke="#6B85A8" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
  }
}

/**
 * Colored SVG file-type icon for deliverable cards, FilesSheet, OutputFilesSheet & FileViewerSheet.
 * Directly renders the colored SVG without wrapping it in a gray box.
 */
export function FileTypeBadge({ name, size = 20 }: { name: string; size?: number }) {
  const meta = resolveFileIconMeta(name);
  return (
    <span
      className={`file-type-badge file-type-${meta.kind}`}
      data-file-type={meta.kind}
      aria-label={meta.label}
      title={meta.label}
    >
      <FileTypeIcon name={name} size={size} />
    </span>
  );
}

export type MarkdownAlertKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

/** Colored GitHub/Antigravity alert icons (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`). */
export function AlertTypeIcon({ kind, size = 15 }: { kind: MarkdownAlertKind; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '2',
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: `md-alert-icon md-alert-icon-${kind.toLowerCase()}`,
    'aria-hidden': true as const,
  };
  if (kind === 'NOTE') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="9.2" />
        <line x1="12" y1="11.2" x2="12" y2="16.2" />
        <circle cx="12" cy="8.1" r="1" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === 'TIP') {
    return (
      <svg {...common}>
        <path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.7 10.7c.7.6 1.2 1.4 1.3 2.3h4.8c.1-.9.6-1.7 1.3-2.3A6 6 0 0 0 12 3z" />
      </svg>
    );
  }
  if (kind === 'IMPORTANT') {
    return (
      <svg {...common}>
        <path d="M5 4.5h14a1.5 1.5 0 0 1 1.5 1.5v9.5A1.5 1.5 0 0 1 19 17h-5.5L9 20.5V17H5a1.5 1.5 0 0 1-1.5-1.5V6A1.5 1.5 0 0 1 5 4.5z" />
        <line x1="12" y1="8.2" x2="12" y2="11.8" />
        <circle cx="12" cy="14.2" r="0.9" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === 'WARNING') {
    return (
      <svg {...common}>
        <path d="M10.3 4.2L2.4 18a1.9 1.9 0 0 0 1.65 2.85h15.9A1.9 1.9 0 0 0 21.6 18L13.7 4.2a1.9 1.9 0 0 0-3.4 0z" />
        <line x1="12" y1="9.6" x2="12" y2="14.1" />
        <circle cx="12" cy="17.2" r="1" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  // CAUTION
  return (
    <svg {...common}>
      <polygon points="8.2 3 15.8 3 21 8.2 21 15.8 15.8 21 8.2 21 3 15.8 3 8.2 8.2 3" />
      <line x1="12" y1="8.2" x2="12" y2="13" />
      <circle cx="12" cy="16.2" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Task step bar leading icon matching native Antigravity mobile app:
 * - done: bold circle check (`✓` in circle) matching bold "N/N steps" headline
 * - running: monochrome 2x2 four-dot rotating/chasing wave (no blue ring!)
 * - paused: monochrome proportional ring with pause bars `||`
 * - failed: amber warning triangle
 */
export function TaskProgressIcon({
  done,
  total,
  mode,
  size = 17,
}: {
  done: number;
  total: number;
  mode: 'done' | 'running' | 'paused' | 'failed';
  size?: number;
}) {
  if (mode === 'done') return <IconCircleCheck size={size} bold />;
  if (mode === 'failed') return <IconWarningTriangle size={size - 1} />;
  if (mode === 'running') return <DotsMatrixSpinner size={Math.max(14, size - 1)} />;
  const frac = total > 0 ? Math.max(0.06, Math.min(1, done / total)) : 0.15;
  const r = 7.2;
  const c = 2 * Math.PI * r;
  const dashOffset = c * (1 - frac);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      className={`task-progress-svg ${mode}`}
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.8" />
      <circle
        cx="10"
        cy="10"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeDasharray={c}
        strokeDashoffset={dashOffset}
        strokeLinecap="round"
        transform="rotate(-90 10 10)"
      />
      <rect x="7.7" y="7" width="1.6" height="6" rx="0.6" fill="currentColor" />
      <rect x="10.7" y="7" width="1.6" height="6" rx="0.6" fill="currentColor" />
    </svg>
  );
}
