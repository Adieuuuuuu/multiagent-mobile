# 安装与本地运行

## 1. 前提条件

### 软件环境（已验证：Windows 11）

- Windows 11（本仓库的完整验收环境；macOS / Linux 需要先适配路径与进程，见 `docs/ADAPTERS.md`）
- Node.js **24 LTS**（含 npm；桥使用内置 `node:sqlite`，请用 `node -e "require('node:sqlite')"` 验证，Node 20/旧版 Node 22 不可用）；`npx wrangler` 由项目 `devDependencies` 提供
- Git（可选，用于克隆）
- 可选：Python 3（增强 PDF/Office/Excel 预览），ffmpeg（视频缩略图）
- 可选：云端的 Cloudflare 账号（上线部署时必需）

### 桌面端（按需启用，至少一个可用）

- **Antigravity Desktop**：已安装并登录，保持运行；桥会自动发现本机存活的 language server。
- **Codex Desktop + Codex CLI**：桌面端保持登录；另需一个常驻的 `codex app-server` 监听本机端口（默认 `ws://127.0.0.1:14567`）：
  ```powershell
  codex app-server --enable remote_control --listen ws://127.0.0.1:14567
  ```
  参数因版本可能不同，先跑 `codex app-server --help` 确认。需要长期后台运行时，用任务计划/启动脚本常驻，并先征得电脑主人同意。
- **Claude Code Desktop (3p)**：已安装 3p 版本并至少登录过一次；桥读取 `%LOCALAPPDATA%\Claude-3p` 与 `~/.claude`。标准版 Claude Desktop 不保证兼容。

> 三个适配器互相独立：只装其中一两个也能用；不可用的端会在首页/新建页被标为不可用，不要伪造数据。

---

## 2. 第一次安装（本机 + 本地 Worker 试用）

在仓库根目录（`multiagent-mobile/`）打开 PowerShell：

```powershell
npm ci
npm run check
npm run build
npm run set-passcode
```

`npm run set-passcode` 会：

- 写入未追踪的 `.dev.vars`：`APP_PASSCODE`、`SESSION_SECRET`、`BRIDGE_TOKEN`（无交互时自动生成强随机口令；保留已有 `BRIDGE_TOKEN`）
- 写入/更新 `bridge/.env`：默认 `CLOUD_WS_URL=ws://127.0.0.1:8797/api/bridge/ws`、`BRIDGE_TOKEN`、`BRIDGE_HEALTH_PORT=4320`、`CODEX_WS_URL=ws://127.0.0.1:14567`

不要提交或打印这些文件。查看口令（需要交给手机登录时）：

```powershell
# 仅在本机读取，不要粘贴到公开地方
Get-Content .dev.vars
```

### 启动本地 Worker

```powershell
npm run dev:worker
```

- 地址：<http://127.0.0.1:8797>（`wrangler dev --local`，静态资源取 `dist/web`，所以先 `npm run build`）
- 本地默认不启用 R2；`/api/health` 应返回 `{"ok":true,"service":"multiagent-mobile",...}`
- 需要热更新前端时可另开终端：`npm run dev:web`（<http://127.0.0.1:5187>，`/api` 代理到 8797）

### 检查桌面适配器（只读）

```powershell
npm run smoke:adapters
```

它只读三端本机会话/项目/模型，不会发送消息。逐端看输出：

- `Available: true` + 模型/项目/会话数量 → 正常
- `Available: false` + `statusDetail` → 按 `docs/ADAPTERS.md` 逐项排查（桌面端没开、Codex app-server 不在 14567、Claude 不是 3p 等）

### 启动桌面桥（本地）

确保 `.dev.vars` 与 `bridge/.env` 已生成，`bridge/.env` 的 `CLOUD_WS_URL` 为 `ws://127.0.0.1:8797/api/bridge/ws`：

```powershell
npm run bridge:up
npm run bridge:status
```

- 健康检查：`http://127.0.0.1:4320/health`，应看到 `"ok": true`、`"cloudConnected": true`
- 前台调试：`npm run bridge:start`（Ctrl+C 停止）
- 日志：`npm run bridge:logs`
- 停止/重启：`npm run bridge:down` / `npm run bridge:restart`（有运行中的 Claude/Codex 回合时会拒绝；加 `-- --force` 需确认）

### 配对并打开

```powershell
npm run pair -- --url http://127.0.0.1:8797
```

打开输出的配对链接（自动签发 365 天 Cookie 并清除地址栏 `pair` 参数），或打开手动登录地址输入 `.dev.vars` 中的 `APP_PASSCODE`。本地试用仅当前电脑可达；手机远程使用请看 `docs/DEPLOYMENT.md`。

---

## 3. 上线后的桌面桥配置

部署好 Cloudflare 后，把 `bridge/.env` 的 `CLOUD_WS_URL` 改为 `wss://<你的域名>/api/bridge/ws`（`BRIDGE_TOKEN` 保持与 Worker Secret 一致），然后：

```powershell
npm run bridge:restart
# 或（没有运行中的回合时）
npm run bridge:down; npm run bridge:up
npm run bridge:status
npm run pair -- --url https://<你的域名>
```

> `bridge/.env` 常用项：`CLOUD_WS_URL`、`BRIDGE_TOKEN`、`HOST_NAME`、`CODEX_WS_URL`、`BRIDGE_HEALTH_PORT`、`MULTIAGENT_PROJECTS_ROOT`、`MULTIAGENT_EXTRA_READ_ROOTS`。完整列表见 `docs/ADAPTERS.md` 第 3 节。

---

## 4. 配置速查

| 文件/变量 | 作用 | 是否提交 |
|---|---|---|
| `.dev.vars` | Worker Secrets 源文件：`APP_PASSCODE` / `SESSION_SECRET` / `BRIDGE_TOKEN` | **否**（已忽略） |
| `bridge/.env` | 桌面桥配置：云端 WSS、桥 Token、主机名、Codex 地址等 | **否**（已忽略） |
| `wrangler.jsonc` | Worker 名 `multiagent-mobile`、DO、静态资源、可选 R2 绑定；不写 `routes` | 是 |
| `MULTIAGENT_PROJECTS_ROOT` | 三端默认项目根，默认 `~/Agent/Projects` | 本地配置 |
| `MULTIAGENT_UPLOAD_DIR` | 手机上传落盘目录，默认 `<仓库根>/Upload Files`（进程环境变量） | 本地配置 |
| `MULTIAGENT_CACHE_DIR` | 预览缓存目录，默认 `<Upload Files>/.cache`（进程环境变量） | 本地配置 |
| `MULTIAGENT_EXTRA_READ_ROOTS` | 文件预览额外信任的绝对目录，多个用系统路径分隔符（`;` / `:`）分隔；可在 `bridge/.env` 或进程环境变量设置 | 本地配置 |
| `DEVICE_ALLOWED_ORIGINS` | 可选，逗号分隔的精确 Origin（如 `https://other.adiecloud.com`），允许这些来源的 MultiAgent PWA 登录并切换到本实例；写入 `.dev.vars` 后执行 `npx wrangler secret bulk .dev.vars --name <Worker 名>` 生效 | 否（仅 Secret） |

---

### 4.1 多电脑切换（Devices / Connect a Computer，可选）

同一套 PWA 支持在浏览器内保存并切换多台 MultiAgent 电脑，**不需要更换 App 或跳转网页**：

1. 在两台实例各自的 `.dev.vars` 增加 `DEVICE_ALLOWED_ORIGINS`（互相填对方的精确 Origin）：
   ```dotenv
   # 实例 A 的 .dev.vars：允许实例 B 的 PWA 切到 A
   DEVICE_ALLOWED_ORIGINS=https://b.example.com
   # 实例 B 的 .dev.vars：允许实例 A 的 PWA 切到 B
   DEVICE_ALLOWED_ORIGINS=https://a.example.com
   ```
   然后分别执行 `npx wrangler secret bulk .dev.vars --name <各自 Worker 名>` 并部署对应 Worker 新代码。
2. 在任一实例的 `Devices` 弹层点击 `Connect a Computer...`，输入另一实例的网址（如 `https://b.example.com`）和它的登录口令 → 自动登录并切换到那台电脑；`Devices` 中会列出已保存电脑，可随时切换或移除。
3. 约束：登录 Cookie 为 host-only + `SameSite=Lax`，因此当前只支持**同一主域名下的 HTTPS 子域**（如 `*.example.com`）互相切换；不支持跨站域名。口令只用于本次登录换取目标实例的 365 天 Cookie，不会保存在当前设备；浏览器仍会为各自站点保留 Cookie。切换后 API、WebSocket、媒体图片与分片上传都指向当前选中的电脑，桌面桥无需重启或改动。

---

## 5. 修改口令 / 重置登录

```powershell
npm run set-passcode              # 交互输入；留空自动生成强随机口令；轮换 SESSION_SECRET；保留 BRIDGE_TOKEN
npx wrangler secret bulk .dev.vars --name multiagent-mobile
```

- 所有旧 Cookie 与旧配对链接立即失效；手机需要重新用新配对链接/新口令登录。
- 桌面桥是否要重启取决于配置；如果 `BRIDGE_TOKEN` 未变通常无需重启，若修改了 `CLOUD_WS_URL` 或 Token 则重启桥。
- 只想改口令而不改 `BRIDGE_TOKEN`：直接重跑 `npm run set-passcode`（或 `npm run set-passcode -- --passcode "<新口令>"`，注意避免 shell 历史泄露）。

---

## 6. 部署前自检（公开版不含测试夹具）

本公开仓库只保留运行与部署所需内容，不包含单元测试/E2E 夹具。安装后按下面顺序做真实自检：

```powershell
npm run check        # TypeScript 类型检查
npm run build        # 构建 PWA 到 dist/web（同时注入 SW 预缓存）
npx wrangler deploy --dry-run --outdir .wrangler/dry-run   # 校验 Worker 配置、绑定与打包（不需要登录）
npm run smoke:adapters   # 只读检查三端桌面端（需要对应桌面端在运行）
```

部署上线后再做真实链路验收：

- `https://<域名>/api/health` 返回 `{"ok":true,"service":"multiagent-mobile",...}`
- 未登录访问 `https://<域名>/api/state` 返回 401，且响应带 `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`
- `https://<域名>/__media_cache/v2/x` 返回 404（内部缓存命名空间不对外暴露）；跨源 `Origin` 的 `POST /api/auth/login` 返回 403
- `/manifest.webmanifest` 与 `/sw.js` 返回 200，`sw.js` 含 `multiagent-mobile-v67`（或你修改后的版本号）
- `npm run bridge:status` 的 health 显示 `cloudConnected: true`；手机打开配对链接能登录、看到真实会话列表并打开真实会话
- 需要写测试时（发送消息/新建会话）必须先征得用户明确同意，且只写入用户指定的测试会话/项目

---

## 7. 数据与备份

- 会话数据仍在各桌面端自己的目录里，本软件不建第二份会话库；云端 Durable Object 只保存最近快照用于离线只读。
- 手机上传的文件在 `MULTIAGENT_UPLOAD_DIR`（默认 `<仓库根>/Upload Files/`）；不自动删除已完成文件。
- 卸载/迁移：停止桥（`npm run bridge:down`），备份 `.dev.vars` 与 `bridge/.env`（妥善保管），在 Cloudflare 删除自己的 Worker/DO/R2 资源（需用户明确同意）。
