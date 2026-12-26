import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PID_FILE = path.join(ROOT, 'bridge', '.bridge-watchdog.pid');
const HEARTBEAT_FILE = path.join(ROOT, 'bridge', '.bridge-watchdog.heartbeat');
const BRIDGE_PID_FILE = path.join(ROOT, 'bridge', '.bridge.pid');
const LOG_FILE = path.join(ROOT, 'bridge', '.bridge-watchdog.log');
const HEALTH_URL = `http://127.0.0.1:${Number(process.env.BRIDGE_HEALTH_PORT || '4320')}/health`;
const POLL_MS = 4000;
const FAIL_THRESHOLD = 4;
const RESTART_COOLDOWN_MS = 20000;

function log(msg) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

function readInt(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function writePidFile() {
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
}

const existingPid = readInt(PID_FILE);
if (existingPid && existingPid !== process.pid && isAlive(existingPid)) {
  log(`duplicate watchdog started (pid=${process.pid}); existing pid=${existingPid} is alive, exiting`);
  process.exit(0);
}

writePidFile();
fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()), 'utf8');
log(`watchdog started pid=${process.pid}`);

function cleanup() {
  try {
    if (readInt(PID_FILE) === process.pid) fs.unlinkSync(PID_FILE);
  } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchHealth() {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

let consecutiveFailures = 0;
let lastRestartAt = 0;
let hungLogged = false;

for (;;) {
  try {
    writePidFile();
    fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()), 'utf8');
  } catch {}

  const health = await fetchHealth();
  if (health && health.ok) {
    if (consecutiveFailures >= FAIL_THRESHOLD) log(`bridge healthy again (pid=${health.pid})`);
    consecutiveFailures = 0;
    hungLogged = false;
  } else {
    consecutiveFailures++;
    if (consecutiveFailures >= FAIL_THRESHOLD && Date.now() - lastRestartAt > RESTART_COOLDOWN_MS) {
      const bridgePid = readInt(BRIDGE_PID_FILE);
      if (bridgePid && isAlive(bridgePid)) {
        if (!hungLogged) {
          log(`health unreachable ${consecutiveFailures}x but bridge pid=${bridgePid} is alive (busy/hung); not spawning a duplicate`);
          hungLogged = true;
        }
      } else {
        log(`bridge unreachable ${consecutiveFailures}x (pid file=${bridgePid ?? 'none'}, alive=false); running bridge-ctl up`);
        lastRestartAt = Date.now();
        const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'bridge-ctl.mjs'), 'up'], {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: 60000,
          windowsHide: true,
        });
        log(
          `bridge-ctl up exit=${r.status} out=${JSON.stringify((r.stdout || '').trim().slice(0, 300))} err=${JSON.stringify((r.stderr || '').trim().slice(0, 300))}`
        );
        consecutiveFailures = 0;
        hungLogged = false;
      }
    }
  }

  await sleep(POLL_MS);
}
