import { useEffect, useState, type FormEvent } from 'react';
import type { AgentId, HostSnapshot } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { AgentLogo, IconCheck, IconClose, IconMonitor, IconPlus, IconRefresh } from './BrandIcons';
import {
  LOCAL_DEVICE_ID,
  addOrUpdateSavedDevice,
  connectToDevice,
  loadDeviceRegistry,
  removeSavedDevice,
  setActiveDeviceId,
  updateLocalDeviceLabel,
  type DeviceRegistry,
} from '../devices';

export type ConnectionState = 'connecting' | 'connected' | 'offline';

interface DevicesSheetProps {
  open: boolean;
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  onReconnect: () => void;
  onClose: () => void;
}

export function DevicesSheet({
  open,
  snapshot,
  connectionState,
  onReconnect,
  onClose,
}: DevicesSheetProps) {
  const agents: AgentId[] = ['antigravity', 'claude', 'codex'];
  const [registry, setRegistry] = useState<DeviceRegistry>(() => loadDeviceRegistry());
  const [showAdd, setShowAdd] = useState(false);
  const [deviceUrl, setDeviceUrl] = useState('');
  const [passcode, setPasscode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRegistry(loadDeviceRegistry());
    setShowAdd(false);
    setDeviceUrl('');
    setPasscode('');
    setError(null);
    setBusy(false);
  }, [open]);

  // Remember the local computer's display name so it can still be listed after switching to a remote device.
  useEffect(() => {
    if (!open || registry.activeId !== LOCAL_DEVICE_ID) return;
    const localName = snapshot?.hostName?.trim();
    if (!localName || localName === registry.localLabel) return;
    updateLocalDeviceLabel(localName);
    setRegistry(loadDeviceRegistry());
  }, [open, registry.activeId, registry.localLabel, snapshot?.hostName]);

  const activeRemote = registry.activeId === LOCAL_DEVICE_ID
    ? null
    : registry.devices.find((d) => d.id === registry.activeId) || null;
  const hostName = snapshot?.hostName || activeRemote?.label || registry.localLabel || 'Desktop Host';

  const statusLabel =
    connectionState === 'connected'
      ? 'Connected'
      : connectionState === 'connecting'
        ? 'Connecting...'
        : 'Offline';

  const switchTo = (id: string) => {
    if (id === registry.activeId) return;
    if (setActiveDeviceId(id)) window.location.reload();
  };

  const handleRemove = (id: string) => {
    setRegistry(removeSavedDevice(id));
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const target = await connectToDevice(deviceUrl, passcode);
      const saved = addOrUpdateSavedDevice(target);
      if (!saved || !setActiveDeviceId(saved.id)) throw new Error('无法保存这台电脑的连接信息');
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接失败，请稍后重试');
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      title="Devices"
      centeredTitle
      headerRight={
        <button type="button" className="sheet-close-circle" aria-label="关闭" onClick={onClose}>
          <IconClose size={17} />
        </button>
      }
      testId="devices-sheet"
      onClose={onClose}
    >
      <div className="devices-sheet-body">
        <div className="devices-section-label">
          {connectionState === 'offline' ? 'Offline' : connectionState === 'connecting' ? 'Connecting' : 'Online'}
        </div>

        <div className="device-host-card" data-testid="device-host-card">
          <div className="device-host-icon">
            <IconMonitor size={18} />
          </div>
          <div className="device-host-meta">
            <div className="device-host-name">{hostName}</div>
            <div className={`device-host-status ${connectionState}`}>
              <span className={`conn-dot ${connectionState}`} />
              <span>{statusLabel}</span>
            </div>
          </div>
          <span className="device-check-blue">
            <IconCheck size={18} />
          </span>
        </div>

        <div className="devices-section-label" style={{ marginTop: 16 }}>
          Computers
        </div>
        <div className="device-computers-list" data-testid="device-computers-list">
          {activeRemote && (
            <div className="device-list-row-wrap">
              <button
                type="button"
                className="device-list-row"
                data-testid="device-switch-local"
                onClick={() => switchTo(LOCAL_DEVICE_ID)}
              >
                <span className="device-host-icon">
                  <IconMonitor size={18} />
                </span>
                <span className="device-host-meta">
                  <span className="device-host-name">{registry.localLabel || window.location.hostname}</span>
                  <span className="device-list-url">{window.location.host}</span>
                </span>
                <span className="device-list-switch-label">切换</span>
              </button>
            </div>
          )}
          {registry.devices.map((device) => {
            const active = device.id === registry.activeId;
            return (
              <div key={device.id} className="device-list-row-wrap">
                <button
                  type="button"
                  className={`device-list-row ${active ? 'is-active' : ''}`}
                  data-testid={`device-switch-${device.id}`}
                  onClick={() => switchTo(device.id)}
                >
                  <span className="device-host-icon">
                    <IconMonitor size={18} />
                  </span>
                  <span className="device-host-meta">
                    <span className="device-host-name">{active ? hostName : device.label}</span>
                    <span className="device-list-url">{device.url.replace(/^https?:\/\//i, '')}</span>
                  </span>
                  {active ? (
                    <span className="device-check-blue">
                      <IconCheck size={18} />
                    </span>
                  ) : (
                    <span className="device-list-switch-label">切换</span>
                  )}
                </button>
                {!active && (
                  <button
                    type="button"
                    className="device-list-remove"
                    aria-label={`移除 ${device.label}`}
                    data-testid={`device-remove-${device.id}`}
                    onClick={() => handleRemove(device.id)}
                  >
                    <IconClose size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {!showAdd ? (
          <button
            type="button"
            className="device-action-card device-connect-trigger"
            data-testid="connect-computer-btn"
            onClick={() => {
              setShowAdd(true);
              setError(null);
            }}
          >
            <IconPlus size={17} />
            <span>Connect a Computer...</span>
          </button>
        ) : (
          <form className="device-connect-form" data-testid="device-connect-form" onSubmit={handleConnect}>
            <div className="device-connect-title">连接另一台电脑</div>
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              placeholder="https://multiagent-xxx.adiecloud.com"
              aria-label="电脑网址"
              data-testid="device-connect-url"
              value={deviceUrl}
              onChange={(e) => setDeviceUrl(e.target.value)}
              disabled={busy}
            />
            <input
              type="password"
              autoComplete="off"
              placeholder="该电脑的登录口令"
              aria-label="该电脑的登录口令"
              data-testid="device-connect-passcode"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              disabled={busy}
            />
            {error && (
              <div className="device-connect-error" role="alert" data-testid="device-connect-error">
                {error}
              </div>
            )}
            <div className="device-connect-actions">
              <button
                type="button"
                className="device-connect-cancel"
                disabled={busy}
                onClick={() => {
                  setShowAdd(false);
                  setDeviceUrl('');
                  setPasscode('');
                  setError(null);
                }}
              >
                取消
              </button>
              <button
                type="submit"
                className="device-connect-submit"
                data-testid="device-connect-submit"
                disabled={busy || !deviceUrl.trim() || !passcode.trim()}
              >
                {busy ? '连接中...' : '连接并切换'}
              </button>
            </div>
            <div className="device-connect-hint">
              仅支持同一主域名下的 MultiAgent 实例（例如 *.adiecloud.com）；口令只用于登录，不会保存在本机。
            </div>
          </form>
        )}

        <div className="devices-section-label" style={{ marginTop: 16 }}>
          Desktop Agents
        </div>
        <div className="device-agents-group">
          {agents.map((id) => {
            const cap = snapshot?.agents[id];
            const isOnline = Boolean(cap?.available && connectionState === 'connected');
            const agentConn: ConnectionState =
              connectionState === 'connecting' ? 'connecting' : isOnline ? 'connected' : 'offline';
            return (
              <div key={id} className="device-agent-row">
                <AgentLogo agent={id} size={20} />
                <div className="device-agent-meta">
                  <div className="device-agent-name">{cap?.displayName || id}</div>
                  <div className="device-agent-detail">
                    {cap?.statusDetail || (connectionState === 'connecting' ? 'Connecting...' : '未连接')}
                  </div>
                </div>
                <span className={`conn-dot ${agentConn}`} aria-label={agentConn} />
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="device-action-card"
          onClick={() => {
            onReconnect();
            onClose();
          }}
        >
          <IconRefresh size={16} />
          <span>{connectionState === 'connected' ? '立即重新同步主机状态' : '重新连接桌面主机'}</span>
        </button>
      </div>
    </BottomSheet>
  );
}
