import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentId, HostSnapshot } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import {
  AgentLogo,
  DotsMatrixSpinner,
  IconBack,
  IconCheck,
  IconChevron,
  IconClose,
  IconMonitor,
  IconPlus,
  IconRefresh,
} from './BrandIcons';
import {
  LOCAL_DEVICE_ID,
  addOrUpdateSavedDevice,
  connectToDevice,
  loadDeviceRegistry,
  markSwitchingTo,
  removeSavedDevice,
  setActiveDeviceId,
  updateLocalDeviceLabel,
  updateSavedDeviceLabel,
  warmDeviceConnection,
  type DeviceRegistry,
  type SavedDevice,
} from '../devices';

export type ConnectionState = 'connecting' | 'connected' | 'offline';

interface DevicesSheetProps {
  open: boolean;
  snapshot: HostSnapshot | null;
  connectionState: ConnectionState;
  onReconnect: () => void;
  onClose: () => void;
}

type DevicesPage = 'devices' | 'connect';

interface ComputerRow {
  id: string;
  label: string;
  sub: string;
  active: boolean;
  saved: SavedDevice | null;
  switchTestId: string;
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
  const [page, setPage] = useState<DevicesPage>('devices');
  const [editing, setEditing] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<SavedDevice | null>(null);
  const [deviceUrl, setDeviceUrl] = useState('');
  const [passcode, setPasscode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const warmedUrlRef = useRef('');

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setRegistry(loadDeviceRegistry());
    setPage('devices');
    setEditing(false);
    setPendingRemove(null);
    setDeviceUrl('');
    setPasscode('');
    setError(null);
    setBusy(false);
    warmedUrlRef.current = '';
  }, [open]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const activeRemote = registry.activeId === LOCAL_DEVICE_ID
    ? null
    : registry.devices.find((d) => d.id === registry.activeId) || null;
  const hostName = snapshot?.hostName || activeRemote?.label || registry.localLabel || 'Desktop Host';
  const localComputerName = registry.localLabel || window.location.hostname;

  // Keep stored display names in sync with the host's real snapshot name (no extra pre-switch request needed).
  useEffect(() => {
    if (!open) return;
    const realName = snapshot?.hostName?.trim();
    if (!realName) return;
    if (registry.activeId === LOCAL_DEVICE_ID) {
      if (registry.localLabel === realName) return;
      updateLocalDeviceLabel(realName);
      setRegistry(loadDeviceRegistry());
    } else {
      const remote = registry.devices.find((d) => d.id === registry.activeId);
      if (!remote || remote.label === realName) return;
      updateSavedDeviceLabel(remote.id, realName);
      setRegistry(loadDeviceRegistry());
    }
  }, [open, registry, snapshot?.hostName]);

  // Escape dismisses the remove confirmation first (without closing the Devices sheet).
  useEffect(() => {
    if (!pendingRemove) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPendingRemove(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pendingRemove]);

  const removableCount = registry.devices.filter((d) => d.id !== registry.activeId).length;

  const statusLabel =
    connectionState === 'connected'
      ? 'Connected'
      : connectionState === 'connecting'
        ? 'Connecting'
        : 'Offline';

  const reloadAfterDeviceSwitch = () => {
    // Replace the current history entry (clears the Devices overlay state) and hard-reload the clean app root.
    try {
      window.history.replaceState(null, '', '/');
    } catch {}
    window.location.reload();
  };

  const switchTo = (id: string) => {
    if (editing || busy || id === registry.activeId) return;
    const current = loadDeviceRegistry();
    if (id !== LOCAL_DEVICE_ID && !current.devices.some((d) => d.id === id)) return;
    const label =
      id === LOCAL_DEVICE_ID
        ? current.localLabel || window.location.hostname
        : current.devices.find((d) => d.id === id)?.label || '';
    if (!setActiveDeviceId(id)) return;
    markSwitchingTo(label);
    reloadAfterDeviceSwitch();
  };

  const openConnectPage = () => {
    setError(null);
    setDeviceUrl('');
    setPasscode('');
    warmedUrlRef.current = '';
    setEditing(false);
    setPage('connect');
  };

  const leaveConnectPage = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setError(null);
    setPasscode('');
    setPage('devices');
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const target = await connectToDevice(deviceUrl, passcode, {
        signal: controller.signal,
        timeoutMs: 15000,
      });
      const saved = addOrUpdateSavedDevice(target);
      if (!saved || !setActiveDeviceId(saved.id)) throw new Error('Could not save this computer.');
      markSwitchingTo(saved.label);
      abortRef.current = null;
      reloadAfterDeviceSwitch();
    } catch (err) {
      abortRef.current = null;
      if (err instanceof Error && err.name === 'AbortError') {
        setBusy(false);
        return;
      }
      setError(err instanceof Error ? err.message : 'Could not connect. Please try again.');
      setBusy(false);
    }
  };

  const confirmRemove = () => {
    if (!pendingRemove) return;
    const next = removeSavedDevice(pendingRemove.id);
    setRegistry(next);
    setPendingRemove(null);
    if (!next.devices.some((d) => d.id !== next.activeId)) setEditing(false);
  };

  const computers: ComputerRow[] = [];
  if (activeRemote) {
    computers.push({
      id: LOCAL_DEVICE_ID,
      label: localComputerName,
      sub: window.location.host,
      active: false,
      saved: null,
      switchTestId: 'device-switch-local',
    });
  }
  for (const device of registry.devices) {
    const active = device.id === registry.activeId;
    computers.push({
      id: device.id,
      label: active ? hostName : device.label,
      sub: device.url.replace(/^https?:\/\//i, ''),
      active,
      saved: device,
      switchTestId: `device-switch-${device.id}`,
    });
  }
  const showComputers = computers.length > 0;

  const headerLeft =
    page === 'connect' ? (
      <button
        type="button"
        className="sheet-back-circle"
        aria-label="Back"
        data-testid="device-connect-back"
        onClick={leaveConnectPage}
      >
        <IconBack size={17} />
      </button>
    ) : undefined;

  return (
    <>
      <BottomSheet
        open={open}
        title={page === 'connect' ? 'Connect a Computer' : 'Devices'}
        centeredTitle
        headerLeft={headerLeft}
        headerRight={
          <button type="button" className="sheet-close-circle" aria-label="关闭" onClick={onClose}>
            <IconClose size={17} />
          </button>
        }
        testId="devices-sheet"
        onClose={onClose}
      >
        {page === 'connect' ? (
          <div className="device-connect-page" data-testid="device-connect-page">
            <p className="device-connect-lead">
              Add another MultiAgent computer on the same domain. Once connected, this app will switch to it.
            </p>
            <form className="device-connect-form" data-testid="device-connect-form" onSubmit={handleConnect} noValidate>
              <div className="device-form-group">
                <label className="device-form-field">
                  <span className="device-form-label">Address</span>
                  <input
                    type="text"
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="https://multiagent-b.example.com"
                    aria-label="Address"
                    data-testid="device-connect-url"
                    value={deviceUrl}
                    onChange={(e) => {
                      setDeviceUrl(e.target.value);
                      if (error) setError(null);
                    }}
                    onBlur={() => {
                      const trimmed = deviceUrl.trim();
                      if (!trimmed || warmedUrlRef.current === trimmed) return;
                      warmedUrlRef.current = trimmed;
                      warmDeviceConnection(trimmed);
                    }}
                    disabled={busy}
                  />
                </label>
                <div className="device-form-divider" aria-hidden="true" />
                <label className="device-form-field">
                  <span className="device-form-label">Passcode</span>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder="Enter passcode"
                    aria-label="Passcode"
                    data-testid="device-connect-passcode"
                    value={passcode}
                    onChange={(e) => {
                      setPasscode(e.target.value);
                      if (error) setError(null);
                    }}
                    disabled={busy}
                  />
                </label>
              </div>
              {error && (
                <div className="device-form-error" role="alert" data-testid="device-connect-error">
                  {error}
                </div>
              )}
              <button
                type="submit"
                className={`device-primary-btn ${busy ? 'is-busy' : ''}`}
                data-testid="device-connect-submit"
                disabled={busy || !deviceUrl.trim() || !passcode.trim()}
              >
                {busy ? (
                  <>
                    <DotsMatrixSpinner size={16} />
                    <span>Connecting</span>
                  </>
                ) : (
                  <span>Connect</span>
                )}
              </button>
              {busy && (
                <button
                  type="button"
                  className="device-form-cancel"
                  data-testid="device-connect-cancel"
                  onClick={() => abortRef.current?.abort()}
                >
                  Cancel
                </button>
              )}
            </form>
            <p className="device-connect-hint">
              Only MultiAgent instances on the same domain (e.g. *.example.com) can be added. Your passcode
              is only used to sign in and is never saved.
            </p>
          </div>
        ) : (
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

            {showComputers && (
              <>
                <div className="devices-section-header">
                  <div className="devices-section-label">Computers</div>
                  {removableCount > 0 && (
                    <button
                      type="button"
                      className="devices-edit-btn"
                      data-testid="device-edit-btn"
                      onClick={() => setEditing((v) => !v)}
                    >
                      {editing ? 'Done' : 'Edit'}
                    </button>
                  )}
                </div>
                <div className="device-computers-group" data-testid="device-computers-list">
                  {computers.map((item) => {
                    const canRemove = editing && !item.active && !!item.saved;
                    return (
                      <div
                        key={item.id}
                        className={`device-computer-row ${item.active ? 'is-active' : ''}`}
                        data-testid={`device-row-${item.id}`}
                      >
                        <button
                          type="button"
                          className="device-computer-main"
                          disabled={editing || item.active}
                          onClick={() => switchTo(item.id)}
                          data-testid={item.switchTestId}
                        >
                          <span className="device-computer-icon">
                            <IconMonitor size={16} />
                          </span>
                          <span className="device-computer-meta">
                            <span className="device-computer-name">{item.label}</span>
                            <span className="device-computer-url">{item.sub}</span>
                          </span>
                        </button>
                        <span className="device-computer-trailing">
                          {editing ? (
                            canRemove ? (
                              <button
                                type="button"
                                className="device-remove-btn"
                                data-testid={`device-remove-${item.id}`}
                                onClick={() => setPendingRemove(item.saved)}
                              >
                                Remove
                              </button>
                            ) : null
                          ) : item.active ? (
                            <span className="device-check-blue">
                              <IconCheck size={18} />
                            </span>
                          ) : (
                            <span className="device-computer-chevron">
                              <IconChevron dir="right" size={15} />
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {!editing && (
              <button
                type="button"
                className="device-action-card device-connect-trigger"
                data-testid="connect-computer-btn"
                onClick={openConnectPage}
              >
                <IconPlus size={17} />
                <span>Connect a Computer</span>
              </button>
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
                        {cap?.statusDetail || (connectionState === 'connecting' ? 'Connecting' : '未连接')}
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
        )}
      </BottomSheet>

      {pendingRemove && (
        <div
          className="modal-backdrop is-open"
          role="dialog"
          aria-modal="true"
          aria-label="Remove Computer"
          data-testid="device-remove-confirm"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPendingRemove(null);
          }}
        >
          <div className="native-delete-dialog">
            <div className="native-delete-title">Remove Computer?</div>
            <div className="native-delete-desc">
              “{pendingRemove.label}” will be removed from this device. You can add it again with its address
              and passcode.
            </div>
            <div className="native-delete-actions">
              <button
                type="button"
                className="native-delete-btn cancel"
                data-testid="device-remove-cancel"
                onClick={() => setPendingRemove(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="native-delete-btn danger"
                data-testid="device-remove-confirm-btn"
                onClick={confirmRemove}
              >
                Remove
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
