import { useEffect, useState } from 'react';
import { formatDuration, formatExactTime } from '@shared/format';
import type { BackgroundTaskItem } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import {
  DotsMatrixSpinner,
  IconChevron,
  IconCircleCheck,
  IconWarningTriangle,
} from './BrandIcons';

interface BackgroundTasksSheetProps {
  open: boolean;
  tasks: BackgroundTaskItem[];
  onClose: () => void;
}

function taskStatusLabel(task: BackgroundTaskItem): string {
  if (task.status === 'running') return 'Running';
  if (task.status === 'failed') return 'Failed';
  return 'Completed';
}

function taskTimingLabel(task: BackgroundTaskItem): string {
  if (task.status === 'running') {
    return task.startedAt ? `Started ${formatExactTime(task.startedAt)}` : '';
  }
  const dur =
    task.durationMs ??
    (task.startedAt && task.completedAt && task.completedAt > task.startedAt
      ? task.completedAt - task.startedAt
      : undefined);
  if (dur && dur > 0) return formatDuration(dur, false) || '';
  if (task.completedAt) return `Finished ${formatExactTime(task.completedAt)}`;
  return '';
}

/**
 * Session overflow menu → Background tasks sheet (same visual language as SubagentsSheet).
 * Rows list every background task of the session (Running first, then Idle/history); tapping a row
 * expands its command, latest output/progress preview and log/output path inline.
 */
export function BackgroundTasksSheet({ open, tasks, onClose }: BackgroundTasksSheetProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setExpandedId(null);
  }, [open]);

  const running = tasks
    .filter((t) => t.status === 'running')
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const idle = tasks
    .filter((t) => t.status !== 'running')
    .sort((a, b) => (b.completedAt || b.startedAt || 0) - (a.completedAt || a.startedAt || 0));

  const renderRow = (task: BackgroundTaskItem) => {
    const isRunning = task.status === 'running';
    const isFailed = task.status === 'failed';
    const hasDetail = Boolean(task.command || task.preview || task.outputPath);
    const isExpanded = hasDetail && expandedId === task.id;
    const timing = taskTimingLabel(task);
    const snippet = task.preview || task.command || '';
    return (
      <div key={task.id} className={`bg-task-item${isExpanded ? ' is-expanded' : ''}`}>
        <button
          type="button"
          className="subagent-card-row"
          data-testid={`background-task-row-${task.id}`}
          aria-expanded={hasDetail ? isExpanded : undefined}
          onClick={() => {
            if (!hasDetail) return;
            setExpandedId((prev) => (prev === task.id ? null : task.id));
          }}
        >
          <span className={`subagent-status-icon ${isRunning ? 'running' : isFailed ? 'failed' : ''}`}>
            {isRunning ? (
              <DotsMatrixSpinner size={15} />
            ) : isFailed ? (
              <IconWarningTriangle size={15} />
            ) : (
              <IconCircleCheck size={16} />
            )}
          </span>
          <div className="subagent-card-main">
            <div className="subagent-card-role">{task.title}</div>
            <div className={`subagent-card-status ${isRunning ? 'running' : isFailed ? 'failed' : ''}`}>
              {taskStatusLabel(task)}
              {timing ? ` · ${timing}` : ''}
            </div>
            {snippet && <div className="subagent-card-preview">{snippet}</div>}
          </div>
          {hasDetail && <IconChevron dir={isExpanded ? 'down' : 'right'} size={15} />}
        </button>
        {isExpanded && (
          <div className="bg-task-detail" data-testid={`background-task-detail-${task.id}`}>
            {task.startedAt && (
              <div className="bg-task-meta">
                Started {formatExactTime(task.startedAt)}
                {task.completedAt ? ` · Finished ${formatExactTime(task.completedAt)}` : ''}
              </div>
            )}
            {task.command && (
              <div className="bg-task-block">
                <div className="bg-task-label">Command</div>
                <pre className="bg-task-cmd">
                  <span className="ta-cmd-prompt">$ </span>
                  {task.command}
                </pre>
              </div>
            )}
            {task.preview && (
              <div className="bg-task-block">
                <div className="bg-task-label">{isRunning ? 'Latest output' : 'Output'}</div>
                <pre className="bg-task-output">{task.preview}</pre>
              </div>
            )}
            {task.outputPath && (
              <div className="bg-task-block">
                <div className="bg-task-label">Output file</div>
                <div className="bg-task-path">{task.outputPath}</div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <BottomSheet
      open={open}
      title="Background tasks"
      testId="background-tasks-sheet"
      onClose={onClose}
    >
      {tasks.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          本会话暂无后台任务记录
        </div>
      ) : (
        <div className="subagents-sheet-body">
          {running.length > 0 && (
            <div className="subagents-group" data-testid="background-tasks-group-running">
              <div className="subagents-group-label">Running &nbsp;{running.length}</div>
              {running.map(renderRow)}
            </div>
          )}
          {idle.length > 0 && (
            <div className="subagents-group" data-testid="background-tasks-group-idle">
              <div className="subagents-group-label">Idle &nbsp;{idle.length}</div>
              {idle.map(renderRow)}
            </div>
          )}
        </div>
      )}
    </BottomSheet>
  );
}
