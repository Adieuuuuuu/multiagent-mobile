import { useMemo, useRef } from 'react';
import { formatResetAbsoluteTime } from '@shared/format';
import { detectModelBrand } from '@shared/model-brand';
import type { AgentId, ModelOption } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { ModelLogo, IconBack, IconCheck, IconChevron } from './BrandIcons';

interface ModelSheetProps {
  open: boolean;
  agent: AgentId;
  models: ModelOption[];
  selectedModelId?: string;
  selectedEffort?: string;
  backdropClassName?: string;
  /** Child "Reasoning effort" drawer open state (separate sheet stacked on top of the model list). */
  effortOpen?: boolean;
  /** Model group key for the effort drawer. */
  effortGroupKey?: string | null;
  onOpenEffort?: (groupKey: string) => void;
  onCloseEffort?: () => void;
  onPopOverlays?: (count: number) => void;
  onSelect: (modelId: string, effort?: string) => void;
  onClose: () => void;
}

interface EffortChoice {
  id: string;
  label: string;
  description: string;
  targetModelId: string;
  targetEffort?: string;
  subGroupLabel?: string;
}

interface ModelSubGroup {
  key: string;
  label: string;
  provider?: string;
  providerIcon?: string;
  remainingFraction?: number;
  resetTime?: string;
  choices: EffortChoice[];
}

interface EffortTarget {
  title: string;
  subtitle: string;
  choices: EffortChoice[];
  isSubGroup: boolean;
  group: ModelGroup;
  subGroup?: ModelSubGroup;
}

const SUBGROUP_KEY_SEP = '\u001f';

interface ModelGroup {
  key: string;
  label: string;
  remainingFraction?: number;
  resetTime?: string;
  variants: ModelOption[];
  /** Bundled provider logo slug shared by this group's models (e.g. "deepseek", "kimi") */
  providerIcon?: string;
  /** True when multiple desktop model IDs represent effort/mode tiers of the same base model (e.g. Antigravity) */
  isTieredGroup: boolean;
  /** Optional second-level sub-model groups (e.g. Gemini Neon / Carbon / Claude Opus 5.5 under Orchestrator) */
  subGroups?: ModelSubGroup[];
  choices: EffortChoice[];
}

const TIER_ORDER: Record<string, number> = {
  low: 1,
  minimal: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  extra: 4,
  'extra high': 4,
  max: 5,
  neon: 1,
  carbon: 2,
};

function tierRank(tier: string | undefined): number {
  if (!tier) return 99;
  return TIER_ORDER[tier.toLowerCase()] ?? 50;
}

function compactSubGroupLabel(subGroup: string): string {
  return subGroup.replace(/^(Gemini|Claude)\s+/i, '').trim() || subGroup;
}

function slugifyTestId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function formatEffortDisplay(raw: string | undefined): string {
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low === 'xhigh') return 'XHigh';
  if (low === 'extra') return 'Extra';
  if (low === 'max') return 'Max';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function getEffortDescription(raw: string | undefined): string {
  const low = (raw || '').toLowerCase();
  if (low === 'low' || low === 'minimal') return 'Fastest responses for quick tasks';
  if (low === 'medium') return 'Balanced speed and reasoning depth';
  if (low === 'high') return 'Deep reasoning for complex problems';
  if (low === 'xhigh' || low === 'extra') return 'Maximum depth for hardest problems';
  if (low === 'max') return 'Highest reasoning budget';
  if (low === 'neon') return 'Fast multi-step orchestration';
  if (low === 'carbon') return 'Deep architectural orchestration';
  return '';
}

/** Resolve full model name (preserving vendor prefix) + distinct effort label for the composer pill */
export function resolveModelDisplayParts(
  models: ModelOption[],
  selectedModelId?: string,
  selectedEffort?: string,
  agent?: AgentId
): {
  baseName: string;
  effortLabel: string;
  remainingPct: number | null;
  providerIcon?: string;
} {
  const active = models.find((m) => m.id === selectedModelId);
  if (!active) {
    if (!selectedModelId) {
      return { baseName: '选择模型', effortLabel: '', remainingPct: null };
    }
    if (selectedModelId.startsWith('orchestrator:')) {
      const innerId = selectedModelId.slice('orchestrator:'.length);
      const inner = models.find((m) => m.id === innerId);
      if (inner) {
        const innerBase = (inner.label || inner.shortLabel || inner.id).trim();
        const compact = compactSubGroupLabel(innerBase);
        const eff = inner.tier ? formatEffortDisplay(inner.tier) : formatEffortDisplay(selectedEffort);
        return {
          baseName: 'Orchestrator',
          effortLabel: eff ? `${compact} · ${eff}` : compact,
          remainingPct:
            typeof inner.remainingFraction === 'number'
              ? Math.round(Math.max(0, Math.min(1, inner.remainingFraction)) * 100)
              : null,
          providerIcon: undefined,
        };
      }
      return { baseName: 'Orchestrator', effortLabel: '', remainingPct: null };
    }
    // Historical Claude sessions outside the recent 20 records may still hold a bare routed model id
    // (e.g. deepseek-flash[1M]) or Claude alias: infer vendor icon so label and logo never mismatch.
    const fallbackIcon = agent === 'claude' ? detectModelBrand(selectedModelId)?.icon : undefined;
    const m = selectedModelId.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (m) {
      return {
        baseName: m[1].trim(),
        effortLabel: formatEffortDisplay(m[2].trim()),
        remainingPct: null,
        providerIcon: fallbackIcon,
      };
    }
    return {
      baseName: selectedModelId,
      effortLabel: formatEffortDisplay(selectedEffort),
      remainingPct: null,
      providerIcon: fallbackIcon,
    };
  }

  const baseName = (active.label || active.shortLabel || active.id).trim();
  let effortLabel = '';
  if (active.subGroup) {
    const compact = compactSubGroupLabel(active.subGroup);
    const tierLabel = active.tier
      ? formatEffortDisplay(active.tier)
      : selectedEffort
        ? formatEffortDisplay(selectedEffort)
        : '';
    effortLabel = tierLabel ? `${compact} · ${tierLabel}` : compact;
  } else if (active.tier) {
    effortLabel = formatEffortDisplay(active.tier);
  } else if (active.efforts && active.efforts.length > 0) {
    const effId = selectedEffort || active.defaultEffort;
    const matched = active.efforts.find((e) => e.id === effId);
    effortLabel = formatEffortDisplay(matched?.label || effId);
  } else if (selectedEffort) {
    effortLabel = formatEffortDisplay(selectedEffort);
  }

  const remainingPct =
    typeof active.remainingFraction === 'number'
      ? Math.round(Math.max(0, Math.min(1, active.remainingFraction)) * 100)
      : null;

  return { baseName, effortLabel, remainingPct, providerIcon: active.providerIcon };
}

export function ModelSheet({
  open,
  agent,
  models,
  selectedModelId,
  selectedEffort,
  backdropClassName,
  effortOpen = false,
  effortGroupKey = null,
  onOpenEffort,
  onCloseEffort,
  onPopOverlays,
  onSelect,
  onClose,
}: ModelSheetProps) {
  const groups = useMemo<ModelGroup[]>(() => {
    const map = new Map<string, ModelGroup>();
    const order: ModelGroup[] = [];
    for (const m of models) {
      const displayBase = (m.label || m.shortLabel || m.id).trim();
      const key = `${m.provider || ''}:${displayBase.toLowerCase()}`;
      let grp = map.get(key);
      if (!grp) {
        grp = {
          key,
          label: displayBase,
          remainingFraction: m.remainingFraction,
          resetTime: m.resetTime,
          variants: [],
          providerIcon: m.providerIcon,
          isTieredGroup: false,
          choices: [],
        };
        map.set(key, grp);
        order.push(grp);
      }
      grp.variants.push(m);
      if (!grp.providerIcon && m.providerIcon) grp.providerIcon = m.providerIcon;
      if (grp.remainingFraction === undefined && typeof m.remainingFraction === 'number') {
        grp.remainingFraction = m.remainingFraction;
      }
      if (!grp.resetTime && m.resetTime) {
        grp.resetTime = m.resetTime;
      }
    }
    for (const grp of order) {
      const hasSubGroups = grp.variants.some((v) => Boolean(v.subGroup));
      grp.isTieredGroup = grp.variants.length > 1 && grp.variants.some((v) => Boolean(v.tier));
      if (hasSubGroups) {
        const subMap = new Map<string, ModelSubGroup>();
        const subOrder: ModelSubGroup[] = [];
        for (const v of grp.variants) {
          const sgLabel = (v.subGroup || v.label || v.id).trim();
          const sgKey = `${v.subGroupProvider || ''}:${sgLabel.toLowerCase()}`;
          let sg = subMap.get(sgKey);
          if (!sg) {
            sg = {
              key: sgKey,
              label: sgLabel,
              provider: v.subGroupProvider,
              providerIcon: v.providerIcon,
              remainingFraction: v.remainingFraction,
              resetTime: v.resetTime,
              choices: [],
            };
            subMap.set(sgKey, sg);
            subOrder.push(sg);
          }
          if (sg.remainingFraction === undefined && typeof v.remainingFraction === 'number') {
            sg.remainingFraction = v.remainingFraction;
          }
          if (!sg.resetTime && v.resetTime) {
            sg.resetTime = v.resetTime;
          }
          sg.choices.push({
            id: v.id,
            label: formatEffortDisplay(v.tier) || 'Default',
            description: getEffortDescription(v.tier),
            targetModelId: v.id,
            targetEffort: undefined,
            subGroupLabel: sgLabel,
          });
        }
        for (const sg of subOrder) {
          sg.choices.sort((a, b) => tierRank(a.label) - tierRank(b.label));
        }
        grp.subGroups = subOrder;
        grp.choices = subOrder.flatMap((sg) => sg.choices);
      } else if (grp.isTieredGroup) {
        grp.variants.sort((a, b) => tierRank(a.tier) - tierRank(b.tier));
        grp.choices = grp.variants
          .filter((v) => Boolean(v.tier))
          .map((v) => ({
            id: v.id,
            label: formatEffortDisplay(v.tier),
            description: getEffortDescription(v.tier),
            targetModelId: v.id,
            targetEffort: undefined,
          }));
      } else {
        const primary = grp.variants.find((v) => v.isDefault) || grp.variants[0];
        if (primary?.efforts && primary.efforts.length > 0) {
          grp.choices = primary.efforts.map((ef) => ({
            id: ef.id,
            label: formatEffortDisplay(ef.label || ef.id),
            description: getEffortDescription(ef.label || ef.id),
            targetModelId: primary.id,
            targetEffort: ef.id,
          }));
        }
      }
    }
    return order;
  }, [models]);

  const activeModel = models.find((m) => m.id === selectedModelId) || models[0];
  const sepIdx = effortGroupKey ? effortGroupKey.indexOf(SUBGROUP_KEY_SEP) : -1;
  const targetGroupKey = effortGroupKey
    ? sepIdx >= 0
      ? effortGroupKey.slice(0, sepIdx)
      : effortGroupKey
    : null;
  const targetSubGroupKey =
    effortGroupKey && sepIdx >= 0 ? effortGroupKey.slice(sepIdx + 1) : null;
  const targetGroup = targetGroupKey ? groups.find((g) => g.key === targetGroupKey) || null : null;
  const targetSubGroup =
    targetGroup?.subGroups && targetSubGroupKey
      ? targetGroup.subGroups.find((sg) => sg.key === targetSubGroupKey) || null
      : null;

  const subGroupSheetOpen = Boolean(
    effortOpen &&
      targetGroup &&
      targetGroup.subGroups &&
      targetGroup.subGroups.length > 0 &&
      !targetSubGroup
  );
  const effortSheetOpen = Boolean(
    effortOpen &&
      targetGroup &&
      (targetSubGroup || !targetGroup.subGroups || targetGroup.subGroups.length === 0)
  );

  const lastSubGroupParentRef = useRef<ModelGroup | null>(null);
  if (subGroupSheetOpen && targetGroup) lastSubGroupParentRef.current = targetGroup;
  const renderedSubGroupParent = subGroupSheetOpen ? targetGroup : lastSubGroupParentRef.current;

  const effortTarget: EffortTarget | null =
    effortSheetOpen && targetGroup
      ? targetSubGroup
        ? {
            title: targetSubGroup.label,
            subtitle: `${targetGroup.label} · Reasoning effort`,
            choices: targetSubGroup.choices,
            isSubGroup: true,
            group: targetGroup,
            subGroup: targetSubGroup,
          }
        : {
            title: targetGroup.label,
            subtitle: 'Reasoning effort',
            choices: targetGroup.choices,
            isSubGroup: false,
            group: targetGroup,
          }
      : null;
  const lastEffortTargetRef = useRef<EffortTarget | null>(null);
  if (effortTarget) lastEffortTargetRef.current = effortTarget;
  const renderedEffortTarget = effortTarget || lastEffortTargetRef.current;

  const closeEffort = () => {
    if (onCloseEffort) onCloseEffort();
    else onClose();
  };

  const activeChoiceIdForGroup = (grp: ModelGroup): string | undefined => {
    const isGroupActive = Boolean(activeModel && grp.variants.some((v) => v.id === activeModel.id));
    if (!isGroupActive) return undefined;
    if (grp.isTieredGroup) return activeModel?.id;
    return selectedEffort || activeModel?.defaultEffort || grp.choices[0]?.id;
  };

  const activeEffortLabelForGroup = (grp: ModelGroup): string => {
    const activeId = activeChoiceIdForGroup(grp);
    if (!activeId) return '';
    const ch = grp.choices.find((c) => c.id === activeId);
    if (!ch) return '';
    return ch.subGroupLabel ? `${ch.subGroupLabel} · ${ch.label}` : ch.label;
  };

  return (
    <>
      <BottomSheet
        open={open}
        title="Select model"
        centeredTitle
        showDoneButton
        backdropClassName={backdropClassName}
        testId="model-sheet"
        onClose={onClose}
      >
        {groups.length === 0 ? (
          <div className="empty-state">当前 Agent 暂无可用模型（请确认桌面端已启动）</div>
        ) : (
          <div className="model-group-card">
            {groups.map((grp) => {
              const isSelected = Boolean(activeModel && grp.variants.some((v) => v.id === activeModel.id));
              const effectiveRemFrac =
                isSelected && grp.subGroups && typeof activeModel?.remainingFraction === 'number'
                  ? activeModel.remainingFraction
                  : grp.remainingFraction;
              const remPct =
                typeof effectiveRemFrac === 'number'
                  ? Math.round(Math.max(0, Math.min(1, effectiveRemFrac)) * 100)
                  : null;
              const resetLabel = formatResetAbsoluteTime(grp.resetTime);
              const hasMultipleEfforts = grp.choices.length > 1;
              const curEffortLabel = isSelected ? activeEffortLabelForGroup(grp) : '';

              return (
                <button
                  key={grp.key}
                  type="button"
                  className={`model-group-row ${isSelected ? 'selected' : ''}`}
                  data-testid={`model-option-${grp.variants[0].id}`}
                  onClick={() => {
                    if (hasMultipleEfforts) {
                      onOpenEffort?.(grp.key);
                    } else {
                      const target = grp.variants[0];
                      const singleEffort = target.efforts?.[0]?.id;
                      onSelect(target.id, singleEffort);
                    }
                  }}
                >
                  <span className="model-group-icon">
                    <ModelLogo
                      agent={agent}
                      providerIcon={grp.providerIcon}
                      modelName={`${grp.label} ${grp.variants[0].id}`}
                      size={20}
                    />
                  </span>
                  <div className="model-group-meta">
                    <div className="model-group-name-row">
                      <span className="model-group-name">{grp.label}</span>
                      {curEffortLabel && (
                        <span className="model-group-current-effort">{curEffortLabel}</span>
                      )}
                    </div>
                    {resetLabel && <span className="model-group-reset">{resetLabel}</span>}
                  </div>
                  {remPct !== null && (
                    <span className={`model-quota-pct ${remPct <= 15 ? 'low' : ''}`}>{remPct}%</span>
                  )}
                  {isSelected && (
                    <span className="sheet-check-mark" aria-label="已选中">
                      <IconCheck size={18} />
                    </span>
                  )}
                  {hasMultipleEfforts && (
                    <span className="model-group-chevron">
                      <IconChevron dir="right" size={15} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </BottomSheet>

      {/* Level 2 (only for groups with subGroups, e.g. Orchestrator): reuse the exact same list card & rows as Select model. */}
      <BottomSheet
        open={subGroupSheetOpen}
        title={renderedSubGroupParent?.label || 'Select model'}
        subtitle="Planning model"
        centeredTitle
        showDoneButton
        headerLeft={
          <button
            type="button"
            className="sheet-back-circle"
            aria-label="返回模型列表"
            data-testid="model-subgroup-back-btn"
            onClick={closeEffort}
          >
            <IconBack size={17} />
          </button>
        }
        backdropClassName={backdropClassName}
        testId="model-subgroup-sheet"
        onClose={() => (onPopOverlays ? onPopOverlays(2) : closeEffort())}
      >
        {renderedSubGroupParent?.subGroups && renderedSubGroupParent.subGroups.length > 0 && (
          <div className="model-group-card" data-testid="model-subgroup-list">
            {renderedSubGroupParent.subGroups.map((sg) => {
              const currentChoiceId = activeChoiceIdForGroup(renderedSubGroupParent);
              const isSubSelected = Boolean(
                currentChoiceId && sg.choices.some((c) => c.id === currentChoiceId)
              );
              const curSubEffort = isSubSelected
                ? sg.choices.find((c) => c.id === currentChoiceId)?.label || ''
                : '';
              const sgRemPct =
                typeof sg.remainingFraction === 'number'
                  ? Math.round(Math.max(0, Math.min(1, sg.remainingFraction)) * 100)
                  : null;
              const sgResetLabel = formatResetAbsoluteTime(sg.resetTime);
              const sgSlug = slugifyTestId(sg.label);
              const hasMultipleEfforts = sg.choices.length > 1;

              return (
                <button
                  key={sg.key}
                  type="button"
                  className={`model-group-row ${isSubSelected ? 'selected' : ''}`}
                  data-testid={`model-subgroup-option-${sgSlug}`}
                  onClick={() => {
                    if (hasMultipleEfforts) {
                      onOpenEffort?.(`${renderedSubGroupParent.key}${SUBGROUP_KEY_SEP}${sg.key}`);
                    } else if (sg.choices[0]) {
                      onSelect(sg.choices[0].targetModelId, sg.choices[0].targetEffort);
                      closeEffort();
                    }
                  }}
                >
                  <span className="model-group-icon">
                    <ModelLogo
                      agent={agent}
                      providerIcon={sg.providerIcon}
                      modelName={sg.label}
                      size={20}
                    />
                  </span>
                  <div className="model-group-meta">
                    <div className="model-group-name-row">
                      <span className="model-group-name">{sg.label}</span>
                      {curSubEffort && (
                        <span className="model-group-current-effort">{curSubEffort}</span>
                      )}
                    </div>
                    {sgResetLabel && <span className="model-group-reset">{sgResetLabel}</span>}
                  </div>
                  {sgRemPct !== null && (
                    <span className={`model-quota-pct ${sgRemPct <= 15 ? 'low' : ''}`}>{sgRemPct}%</span>
                  )}
                  {isSubSelected && (
                    <span className="sheet-check-mark" aria-label="已选中">
                      <IconCheck size={18} />
                    </span>
                  )}
                  {hasMultipleEfforts && (
                    <span className="model-group-chevron">
                      <IconChevron dir="right" size={15} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </BottomSheet>

      {/* Level 3 (or Level 2 for normal models): shared Reasoning effort list drawer. */}
      <BottomSheet
        open={effortSheetOpen}
        title={renderedEffortTarget?.title || 'Reasoning effort'}
        subtitle={renderedEffortTarget?.subtitle || 'Reasoning effort'}
        centeredTitle
        showDoneButton
        headerLeft={
          <button
            type="button"
            className="sheet-back-circle"
            aria-label={renderedEffortTarget?.isSubGroup ? '返回上一级' : '返回模型列表'}
            data-testid="model-effort-back-btn"
            onClick={closeEffort}
          >
            <IconBack size={17} />
          </button>
        }
        backdropClassName={backdropClassName}
        testId="model-effort-sheet"
        onClose={() =>
          onPopOverlays ? onPopOverlays(renderedEffortTarget?.isSubGroup ? 3 : 2) : closeEffort()
        }
      >
        {renderedEffortTarget ? (
          <div className="model-effort-list-card" data-testid="model-effort-section">
            {renderedEffortTarget.choices.map((ch) => {
              const isActive = renderedEffortTarget.isSubGroup
                ? Boolean(activeModel && ch.id === activeModel.id)
                : ch.id === activeChoiceIdForGroup(renderedEffortTarget.group);
              return (
                <button
                  key={ch.id}
                  type="button"
                  className={`model-effort-row ${isActive ? 'selected' : ''}`}
                  data-testid={`effort-option-${ch.label.toLowerCase()}`}
                  onClick={() => {
                    onSelect(ch.targetModelId, ch.targetEffort);
                    if (renderedEffortTarget.isSubGroup && onPopOverlays) {
                      onPopOverlays(2);
                    } else {
                      closeEffort();
                    }
                  }}
                >
                  <div className="model-effort-row-main">
                    <span className="model-effort-row-label">{ch.label}</span>
                    {ch.description && (
                      <span className="model-effort-row-desc">{ch.description}</span>
                    )}
                  </div>
                  {isActive && (
                    <span className="sheet-check-mark" aria-label="已选中">
                      <IconCheck size={18} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : null}
      </BottomSheet>
    </>
  );
}
