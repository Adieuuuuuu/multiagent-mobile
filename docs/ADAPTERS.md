# 三端桌面适配器：数据源、配置与边界

> 本仓库的桌面桥只在 **Windows 11** 上对以下三端完成过完整验收。其他系统请先只读实测，再按本机实际安装位置适配 `bridge/src/adapters/*.ts`；不要把 Windows 结论直接当成其他系统可用。

## 1. 能力总览

| 能力 | Antigravity Desktop | Codex Desktop | Claude Code Desktop (3p) |
|---|---|---|---|
| 真实会话列表 | 本机 language server：`ConversationService/ListConversations` + `GetAllCascadeTrajectories` | `codex app-server` `thread/list` | `%LOCALAPPDATA%\Claude-3p\claude-code-sessions\...\local_*.json` |
| 完整历史 | `GetCascadeTrajectorySteps` | `thread/read` + 磁盘 `rollout-*.jsonl` 补全 | `~/.claude/projects/*/*.jsonl` 全量解析（过滤 meta / 压缩摘要 / tool_result / thinking） |
| 项目列表 | `ListProjects` + 旧会话 `cwd` + 默认项目根下的文件夹；无项目为 `outside-of-project`（`无项目`） | `.codex-global-state.json` 的 `local-projects` / workspace roots + 默认项目根；无项目为 `__no_project__` | Desktop 会话 `cwd` + `~/ClaudeProjects` + 默认项目根；无项目为 `__no_folder__`（scratch 工作区） |
| 模型 | language server `GetCascadeModelConfigData` | `model/list`（含 Reasoning Effort） | `Claude-3p/model-catalog/catalog.json` + `~/.claude/settings.json` 路由；支持 CC Switch 路由感知 |
| 新建会话 | `CreateConversation` | `thread/start` + `turn/start` | 写 `local_*.json` + 启动内置 `claude.exe --session-id` |
| 续发 / 插队 | `SendUserCascadeMessage` | `thread/resume` + `turn/start` / `turn/steer` | 桥托管 `claude.exe` stream-json（`--resume` 或新建） |
| 实时更新 | 无推送：桥轮询（运行中约 1.2s / 空闲约 4s） | app-server WS 通知 + 防抖推送 | stream-json 事件 + `fs.watchFile` 监听 transcript / `local_*.json` |
| 中断 / 重启 | 回合跑在独立 language server，桥重启不打断 | 回合跑在独立 app-server；桥重启不打断（桥托管回合上报 `activeTurnIds`） | 桥托管 `claude.exe` 子进程；记录 `.claude-active-runs.json` 并在桥异常重启后续跑；用户主动取消 ≠ 中断 |
| 会话中提问 `pendingQuestion` / 审批 | `CORTEX_STEP_TYPE_ASK_QUESTION` → `HandleCascadeUserInteraction` | app-server 服务端请求（`item/tool/requestUserInput`、`item/commandExecution/requestApproval` 等） | 桥托管回合 `can_use_tool` 控制请求；桌面自运行回合只读展示 |
| 侧边提问 `askSideQuestion`（含附件） | `GetModelResponse` 原生 `media`（图片/已上传 PDF/图/视频 ≤15 MB），Word/Excel/PPT/文本/大型 PDF 经 `previewDesktopFile` 提取正文 | ephemeral `thread/fork` + `turn/start`，支持 `image` / `localImage` 与已上传本机文件路径 | 纯文本走 `side_question` control_request 快速路径；有附件时走隔离 `claude.exe --fork-session --no-session-persistence --permission-mode plan --add-dir <上传目录>`，不污染主会话 |
| 文件/图片/产物 | 支持 | 支持 | 支持 |
| 后台任务 | 视桌面端返回 | `thread/backgroundTerminals/list` + turn item 兜底 | 桥托管回合与 transcript 展示 |

三端都归一化到 `shared/protocol.ts` 的 `AgentCapabilities` / `SessionSummary` / `SessionDetail` / `Message` / `Step` / `PendingQuestion` 等模型。上传文件在 prompt 中的路径/内联标记由三端适配器统一经 `bridge/src/uploaded-media.ts` 的 `buildUploadedAttachmentsFromText` 转为 `MessageAttachment(kind: "file")`，前端显示为文件卡片并隐藏本机路径提示词。

侧边提问（Side Question）协议 `SideQuestionPayload` 支持 `images` / `desktopImages`：`/api/sessions/:id/side-question` 允许纯附件提问、`question` 上限 48 KB、整体 payload 受 `MAX_UPLOAD_PAYLOAD_BYTES` 限制（超限 413），Durable Object 转发超时 90s；前端 `SideQuestionSheet.tsx` 提供 `+` 附件入口、剪贴板粘贴图片、上传进度/预览条、图片灯箱与文件预览，不向主会话写入任何内容。

## 2. 各端数据位置与启动条件

### 2.1 Antigravity Desktop

- **数据/发现位置**：`~/.gemini/antigravity/daemon/hub_*.json`（取最新且进程存活、端口可达的 `language_server`，使用其中 `httpPort` 与 `csrfToken`）；其他状态在 `~/.gemini/antigravity/` 与 `%APPDATA%\Antigravity`。
- **启动条件**：Antigravity Desktop 正在运行，并且本机存在存活的 `language_server` helper。若 `smoke:adapters` 显示“桌面端未运行（未找到活跃 language_server）”，先启动 Antigravity Desktop 并确认它完成登录。
- **主要接口**：`ConversationService/ListConversations`、`LanguageServerService/GetAllCascadeTrajectories`、`GetCascadeTrajectorySteps`、`ListProjects`、`ReadProject`、`GetCascadeModelConfigData`、`CreateConversation`、`SendUserCascadeMessage`、`CancelCascadeInvocation`、`HandleCascadeUserInteraction` 等（实现见 `bridge/src/adapters/antigravity.ts`）。
- **开机自启**：如用户需要开机自动启动，先征得同意后自行用 Windows 任务计划拉起 `Antigravity.exe`（并保持登录态），仓库不附带本机自启脚本。
- **无项目**：`outside-of-project`，显示名「无项目」，`path` 为空。

### 2.2 Codex Desktop / Codex CLI

- **环境变量**：
  - `CODEX_WS_URL`：桥连接的 app-server WebSocket，默认 `ws://127.0.0.1:14567`。
  - `CODEX_HOME`：Codex 数据目录，默认 `~/.codex`（进程环境变量）。
- **数据位置**：`~/.codex/.codex-global-state.json`（项目/置顶等）、`~/.codex/sessions/**/rollout-*.jsonl`（完整历史）、`~/.codex/thread-writer-locks/<threadId>.lock`（单写者锁）。
- **启动条件**：本机有一个常驻的 `codex app-server` 监听 `CODEX_WS_URL`。例如：
  ```powershell
  codex app-server --enable remote_control --listen ws://127.0.0.1:14567
  ```
  （不同 Codex 版本参数可能略有差异，以 `codex app-server --help` 为准；修改端口后同步改 `CODEX_WS_URL`。）
- **主要 JSON-RPC**：`initialize`、`thread/list`、`thread/read`、`thread/start`、`thread/resume`、`turn/start`、`turn/steer`、`turn/interrupt`、`model/list`、`thread/backgroundTerminals/list`、`item/tool/requestUserInput` 等服务端请求（实现见 `bridge/src/adapters/codex.ts`）。
- **写锁边界（已核实）**：Codex 对每个线程有跨进程单写者锁。桌面端或 CLI/TUI 正持有某会话时，手机端仍可只读查看历史/运行态，但发送、回答或停止会被拒绝并返回明确错误；桥在后端自己用完会话后会在回合结束/停止时 `thread/unsubscribe`（并传 `thread_unload_delay_secs: 0`）尽快释放锁。不要尝试绕过写锁或伪造成功。
- **无项目**：`__no_project__`；新建无项目会话落 `~/Documents/Codex/YYYY-MM-DD/<slug>`（由 Codex 自身管理，无自动清理保证）。

### 2.3 Claude Code Desktop (3p)

- **数据位置**：
  - 应用根目录：`%LOCALAPPDATA%\Claude-3p`（可用 `LOCALAPPDATA` 环境变量覆盖其父级；非 Windows 上代码会回退到 `~/AppData/Local/Claude-3p`，通常不适用）。
  - 会话索引：`%LOCALAPPDATA%\Claude-3p\claude-code-sessions\<account>\<org>\local_*.json`（多账号时参考 `Claude-3p/config.json` 的活跃账号）。
  - 模型目录：`%LOCALAPPDATA%\Claude-3p\model-catalog\catalog.json`。
  - Transcript 与设置：`~/.claude/projects/*/*.jsonl`、`~/.claude/sessions/`、`~/.claude/settings.json`、`~/.claude.json`、项目内 `.claude/settings*.json`。
  - CC Switch 路由（可选）：`~/.cc-switch/live-state.json`、`~/.cc-switch/settings.json`。
  - 可执行文件：`Claude-3p` 安装目录下的 `claude.exe`（用于 `--resume` / `--session-id` + `--output-format stream-json`）。
- **特殊行为**：
  - 新建的「无项目」会话落 Claude 自带 scratch 工作区（`Claude-3p\scratch-workspaces\<acct>\<org>\scratch-YYYY-MM-DD-<hex>`），计划任务清理由 Claude Desktop 负责；旧的 `~/ClaudeProjects/无项目` 与 `<默认项目根>/无项目` 会被隐藏且不再回退。
  - 手机端新建的 Claude 会话在桌面侧栏可见需要**重启 Claude Desktop**（桌面端启动时一次性加载 `local_*.json` 到内存，无文件监听/外部 IPC 注入）；手机端可立即收发。
  - **主要调用**：读取 `local_*.json` 会话索引、`~/.claude/projects/*/*.jsonl` transcript 与 `catalog.json` 模型目录；通过内置 `claude.exe --resume <id> --output-format stream-json --include-partial-messages`（或新建时 `--session-id <id>`）收发；通过控制请求 `can_use_tool` / `AskUserQuestion` 处理审批与提问，并解析 `mcp__ccd_turn__update_plan` / `mcp__ccd_turn__wrap_up` 等桌面工具记录（实现见 `bridge/src/adapters/claude.ts`）。
  - 仅 `effectivePerm === 'bypassPermissions'` 时桥会加 `--permission-prompt-tool=stdio` 以启用 `AskUserQuestion`；非 bypass 模式下工具审批行为受 Claude 权限配置影响。桌面自运行回合的待回答问题只能只读展示。
  - 如果本机是**标准版 Claude Desktop** 而不是 3p，`Claude-3p` 目录、`claude.exe` 与 `local_*.json` 结构都可能不存在或不一致；此时该适配器应显示不可用，需要按实际安装另行适配，不能当作已支持。
- **无项目**：`__no_folder__`，显示名统一为「无项目」，`path` 为空。

## 3. 共享目录与配置项

| 配置 | 默认值 | 说明 |
|---|---|---|
| `MULTIAGENT_PROJECTS_ROOT` | `~/Agent/Projects` | 三端新建项目/文件夹共用的默认根目录；可在 `bridge/.env`、`.dev.vars` 或进程环境变量设置（桥启动时会把文件里的值同步到进程环境）。目录不存在时桥会创建它。 |
| `MULTIAGENT_UPLOAD_DIR` | `<仓库根>/Upload Files` | 手机上传文件落盘目录；由 `bridge/src/config.ts` 在进程启动时读取**进程环境变量**（建议在启动桥的 shell 中设置）。已在 `.gitignore` 忽略。 |
| `MULTIAGENT_CACHE_DIR` | `<Upload Files>/.cache` | 缩略图/PDF/Office 临时缓存目录（进程环境变量）。 |
| `MULTIAGENT_EXTRA_READ_ROOTS` | 无 | 文件预览额外信任的绝对目录，多个用系统路径分隔符分隔；可在 `bridge/.env` 或进程环境变量设置。 |
| `FFMPEG_PATH` | `ffmpeg` | 可选，视频缩略图/处理用（进程环境变量）。 |
| `HOST_NAME` | 本机主机名 | 首页顶部主机胶囊显示名。 |
| `CLOUD_WS_URL` | `ws://127.0.0.1:8797/api/bridge/ws` | 线上改为 `wss://<你的域名>/api/bridge/ws`。 |
| `BRIDGE_TOKEN` | 无 | 桥与 Worker 共享的高熵密钥，必须一致。 |
| `BRIDGE_HEALTH_PORT` | `4320` | 仅监听 `127.0.0.1` 的健康/控制端口；若改端口，运行 `bridge-ctl` 时也需在环境中设置同值。 |
| `CODEX_WS_URL` | `ws://127.0.0.1:14567` | 本机 Codex app-server 地址。 |
| `POLL_INTERVAL_MS` / `ACTIVE_POLL_INTERVAL_MS` | `3000` / `700` | 桥轮询节流参数（高级选项，保持默认即可）。 |

`bridge/src/config.ts` 会按 `进程环境变量 → bridge/.env → .dev.vars → 默认值` 读取桥配置（`MULTIAGENT_PROJECTS_ROOT` 与 `MULTIAGENT_EXTRA_READ_ROOTS` 会同步给目录/文件预览解析逻辑）；`MULTIAGENT_UPLOAD_DIR`、`MULTIAGENT_CACHE_DIR`、`FFMPEG_PATH`、`CODEX_HOME`、`LOCALAPPDATA` 仅读取进程环境变量。

## 4. 依赖与降级

- **基础聊天/列表/步骤/图片**：需要 Node.js 24 LTS（桥的 Claude 适配器直接使用内置 `node:sqlite`；Node 20/旧版 Node 22 不可用）与能连上的桌面端；不需要 Python/ffmpeg。
- **图片缩略图/大图与 PDF/Office 页面预览（推荐安装）**：桥使用 Python `Pillow` 生成 WebP 缩略图/压缩原图（常驻 worker 池），使用 `PyMuPDF` 渲染 PDF/Office 转换后的页面；缺少这些 Python 包时对应增强预览会回退到基础路径或报错，不影响基础对话与文件卡片展示。
- **文件预览增强（可选）**：部分 PDF 页面渲染、Office/Excel 精确预览调用本机 `python`（Windows 上部分格式还会通过 Office COM）；缺少 Python/Office/依赖时对应预览可能失败或回退为基础预览，不影响基础对话。图标已随仓库提供，无需生成。
- **视频缩略图（可选）**：`ffmpeg`（或设置 `FFMPEG_PATH`）。
- **大文件通道（可选但推荐）**：Cloudflare R2 绑定 `TEMP_UPLOADS`（`wrangler.jsonc` 中 `multiagent-mobile-uploads`）。不启用 R2 时上传回退到 WebSocket 通道，>600 KB 文件下载会报错「需要 R2 通道完成下载」。

## 5. 常见排查

| 现象 | 排查 |
|---|---|
| `smoke:adapters` 显示 Antigravity 不可用 | 启动 Antigravity Desktop 并登录；确认 `~/.gemini/antigravity/daemon/hub_*.json` 存在且对应进程存活；看桥日志。 |
| Codex 不可用 / 连不上 | `CODEX_WS_URL` 端口是否有 `codex app-server` 监听；用 `codex app-server --help` 核对启动参数；`CODEX_HOME` 是否指向实际数据目录。 |
| Codex 某会话发送被拒 | 桌面端或 CLI 正持有该会话写锁；在电脑端退出该会话/关闭对应 Codex 进程后再试（只读查看仍可用）。 |
| Claude 不可用 | 是否安装的是 Claude Code Desktop **3p**；`%LOCALAPPDATA%\Claude-3p`、`claude.exe`、`claude-code-sessions` 是否存在；看 `smoke:adapters` 输出。 |
| 首页不显示某端会话 | 对应适配器是否 `available: true`；首页是否选中了该 Agent 筛选；`npm run bridge:status` 看 `capabilities`。 |
| 上传文件失败/大文件下载报 R2 | 是否创建并绑定了 `multiagent-mobile-uploads`；Worker Secrets 与 `bridge/.env` 的 `BRIDGE_TOKEN` 是否一致。 |
