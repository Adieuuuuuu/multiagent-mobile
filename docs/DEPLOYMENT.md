# 部署指南（Cloudflare + 域名 + Computer Use / CUA Driver）

## 1. 先选方案

| 方案 | 适合 | 费用/账号 | 说明 |
|---|---|---|---|
| **A. 本地试用** | 先在本机浏览器看效果 | 无 | 仅 `127.0.0.1`；手机远程访问不属于此方案 |
| **B. Cloudflare + `*.workers.dev`** | 快速跑通、暂时不买域名 | 需要 Cloudflare 账号；按 Cloudflare 套餐/用量政策 | 部署后拿到 `https://multiagent-mobile.<子域>.workers.dev`；中国大陆网络直连可能不稳定 |
| **C. Cloudflare + 自有域名（推荐日常手机使用）** | 手机长期使用 | 需要 Cloudflare 账号 + 用户自有域名（域名/续费/注册商费用由用户负责） | 域名 DNS 托管在 Cloudflare；在 Worker 控制台绑定自定义域；实际可达性仍取决于用户网络环境 |
| D. 其他云（阿里云/腾讯云/VPS 等） | 用户明确要求 | — | **当前代码不支持**：后端依赖 Cloudflare Workers + Durable Objects，需要重写后端，不能靠改配置完成。先向用户说明，不要擅自重写或假装已支持 |

R2（`TEMP_UPLOADS`）是可选的增强：启用后上传大文件与下载 >600 KB 文件走 R2 中转；不启用时上传回退到 WebSocket 通道，但 >600 KB 文件下载会报错。开通 R2 需要用户在 Cloudflare 激活 R2 订阅（可能需要绑定付款方式、同意计费条款）；是否开通、是否接受费用由用户本人决定。

> 套餐提醒：代码使用 SQLite-backed Durable Object（`new_sqlite_classes`）。Cloudflare 对 Workers / Durable Objects 的免费额度与付费要求可能调整；若部署或控制台提示需要升级套餐，暂停并让用户决定，不要替用户付款或点同意。

---

## 2. 部署前检查

```powershell
npm ci
npm run check
npm run build
npx wrangler deploy --dry-run --outdir .wrangler/dry-run   # 校验配置与打包，不需要登录
npm run set-passcode      # 生成 .dev.vars 与 bridge/.env；不要提交/打印这些文件
npx wrangler login        # 用户自己在浏览器完成登录；或由用户在本机设置 CLOUDFLARE_API_TOKEN 环境变量
npx wrangler whoami
```

- 确认当前登录的是**用户自己的** Cloudflare 账号（`whoami`）；不要对别人的账号部署。
- `wrangler.jsonc` 里的 Worker 名为 `multiagent-mobile`，R2 桶名为 `multiagent-mobile-uploads`。如用户已有同名资源，先确认归属再复用/改名，不要覆盖未知资源。

---

## 3. 创建 R2（推荐；用户同意后）

```powershell
npx wrangler r2 bucket list
npx wrangler r2 bucket create multiagent-mobile-uploads
npx wrangler r2 bucket lifecycle add multiagent-mobile-uploads --name expire-temp-24h --expire-days 1 --abort-multipart-days 1
```

- 如果 `wrangler r2 bucket lifecycle add` 参数因版本不同而报错，先 `npx wrangler r2 bucket lifecycle add --help` 再执行等价配置（目标是让临时对象 1 天自动过期，并清理未完成的 multipart）。
- 如果报错提示 R2 未开通（如 `code 10042`）：请用户在 Cloudflare Dashboard 的 R2 Object Storage 页面自行开通（涉及付款方式/计费条款，用户操作或确认），再重试。
- **如果用户不启用 R2**：先征得同意，删除 `wrangler.jsonc` 中的 `r2_buckets` 段并保存，再部署；在交付中说明限制（大文件下载不可用、上传走较慢回退）。

---

## 4. 部署 Worker 与 Secrets

```powershell
npm run build
npx wrangler deploy
npx wrangler secret bulk .dev.vars --name multiagent-mobile
npx wrangler secret list --name multiagent-mobile
```

- `wrangler.jsonc` 故意省略 `routes`，不要在 `wrangler.jsonc` 里加路由；自定义域名通过控制台绑定。
- `secret bulk` 把 `.dev.vars` 的三个键写入 Worker Secrets：`APP_PASSCODE`、`SESSION_SECRET`、`BRIDGE_TOKEN`。确认 `secret list` 只显示名称（不显示值）且三项齐全。
- 部署输出会给出默认地址（通常是 `https://multiagent-mobile.<子域>.workers.dev`）。如果账号尚未设置 workers.dev 子域，Cloudflare 会提示在控制台设置；这是用户账号级设置，先确认后再操作。
- 后续更新前端/后端：重新 `npm run build && npx wrangler deploy`；更新密钥：重跑 `npx wrangler secret bulk .dev.vars --name multiagent-mobile`。Worker 更新会让云端 WebSocket 短暂重连，桌面桥与前端会自动恢复；部署本身不会杀桌面桥进程或桌面端回合。

### 上线后的基础核验

```powershell
curl.exe -s https://<host>/api/health
# 期望：{"ok":true,"service":"multiagent-mobile","ts":...}

curl.exe -s -o NUL -w "%{http_code}" https://<host>/api/state
# 未登录期望：401

curl.exe -s -o NUL -w "%{http_code}" https://<host>/manifest.webmanifest
# 期望：200

curl.exe -s https://<host>/sw.js | Select-String "CACHE_NAME"
# 期望含 multiagent-mobile-v68（或你构建时更新后的版本）
```

如果使用自定义域名，额外确认 HTTPS 证书已生效、`https://<自定义域名>/api/health` 可达；中国大陆网络建议用手机真实网络（不挂代理）测试一次，实际可达性因地区和运营商而异。

---

## 5. 绑定自定义域名（方案 C）

域名选择由用户决定（自有域名、或新注册；注册商/注册费用/账号都是用户自己的选择与付款）。Agent 可以用 Computer Use 协助操作面板，但不能替用户付款或接受未知条款。

步骤（界面文案可能更新，以 Cloudflare 当前页面为准）：

1. **让域名进入 Cloudflare**：在 Cloudflare Dashboard → Websites/Add a domain 添加该域名；到域名注册商处把 Nameservers 改为 Cloudflare 分配的值；等待 Cloudflare 显示 Active（DNS 传播可能需要一段时间）。
2. **绑定到 Worker**：Workers & Pages → `multiagent-mobile` → Settings → Domains & Routes → Add → **Custom Domain** → 输入完整域名（如 `multiagent.你的域名.com`）→ 确认。
3. **等待证书与 DNS 生效**，然后无代理直连验证：
   ```powershell
   curl.exe -s https://<自定义域名>/api/health
   curl.exe -s -o NUL -w "%{http_code}" https://<自定义域名>/api/state
   ```
4. 把 `bridge/.env` 的 `CLOUD_WS_URL` 改为 `wss://<自定义域名>/api/bridge/ws`；`npm run bridge:restart`（有运行中回合时用 `bridge:down`/`bridge:up` 或加 `--force` 需用户同意）；`npm run pair -- --url https://<自定义域名>` 生成新配对链接。

> 只改动与本项目 Worker 相关的域名绑定/DNS；不要改用户同账号下其他站点、子域、Worker 或邮箱记录（MX/TXT 等）。删除/解绑/更换 NS 前必须确认目标并由用户同意。

---

## 6. Computer Use 与 CUA Driver

### 何时用

需要操作 Cloudflare 控制台（R2 开通、workers.dev 子域、自定义域名绑定、查看账号状态）或域名注册商/DNS 面板时，如果当前 Agent 已有 Computer Use / 浏览器自动化工具（如 Chrome DevTools MCP、Playwright、computer-use MCP、cua-driver），直接用它操作，避免让用户手动找按钮。

### 没有时：安装 CUA Driver

先征得用户同意，再按当前系统安装（来源：trycua/cua，开源 MIT）：

- 官网：<https://cua.ai/cua-driver>
- 快速上手：<https://cua.ai/docs/cua-driver/quickstart>
- GitHub：<https://github.com/trycua/cua/tree/main/libs/cua-driver>
- Windows：
  ```powershell
  irm https://cua.ai/driver/install.ps1 | iex
  ```
- macOS / Linux：
  ```bash
  /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"
  ```

安装后连接当前 Agent：

```powershell
cua-driver connect --client claude     # 支持 claude / codex / cursor / droid
# 或生成对应客户端配置：
cua-driver mcp-config --client <你的客户端>
```

若当前 Agent 不在 `connect` 支持列表内，用 `cua-driver mcp-config --help` 查看支持项，或按通用 MCP stdio 配置（命令：`cua-driver mcp`）。配置后若当前会话看不到新工具，请用户重启/重载 Agent 会话再继续。

### 使用边界（必须遵守）

- 只在用户本人账号、用户本人电脑上操作；登录、二次验证、付款、勾选协议由用户亲自完成。
- 付费/订阅/升级（买域名、激活 R2、绑定付款方式、升级 Workers 套餐）必须先获得用户明确同意。
- 不修改/删除其他项目、Worker、域名、DNS 记录；不绕过验证码或权限提示。
- 界面操作后必须用 `wrangler` / `gh` / `curl` / API 回读真实状态确认结果。
- 用户拒绝安装或安装失败时，给出手动控制台步骤清单，用户完成后继续用命令行验收。

---

## 7. 连接桌面桥并配对

```powershell
# 1) 编辑 bridge/.env（未追踪）
#    CLOUD_WS_URL=wss://<你的域名>/api/bridge/ws
#    BRIDGE_TOKEN=<与 Worker Secret 相同>
#    HOST_NAME 可选；CODEX_WS_URL 默认 ws://127.0.0.1:14567

# 2) 确认桌面端运行中，并只读检查适配器
npm run smoke:adapters

# 3) 启动/更新桥
npm run bridge:up        # 或 npm run bridge:restart
npm run bridge:status    # health 应 cloudConnected: true

# 4) 生成手机配对信息
npm run pair -- --url https://<你的域名>
```

把配对链接与 `.dev.vars` 中的 `APP_PASSCODE` 私密交给用户。手机打开配对链接应自动登录；首页应显示主机在线和真实会话。

---

## 8. 回滚与更新

- **回滚代码**：Cloudflare Dashboard → Worker → Deployments 选择上一个版本回滚，或在本机切回上一版代码后重新 `npm run build && npx wrangler deploy`。
- **更新前端**：改前端时同步递增 `web/public/sw.js` 的 `CACHE_NAME` 版本号，重新构建部署；用户手机 PWA 强退重开或刷新后加载新版本。
- **轮换密钥**：`npm run set-passcode`（或替换 `.dev.vars` 中的值）→ `npx wrangler secret bulk .dev.vars --name multiagent-mobile` → 更新 `bridge/.env` 中 `BRIDGE_TOKEN`（如变了）→ 重启桥 → 重新配对。
- **停止/清理**：`npm run bridge:down` 停止桌面桥（有运行中回合会拒绝）。删除 Cloudflare Worker/DO/R2 桶会永久丢失云端快照/临时对象，必须先经用户明确同意。

## 9. 常见问题

| 问题 | 处理 |
|---|---|
| `wrangler deploy` 报 R2 桶不存在 / 10042 | 未创建桶或 R2 未开通；按第 3 步创建，或经用户同意移除 `r2_buckets` 绑定。 |
| 首页显示桥离线 | `npm run bridge:status` 看 `cloudConnected`；核对 `CLOUD_WS_URL` 是 `wss://` 且指向正确域名、`BRIDGE_TOKEN` 与 Worker Secret 一致；看 `npm run bridge:logs`。 |
| 手机打开配对链接又要求登录 | 确认 `APP_PASSCODE` 与 `SESSION_SECRET` 已写入最新 Worker Secrets；重新运行 `npm run pair -- --url ...`；旧链接在 `set-passcode` 后会失效。 |
| 自定义域打开 522/证书错误 | DNS/NS 尚未生效或证书仍签发中；等 Cloudflare 显示 Active/Certificate 生效；用 `dig`/`nslookup` 确认域名解析指向 Cloudflare。 |
| 国内手机网络打不开 `workers.dev` | 属于默认域名可达性问题；使用方案 C（绑定自有域名并托管 DNS 到 Cloudflare）后重试，实际可达性因地区/运营商而异。 |
| 手机端能看不能发 | 检查桌面端是否在运行对应会话/持有 Codex 写锁；看 `npm run bridge:logs` 真实错误，不要伪造成功。 |
