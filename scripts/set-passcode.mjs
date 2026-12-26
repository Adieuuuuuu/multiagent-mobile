import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEV_VARS = path.join(ROOT, '.dev.vars');
const BRIDGE_ENV = path.join(ROOT, 'bridge', '.env');
const WRANGLER_CONFIG = path.join(ROOT, 'wrangler.jsonc');

function readWorkerName() {
  try {
    const parsed = JSON.parse(fs.readFileSync(WRANGLER_CONFIG, 'utf8'));
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'multiagent-mobile';
  } catch {
    return 'multiagent-mobile';
  }
}

function parseEnv(filePath) {
  const map = {};
  if (!fs.existsSync(filePath)) return map;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    map[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return map;
}

function writeEnv(filePath, obj) {
  const lines = Object.entries(obj).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function promptPasscode() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('请输入新口令（留空则自动生成强随机口令）: ', (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

const existing = parseEnv(DEV_VARS);
const argIdx = process.argv.indexOf('--passcode');
let passcode = argIdx >= 0 && process.argv[argIdx + 1] ? process.argv[argIdx + 1] : '';
if (!passcode && process.stdin.isTTY) {
  passcode = await promptPasscode();
}
if (!passcode) {
  passcode = crypto.randomBytes(12).toString('base64url');
}

const sessionSecret = crypto.randomBytes(32).toString('hex');
const bridgeToken = existing.BRIDGE_TOKEN || crypto.randomBytes(32).toString('hex');

writeEnv(DEV_VARS, {
  ...existing,
  APP_PASSCODE: passcode,
  SESSION_SECRET: sessionSecret,
  BRIDGE_TOKEN: bridgeToken,
});

const bEnv = parseEnv(BRIDGE_ENV);
// Preserve any extra bridge settings (HOST_NAME / POLL_INTERVAL_MS / CODEX_HOME ...) when rewriting.
writeEnv(BRIDGE_ENV, {
  ...bEnv,
  CLOUD_WS_URL: bEnv.CLOUD_WS_URL || 'ws://127.0.0.1:8797/api/bridge/ws',
  BRIDGE_TOKEN: bridgeToken,
  BRIDGE_HEALTH_PORT: bEnv.BRIDGE_HEALTH_PORT || '4320',
  CODEX_WS_URL: bEnv.CODEX_WS_URL || 'ws://127.0.0.1:14567',
});

console.log('已更新 .dev.vars（轮换 SESSION_SECRET，所有旧登录立即失效）并同步 BRIDGE_TOKEN 到 bridge/.env。');
console.log(`如需同步到线上 Worker，请执行: npx wrangler secret bulk .dev.vars --name ${readWorkerName()}`);
