import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PID_FILE = path.join(ROOT, 'bridge', '.bridge.pid');
const WATCHDOG_PID_FILE = path.join(ROOT, 'bridge', '.bridge-watchdog.pid');
const WATCHDOG_HEARTBEAT_FILE = path.join(ROOT, 'bridge', '.bridge-watchdog.heartbeat');
const LOG_FILE = path.join(ROOT, 'bridge', '.bridge.log');
const HEALTH_PORT = Number(process.env.BRIDGE_HEALTH_PORT || '4320');
const HEALTH_URL = `http://127.0.0.1:${HEALTH_PORT}/health`;
const SHUTDOWN_URL = `http://127.0.0.1:${HEALTH_PORT}/shutdown`;

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function readPid() {
  if (!fs.existsSync(PID_FILE)) return null;
  const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readIntFile(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function watchdogAlive() {
  const pid = readIntFile(WATCHDOG_PID_FILE);
  if (!pid || !isAlive(pid)) return false;
  const beat = readIntFile(WATCHDOG_HEARTBEAT_FILE);
  return !!beat && Date.now() - beat < 30_000;
}

async function ensureWatchdog() {
  if (watchdogAlive()) return;
  const cmdLine = `"${process.execPath}" scripts/bridge-watchdog.mjs`;
  const psScript = [
    `$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly;`,
    `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${ROOT.replace(/'/g, "''")}'; ProcessStartupInformation = $startup };`,
    `if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($res.ReturnValue)" };`,
    `Set-Content -Path '${WATCHDOG_PID_FILE.replace(/'/g, "''")}' -Value $res.ProcessId -NoNewline`,
  ].join(' ');
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {}
  for (let i = 0; i < 10; i++) {
    if (watchdogAlive()) return;
    await sleep(300);
  }
}

async function stopWatchdog() {
  const pid = readIntFile(WATCHDOG_PID_FILE);
  if (pid && isAlive(pid)) {
    try {
      process.kill(pid);
    } catch {}
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      if (!isAlive(pid)) break;
    }
  }
  for (const f of [WATCHDOG_PID_FILE, WATCHDOG_HEARTBEAT_FILE]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
}

async function fetchHealth(timeoutMs = 2500) {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** New bridges report their own pid + tsx launcher pid; accept legacy health payloads without pid fields. */
function healthMatchesPid(health, pid) {
  if (!health || !Number.isInteger(pid)) return false;
  const bridgePid = Number(health.pid);
  const launcherPid = Number(health.launcherPid);
  if (!Number.isInteger(bridgePid) && !Number.isInteger(launcherPid)) return true;
  return bridgePid === pid || launcherPid === pid;
}

async function up() {
  const existing = readPid();
  if (existing && isAlive(existing)) {
    // The bridge event loop can briefly block (large transcript parse) — retry health for ~6s before
    // concluding it is stale so we never launch a second bridge that fights over the cloud WS.
    let h = await fetchHealth();
    for (let i = 0; !h && i < 5; i++) {
      await sleep(800);
      if (!isAlive(existing)) break;
      h = await fetchHealth();
    }
    if (h && h.ok && h.cloudWsUrl && healthMatchesPid(h, existing)) {
      await ensureWatchdog();
      console.log(`Bridge already running (PID ${existing})`, JSON.stringify(h));
      return;
    }
    if (h && !healthMatchesPid(h, existing)) {
      console.error(
        `Refusing to start: ${HEALTH_URL} belongs to PID ${h.pid ?? '?'} (launcher ${h.launcherPid ?? '?'}), not PID file ${existing}. Remove the stale PID file if the old bridge is gone.`
      );
      process.exitCode = 1;
      return;
    }
    if (isAlive(existing) && !force) {
      console.error(
        `Refusing to start a second bridge: PID ${existing} is alive but ${HEALTH_URL} did not respond within ~6s (busy or hung). Wait and retry, or use --force if you confirm it is stale.`
      );
      process.exitCode = 1;
      return;
    }
    console.log(`Ignoring stale PID ${existing} (process not alive or --force override)`);
  }
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const entry = path.join(ROOT, 'bridge', 'src', 'index.ts');

  let pid = 0;
  if (process.platform === 'win32') {
    const cmdLine = `"${process.execPath}" node_modules/tsx/dist/cli.mjs bridge/src/index.ts`;
    const psScript = [
      `$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly;`,
      `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${ROOT.replace(/'/g, "''")}'; ProcessStartupInformation = $startup };`,
      `if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($res.ReturnValue)" };`,
      `Set-Content -Path '${PID_FILE.replace(/'/g, "''")}' -Value $res.ProcessId -NoNewline`,
    ].join(' ');
    const { execFileSync } = await import('node:child_process');
    execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      stdio: 'ignore',
      windowsHide: true,
    });
    pid = readPid() || 0;
  } else {
    const out = fs.openSync(LOG_FILE, 'a');
    const child = spawn(process.execPath, [tsxCli, entry], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
    });
    child.unref();
    pid = child.pid || 0;
  }

  if (pid > 0) fs.writeFileSync(PID_FILE, String(pid), 'utf8');

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const h = await fetchHealth();
    if (h && h.cloudConnected) {
      await ensureWatchdog();
      console.log(`Bridge started (PID ${pid})`, JSON.stringify(h));
      return;
    }
  }
  const h = await fetchHealth();
  console.log(`Bridge launched (PID ${pid})`, h ? JSON.stringify(h) : `waiting at ${HEALTH_URL}`);
}

async function down() {
  const pid = readPid();
  const health = await fetchHealth(3000);
  if (pid && isAlive(pid) && health && !healthMatchesPid(health, pid)) {
    console.error(
      `Refusing to stop: ${HEALTH_URL} belongs to PID ${health.pid ?? '?'} (launcher ${health.launcherPid ?? '?'}), not PID file ${pid}. Remove the stale PID file if needed.`
    );
    process.exitCode = 1;
    return false;
  }
  const active = Array.isArray(health?.activeSessions) ? health.activeSessions : [];
  if (!force && active.length > 0) {
    console.error(`Refusing to stop the bridge: ${active.length} agent session(s) are still running:`);
    for (const id of active) console.error(`  - ${id}`);
    console.error('Stopping now would kill those runs mid-turn (and a session running bridge:restart would kill itself).');
    console.error('Wait for them to finish, or re-run with --force to override.');
    process.exitCode = 1;
    return false;
  }
  if (!pid) {
    await stopWatchdog();
    console.log('Bridge not running (no PID file)');
    return true;
  }
  if (!isAlive(pid)) {
    await stopWatchdog();
  }
  let gracefulAccepted = false;
  let refusedActive = null;
  if (isAlive(pid)) {
    for (let attempt = 0; attempt < 2 && !gracefulAccepted && !refusedActive; attempt++) {
      try {
        const res = await fetch(`${SHUTDOWN_URL}${force ? '?force=1' : ''}`, {
          method: 'POST',
          headers: { 'X-Bridge-Control': 'shutdown' },
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) gracefulAccepted = true;
        else if (res.status === 409) refusedActive = await res.json().catch(() => ({}));
      } catch {}
      if (!gracefulAccepted && !refusedActive && attempt === 0) await sleep(500);
    }
    if (refusedActive) {
      const list = Array.isArray(refusedActive.activeSessions) ? refusedActive.activeSessions : [];
      console.error(`Bridge refused to stop: ${list.length} agent session(s) are still running:`);
      for (const id of list) console.error(`  - ${id}`);
      console.error('Stopping now would kill those runs mid-turn. Wait for them to finish, or re-run with --force to override.');
      process.exitCode = 1;
      return false;
    }
    if (gracefulAccepted) {
      await stopWatchdog();
      for (let i = 0; i < 50; i++) {
        await sleep(200);
        if (!isAlive(pid)) break;
      }
      if (isAlive(pid)) {
        await ensureWatchdog();
        console.error(`Bridge (PID ${pid}) accepted shutdown but is still running after 10s; not force-killing. Check bridge logs.`);
        process.exitCode = 1;
        return false;
      }
    } else if (isAlive(pid)) {
      // Health/shutdown unreachable: the event loop may be busy or the process may be stale/reused.
      // Never blindly process.kill a PID-file pid (it could have been recycled) unless the user forces it.
      if (!force) {
        console.error(
          `Bridge (PID ${pid}) is alive but ${SHUTDOWN_URL} is unreachable (busy or hung). Refusing to force-kill without --force; check bridge logs or retry.`
        );
        process.exitCode = 1;
        return false;
      }
      await stopWatchdog();
      const verifiedBridgePid =
        health && healthMatchesPid(health, pid) && Number.isInteger(Number(health.pid)) ? Number(health.pid) : null;
      try {
        process.kill(verifiedBridgePid ?? pid);
      } catch {}
      if (verifiedBridgePid && verifiedBridgePid !== pid) {
        try {
          process.kill(pid);
        } catch {}
      }
      for (let i = 0; i < 15; i++) {
        await sleep(200);
        if (!isAlive(pid)) break;
      }
    }
  }
  try {
    fs.unlinkSync(PID_FILE);
  } catch {}
  console.log(`Bridge stopped (PID ${pid}, graceful=${gracefulAccepted})`);
  return true;
}

async function status() {
  const pid = readPid();
  const alive = pid ? isAlive(pid) : false;
  const health = await fetchHealth();
  console.log(JSON.stringify({ pid, alive, health }, null, 2));
}

function logs() {
  if (!fs.existsSync(LOG_FILE)) {
    console.log('(no bridge log yet)');
    return;
  }
  const lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/);
  console.log(lines.slice(-60).join('\n'));
}

const cmd = process.argv.slice(2).find((a) => !a.startsWith('-')) || 'status';
const force = process.argv.includes('--force');
if (cmd === 'up') await up();
else if (cmd === 'down') await down();
else if (cmd === 'restart') {
  if (await down()) await up();
} else if (cmd === 'logs') logs();
else await status();
