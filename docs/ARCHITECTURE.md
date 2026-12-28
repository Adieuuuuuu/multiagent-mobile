# 架构与安全设计

## 1. 总体链路

```text
手机 PWA（React + TypeScript + Vite，web/）
   │  HTTPS REST (/api/*) + 同源 WSS (/api/ws)
   │  鉴权：HttpOnly + Secure + SameSite=Lax 会话 Cookie（365 天），或一次性点击配对链接
   ▼
Cloudflare Worker + Durable Object（RelayHub，WebSocket Hibernation API）
   │  静态资源：env.ASSETS（构建产物 dist/web）
   │  实时状态 + 离线只读快照缓存（DO storage，到期落盘 + 唤醒 flush）
   │  快照增量同步：bridge → DO snapshot_patch / DO → 客户端 state_patch（seq/baseSeq 协商 + 全量回退）
   │  多设备订阅：subscribe_sessions 订阅集合（≤16 会话）
   │  RPC 复用转发（reqId 超时管理）
   │  可选 R2：大文件上传中转与 >600 KB 文件下载（TEMP_UPLOADS 绑定）
   ▲
   │  出站 WSS（/api/bridge/ws，Authorization: Bearer <BRIDGE_TOKEN>）
   │  不要求公网 IP、不开放入站端口、不改系统代理
电脑桌面桥（Node.js，bridge/src/）
   ├── AntigravityAdapter ──► 本机 language server（Connect HTTP+JSON，127.0.0.1:<hubPort>）
   ├── CodexAdapter       ──► 本机 codex app-server（JSON-RPC WS，默认 ws://127.0.0.1:14567）+ rollout JSONL
   └── ClaudeAdapter      ──► Claude-3p 会话记录 + ~/.claude/projects/*.jsonl + 内置 claude.exe stream-json
```

## 2. 鉴权与安全模型

- **手机端登录**：
  - 手动输入访问口令，或打开 `npm run pair -- --url https://<host>` 生成的配对链接（`/?pair=<hmac>`）。
  - 登录成功后前端立即用 `history.replaceState` 清除地址栏中的 `pair` 参数，Worker 签发 365 天有效的 `HttpOnly; Secure; SameSite=Lax` HMAC-SHA256 会话 Cookie（本地 HTTP 下不带 `Secure`）。
  - 登录失败在 Durable Object Storage 中做持久化双层限流：单 IP 15 分钟 8 次失败后锁定，全局 1 小时内 20 次失败锁 15 分钟、40 次锁 60 分钟（只在失败/清理时写盘）；登录请求 body 上限 4096 B，超限返回 413。
  - `npm run set-passcode` 轮换 `SESSION_SECRET`（并默认重新生成口令），所有历史 Cookie 与旧配对链接立即失效。
  - 任意受保护接口返回 401（含 XHR 分片上传）时，前端 `setUnauthorizedHandler` 立即清空内存快照/详情/WS 并切回登录页（排除登录接口自身 401）；WebSocket 在线重连失败时探测 `authStatus`，旧会话被踢后即使页面未操作也会自动登出。
- **桌面桥鉴权**：独立高熵 `BRIDGE_TOKEN`，仅保存在未追踪的 `.dev.vars`、Cloudflare Worker Secrets 与 `bridge/.env`；Worker 用常量时间比较校验 `Authorization: Bearer`。
- **CSRF / CORS / HSTS / 响应头**：所有非 `/api/bridge/*` 的 `POST`/`PUT`/`DELETE` 强制 `Origin` 校验：只允许同源，或精确列在 Worker Secret `DEVICE_ALLOWED_ORIGINS`（逗号分隔）中的来源，其余跨源 403。跨源允许时，`/api/*` 的 `OPTIONS` 预检与响应会返回精确 `Access-Control-Allow-Origin` + `Access-Control-Allow-Credentials: true` + `Vary: Origin`，绝不使用通配符；`/api/ws` 的来源校验同样允许该白名单。`web/public/_headers` 带 `Strict-Transport-Security: max-age=31536000; includeSubDomains`；API JSON 响应统一 `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`。
- **边缘缓存隔离**：`/__media_cache/*` 强制走 Worker 并对外返回 404；缓存键带 `SESSION_SECRET` 派生的 24 位 hex 命名空间（随密钥轮换自动失效）。
- **参数白名单与边界**：
  - Worker 校验 `agent` 枚举、`sessionId` 前缀格式（`^(antigravity|claude|codex):[^\s/\\]{1,180}$`）、上传/媒体/R2 key 的格式与大小上限。
  - 桌面桥的媒体与文件读取限制在白名单目录/可信项目路径内；`.env`、`.dev.vars`、SSH key、浏览器/Agent 凭据文件等敏感路径被拒绝预览；`folders.ts` 的远程浏览/新建目录拦截系统目录与凭据目录（Windows、Program Files、ProgramData、AppData、.ssh、.aws、.gnupg、其他用户目录等，保留 home 与 `os.tmpdir()`）；不暴露任意 shell 执行接口。
  - 日志避免打印消息正文、Cookie 或完整密钥。
- **Web Push 已禁用**：系统通知推送关闭；`/api/push/vapid-public-key`、`/api/push/subscribe` 返回 410，`/api/push/test` 禁用；提醒走应用内可点击胶囊（`alert_event`）。`worker/src/web-push.ts` 与 `push_subs_v1` 为遗留死代码。
- **自定义域名**：`wrangler.jsonc` 省略 `routes`，由 Cloudflare 控制台绑定，避免部署时覆盖其他路由。

### 2.1 多电脑切换（Devices）

- 同一 PWA 壳子（当前域名）可以在浏览器内保存多台 MultiAgent 电脑：`web/src/devices.ts` 在 localStorage 保存设备列表（URL、显示名）与当前激活设备（`agm_devices_v1`），**不保存口令**。
- 激活远程设备后，`web/src/api.ts` 的 REST / XHR 分片上传、`App.tsx` 的 WebSocket、媒体 `<img>`（重写 `/api/media/...` 相对地址）都改为指向该设备 Origin；切换清空 overlay history state 后整页重载到 `/` 并沿用当前 PWA 壳子，启动时显示 `Switching to <name>` 过渡态直到目标快照到达。`Connect a Computer` 是 overlay 栈中的独立一层（`devices` → `devices-connect`），系统返回/手势返回/左上返回按钮先退回 Devices 列表，右上 `×` 才关闭整个弹层；只发一次登录请求（15s 超时 + 可取消 + 4 点矩阵转圈），不再额外预取 `/api/state`，目标显示名在切换后的首份快照中回填。Computers 列表行内不放任何箭头/删除等小按钮，整行都是切换点击区（当前设备带勾且不可点）；仅在 `Edit` 模式下出现 `Remove`，点击后弹出与原生删除会话一致的二次确认对话框，绝无行内 `×` 直接删除。登录通过跨源 `fetch(..., { credentials: 'include' })` 获取目标实例的 host-only Cookie；仅支持同一主域名下的 HTTPS 子域（`SameSite=Lax` 约束），跨站域名在 UI 层直接拒绝。
- 目标 Worker 必须在 `DEVICE_ALLOWED_ORIGINS` 中列出调用方 Origin；未配置时跨源预检直接 403（fail closed）。每个实例的 `BRIDGE_TOKEN`、`SESSION_SECRET`、桌面桥与 Durable Object 仍完全独立。
- `web/public/_headers` 的 CSP 为 `img-src`/`media-src` 放行 `https:`（`connect-src` 已允许 `https:`/`wss:`），以便远程设备的图片/视频缩略图与全图正常加载；其余脚本/样式/字体仍限同源。

## 3. PWA 规范

- `web/public/manifest.webmanifest`：显式 `id`、`start_url`、`scope`、`display: standalone`，拆分为 `any` 与 `maskable` 两套 `192x192` / `512x512` PNG 图标，另有 `apple-touch-icon.png` 与 PNG favicon。
- `web/public/sw.js`（当前缓存版本 `multiagent-mobile-v70`）：`DOMContentLoaded` 立即注册；**永不缓存 `/api/*`**；导航请求网络优先（失败回退缓存壳）；静态资源 stale-while-revalidate；构建时由 `vite.config.ts` 注入 hashed JS/CSS 预缓存；`activate` 清理旧缓存；`push` 事件吞掉遗留推送并退订；新 SW 接管触发的 reload 仅在页面不可见且无写请求时执行。
- 前端零外部 CDN 与境外字体依赖，全部系统字体栈与本地内联 SVG / PNG。

## 4. 文件与媒体通道

- 上传文件/图片/视频：`MessageAttachment.kind` 支持 `image` / `video` / `file`；三端桥会把用户 prompt 里的 `[已从手机上传文件到电脑本机: ...]` 与内联 `[Attached local file: ...]` 标记解析为 `file` 附件并剥离路径提示词（见 `shared/format.ts`、`bridge/src/uploaded-media.ts`）。
- 小文件/图片走二进制 WebSocket 帧或 RPC；手机上传、文件下载（>600 KB）、大视频快传走可选 R2 中转（`TEMP_UPLOADS`）。
- 未绑定 R2 时：上传自动回退到桥的 WebSocket 分片通道；下载 ≤600 KB 走内联 base64，超过 600 KB 会明确报错需要 R2。因此完整文件体验建议启用 R2。
- 文件预览支持图片/文本/PDF/Office/Excel 等，限制可信路径并拒绝敏感文件；部分 Office 精确预览/PDF 渲染依赖本机 Python（Windows 上还可能用 Office COM），不可用时回退到基础预览或明确报错。
- 媒体预览性能链路：`/api/media/:id` 在鉴权后用真实 zone 域名 `${url.origin}/__media_cache/v2/...` 做 Cloudflare 边缘缓存（`X-Media-Cache: HIT|MISS`，`Vary: Accept`），支持 `Accept: image/webp` 时返回 WebP 缩略图/原图；Durable Object 对同 `mediaId` 做 inflight 并发去重；桌面桥使用常驻 Python Pillow / PyMuPDF worker 与 `high`/`normal` 优先级队列，PDF/Office 页面元信息落盘复用。前端 `web/src/media-loader.ts` 对视口可见缩略图做最多 4 并发调度，Lightbox/文件查看器打开时暂停后台缩略图并优先当前页；`FileViewerSheet` 按真实宽高预留 `aspectRatio`、首屏渲染后再启用自动翻页。
