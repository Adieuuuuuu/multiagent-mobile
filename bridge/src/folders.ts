import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FolderEntry, FolderListing } from '../../shared/protocol.js';

const MAX_FOLDERS = 500;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const BLOCKED_FOLDER_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  'appdata',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'windows',
  'windows.old',
  'program files',
  'program files (x86)',
  'recovery',
  'inetpub',
  'boot',
  'msocache',
  'perflogs',
  'config.msi',
  '$winreagent',
  'efi',
]);

/**
 * Prevent browsing into or creating directories inside OS/system/credential directories
 * (while keeping user drives, home subfolders, project folders, and os.tmpdir accessible).
 */
export function isBlockedFolderPath(dirPath: string): boolean {
  let resolved = path.resolve(dirPath);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  const lower = resolved.toLowerCase().replace(/[\\/]+$/, '');
  const segments = lower.split(/[\\/]+/).filter(Boolean);
  // Bridge temporary Claude upstream settings contain live API keys under os.tmpdir().
  if (segments.includes('multiagent-claude-cfg')) return true;
  const tmpRoot = path.resolve(os.tmpdir()).toLowerCase().replace(/[\\/]+$/, '');
  if (lower === tmpRoot || lower.startsWith(`${tmpRoot}${path.sep}`)) return false;
  if (segments.some((s) => BLOCKED_FOLDER_SEGMENTS.has(s))) return true;
  const home = path.resolve(os.homedir()).toLowerCase().replace(/[\\/]+$/, '');
  const usersRoot = path.dirname(home);
  if (
    usersRoot &&
    usersRoot !== path.dirname(usersRoot) &&
    lower.startsWith(`${usersRoot}${path.sep}`) &&
    lower !== home &&
    !lower.startsWith(`${home}${path.sep}`)
  ) {
    return true;
  }
  // Mirror file-reader.ts: reject hidden dot-directories directly under home (e.g. ~/.claude, ~/.codex, ~/.cc-switch).
  if (lower.startsWith(`${home}${path.sep}`)) {
    const first = lower.slice(home.length + 1).split(path.sep)[0];
    if (first.startsWith('.')) return true;
  }
  return false;
}

/** Resolve the shared default root for new cross-agent projects without touching the filesystem. */
export function resolveDefaultProjectsRoot(): string {
  const override = process.env.MULTIAGENT_PROJECTS_ROOT?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), 'Agent', 'Projects');
}

/** All new cross-agent projects live under the shared default root (override: MULTIAGENT_PROJECTS_ROOT). */
export function getDefaultProjectsRoot(): string {
  const root = resolveDefaultProjectsRoot();
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  } catch {
    // Folder browser falls back to the drive/root view when the default root cannot be created
  }
  return root;
}

function fsErrorMessage(err: unknown, fallback: string): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return '文件夹不存在';
  if (code === 'EACCES' || code === 'EPERM') return '无权访问该文件夹';
  if (code === 'ENOTDIR') return '路径不是文件夹';
  if (code === 'EEXIST') return '同名文件夹已存在';
  if (code === 'ENOSPC') return '磁盘空间不足';
  return fallback;
}

export function validateFolderName(raw: string): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error('请输入文件夹名称');
  if (name.length > 120) throw new Error('文件夹名称过长（最多 120 个字符）');
  if (name === '.' || name === '..') throw new Error('文件夹名称无效');
  if (/[\\/\x00-\x1f]/.test(name)) throw new Error('文件夹名称不能包含斜杠或控制字符');
  if (/[<>:"|?*]/.test(name)) throw new Error('文件夹名称不能包含 < > : " | ? * 等字符');
  if (/[. ]$/.test(name)) throw new Error('文件夹名称不能以点或空格结尾');
  if (WINDOWS_RESERVED.test(name)) throw new Error('该名称为系统保留名称，请换一个');
  return name;
}

export function normalizeExistingFolderPath(raw: string): string {
  const input = String(raw ?? '').trim();
  if (!input) throw new Error('缺少文件夹路径');
  if (input.length > 800) throw new Error('文件夹路径过长');
  if (input.includes('\0')) throw new Error('文件夹路径无效');
  if (/^(\\\\|\/\/)/.test(input)) throw new Error('不支持网络共享或 UNC 路径');
  if (!path.isAbsolute(input)) throw new Error('文件夹路径必须为绝对路径');
  const resolved = path.resolve(input);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    throw new Error(fsErrorMessage(err, '无法访问该文件夹'));
  }
  if (!st.isDirectory()) throw new Error('路径不是文件夹');
  return resolved;
}

function dirEntry(parent: string, name: string): FolderEntry | null {
  const full = path.join(parent, name);
  try {
    if (!fs.statSync(full).isDirectory()) return null;
  } catch {
    return null;
  }
  return { name, path: full, ...(name.startsWith('.') ? { hidden: true } : {}) };
}

export function listDesktopFolders(opts: { path?: string; showHidden?: boolean } = {}): FolderListing {
  const raw = String(opts.path ?? '').trim();
  const showHidden = Boolean(opts.showHidden);

  if (!raw) {
    if (process.platform === 'win32') {
      const drives: FolderEntry[] = [];
      for (let c = 65; c <= 90; c++) {
        const letter = String.fromCharCode(c);
        const root = `${letter}:\\`;
        try {
          if (fs.existsSync(root)) drives.push({ name: `${letter}:`, path: root });
        } catch {
          // ignore inaccessible drive letters
        }
      }
      return { path: '', parent: null, folders: drives, roots: true };
    }
    const root = dirEntry('/', '/');
    return { path: '', parent: null, folders: root ? [{ name: '/', path: '/' }] : [], roots: true };
  }

  const dir = normalizeExistingFolderPath(raw);
  if (isBlockedFolderPath(dir)) {
    throw new Error('出于安全策略，不允许远程浏览系统或敏感目录');
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(fsErrorMessage(err, '无法读取该文件夹'));
  }

  const folders: FolderEntry[] = [];
  for (const ent of entries) {
    const name = ent.name;
    if (!showHidden && name.startsWith('.')) continue;
    const fullPath = path.join(dir, name);
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try {
        isDir = fs.statSync(fullPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    if (isBlockedFolderPath(fullPath)) continue;
    folders.push({ name, path: fullPath, ...(name.startsWith('.') ? { hidden: true } : {}) });
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const truncated = folders.length > MAX_FOLDERS;
  const visible = truncated ? folders.slice(0, MAX_FOLDERS) : folders;
  const parentDir = path.dirname(dir);
  const parent = parentDir === dir ? (process.platform === 'win32' ? '' : null) : parentDir;
  return { path: dir, parent, folders: visible, truncated };
}

export function createDesktopFolder(input: { parentPath: string; name: string }): FolderEntry {
  const parent = normalizeExistingFolderPath(input.parentPath);
  if (isBlockedFolderPath(parent)) {
    throw new Error('出于安全策略，不允许在系统或敏感目录中新建文件夹');
  }
  const name = validateFolderName(input.name);
  const target = path.join(parent, name);
  if (isBlockedFolderPath(target)) {
    throw new Error('出于安全策略，不允许创建该名称的敏感目录');
  }
  if (fs.existsSync(target)) throw new Error('同名文件夹已存在');
  try {
    fs.mkdirSync(target);
  } catch (err) {
    throw new Error(fsErrorMessage(err, '新建文件夹失败'));
  }
  return { name, path: target, ...(name.startsWith('.') ? { hidden: true } : {}) };
}

export function removeCreatedProjectDir(dir: string | null | undefined): void {
  if (!dir) return;
  try {
    fs.rmdirSync(dir);
  } catch {
    // only removes an empty folder we just created; leave it if anything else is inside
  }
}

export function ensureNewProjectDir(root: string, rawName: string): string {
  const base = String(root ?? '').trim();
  if (!base || !path.isAbsolute(base)) throw new Error('默认项目目录不可用');
  const name = validateFolderName(rawName);
  try {
    fs.mkdirSync(base, { recursive: true });
  } catch (err) {
    throw new Error(fsErrorMessage(err, '无法创建默认项目目录'));
  }
  const target = path.join(path.resolve(base), name);
  if (fs.existsSync(target)) throw new Error('同名文件夹已存在');
  try {
    fs.mkdirSync(target);
  } catch (err) {
    throw new Error(fsErrorMessage(err, '新建文件夹失败'));
  }
  return target;
}
