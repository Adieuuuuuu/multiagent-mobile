import { useState } from 'react';
import {
  collectStepImageAttachments,
  formatCodexToolRowLabel,
  formatCodexViewedImagesLabel,
  isVisibleActivityStep,
  summarizeCodexActivitySteps,
} from '@shared/format';
import type { ExecutionStep } from '@shared/protocol';
import {
  IconChevron,
  IconEdit,
  IconFile,
  IconImage,
  IconSearch,
  IconTerminal,
} from './BrandIcons';
import { HorizontalMediaStrip } from './HorizontalMediaStrip';

interface CodexWorkGroupProps {
  msgId: string;
  segIdx: number;
  activity: 'tools' | 'images';
  steps: ExecutionStep[];
  /** Open the shared TurnActivitySheet drawer focused on one tool row. */
  onOpenSteps?: (segIdx: number, stepId: string) => void;
  /** Open the shared image lightbox for one thumbnail. */
  onOpenImage?: (stepId: string, attIdx: number) => void;
}

const IMAGE_PAGE = 24;
const ROW_PAGE = 60;

function RowIcon({ step }: { step: ExecutionStep }) {
  if (step.kind === 'command') return <IconTerminal size={14} />;
  if (step.kind === 'file_edit') return <IconEdit size={14} />;
  if (step.kind === 'search') return <IconSearch size={14} />;
  if (step.kind === 'image_view') return <IconImage size={14} />;
  if (step.kind === 'file_read') return <IconFile size={14} />;
  return <span className="ta-dot" />;
}

/**
 * Codex Desktop-style work group inside the expando "Worked for" section:
 * - tools: summary strip ("Loaded 2 tools, read a file, ran 4 commands") that expands into inline rows;
 *   tapping a row pulls up the shared TurnActivitySheet drawer focused on that step.
 * - images: "Viewed N images" strip with the thumbnail grid (tap a thumbnail for the shared lightbox).
 */
export function CodexWorkGroup({
  msgId,
  segIdx,
  activity,
  steps,
  onOpenSteps,
  onOpenImage,
}: CodexWorkGroupProps) {
  const [expanded, setExpanded] = useState(activity === 'images');
  const [showAllImages, setShowAllImages] = useState(false);
  const [showAllRows, setShowAllRows] = useState(false);

  if (activity === 'images') {
    const entries = collectStepImageAttachments(steps);
    const count = steps.reduce(
      (sum, step) =>
        sum +
        (step.kind === 'image_view'
          ? step.itemCount ?? step.attachments?.length ?? 0
          : step.attachments?.length ?? 0),
      0
    );
    const total = count || entries.length;
    if (total === 0 && entries.length === 0) return null;
    const label = formatCodexViewedImagesLabel(total);
    return (
      <div className="codex-work-group-block" data-testid={`codex-work-block-images-${msgId}-${segIdx}`}>
        {entries.length > 0 ? (
          <button
            type="button"
            className="tool-activity-strip codex-work-group-head"
            data-testid={`codex-work-images-btn-${msgId}-${segIdx}`}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="tool-activity-strip-text">{label}</span>
            <IconChevron dir={expanded ? 'down' : 'right'} size={13} />
          </button>
        ) : (
          <div className="tool-activity-strip codex-work-group-head">
            <span className="tool-activity-strip-text">{label}</span>
          </div>
        )}
        {expanded && entries.length > 0 && (
          <HorizontalMediaStrip
            className="composer-attachments-strip msg-tool-attachments-strip codex-work-images-strip"
            testId={`codex-work-images-${msgId}-${segIdx}`}
            itemCount={entries.length > IMAGE_PAGE && !showAllImages ? IMAGE_PAGE + 1 : entries.length}
          >
            {(entries.length > IMAGE_PAGE && !showAllImages ? entries.slice(0, IMAGE_PAGE) : entries).map(
              (entry, idx) => (
                <button
                  key={`${entry.stepId}-${entry.attIdx}-${idx}`}
                  type="button"
                  className="composer-thumb msg-attachments-thumb"
                  data-testid={`codex-work-thumb-${msgId}-${segIdx}-${idx}`}
                  aria-label={entry.name || `Viewed image ${idx + 1}`}
                  onClick={() => onOpenImage?.(entry.stepId, entry.attIdx)}
                >
                  <img
                    src={entry.thumbSrc}
                    alt={entry.name || 'viewed image'}
                    loading="lazy"
                    decoding="async"
                  />
                  {entries.length > 1 && (
                    <span className="thumb-index-badge">
                      {idx + 1}/{entries.length}
                    </span>
                  )}
                </button>
              )
            )}
            {entries.length > IMAGE_PAGE && !showAllImages && (
              <button
                type="button"
                className="codex-work-images-more-tile"
                data-testid={`codex-work-images-more-${msgId}-${segIdx}`}
                onClick={() => setShowAllImages(true)}
              >
                +{entries.length - IMAGE_PAGE}
              </button>
            )}
          </HorizontalMediaStrip>
        )}
      </div>
    );
  }

  const visibleSteps = steps.filter(
    (s) => isVisibleActivityStep(s) && s.kind !== 'thinking' && s.kind !== 'image_view'
  );
  const summary = summarizeCodexActivitySteps(visibleSteps);
  if (!summary.text || visibleSteps.length === 0) return null;
  return (
    <div className="codex-work-group-block" data-testid={`codex-work-block-${msgId}-${segIdx}`}>
      <button
        type="button"
        className="tool-activity-strip codex-work-group-head"
        data-testid={`codex-work-group-${msgId}-${segIdx}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="tool-activity-strip-text">{summary.text}</span>
        <IconChevron dir={expanded ? 'down' : 'right'} size={13} />
      </button>
      {expanded && (
        <div
          className="codex-work-rows"
          data-testid={`codex-work-rows-${msgId}-${segIdx}`}
        >
          {(visibleSteps.length > ROW_PAGE && !showAllRows
            ? visibleSteps.slice(0, ROW_PAGE)
            : visibleSteps
          ).map((step, idx) => {
            const label = formatCodexToolRowLabel(step);
            const hasStats =
              step.kind === 'file_edit' &&
              (step.added !== undefined || step.removed !== undefined);
            return (
              <button
                key={step.id}
                type="button"
                className={`codex-work-row${step.status === 'error' ? ' is-error' : ''}`}
                data-testid={`codex-work-row-${msgId}-${segIdx}-${idx}`}
                onClick={() => onOpenSteps?.(segIdx, step.id)}
              >
                <span className="codex-work-row-icon">
                  <RowIcon step={step} />
                </span>
                <span className="codex-work-row-label">{label}</span>
                {hasStats && (
                  <span className="codex-work-row-stats">
                    {(step.added || 0) > 0 && <span className="diff-add">+{step.added}</span>}
                    {(step.removed || 0) > 0 && <span className="diff-del">-{step.removed}</span>}
                  </span>
                )}
              </button>
            );
          })}
          {visibleSteps.length > ROW_PAGE && !showAllRows && (
            <button
              type="button"
              className="tool-activity-strip codex-work-more"
              data-testid={`codex-work-more-${msgId}-${segIdx}`}
              onClick={() => setShowAllRows(true)}
            >
              Show {visibleSteps.length - ROW_PAGE} more rows
            </button>
          )}
        </div>
      )}
    </div>
  );
}
