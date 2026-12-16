# ❓ 常见问题 (FAQ)

使用与部署 AI Relay 过程中的常见问题与排查方法。

---

## 1. 部署与环境配置

### Vercel 关联 Upstash for Redis 后 `/admin` 仍提示需要关联存储或保存失败？

1. **务必重新部署**：如果是部署之后才在 Vercel Dashboard → **Storage** 关联 Upstash for Redis，环境变量不会自动生效到旧部署，需进入 **Deployments** 点击 **Redeploy**。
2. 重新部署完成后打开 `/admin`，会自动进入首次初始化页生成并锁定随机访问密钥（无需提前手动填 `RELAY_API_KEY`）。
3. AI Relay 同时自动兼容新版 Vercel Marketplace 默认注入的 `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` 以及旧版 `KV_REST_API_URL` / `KV_REST_API_TOKEN`。

---

### Cloudflare Workers 一键部署后如何初始化？需要手动建表或配环境变量吗？

1. **无需手动配变量或建表**：通过 README 中的 Cloudflare Workers 一键部署按钮会自动新建并绑定 KV 与 D1，首次请求时自动幂等创建全部 D1 数据表。
2. **首次初始化**：部署上线后直接打开 `/admin`，复制页面自动生成的随机访问密钥并点击锁定，即可进入后台添加上游 API Key。
3. **验证服务状态**：添加上游 Provider Key 之前，`GET /health` 返回 `503 degraded` 属正常现象，请使用 `GET /health?liveness=1` 确认服务存活。

---

### 忘记首次初始化生成的访问密钥怎么办？

直接在你部署平台的环境变量/密钥设置中配置新的 `RELAY_API_KEY`（或单独配置 `RELAY_ADMIN_KEY`）并重新部署即可覆盖首次初始化的密钥：
- **Cloudflare Workers**：Worker 的 **Settings → Variables and Secrets** 添加 `RELAY_API_KEY` 并重新部署。
- **Vercel**：项目 **Settings → Environment Variables** 添加 `RELAY_API_KEY` 后点击 **Redeploy**。
- **Docker 自部署**：在 `.env` 或容器启动参数中传入 `-e RELAY_API_KEY=...` 并重启容器。
- **旧版 Cloudflare Pages + GitHub Actions 用户**：在仓库 **Settings → Secrets and variables → Actions** 更新 `RELAY_API_KEY` 后重新触发 `Deploy to Cloudflare Pages` 工作流。

---

### Docker / Coolify / Kubernetes 自部署容器为何需要 `/health?liveness=1`？

- 默认 `GET /health` 是**业务就绪探针 (Readiness)**：当尚未配置任何可用上游 Provider Key 时，它会返回 HTTP `503`（`status: "degraded"`），用于提醒外部监控当前无可用上游密钥。
- 如果刚启动全新容器、准备稍后进入 `/admin` 网页完成初始化，容器编排器的存活检查（Liveness）应使用 `GET /health?liveness=1`（仓库内置 `Dockerfile` 已默认配置）。该参数只要 Node.js 服务正常响应即返回 HTTP `200`（`status: "unconfigured"`），避免空密钥阶段被容器平台误判重启。

---

### 自部署单机磁盘模式与 PostgreSQL 模式如何选择与切换？

- **单机磁盘模式（推荐个人自部署）**：无需配置 `DATABASE_URL`，直接挂载 `/app/data` 目录（`docker compose up -d` 默认行为），所有配置与统计都会原子持久化到 `/app/data/kv-store.json`。
- **PostgreSQL 模式**：设置 `DATABASE_URL=postgresql://user:pass@host:5432/dbname`，服务启动时会自动创建所有数据表与索引，无需手动跑迁移脚本。
- **数据迁移**：在旧实例 `/admin` 导出「配置备份」与「统计备份」JSON，切换到新存储后再导入即可完整迁移。

---

## 2. 接口调用与鉴权

### 请求 `/v1/*` 返回 `401 Unauthorized`

1. 检查请求头是否携带了正确的访问密钥（首次初始化生成或 `RELAY_API_KEY`）：
   - OpenAI 格式：`Authorization: Bearer <your-access-key>`
   - Anthropic / 通用格式：`x-api-key: <your-access-key>`
2. 如需给不同设备/客户端分配多个独立调用密钥，无需重启或重部署，直接到 `/admin` → **辅助工具 → 运行时配置** 中添加额外客户端密钥（或用英文逗号在 `RELAY_API_KEY` 中分隔）。
3. 若使用的是后台签发的 `rk_temp.` 临时密钥，检查该密钥是否已过期、超出调用次数上限或请求了不在白名单内的模型。

---

### 请求返回 `504 Gateway Timeout`

- **Cloudflare Workers** 默认上游超时为 `90000ms`（90 秒）；**Vercel Fluid Compute** 默认上游超时为 `240000ms`（4 分钟，匹配 `300s` 函数上限）；**Docker / VPS 自部署与本地 CLI** 默认上游超时为 `300000ms`（5 分钟）。
- 如需进一步调整、开启超时自动切入 Fallback 链路或关闭超时限制，可直接到 `/admin` → **辅助工具 → 运行时配置** 中修改「上游超时时间」或「超时自动切换备选 Provider」实时生效（设为 `0` 关闭限制），无需修改环境变量或重新部署。

---

## 3. 本地 CLI (`airelay`) 与 `cc` / `codex` / `agy`

### 运行 `airelay` 提示 `command not found`

1. 推荐直接通过 npm 安装全局命令：`npm install -g @moyutech/airelay`（或免安装直接用 `npx @moyutech/airelay <command>`）。
2. 从源码开发时可在项目根目录执行 `pnpm install && pnpm link --global`，或运行 `pnpm run cli -- --help`。

---

### 如何在本机零污染接入 Claude Code (`cc`)、Codex 和 Antigravity (`agy`)？

- **零污染启动（推荐）**：直接运行 `airelay run cc`、`airelay run codex` 或 `airelay run agy`。AI Relay 会自动检查并拉起本地后台守护进程（`http://127.0.0.1:3147`），仅向子进程注入对应环境变量，不修改 `~/.zshrc`。
- **持久化配置**：执行 `airelay agent:install <cc | codex | agy>` 自动将配置写入各自原生配置文件（`~/.claude/settings.json`、`~/.codex/config.toml`、`~/.gemini/antigravity-cli/settings.json`），修改前自动备份至 `~/.ai-relay/backups/`；随时可用 `airelay agent:doctor` 体检或 `airelay agent:uninstall` 无损还原。
- **后台常驻与开机自启**：运行 `airelay start -d`（后台运行）、`airelay logs -f`（实时看路由与故障转移日志）或 `airelay service install`（macOS `launchd` / Linux `systemd --user`）。

---

### `airelay start` 默认监听哪个端口？配置文件在哪里？

- **默认监听地址**：`http://127.0.0.1:3147`（同时开放 `/v1` OpenAI、`/v1/messages` Claude 与 `/v1beta` Gemini Native，可通过 `--port` 与 `--host` 修改）。
- **本机目录**：`~/.ai-relay/config.json`（Profile）、`~/.ai-relay/relay-config.json`（由 `airelay init` / `airelay add` 管理）与 `~/.ai-relay/logs/relay.log`（守护日志）。
- **连通性自检**：
  ```bash
  curl http://127.0.0.1:3147/health
  airelay status
  airelay test
  ```

---

### `airelay connect` / `airelay login` 设备绑定失败或提示未配置密钥？

1. 远端实例只要已完成 `/admin` 首次初始化（或配置了 `RELAY_API_KEY` / `DEVICE_TOKEN_SECRET`）即可使用设备绑定。
2. 推荐直接在后台 `/admin/local-relay` 点击 **Generate Connect Command**，复制 `npx @moyutech/airelay connect <url> --code AR-XXXX-XXXX` 在本机一行完成绑定与启动（一次性接入码 10 分钟有效）。
3. 若远端位于 Nginx / Caddy 等反向代理之后，可在 `/admin` → **辅助工具 → 运行时配置** 中填写「对外访问地址」（或设置 `DEPLOY_URL=https://你的域名`），并确保反代传递 `X-Forwarded-Proto` 与 `X-Forwarded-Host` 请求头。

---

## 4. 多中转站聚合、分层路由与余额探测

### Tier 1 / 2 / 3 分层路由、`provider/model` 点名与 402/401 自动摘除是如何工作的？

- **自动同模型池与 Tier 分层**：当你配置了多家支持同一模型（如 `claude-sonnet-5-5`）的中转站时，可在后台为站点设置 `Tier 1`（优先消费，如公益/低价站）、`Tier 2`（常规主力）与 `Tier 3`（兜底保障，如官方 Key）。请求会按 **优先级规则 → Tier 1 → Tier 2 → Tier 3** 顺序路由，同层多站按 `weight` 加权轮询；一旦前序站点失败或密钥耗尽，自动无缝切到下一站点并累计到概览页的「自动兜底救回」统计。
- **多 Key 选择策略（加权轮询 vs `fill-first` 优先用满）**：每个 Provider 默认使用 `round-robin`（按单 Key 权重轮询）。若希望在多轮对话中尽量命中同一个上游账号的 Prompt Caching，可在后台该站点配置页或 `PATCH /api/admin/providers` 中将 `keyStrategy` 设为 `fill-first`：系统会严格按 Key 列表顺序使用第一个可用密钥（忽略单 Key 权重，支持通过 `↑`/`↓` 或 `PUT /api/admin/providers/:provider/keys` 调整顺序），冷却、耗尽或失效时自动顺延，**冷却到期后立即切回靠前的密钥**。在 Cloudflare Workers 上，稳态时多 isolate 会自然收敛到同一个首 Key；但 `429`/`5xx` 冷却仅存于各自 isolate 内存（不写 KV），因此不同 isolate 发生限流或切回的时刻可能略有错峰（`402`/`401` 摘除与顺序变更则会持久化并随缓存 TTL 与 KV 最终一致性同步）。
- **显式固定路由（绕过自动选路）**：自定义中转站支持 `site_a/claude-sonnet-5-5`，内置与自定义站点均支持 `openai::gpt-6-luna` 语法，强制指定发往某个站点（不会破坏 OpenRouter 的 `openai/...` 前缀）。
- **智能错误分诊**：
  - `429`：优先遵守上游 `Retry-After` 响应头，否则按单 Key 指数退避冷却（`30s → 120s → 600s`）；若错误体明确提示额度/余额耗尽，直接标记为 `exhausted`。
  - `402` / 额度耗尽：自动将对应 Key 标记为 `exhausted` 并移出轮换池，触发去重 Webhook 告警，同时秒切同模型池下一节点。
  - `401`：自动标记为 `invalid` 并移出轮换池 + Webhook 告警；在后台密钥列表中可一键点击「♻️ 恢复」重新加入轮换。

---

### 哪些中转站支持统一余额探测与低余额告警？

- 自动识别并探测 **NewAPI / OneAPI / VoAPI**（`/v1/dashboard/billing/subscription` + `/usage`）、**OpenRouter**（`/api/v1/auth/key`）、**DeepSeek**（`/user/balance`）与 **SiliconFlow**（`/v1/user/info`），结果缓存 10 分钟；对没有公开查余额接口的站点（如 OpenAI/Anthropic 官方直连）会优雅显示 `N/A` 而不会报错。
- 在后台 **Provider 列表** 点击「💰 探测全部余额」，或在本机运行 `airelay balance` 即可一键查看。
- 配置环境变量 `RELAY_LOW_BALANCE_THRESHOLD_USD=2` 后，定时任务 `/api/cron/probe` 会在 USD 余额低于阈值时自动发送去重 Webhook 告警（企微/飞书/钉钉/Slack）。

---

## 5. 选型对比与公开演示模式

### AI Relay 与 New API / LiteLLM / OpenRouter 有什么区别？

- **vs New API / One API**：New API 偏向「多租户商业中转站 / 分销平台」（计费、充值、用户体系），通常需要自备 VPS + MySQL/Redis；**AI Relay 专注个人与小团队自用网关**，无商业化包袱，支持 30 秒 0 元部署到 Cloudflare Workers / Vercel（也可单容器 Docker 无数据库自托管），并支持一键导入 NewAPI 频道 JSON 与 Cherry Studio 链接。
- **vs LiteLLM**：LiteLLM 面向企业级与 Python 生态，功能庞大且资源占用较高；AI Relay 基于 TypeScript / Edge-native 架构，冷启动快、内存极轻、自带完整可视化后台与 OpenAI ↔ Anthropic 双向流式协议转换。
- **vs OpenRouter**：OpenRouter 托管聚合免部署但需支付平台抽成且依赖单一上游；AI Relay 让你把散落的官方 Key、公益站与中转渠道合并为一个高可用入口，密钥完全掌握在自己手里。

---

### `/demo` 在线只读演示页会影响我自己的 `/admin` 后台或密钥吗？

完全不会。`/demo` 与 `/api/demo/*` 是开箱即用的独立只读模拟沙盒，无需任何额外环境变量：

- **零真实数据接触**：`/api/demo/*` 只返回内置模拟数据，不读取真实存储、环境变量或上游 Key，也不发起任何上游请求；所有写操作均返回 `403 demo_read_only`。
- **真实服务完全独立**：`/admin`、`/api/admin/*`、`/v1/*` 与 `/api/cron/*` 保持原有密钥鉴权与生产数据，不受任何影响。部署完成后可直接把 `https://你的域名/demo` 分享给他人预览。

---

## 6. 获取更多帮助

如果以上内容未能解决你的问题，欢迎前往 [GitHub Issues](https://github.com/MoyuFamily/ai-relay/issues) 提交反馈，并附上部署方式（Vercel / Cloudflare / Docker 自部署 / 本地 CLI）、复现步骤与脱敏后的错误日志。
