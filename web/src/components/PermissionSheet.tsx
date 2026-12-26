import type { AgentId, PermissionModeOption } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { IconCheck, IconShield } from './BrandIcons';

export function shieldVariantForRisk(risk?: PermissionModeOption['risk']): 'alert' | 'check' | 'lock' {
  if (risk === 'high') return 'alert';
  if (risk === 'low') return 'lock';
  return 'check';
}

interface PermissionSheetProps {
  open: boolean;
  agent: AgentId;
  modes: PermissionModeOption[];
  selectedModeId?: string;
  desktopDefaultModeId?: string;
  busy?: boolean;
  onSelect: (mode: PermissionModeOption) => void;
  onClose: () => void;
}

export function PermissionSheet({
  open,
  modes,
  selectedModeId,
  desktopDefaultModeId,
  busy = false,
  onSelect,
  onClose,
}: PermissionSheetProps) {
  return (
    <BottomSheet
      open={open}
      title="Permission Mode"
      centeredTitle
      showDoneButton
      testId="permission-sheet"
      onClose={onClose}
    >
      {modes.length === 0 ? (
        <div className="empty-state">当前 Agent 暂未上报权限模式（请确认桌面端在线）</div>
      ) : (
        <div className="model-group-card">
          {modes.map((m) => {
            const isSelected = m.id === selectedModeId;
            const isDesktopDefault = Boolean(desktopDefaultModeId && m.id === desktopDefaultModeId);
            const variant = shieldVariantForRisk(m.risk);
            return (
              <button
                key={m.id}
                type="button"
                className={`model-group-row perm-mode-row ${isSelected ? 'selected' : ''}`}
                disabled={busy}
                data-testid={`perm-option-${m.id}`}
                onClick={() => {
                  onSelect(m);
                  onClose();
                }}
              >
                <span className="perm-mode-icon">
                  <IconShield variant={variant} size={20} />
                </span>
                <div className="model-group-meta">
                  <div className="model-group-name-row">
                    <span className="model-group-name">{m.label}</span>
                    {isDesktopDefault && <span className="perm-default-tag">桌面默认</span>}
                  </div>
                  {m.description && <span className="perm-mode-desc">{m.description}</span>}
                </div>
                {isSelected && (
                  <span className="sheet-check-mark" aria-label="已选中">
                    <IconCheck size={18} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
}
