import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEV_VARS = path.join(ROOT, '.dev.vars');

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

const env = parseEnv(DEV_VARS);
if (!env.APP_PASSCODE || !env.SESSION_SECRET) {
  console.error('Missing .dev.vars (APP_PASSCODE / SESSION_SECRET). Run `npm run set-passcode` first.');
  process.exit(1);
}

const urlIdx = process.argv.indexOf('--url');
const baseUrl = (urlIdx >= 0 && process.argv[urlIdx + 1] ? process.argv[urlIdx + 1] : 'http://127.0.0.1:8797').replace(
  /\/$/,
  ''
);

const pairToken = crypto
  .createHmac('sha256', env.SESSION_SECRET)
  .update(`pair:v1:${env.APP_PASSCODE}`)
  .digest('hex');

console.log('\n=== MultiAgent Mobile 配对信息 ===');
console.log(`手机一键免密配对链接: ${baseUrl}/?pair=${pairToken}`);
console.log(`手动登录地址:         ${baseUrl}`);
console.log(`提示: 打开链接后自动签发 365 天 HttpOnly 登录态，并自动清除地址栏中的配对参数。\n`);
