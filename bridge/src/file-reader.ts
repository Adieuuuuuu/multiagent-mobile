import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type {
  FilePreviewPdfPage,
  FilePreviewResult,
  FilePreviewSheetData,
  FilePreviewSlideData,
} from '../../shared/protocol.js';
import { BRIDGE_CACHE_DIR, DEFAULT_UPLOADS_DIR } from './config.js';
import { resolveDefaultProjectsRoot } from './folders.js';
import { mediaStore } from './media-store.js';

const rawExecFileAsync = promisify(execFile);
// Cap concurrent preview helper processes (PDF/Office/thumbnail rendering) so fast page swipes cannot
// spawn dozens of Python processes at once.
let activePythonProcs = 0;
const pythonProcWaiters: Array<() => void> = [];
async function withPythonSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activePythonProcs < 2) {
    activePythonProcs++;
  } else {
    await new Promise<void>((resolve) => {
      pythonProcWaiters.push(() => {
        activePythonProcs++;
        resolve();
      });
    });
  }
  try {
    return await fn();
  } finally {
    activePythonProcs = Math.max(0, activePythonProcs - 1);
    const next = pythonProcWaiters.shift();
    if (next) next();
  }
}
async function execFileAsync(
  _cmd: string,
  args: string[],
  opts?: { timeout?: number; windowsHide?: boolean; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  return withPythonSlot(() => rawExecFileAsync('python', args, opts) as Promise<{ stdout: string; stderr: string }>);
}

const MAX_TEXT_PREVIEW_BYTES = 320 * 1024;
const MAX_INLINE_DOWNLOAD_BYTES = 600 * 1024;
const MAX_R2_DOWNLOAD_BYTES = 120 * 1024 * 1024;
export const PDF_CACHE_DIR = path.join(BRIDGE_CACHE_DIR, 'pdf-pages');
export const OFFICE_PDF_CACHE_DIR = path.join(BRIDGE_CACHE_DIR, 'office-pdfs');

const OFFICE_CONVERTIBLE_EXTS = new Set([
  '.pptx',
  '.ppt',
  '.dps',
  '.docx',
  '.doc',
  '.wps',
  '.xlsx',
  '.xlsm',
  '.xls',
  '.et',
]);

// Serialize Windows Office COM conversions (concurrency = 1) so PowerPoint/Word/Excel COM servers never collide.
let officeConvertChain: Promise<unknown> = Promise.resolve();
const inflightOfficePdfs = new Map<string, Promise<string>>();
function withOfficeConvertSlot<T>(fn: () => Promise<T>): Promise<T> {
  const next = officeConvertChain.then(fn, fn);
  officeConvertChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const PDF_WORKER_IDLE_MS = 5 * 60 * 1000;
const PDF_WORKER_JOB_TIMEOUT_MS = 18_000;
const PYTHON_PDF_RENDER_LOOP = [
  'import json, os, sys',
  'try:',
  '    import pymupdf',
  'except ImportError:',
  '    import fitz as pymupdf',
  'try:',
  '    from PIL import Image, features as pil_features',
  '    HAS_WEBP = bool(pil_features.check("webp"))',
  'except Exception:',
  '    Image = None',
  '    HAS_WEBP = False',
  'for raw in sys.stdin:',
  '    line = raw.strip()',
  '    if not line:',
  '        continue',
  '    req_id = None',
  '    try:',
  '        req = json.loads(line)',
  '        req_id = req.get("id")',
  '        src, out_dir, h, want = req["src"], req["outDir"], req["hash"], req["pages"]',
  '        rendered = []',
  '        with pymupdf.open(src) as doc:',
  '            total = len(doc)',
  '            for pno in want:',
  '                if pno < 1 or pno > total:',
  '                    continue',
  '                ext = "webp" if (HAS_WEBP and Image is not None) else "jpg"',
  '                out_path = os.path.join(out_dir, f"pdf3_{h}_p{pno}.{ext}")',
  '                page = doc[pno - 1]',
  '                rect = page.rect',
  '                scale = min(3.0, max(1.0, 1080.0 / max(1.0, rect.width)))',
  '                if max(rect.width, rect.height) * scale > 2160.0:',
  '                    scale = max(1.0, 2160.0 / max(1.0, max(rect.width, rect.height)))',
  '                if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:',
  '                    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)',
  '                    tmp_path = out_path + ".tmp." + str(os.getpid())',
  '                    try:',
  '                        if ext == "webp":',
  '                            im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)',
  '                            im.save(tmp_path, "WEBP", quality=76, method=4)',
  '                        else:',
  '                            pix.save(tmp_path, jpg_quality=74)',
  '                        os.replace(tmp_path, out_path)',
  '                    finally:',
  '                        if os.path.exists(tmp_path):',
  '                            try:',
  '                                os.unlink(tmp_path)',
  '                            except OSError:',
  '                                pass',
  '                    w, ht = pix.width, pix.height',
  '                else:',
  '                    w, ht = int(round(rect.width * scale)), int(round(rect.height * scale))',
  '                rendered.append({"page": pno, "outPath": out_path, "width": w, "height": ht})',
  '        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "pageCount": total, "pages": rendered}, ensure_ascii=False) + "\\n")',
  '        sys.stdout.flush()',
  '    except Exception as e:',
  '        sys.stdout.write(json.dumps({"id": req_id, "ok": False, "err": str(e)[:240]}, ensure_ascii=False) + "\\n")',
  '        sys.stdout.flush()',
].join('\n');

interface PdfRenderJobResult {
  pageCount: number;
  pages: Array<{ page: number; outPath: string; width: number; height: number }>;
}

/** Single warm PyMuPDF + Pillow worker so PDF/Word/PPT page turns don't pay ~300ms Python+PyMuPDF import each time. */
class PersistentPdfWorker {
  private proc: ChildProcess | null = null;
  private buffer = '';
  private busy = false;
  private currentReqId: number | null = null;
  private currentResolve: ((res: PdfRenderJobResult | null) => void) | null = null;
  private jobTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private nextReqId = 1;
  private queue: Array<{
    src: string;
    outDir: string;
    hash: string;
    pages: number[];
    resolve: (res: PdfRenderJobResult | null) => void;
  }> = [];

  run(src: string, outDir: string, hash: string, pages: number[]): Promise<PdfRenderJobResult | null> {
    return new Promise((resolve) => {
      this.queue.push({ src, outDir, hash, pages, resolve });
      this.pump();
    });
  }

  private resetProc(): void {
    if (this.jobTimer) {
      clearTimeout(this.jobTimer);
      this.jobTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    this.buffer = '';
    this.busy = false;
    const resolve = this.currentResolve;
    this.currentResolve = null;
    this.currentReqId = null;
    try {
      p?.kill();
    } catch {}
    resolve?.(null);
    this.pump();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.busy) this.resetProc();
    }, PDF_WORKER_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private ensureProc(): ChildProcess | null {
    if (this.proc && !this.proc.killed) return this.proc;
    try {
      const proc = spawn('python', ['-X', 'utf8', '-u', '-c', PYTHON_PDF_RENDER_LOOP], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      this.proc = proc;
      this.buffer = '';
      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        if (this.proc !== proc) return;
        this.buffer += chunk;
        let nl = this.buffer.indexOf('\n');
        while (nl >= 0) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          nl = this.buffer.indexOf('\n');
          if (!line) continue;
          let parsed: { id?: number; ok?: boolean; pageCount?: number; pages?: PdfRenderJobResult['pages'] } | null = null;
          try {
            parsed = JSON.parse(line) as { id?: number; ok?: boolean; pageCount?: number; pages?: PdfRenderJobResult['pages'] };
          } catch {
            continue;
          }
          if (parsed && this.currentReqId !== null && parsed.id === this.currentReqId) {
            if (this.jobTimer) {
              clearTimeout(this.jobTimer);
              this.jobTimer = null;
            }
            const done = this.currentResolve;
            this.currentResolve = null;
            this.currentReqId = null;
            this.busy = false;
            this.armIdle();
            done?.(
              parsed.ok && typeof parsed.pageCount === 'number' && Array.isArray(parsed.pages)
                ? { pageCount: parsed.pageCount, pages: parsed.pages }
                : null
            );
            this.pump();
          }
        }
      });
      const onDead = () => {
        if (this.proc === proc) this.resetProc();
      };
      proc.on('error', onDead);
      proc.on('exit', onDead);
      proc.stdin?.on('error', onDead);
      this.armIdle();
      return proc;
    } catch {
      this.proc = null;
      return null;
    }
  }

  private pump(): void {
    if (this.busy || this.queue.length === 0) return;
    const job = this.queue.shift()!;
    const proc = this.ensureProc();
    if (!proc) {
      job.resolve(null);
      this.pump();
      return;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const reqId = this.nextReqId++;
    this.busy = true;
    this.currentReqId = reqId;
    this.currentResolve = job.resolve;
    this.jobTimer = setTimeout(() => this.resetProc(), PDF_WORKER_JOB_TIMEOUT_MS);
    this.jobTimer.unref?.();
    try {
      proc.stdin?.write(
        `${JSON.stringify({ id: reqId, src: job.src, outDir: job.outDir, hash: job.hash, pages: job.pages })}\n`
      );
    } catch {
      this.resetProc();
    }
  }

  dispose(): void {
    for (const j of this.queue.splice(0)) j.resolve(null);
    this.resetProc();
  }
}

const pdfWorker = new PersistentPdfWorker();
export function disposePdfRenderWorker(): void {
  pdfWorker.dispose();
}
process.once('exit', () => {
  pdfWorker.dispose();
});

const previewCache = new Map<string, { mtimeMs: number; size: number; result: FilePreviewResult }>();
const MAX_PREVIEW_CACHE = 40;

const BLOCKED_BASENAMES = new Set([
  '.env',
  '.dev.vars',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'cookies',
  'login data',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const BLOCKED_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx']);

const SENSITIVE_DIR_SEGMENTS = new Set([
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
]);

/** Exact credential/state files (relative to the user's home directory, forward slashes, lowercase). */
const SENSITIVE_HOME_RELATIVE = new Set([
  '.codex/auth.json',
  '.claude.json',
  '.claude/.credentials.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.git-credentials',
  '.docker/config.json',
]);

/** Claude Desktop 3p creates per-session scratch workspaces here for the virtual "无项目" mode. */
function claudeScratchRootLower(): string {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return `${path.resolve(localApp, 'Claude-3p', 'scratch-workspaces').toLowerCase().replace(/[\\/]+$/, '')}${path.sep}`;
}

/** True for a Claude scratch workspace directory itself or any file inside one (symlinks resolved first). */
export function isClaudeScratchWorkspacePath(p: string | undefined | null): boolean {
  if (!p || typeof p !== 'string') return false;
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  const lower = resolved.toLowerCase();
  const root = claudeScratchRootLower();
  if (!lower.startsWith(root)) return false;
  const rest = lower.slice(root.length).split(/[\\/]+/).filter(Boolean);
  return rest.length >= 3 && /^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/i.test(rest[2]);
}

/** Text-level credential guard used as a last line of defense for generic preview/download paths. */
const CREDENTIAL_TEXT_RE =
  /(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|OPENAI_API_KEY|DEEPSEEK_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY|BRIDGE_TOKEN|APP_PASSCODE|SESSION_SECRET)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-[\]{}+/=]{16,}|"(?:authToken|apiKey|accessToken|refreshToken|auth_token|api_key)"\s*:\s*"[A-Za-z0-9_\-[\]{}+/=]{16,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}/;
export function containsCredentialLikeText(text: string): boolean {
  return CREDENTIAL_TEXT_RE.test(text);
}

/** A client-supplied projectPath may widen the readable roots, but never to the home dir, a drive root,
 * system directories, or sensitive dot-directories (defense against turning file preview into arbitrary disk read). */
export function isPlausibleProjectPath(projectPath?: string): boolean {
  if (!projectPath || typeof projectPath !== 'string') return false;
  try {
    const resolved = path.resolve(projectPath);
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) return false;
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {}
    // Claude's virtual "无项目" scratch workspaces live under AppData\Local and are legitimate project cwds.
    if (isClaudeScratchWorkspacePath(real)) return true;
    const lower = real.toLowerCase().replace(/[\\/]+$/, '');
    const root = path.parse(real).root.toLowerCase().replace(/[\\/]+$/, '');
    if (!lower || lower === root) return false;
    const home = path.resolve(os.homedir()).toLowerCase().replace(/[\\/]+$/, '');
    // Never the home directory itself, an ancestor of home (C:\Users, C:\), or its parent tree.
    if (lower === home || home.startsWith(`${lower}${path.sep}`)) return false;
    const segments = lower.split(/[\\/]+/).filter(Boolean);
    // Bridge temporary Claude upstream settings contain live API keys under os.tmpdir().
    if (segments.includes('multiagent-claude-cfg')) return false;
    const tmpRoot = path.resolve(os.tmpdir()).toLowerCase().replace(/[\\/]+$/, '');
    if (lower === tmpRoot || lower.startsWith(`${tmpRoot}${path.sep}`)) return true;
    if (segments.some((s) => SENSITIVE_DIR_SEGMENTS.has(s))) return false;
    if (
      segments.some((s) =>
        [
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
        ].includes(s)
      )
    ) {
      return false;
    }
    // A sibling user profile under the same users root (C:\Users\<other>) is never a project.
    const usersRoot = path.dirname(home);
    if (
      usersRoot &&
      usersRoot !== path.dirname(usersRoot) &&
      lower.startsWith(`${usersRoot}${path.sep}`) &&
      !lower.startsWith(`${home}${path.sep}`)
    ) {
      return false;
    }
    // Reject hidden dot-directories directly under home (e.g. ~/.aws, ~/.codex, ~/.claude, ~/.agents, ~/.gemini).
    if (lower.startsWith(`${home}${path.sep}`)) {
      const first = lower.slice(home.length + 1).split(path.sep)[0];
      if (first.startsWith('.')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.wps': 'application/vnd.ms-works',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.et': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.dps': 'application/vnd.ms-powerpoint',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.rar': 'application/x-rar-compressed',
  '.7z': 'application/x-7z-compressed',
  '.apk': 'application/vnd.android.package-archive',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const CODE_LANG_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.mts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.jsonl': 'json',
  '.py': 'python',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.bat': 'batch',
  '.cmd': 'batch',
  '.sql': 'sql',
  '.java': 'java',
  '.c': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.h': 'c',
  '.hpp': 'cpp',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.kt': 'kotlin',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.txt': 'text',
  '.log': 'log',
  '.pbtxt': 'protobuf',
  '.proto': 'protobuf',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);

function getAllowedReadableRoots(projectPath?: string): string[] {
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  // Extra absolute directories the user explicitly trusts for read-only preview (path.delimiter separated).
  const extraRoots = (process.env.MULTIAGENT_EXTRA_READ_ROOTS || '')
    .split(path.delimiter)
    .map((r) => r.trim())
    .filter((r) => r && path.isAbsolute(r));
  const rawRoots = [
    resolveDefaultProjectsRoot(),
    DEFAULT_UPLOADS_DIR,
    ...extraRoots,
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'Desktop'),
    path.join(home, 'ClaudeProjects'),
    // Narrow agent-tooling roots to the user-facing docs/skills subdirectories only. Never expose
    // whole ~/.agents (backups/mcp), ~/.codex (auth/config/sqlite state) or ~/.claude (ide/secrets/projects).
    path.join(home, '.agents', 'skills'),
    path.join(home, '.agents', 'skills-cold'),
    path.join(home, '.agents', 'docs'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.claude', 'plans'),
    path.join(home, '.claude', 'rules'),
    path.join(home, '.claude', 'agents'),
    path.join(home, '.claude', 'commands'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.codex', 'prompts'),
    path.join(home, '.codex', 'plans'),
    path.join(home, '.gemini', 'antigravity', 'brain'),
    // Claude virtual "无项目" scratch workspaces (AppData path is otherwise blocked as sensitive).
    path.join(localApp, 'Claude-3p', 'scratch-workspaces'),
  ];
  if (projectPath && isPlausibleProjectPath(projectPath)) {
    rawRoots.push(projectPath);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of rawRoots) {
    try {
      const norm = `${path.resolve(r).toLowerCase().replace(/[\\\/]+$/, '')}${path.sep}`;
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    } catch {}
  }
  return out;
}

/** Exact non-directory files inside the narrow agent roots that are safe to preview. */
function isAllowedHomeDocFile(lower: string): boolean {
  const home = path.resolve(os.homedir()).toLowerCase().replace(/[\\/]+$/, '');
  return (
    lower === `${home}${path.sep}.agents${path.sep}agents.md` ||
    lower === `${home}${path.sep}.claude${path.sep}claude.md`
  );
}

export function isSensitiveFilePath(filePath: string): boolean {
  let resolved = path.resolve(filePath);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  const lower = resolved.toLowerCase();
  const base = path.basename(lower);
  const strippedBase = base.replace(/^\.+/, '');
  const ext = path.extname(lower);
  if (SENSITIVE_DIR_SEGMENTS.has(base) || SENSITIVE_DIR_SEGMENTS.has(strippedBase)) {
    // A directory named like .ssh/.aws/AppData is never a previewable file, and nothing under it should pass either.
    return true;
  }
  const tmpRoot = path.resolve(os.tmpdir()).toLowerCase().replace(/[\\/]+$/, '');
  const underTemp = lower === tmpRoot || lower.startsWith(`${tmpRoot}${path.sep}`);
  const underScratch = isClaudeScratchWorkspacePath(lower);
  const segments = lower.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('multiagent-claude-cfg')) return true;
  if (
    !underTemp &&
    segments.some((s) => SENSITIVE_DIR_SEGMENTS.has(s) && !(underScratch && s === 'appdata'))
  ) {
    return true;
  }
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.') && base !== '.env.example' && base !== '.env.sample' && base !== '.env.template') return true;
  if (ext === '.env' && base !== '.env.example' && base !== '.env.sample') return true;
  if (BLOCKED_EXTENSIONS.has(ext)) return true;
  if (strippedBase === 'auth.json' || strippedBase === 'claude.json') return true;
  if (/^\.(claude|codex|gemini)__/i.test(base)) return true;
  if (/^\d+\.lock$/i.test(base)) return true;
  if (
    /^(credentials?|secrets?|tokens?|apikeys?|private[_-]?key|service[_-]?account|passwd|password)/i.test(strippedBase) &&
    ['.json', '.txt', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', ''].includes(ext)
  ) {
    return true;
  }
  const home = path.resolve(os.homedir()).toLowerCase().replace(/[\\/]+$/, '');
  if (!underTemp && lower.startsWith(`${home}${path.sep}`)) {
    const rel = lower.slice(home.length + 1).split(path.sep).join('/');
    if (SENSITIVE_HOME_RELATIVE.has(rel)) return true;
    if (rel === '.agents/mcp' || rel.startsWith('.agents/mcp/')) return true;
    if (rel.startsWith('.agents/backups/')) return true;
    if (rel.startsWith('.claude/ide/') || rel.startsWith('.claude/secrets/') || rel.startsWith('.claude/backups/')) {
      return true;
    }
    if (rel === '.codex/config.toml' || rel.startsWith('.codex/config.toml.')) return true;
    if (rel.startsWith('.claude/') && /(credential|secret|token|settings)/.test(path.basename(rel))) return true;
    if (rel.startsWith('.codex/') && /(auth\.json|credential|token|secret|config\.toml)/.test(path.basename(rel))) return true;
    if (rel.startsWith('.gemini/') && !rel.startsWith('.gemini/antigravity/brain/')) return true;
  }
  return false;
}

/** Strip file:/// scheme, decode percent-encoding, remove #L12-L34 / :12:5 line anchors */
export function normalizeRawFileRef(raw: string): string {
  let s = (raw || '').trim().replace(/^[`'"<]+|[`'">]+$/g, '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    if (/^\/+[a-zA-Z]:/.test(s)) s = s.replace(/^\/+/, '');
  }
  // Remove #fragment (e.g. #L12-L34 or #section)
  const hashIdx = s.indexOf('#');
  if (hashIdx > 0) s = s.slice(0, hashIdx);
  // Remove trailing :line or :line:col (keep Windows drive colon like D:)
  s = s.replace(/:\d+(?::\d+)?$/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw if malformed percent escape
  }
  // Handle leading slash on Windows drive letter like /D:/work/...
  if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  return s.trim();
}

export function resolveSafeReadablePath(
  rawPath: string,
  projectPath?: string,
  hintDirs?: string[]
): string {
  const cleaned = normalizeRawFileRef(rawPath);
  if (!cleaned) {
    throw new Error('文件路径为空');
  }

  const candidates: string[] = [];
  const isAbs = path.isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned);
  if (isAbs) {
    candidates.push(path.resolve(cleaned));
  } else {
    const baseDirs: string[] = [];
    if (projectPath && fs.existsSync(projectPath)) {
      baseDirs.push(projectPath);
      const subAgy = path.join(projectPath, 'antigravity');
      const subDocs = path.join(projectPath, 'docs');
      const subAgyDocs = path.join(projectPath, 'antigravity', 'docs');
      for (const d of [subAgy, subDocs, subAgyDocs]) {
        if (fs.existsSync(d)) baseDirs.push(d);
      }
    }
    for (const hd of hintDirs || []) {
      const cleanHd = normalizeRawFileRef(hd);
      if (cleanHd && fs.existsSync(cleanHd)) {
        try {
          const st = fs.statSync(cleanHd);
          baseDirs.push(st.isDirectory() ? cleanHd : path.dirname(cleanHd));
        } catch {}
      }
    }
    const seenBase = new Set<string>();
    for (const dir of baseDirs) {
      const k = dir.toLowerCase();
      if (seenBase.has(k)) continue;
      seenBase.add(k);
      candidates.push(path.resolve(dir, cleaned));
    }
  }

  const allowedRoots = getAllowedReadableRoots(projectPath);
  let blockedReason: string | null = null;

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    let real: string;
    try {
      real = fs.realpathSync(cand);
    } catch {
      real = path.resolve(cand);
    }
    const st = fs.statSync(real);
    if (!st.isFile()) continue;
    if (isSensitiveFilePath(real)) {
      blockedReason = '出于安全策略，不允许远程读取密钥或敏感凭据文件';
      continue;
    }
    const lower = real.toLowerCase();
    const inAllowed = allowedRoots.some((root) => lower.startsWith(root)) || isAllowedHomeDocFile(lower);
    if (!inAllowed) {
      blockedReason = '该文件不在允许远程访问的工作区或个人文档目录中';
      continue;
    }
    return real;
  }

  if (blockedReason) throw new Error(blockedReason);
  throw new Error(`电脑端找不到该文件：${path.basename(cleaned) || cleaned}`);
}

/**
 * Validate a tool-reported image path before exposing it via the preview media proxy: the resolved
 * real path must be a regular image file inside allowed readable roots (or the OS temp dir), must
 * not be a sensitive file, and must stay under maxBytes. Symlinks are resolved before checks.
 */
export function resolveToolImagePreviewPath(rawPath: string, maxBytes: number): string | null {
  const cleaned = normalizeRawFileRef(rawPath);
  if (!cleaned) return null;
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(cleaned));
  } catch {
    return null;
  }
  if (!IMAGE_EXTS.has(path.extname(real).toLowerCase())) return null;
  if (isSensitiveFilePath(real)) return null;
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
  } catch {
    return null;
  }
  // Codex Desktop writes screenshots/visualizations under ~/.codex/visualizations and embeds them in
  // assistant messages (`![](...)`). Allow IMAGE previews there only — not general file preview/download.
  const codexVisualizationsRoot = `${path
    .resolve(path.join(os.homedir(), '.codex', 'visualizations'))
    .toLowerCase()}${path.sep}`;
  const roots = [
    ...getAllowedReadableRoots(),
    `${path.resolve(os.tmpdir()).toLowerCase()}${path.sep}`,
    codexVisualizationsRoot,
  ];
  const lower = real.toLowerCase();
  if (!roots.some((root) => lower.startsWith(root)) && !isAllowedHomeDocFile(lower)) return null;
  return real;
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function assertNotCredentialText(text: string): void {
  if (containsCredentialLikeText(text)) {
    throw new Error('出于安全策略，不允许远程读取密钥或敏感凭据文件');
  }
}

function readFileHead(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, 0);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function looksLikeTextBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  let control = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return false;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) control++;
  }
  return sampleLen === 0 || control / sampleLen < 0.08;
}

function parseCsvRows(text: string, delimiter: ',' | '\t', maxRows = 250, maxCols = 30): FilePreviewSheetData {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;
  let maxSeenCols = 0;

  const pushRow = () => {
    row.push(field);
    field = '';
    totalRows++;
    if (row.length > maxSeenCols) maxSeenCols = row.length;
    if (rows.length < maxRows) {
      rows.push(row.slice(0, maxCols));
    }
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      pushRow();
    } else if (ch === '\n') {
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    pushRow();
  }

  return {
    name: delimiter === '\t' ? 'TSV' : 'Sheet1',
    rows,
    totalRows,
    totalCols: maxSeenCols,
    truncated: totalRows > maxRows || maxSeenCols > maxCols,
  };
}

async function extractDocxMarkdown(filePath: string): Promise<{ text: string; truncated: boolean }> {
  const script = [
    'import json, sys',
    'from docx import Document',
    'from docx.oxml.text.paragraph import CT_P',
    'from docx.oxml.table import CT_Tbl',
    'from docx.table import Table',
    'from docx.text.paragraph import Paragraph',
    'doc = Document(sys.argv[1])',
    'out = []',
    'chars = 0',
    'truncated = False',
    'MAX_CHARS = 180000',
    'for child in doc.element.body.iterchildren():',
    '    if chars >= MAX_CHARS:',
    '        truncated = True',
    '        break',
    '    if isinstance(child, CT_P):',
    '        p = Paragraph(child, doc)',
    '        t = p.text.strip()',
    '        if not t:',
    '            continue',
    '        st = (p.style.name or "").lower() if p.style else ""',
    '        if "heading 1" in st or st == "title":',
    '            line = "# " + t',
    '        elif "heading 2" in st or st == "subtitle":',
    '            line = "## " + t',
    '        elif "heading 3" in st:',
    '            line = "### " + t',
    '        elif "heading" in st:',
    '            line = "#### " + t',
    '        elif "list" in st:',
    '            line = "- " + t',
    '        else:',
    '            line = t',
    '        out.append(line)',
    '        chars += len(line) + 2',
    '    elif isinstance(child, CT_Tbl):',
    '        tbl = Table(child, doc)',
    '        rows = []',
    '        for r in tbl.rows[:120]:',
    '            cells = [c.text.replace("\\n", " ").replace("|", "\\\\|").strip() for c in r.cells[:20]]',
    '            rows.append(cells)',
    '        if rows:',
    '            col_n = max(len(r) for r in rows)',
    '            norm = [r + [""] * (col_n - len(r)) for r in rows]',
    '            md = ["| " + " | ".join(norm[0]) + " |", "| " + " | ".join(["---"] * col_n) + " |"]',
    '            for r in norm[1:]:',
    '                md.append("| " + " | ".join(r) + " |")',
    '            block = "\\n".join(md)',
    '            out.append(block)',
    '            chars += len(block) + 2',
    'print(json.dumps({"text": "\\n\\n".join(out), "truncated": truncated}, ensure_ascii=False))',
  ].join('\n');

  const { stdout } = await execFileAsync('python', ['-X', 'utf8', '-c', script, filePath], {
    windowsHide: true,
    timeout: 12_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as { text: string; truncated: boolean };
}

async function extractXlsxSheets(filePath: string): Promise<FilePreviewSheetData[]> {
  const script = [
    'import datetime, json, os, re, sys',
    'import openpyxl',
    'from openpyxl.utils import column_index_from_string, get_column_letter',
    'path = sys.argv[1]',
    'size_mb = os.path.getsize(path) / (1024 * 1024)',
    'use_ro = size_mb > 15',
    'wb = openpyxl.load_workbook(path, read_only=use_ro, data_only=True)',
    'sheets = []',
    'MAX_SHEETS = 24',
    'sheet_count = len(wb.sheetnames)',
    'MAX_ROWS = 500 if sheet_count <= 8 else (300 if sheet_count <= 16 else 200)',
    'MAX_COLS = 50',
    'def fmt_val(v):',
    '    if v is None: return ""',
    '    if isinstance(v, bool): return "TRUE" if v else "FALSE"',
    '    if isinstance(v, datetime.datetime):',
    '        if v.hour == 0 and v.minute == 0 and v.second == 0:',
    '            return v.strftime("%Y-%m-%d")',
    '        return v.strftime("%Y-%m-%d %H:%M")',
    '    if isinstance(v, datetime.date):',
    '        return v.strftime("%Y-%m-%d")',
    '    if isinstance(v, float):',
    '        if v.is_integer(): return str(int(v))',
    '        return f"{v:.6g}"',
    '    return str(v).rstrip()',
    'def norm_hex(color):',
    '    if not color: return None',
    '    if getattr(color, "type", None) != "rgb": return None',
    '    rgb = getattr(color, "rgb", None)',
    '    if not isinstance(rgb, str): return None',
    '    rgb = rgb.strip().upper()',
    '    if len(rgb) == 8:',
    '        if rgb == "00000000": return None',
    '        rgb = rgb[2:]',
    '    if len(rgb) != 6 or not re.fullmatch(r"[0-9A-F]{6}", rgb): return None',
    '    return "#" + rgb',
    'for name in wb.sheetnames[:MAX_SHEETS]:',
    '    ws = wb[name]',
    '    raw_rows = []',
    '    total_rows = 0',
    '    max_cols = 0',
    '    for r in ws.iter_rows(values_only=True):',
    '        total_rows += 1',
    '        vals = [fmt_val(v) for v in r[:MAX_COLS]]',
    '        while vals and vals[-1] == "":',
    '            vals.pop()',
    '        if len(vals) > max_cols:',
    '            max_cols = len(vals)',
    '        if len(raw_rows) < MAX_ROWS:',
    '            raw_rows.append(vals)',
    '        if total_rows >= 3000:',
    '            break',
    '    while raw_rows and not raw_rows[-1]:',
    '        raw_rows.pop()',
    '    merges = []',
    '    freeze_rows = 0',
    '    freeze_cols = 0',
    '    styles = {}',
    '    col_widths = []',
    '    if not use_ro:',
    '        fp = getattr(ws, "freeze_panes", None)',
    '        if isinstance(fp, str) and fp:',
    '            m = re.match(r"^([A-Za-z]+)(\\d+)$", fp.strip())',
    '            if m:',
    '                freeze_cols = max(0, column_index_from_string(m.group(1)) - 1)',
    '                freeze_rows = max(0, int(m.group(2)) - 1)',
    '        for rng in ws.merged_cells.ranges:',
    '            r1, c1, r2, c2 = rng.min_row - 1, rng.min_col - 1, rng.max_row - 1, rng.max_col - 1',
    '            if r1 >= len(raw_rows) or c1 >= MAX_COLS: continue',
    '            r2_c = min(r2, len(raw_rows) - 1)',
    '            c2_c = min(c2, MAX_COLS - 1)',
    '            if r2_c >= r1 and c2_c >= c1:',
    '                merges.append([r1, c1, r2_c, c2_c])',
    '                if c2_c + 1 > max_cols: max_cols = c2_c + 1',
    '    col_count = min(max_cols, MAX_COLS)',
    '    rows = [r + [""] * max(0, col_count - len(r)) for r in raw_rows]',
    '    if col_count > 0:',
    '        for ci in range(col_count):',
    '            w_px = None',
    '            if not use_ro:',
    '                letter = get_column_letter(ci + 1)',
    '                dim = ws.column_dimensions.get(letter)',
    '                if dim and dim.width and dim.width > 0:',
    '                    w_px = int(max(56, min(280, round(dim.width * 7.8 + 16))))',
    '            if w_px is None:',
    '                sample_len = 4',
    '                for ri in range(min(40, len(rows))):',
    '                    txt = rows[ri][ci]',
    '                    if not txt: continue',
    '                    first_ln = txt.split("\\n")[0]',
    '                    # Count CJK chars as ~1.8 width units',
    '                    est = sum(1.8 if ord(ch) > 127 else 1.0 for ch in first_ln[:36])',
    '                    if est > sample_len: sample_len = est',
    '                w_px = int(max(56, min(260, round(sample_len * 8.2 + 22))))',
    '            col_widths.append(w_px)',
    '    if not use_ro and col_count > 0:',
    '        style_limit = 2500',
    '        for ri in range(len(rows)):',
    '            if len(styles) >= style_limit: break',
    '            for ci in range(col_count):',
    '                if len(styles) >= style_limit: break',
    '                cell = ws.cell(ri + 1, ci + 1)',
    '                st = {}',
    '                if cell.font and cell.font.bold: st["b"] = True',
    '                if cell.font:',
    '                    fg = norm_hex(cell.font.color)',
    '                    if fg and fg not in ("#000000", "#FFFFFF"): st["fg"] = fg',
    '                if cell.fill and getattr(cell.fill, "fill_type", None) == "solid":',
    '                    bg = norm_hex(cell.fill.fgColor) or norm_hex(cell.fill.start_color)',
    '                    if bg and bg not in ("#FFFFFF", "#000000"): st["bg"] = bg',
    '                if cell.alignment and cell.alignment.horizontal in ("center", "right"):',
    '                    st["a"] = "c" if cell.alignment.horizontal == "center" else "r"',
    '                if st:',
    '                    styles[f"{ri}:{ci}"] = st',
    '    item = {"name": name, "rows": rows, "totalRows": total_rows, "totalCols": max(col_count, getattr(ws, "max_column", col_count) or col_count), "truncated": total_rows > MAX_ROWS or (getattr(ws, "max_column", 0) or 0) > MAX_COLS}',
    '    if merges: item["merges"] = merges',
    '    if freeze_rows > 0: item["freezeRows"] = min(freeze_rows, 4)',
    '    if freeze_cols > 0: item["freezeCols"] = min(freeze_cols, 2)',
    '    if col_widths: item["colWidths"] = col_widths',
    '    if styles: item["styles"] = styles',
    '    sheets.append(item)',
    'wb.close()',
    'print(json.dumps(sheets, ensure_ascii=False))',
  ].join('\n');

  const { stdout } = await execFileAsync('python', ['-X', 'utf8', '-c', script, filePath], {
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 12 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as FilePreviewSheetData[];
}

async function extractPptxSlides(filePath: string): Promise<FilePreviewSlideData[]> {
  const script = [
    'import json, sys',
    'from pptx import Presentation',
    'prs = Presentation(sys.argv[1])',
    'slides = []',
    'for idx, slide in enumerate(prs.slides, 1):',
    '    if idx > 80:',
    '        break',
    '    title = ""',
    '    if slide.shapes.title and slide.shapes.title.text:',
    '        title = slide.shapes.title.text.strip()',
    '    lines = []',
    '    tables = []',
    '    for shape in slide.shapes:',
    '        if shape.has_text_frame:',
    '            for p in shape.text_frame.paragraphs:',
    '                txt = p.text.strip()',
    '                if txt and txt != title:',
    '                    lines.append(txt)',
    '        if shape.has_table:',
    '            tbl_rows = []',
    '            for r in shape.table.rows:',
    '                tbl_rows.append([c.text.replace("\\n", " ").strip() for c in r.cells])',
    '            if tbl_rows:',
    '                tables.append(tbl_rows)',
    '    notes = ""',
    '    try:',
    '        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:',
    '            notes = slide.notes_slide.notes_text_frame.text.strip()',
    '    except Exception:',
    '        pass',
    '    item = {"index": idx, "lines": lines}',
    '    if title:',
    '        item["title"] = title',
    '    if tables:',
    '        item["tables"] = tables',
    '    if notes:',
    '        item["notes"] = notes[:2000]',
    '    slides.append(item)',
    'print(json.dumps(slides, ensure_ascii=False))',
  ].join('\n');

  const { stdout } = await execFileAsync('python', ['-X', 'utf8', '-c', script, filePath], {
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as FilePreviewSlideData[];
}

interface PdfDiskMeta {
  pageCount: number;
  pages: Record<string, { file: string; width: number; height: number }>;
}

function readPdfDiskMeta(metaPath: string): PdfDiskMeta | null {
  try {
    if (!fs.existsSync(metaPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as PdfDiskMeta;
    if (typeof parsed?.pageCount === 'number' && parsed.pageCount > 0 && parsed.pages && typeof parsed.pages === 'object') {
      return parsed;
    }
  } catch {}
  return null;
}

function writePdfDiskMeta(metaPath: string, meta: PdfDiskMeta): void {
  const tmp = `${metaPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta), 'utf8');
    fs.renameSync(tmp, metaPath);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

async function renderPdfPagesPython(
  filePath: string,
  pageNumbers: number[]
): Promise<{ pageCount: number; pages: Array<{ page: number; outPath: string; width: number; height: number }>; textSnippet?: string }> {
  const st = fs.statSync(filePath);
  const hash = crypto
    .createHash('sha256')
    .update(`${filePath.toLowerCase()}:${st.mtimeMs}:${st.size}`)
    .digest('hex')
    .slice(0, 16);
  fs.mkdirSync(PDF_CACHE_DIR, { recursive: true });

  // Zero-Python fast path: if disk sidecar meta + every requested rendered page exist on disk, return in < 2ms.
  const metaPath = path.join(PDF_CACHE_DIR, `pdf3_meta_${hash}.json`);
  const existingMeta = readPdfDiskMeta(metaPath);
  if (existingMeta) {
    const inRange = pageNumbers.filter((p) => p >= 1 && p <= existingMeta.pageCount);
    const cachedPages: Array<{ page: number; outPath: string; width: number; height: number }> = [];
    let allHit = true;
    for (const pno of inRange) {
      const rec = existingMeta.pages[String(pno)];
      if (!rec?.file) {
        allHit = false;
        break;
      }
      const fullPath = path.join(PDF_CACHE_DIR, rec.file);
      try {
        if (!fs.existsSync(fullPath) || fs.statSync(fullPath).size <= 0) {
          allHit = false;
          break;
        }
      } catch {
        allHit = false;
        break;
      }
      cachedPages.push({ page: pno, outPath: fullPath, width: rec.width, height: rec.height });
    }
    if (allHit) {
      return { pageCount: existingMeta.pageCount, pages: cachedPages };
    }
  }

  // Fast path 2: warm persistent PyMuPDF + Pillow WebP worker (~15-80ms, no Python/PyMuPDF startup overhead).
  let result = await pdfWorker.run(filePath, PDF_CACHE_DIR, hash, pageNumbers);

  if (!result) {
    // One-shot fallback if the persistent worker couldn't start or errored.
    const script = [
      'import json, os, sys',
      'try:',
      '    import pymupdf',
      'except ImportError:',
      '    import fitz as pymupdf',
      'try:',
      '    from PIL import Image, features as pil_features',
      '    HAS_WEBP = bool(pil_features.check("webp"))',
      'except Exception:',
      '    Image = None',
      '    HAS_WEBP = False',
      'src, out_dir, h, pages_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]',
      'want = json.loads(pages_json)',
      'doc = pymupdf.open(src)',
      'total = len(doc)',
      'rendered = []',
      'for pno in want:',
      '    if pno < 1 or pno > total:',
      '        continue',
      '    ext = "webp" if (HAS_WEBP and Image is not None) else "jpg"',
      '    out_path = os.path.join(out_dir, f"pdf3_{h}_p{pno}.{ext}")',
      '    page = doc[pno - 1]',
      '    rect = page.rect',
      '    scale = min(3.0, max(1.0, 1080.0 / max(1.0, rect.width)))',
      '    if max(rect.width, rect.height) * scale > 2160.0:',
      '        scale = max(1.0, 2160.0 / max(1.0, max(rect.width, rect.height)))',
      '    if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:',
      '        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)',
      '        tmp_path = out_path + ".tmp." + str(os.getpid())',
      '        try:',
      '            if ext == "webp":',
      '                im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)',
      '                im.save(tmp_path, "WEBP", quality=76, method=4)',
      '            else:',
      '                pix.save(tmp_path, jpg_quality=74)',
      '            os.replace(tmp_path, out_path)',
      '        finally:',
      '            if os.path.exists(tmp_path):',
      '                try:',
      '                    os.unlink(tmp_path)',
      '                except OSError:',
      '                    pass',
      '        w, ht = pix.width, pix.height',
      '    else:',
      '        w, ht = int(round(rect.width * scale)), int(round(rect.height * scale))',
      '    rendered.append({"page": pno, "outPath": out_path, "width": w, "height": ht})',
      'doc.close()',
      'print(json.dumps({"pageCount": total, "pages": rendered}, ensure_ascii=False))',
    ].join('\n');

    const { stdout } = await execFileAsync(
      'python',
      ['-X', 'utf8', '-c', script, filePath, PDF_CACHE_DIR, hash, JSON.stringify(pageNumbers)],
      {
        windowsHide: true,
        timeout: 18_000,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    const jsonLine = stdout
      .trim()
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trim().startsWith('{'));
    if (!jsonLine) throw new Error('PDF 渲染输出解析失败');
    result = JSON.parse(jsonLine) as PdfRenderJobResult;
  }

  // Re-read disk metadata synchronously right before merging so concurrent background pre-renders
  // and user scroll batches never overwrite each other's rendered pages.
  const latestMeta = readPdfDiskMeta(metaPath);
  const nextMeta: PdfDiskMeta = {
    pageCount: result.pageCount,
    pages: { ...(latestMeta?.pages || existingMeta?.pages || {}) },
  };
  for (const p of result.pages) {
    nextMeta.pages[String(p.page)] = {
      file: path.basename(p.outPath),
      width: p.width,
      height: p.height,
    };
  }
  writePdfDiskMeta(metaPath, nextMeta);

  return result;
}

/**
 * Convert an Office / WPS document (pptx/docx/xlsx/legacy formats) to a cached PDF silently in the
 * background using local Microsoft Office COM (or WPS COM fallback) without stealing focus or closing
 * any user-opened documents. Cached on disk by (path, mtimeMs, size) so subsequent opens/pages are instant.
 */
async function ensureOfficePdf(resolvedPath: string): Promise<string> {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (!OFFICE_CONVERTIBLE_EXTS.has(ext)) {
    throw new Error(`不支持将 ${ext} 转换为页面预览`);
  }
  const st = fs.statSync(resolvedPath);
  const hash = crypto
    .createHash('sha256')
    .update(`v3:${resolvedPath.toLowerCase()}:${st.mtimeMs}:${st.size}`)
    .digest('hex')
    .slice(0, 16);
  fs.mkdirSync(OFFICE_PDF_CACHE_DIR, { recursive: true });
  const outPdf = path.join(OFFICE_PDF_CACHE_DIR, `office_${hash}.pdf`);
  if (fs.existsSync(outPdf)) {
    try {
      if (fs.statSync(outPdf).size > 0) return outPdf;
    } catch {}
  }

  const inflight = inflightOfficePdfs.get(hash);
  if (inflight) return inflight;

  const task = withOfficeConvertSlot(async () => {
    if (fs.existsSync(outPdf)) {
      try {
        if (fs.statSync(outPdf).size > 0) return outPdf;
      } catch {}
    }
    const srcExt = path.extname(resolvedPath).toLowerCase() || '.bin';
    const tempSrc = path.join(
      OFFICE_PDF_CACHE_DIR,
      `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${srcExt}`
    );
    const tempOut = `${outPdf.slice(0, -4)}.tmp.${Date.now().toString(36)}.pdf`;
    fs.copyFileSync(resolvedPath, tempSrc);

    const script = [
      'import os, re, sys, winreg, pythoncom, win32com.client',
      'src, dst, tmp = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]), os.path.abspath(sys.argv[3])',
      'ext = os.path.splitext(src)[1].lower()',
      'pythoncom.CoInitialize()',
      'def cleanup():',
      '    if os.path.exists(tmp):',
      '        try: os.unlink(tmp)',
      '        except OSError: pass',
      'def get_attr(obj, name, default=None):',
      '    try: return getattr(obj, name)',
      '    except Exception: return default',
      'def set_attr(obj, name, val):',
      '    if val is None: return',
      '    try: setattr(obj, name, val)',
      '    except Exception: pass',
      'def switch_to_a4_virtual_printer(app):',
      '    orig = get_attr(app, "ActivePrinter")',
      '    conns = []',
      '    if isinstance(orig, str):',
      '        m = re.search(r" (on|在|sur|auf|en|em|su|op) (?=\\S+:?$)", orig)',
      '        if m: conns.append(f" {m.group(1)} ")',
      '    for c in (" 在 ", " on "):',
      '        if c not in conns: conns.append(c)',
      '    prefs = ("microsoft print to pdf", "wps pdf", "microsoft xps", "foxit", "adobe pdf")',
      '    found = []',
      '    try:',
      '        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices")',
      '        i = 0',
      '        while True:',
      '            try:',
      '                name, val, _ = winreg.EnumValue(key, i)',
      '                i += 1',
      '            except OSError:',
      '                break',
      '            low = name.lower()',
      '            parts = str(val).split(",")',
      '            port = parts[1].strip() if len(parts) > 1 else ""',
      '            if not port or port.lower() == "nul:": continue',
      '            for rank, pref in enumerate(prefs):',
      '                if pref in low:',
      '                    found.append((rank, name, port))',
      '                    break',
      '        winreg.CloseKey(key)',
      '    except Exception:',
      '        pass',
      '    found.sort(key=lambda x: x[0])',
      '    for _, name, port in found:',
      '        for conn in conns:',
      '            try:',
      '                app.ActivePrinter = f"{name}{conn}{port}"',
      '                return orig',
      '            except Exception:',
      '                pass',
      '    return orig',
      'def convert_ppt(prog_id):',
      '    app = win32com.client.DispatchEx(prog_id)',
      '    pre_count = 1',
      '    try: pre_count = int(app.Presentations.Count)',
      '    except Exception: pre_count = 1',
      '    orig_sec = get_attr(app, "AutomationSecurity")',
      '    orig_alerts = get_attr(app, "DisplayAlerts")',
      '    set_attr(app, "AutomationSecurity", 3)',
      '    set_attr(app, "DisplayAlerts", 1)',
      '    pres = None',
      '    try:',
      '        pres = app.Presentations.Open(src, ReadOnly=1, Untitled=1, WithWindow=0)',
      '        pres.SaveAs(tmp, 32)',
      '    finally:',
      '        if pres is not None:',
      '            try: pres.Close()',
      '            except Exception: pass',
      '        if pre_count == 0:',
      '            try: app.Quit()',
      '            except Exception: pass',
      '        else:',
      '            set_attr(app, "AutomationSecurity", orig_sec)',
      '            set_attr(app, "DisplayAlerts", orig_alerts)',
      'def convert_doc(prog_id):',
      '    app = win32com.client.DispatchEx(prog_id)',
      '    pre_count = 1',
      '    try: pre_count = int(app.Documents.Count)',
      '    except Exception: pre_count = 1',
      '    orig_sec = get_attr(app, "AutomationSecurity")',
      '    orig_alerts = get_attr(app, "DisplayAlerts")',
      '    if pre_count == 0: set_attr(app, "Visible", False)',
      '    set_attr(app, "AutomationSecurity", 3)',
      '    set_attr(app, "DisplayAlerts", 0)',
      '    doc = None',
      '    try:',
      '        doc = app.Documents.Open(src, ConfirmConversions=False, ReadOnly=True, AddToRecentFiles=False, Visible=False)',
      '        doc.ExportAsFixedFormat(tmp, 17)',
      '    finally:',
      '        if doc is not None:',
      '            try: doc.Close(False)',
      '            except Exception: pass',
      '        if pre_count == 0:',
      '            try: app.Quit()',
      '            except Exception: pass',
      '        else:',
      '            set_attr(app, "AutomationSecurity", orig_sec)',
      '            set_attr(app, "DisplayAlerts", orig_alerts)',
      'def convert_xls(prog_id):',
      '    app = win32com.client.DispatchEx(prog_id)',
      '    pre_count = 1',
      '    try: pre_count = int(app.Workbooks.Count)',
      '    except Exception: pre_count = 1',
      '    orig_sec = get_attr(app, "AutomationSecurity")',
      '    orig_alerts = get_attr(app, "DisplayAlerts")',
      '    orig_links = get_attr(app, "AskToUpdateLinks")',
      '    if pre_count == 0: set_attr(app, "Visible", False)',
      '    set_attr(app, "AutomationSecurity", 3)',
      '    set_attr(app, "DisplayAlerts", False)',
      '    set_attr(app, "AskToUpdateLinks", False)',
      '    orig_printer = None',
      '    wb = None',
      '    try:',
      '        wb = app.Workbooks.Open(src, UpdateLinks=0, ReadOnly=True, IgnoreReadOnlyRecommended=True, Notify=False)',
      '        # Excel requires an open workbook before ActivePrinter can be switched off thermal/label default printers.',
      '        orig_printer = switch_to_a4_virtual_printer(app)',
      '        try:',
      '            for ws in wb.Worksheets:',
      '                try:',
      '                    ps = ws.PageSetup',
      '                    ps.PaperSize = 9',
      '                    try:',
      '                        used = ws.UsedRange',
      '                        cols = int(used.Columns.Count)',
      '                        if cols >= 6 or float(used.Width) > float(used.Height) * 0.9:',
      '                            ps.Orientation = 2',
      '                    except Exception:',
      '                        pass',
      '                    try:',
      '                        ps.LeftMargin = 24',
      '                        ps.RightMargin = 24',
      '                        ps.TopMargin = 28',
      '                        ps.BottomMargin = 28',
      '                        ps.HeaderMargin = 14',
      '                        ps.FooterMargin = 14',
      '                    except Exception:',
      '                        pass',
      '                    ps.Zoom = False',
      '                    ps.FitToPagesWide = 1',
      '                    ps.FitToPagesTall = False',
      '                except Exception: pass',
      '        except Exception: pass',
      '        wb.ExportAsFixedFormat(0, tmp)',
      '    finally:',
      '        if pre_count > 0 and orig_printer:',
      '            set_attr(app, "ActivePrinter", orig_printer)',
      '        if wb is not None:',
      '            try: wb.Close(False)',
      '            except Exception: pass',
      '        if pre_count == 0:',
      '            try: app.Quit()',
      '            except Exception: pass',
      '        else:',
      '            set_attr(app, "AutomationSecurity", orig_sec)',
      '            set_attr(app, "DisplayAlerts", orig_alerts)',
      '            set_attr(app, "AskToUpdateLinks", orig_links)',
      'try:',
      '    errs = []',
      '    if ext in (".pptx", ".ppt", ".dps"):',
      '        candidates = [("PowerPoint.Application", convert_ppt), ("Kwpp.Application", convert_ppt)]',
      '    elif ext in (".docx", ".doc", ".wps"):',
      '        candidates = [("Word.Application", convert_doc), ("Kwps.Application", convert_doc)]',
      '    else:',
      '        candidates = [("Excel.Application", convert_xls), ("Ket.Application", convert_xls)]',
      '    ok = False',
      '    for pid, fn in candidates:',
      '        try:',
      '            cleanup()',
      '            fn(pid)',
      '            if os.path.exists(tmp) and os.path.getsize(tmp) > 0:',
      '                os.replace(tmp, dst)',
      '                ok = True',
      '                break',
      '        except Exception as e:',
      '            errs.append(f"{pid}: {e}")',
      '    if not ok:',
      '        cleanup()',
      '        raise RuntimeError("; ".join(errs) or "Office convert failed")',
      '    print("OK")',
      'finally:',
      '    cleanup()',
      '    pythoncom.CoUninitialize()',
    ].join('\n');

    try {
      await rawExecFileAsync('python', ['-X', 'utf8', '-c', script, tempSrc, outPdf, tempOut], {
        windowsHide: true,
        timeout: 42_000,
        maxBuffer: 2 * 1024 * 1024,
      });
    } finally {
      try {
        if (fs.existsSync(tempSrc)) fs.unlinkSync(tempSrc);
      } catch {}
      try {
        if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
      } catch {}
    }
    if (!fs.existsSync(outPdf) || fs.statSync(outPdf).size === 0) {
      throw new Error('Office 转 PDF 失败');
    }
    return outPdf;
  }).finally(() => {
    if (inflightOfficePdfs.get(hash) === task) inflightOfficePdfs.delete(hash);
  });
  inflightOfficePdfs.set(hash, task);
  return task;
}

function registerRenderedPages(
  pages: Array<{ page: number; outPath: string; width: number; height: number }>,
  displayName: string
): FilePreviewPdfPage[] {
  const out: FilePreviewPdfPage[] = [];
  for (const p of pages) {
    const ext = path.extname(p.outPath).toLowerCase();
    const mime = ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const reg = mediaStore.registerPreviewImage(p.outPath, mime, `${displayName}-p${p.page}${ext || '.webp'}`);
    if (reg) {
      out.push({
        page: p.page,
        mediaId: reg.mediaId,
        thumbUrl: reg.thumbUrl,
        fullUrl: reg.fullUrl,
        width: p.width,
        height: p.height,
      });
    }
  }
  return out;
}

function warmNextPdfPagesInBackground(pdfPath: string, totalPages: number): void {
  if (totalPages <= 2) return;
  const next = [3, 4].filter((n) => n <= totalPages);
  if (next.length === 0) return;
  // Pre-render pages 3-4 on disk after responding with pages 1-2 so scrolling down is instant.
  setTimeout(() => {
    void renderPdfPagesPython(pdfPath, next).catch(() => {});
  }, 40).unref?.();
}

async function renderOfficePreviewPages(
  resolvedPath: string,
  displayName: string
): Promise<{ pdfPageCount: number; pdfPages: FilePreviewPdfPage[]; pdfText?: string } | null> {
  try {
    const pdfPath = await ensureOfficePdf(resolvedPath);
    const rendered = await renderPdfPagesPython(pdfPath, [1, 2]);
    const pdfPages = registerRenderedPages(rendered.pages, displayName);
    if (pdfPages.length === 0) return null;
    warmNextPdfPagesInBackground(pdfPath, rendered.pageCount);
    return {
      pdfPageCount: rendered.pageCount,
      pdfPages,
      pdfText: rendered.textSnippet || undefined,
    };
  } catch {
    return null;
  }
}

export async function previewDesktopFile(params: {
  filePath: string;
  projectPath?: string;
  hintDirs?: string[];
}): Promise<FilePreviewResult> {
  const resolvedPath = resolveSafeReadablePath(params.filePath, params.projectPath, params.hintDirs);
  const st = fs.statSync(resolvedPath);
  const cacheKey = resolvedPath.toLowerCase();
  const cached = previewCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    const mediaStillValid =
      (!cached.result.imageMedia || mediaStore.hasMedia(cached.result.imageMedia.mediaId)) &&
      (!cached.result.pdfPages || cached.result.pdfPages.every((p) => mediaStore.hasMedia(p.mediaId)));
    if (mediaStillValid) return cached.result;
    previewCache.delete(cacheKey);
  }

  const name = path.basename(resolvedPath);
  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = guessMimeType(resolvedPath);
  const baseMeta = {
    resolvedPath,
    name,
    ext,
    mimeType,
    sizeBytes: st.size,
    modifiedAt: Math.round(st.mtimeMs),
  };

  let result: FilePreviewResult;

  if (IMAGE_EXTS.has(ext)) {
    const reg = mediaStore.registerPreviewImage(resolvedPath, mimeType, name);
    if (!reg) throw new Error('无法读取该图片文件');
    result = {
      ...baseMeta,
      kind: 'image',
      imageMedia: { mediaId: reg.mediaId, thumbUrl: reg.thumbUrl, fullUrl: reg.fullUrl },
    };
  } else if (MARKDOWN_EXTS.has(ext)) {
    const fd = fs.openSync(resolvedPath, 'r');
    try {
      const readLen = Math.min(st.size, MAX_TEXT_PREVIEW_BYTES);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      const text = buf.toString('utf8');
      assertNotCredentialText(text);
      result = {
        ...baseMeta,
        kind: 'markdown',
        text,
        truncated: st.size > MAX_TEXT_PREVIEW_BYTES,
        lineCount: text.split(/\r?\n/).length,
      };
    } finally {
      fs.closeSync(fd);
    }
  } else if (ext === '.csv' || ext === '.tsv') {
    const fd = fs.openSync(resolvedPath, 'r');
    try {
      const readLen = Math.min(st.size, MAX_TEXT_PREVIEW_BYTES);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      const csvText = buf.toString('utf8');
      assertNotCredentialText(csvText);
      const sheet = parseCsvRows(csvText, ext === '.tsv' ? '\t' : ',');
      result = {
        ...baseMeta,
        kind: 'sheets',
        sheets: [sheet],
        truncated: sheet.truncated || st.size > MAX_TEXT_PREVIEW_BYTES,
      };
    } finally {
      fs.closeSync(fd);
    }
  } else if (ext === '.docx') {
    const officeRendered = await renderOfficePreviewPages(resolvedPath, name);
    if (officeRendered) {
      result = {
        ...baseMeta,
        kind: 'pdf',
        pdfPageCount: officeRendered.pdfPageCount,
        pdfPages: officeRendered.pdfPages,
        renderedFromOffice: true,
      };
    } else {
      const parsed = await extractDocxMarkdown(resolvedPath).catch(() => null);
      if (parsed) {
        result = {
          ...baseMeta,
          kind: 'markdown',
          text: parsed.text || '（文档正文为空）',
          truncated: parsed.truncated,
          note: '电脑端排版渲染失败，已降级显示提取文本。',
        };
      } else {
        result = {
          ...baseMeta,
          kind: 'binary',
          note: '该 Word 文档未能解析，请点击上方「下载」查看。',
        };
      }
    }
  } else if (ext === '.xlsx' || ext === '.xlsm') {
    // Excel is a continuous 2D spreadsheet (not A4 pages): extract rich cells, merges, widths,
    // styles & freeze panes directly without waiting on slow Excel COM print-to-PDF conversion.
    const sheets = await extractXlsxSheets(resolvedPath).catch(() => null);
    if (sheets && sheets.length > 0) {
      result = {
        ...baseMeta,
        kind: 'sheets',
        sheets,
        truncated: sheets.some((s) => s.truncated),
      };
    } else {
      const officeRendered = await renderOfficePreviewPages(resolvedPath, name);
      if (officeRendered) {
        result = {
          ...baseMeta,
          kind: 'pdf',
          pdfPageCount: officeRendered.pdfPageCount,
          pdfPages: officeRendered.pdfPages,
          renderedFromOffice: true,
        };
      } else {
        result = {
          ...baseMeta,
          kind: 'binary',
          note: '该 Excel 表格未能解析，请点击上方「下载」查看。',
        };
      }
    }
  } else if (ext === '.pptx') {
    const officeRendered = await renderOfficePreviewPages(resolvedPath, name);
    if (officeRendered) {
      result = {
        ...baseMeta,
        kind: 'slides',
        pdfPageCount: officeRendered.pdfPageCount,
        pdfPages: officeRendered.pdfPages,
        renderedFromOffice: true,
      };
    } else {
      const slides = await extractPptxSlides(resolvedPath).catch(() => null);
      if (slides) {
        result = {
          ...baseMeta,
          kind: 'slides',
          slides,
          note: '电脑端幻灯片渲染失败，已降级显示提取文字。',
        };
      } else {
        result = {
          ...baseMeta,
          kind: 'binary',
          note: '该 PPT 文档未能解析，请点击上方「下载」查看。',
        };
      }
    }
  } else if (ext === '.pdf') {
    try {
      const rendered = await renderPdfPagesPython(resolvedPath, [1, 2]);
      const pdfPages = registerRenderedPages(rendered.pages, name);
      warmNextPdfPagesInBackground(resolvedPath, rendered.pageCount);
      result = {
        ...baseMeta,
        kind: 'pdf',
        pdfPageCount: rendered.pageCount,
        pdfPages,
      };
    } catch {
      result = {
        ...baseMeta,
        kind: 'binary',
        note: 'PDF 渲染失败，请点击上方「下载」查看原文件。',
      };
    }
  } else if (ext === '.doc' || ext === '.wps' || ext === '.xls' || ext === '.ppt' || ext === '.et' || ext === '.dps') {
    const officeRendered = await renderOfficePreviewPages(resolvedPath, name);
    if (officeRendered) {
      result = {
        ...baseMeta,
        kind: 'pdf',
        pdfPageCount: officeRendered.pdfPageCount,
        pdfPages: officeRendered.pdfPages,
        renderedFromOffice: true,
      };
    } else {
      result = {
        ...baseMeta,
        kind: 'binary',
        note: `旧版 Office / WPS 格式（${ext.toUpperCase()}）暂未渲染成功，请点击上方「下载」查看。`,
      };
    }
  } else {
    // Generic text/code check vs binary fallback
    const fd = fs.openSync(resolvedPath, 'r');
    try {
      const readLen = Math.min(st.size, MAX_TEXT_PREVIEW_BYTES);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      if (CODE_LANG_BY_EXT[ext] || looksLikeTextBuffer(buf)) {
        const text = buf.toString('utf8');
        assertNotCredentialText(text);
        result = {
          ...baseMeta,
          kind: 'code',
          language: CODE_LANG_BY_EXT[ext] || ext.replace(/^\./, '') || 'text',
          text,
          truncated: st.size > MAX_TEXT_PREVIEW_BYTES,
          lineCount: text.split(/\r?\n/).length,
        };
      } else {
        result = {
          ...baseMeta,
          kind: 'binary',
          note: '此文件为二进制格式，可点击下方「本机打开」或「下载原文件」在手机端查看。',
        };
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  // Do not permanently cache a degraded Office preview when COM rendering transiently failed
  // (excluding .xlsx/.xlsm which natively preview as interactive sheets without COM).
  const isDegradedOffice =
    OFFICE_CONVERTIBLE_EXTS.has(ext) &&
    ext !== '.xlsx' &&
    ext !== '.xlsm' &&
    !result.renderedFromOffice;
  if (!isDegradedOffice) {
    if (previewCache.size >= MAX_PREVIEW_CACHE) {
      const oldest = previewCache.keys().next().value;
      if (oldest) previewCache.delete(oldest);
    }
    previewCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, result });
  }
  return result;
}

export async function renderDesktopPdfPages(params: {
  filePath: string;
  pages: number[];
  projectPath?: string;
}): Promise<FilePreviewPdfPage[]> {
  const resolvedPath = resolveSafeReadablePath(params.filePath, params.projectPath);
  const cleanPages = Array.from(
    new Set(
      (params.pages || [])
        .map((n) => Math.floor(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 500)
    )
  )
    .sort((a, b) => a - b)
    .slice(0, 6);
  if (cleanPages.length === 0) throw new Error('无效的页码参数');
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext !== '.pdf' && !OFFICE_CONVERTIBLE_EXTS.has(ext)) {
    throw new Error('不支持对该文件类型进行分页渲染');
  }
  const pdfPath = OFFICE_CONVERTIBLE_EXTS.has(ext) ? await ensureOfficePdf(resolvedPath) : resolvedPath;
  const rendered = await renderPdfPagesPython(pdfPath, cleanPages);
  const name = path.basename(resolvedPath);
  return registerRenderedPages(rendered.pages, name);
}

export async function renderDesktopPdfPage(params: {
  filePath: string;
  page: number;
  projectPath?: string;
}): Promise<FilePreviewPdfPage> {
  const pages = await renderDesktopPdfPages({
    filePath: params.filePath,
    pages: [params.page],
    projectPath: params.projectPath,
  });
  const first = pages[0];
  if (!first) throw new Error(`文档不存在第 ${Math.max(1, Math.floor(params.page))} 页`);
  return first;
}

export async function prepareDesktopFileDownload(params: {
  filePath: string;
  projectPath?: string;
  r2Available: boolean;
  cloudBaseUrl?: string;
  bridgeToken?: string;
}): Promise<{
  mode: 'inline' | 'r2';
  name: string;
  mimeType: string;
  sizeBytes: number;
  base64?: string;
  r2Key?: string;
}> {
  const resolvedPath = resolveSafeReadablePath(params.filePath, params.projectPath);
  const st = fs.statSync(resolvedPath);
  const name = path.basename(resolvedPath);
  const mimeType = guessMimeType(resolvedPath);

  if (st.size <= MAX_INLINE_DOWNLOAD_BYTES) {
    const buf = fs.readFileSync(resolvedPath);
    if (looksLikeTextBuffer(buf)) assertNotCredentialText(buf.toString('utf8'));
    return {
      mode: 'inline',
      name,
      mimeType,
      sizeBytes: st.size,
      base64: buf.toString('base64'),
    };
  }

  if (st.size > MAX_R2_DOWNLOAD_BYTES) {
    throw new Error('文件超过 120 MB，建议直接在电脑端打开');
  }

  if (!params.r2Available || !params.cloudBaseUrl || !params.bridgeToken) {
    throw new Error('文件较大（> 600 KB），需要 R2 通道完成下载');
  }

  const head = readFileHead(resolvedPath, 128 * 1024);
  if (looksLikeTextBuffer(head)) assertNotCredentialText(head.toString('utf8'));

  const uuid = crypto.randomUUID();
  const r2Key = `tmp/${uuid}`;
  const putUrl = `${params.cloudBaseUrl}/api/bridge/r2/${uuid}`;
  // Scale the upload timeout with file size instead of a fixed 40s that breaks large files on slow uplinks.
  const uploadTimeoutMs = Math.min(15 * 60_000, Math.max(40_000, Math.ceil(st.size / (160 * 1024)) * 1000 + 15_000));
  // Stream the file instead of buffering up to 120 MB into the bridge event loop.
  const body = Readable.toWeb(fs.createReadStream(resolvedPath)) as unknown as BodyInit;
  const res = await fetch(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${params.bridgeToken}`,
      'Content-Type': mimeType,
      'Content-Length': String(st.size),
    },
    body,
    duplex: 'half',
    signal: AbortSignal.timeout(uploadTimeoutMs),
  } as RequestInit & { duplex: 'half' });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`文件上传至 R2 中转失败 (${res.status}): ${txt.slice(0, 140)}`);
  }

  return {
    mode: 'r2',
    name,
    mimeType,
    sizeBytes: st.size,
    r2Key,
  };
}
