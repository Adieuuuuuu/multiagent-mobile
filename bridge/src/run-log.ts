import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Persistent bridge diagnostics log (`bridge/.bridge.log`, same file `npm run bridge:logs` prints).
 * Events are single-line, timestamped and length-capped; callers must never pass secrets or full
 * message bodies (only ids / counts / exit codes / short stderr tails).
 */
export const BRIDGE_LOG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.bridge.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Append one already-formatted line, rotating the log at 5 MB (single writer/rotation policy for .bridge.log). */
export function appendBridgeLogLine(line: string): void {
  if (process.env.VITEST) return;
  try {
    try {
      const st = fs.statSync(BRIDGE_LOG_PATH);
      if (st.size + Buffer.byteLength(line, 'utf8') > MAX_LOG_BYTES) {
        fs.renameSync(BRIDGE_LOG_PATH, `${BRIDGE_LOG_PATH}.1`);
      }
    } catch {
      // log file missing: will be created below
    }
    fs.appendFileSync(BRIDGE_LOG_PATH, line, 'utf8');
  } catch {
    // diagnostics must never break a turn
  }
}

export function bridgeLog(scope: string, message: string): void {
  if (process.env.VITEST) return;
  const clean = String(message).replace(/[\r\n]+/g, ' ').slice(0, 1500);
  appendBridgeLogLine(`${new Date().toISOString()} [${scope}] ${clean}\n`);
}
