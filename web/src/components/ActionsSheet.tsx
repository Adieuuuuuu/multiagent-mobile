import { useState } from 'react';
import type { SessionSummary } from '@shared/protocol';
import { BottomSheet } from './BottomSheet';
import { IconCopy, IconFolder, IconPin, IconRefresh, IconSearch } from './BrandIcons';

interface ActionsSheetProps {
  open: boolean;
  summary: SessionSummary;
  onTogglePin: () => void;
  onRename: (nextTitle: string) => void;
  onCopyTranscript: () => void;
  onRefresh: () => void;
  onFilterMessages: (query: string) => void;
  onClose: () => void;
}

export function ActionsSheet({
  open,
  summary,
  onTogglePin,
  onRename,
  onCopyTranscript,
  onRefresh,
  onFilterMessages,
  onClose,
}: ActionsSheetProps) {
  const [searchText, setSearchText] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(summary.title);

  return (
    <BottomSheet open={open} onClose={onClose}>
      <div style={{ padding: '4px 10px 10px' }}>
        <div className="search-input-box">
          <IconSearch size={17} />
          <input
            type="search"
            placeholder="Search messages in conversation"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              onFilterMessages(e.target.value);
            }}
          />
        </div>
      </div>

      {renaming ? (
        <div style={{ padding: '8px 12px 12px', display: 'flex', gap: 8 }}>
          <input
            className="login-input"
            style={{ marginBottom: 0, height: 40 }}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            autoFocus
          />
          <button
            type="button"
            className="primary-btn"
            style={{ width: 76, height: 40 }}
            onClick={() => {
              if (titleDraft.trim()) onRename(titleDraft.trim());
              setRenaming(false);
              onClose();
            }}
          >
            保存
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="sheet-row"
          onClick={() => {
            setTitleDraft(summary.title);
            setRenaming(true);
          }}
        >
          <span aria-hidden="true" style={{ width: 18, textAlign: 'center' }}>✎</span>
          <span className="sheet-row-main">Rename Conversation</span>
        </button>
      )}

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onTogglePin();
          onClose();
        }}
      >
        <IconPin size={18} filled={summary.pinned} />
        <span className="sheet-row-main">{summary.pinned ? 'Unpin Conversation' : 'Pin Conversation'}</span>
      </button>

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onCopyTranscript();
          onClose();
        }}
      >
        <IconCopy size={18} />
        <span className="sheet-row-main">Copy Full Transcript</span>
      </button>

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onRefresh();
          onClose();
        }}
      >
        <IconRefresh size={18} />
        <span className="sheet-row-main">Refresh Conversation</span>
      </button>

      {summary.projectPath && (
        <>
          <div className="sheet-divider" />
          <div className="sheet-row" style={{ cursor: 'default' }}>
            <IconFolder size={18} />
            <div className="sheet-row-main">
              <span>Project Folder</span>
              <span className="sheet-row-sub">{summary.projectPath}</span>
            </div>
          </div>
        </>
      )}
    </BottomSheet>
  );
}
