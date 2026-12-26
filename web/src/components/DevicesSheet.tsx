import type { AgentId, HostSnapshot } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { AgentLogo, IconCheck, IconClose, IconMonitor, IconRefresh } from './BrandIcons';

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
  const hostName = snapshot?.hostName || 'Desktop Host';

  const statusLabel =
    connectionState === 'connected'
      ? 'Connected'
      : connectionState === 'connecting'
        ? 'Connecting...'
        : 'Offline';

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
