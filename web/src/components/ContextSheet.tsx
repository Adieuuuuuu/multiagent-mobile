import { useRef } from 'react';
import { BottomSheet } from './BottomSheet';
import { IconFolder, IconGauge, IconRefresh } from './BrandIcons';

interface ContextSheetProps {
  open: boolean;
  canAttachImages: boolean;
  projectPath?: string;
  onAttachImages: (files: FileList) => void;
  onInsertMention: (snippet: string) => void;
  onOpenUsage: () => void;
  onRefresh: () => void;
  onClose: () => void;
}

export function ContextSheet({
  open,
  canAttachImages,
  projectPath,
  onAttachImages,
  onInsertMention,
  onOpenUsage,
  onRefresh,
  onClose,
}: ContextSheetProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);

  return (
    <BottomSheet open={open} title="Add Context" onClose={onClose}>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onAttachImages(e.target.files);
            e.target.value = '';
            onClose();
          }
        }}
      />

      <button
        type="button"
        className="sheet-row"
        disabled={!canAttachImages}
        style={!canAttachImages ? { opacity: 0.48 } : undefined}
        onClick={() => fileRef.current?.click()}
      >
        <span aria-hidden="true" style={{ width: 20, textAlign: 'center' }}>📎</span>
        <div className="sheet-row-main">
          <span>Images / Screenshots</span>
          {!canAttachImages && <span className="sheet-row-sub">当前 Agent 通道暂不支持图片上传</span>}
        </div>
      </button>

      {projectPath && (
        <button
          type="button"
          className="sheet-row"
          onClick={() => {
            onInsertMention(projectPath);
            onClose();
          }}
        >
          <IconFolder size={18} />
          <div className="sheet-row-main">
            <span>Insert Project Path</span>
            <span className="sheet-row-sub">{projectPath}</span>
          </div>
        </button>
      )}

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onInsertMention('@');
          onClose();
        }}
      >
        <span aria-hidden="true" style={{ width: 20, textAlign: 'center', fontWeight: 500 }}>@</span>
        <span className="sheet-row-main">Mentions</span>
      </button>

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onInsertMention('/');
          onClose();
        }}
      >
        <span aria-hidden="true" style={{ width: 20, textAlign: 'center', fontWeight: 500 }}>/</span>
        <span className="sheet-row-main">Actions</span>
      </button>

      <div className="sheet-divider" />

      <button
        type="button"
        className="sheet-row"
        onClick={() => {
          onClose();
          onOpenUsage();
        }}
      >
        <IconGauge size={18} />
        <span className="sheet-row-main">Context Window &amp; Limits</span>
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
        <span className="sheet-row-main">Sync from Desktop</span>
      </button>
    </BottomSheet>
  );
}
