import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BRIDGE_DIR = path.join(ROOT, 'bridge');
const STDERR_LOG = path.join(BRIDGE_DIR, '.bridge-stderr.log');
const BRIDGE_LOG = path.join(BRIDGE_DIR, '.bridge.log');
const CRASH_REPORT_DIR = path.join(BRIDGE_DIR, '.crash-reports');
const MAX_STDERR_BYTES = 2 * 1024 * 1024;
const MAX_CRASH_REPORTS = 10;

function rotateIfNeeded(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (st.size >= maxBytes) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch {}
}

function pruneCrashReports(dir, keep) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const entries = fs
      .readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(keep)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {}
    }
  } catch {}
}

function appendLine(filePath, line) {
  try {
    fs.appendFileSync(filePath, `${line}\n`, 'utf8');
  } catch {}
}

export function buildBridgeChildArgs(rootDir = ROOT, crashDir = CRASH_REPORT_DIR) {
  return [
    '--import',
    'tsx',
    '--report-on-fatalerror',
    `--report-directory=${crashDir}`,
    path.join(rootDir, 'bridge', 'src', 'index.ts'),
  ];
}

function run() {
  rotateIfNeeded(STDERR_LOG, MAX_STDERR_BYTES);
  pruneCrashReports(CRASH_REPORT_DIR, MAX_CRASH_REPORTS);

  const startedAt = Date.now();
  const errFd = fs.openSync(STDERR_LOG, 'a');
  appendLine(STDERR_LOG, `${new Date().toISOString()} [runner] starting bridge (runnerPid=${process.pid})`);

  const child = spawn(process.execPath, buildBridgeChildArgs(ROOT, CRASH_REPORT_DIR), {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'ignore', errFd],
    env: {
      ...process.env,
      BRIDGE_LAUNCHER_PID: String(process.pid),
    },
  });

  try {
    fs.closeSync(errFd);
  } catch {}

  const forwardSignal = (sig) => {
    try {
      if (!child.killed) child.kill(sig);
    } catch {}
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    const msg = `${new Date().toISOString()} [ERR] [bridge-runner] spawn error: ${err instanceof Error ? err.message : String(err)}`;
    appendLine(STDERR_LOG, msg);
    appendLine(BRIDGE_LOG, msg);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    const uptimeMs = Date.now() - startedAt;
    const summary = `pid=${child.pid ?? '?'} code=${code ?? 'null'} signal=${signal ?? 'null'} uptimeMs=${uptimeMs}`;
    appendLine(STDERR_LOG, `${new Date().toISOString()} [runner] bridge exited ${summary}`);
    if (code !== 0 || signal !== null) {
      appendLine(
        BRIDGE_LOG,
        `${new Date().toISOString()} [ERR] [bridge-runner] bridge exited unexpectedly ${summary} (see bridge/.bridge-stderr.log and bridge/.crash-reports)`
      );
    }
    process.exit(typeof code === 'number' ? code : 1);
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) run();
