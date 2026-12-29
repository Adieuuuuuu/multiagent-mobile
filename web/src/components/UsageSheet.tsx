import { formatResetAbsoluteTime, formatTokens, sortQuotaBuckets } from '@shared/format';
import type { ContextWindowInfo, HostSnapshot, QuotaBucket } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { ProgressRing } from './BrandIcons';

interface UsageBodyProps {
  contextWindow?: ContextWindowInfo;
  snapshot: HostSnapshot | null;
}

export function UsageBody({ contextWindow, snapshot }: UsageBodyProps) {
  const used = contextWindow?.usedTokens ?? 0;
  const max = contextWindow?.maxTokens ?? 0;
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  const free = Math.max(0, max - used);

  const allQuotas: QuotaBucket[] = [];
  if (snapshot) {
    for (const a of ['antigravity', 'codex', 'claude'] as const) {
      const qs = snapshot.agents[a]?.quotas || [];
      allQuotas.push(...qs);
    }
  }
  const grouped = new Map<string, QuotaBucket[]>();
  for (const q of allQuotas) {
    const list = grouped.get(q.group) || [];
    list.push(q);
    grouped.set(q.group, list);
  }

  return (
    <>
      {contextWindow && max > 0 && (
        <div className="usage-section">
          <div className="usage-top-row">
            <span className="usage-pct">{pct}% used</span>
            <span className="usage-tokens">
              {formatTokens(used)} of {formatTokens(max)} tokens
            </span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${Math.max(2, pct)}%` }} />
          </div>

          {typeof contextWindow.inputTokens === 'number' && (
            <div className="token-breakdown-row">
              <span className="token-dot-label">
                <span className="token-dot" style={{ background: 'var(--text)' }} />
                Input &amp; instructions
              </span>
              <span>{formatTokens(contextWindow.inputTokens)}</span>
            </div>
          )}
          {typeof contextWindow.outputTokens === 'number' && (
            <div className="token-breakdown-row">
              <span className="token-dot-label">
                <span className="token-dot" style={{ background: 'var(--text-tertiary)' }} />
                Response &amp; thinking
              </span>
              <span>{formatTokens(contextWindow.outputTokens)}</span>
            </div>
          )}
          <div className="token-breakdown-row">
            <span className="token-dot-label">
              <span
                className="token-dot"
                style={{ background: 'transparent', border: '1.5px solid var(--border-strong)' }}
              />
              Free
            </span>
            <span>{formatTokens(free)}</span>
          </div>

          {contextWindow.autoCompactLabel && (
            <div className="token-breakdown-row" style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              <span>Auto-compact</span>
              <span>
                {contextWindow.autoCompactLabel}
                {contextWindow.modelMaxTokens && contextWindow.modelMaxTokens > max
                  ? ` · Model ${formatTokens(contextWindow.modelMaxTokens)}`
                  : ''}
              </span>
            </div>
          )}
        </div>
      )}

      {contextWindow && grouped.size > 0 && <div className="sheet-divider" />}

      <div className="usage-section">
        {grouped.size === 0 ? (
          <div className="empty-state" style={{ padding: '20px 8px' }}>
            暂无实时额度数据（桌面端连接后将自动同步）
          </div>
        ) : (
          Array.from(grouped.entries()).map(([groupName, buckets]) => (
            <div key={groupName}>
              <div className="quota-group-title">{groupName}</div>
              {sortQuotaBuckets(buckets).map((b) => {
                const remPct = Math.round(b.remainingFraction * 100);
                const isLow = remPct <= 15;
                const resetLabel = formatResetAbsoluteTime(b.resetTime, b.window);
                return (
                  <div key={b.id} className="quota-row">
                    <div>
                      <div className="quota-left-title">{b.label}</div>
                      {resetLabel && <div className="quota-left-sub">{resetLabel}</div>}
                    </div>
                    <div className={`quota-right ${isLow ? 'low' : ''}`}>
                      <span>{remPct}% left</span>
                      <ProgressRing
                        fraction={b.remainingFraction}
                        size={18}
                        strokeWidth={2.4}
                        color={isLow ? 'var(--text)' : 'var(--text-secondary)'}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </>
  );
}

interface UsageSheetProps {
  open: boolean;
  contextWindow?: ContextWindowInfo;
  snapshot: HostSnapshot | null;
  onClose: () => void;
}

export function UsageSheet({ open, contextWindow, snapshot, onClose }: UsageSheetProps) {
  return (
    <BottomSheet
      open={open}
      title={contextWindow ? 'Context Window' : 'Usage & Limits'}
      centeredTitle
      showDoneButton
      testId="usage-sheet"
      onClose={onClose}
    >
      <UsageBody contextWindow={contextWindow} snapshot={snapshot} />
    </BottomSheet>
  );
}
