import { useEffect, useState } from 'react';
import type { HostSnapshot } from '@shared/protocol';
import { api } from '../api';
import { getActiveDevice } from '../devices';
import { arrayBufferToBase64Url, urlBase64ToUint8Array } from '../push';
import { BottomSheet } from './BottomSheet';
import { IconAppearance, IconBack, IconBell, IconChevron, IconGauge } from './BrandIcons';
import type { ConnectionState } from './DevicesSheet';
import { UsageBody } from './UsageSheet';

export type ThemeMode = 'auto' | 'light' | 'dark';

interface SettingsSheetProps {
  open: boolean;
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  theme: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  onNotify: (msg: string) => void;
  onLogout: () => void;
  onClose: () => void;
}

type SettingsPage = 'main' | 'usage' | 'appearance' | 'notifications';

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
  onNotify,
  onLogout,
  onClose,
}: SettingsSheetProps) {
  const [page, setPage] = useState<SettingsPage>('main');
  const isRemoteDevice = Boolean(getActiveDevice());
  const pushSupported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission>(
    pushSupported ? Notification.permission : 'default'
  );

  useEffect(() => {
    if (open) setPage('main');
  }, [open]);

  useEffect(() => {
    if (!open || !pushSupported || isRemoteDevice) {
      if (isRemoteDevice) setPushSubscribed(false);
      return;
    }
    setPushPermission(Notification.permission);
    let active = true;
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => {
        if (active) setPushSubscribed(Boolean(sub));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, pushSupported]);

  const enablePush = async () => {
    if (!pushSupported || pushBusy || isRemoteDevice) return;
    setPushBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setPushPermission(perm);
      if (perm !== 'granted') {
        onNotify('未授予系统通知权限，请在浏览器/系统设置中开启通知');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api.getVapidPublicKey();
      const appKey = urlBase64ToUint8Array(publicKey);
      let existing = await reg.pushManager.getSubscription();
      if (existing) {
        const existingKey = arrayBufferToBase64Url(existing.options?.applicationServerKey ?? null);
        if (existingKey && existingKey !== publicKey) {
          await existing.unsubscribe().catch(() => {});
          existing = null;
        }
      }
      const sub =
        existing ||
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey.buffer.slice(
            appKey.byteOffset,
            appKey.byteOffset + appKey.byteLength
          ) as ArrayBuffer,
        }));
      const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
      const auth = arrayBufferToBase64Url(sub.getKey('auth'));
      await api.subscribePush({
        endpoint: sub.endpoint,
        keys: { p256dh, auth },
      });
      setPushSubscribed(true);
      onNotify('已开启系统通知（任务完成 / 需要回复）');
    } catch (err) {
      onNotify(err instanceof Error ? `开启通知失败：${err.message}` : '开启通知失败');
    } finally {
      setPushBusy(false);
    }
  };

  const disablePush = async () => {
    if (!pushSupported || pushBusy || isRemoteDevice) return;
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        const ep = existing.endpoint;
        await existing.unsubscribe().catch(() => {});
        await api.unsubscribePush({ endpoint: ep }).catch(() => {});
      }
      setPushSubscribed(false);
      onNotify('已关闭系统通知');
    } finally {
      setPushBusy(false);
    }
  };

  const handleTestPush = async () => {
    if (pushTestBusy) return;
    setPushTestBusy(true);
    try {
      const res = await api.testPush();
      if (res.ok) {
        onNotify(`已发送测试通知 (${res.sent} 台设备)`);
      } else {
        onNotify(res.errors[0] ? `推送失败：${res.errors[0]}` : '暂无有效订阅设备');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '发送测试通知失败');
    } finally {
      setPushTestBusy(false);
    }
  };

  const statusText =
    connectionState === 'connected'
      ? 'Connected'
      : connectionState === 'connecting'
        ? 'Connecting...'
        : 'Offline (Cached)';

  const title =
    page === 'main'
      ? 'Settings'
      : page === 'usage'
        ? 'Usage'
        : page === 'appearance'
          ? 'Appearance'
          : 'Notifications';

  const notificationsNote = isRemoteDevice
    ? 'Notifications are bound to each computer’s own PWA origin. Switch back to the local computer, or open this computer’s own URL directly, to manage its system notifications.'
    : !pushSupported
    ? "System notifications aren't supported in this browser. Use Chrome and add MultiAgent to your home screen."
    : pushPermission === 'denied'
      ? 'Notifications are blocked. Allow them for Chrome / MultiAgent in system settings, then try again.'
      : pushSubscribed
        ? 'You will get a system notification when a task finishes or needs your reply. Tap it to open that session directly. Background delivery goes through Google FCM, so the phone must be able to reach Google.'
        : 'Get a system notification when a task finishes or needs your reply. Tap the notification to open the session directly in MultiAgent.';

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
            <div className="settings-row-divider" />
            <button
              type="button"
              className="settings-row"
              data-testid="settings-notifications-row"
              onClick={() => setPage('notifications')}
            >
              <span className="settings-row-icon">
                <IconBell size={18} />
              </span>
              <span className="settings-row-label">Notifications</span>
              <span className="settings-row-value">{pushSubscribed ? 'On' : 'Off'}</span>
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

      {page === 'notifications' && (
        <div className="settings-page" data-testid="settings-notifications-page">
          <div className="settings-group-label">System notifications</div>
          <div
            className="settings-segmented settings-segmented-2"
            role="radiogroup"
            aria-label="System notifications"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!pushSubscribed}
              className={`settings-seg-btn ${!pushSubscribed ? 'active' : ''}`}
              disabled={!pushSupported || pushBusy || isRemoteDevice}
              data-testid="push-option-off"
              onClick={() => void disablePush()}
            >
              Off
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={pushSubscribed}
              className={`settings-seg-btn ${pushSubscribed ? 'active' : ''}`}
              disabled={!pushSupported || pushBusy || isRemoteDevice || pushPermission === 'denied'}
              data-testid="push-option-on"
              onClick={() => void enablePush()}
            >
              On
            </button>
          </div>
          <div className="settings-page-note" data-testid="push-note">
            {notificationsNote}
          </div>
          {!isRemoteDevice && pushSubscribed && (
            <button
              type="button"
              className="settings-group settings-row settings-action-row"
              disabled={pushTestBusy}
              data-testid="settings-push-test"
              onClick={() => void handleTestPush()}
            >
              <span className="settings-row-label">
                {pushTestBusy ? 'Sending…' : 'Send test notification'}
              </span>
            </button>
          )}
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
