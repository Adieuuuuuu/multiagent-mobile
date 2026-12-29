import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { basenameFromPath } from '../../shared/format.js';
import type { ChatMessage, SessionArtifactFile } from '../../shared/protocol.js';

const DELIVERABLE_EXT_RE = /\.(pdf|docx|doc|pptx|ppt|xlsx|xls|csv|md|markdown|html|htm|png|jpg|jpeg|webp|gif|svg|txt|json|zip|apk)$/i;

function decodeFileUrl(raw: string): string {
  try {
    let cleaned = decodeURIComponent(raw.replace(/^file:\/\//i, '').replace(/#.*$/, ''));
    if (/^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
    return cleaned.replace(/\//g, '\\');
  } catch {
    return '';
  }
}

function addCandidate(
  map: Map<string, SessionArtifactFile>,
  filePath: string,
  category: SessionArtifactFile['category'],
  projectPath?: string
): void {
  if (!filePath) return;
  let resolved = filePath.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!resolved) return;
  if (resolved.startsWith('file://')) resolved = decodeFileUrl(resolved);
  if (!path.isAbsolute(resolved) && projectPath) {
    resolved = path.resolve(projectPath, resolved);
  }
  if (!path.isAbsolute(resolved)) return;
  // Skip temp / system internal logs
  const lower = resolved.toLowerCase();
  if (
    lower.includes('\\.system_generated\\') ||
    lower.includes('\\.user_uploaded\\') ||
    lower.includes('\\node_modules\\') ||
    lower.includes('\\.git\\')
  ) {
    return;
  }
  const key = resolved.replace(/\\/g, '/').toLowerCase();
  const existing = map.get(key);
  if (existing) {
    // Prefer artifact > output > created
    const rank = { artifact: 3, output: 2, created: 1 };
    if (rank[category] > rank[existing.category]) existing.category = category;
    return;
  }
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile()) return;
    const name = basenameFromPath(resolved) || path.basename(resolved);
    const ext = path.extname(name).replace(/^\./, '').toLowerCase() || undefined;
    map.set(key, {
      path: resolved,
      name,
      category,
      sizeBytes: st.size,
      modifiedAt: Math.round(st.mtimeMs),
      ext,
    });
  } catch {
    // File does not exist on disk — skip stale/removed references
  }
}

/**
 * Collect real conversation artifacts & generated/output files across Antigravity, Claude Code, and Codex.
 * Strictly separated from code-diff Review Changes (`fileChanges`).
 */
export function collectSessionOutputFiles(opts: {
  agent: 'antigravity' | 'claude' | 'codex';
  nativeId: string;
  messages: ChatMessage[];
  projectPath?: string;
}): SessionArtifactFile[] {
  const byPath = new Map<string, SessionArtifactFile>();

  // 1. Antigravity native brain artifacts (`~/.gemini/antigravity/brain/<nativeId>/*`)
  if (opts.agent === 'antigravity' && opts.nativeId && !/[/\\]/.test(opts.nativeId) && opts.nativeId !== '.' && opts.nativeId !== '..' && !opts.nativeId.includes('..')) {
    const brainRoot = path.resolve(os.homedir(), '.gemini', 'antigravity', 'brain');
    const brainDir = path.resolve(brainRoot, opts.nativeId);
    if (brainDir.toLowerCase().startsWith(`${brainRoot.toLowerCase()}${path.sep}`) && fs.existsSync(brainDir)) {
      try {
        for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(brainDir, entry.name);
          if (entry.isFile()) {
            addCandidate(byPath, full, 'artifact', opts.projectPath);
          } else if (entry.isDirectory() && entry.name !== 'scratch') {
            try {
              for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
                if (sub.isFile() && !sub.name.startsWith('.')) {
                  addCandidate(byPath, path.join(full, sub.name), 'artifact', opts.projectPath);
                }
              }
            } catch {}
          }
        }
      } catch {}
    }
  }

  // 2. Files created during turns & deliverable files referenced in assistant replies
  const fileUrlRe = /file:\/\/\/[^\s)"'<>]+/gi;
  const winAbsRe = /([A-Za-z]:\\[^\s"'<>`*?|]+\.[A-Za-z0-9]{2,8})/g;
  // Windows paths containing spaces (this repo's own "agent mobile" folder, "Upload Files", etc.):
  // accept quoted/backticked paths and deliverable-extension paths on a line without quotes.
  const quotedWinRe = /["'`]([A-Za-z]:\\[^"'`\r\n<>|]+?\.[A-Za-z0-9]{2,8})["'`]/g;
  const spacedWinDeliverableRe =
    /([A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]{1,100}\\){1,12}[^\\/:*?"<>|\r\n]{1,160}\.(?:pdf|docx|doc|pptx|ppt|xlsx|xls|csv|md|markdown|html|htm|png|jpg|jpeg|webp|gif|svg|txt|json|zip|apk))\b/gi;

  for (const msg of opts.messages) {
    if (msg.role !== 'assistant') continue;
    for (const fc of msg.fileChanges || []) {
      if (fc.kind === 'create') {
        const cat: SessionArtifactFile['category'] = DELIVERABLE_EXT_RE.test(fc.path) ? 'output' : 'created';
        addCandidate(byPath, fc.path, cat, opts.projectPath);
      } else if (DELIVERABLE_EXT_RE.test(fc.path) && !/\.(json|ts|tsx|js|jsx|css)$/i.test(fc.path)) {
        addCandidate(byPath, fc.path, 'output', opts.projectPath);
      }
    }
    // Codex output citations + inline images extracted from the message (removed from `content`).
    for (const d of msg.deliverables || []) {
      addCandidate(byPath, d.path, 'output', opts.projectPath);
    }
    for (const att of msg.attachments || []) {
      if (att.kind === 'image' && att.sourcePath) {
        addCandidate(byPath, att.sourcePath, 'output', opts.projectPath);
      }
    }
    const content = msg.content || '';
    if (content) {
      let m: RegExpExecArray | null;
      fileUrlRe.lastIndex = 0;
      while ((m = fileUrlRe.exec(content)) !== null) {
        addCandidate(byPath, m[0], 'output', opts.projectPath);
      }
      winAbsRe.lastIndex = 0;
      while ((m = winAbsRe.exec(content)) !== null) {
        const p = m[1].replace(/[.,;:!?)\]]+$/, '');
        if (DELIVERABLE_EXT_RE.test(p)) {
          addCandidate(byPath, p, 'output', opts.projectPath);
        }
      }
      quotedWinRe.lastIndex = 0;
      while ((m = quotedWinRe.exec(content)) !== null) {
        const p = m[1].replace(/[.,;:!?)\]]+$/, '');
        if (DELIVERABLE_EXT_RE.test(p)) {
          addCandidate(byPath, p, 'output', opts.projectPath);
        }
      }
      spacedWinDeliverableRe.lastIndex = 0;
      while ((m = spacedWinDeliverableRe.exec(content)) !== null) {
        addCandidate(byPath, m[1].trim(), 'output', opts.projectPath);
      }
    }
  }

  const rank = { artifact: 3, output: 2, created: 1 };
  return Array.from(byPath.values())
    .sort((a, b) => rank[b.category] - rank[a.category] || (b.modifiedAt || 0) - (a.modifiedAt || 0))
    .slice(0, 60);
}
