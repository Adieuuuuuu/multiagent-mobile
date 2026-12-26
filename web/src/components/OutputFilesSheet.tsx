import { useMemo, useState } from 'react';
import { formatBytes } from '@shared/format';
import type { SessionArtifactFile } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { FileTypeBadge, IconChevron, IconSearch } from './BrandIcons';
import { formatShortDirPath } from './FilesSheet';

interface OutputFilesSheetProps {
  open: boolean;
  files: SessionArtifactFile[];
  onOpenFile: (filePath: string) => void;
  onClose: () => void;
}

const CATEGORY_LABEL: Record<SessionArtifactFile['category'], string> = {
  artifact: 'Artifacts',
  output: 'Output Files',
  created: 'Created Files',
};

const CATEGORY_ORDER: SessionArtifactFile['category'][] = ['artifact', 'output', 'created'];

export function OutputFilesSheet({ open, files, onOpenFile, onClose }: OutputFilesSheetProps) {
  const [query, setQuery] = useState('');

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? files.filter((f) => `${f.name} ${f.path}`.toLowerCase().includes(q))
      : files;
    return CATEGORY_ORDER.map((cat) => ({
      category: cat,
      label: CATEGORY_LABEL[cat],
      items: filtered.filter((f) => f.category === cat),
    })).filter((g) => g.items.length > 0);
  }, [files, query]);

  return (
    <BottomSheet
      open={open}
      title="Files"
      subtitle={files.length > 0 ? `${files.length} generated / artifact files` : 'No output files'}
      centeredTitle
      showDoneButton
      testId="output-files-sheet"
      onClose={onClose}
    >
      {files.length > 5 && (
        <div style={{ padding: '0 10px 10px' }}>
          <div className="search-input-box">
            <IconSearch size={16} />
            <input
              type="search"
              placeholder="Search output files..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
      )}

      {grouped.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          {files.length === 0 ? '本会话暂无生成的产物或输出文件' : '没有匹配的文件'}
        </div>
      ) : (
        <div className="output-files-groups">
          {grouped.map((g) => (
            <div key={g.category} className="output-files-group">
              <div className="output-files-group-label">
                <span>{g.label}</span>
                <span>{g.items.length}</span>
              </div>
              <div className="output-files-card">
                {g.items.map((file, idx) => {
                  const dir = formatShortDirPath(file.path);
                  const sizeLabel = typeof file.sizeBytes === 'number' && file.sizeBytes > 0
                    ? formatBytes(file.sizeBytes)
                    : '';
                  return (
                    <button
                      key={`${file.path}-${idx}`}
                      type="button"
                      className="output-file-row"
                      data-testid={`output-file-row-${idx}`}
                      onClick={() => onOpenFile(file.path)}
                    >
                      <FileTypeBadge name={file.name} />
                      <div className="output-file-main">
                        <span className="output-file-name">{file.name}</span>
                        <span className="output-file-sub">
                          {[dir || file.path, sizeLabel].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                      <IconChevron dir="right" size={14} />
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </BottomSheet>
  );
}
