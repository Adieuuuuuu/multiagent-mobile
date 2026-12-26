import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileChangeSummary } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { FileTypeBadge, IconChevron, IconCopy, IconSearch } from './BrandIcons';

export interface ConversationFileItem {
  path: string;
  name: string;
  changed: boolean;
  kind?: FileChangeSummary['kind'];
  added?: number;
  removed?: number;
  diff?: string;
}

interface FilesSheetProps {
  open: boolean;
  files: ConversationFileItem[];
  onSelectFile: (fileIndex: number) => void;
  onClose: () => void;
}

export function formatShortDirPath(fullPath: string): string {
  const norm = fullPath.replace(/\\/g, '/');
  const lastSlash = norm.lastIndexOf('/');
  if (lastSlash <= 0) return '';
  const dir = norm.slice(0, lastSlash);
  const parts = dir.split('/').filter(Boolean);
  if (parts.length <= 3) return parts.join('/');
  return `…/${parts.slice(-3).join('/')}`;
}

export function FilesSheet({ open, files, onSelectFile, onClose }: FilesSheetProps) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files
      .map((f, idx) => ({ file: f, idx }))
      .filter(({ file }) => !q || `${file.name} ${file.path}`.toLowerCase().includes(q));
  }, [files, query]);

  const changedCount = files.filter((f) => f.changed).length;
  const totalAdded = files.reduce((acc, f) => acc + (f.added || 0), 0);
  const totalRemoved = files.reduce((acc, f) => acc + (f.removed || 0), 0);

  return (
    <BottomSheet
      open={open}
      title="Review Changes"
      centeredTitle
      showDoneButton
      testId="files-sheet"
      onClose={onClose}
    >
      <div style={{ padding: '0 10px 10px' }}>
        <div className="search-input-box">
          <IconSearch size={16} />
          <input
            type="search"
            placeholder="Search files..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {changedCount > 0 && !query.trim() && (
        <div className="review-summary-card">
          <span className="review-summary-title">
            {changedCount} {changedCount === 1 ? 'file' : 'files'} changed
          </span>
          <span className="diff-stat-pair">
            {totalAdded > 0 && <span className="diff-add">+{totalAdded.toLocaleString()}</span>}
            {totalRemoved > 0 && <span className="diff-del">-{totalRemoved.toLocaleString()}</span>}
          </span>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          {files.length === 0 ? '本会话暂无文件读写记录' : '没有匹配的文件'}
        </div>
      ) : (
        <div className="review-files-list">
          {filtered.map(({ file, idx }) => {
            const statusPill = file.changed
              ? file.kind === 'create'
                ? 'NEW'
                : file.kind === 'delete'
                  ? 'DELETED'
                  : 'MODIFIED'
              : '';
            return (
              <button
                key={`${file.path}-${idx}`}
                type="button"
                className="review-file-card"
                onClick={() => onSelectFile(idx)}
              >
                <FileTypeBadge name={file.name} />
                <div className="review-file-main">
                  <div className="review-file-name-row">
                    <span className="review-file-name">{file.name}</span>
                    {statusPill && <span className="review-status-pill">{statusPill}</span>}
                  </div>
                  <span className="review-file-path">
                    {formatShortDirPath(file.path) || file.path}
                  </span>
                </div>
                {file.changed && (
                  <span className="diff-stat-pair">
                    {typeof file.added === 'number' && file.added > 0 && (
                      <span className="diff-add">+{file.added}</span>
                    )}
                    {typeof file.removed === 'number' && file.removed > 0 && (
                      <span className="diff-del">-{file.removed}</span>
                    )}
                  </span>
                )}
                <IconChevron dir="right" size={14} />
              </button>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
}

interface FileDiffSheetProps {
  open: boolean;
  file: ConversationFileItem | null;
  onCopyPath: (path: string) => void;
  onOpenFullFile?: (path: string) => void;
  onClose: () => void;
}

interface ParsedDiffRow {
  kind: 'add' | 'del' | 'ctx' | 'sep';
  lineNum?: string;
  text: string;
}

function parseDiffRows(diff: string | undefined): ParsedDiffRow[] {
  if (!diff) return [];
  const raw = diff.split(/\r?\n/);
  const rows: ParsedDiffRow[] = [];
  let oldLn = 0;
  let newLn = 0;
  let hasHunkNums = false;
  let seqLn = 0;

  for (const line of raw) {
    // Skip standard unified diff file headers (--- a/..., +++ b/...) and Codex patch file headers
    if (/^(?:\+\+\+|---)\s/.test(line) || /^\*\*\*\s+(?:Add|Update|Delete)\s+File:/.test(line)) {
      continue;
    }
    // Standard unified diff hunk header: @@ -10,4 +12,5 @@ optional context
    const unifiedHunk = line.match(/^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@(.*)$/);
    if (unifiedHunk) {
      oldLn = Number(unifiedHunk[1]);
      newLn = Number(unifiedHunk[2]);
      hasHunkNums = true;
      const ctx = unifiedHunk[3]?.trim();
      rows.push({ kind: 'sep', text: ctx ? `L${newLn} · ${ctx}` : `L${newLn}` });
      continue;
    }
    // Antigravity/compact context separator: @@ +502 more lines @@
    const sepMatch = line.match(/^@@\s*(.+?)\s*@@$/);
    if (sepMatch) {
      rows.push({ kind: 'sep', text: sepMatch[1] });
      continue;
    }
    // Antigravity / compacted line-numbered format: +509|code, -509|code,  508|code
    const numbered = line.match(/^([+\- ])(\d+)\|(.*)$/);
    if (numbered) {
      const sym = numbered[1];
      rows.push({
        kind: sym === '+' ? 'add' : sym === '-' ? 'del' : 'ctx',
        lineNum: numbered[2],
        text: numbered[3],
      });
      continue;
    }
    if (line.startsWith('+')) {
      const ln = hasHunkNums ? String(newLn++) : String(++seqLn);
      rows.push({ kind: 'add', lineNum: ln, text: line.slice(1).replace(/^ /, '') });
    } else if (line.startsWith('-')) {
      const ln = hasHunkNums ? String(oldLn++) : String(++seqLn);
      rows.push({ kind: 'del', lineNum: ln, text: line.slice(1).replace(/^ /, '') });
    } else {
      const ln = hasHunkNums ? String(newLn++) : undefined;
      if (hasHunkNums) oldLn++;
      rows.push({ kind: 'ctx', lineNum: ln, text: line });
    }
  }
  return rows;
}

export function FileDiffSheet({ open, file, onCopyPath, onOpenFullFile, onClose }: FileDiffSheetProps) {
  const lastFileRef = useRef<ConversationFileItem | null>(null);
  if (file) lastFileRef.current = file;
  const renderedFile = file || lastFileRef.current;
  if (!renderedFile) return null;

  const rows = parseDiffRows(renderedFile.diff);
  const dirLabel = formatShortDirPath(renderedFile.path);

  return (
    <BottomSheet
      open={Boolean(open && file)}
      title={renderedFile.name}
      subtitle={dirLabel || renderedFile.path}
      centeredTitle
      showDoneButton
      backdropClassName="sheet-backdrop-top"
      testId="file-diff-sheet"
      onClose={onClose}
    >
      <div style={{ padding: '4px 12px 14px' }}>
        <div className="diff-meta-bar">
          <FileTypeBadge name={renderedFile.name} />
          <span className="diff-file-title">{renderedFile.name}</span>
          {renderedFile.changed && (
            <span className="diff-stat-pair">
              {typeof renderedFile.added === 'number' && renderedFile.added > 0 && <span className="diff-add">+{renderedFile.added}</span>}
              {typeof renderedFile.removed === 'number' && renderedFile.removed > 0 && <span className="diff-del">-{renderedFile.removed}</span>}
            </span>
          )}
          {onOpenFullFile && (
            <button
              type="button"
              className="diff-copy-btn primary"
              data-testid="diff-open-full-btn"
              onClick={() => onOpenFullFile(renderedFile.path)}
            >
              <span>阅读全文</span>
            </button>
          )}
          <button
            type="button"
            className="diff-copy-btn"
            onClick={() => onCopyPath(renderedFile.path)}
          >
            <IconCopy size={14} />
            <span>复制路径</span>
          </button>
        </div>

        {rows.length > 0 ? (
          <div className="diff-code-box">
            {rows.map((row, i) => {
              if (row.kind === 'sep') {
                return (
                  <div key={i} className="diff-sep-row">
                    <span className="diff-sep-pill">{row.text}</span>
                  </div>
                );
              }
              return (
                <div key={i} className={`diff-line ${row.kind}`}>
                  {row.lineNum !== undefined && <span className="diff-ln">{row.lineNum}</span>}
                  <span className="diff-code-text">{row.text || ' '}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            {renderedFile.changed ? '该次修改未包含内联 Diff 片段（可在桌面端查看完整改动）' : '该文件在本会话中被读取或引用'}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
