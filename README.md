# MultiAgent Mobile

把**电脑桌面端**的 Antigravity、Claude Code Desktop (3p)、Codex Desktop 会话搬到手机上的 PWA：首页聚合三端真实会话，点进去看完整历史与执行步骤，新建会话、续发消息、切换模型、看实时状态与文件产物。手机操作的是桌面端正在使用的同一批会话，不是另起一套隔离的 CLI。

这个仓库是**可直接部署的公开安装版**：完整的前端 PWA 壳子、共享协议、三端桌面桥、Cloudflare Worker 后端、部署脚本与文档都在这里。个人域名、密钥、真实会话、内部验收记录、开发测试夹具和个人文件已经全部移除；前端页面、样式与交互保持原样，你的 Agent 只需要配置**你自己的电脑、桌面端和云端账号**。

**最核心的复用资产是已经设计完成的前端界面与视觉资产**：整体页面、多端布局、Agent 品牌 Logo、应用/PWA 图标、53 个厂商模型 Logo、19 类文件类型纯 SVG 符号都在 `web/` 里直接可用。先看下方预览，完整资产地图与复用规范见 [`docs/SHOWCASE.md`](docs/SHOWCASE.md)。

---

## 🚀 最快用法：把仓库链接发给你的 Agent

复制下面这段发给你的 Agent（Claude Code、Codex、Antigravity 或其他能读写文件、运行命令的 Agent）：

```text
请帮我部署这个项目：https://github.com/Adieuuuuuu/multiagent-mobile

先完整阅读仓库里的 README.md、AGENT_PROMPT.md、AGENTS.md 和 docs/ 下的文档，然后按指引在不重写前端壳子的前提下，把它安装到这台电脑并部署上线。需要我做的选择或登录请集中一次问我；有 Computer Use / 浏览器自动化工具就直接用，没有的话按文档征得我同意后帮我安装 CUA Driver。能用命令或电脑操作完成的部分请直接做，最后做完整验收，把手机访问方式、配对链接和登录口令交给我。
```

Agent 读完仓库后按 [`AGENT_PROMPT.md`](AGENT_PROMPT.md) 执行：先核对本机环境与三端桌面端，再一次性问清你的选择（是否用自己的域名、是否启用 R2 等），然后安装、部署、配对并做真实链路验收。下面这些内容它也会自己读，你不需要手工配置。

---

## 前端设计资产（核心复用内容）

<p>
  <img src="docs/showcase/home-light.png" width="250" alt="手机首页 · 浅色" />
  <img src="docs/showcase/chat-light.png" width="250" alt="手机对话页 · 文件卡片" />
  <img src="docs/showcase/wide-two-pane-dark.png" width="500" alt="宽屏双栏 · 深色" />
</p>

- **页面与多端布局**：手机单栏首页 / 对话 / 新建会话、iPad 竖屏宽版、iPad 横屏/宽屏桌面双栏（可拖拽侧栏 + 对话区）；全部在同一套 `web/` 代码中。
- **图标与 Logo**：`web/public/icons/`（应用 192/512、maskable、apple-touch、favicon、三端 Agent 品牌图标）；`web/src/assets/providers/*.svg`（53 个模型厂商 Logo，本地打包零 CDN）；`web/src/components/BrandIcons.tsx`（`AppLogo`、`AgentLogo`、`ModelLogo`、`FileTypeIcon` 与全部线性 UI 图标）。
- **文件类型符号**：19 类彩色纯 SVG（PDF / Word / Excel / PPT / Markdown / JS / TS / React / Python / JSON / 配置 / 数据库 / 脚本 / 图片 / 音视频 / 压缩包等），不套灰色外框，直接用于已发送文件卡片、输入框待发送 chip、排队消息与文件查看器。
- **设计规范**：黑白单色 UI + 系统字体栈 + 零外部资源 + 完整深浅色主题；详见 [`docs/SHOWCASE.md`](docs/SHOWCASE.md) 与 [`docs/UX-BASELINES.md`](docs/UX-BASELINES.md)。**部署时不要重写前端壳子**；后端与云端账号配置交给执行部署的 Agent 用命令 / Computer Use 完成。

---

## 它能做什么

- **统一首页**：按 Today / Yesterday / 日期分组，显示 Agent 品牌图标、标题、摘要、项目与运行状态；支持搜索、筛选、置顶、项目折叠、深浅色主题，宽屏/iPad 自动切换双栏布局。
- **三端真实桌面会话**：
  - **Antigravity Desktop**：连接本机 language server，读取真实会话、项目、模型、额度并续发消息。
  - **Codex Desktop**：连接本机 `codex app-server`，结合 `~/.codex` 会话数据读取历史、项目、模型与 Reasoning Effort，支持续发、插队、审批与后台任务展示。
  - **Claude Code Desktop (3p)**：读取 `%LOCALAPPDATA%\Claude-3p` 会话记录与 `~/.claude/projects` transcript，通过桌面端内置 `claude.exe` 收发并流式回传。
- **对话体验**：完整历史（超长会话分页加载）、可展开步骤/工具调用/文件改动、实时思考与工具活动、任务清单、排队消息（编辑/拖拽/预览）、Subagent 与 Background Task、会话中提问与审批卡片、收尾选择窗。
- **文件与多媒体**：图片/视频/PDF/Office/Excel 预览与全屏文件查看器，手机上传图片和任意文件到电脑，大文件下载可走可选的 R2 通道。
- **预览提速**：Cloudflare 边缘缓存 + WebP 缩略图/原图 + 桌面桥常驻 Python/PyMuPDF worker；前端按视口最多 4 并发加载缩略图，打开大图或文件预览时暂停后台队列并优先当前内容；Word/PPT/PDF 页面按真实比例预排版，避免 iPad Safari 上一次拉完整份文档。
- **上传文件卡片与大图手势**：用户气泡顶部以 66px 高卡片展示已上传文件（纯 SVG 文件类型图标、两行文件名/大小、`1/N` 数量角标，自动隐藏本机路径提示词，待发送区同样使用文件类型图标与角标）；大图预览单击不误关，支持双击按点击点 1x ↔ 2.5x 缩放、双指捏合 1x–5x 连续缩放与平移、放大后拖动、未放大横滑切图。
- **多电脑切换（Devices）**：在首页/会话顶部打开 `Devices` → `Connect a Computer...`，输入另一台同站点 MultiAgent 实例的网址与登录口令即可保存并切换；切换后同一个 PWA 壳子直接读写那台电脑的 Worker（会话、新建、发送、图片、上传），不换 App、不跳网页；再次打开 Devices 可切回本地电脑或移除设备。跨设备访问通过精确 Origin 白名单 `DEVICE_ALLOWED_ORIGINS`（CORS + CSRF + WebSocket）放行，不使用通配符。
- **Side Question 附件**：不打断主回合的会话中提问支持图片/视频/文件附件（`+` 选择、剪贴板粘贴图片、真实上传进度、横向预览条与文件卡片；点击图片进大图灯箱、文件进全屏预览），三端适配器按各自真实能力处理并保持主会话不被污染的隔离语义。
- **安全加固**：受保护接口任意 401 立即清空本地状态并回到登录页；旧 WebSocket 会话在 `SESSION_SECRET` 轮换后也会被踢回登录；登录失败采用 Durable Object 持久化限流（单 IP 15 分钟 8 次 + 全局阈值）、登录体 4 KB 上限；HSTS、同源 Origin CSRF 校验、密钥派生媒体缓存命名空间、敏感目录浏览拦截。
- **PWA**：黑白单色 UI、系统字体栈、零外部 CDN、离线只读快照、桌面桥离线提示、匹配系统深浅色。

---

## 先看清边界（避免“一键”预期落空）

1. **已验证平台是 Windows 11**：三端适配器包含 `%LOCALAPPDATA%`、`claude.exe`、Windows PowerShell、Office COM 等实现。macOS / Linux 理论上可改，但需要你的 Agent 先实测并适配路径/进程；不属于开箱即用。
2. **后端目前只支持 Cloudflare Workers**（Static Assets + Durable Objects，+ 可选 R2）。没有阿里云 / 腾讯云 / VPS 版本；换云需要重写 `worker/` 后端，不是改配置就能完成。部署方案的选择是：本地试用 / Cloudflare `*.workers.dev` 默认域名 / Cloudflare + 你自己的域名；R2 可选（不开启时大文件下载与快速上传受限）。
3. **Claude 适配器针对的是 Claude Code Desktop 3p（第三方模型部署版）** 的数据布局，标准版 Claude Desktop 的目录或会话格式可能不同。你的 Agent 必须先 `npm run smoke:adapters` 实测；不支持就如实标注，不伪造可用。
4. **“无项目”文件夹默认根目录** 是 `~/Agent/Projects`（可用 `MULTIAGENT_PROJECTS_ROOT` 改）。旧版某个 `无项目` 真实文件夹会被隐藏；新建 Claude 会话不选项目时落 Claude 自带 scratch 工作区。
5. **手机端新建的 Claude 会话** 可能需要在电脑上重启 Claude Desktop 才会出现在桌面侧栏；手机端可以立刻收发。
6. **Codex 单写者锁**：如果桌面端 Codex 或 CLI 正持有该会话，手机端只能只读查看，不能续发；这是 Codex 本身的跨进程锁行为。
7. **密钥与个人数据不会提交**：`.dev.vars`、`bridge/.env` 已在 `.gitignore` 中。请只在自己的电脑/账号上生成和保存。
8. **公开仓库不含开发测试夹具**：部署验收以 `npm run check`、`npm run build`、Wrangler dry-run、`npm run smoke:adapters`、线上健康检查与手机真实链路为准，不依赖单元测试/E2E 用例。

---

## 系统结构

```text
手机 PWA（React + TypeScript + Vite，web/）
   │  HTTPS REST + 同源 WSS，HttpOnly 会话 Cookie / 一键配对链接
   ▼
Cloudflare Worker + Durable Object（worker/）
   │  静态资源、鉴权、WebSocket Hibernation、离线快照、RPC 转发、可选 R2 文件中转
   ▲  出站 WSS（Authorization: Bearer <BRIDGE_TOKEN>）
   │
电脑桌面桥（bridge/，Node.js 后台进程，只出站、不开放入站端口）
   ├── AntigravityAdapter ──► 本机 Antigravity language server（~/.gemini/antigravity）
   ├── CodexAdapter       ──► 本机 codex app-server（默认 ws://127.0.0.1:14567）+ ~/.codex
   └── ClaudeAdapter      ──► %LOCALAPPDATA%\Claude-3p + ~/.claude/projects + claude.exe
```

更详细的安全模型与三端接口说明见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 与 [`docs/ADAPTERS.md`](docs/ADAPTERS.md)。

---

## 仓库结构

```text
README.md               本文件
AGENT_PROMPT.md         给 Agent 的完整执行提示词与验收清单
AGENTS.md               Agent 在本仓库工作时的工程 / 设计 / 安全红线
LICENSE                 MIT License
docs/
  SETUP.md              从零安装、三端对接与本地验证
  DEPLOYMENT.md         Cloudflare 部署、域名、R2、Computer Use / CUA Driver
  ADAPTERS.md           三端真实数据源、接口、配置项、能力与已知边界
  ARCHITECTURE.md       架构与安全设计
  SHOWCASE.md           前端设计资产总览：页面截图、多端布局、Logo/图标/文件符号地图
  UX-BASELINES.md       前端体验与性能红线（不要改坏）
shared/                 前后端共享协议与格式化逻辑
web/                    React + Vite 手机 PWA（页面/组件/样式/图标/文件符号/厂商 Logo；核心复用资产）
worker/                 Cloudflare Worker、Durable Object、鉴权
bridge/                 Node.js 桌面桥与三端适配器
scripts/                配对、改密、桥控制、只读冒烟
wrangler.jsonc          Worker 配置（Worker 名 multiagent-mobile，不写 routes）
```

---

## 最短手动流程（Agent 会替你完成）

```powershell
npm ci
npm run set-passcode          # 生成 .dev.vars 与 bridge/.env 的随机口令/密钥（不会提交）
npm run check
npm run build
npx wrangler deploy --dry-run --outdir .wrangler/dry-run   # 不需要登录，校验 Worker 配置与打包

# 部署到 Cloudflare（详见 docs/DEPLOYMENT.md）
npx wrangler login
npx wrangler r2 bucket create multiagent-mobile-uploads   # 可选，但推荐
npx wrangler deploy
npx wrangler secret bulk .dev.vars --name multiagent-mobile

# 让桌面桥连到线上，再生成手机配对链接
# 编辑 bridge/.env：CLOUD_WS_URL=wss://<你的域名>/api/bridge/ws
npm run smoke:adapters        # 只读检查三端桌面端是否被识别
npm run bridge:up
npm run pair -- --url https://<你的域名>
```

本地试用把 `CLOUD_WS_URL` / `--url` 换成 `ws://127.0.0.1:8797/api/bridge/ws` 与 `http://127.0.0.1:8797` 即可。

---

## 关于 Computer Use 与 CUA Driver

部署 Cloudflare、开通 R2、绑定自定义域名或在域名注册商改 DNS 时，如果你当前的 Agent 已有 Computer Use / 浏览器自动化工具，直接让它操作界面；**没有的话可以让它安装 CUA Driver**（开源，trycua/cua）：

- 官网与安装说明：<https://cua.ai/cua-driver>
- 快速上手：<https://cua.ai/docs/cua-driver/quickstart>
- GitHub 源码：<https://github.com/trycua/cua/tree/main/libs/cua-driver>
- 安装（Windows）：`irm https://cua.ai/driver/install.ps1 | iex`
- 安装（macOS / Linux）：`/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"`
- 连接当前 Agent：`cua-driver connect --client <claude|codex|cursor|droid>`，或 `cua-driver mcp-config --client <你的客户端>` 生成 MCP 配置

账号登录、双重验证、付款和域名购买必须由你本人完成；Agent 只操作本项目自己的资源，不能改你账号里的其他 Worker、域名或 DNS 记录。详见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

---

## 文档

| 文档 | 内容 |
|---|---|
| [`AGENT_PROMPT.md`](AGENT_PROMPT.md) | 直接交给 Agent 的完整执行指令（含提问清单、部署步骤、CUA Driver 与验收） |
| [`AGENTS.md`](AGENTS.md) | Agent 修改本仓库时必须遵守的产品、前端、三端与安全约束 |
| [`docs/SETUP.md`](docs/SETUP.md) | 安装前提、三端桌面端准备、本地运行、配置项与排障 |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | 部署方案选择、Cloudflare 步骤、R2、域名、Computer Use 边界与上线核验 |
| [`docs/ADAPTERS.md`](docs/ADAPTERS.md) | 三端数据位置、接口、环境变量、支持能力与降级方式 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 通信链路、鉴权、参数边界、PWA 规则 |
| [`docs/SHOWCASE.md`](docs/SHOWCASE.md) | 前端设计资产总览：页面/多端布局截图、Logo、PWA 图标、厂商与文件类型 SVG 地图 |
| [`docs/UX-BASELINES.md`](docs/UX-BASELINES.md) | 刷新、首屏、会话、交互与三端统一的防回退红线 |

---

## 安全提醒

- `?pair=<token>` 配对链接等同于 365 天登录凭据，别发到公开群或截图里；泄露后执行 `npm run set-passcode`（会轮换会话密钥并重新生成口令）并重新部署 Worker Secrets、重新配对，所有旧登录、旧配对链接与旧 WebSocket 会话立即失效，已打开页面会在下一次请求/重连时自动登出。
- 登录限流同时覆盖单 IP 与全局失败次数（持久化在 Durable Object Storage），部署后无需额外配置；`web/public/_headers` 已带 HSTS 与安全响应头。
- 不要把 `.dev.vars`、`bridge/.env` 或其中的密钥贴进对话、Issue、日志或仓库。
- 桌面桥只通过出站 WSS 连接云端；不要把它暴露到公网端口。
- 如自行修改本仓库，请只使用虚拟示例数据，不要把真实会话、真实项目文件名、账号 ID 或个人目录写进代码或文档。

## License

代码采用 [MIT License](LICENSE)。应用内出现的第三方 Agent / 模型厂商名称与 Logo 归各自所有者，不随 MIT 许可授权。
