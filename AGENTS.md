# MultiAgent Mobile — 工程与协作规范（公开版）

本文件是 Agent 在这个仓库里工作时的硬约束。开始改动前先读 `README.md`、`docs/UX-BASELINES.md` 与 `docs/ADAPTERS.md`。

## 1. 产品定位与复用边界

- 形态：全栈 Web App + PWA。手机端是**电脑桌面端 Agent 的遥控器 / 镜像**，读写桌面端正在使用的同一批真实会话，不是另起 CLI 会话，不做多用户 SaaS。
- 对接的桌面端：Antigravity Desktop、Codex Desktop（+ 本机 `codex app-server`）、Claude Code Desktop (3p)。
- **前端壳子已经完成并调优，默认不要重写**：安装/部署任务只做配置、后端、桌面端适配和必要的小范围兼容修复。保持现有组件、类名、tokens、颜色、布局、动效与交互；新增界面必须复用现有风格与组件。
- 不在共享组件/共享协议里写死某一个 Agent 的特例；Agent 差异由 `bridge/src/adapters/*.ts` 归一化到 `shared/protocol.ts`。
- **前端设计资产是公开仓库的核心复用内容**：`web/` 中的页面、多端布局、Agent/PWA Logo、模型厂商 Logo、文件类型 SVG 与组件样式应原样保留；部署配置不得重绘或替换它们（详见 `docs/SHOWCASE.md`）。
- **公开仓库只保留部署与运行所需内容**：不放开发测试夹具、真实会话/真实项目文件名、个人目录或个人账号标识。文档配图只允许使用明显虚构的演示数据（如 `docs/showcase/` 的合成截图）。

## 2. 视觉与 PWA 红线

- **黑白/单色 UI**：除厂商/模型 Logo 保留彩色外，按钮、图标、文字、状态标签只用黑/白/中性灰。仅允许的语义色：可点击链接蓝（`--link`）、diff 增删红绿（`--diff-add` / `--diff-del`）、危险/错误红色与必要状态语义色（`--danger` / `--warn` / `--ok`）。
- **SVG/图标直接展示**，不要在外面再套灰色圆角框、胶囊底或卡片底。
- **只用系统字体栈与本地资源**：禁止 `fonts.googleapis.com` 等境外阻塞外链、外部 CDN。
- 移动端：`viewport-fit=cover`、`env(safe-area-inset-*)`、软键盘避让（`interactive-widget=resizes-content` + 可见视口处理）、点击区 ≥ 40px、长文本/代码块可换行滚动、返回栈与草稿/滚动位置保留。
- PWA 规范：
  - `web/public/manifest.webmanifest` 含显式 `id`、`start_url`、`scope`、`display: standalone`、`background_color`、`theme_color`，`any` 与 `maskable` 拆分 192/512 PNG 图标，另有 PNG favicon 与 `apple-touch-icon`。
  - `web/public/sw.js` 在 `DOMContentLoaded` 立即注册；**永不缓存 `/api/*`**；导航网络优先、离线回退应用壳；静态资源可缓存但新版本必须可更新（改前端后更新 `CACHE_NAME` 版本号）。
  - 启动闪屏由 Android WebAPK 按 manifest 自动合成；图标已随 `web/public/icons/` 提供。

## 3. 三端统一与数据口径

- 凡三端共有的能力（会话列表/详情、新建、发送、模型/项目、步骤、任务清单、插队、提问/审批、文件等）必须 Antigravity / Claude / Codex 三端同时核对；某端确实做不到时在该端明确标注降级方式并写入 `docs/ADAPTERS.md`，不得伪造成功，也不得因此放弃另外两端。
- **禁止用文件 `mtime` 作为会话 `updatedAt` 或排序依据**：取最后一条真实对话记录时间；列表与详情、标题规则保持同源一致。
- 用户的主动取消（`[Request interrupted by user]`）不是异常中断，不触发中断提示或自动续跑。
- 虚拟「无项目」：三端显示名统一为「无项目」、`path` 为空；前端用共享 `isNoProjectOption()` 识别并置顶；默认选中仍走真实 `recentProjectId` / 首个真实项目，不默认选虚拟项。
- 各端真实数据源、接口、环境变量与已知边界以 `docs/ADAPTERS.md` 为准；不要凭猜测改协议，先只读实测（`npm run smoke:adapters`）。

## 4. 缓存 vs 最新状态

- 首页可先展示本地/云端快照减少等待；但进入会话、运行态、未读、标题、发送/新建/回答后的状态必须以最新为准，不能用旧缓存覆盖新状态。
- 进入/切换会话首次加载只转一次加载圈并直接显示最新详情；同一会话已加载后的刷新/重连才原地静默替换，保留输入框与草稿。
- 动作后先乐观更新本地，并用 `reconcileIncomingDetail` / `reconcileSnapshotWithOptimisticRunning` 对账；动作前的旧 `idle` / `waiting` 快照不得把本地 `running` 覆盖回旧状态。
- 手机点击会话/胶囊先本地清未读，并在 25s 内抑制旧快照写回；桌面端重新标未读时权威 `unread: true` 立即生效。
- 离线/断桥时仅只读云端的最近缓存快照并明示离线；恢复在线后立即刷新覆盖。

## 5. 安全与隐私

- **多电脑切换（Devices）**：`DevicesSheet` 的 `Connect a Computer` 只接受同一主域名下的 HTTPS 子域（`web/src/devices.ts` 的 `isSameSiteDeviceUrl`），口令只用于跨源登录换取目标实例 Cookie、不写入 localStorage；删除已保存电脑必须 `Edit → Remove` + 二次确认，禁止行内直接删除控件；Worker 端跨源放行必须走精确 `DEVICE_ALLOWED_ORIGINS` 白名单（CORS 预检 + CSRF + `/api/ws` + `Vary: Origin`），严禁通配符 `*` 或任意 Origin。公开仓库不得写入真实实例域名/白名单值。

- 手机端与云端：口令登录换 `HttpOnly; Secure; SameSite=Lax` 会话 Cookie（365 天）；Durable Object 持久化登录限流（单 IP + 全局）；任意受保护接口 401 或 WS 会话失效立即自动登出回到登录页；非 bridge 的写请求强制同源 Origin 校验；`_headers` 带 HSTS；`/__media_cache/*` 对外 404 且缓存键带密钥派生命名空间；`npm run set-passcode` 轮换 `SESSION_SECRET` 使所有旧登录、旧配对链接与旧 WS 会话失效。
- 桥与云端：独立高熵 `BRIDGE_TOKEN`，只保存在未追踪的 `.dev.vars`、Worker Secrets 与 `bridge/.env`。
- 所有发送/新建/文件接口校验归属与参数白名单；不提供任意 shell 执行接口；日志不打印消息正文、完整 token、Cookie、口令或 API Key。
- 不提交 `.dev.vars`、`bridge/.env`、`dist/`、`.wrangler/`、`Upload Files/`、运行日志与个人目录路径。
- 文件预览额外信任目录通过 `MULTIAGENT_EXTRA_READ_ROOTS` 或可信 `projectPath` 配置，不要写死个人磁盘路径；文件夹浏览/新建必须保留对系统目录与凭据目录（`folders.ts` 的 `isBlockedFolderPath`）的拦截。
- 仅操作本项目自己的 Cloudflare Worker/域名/R2；不触碰用户同账号其他资源。

## 6. 验证与交付

- 每次改动后必须通过：`npm run check && npm run build`；改动 Worker 配置/绑定后加 `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`。
- 涉及三端真实数据时跑只读 `npm run smoke:adapters`；涉及界面/交互热路径时用真实浏览器（桌面/移动视口）或手机对照 `docs/UX-BASELINES.md` 检查刷新、首屏与实时状态是否退化。
- 公开仓库不包含单元测试/E2E 用例；不要从私人会话、私人项目或测试夹具复制真实数据来“补测试”。如确需自测，用临时目录和虚构数据，且不要把测试结果/夹具提交进仓库。
- 真实写入测试（发送消息、新建会话、回答提问）会修改用户桌面端真实数据，必须先征得用户同意；不要用 dry-run 或 mock 全绿替代真实链路验收，也不要把“能读到”说成“能发消息”。
- 交付说明写清：已核实事实、改动范围、验证证据、未验证部分与剩余风险。
- 部署：`npm run build && npx wrangler deploy`；Secrets 用 `npx wrangler secret bulk .dev.vars --name <wrangler.jsonc 中的 name>`。`wrangler.jsonc` 省略 `routes`，自定义域名在 Cloudflare 控制台绑定。部署后无代理直连核验真实域名。
