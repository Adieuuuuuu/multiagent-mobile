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
export const POLL_MS = 2000;
export const DEAD_FAIL_THRESHOLD = 2;
export const HUNG_FAIL_THRESHOLD = 8;
export const RESTART_COOLDOWN_MS = 20000;

export function decideWatchdogAction({
  healthy,
  consecutiveFailures,
  pidAlive,
  now,
  lastRestartAt,
  hungLogged,
}) {
  if (healthy) {
    return {
      action: consecutiveFailures >= DEAD_FAIL_THRESHOLD ? 'log_recovered' : 'noop',
      nextFailures: 0,
      nextHungLogged: false,
    };
  }
  const nextFailures = consecutiveFailures + 1;
  if (pidAlive) {
    if (nextFailures >= HUNG_FAIL_THRESHOLD && !hungLogged) {
      return { action: 'log_hung', nextFailures, nextHungLogged: true };
    }
    return { action: 'noop', nextFailures, nextHungLogged: hungLogged };
  }
  if (nextFailures >= DEAD_FAIL_THRESHOLD && now - lastRestartAt > RESTART_COOLDOWN_MS) {
    return { action: 'restart', nextFailures: 0, nextHungLogged: false };
  }
  return { action: 'noop', nextFailures, nextHungLogged: hungLogged };
}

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

async function main() {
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

  let consecutiveFailures = 0;
  let lastRestartAt = 0;
  let hungLogged = false;

  for (;;) {
    try {
      writePidFile();
      fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()), 'utf8');
    } catch {}

    const health = await fetchHealth();
    const healthy = Boolean(health && health.ok);
    const bridgePid = healthy ? null : readInt(BRIDGE_PID_FILE);
    const pidAlive = healthy ? true : Boolean(bridgePid && isAlive(bridgePid));
    const decision = decideWatchdogAction({
      healthy,
      consecutiveFailures,
      pidAlive,
      now: Date.now(),
      lastRestartAt,
      hungLogged,
    });

    if (decision.action === 'log_recovered') {
      log(`bridge healthy again (pid=${health.pid})`);
    } else if (decision.action === 'log_hung') {
      log(
        `health unreachable ${decision.nextFailures}x but bridge pid=${bridgePid} is alive (busy/hung); not spawning a duplicate`
      );
    } else if (decision.action === 'restart') {
      log(
        `bridge unreachable ${consecutiveFailures + 1}x (pid file=${bridgePid ?? 'none'}, alive=false); running bridge-ctl up`
      );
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
    }

    consecutiveFailures = decision.nextFailures;
    hungLogged = decision.nextHungLogged;
    await sleep(POLL_MS);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) await main();
