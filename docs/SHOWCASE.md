# 前端设计资产与界面总览（可直接复用）

> **这是公开仓库最核心、最值得复用的部分。** 前端页面、组件、样式、图标、文件类型符号、品牌 Logo 与 PWA 资产都已经完成并调好；如果你的目标是把这套产品装起来给自己的电脑用，**请直接复用 `web/` 下的完整前端壳子，不要用 AI 重新生成界面**。
>
> 后端（Cloudflare Worker / Durable Object / R2 / 域名）和本机三端适配器属于**每个人自己的环境配置**：让执行部署的 Agent 读本仓库文档后，在你的电脑、你的域名和你的 Cloudflare 账号上用命令与 Computer Use 完成即可（见 [`AGENT_PROMPT.md`](../AGENT_PROMPT.md)、[`DEPLOYMENT.md`](DEPLOYMENT.md)）。

本页所有截图均由公开版当前构建 + 纯虚构演示数据（`Demo-PC`、示例项目与示例文件）在本机截取，不包含任何真实用户数据。

---

## 1. 页面整体

### 1.1 手机首页（390×844）· 浅色 / 深色

纯白与深色双主题，顶部是主机在线胶囊 + 使用量 / 筛选 / 设置入口，下方是 Agent 筛选胶囊（Antigravity / Claude / Codex 品牌 Logo 小面积识别），按 `Pinned`、`今天`、`昨天` 与更早日期分组，底部是悬浮的 `New conversation` 与搜索按钮。

| 浅色 | 深色 |
|---|---|
| ![Home light](showcase/home-light.png) | ![Home dark](showcase/home-dark.png) |

### 1.2 手机对话页（390×844）· 浅色 / 深色

对话页展示桌面端同一会话的真实历史：用户气泡顶部是上传文件卡片（约 `66px` 高、纯 SVG 文件类型图标、文件名/大小、`1/N` 数量角标，自动隐藏本机路径提示词），助手回复支持 Markdown、代码块、`Worked for` 折叠步骤与耗时；底部固定悬浮输入框只展示当前 Agent 图标、真实模型/Effort 选择、权限、上下文进度环与发送/停止按钮。

| 浅色 | 深色 |
|---|---|
| ![Chat light](showcase/chat-light.png) | ![Chat dark](showcase/chat-dark.png) |

### 1.3 新建会话（New conversation）

入口只在新建会话时选择 Agent；卡片展示三个 Agent 品牌 Logo，默认项目、模型、Effort、权限跟随桌面端真实能力。问候语可在 `web/src/components/NewChatView.tsx` 的 `getGreeting()` 一处修改。

![New conversation](showcase/new-chat-light.png)

相关组件：`web/src/components/DevicesSheet.tsx`（Devices 弹层：当前主机在线状态、Desktop Agents、Computers 分组列表（整行点击切换、无行内箭头/删除、Edit → Remove + 二次确认）、独立 `Connect a Computer` 子页（返回先回 Devices 层）与连接中矩阵动画）；`web/src/components/SideQuestionSheet.tsx`（不打断主回合的侧边提问，支持图片/视频/文件附件、剪贴板粘贴与分层 `BottomSheet`，复用相同的文件卡片、`FileTypeIcon`、大图灯箱与文件预览）。

---

## 2. 多端布局

同一套前端代码适配手机、iPad 与宽屏桌面：

| 设备 / 视口 | 布局 | 截图 |
|---|---|---|
| 手机（390×844） | 单栏：首页 → 对话页，底部悬浮输入框，弹层使用 `BottomSheet` | 见上方 `home-*` / `chat-*` |
| iPad 竖屏（970×1390） | 单栏宽版（保持与手机一致的信息层级，留白随视口扩展） | `showcase/ipad-portrait-home.png` |
| iPad 横屏 / 宽屏桌面（1390×970） | 双栏：左侧可拖拽调宽的会话侧栏 + 右侧对话区，左侧选中态与右侧内容同步 | `showcase/wide-two-pane-dark.png` |

![Wide two-pane dark](showcase/wide-two-pane-dark.png)

相关实现：`web/src/components/WideLayout.tsx`、`web/src/hooks/useWideLayout.ts`、`useSidebarFilterPills.ts`、`web/src/pwa-viewport.ts`、`web/index.html`（独立 PWA 视口与 iPad 顶部避模糊处理）。

---

## 3. 图标、文件符号与 Logo 资产

### 3.1 应用 Logo 与 PWA 图标（`web/public/icons/`）

| 资产 | 文件 | 用途 |
|---|---|---|
| 应用图标 192 / 512 | `icon-192.png` / `icon-512.png` | `manifest.webmanifest` 的 `any` 图标、桌面/通知 |
| Maskable 192 / 512 | `icon-maskable-192.png` / `icon-maskable-512.png` | Android 自适应图标与启动闪屏安全区 |
| Apple Touch Icon | `apple-touch-icon.png` | iOS / iPadOS 添加到主屏幕 |
| Favicon 16 / 32 | `favicon-16.png` / `favicon-32.png` | 浏览器标签页 |
| 登录页 / 内联 Logo | `web/src/components/BrandIcons.tsx` 的 `AppLogo`（直接复用 `/icons/icon-192.png`） | 登录页与品牌展示 |

<img src="../web/public/icons/icon-192.png" width="72" alt="App icon 192" /> <img src="../web/public/icons/icon-maskable-192.png" width="72" alt="App maskable icon" />

### 3.2 三个 Agent 品牌 Logo（`web/public/icons/agents/`）

| Agent | 文件 | 说明 |
|---|---|---|
| Antigravity | `antigravity.png` | 首页筛选胶囊、会话行、新建会话卡片、输入框模型按钮 |
| Claude Code | `claude-code.png` | 同上；Claude 暖橙品牌色仅在 Logo 小面积出现 |
| Codex | `codex.png` | 纯黑标记；深色/反色背景通过 CSS `filter` 处理（见 `web/src/styles/app.css` 的 `.agent-brand-codex` 与 `.filter-pill.active` 规则） |

<img src="../web/public/icons/agents/antigravity.png" width="28" alt="Antigravity" /> <img src="../web/public/icons/agents/claude-code.png" width="28" alt="Claude Code" /> <img src="../web/public/icons/agents/codex.png" width="28" alt="Codex" />

### 3.3 模型 / 厂商 Logo（`web/src/assets/providers/*.svg`）

- 共 53 个本地打包的厂商 SVG（Claude / Anthropic、OpenAI、Gemini / Google、DeepSeek、Qwen、Kimi、Doubao、GLM、Grok、Mistral、Llama、Copilot、OpenRouter、Ollama 等），**零外部 CDN**。
- 映射与内联渲染在 `web/src/provider-icons.ts`（`resolveProviderIconSlug` / `renderProviderIconSvg`），组件入口是 `BrandIcons.tsx` 的 `ModelLogo`；支持 `anthropic → claude`、`google → gemini` 等语义别名，并会为内联 SVG 的渐变/裁剪 `id` 加作用域前缀避免冲突。
- 在首页筛选、新建会话与对话输入框的模型选择器中显示；未知厂商回退到对应 Agent Logo。

### 3.4 文件类型符号（`FileTypeIcon` / `resolveFileIconMeta`）

位置：`web/src/components/BrandIcons.tsx`（约 800 行起）。全部是 **24×24 彩色纯 SVG**，无外层灰色圆角框 / 胶囊底，靠图形与颜色一眼区分文件类型；用户气泡文件卡片、输入框待发送 chip、排队消息预览/编辑、文件查看器都会复用。

支持的类型（`FileIconKind`）：

| 类别 | 图标 kind | 覆盖扩展名（不区分大小写） |
|---|---|---|
| Markdown | `md` | `.md` `.markdown` `.mdx`（蓝色 M↓ 符号） |
| PDF | `pdf` | `.pdf`（红色 PDF 折角 + 缎带） |
| Office 文档 | `doc` | `.doc` `.docx` `.wps` `.rtf` |
| Office 表格 | `xls` | `.xls` `.xlsx` `.xlsm` `.et` `.csv` `.tsv` |
| Office 演示 | `ppt` | `.ppt` `.pptx` `.potx` `.ppsx` `.dps` |
| 网页 / 样式 | `html` `css` | `.html` `.htm` `.xml` / `.css` `.scss` `.less` |
| 脚本 / 代码 | `js` `ts` `react` `py` | `.js/.mjs/.cjs`、`.ts/.mts/.cts`、`.tsx/.jsx`、`.py/.pyw/.ipynb` |
| 数据 / 配置 | `json` `config` `db` | `.json/.jsonc/.jsonl`、`.toml/.yaml/.yml/.ini/.conf`、`.sqlite/.sqlite3/.db/.sql` |
| 终端脚本 | `sh` | `.sh` `.bash` `.zsh` `.ps1` `.bat` `.cmd` |
| 媒体 | `image` `media` | `.png/.jpg/.jpeg/.webp/.gif/.svg/.ico/.bmp`；`.mp4/.mov/.webm/.mp3/.wav/.m4a` |
| 压缩包 | `zip` | `.zip` `.rar` `.7z` `.tar` `.gz` `.zst` |
| 兜底 | `generic` | 其他扩展名显示前 4 位大写标签 |

文件卡片规范：高度约 `66px`（与图片缩略图等高）、左侧 `FileTypeIcon`、右侧两行文件名与大小/类型、右下角 `1/N` 角标（只对非视频文件计数）；见上方对话截图中 `upload-flow-spec.pdf`、`design-tokens.xlsx`、`handoff-notes.docx` 三张卡片。

### 3.5 通用界面线性图标

全部位于 `web/src/components/BrandIcons.tsx`（`IconSearch`、`IconArrowUp`、`IconArrowDown`、`IconBack`、`IconPlus`、`IconFile`、`IconImage`、`IconTrash`、`IconEdit`、`IconMore`、`IconGripLines` 等）：使用 `currentColor` 的统一线性 SVG，遵循黑白单色 UI（除厂商/文件类型/状态语义色外不使用装饰性彩色）。

---

## 4. 设计系统与复用约束

- **颜色**：严格黑白/中性灰。只允许三类语义色：可点击链接蓝 `--link`、代码 diff 增删红绿 `--diff-add/--diff-del`、危险/错误与状态语义色 `--danger/--warn/--ok`；厂商/模型 Logo 与文件类型图标是唯一保留彩色的图形资产。Tokens 在 `web/src/styles/tokens.css`，组件样式在 `web/src/styles/app.css`。
- **字体**：只用系统字体栈与等宽系统字体，**禁止** `fonts.googleapis.com` 等境外字体/脚本/图片 CDN。
- **形状与容器**：图标/图形直接展示，不额外套灰色圆角框；面板、弹层、输入框、弹窗复用现有 `BottomSheet`、`.panel`、`.composer-dock` 等类名与 tokens。
- **多电脑切换**：`Devices → Connect a Computer` 输入另一台同站点 MultiAgent 的网址 + 口令即可切换（连接中显示转动加载与 Cancel，15s 超时，切换时显示 `Switching to <name>` 过渡页）；移除已保存电脑需 `Edit → Remove` 并二次确认。设备注册与媒体 URL 重写位于 `web/src/devices.ts`，仅使用精确 Origin 白名单 `DEVICE_ALLOWED_ORIGINS`。
- **PWA**：`web/public/manifest.webmanifest`（显式 `id`、`start_url`、`scope`、`display: standalone`、`any`/`maskable` 拆分图标）、`web/public/sw.js`（`DOMContentLoaded` 注册、永不缓存 `/api/*`、网络优先导航、hashed 资源预缓存；当前版本 `multiagent-mobile-v70`）、`web/index.html`（预绘制主题与独立 PWA 视口引导）。
- **必须保持的体验红线**：见 [`UX-BASELINES.md`](UX-BASELINES.md)（刷新 1–2 秒、首屏不二次转圈、进入会话不闪烁、动作后状态防回写、图片大图手势、文件卡片、宽屏双栏、黑白单色等）。
- **自定义范围**：如果只是想换成自己的名字/标题，改 `NewChatView.tsx` 的 `getGreeting()`、`web/public/manifest.webmanifest` 的名称与 `web/public/icons/` 图标即可；**不要重写页面结构或引入外部 UI 框架**。

---

## 5. 给部署 Agent 的直接指令

1. 保留 `web/` 与 `shared/` 里的前端壳子、组件、样式、字体栈、图标、Logo 与文件类型 SVG，不要重新生成页面。
2. 你的工作重点是本机三端适配器（Antigravity / Codex / Claude 3p 的真实路径与进程）和 Cloudflare 后端：Worker、Secrets、R2、自定义域名；能用 Computer Use 的界面操作交给 Computer Use，做完用命令/API 回读核验。
3. 改动前端时先读 [`UX-BASELINES.md`](UX-BASELINES.md)，并同步递增 `web/public/sw.js` 的 `CACHE_NAME` 版本号。
4. 交付前检查：`npm run check`、`npm run build`、`npx wrangler deploy --dry-run --outdir .wrangler/dry-run`、`npm run smoke:adapters`、线上 `/api/health` 与未登录 `/api/state` 401，再按 [`AGENT_PROMPT.md`](../AGENT_PROMPT.md) 第八步做真实手机/PWA 验收。
