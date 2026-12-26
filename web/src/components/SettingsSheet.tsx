import { useEffect, useState } from 'react';
import type { HostSnapshot } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { IconAppearance, IconBack, IconChevron, IconGauge } from './BrandIcons';
import type { ConnectionState } from './DevicesSheet';
import { UsageBody } from './UsageSheet';

export type ThemeMode = 'auto' | 'light' | 'dark';

interface SettingsSheetProps {
  open: boolean;
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  theme: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  onLogout: () => void;
  onClose: () => void;
}

type SettingsPage = 'main' | 'usage' | 'appearance';

const THEME_OPTIONS: { mode: ThemeMode; label: string }[] = [
  { mode: 'auto', label: 'System' },
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' },
];

const THEME_LABEL: Record<ThemeMode, string> = {
  auto: 'System',
  light: 'Light',
  dark: 'Dark',
};

export function SettingsSheet({
  open,
  snapshot,
  connectionState,
  theme,
  onChangeTheme,
  onLogout,
  onClose,
}: SettingsSheetProps) {
  const [page, setPage] = useState<SettingsPage>('main');

  useEffect(() => {
    if (open) setPage('main');
  }, [open]);

  const statusText =
    connectionState === 'connected'
      ? 'Connected'
      : connectionState === 'connecting'
        ? 'Connecting...'
        : 'Offline (Cached)';

  const title = page === 'main' ? 'Settings' : page === 'usage' ? 'Usage' : 'Appearance';

  const headerLeft =
    page === 'main' ? undefined : (
      <button
        type="button"
        className="sheet-back-circle"
        aria-label="Back"
        data-testid="settings-back-btn"
        onClick={() => setPage('main')}
      >
        <IconBack size={17} />
      </button>
    );

  return (
    <BottomSheet
      open={open}
      title={title}
      centeredTitle
      showDoneButton
      headerLeft={headerLeft}
      testId="settings-sheet"
      onClose={onClose}
    >
      {page === 'main' && (
        <div className="settings-page" data-testid="settings-main-page">
          <div className="settings-group">
            <button
              type="button"
              className="settings-row"
              data-testid="settings-usage-row"
              onClick={() => setPage('usage')}
            >
              <span className="settings-row-icon">
                <IconGauge size={19} />
              </span>
              <span className="settings-row-label">Usage</span>
              <span className="settings-row-chevron">
                <IconChevron dir="right" size={14} />
              </span>
            </button>
            <div className="settings-row-divider" />
            <button
              type="button"
              className="settings-row"
              data-testid="settings-appearance-row"
              onClick={() => setPage('appearance')}
            >
              <span className="settings-row-icon">
                <IconAppearance size={18} />
              </span>
              <span className="settings-row-label">Appearance</span>
              <span className="settings-row-value">{THEME_LABEL[theme]}</span>
              <span className="settings-row-chevron">
                <IconChevron dir="right" size={14} />
              </span>
            </button>
          </div>

          <div className="settings-group-label">Connected computer</div>
          <div className="settings-group settings-computer-card" data-testid="settings-computer-card">
            <div className="settings-computer-main">
              <span className={`conn-dot ${connectionState}`} />
              <div className="settings-computer-meta">
                <div className="settings-computer-name">{snapshot?.hostName || 'Desktop Bridge'}</div>
                <div className="settings-computer-status">{statusText}</div>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="settings-group settings-row settings-row-danger"
            data-testid="settings-logout-btn"
            onClick={() => {
              onClose();
              onLogout();
            }}
          >
            <span className="settings-row-label">Log Out</span>
          </button>
        </div>
      )}

      {page === 'usage' && (
        <div className="settings-page" data-testid="settings-usage-page">
          <UsageBody snapshot={snapshot} />
        </div>
      )}

      {page === 'appearance' && (
        <div className="settings-page" data-testid="settings-appearance-page">
          <div className="settings-group-label">Theme</div>
          <div className="settings-segmented" role="radiogroup" aria-label="Theme">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.mode}
                type="button"
                role="radio"
                aria-checked={theme === opt.mode}
                className={`settings-seg-btn ${theme === opt.mode ? 'active' : ''}`}
                data-testid={`theme-option-${opt.mode}`}
                onClick={() => onChangeTheme(opt.mode)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="settings-page-note">
            {theme === 'auto'
              ? 'Follows your device appearance automatically.'
              : theme === 'light'
                ? 'Always use the light appearance.'
                : 'Always use the dark appearance.'}
          </div>
        </div>
      )}
    </BottomSheet>
  );
}
