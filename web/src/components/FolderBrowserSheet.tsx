import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentId, FolderListing, ProjectOption } from '@shared/protocol';
import { api } from '../api';
import { usePresence } from '../hooks/usePresence';
import { BottomSheet } from './BottomSheet';
import { DotsMatrixSpinner, IconBack, IconChevron, IconEye, IconFolder, IconFolderPlus, IconFolderUp } from './BrandIcons';

interface FolderBrowserSheetProps {
  open: boolean;
  agent: AgentId;
  defaultRoot?: string;
  newFolderModalOpen: boolean;
  onRequestNewFolder: () => void;
  onCancelNewFolder: () => void;
  onProjectCreated: (project: ProjectOption) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export function FolderBrowserSheet({
  open,
  agent,
  defaultRoot,
  newFolderModalOpen,
  onRequestNewFolder,
  onCancelNewFolder,
  onProjectCreated,
  onClose,
  onNotify,
}: FolderBrowserSheetProps) {
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [currentPath, setCurrentPath] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const reqSeqRef = useRef(0);
  const unavailableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionEpochRef = useRef(0);
  const openRef = useRef(open);
  const newFolderModalOpenRef = useRef(newFolderModalOpen);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  openRef.current = open;
  newFolderModalOpenRef.current = newFolderModalOpen;
  const newFolderPresence = usePresence(newFolderModalOpen, 170);

  const clearUnavailableTimer = useCallback(() => {
    if (unavailableTimerRef.current) {
      clearTimeout(unavailableTimerRef.current);
      unavailableTimerRef.current = null;
    }
  }, []);

  const loadFolder = useCallback(
    async (target: string, hidden: boolean): Promise<'ok' | 'error' | 'stale'> => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.listFolders({ path: target, showHidden: hidden });
        if (seq !== reqSeqRef.current) return 'stale';
        clearUnavailableTimer();
        setUnavailable(false);
        setListing(res);
        setCurrentPath(res.path);
        return 'ok';
      } catch (err) {
        if (seq !== reqSeqRef.current) return 'stale';
        setListing(null);
        setError(err instanceof Error ? err.message : '无法读取文件夹');
        if (!unavailableTimerRef.current) {
          unavailableTimerRef.current = setTimeout(() => {
            unavailableTimerRef.current = null;
            if (openRef.current) setUnavailable(true);
          }, 10_000);
        }
        return 'error';
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [clearUnavailableTimer]
  );

  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      clearUnavailableTimer();
      setUnavailable(false);
      return;
    }
    sessionEpochRef.current += 1;
    setShowHidden(false);
    setListing(null);
    setError(null);
    setActionError(null);
    setCreatingProject(false);
    setCurrentPath((defaultRoot || '').trim());
    const initial = (defaultRoot || '').trim();
    void (async () => {
      const res = await loadFolder(initial, false);
      if (res === 'error' && initial) {
        await loadFolder('', false);
      }
    })();
  }, [open, agent, defaultRoot, loadFolder, clearUnavailableTimer]);

  // Folder loading retries silently while showing the spinner, matching the app-wide fresh-data-only policy.
  useEffect(() => {
    if (!open || !error || listing) return;
    const timer = setInterval(() => {
      void loadFolder(currentPath || defaultRoot || '', showHidden);
    }, 3000);
    return () => clearInterval(timer);
  }, [open, error, listing, currentPath, defaultRoot, showHidden, loadFolder]);

  useEffect(() => () => clearUnavailableTimer(), [clearUnavailableTimer]);

  useEffect(() => {
    if (!newFolderModalOpen) return;
    setNewFolderName('');
    setNewFolderError(null);
    setCreatingFolder(false);
    const timer = setTimeout(() => newFolderInputRef.current?.focus(), 60);
    return () => clearTimeout(timer);
  }, [newFolderModalOpen]);

  const handleToggleHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    setActionError(null);
    void loadFolder(currentPath || listing?.path || '', next);
  };

  const handleCreateProject = async () => {
    if (!listing?.path || loading || creatingProject) return;
    const epoch = sessionEpochRef.current;
    setCreatingProject(true);
    setActionError(null);
    try {
      const project = await api.createProject({ agent, folderPath: listing.path });
      if (!openRef.current || epoch !== sessionEpochRef.current) {
        onNotify(`已创建项目：${project.name}`);
        return;
      }
      onProjectCreated(project);
    } catch (err) {
      if (openRef.current && epoch === sessionEpochRef.current) {
        setActionError(err instanceof Error ? err.message : '创建项目失败');
      }
    } finally {
      if (openRef.current && epoch === sessionEpochRef.current) setCreatingProject(false);
    }
  };

  const handleCreateFolder = async () => {
    if (!newFolderModalOpen || creatingFolder) return;
    const name = newFolderName.trim();
    if (!name) {
      setNewFolderError('请输入文件夹名称');
      return;
    }
    if (!currentPath) {
      setNewFolderError('请先进入一个文件夹');
      return;
    }
    const epoch = sessionEpochRef.current;
    const parentPath = currentPath;
    const hidden = showHidden;
    setCreatingFolder(true);
    setNewFolderError(null);
    try {
      const entry = await api.createFolder({ parentPath, name });
      if (!openRef.current || epoch !== sessionEpochRef.current) {
        onNotify(`已新建文件夹：${entry.name}`);
        return;
      }
      if (newFolderModalOpenRef.current) onCancelNewFolder();
      onNotify(`已新建文件夹：${entry.name}`);
      setActionError(null);
      await loadFolder(entry.path, hidden);
    } catch (err) {
      if (newFolderModalOpenRef.current && epoch === sessionEpochRef.current) {
        setNewFolderError(err instanceof Error ? err.message : '新建文件夹失败');
      }
    } finally {
      if (epoch === sessionEpochRef.current) setCreatingFolder(false);
    }
  };

  const closeNewFolderModal = () => {
    if (creatingFolder) return;
    onCancelNewFolder();
  };

  return (
    <>
      <BottomSheet
        open={open}
        title="Open Folder"
        centeredTitle
        showDoneButton
        testId="folder-browser-sheet"
        headerLeft={
          <button type="button" className="sheet-back-circle" aria-label="返回项目列表" onClick={onClose}>
            <IconBack size={18} />
          </button>
        }
        onClose={onClose}
        footer={
          <div className="folder-browser-footer">
            <button
              type="button"
              className="sheet-row folder-action-row"
              data-testid="folder-new-btn"
              disabled={!currentPath || loading || creatingProject}
              onClick={onRequestNewFolder}
            >
              <IconFolderPlus size={18} />
              <span className="folder-row-name">New Folder</span>
            </button>
            <div className="sheet-row folder-toggle-row">
              <IconEye size={18} />
              <span className="folder-row-name">Show Hidden Folders</span>
              <button
                type="button"
                role="switch"
                aria-checked={showHidden}
                aria-label="Show Hidden Folders"
                className={`folder-switch ${showHidden ? 'on' : ''}`}
                data-testid="folder-hidden-toggle"
                onClick={handleToggleHidden}
              >
                <span className="folder-switch-knob" />
              </button>
            </div>
            <button
              type="button"
              className="primary-btn folder-create-btn"
              data-testid="folder-create-project-btn"
              disabled={!listing?.path || loading || creatingProject}
              onClick={() => void handleCreateProject()}
            >
              {creatingProject ? 'Creating…' : 'Create Project'}
            </button>
          </div>
        }
      >
        <div className="folder-browser">
          <div className="folder-current-card">
            <span className="folder-current-label">Current Folder</span>
            <span className="folder-current-path" data-testid="folder-current-path">
              {listing?.roots ? '此电脑' : listing?.path || currentPath || '—'}
            </span>
          </div>

          {!listing && (loading || error) && (
            <div className="folder-loading" data-testid="folder-loading">
              <DotsMatrixSpinner size={18} />
              {unavailable && <span className="folder-unavailable-text">连接不上电脑</span>}
            </div>
          )}

          {listing && (
            <div className="folder-list" data-testid="folder-list">
              {listing.parent !== null && (
                <button
                  type="button"
                  className="sheet-row folder-row"
                  data-testid="folder-parent-row"
                  onClick={() => void loadFolder(listing.parent || '', showHidden)}
                >
                  <IconFolderUp size={18} />
                  <span className="folder-row-name">Parent Folder</span>
                  <IconChevron dir="right" size={14} />
                </button>
              )}
              {listing.folders.length === 0 ? (
                <div className="folder-empty">
                  {listing.roots ? '未找到可用磁盘' : '此文件夹中没有子文件夹'}
                </div>
              ) : (
                listing.folders.map((folder) => (
                  <button
                    key={folder.path}
                    type="button"
                    className="sheet-row folder-row"
                    data-testid={`folder-row-${folder.name}`}
                    onClick={() => void loadFolder(folder.path, showHidden)}
                  >
                    <IconFolder size={18} />
                    <div className="sheet-row-main">
                      <span className="folder-row-name">{folder.name}</span>
                      {folder.hidden && <span className="folder-hidden-tag">Hidden</span>}
                    </div>
                    <IconChevron dir="right" size={14} />
                  </button>
                ))
              )}
              {listing.truncated && (
                <div className="folder-note">子文件夹过多，仅显示前 500 个，可进入子文件夹继续浏览</div>
              )}
            </div>
          )}

          {loading && listing && (
            <div className="folder-inline-loading">
              <DotsMatrixSpinner size={14} />
              <span>正在读取…</span>
            </div>
          )}

          {actionError && (
            <div className="folder-action-error" data-testid="folder-action-error">
              {actionError}
            </div>
          )}

        </div>
      </BottomSheet>

      {newFolderPresence.mounted && (
        <div
          className={`modal-backdrop folder-modal-backdrop ${newFolderPresence.closing ? 'is-closing' : 'is-open'}`}
          data-testid="new-folder-dialog"
          onClick={(e) => {
            if (e.target === e.currentTarget && !newFolderPresence.closing) closeNewFolderModal();
          }}
        >
          <div
            className={`folder-dialog ${newFolderPresence.closing ? 'is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="New Folder"
          >
            <div className="folder-dialog-title">New Folder</div>
            <input
              ref={newFolderInputRef}
              type="text"
              className="folder-dialog-input"
              data-testid="new-folder-input"
              placeholder="Folder name"
              value={newFolderName}
              disabled={creatingFolder}
              onChange={(e) => {
                setNewFolderName(e.target.value);
                if (newFolderError) setNewFolderError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleCreateFolder();
                }
              }}
            />
            {newFolderError && (
              <div className="folder-dialog-error" data-testid="new-folder-error">
                {newFolderError}
              </div>
            )}
            <div className="folder-dialog-actions">
              <button
                type="button"
                className="folder-dialog-btn cancel"
                disabled={creatingFolder}
                onClick={closeNewFolderModal}
              >
                Cancel
              </button>
              <button
                type="button"
                className="folder-dialog-btn create"
                data-testid="new-folder-create-btn"
                disabled={creatingFolder || !newFolderName.trim()}
                onClick={() => void handleCreateFolder()}
              >
                {creatingFolder ? 'Creating…' : 'Create'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
