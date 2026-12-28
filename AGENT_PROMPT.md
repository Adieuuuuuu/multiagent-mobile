# 给 Agent 的完整部署提示词

> 这是写给**执行部署的 AI Agent** 的操作手册。用户把 README 里的短提示词和仓库链接发给你后，请从这里开始，先读完全文，再按步骤执行。
>
> 项目仓库：<https://github.com/Adieuuuuuu/multiagent-mobile>

## 你的目标

在用户自己的电脑上，把这套 MultiAgent Mobile PWA 安装并跑起来，部署到用户自己的 Cloudflare 账号（除非用户选择先本地试用），连接用户本机的 Antigravity / Claude Code Desktop (3p) / Codex Desktop 桌面端，最后交付可安装到手机的 HTTPS 地址、配对链接和登录口令。

**核心原则：前端壳子已经是成品，也是本仓库最有价值的复用资产，不要重写。** 页面、组件、样式、Agent Logo、PWA 图标、模型厂商 Logo、文件类型 SVG 与多端布局都在 `web/` 中直接可用（见 `docs/SHOWCASE.md`）；你只做环境核对、后端口令/域名/桌面端路径配置、安装启动与验收，以及确有必要的小范围兼容修复。不要用 AI 重新生成页面、组件或样式；不要改黑白单色视觉、布局、交互和 PWA 规则。Cloudflare 控制台、R2、域名/DNS 等界面配置优先用 Computer Use / 浏览器自动化完成，尽量减少用户手工操作。

---

## 第一步：先读仓库，不要急着改代码

依次阅读：

1. `README.md`
2. `AGENTS.md`（工程、前端、三端与安全红线）
3. `docs/SHOWCASE.md`（前端设计资产总览：页面、多端布局、Logo/图标/文件类型符号；先看清哪些东西不要重写）
4. `docs/SETUP.md`、`docs/DEPLOYMENT.md`、`docs/ADAPTERS.md`
5. `docs/ARCHITECTURE.md`、`docs/UX-BASELINES.md`
5. `package.json`、`wrangler.jsonc`、`.dev.vars.example`、`bridge/.env.example`

然后检查本机环境并把发现简要告诉用户：

- 操作系统与版本（本仓库只在 **Windows 11** 上完成过完整验收；如果是 macOS / Linux，先说明需要适配路径/进程，不要声称开箱即用）
- Node.js / npm 版本（**需要 Node.js 24 LTS**：桥直接使用内置 `node:sqlite`，请用 `node -e "require('node:sqlite')"` 验证；Node 20 或旧版 Node 22 不可用）、git、Python 3 是否可用
- 已安装并正在运行哪些桌面端：Antigravity Desktop、Claude Code Desktop (3p)、Codex Desktop / Codex CLI
- 是否已有 Cloudflare 登录态或可用凭据（**只检查是否已登录，不要让用户在聊天里发 token/密码**）
- 当前 Agent 是否有 Computer Use / 浏览器自动化 MCP 工具

---

## 第二步：集中一次问清用户的选择

不要逐条零碎打扰用户；把下面问题一次问完，并在等待时继续做不依赖答案的准备（读文档、检查本机、安装依赖等）：

1. **使用哪些桌面 Agent？** 默认全部启用；本机没装的可以只启用已装的（例如只用 Codex 就只验证 Codex）。请用户确认。
2. **部署方案选哪一种？**
   - **A. 先本地试用**：不部署云端、不花钱，只在当前电脑浏览器验证（手机远程访问需要后续再做云端部署）。
   - **B. Cloudflare + 默认 `*.workers.dev` 网址**：最快、无需买域名；中国大陆网络直连可能不稳定，适合先跑通。
   - **C. Cloudflare + 用户自己的域名（推荐日常手机使用）**：需要域名 DNS 托管在 Cloudflare；国内直连通常更稳，但实际可达性取决于用户网络。
   - 如果用户提出**阿里云 / 腾讯云 / VPS / 其他云**：明确告知当前后端只实现了 Cloudflare Workers + Durable Objects（+ 可选 R2），换云需要重写 `worker/` 后端，不是改配置就能完成；请用户在“用 Cloudflare”与“另行委托移植后端”之间选择，不要私自重写整个后端冒充完成。
3. **如果选 C**：用哪个完整域名/子域名（例如 `multiagent.example.com`）？该域名是否已经在 Cloudflare 管理？没有的话打算用已有域名改 DNS，还是新注册（注册商、费用、账号由用户自己决定并操作/付款）。
4. **是否启用 R2？** 推荐启用，用于大文件上传和 >600 KB 的文件下载；开通 R2 需要在 Cloudflare 激活订阅（可能需要绑定付款方式，免费额度与计费以 Cloudflare 页面为准，必须由用户本人确认/操作）。不启用也可以跑基础聊天：上传会回退到 WebSocket 通道，但大文件下载会失败（超过 600 KB 会提示需要 R2）。
5. **是否允许在验收阶段写入真实会话？** 只读检查不需要；如果要“真实发一条消息/新建会话”验证收发，需要用户明确同意（会写入桌面端真实会话/项目）。
6. **Computer Use**：你目前是否已有可用的浏览器/桌面自动化工具？没有的话，是否同意安装 CUA Driver 来帮你操作 Cloudflare 和域名后台？

绝不要让用户把密码、2FA 验证码、Cloudflare 密码或 API Token 发到聊天里。需要登录时让用户自己在浏览器/终端完成。

---

## 第三步：安装依赖、生成密钥并做部署前自检

在仓库根目录执行：

```powershell
npm ci
npm run set-passcode
npm run check
npm run build
npx wrangler deploy --dry-run --outdir .wrangler/dry-run
```

说明：

- `npm run set-passcode` 会在非交互环境自动生成强随机口令，并写入未追踪的 `.dev.vars` 与 `bridge/.env`；如果交互提示输入口令，可留空让脚本自动生成。**不要在日志或回复中打印密钥/口令**；需要交给用户时只从本机 `.dev.vars` 读取并通过私密方式交付。
- `.dev.vars` 必须包含 `APP_PASSCODE`、`SESSION_SECRET`、`BRIDGE_TOKEN`，且不能被提交或上传到公开位置。
- 不要用 `.dev.vars.example` 里的占位值当真实密钥。
- `npm run check`（TypeScript）与 `npm run build`（生成 `dist/web` 与 Service Worker 预缓存）必须通过；`wrangler deploy --dry-run` 会校验 `wrangler.jsonc`、Durable Object / R2 绑定与 Worker 打包（不需要登录，不产生线上变更）。
- 本公开仓库**不包含单元测试/E2E 夹具**；不要因为找不到 `tests/` 就停下或自己编造测试数据。部署验收按第八步的真实链路执行。
- 若安装、类型检查、构建或 dry-run 失败，先停下来修复环境/依赖问题并如实报告，不要跳过继续部署。

---

## 第四步：核对并配置三端桌面端

严格按 `docs/ADAPTERS.md` 检查，先只读：

```powershell
npm run smoke:adapters
```

这是只读脚本，不会发送消息或新建会话。按结果处理：

- **Antigravity**：需要 Antigravity Desktop 正在运行，适配器会自动读取 `~/.gemini/antigravity/daemon/hub_*.json` 找存活的 language server。没运行就先让用户启动桌面端；仍失败时按 `docs/ADAPTERS.md` 检查 hub 文件与日志，不要伪造可用。如果用户要求开机自动静默启动，先征得同意，再用 Windows 任务计划等方式调用 Antigravity 可执行文件；不要依赖仓库外的本机脚本。
- **Codex**：适配器连接 `CODEX_WS_URL`（默认 `ws://127.0.0.1:14567`）的 `codex app-server`，并读取 `CODEX_HOME`（默认 `~/.codex`）。如果显示未连接，先确认本机 `codex` CLI 可用，再启动一个常驻 app-server：
  ```powershell
  codex app-server --enable remote_control --listen ws://127.0.0.1:14567
  ```
  若参数因版本不同而变化，以 `codex app-server --help` 为准。需要常驻/开机启动时用任务计划等方式并先征得用户同意；不要私自安装全局包。
- **Claude Code Desktop (3p)**：适配器读取 `%LOCALAPPDATA%\Claude-3p`（会话 `claude-code-sessions\...\local_*.json`、`model-catalog/catalog.json`、内置 `claude.exe`）与 `~/.claude/projects`。只有 3p 布局与版本匹配时才可用；若用户装的是别的 Claude Desktop 发行版，先如实说明不可用/需要适配，不要假装可用，也不要为通过检查去改前端。
- 某端不可用不影响其他端使用；在最终交付中如实列出可用与不可用的 Agent 及原因。

---

## 第五步：部署后端

完整细节与排障见 `docs/DEPLOYMENT.md`。核心命令如下（以 `wrangler.jsonc` 里的 Worker 名为准，本仓库为 `multiagent-mobile`）：

```powershell
# 1) 登录 Cloudflare（用户在自己的浏览器完成授权；不要索要或打印凭据）
npx wrangler login
npx wrangler whoami

# 2) 如果启用 R2（推荐）：创建桶并加 1 天过期规则；参数名不同时先看 --help
npx wrangler r2 bucket create multiagent-mobile-uploads
npx wrangler r2 bucket lifecycle add multiagent-mobile-uploads --name expire-temp-24h --expire-days 1 --abort-multipart-days 1

# 3) 部署并写入 Worker Secrets（APP_PASSCODE / SESSION_SECRET / BRIDGE_TOKEN）
npm run build
npx wrangler deploy
npx wrangler secret bulk .dev.vars --name multiagent-mobile
npx wrangler secret list --name multiagent-mobile
```

注意：

- 如果用户**不启用 R2**：先征得同意，再把 `wrangler.jsonc` 里的 `r2_buckets` 段移除（同时告知限制：>600 KB 文件下载不可用，上传走较慢的 WebSocket 回退），重新 `npm run build` 并确认 dry-run/部署通过；不要保留一个不存在桶的绑定，否则部署会失败。
- `wrangler.jsonc` 故意**不写 `routes`**；自定义域名在 Cloudflare 控制台绑定（Workers & Pages → 对应 Worker → Settings → Domains & Routes → Add → Custom Domain）。
- 部署后从输出或 Cloudflare 控制台得到 Worker 的 HTTPS 地址。若用自定义域名：确保域名已托管在 Cloudflare（NS 已生效），绑定后等待证书生效，再用 `https://<域名>/api/health` 验证。界面入口文案可能随 Cloudflare 更新，以实际页面为准；每次操作后用命令/API 核验真实结果，不要只凭页面提示。
- 不触碰用户 Cloudflare 账号里的其他 Worker、域名、DNS 记录、R2 桶。所有新建/修改前先确认目标名称；删除、解绑、付费升级前必须再次征得用户同意。

### 上线核验（必须真实执行）

```powershell
curl.exe -s https://<你的域名>/api/health          # 200，ok:true，service:"multiagent-mobile"
curl.exe -s -o NUL -w "%{http_code}" https://<你的域名>/api/state   # 未登录应为 401
curl.exe -s -o NUL -w "%{http_code}" https://<你的域名>/manifest.webmanifest   # 200
curl.exe -s -o NUL -w "%{http_code}" https://<你的域名>/sw.js                  # 200，含 multiagent-mobile-v70
```

（若你修改了前端构建或 SW 版本号，以实际构建结果为准。）

---

## 第六步：Computer Use 与 CUA Driver

先检查你当前是否已有浏览器/桌面自动化能力（例如 Chrome DevTools MCP、Playwright、computer-use MCP、cua-driver 等）。**有就直接用**，由你操作 Cloudflare 控制台、R2 开通入口、域名/DNS 后台，减少用户手工点击。

如果没有，先征得用户同意后安装 **CUA Driver**（开源，trycua/cua）：

- 官网：<https://cua.ai/cua-driver>
- 快速上手：<https://cua.ai/docs/cua-driver/quickstart>
- GitHub 源码：<https://github.com/trycua/cua/tree/main/libs/cua-driver>
- Windows 安装：`irm https://cua.ai/driver/install.ps1 | iex`
- macOS / Linux 安装：`/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"`
- 连接当前 Agent：优先 `cua-driver connect --client <claude|codex|cursor|droid>`；若当前客户端不在其中，运行 `cua-driver mcp-config --client <你的客户端>` 获取配置（支持列表以 `cua-driver mcp-config --help` 为准），或按通用 MCP stdio 方式配置 `cua-driver mcp`。
- 如果安装/配置后当前会话还看不到 MCP 工具，请用户重启或重载当前 Agent 会话，再继续。

使用 Computer Use 的边界：

- 只操作**用户本人账号**中与本项目有关的资源；需要登录、2FA、付款、同意服务条款时暂停，让用户亲自操作。
- 付费操作（买域名、激活 R2/绑定付款方式、升级 Workers 套餐等）必须先得到用户明确同意。
- 不查看、修改、删除其他项目/Worker/域名/DNS；不绕过验证码、权限或二次确认。
- 每次操作后用 CLI/API/curl 回读真实状态（而不是只看界面动画）。如果用户拒绝安装 CUA Driver 或安装失败，就把控制台手动步骤精炼列给用户，用户完成后继续用命令验收。

---

## 第七步：桌面桥连线上并配对手机

1. 编辑 `bridge/.env`（未追踪），至少设置：
   ```dotenv
   CLOUD_WS_URL=wss://<你的域名>/api/bridge/ws
   BRIDGE_TOKEN=<与 Worker Secret 相同的 BRIDGE_TOKEN>
   BRIDGE_HEALTH_PORT=4320
   CODEX_WS_URL=ws://127.0.0.1:14567
   # 可选：HOST_NAME=My-PC
   # 可选：MULTIAGENT_PROJECTS_ROOT=C:\Users\you\Agent\Projects
   # 可选：MULTIAGENT_EXTRA_READ_ROOTS=D:\MyExtraFolder（文件预览额外信任目录，用系统路径分隔符分隔）
   ```
   `BRIDGE_TOKEN` 必须与 `.dev.vars` 中一致；不要在回复里展示它的值。
2. 确认桌面端（至少用户选择启用的那些）正在运行，然后启动后台桥：
   ```powershell
   npm run bridge:up
   npm run bridge:status
   ```
   健康检查 `http://127.0.0.1:4320/health` 应显示 `ok: true` 且 `cloudConnected: true`。若健康检查失败，先看 `npm run bridge:logs`。
3. 生成手机配对信息：
   ```powershell
   npm run pair -- --url https://<你的域名>
   ```
   把输出的**配对链接**和 `.dev.vars` 里的 **APP_PASSCODE**（手动登录口令）一起交给用户。配对链接等同于 365 天登录凭据，提醒用户不要外传；泄露后执行 `npm run set-passcode`、重新 `npx wrangler secret bulk .dev.vars --name multiagent-mobile` 并用新链接重新配对（这会使全部旧登录失效）。

---

## 第八步：真实验收后再交付

本公开仓库不带自动化测试夹具；以下真实验收必须实际执行，不能用“构建通过”代替：

1. 未登录访问 `/api/state` 返回 401；`/api/health` 200；manifest 与 `sw.js` 正常；`/__media_cache/v2/x` 返回 404；`/` 响应头包含 `Strict-Transport-Security`。
2. 用手机或 390×844 移动视口打开配对链接：应自动登录并进入首页，显示桌面主机在线胶囊与真实会话列表（至少用户启用且本机可用的 Agent）。
3. 点开一个真实会话：能看到完整历史/步骤；返回首页不丢滚动位置。只读检查不会写入数据。
4. 若用户已明确同意写入测试：在专用测试会话或用户指定的项目里发送一条消息，确认桌面端同一会话收到并执行、回复与步骤回到手机；不要把“只读到列表”说成“发送已验收”。
5. PWA 检查：用 HTTPS 地址打开；iPhone Safari「添加到主屏幕」或 Android Chrome「安装应用」；确认 manifest 图标、独立窗口显示正常。若用户需要长期后台运行，再询问是否设置桌面桥/Codex app-server/桌面端开机自启。
6. 交付信息应包含：
   - 已上线的 HTTPS 地址与配对链接、手动登录口令（私密交付）
   - 已启用的 Agent / 未启用或不可用的 Agent 及真实原因
   - Cloudflare Worker 名、是否绑定自定义域名、是否启用 R2
   - 已执行的验证与真实结果；尚未验证或受限的部分
   - 用户电脑上后续如何启动/重启：桌面端、`codex app-server`（若用 Codex）、`npm run bridge:up / bridge:status / bridge:logs`、`npm run pair -- --url ...`

---

## 绝对红线

- 不要重写前端页面、组件、样式或交互；不要绕过 `AGENTS.md` 和 `docs/UX-BASELINES.md`。
- 不要把 `.dev.vars`、`bridge/.env`、真实口令/Token 写进仓库、日志、Issue、截图或聊天回复。
- 不要把自己或用户的真实会话原文、真实项目/课程文件名、账号/工作区 UUID、会话 ID、个人目录写进公开仓库；如确需示例，只用明显虚构的占位数据。
- 不要跳过失败的检查来宣称成功；不要把 dry-run / mock 通过等同于真实云端或真实桌面端链路通过。
- 不要替用户注册账号、接受付费条款、付款或修改与项目无关的云端资源。
- 不要伪造 Agent 可用性，也不要静默降级后宣称完整可用；限制要如实告诉用户。
- 只在 Windows 11 上做过完整验收；若在别的系统上工作，先说明并逐项验证适配，不要照搬“已验证”的结论。
