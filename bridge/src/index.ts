import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntigravityAdapter } from './adapters/antigravity.js';
import { ClaudeDesktopAdapter } from './adapters/claude.js';
import { CodexAdapter } from './adapters/codex.js';
import { loadBridgeConfig, pruneBridgeCacheDirs } from './config.js';
import { HubBridgeClient } from './hub-client.js';
import { appendBridgeLogLine } from './run-log.js';

function appendBridgeLog(level: 'INFO' | 'WARN' | 'ERR', args: unknown[]): void {
  const line = args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 1500);
  appendBridgeLogLine(`${new Date().toISOString()} [${level}] ${line}\n`);
}

const origLog = console.log.bind(console);
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);
console.log = (...args: unknown[]) => {
  origLog(...args);
  appendBridgeLog('INFO', args);
};
console.warn = (...args: unknown[]) => {
  origWarn(...args);
  appendBridgeLog('WARN', args);
};
console.error = (...args: unknown[]) => {
  origError(...args);
  appendBridgeLog('ERR', args);
};

let expectedExit = false;

// Keep desktop bridge alive across transient socket/adapter errors and log full stacks for diagnostics
process.on('uncaughtException', (err) => {
  console.error('[bridge] uncaughtException (kept alive):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[bridge] unhandledRejection (kept alive):', reason);
});
process.on('beforeExit', (code) => {
  if (!expectedExit) {
    appendBridgeLog('WARN', [`[bridge] beforeExit (event loop drained unexpectedly) code=${code}`]);
  }
});
process.on('exit', (code) => {
  if (!expectedExit) {
    appendBridgeLog('ERR', [`[bridge] unexpected process exit code=${code}`]);
  }
});

async function main() {
  const config = loadBridgeConfig();
  pruneBridgeCacheDirs();
  const adapters = {
    antigravity: new AntigravityAdapter(),
    claude: new ClaudeDesktopAdapter(),
    codex: new CodexAdapter(config.codexWsUrl),
  };

  const client = new HubBridgeClient(config, adapters, {
    dedupeFilePath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.send-dedupe.json'),
  });
  let requestGracefulShutdown: ((force: boolean) => Promise<void>) | null = null;

  // Local health & status endpoint on loopback only (127.0.0.1:4320) — bind immediately before initial snapshot finishes
  const server = http.createServer((req, res) => {
    // Reject browser cross-origin requests and foreign Host headers (DNS rebinding / CSRF protection).
    if (req.headers.origin) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
      return;
    }
    const host = String(req.headers.host || '').toLowerCase();
    if (
      host !== `127.0.0.1:${config.healthPort}` &&
      host !== `localhost:${config.healthPort}` &&
      host !== `[::1]:${config.healthPort}`
    ) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
      return;
    }
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      // Include both the actual bridge process pid and the launcher pid recorded in .bridge.pid so
      // bridge-ctl can verify health corresponds to the PID file instead of trusting arbitrary pids.
      const envLauncher = Number(process.env.BRIDGE_LAUNCHER_PID);
      const launcherPid = Number.isInteger(envLauncher) && envLauncher > 0 ? envLauncher : process.ppid;
      const body = JSON.stringify({ ok: true, pid: process.pid, launcherPid, ...client.getStatus() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }
    if (reqUrl.pathname === '/shutdown' && req.method === 'POST') {
      // Custom header forces a CORS preflight from browsers, so random web pages cannot stop the local bridge.
      if (req.headers['x-bridge-control'] !== 'shutdown') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      const force = reqUrl.searchParams.get('force') === '1';
      const active = client.getStatus().activeSessions;
      if (active.length > 0 && !force) {
        res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, activeSessions: active }));
        return;
      }
      if (!requestGracefulShutdown) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Bridge is still starting', activeSessions: active }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, activeSessions: active }));
      const shutdownNow = requestGracefulShutdown;
      setTimeout(() => {
        void shutdownNow(force);
      }, 30);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error('[bridge] health server error:', err);
    // Another bridge already owns the loopback health port: exit instead of running a duplicate bridge
    // that would fight the first one over the single cloud DO WebSocket connection.
    if (err?.code === 'EADDRINUSE') {
      process.exit(1);
    }
  });

  server.listen(config.healthPort, '127.0.0.1', () => {
    console.log(`[bridge] health server listening at http://127.0.0.1:${config.healthPort}/health`);
  });

  await client.start();

  let shuttingDown = false;
  const shutdown = async (sig: string, force = false) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[bridge] shutting down (${sig}${force ? ', force' : ''})...`);
    server.close();
    await client.stop();
    expectedExit = true;
    process.exit(0);
  };
  requestGracefulShutdown = (force) => shutdown('http', force);

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[bridge] fatal:', err);
  process.exit(1);
});
