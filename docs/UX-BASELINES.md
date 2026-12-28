# 已验收体验与性能红线（防回退台账）

> 用途：如果你要修改前端、共享状态、桌面桥、Worker 或适配器，先读本文件；改完对照自查，避免修一个问题时把已调好的体验（刷新速度、首屏、实时状态、交互手感、黑白视觉）改坏。
>
> 公开仓库不包含内部测试夹具；验证以 `npm run check`、`npm run build`、真实浏览器/手机操作、桥日志与线上健康检查为准。

## 1. 性能与刷新红线（必须用真实链路验证，不能只看构建通过）

| 编号 | 保护项 | 硬红线 | 敏感热路径文件 | 验证方式 |
|---|---|---|---|---|
| **P1** | 首页下拉刷新 / 主动刷新 | 桌面桥在线、常规网络下 **1–2 秒内完成**（桥侧 `refresh_snapshot` 常规 `< 1s`，手机端到端 `< 2s`），不得退化到 5–10 秒；离线时不空转等待超时。禁止在刷新热路径加多余串行 RPC、同步阻塞，或丢掉增量同步导致每次强制传 300KB+ 全量快照/多次重试。 | `web/src/App.tsx`（`handleRefresh` / `requestRefresh` / `resolveRefreshSnapshot`）、`worker/src/hub-do.ts`（`/refresh` / `snapshot_patch`）、`bridge/src/hub-client.ts`（`refresh_snapshot`）与三端 `listSessions` | 查桥日志 `refresh_snapshot` 实测 ms；实测真实链路 `/api/refresh` + 状态回落总耗时。 |
| **P2** | 首屏加载与 SW 更新 | 打开 PWA 不得出现“列表刚出来又整页刷新二次转圈”；SW 更新（`controllerchange`）只允许在页面 `hidden` 且无写入时静默交接，**可见页严禁自动 `window.location.reload()`**。 | `web/src/main.tsx`、`web/public/sw.js` | 本地/线上二次打开确认无多余 reload；新版本发布后确认可见页不会突然刷新。 |
| **P3** | 进入会话与刷新无闪烁 | 首次进入/切换会话只转一次加载圈并直接显示最新详情（不用旧缓存占屏）；**已加载会话**在重连、前台恢复、静默刷新时原地更新，严禁清空消息、重置滚动或打断输入框/草稿。 | `web/src/App.tsx`（`loadSessionDetail`）、`web/src/components/ChatView.tsx` | 在手机/移动视口反复进入会话、切后台再回来、重连，确认不闪屏、不丢草稿。 |
| **P4** | 大文件与超大会话不阻塞 | 超大 Claude/Codex 会话（几十 MB JSONL）不得阻塞列表刷新或击穿 Cloudflare WS 1 MiB 帧上限；桥传输裁剪与 `(mtime, size)` 缓存必须有效。 | `bridge/src/adapters/*.ts`、`bridge/src/hub-client.ts` | 用真实长会话检查首页与详情耗时，看桥日志是否阻塞。 |
| **P5** | 图片与文件预览加载性能（含 iPad Safari） | Cloudflare `/api/media/:id` 的 `caches.default` 必须使用真实 zone 域名 `url.origin`（禁止 `.internal` 假域名导致 0% 命中）；前端缩略图按视口可见 + 最多 4 并发调度，打开 Lightbox / 文件预览时暂停后台缩略图；Lightbox 0ms 先显示已缓存缩略图；Word/PPT/PDF 预览卡片必须设置真实 `aspectRatio` 且等第 1 页加载完再挂载自动翻页哨兵，禁止 0px 高度级联拉取整份文档；桥端使用常驻 Python Pillow / PyMuPDF worker + WebP 编码 + 磁盘元信息快路径。 | `worker/src/index.ts`、`worker/src/hub-do.ts`、`bridge/src/media-store.ts`、`bridge/src/file-reader.ts`、`web/src/media-loader.ts`、`web/src/components/MediaThumbImg.tsx`、`ImageLightbox.tsx`、`FileViewerSheet.tsx` | 线上实测 `/api/media/*` 返回 `X-Media-Cache: HIT`、WebP 体积与真实耗时；iPad 视口打开多图会话检查并发 ≤ 4、未预拉屏外图片、文档不级联拉页。 |

## 2. 实时状态、未读与排序红线

| 编号 | 保护项 | 硬红线 | 敏感热路径文件 | 验证方式 |
|---|---|---|---|---|
| **S1** | 会话排序与 `updatedAt` | **禁止用文件 `mtime` 当 `updatedAt`**；必须取最后一条真实对话记录时间，列表与详情一致，防止桌面端写元数据行导致旧会话冒顶。 | `bridge/src/adapters/claude.ts`、`codex.ts`、`antigravity.ts` | 用真实会话核对列表与详情时间、排序一致。 |
| **S2** | 短任务完成不闪 Idle | 发送后回到首页，短任务（含 25s 已读抑制窗口内）完成必须直接 `Running → Unread`，不得先落 `Idle` 再跳 `Unread`；已读后 25s 内不得被旧快照把 `unread` 写回。 | `web/src/session-snapshot.ts`、`web/src/App.tsx` | 实测发送短消息后返回首页观察状态变化。 |
| **S3** | 动作后状态防回写 | 发送/插队/回答/新建后，动作前的旧 `idle` / `waiting` 快照不得把本地乐观 `running` 覆盖回旧状态；subagent 仍在运行时不得标已完成。 | `web/src/App.tsx`、`web/src/session-snapshot.ts`、`bridge/src/hub-client.ts`、`bridge/src/alert-tracker.ts` | 实测发送/回答后观察状态与 subagent 是否闪烁。 |
| **S4** | 中断与用户取消分离 | 用户主动取消（如 `[Request interrupted by user]`）不是异常中断，不得弹“已中断”或自动续跑；桥重启必须先检查 `/health.activeSessions`，绝不强杀正在跑的 Claude/Codex 回合。 | `bridge/src/adapters/claude.ts`、`scripts/bridge-ctl.mjs`、`bridge/src/hub-client.ts` | 核对桥日志与 health 输出；需要重启时确认活跃回合被保护。 |

## 3. 核心交互与多端适配红线

| 编号 | 保护项 | 硬红线 | 敏感热路径文件 | 验证方式 |
|---|---|---|---|---|
| **U1** | 输入框、键盘与弹层位置 | 回车换行不误发；底部工具栏对齐、无多余右侧滚动条；软键盘弹起时输入框与底部弹层（含 iPad 横屏）自动避让；已有会话输入框**禁止**出现切换 Agent 入口；iOS/iPadOS 独立 PWA 仅在半透明状态栏（`env(safe-area-inset-top) > 0`）使用 `100vh` 与 iPad `36px` 顶部避模糊留白，不透明状态栏（`black`/`default`，`env(safe-area-inset-top) === 0`）必须使用 `innerHeight` 并保留 `data-ipad-standalone` 底部边距，严禁再用 `100vh` 把输入框底边顶出屏幕。 | `web/index.html`、`web/src/pwa-viewport.ts`、`web/src/components/ChatView.tsx`、`NewChatView.tsx`、`web/src/App.tsx`、`web/src/styles/app.css` | 在手机/iPad 视口（半透明与不透明状态栏两种独立 PWA）实际输入多行草稿与开关软键盘，确认键盘避让、工具栏对齐、输入框底边不被裁切。 |
| **U2** | 分层返回栈与草稿保留 | 侧滑/返回逐层关闭弹窗（FileDiff → Files → Chat → Home）不直接退出 PWA；点完成通知胶囊跳转后，返回必须回到跳转前的页面（含搜索抽屉关键词、新建页、设置页）；切换会话/返回/刷新/发送失败不丢草稿与附件。 | `web/src/hooks/useNavigationStack.ts`、`useDrafts.ts`、`App.tsx` | 手动走一遍搜索 → 会话 → 返回、通知跳转 → 返回、切会话草稿保留。 |
| **U3** | 新建与发送 0ms 即时反馈 | 点发送立即上屏真实用户文本/缩略图与诚实进度（不造假步骤/时长）；新建页默认项目走 `recentProjectId` → 首个真实项目，不默认选虚拟「无项目」（但「无项目」在列表置顶）。 | `web/src/App.tsx`、`NewChatView.tsx`、`shared/format.ts` | 新建会话时检查默认项目与发送后的即时应答。 |
| **U4** | 全局禁选字与宽屏侧栏 | 除输入控件外禁用浏览器文字选中与系统长按菜单；宽屏加载圈居中于右栏、侧栏 Agent 胶囊随宽度平滑缩放且 `All` 保持胶囊形。 | `web/src/pwa-viewport.ts`、`useSidebarFilterPills.ts`、`App.tsx`、`app.css` | 在手机视口长按正文、在 iPad/宽屏缩放窗口验证。 |
| **U5** | 首页搜索抽屉交互 | 搜索复用标准 `BottomSheet`（把手、动画、遮罩、返回关闭）；右侧 `×` 仅清空输入并留在抽屉；空查询展示最近搜索历史（≤8 条），有关键词时抽屉内平铺直出会话；点进会话返回时保留搜索抽屉与关键词（不自动弹键盘）。 | `HomeView.tsx`、`BottomSheet.tsx`、`useNavigationStack.ts`、`App.tsx`、`app.css` | 手动执行搜索 → 点进会话 → 返回，确认关键词、滚动位置与键盘行为。 |
| **U6** | 全屏文件预览与 Excel 真网格 | 文件预览统一为全屏抽屉；操作栏不放「本机打开 (WPS)」，PDF/Word/PPT 不显示多余切换条；Excel 使用全高二维可拖动网格（列标/行号/合并单元格/冻结表头/底部 Sheet/缩放），禁止回退成单列文本；翻页走批量 `file_pdf_pages` 且媒体接口鉴权后命中边缘缓存。 | `FileViewerSheet.tsx`、`BottomSheet.tsx`、`bridge/src/file-reader.ts`、`worker/src/index.ts` | 用真实 PDF / Excel / Word 文件打开预览，滑动翻页并检查返回栈。 |
| **U7** | 排队消息与底部堆叠顺序 | 底部浮栏自上而下固定「Subagent → Background Task → 排队消息 → 输入框」；多条排队不放「清空全部」；展开箭头收起朝上、展开朝下；点正文弹 `QueuePreviewSheet` 可滑动看全文并执行立即发送/编辑/取消；拖拽排序用对称中点判定。 | `QueueSheets.tsx`、`ChatView.tsx`、`app.css` | 在运行中连续发送多条消息，拖动排序并展开/预览。 |
| **U8** | 图片大图预览手势（ImageLightbox） | 点开大图后**单击图片或舞台背景不做任何动作**（不缩放、不误关）；**双击**在 1x ↔ 2.5x 间按点击点锚定缩放切换；**双指捏合**支持 1x–5x 连续缩放与同步平移（放手自动回弹对齐边界），放大态单指拖动平移，未放大态单指横滑切换画廊；关闭仍由返回键 / 顶部返回按钮 / Esc 负责。 | `web/src/components/ImageLightbox.tsx`、`web/src/lightbox-zoom.ts`、`web/src/styles/app.css` | 在手机/平板视口用手指或触摸事件实测点击、双击、捏合、回弹、拖动与横滑切图。 |
| **U9** | 已上传文件卡片与输入框文件 chip | 用户气泡顶部横向媒体条内的文件卡片固定为约 `66px` 高长方形（与图片缩略图等高对齐）：左侧直接展示彩色纯 SVG 文件类型图标（不套灰色外框），右侧两行显示完整文件名与大小/类型，右下角 `1/N` 角标；带本机路径时点击打开文件预览；用户气泡不显示「已从手机上传文件到电脑本机 / Attached local file」路径提示词，旧桥/缓存缺附件时也要能从文本回退解析。待发送文件 chip 与排队预览/编辑同样使用 `FileTypeIcon`、`1/N` 角标（仅非视频文件计数），发送/上传失败时保留可重试状态。 | `web/src/components/ChatView.tsx`、`NewChatView.tsx`、`QueueSheets.tsx`、`BrandIcons.tsx`、`web/src/styles/app.css`、`shared/format.ts`、`bridge/src/uploaded-media.ts`、`bridge/src/adapters/*.ts` | 手动上传单文件、图+多文件混排、纯文件无文案，检查卡片高度/图标/角标/路径提示词隐藏/点击预览；三端各检查一次上传文件在真实会话里的展示。 |
| **U10** | 会话中提问（Side Question）附件与返回栈 | 不打断主回合的侧边提问支持纯文本与图片/视频/文件附件：输入区 `+` 附件入口与剪贴板粘贴图片，Photos & Videos / Camera / Files 使用分层 `BottomSheet`，上传显示真实进度，发送前与用户气泡用横向条展示图片与文件卡片（`FileTypeIcon` 直出、`1/N` 角标），点击图片进 `ImageLightbox`、文件进 `FileViewerSheet`；返回逐层关闭且不丢草稿/附件；纯文本侧问保持 `side_question` 快速路径且不污染主会话。 | `web/src/components/SideQuestionSheet.tsx`、`ChatView.tsx`、`web/src/App.tsx`、`web/src/api.ts`、`worker/src/index.ts`、`shared/protocol.ts` | 在手机视口实测纯文本、图片+文件混合、剪贴板粘贴、逐层返回与失败重试，并对三端各核对一次。 |
| **U11** | 多电脑切换（Devices / Connect a Computer） | `DevicesSheet` 保留主机卡 / Desktop Agents / 重新同步；Computers 为分组卡片（图标 + 名称 + 域名；当前设备打勾），**禁止在行内放箭头/`×`/删除等小按钮**，整行就是一个切换点击区（当前设备不可点）；删除必须先点分组右上 `Edit` 进入编辑态显示红色 `Remove`，点击后弹原生样式二次确认（`Remove Computer?` / `Cancel` / `Remove`，支持 Esc/遮罩取消），确认后才删除非当前设备。`Connect a Computer` 为独立子页且必须进入 overlay/历史栈（`devices` → `devices-connect`）：系统返回/手势返回/左上返回按钮先回到 Devices 列表并保持弹层打开，再返回一次才回首页；右上 `×` 关闭整个弹层。Connect 子页含分组 Address/Passcode 输入 + 主按钮：校验错误即显；提交后立刻矩阵转圈 + `Connecting`（不变灰）+ `Cancel` 可取消，15s 超时；登录只发一次请求、成功后写切换标记、清 overlay history 回到 `/`，启动过渡页显示 `Switching to <name>`（12s 兜底），Devices 弹层不得在切换后重开。口令不落 localStorage；同主域名 HTTPS 子域；Worker 跨源仅 `DEVICE_ALLOWED_ORIGINS` 精确白名单（CORS 预检 + CSRF + `/api/ws` + `Vary: Origin`，默认拒绝、禁止 `*`）；CSP `img-src`/`media-src` 放行 `https:`。 | `web/src/devices.ts`、`web/src/api.ts`、`web/src/App.tsx`、`web/src/components/DevicesSheet.tsx`、`web/src/styles/app.css`、`worker/src/index.ts` | `tests/unit/devices.test.ts`（9）、`tests/unit/device-cors.test.ts`（4，含 CSP 回归）+ 真实手机视口实测（整行右缘点击切换、无任何箭头/行内删除、Edit→Remove 二次确认、返回层级、转圈/Cancel/耗时）。 |

## 4. 视觉与三端统一红线

| 编号 | 保护项 | 硬红线 | 敏感热路径文件 | 验证方式 |
|---|---|---|---|---|
| **V1** | 黑白单色 UI + 图标直出 | 除厂商/模型 Logo、可点击蓝链、diff 红绿与危险/状态语义色外，全 UI 黑白/中性灰；新界面复用现有组件与 tokens；SVG/图标直接展示，严禁外套多余灰色圆角框；浅/深色状态栏与浮动胶囊视觉对称。 | `web/src/styles/app.css`、`web/src/components/*.tsx` | 在浅色/深色/系统自动深色三种模式下目视检查并截图比对。 |
| **V2** | 无境外阻塞外链 + PWA 规范 | 严禁 `fonts.googleapis.com` 等境外 CDN；`manifest.webmanifest` 含显式 `id`/拆分 `any`+`maskable` 图标；`sw.js` 永不缓存 `/api/*`；`wrangler.jsonc` 不写 `routes`。 | `web/index.html`、`web/public/manifest.webmanifest`、`web/public/sw.js`、`wrangler.jsonc` | `npm run build` + 部署后无代理直连核验 `/`、`/manifest.webmanifest`、`/sw.js`。 |
| **V3** | 三端统一（AGY / Claude / Codex） | 三端共有能力同步落地并归一化到 `shared/protocol.ts`；前端不写死某 Agent 特例；改一端不得破坏另两端既有行为；Markdown 表格 `<br>`/行内代码保护、工具调用摘要样式三端共享生效。 | `shared/protocol.ts`、`shared/format.ts`、`MarkdownBody.tsx`、`CodexWorkGroup.tsx`、`bridge/src/adapters/*.ts` | `npm run check` + `npm run smoke:adapters` + 三端真实会话逐一走读/切换核对。 |

## 5. 改动后的最小防回退检查单

- [ ] **原文逐条回核**：若需求来自文档/反馈，按原文每条（含子句、样式/交互细节、三端范围）逐条对照，无漏项或理解偏差。
- [ ] **Diff 热路径审计**：通读 `git diff` 涉及的所有共享文件（`App.tsx` / `hub-client.ts` / `hub-do.ts` / `app.css` / 三端适配器），确认未在刷新/首屏热路径加阻塞或破坏上表红线。
- [ ] **构建与配置检查**：`npm run check && npm run build`；改动 Worker 后加 `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`。
- [ ] **真实链路核查（非 mock）**：若触碰刷新/快照/WS/DO/适配器，实测真实端到端耗时（仍在 1–2s 基线内）与桥日志耗时，并核验云服务/持久化真实状态。
- [ ] **红线台账同步**：本轮新调优的体验/性能成果补 1 行到本文件。
