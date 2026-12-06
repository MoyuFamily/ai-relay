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

## 3. 本地 CLI (`airelay`) 相关

### 运行 `airelay` 提示 `command not found`

1. 在项目根目录执行 `pnpm install && pnpm link --global`。
2. 确认 pnpm 全局 bin 目录已加入 `PATH`（可执行 `pnpm bin -g` 查看路径）。
3. 或者无需全局链接，直接在仓库内使用：`pnpm run local:start` 或 `pnpm run cli -- --help`。

---

### `airelay local:start` 默认监听哪个端口？配置文件在哪里？

- **默认监听地址**：`http://127.0.0.1:3147`（可通过 `--port` 与 `--host` 修改）。
- **本机配置目录**：`~/.ai-relay/config.json`（Profile）与 `~/.ai-relay/relay-config.json`（由 `airelay init` 生成）。
- **连通性自检**：
  ```bash
  curl http://127.0.0.1:3147/health
  airelay local:status
  ```

---

### `airelay login` 设备绑定失败或提示未配置密钥？

1. 远端实例只要已完成 `/admin` 首次初始化（或配置了 `RELAY_API_KEY` / `DEVICE_TOKEN_SECRET`）即可使用设备绑定。
2. 打开终端输出的 `/admin/local-relay/verify?code=...` 链接后，输入后台访问密钥点击批准，终端即可在 3 秒内自动完成绑定。
3. 若远端位于 Nginx / Caddy 等反向代理之后，可在 `/admin` → **辅助工具 → 运行时配置** 中填写「对外访问地址」（或设置 `DEPLOY_URL=https://你的域名`），并确保反代传递 `X-Forwarded-Proto` 与 `X-Forwarded-Host` 请求头。

---

## 4. 选型对比与公开演示模式

### AI Relay 与 New API / LiteLLM / OpenRouter 有什么区别？

- **vs New API / One API**：New API 偏向「多租户商业中转站 / 分销平台」（计费、充值、用户体系），通常需要自备 VPS + MySQL/Redis；**AI Relay 专注个人与小团队自用网关**，无商业化包袱，支持 30 秒 0 元部署到 Cloudflare Workers / Vercel（也可单容器 Docker 无数据库自托管），并支持一键导入 NewAPI 频道 JSON 与 Cherry Studio 链接。
- **vs LiteLLM**：LiteLLM 面向企业级与 Python 生态，功能庞大且资源占用较高；AI Relay 基于 TypeScript / Edge-native 架构，冷启动快、内存极轻、自带完整可视化后台与 OpenAI ↔ Anthropic 双向流式协议转换。
- **vs OpenRouter**：OpenRouter 托管聚合免部署但需支付平台抽成且依赖单一上游；AI Relay 让你把散落的官方 Key、公益站与中转渠道合并为一个高可用入口，密钥完全掌握在自己手里。

---

### 如何在现有 VPS 上同时开放公开只读体验页（`/demo`）而不影响真实 `/admin`？

只需在现有实例的环境变量中增加 `ENABLE_PUBLIC_DEMO=true`（也兼容 `RELAY_DEMO_MODE=true`）并重启容器即可：

```bash
docker run -d --name ai-relay --restart unless-stopped \
  -p 3000:3000 \
  -v ai-relay-data:/app/data \
  -e ENABLE_PUBLIC_DEMO=true \
  ghcr.io/moyufamily/ai-relay:latest
```

- **真实服务完全隔离**：`/admin`、`/api/admin/*`、`/v1/*` 与 `/api/cron/*` 保持原有密钥鉴权与生产数据，不受任何影响。
- **公开体验页免登录**：访客打开 `/demo` 即可浏览完整只读控制台（请求全部走隔离的 `/api/demo/*` 模拟接口，不触碰真实数据库/密钥，不发起上游请求）；所有写操作返回 `403 demo_read_only`。

---

## 5. 获取更多帮助

如果以上内容未能解决你的问题，欢迎前往 [GitHub Issues](https://github.com/MoyuFamily/ai-relay/issues) 提交反馈，并附上部署方式（Vercel / Cloudflare / Docker 自部署 / 本地 CLI）、复现步骤与脱敏后的错误日志。
