# AI Relay — 技术架构设计

> 对应代码基线：`v3.3.0`（个人多中转聚合网关：Cloudflare Workers / Vercel / Docker & VPS 自部署 / 本地 CLI `airelay`）

---

## 1. 设计原则与架构总览

AI Relay 采用**单一核心引擎 + 多平台运行时适配层**架构：所有路由解析、多 Key 轮换、跨协议转换、熔断器、配额控制与安全校验只维护一套核心代码（`src/lib/relay/` 与 `src/lib/providers/`），通过环境自感知层无缝运行在四种部署形态上。

```text
客户端 (OpenAI SDK / Anthropic SDK / Claude Code / Codex / Antigravity agy / Cursor)
   │
   ├─ POST /v1/chat/completions
   ├─ POST /v1/messages  &  POST /v1/messages/count_tokens
   ├─ POST /v1/responses
   ├─ POST /v1beta/models/{model}:generateContent & :streamGenerateContent
   └─ GET  /v1/models    &  GET  /v1/models/:model  &  GET /v1beta/models
   │
   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. 接入与防护层 (src/middleware.ts, src/lib/relay/auth.ts, validation.ts)│
│    - 动态 CORS 校验（Authorization / X-API-Key / X-Goog-Api-Key / Anthropic-*）
│    - 实例并发闸门 (RELAY_MAX_CONCURRENT)                                 │
│    - 常量时间密钥比对 + 无状态 HMAC-SHA256 临时客户端密钥校验             │
│    - O(1) Content-Length 预检 + 请求体 / Base64 图片体积防爆校验          │
├─────────────────────────────────────────────────────────────────────────┤
│ 2. 多中转路由与智能分诊内核 (src/lib/providers/resolver.ts, src/lib/relay/*)
│    - 模型别名、隐藏过滤 & 站点级 modelMapping（虚拟名 → 上游真实 ID）     │
│    - 显式固定路由 (provider/model, provider::model) & 优先级规则          │
│    - 自动同模型聚合池：Tier 1→2→3 升序分层 + 同层权重轮询 + 智能路由      │
│    - 智能 Key 池 (key-pool.ts)：label/enabled/weight/expiresAt/status    │
│      · 429 遵守 Retry-After 或指数冷却 (30s→120s→600s)                   │
│      · 402/额度耗尽 → exhausted 自动摘除；401 → invalid 自动摘除 + 告警  │
│    - 熔断器 (rate-limiter.ts)、防环 Fallback 链 & failoverSaved 统计      │
├─────────────────────────────────────────────────────────────────────────┤
│ 3. 三协议桥接与流式透传层 (transform.ts, gemini-transform.ts, stream-usage.ts)
│    - OpenAI Chat ↔ Anthropic Messages 双向请求/响应/SSE 实时互转        │
│    - Gemini Native (/v1beta) 原生直通或实时翻译转发至 OpenAI 兼容中转站  │
│    - 同协议零拷贝原始请求体直通 (rawBody passthrough)                    │
│    - 零逐块 JSON.parse 的轻量 SSE 字节计量流包装                         │
└──────────┬──────────────────┬────────────────────┬──────────────────────┘
           │                  │                    │
           ▼                  ▼                    ▼
     存储与配置抽象层     可观测性、余额与告警     后台调度层
   (KV / D1 / Disk / PG) (Balance / Logs / Webhook)(Vercel / CF / 内置 Cron)
```

---

## 2. 目录结构（与最新代码严格对齐）

```text
ai-relay/
├── src/
│   ├── middleware.ts                     # /v1/* 动态 CORS 预检与实例级并发限制
│   ├── instrumentation.ts                # Next.js Node 服务启动钩子（激活自部署调度器）
│   ├── app/
│   │   ├── page.tsx / Homepage.tsx       # 状态首页与快速接入引导
│   │   ├── health/route.ts               # 就绪探针 (/health) 与容器存活探针 (?liveness=1)
│   │   ├── v1/
│   │   │   ├── chat/completions/route.ts # OpenAI Chat Completions 兼容端点
│   │   │   ├── messages/route.ts         # Anthropic Messages 原生端点
│   │   │   ├── messages/count_tokens/    # Anthropic Token 计数端点
│   │   │   ├── responses/route.ts        # OpenAI Responses 端点
│   │   │   └── models/                   # 模型列表与单模型详情端点
│   │   ├── v1beta/models/                # Gemini Native 端点 (generateContent / streamGenerateContent / models)
│   │   ├── demo/                         # 零配置只读公开演示控制台 (/demo & /demo/local-relay)
│   │   ├── admin/                        # Web 管理后台（含 /admin/local-relay 一键接入码与设备审批）
│   │   └── api/
│   │       ├── admin/*                   # 后台管理 REST API（Provider/Tier/Key元数据/余额/路由/备份/日志等）
│   │       ├── demo/[[...path]]/         # 隔离的只读模拟演示 API (/api/demo/*)
│   │       ├── cron/*                    # 外部定时触发端点（probe + 低余额检测 / usage / daily-report）
│   │       └── local/*                   # 本地 CLI 一次性 connect-code、设备授权、配置快照同步与用量上报
│   └── lib/
│       ├── admin/                        # 统一配置中心 (admin-config.ts)、首次初始化、运行时配置、CFKVAdapter、鉴权
│       ├── billing/                      # 统一余额探测引擎 (balance.ts: NewAPI/OneAPI/OpenRouter/DeepSeek/SiliconFlow)
│       ├── config-store/                 # ConfigStore 接口与 VercelKV / Postgres 实现
│       ├── db/                           # PostgreSQL 与 Cloudflare D1 幂等自动建表 Schema
│       ├── demo/                         # 纯内存只读演示沙盒数据源
│       ├── health/                       # 上游 Provider 健康探针执行器与存储
│       ├── local/                        # 设备授权令牌哈希与鉴权 (device-auth.ts)
│       ├── observability/                # 按需请求追踪日志（Memory / KV / Postgres）
│       ├── providers/                    # Provider 注册表、自动模型元数据推断、Tier 池解析与 modelMapping
│       ├── relay/                        # 核心转发、多 Key 池与分诊、OpenAI/Claude/Gemini 转换、failoverSaved 统计
│       ├── runtime/                      # 运行时能力识别与自部署后台定时调度器
│       ├── storage/                      # 自部署 FileKVAdapter 与 PostgresKVAdapter
│       ├── usage/                        # 10 字段计量 SDK、BatchUsageRecorder、多后端存储
│       └── webhooks/                     # 企微 / 飞书 / 钉钉 / Slack / 通用 Webhook 推送与去重告警
├── cli/                                  # `airelay` 独立 CLI（daemon / run / cc+codex+agy 适配器 / add / test / balance / connect）
├── migrations/                           # Cloudflare D1 SQLite 增量迁移脚本
├── worker.ts                             # Cloudflare Workers 入口包装（注入 scheduled 定时任务）
├── Dockerfile & docker-compose.yml       # 自部署多阶段容器构建与磁盘/PostgreSQL 编排
├── scripts/
│   ├── build.mjs                         # 跨平台构建入口（WORKERS_CI=1 自动走 OpenNext，其余走 next build）
│   └── ci-local.sh                       # 本地全链路 CI 验收脚本（lint + tsc + vitest + build）
```

---

## 3. 核心数据面链路

### 3.1 鉴权与安全边界 (`src/lib/relay/auth.ts`, `src/lib/admin/auth.ts`)

1. **多头部兼容提取**：同时支持 `Authorization: Bearer <key>`、`X-API-Key: <key>`、`x-goog-api-key: <key>` 以及 Gemini 查询参数 `?key=<key>`（兼容 OpenAI SDK、Claude Code、Antigravity CLI 与 Google GenAI SDK）。
2. **常量时间比对 (`constantTimeEqual`)**：所有静态密钥比对均基于固定长度缓冲区的异或累加，消除时序侧信道风险。
3. **无状态 HMAC-SHA256 临时密钥**：
   - 格式：`rk_temp.<base64url(payload)>.<signature>`，签名密钥按 `RELAY_SIGNING_SECRET -> RELAY_ADMIN_KEY -> RELAY_API_KEY` 派生（无硬编码默认密钥）。
   - 支持过期时间戳、允许模型白名单以及基于 KV 原子计数的调用配额限制。
4. **负载防爆保护 (`src/lib/relay/validation.ts`)**：
   - 在读取请求流前先执行 `Content-Length` 头部 O(1) 预检（默认上限 10MB），拦截超大负载耗尽 Serverless 内存或 Worker CPU。
   - 校验 OpenAI `image_url`、Anthropic `base64` 图片块以及 Responses `input_image` 的单图体积上限（5MB）。

### 3.2 模型解析、智能路由与多级容灾 (`src/lib/providers/resolver.ts`, `src/lib/relay/relay.ts`)

1. **模型别名与隐藏控制**：先通过 `resolveModelAlias()` 将虚拟模型名映射为真实模型，隐藏模型在 `/v1/models` 中自动过滤；站点级 `modelMapping` 负责在转发前改写为各中转站要求的真实上游模型 ID。
2. **多中转站选路优先级**：
   - 显式固定路由（`provider/model` 或 `provider::model`，绕过池选路且不破坏 OpenRouter 前缀）→ 优先级规则（`PriorityRule`）→ 智能路由策略（开启时按延迟/成本/可用性评分）→ 自动同模型池（按 `tier` 升序 `1 → 2 → 3` 分层，同层按 `weight` 加权轮询，自动跳过 `enabled === false` 站点）。
3. **Key 池生命周期与智能分诊 (`key-pool.ts`)**：
   - 内存池与单 Key 元数据（`label`、`enabled`、`weight`、`expiresAt`、`status`）均挂载于 `globalThis`，跳过禁用、过期、已耗尽或失效密钥，每 30 秒通过版本号轻量校验同步（`keyPoolVersionCheckTtlMs` 可配）。
   - **选 Key 策略（`ProviderConfig.keyStrategy` / `ProviderOverride.keyStrategy`）**：默认 `round-robin`（按单 Key `weight` 加权轮询）；可选 `fill-first`（**严格按列表顺序**持续选用第一个未冷却的可用 Key，忽略单 Key `weight`，适合提升多轮对话 Prompt Caching 命中率，可通过 `PUT /api/admin/providers/:provider/keys` 或后台 `↑`/`↓` 调序）。`fill-first` 为**非粘滞**语义：靠前 Key 冷却到期或手动恢复后，下一次请求立即切回；若全部可用 Key 均在冷却中，则选择最早到期的 Key。
   - **Cloudflare Workers 多 isolate 行为**：单 isolate 内共享 `globalThis`；稳态下 `fill-first` 不依赖轮询计数器，多 isolate 天然收敛到同一个首 Key。`cooldowns` 与连续 `429` 计数仅存内存不落库，跨 isolate 冷却与切回时刻各自独立（新 isolate 会在首次失败后本地记冷却并顺延）；而 `exhausted`/`invalid`（`admin:key_meta:*`）、`keyStrategy`（`admin:provider_overrides`）与 Key 顺序（`admin:keys:*`）会持久化并受本地缓存 TTL 与 CF KV 最终一致性约束。注意 `429` 熔断器仍为 Provider 级（连续 5 次 `429` 熔断 2 分钟），并发突发集中打到刚限流的首 Key 时可能提前触发整站熔断。
   - **错误分诊**：`429` 优先遵守 `Retry-After` 响应头，否则按单 Key 指数退避冷却（`30s → 120s → 600s`）；`402` 或错误体包含额度耗尽字样立即标记 `exhausted` 并移出轮换；`401` 立即标记 `invalid` 并移出轮换；两者均异步持久化并通过去重 Webhook 告警；`5xx` 释放 Socket 并冷却轮换。
   - 当上游因默认 SDK UA 返回 HTML 拦截页时，自动切换浏览器兼容 User-Agent 重试一次。
4. **跨中转站自动故障转移与兜底统计**：
   - 若主站点触发熔断或全部可用 Key 失败，依次尝试同模型池剩余站点与配置的 Fallback 链（支持 `provider` 或 `provider:targetModel`），通过 `attemptedProviders` 集合严格阻止循环回退；每次成功救回请求均异步累加 `failoverSaved` 统计并记录最近切换事件。
   - **超时保护不变量**：默认上游超时按平台自适应（Cloudflare `90000ms`、Vercel Fluid Compute `240000ms` 预留 `300s` 函数上限安全窗口、自部署 `300000ms`），并可在 `/admin` → 运行时配置实时调整；一旦单次上游请求达到超时阈值立即返回结构化 `504`（或按配置开启 `fallbackOnTimeout` 切入备选 Provider），避免平台强杀导致客户端收到非预期断连。

### 3.3 跨协议透明转换矩阵 (`src/lib/relay/transform.ts`)

| 客户端接入端点 | 上游 Provider 类型 | 处理方式 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI 兼容 (`headerFormat: 'openai' / 'azure'`) | 原生转发（模型名与请求体未改写时全平台支持 `rawBody` 零重序列化直通） |
| `POST /v1/chat/completions` | Anthropic (`headerFormat: 'anthropic'`) | 自动将 OpenAI 消息/系统提示词/工具定义转为 `/v1/messages`，并将响应或 SSE 流实时转回 OpenAI chunk 格式 |
| `POST /v1/messages` | Anthropic (`headerFormat: 'anthropic'`) | 原生直通 Anthropic Messages API（含 `thinking`、`tool_use`、缓存控制等字段） |
| `POST /v1/messages` | OpenAI 兼容 (`headerFormat: 'openai' / 'azure'`) | 自动将 Anthropic 请求转为 OpenAI Chat Completions，并将响应或流式 delta 实时合成标准 Anthropic SSE 事件流（`message_start` → `content_block_*` → `message_delta` → `message_stop`） |
| `POST /v1/responses` | OpenAI 兼容 | 原生转发至 `/responses` 并提取或估算流式用量 |
| `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` | Google Gemini 原生 (`headerFormat: 'gemini'` 或 `google`) | 原生直通 `/v1beta/models/{model}:generateContent` / `:streamGenerateContent?alt=sse`（零重序列化） |
| `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` | OpenAI 兼容中转站 (`headerFormat: 'openai' / 'azure'`) | `gemini-transform.ts` 自动将 Gemini `contents`/`systemInstruction`/`tools` 转为 OpenAI Chat，并将响应或 SSE 流（`pull()` 背压）转回标准 Gemini Candidate SSE |

---

## 4. 多平台特性与深度优化

| 平台维度 | 关键约束 | 项目内的针对性工程实现 |
|---|---|---|
| **Cloudflare Workers（含旧版 Pages）** | 免费层单请求 ~10ms CPU 预算；单请求最多 6 个并发出站连接；50 次子请求上限；KV 免费版每日仅 1,000 次写入 | 1. 通过请求级 `getCloudflareContext()` 动态获取 `KV` / `DB` 绑定；<br>2. `ensureD1Schema()` 配合 Isolate 级缓存首次幂等建表，请求日志与 Smart Routing 延迟均落盘 D1 避开 KV 写入上限；<br>3. `CFKVAdapter` 实现单 Key 互斥锁、按 Key 归并的 6 并发上限队列以及 `<60s` TTL 自动抬升至 `60s`；<br>4. 流式传输采用零 `JSON.parse` 字节扫描器提取末尾 `usage`，后台写入通过 `ctx.waitUntil` 异步执行；<br>5. 每次错误重试前显式 `res.body.cancel()` 防止占满 6 个并发 Socket；<br>6. `worker.ts` 注入 `scheduled()` 执行健康探测与 D1 历史表清理。 |
| **Vercel Serverless (Fluid Compute)** | `/v1/*` 最大执行时长 `300s`，请求体硬限 `4.5MB`；Upstash 免费 Redis 每日命令数有限 | 1. `BatchUsageRecorder` 内存聚合写入 + Lua 脚本原子更新多维计数，并在流结束后通过 Next.js `after()` 异步刷盘；<br>2. 采样率（`kvUsageSampleRate`、`kvKeyUsageMode`、`kvKeyUsageSampleRate`、`kvErrorDetailSampleRate`）均可在 `/admin` 运行时配置实时调整；<br>3. 客户端断连 `AbortSignal` 级联中止上游连接（返回 `499`）；KV 读取瞬时超时返回 `TIMEOUT_OR_ERROR` 哨兵值，保留上一次健康内存缓存而不误覆盖为空。 |
| **Docker / VPS 自部署** | 无平台托管 Cron；编排器在未配 Key 时易因健康检查 503 重启容器；单机与多实例存储需求分化 | 1. 单机默认启用 `FileKVAdapter`（内存 O(1) 读写 + `0600` 临时文件原子 `rename` 落盘，零外部依赖）；<br>2. 配置 `DATABASE_URL` 时自动切换 `PostgresKVAdapter` + `PostgresUsageStorage`，首次连接幂等自动建表；<br>3. `src/instrumentation.ts` 自动拉起 `self-hosted-scheduler`（定时健康探针、UTC 日报聚合、过期清理、Webhook 推送）；<br>4. `/health?liveness=1` 专供容器编排存活探针。 |
| **本地 CLI (`airelay`)** | 离线可用性、云端配置安全同步、开发机零污染接入 `cc`/`codex`/`agy` | 1. 零依赖预打包发布至 `@moyutech/airelay`，支持 `start -d` 后台守护与 macOS `launchd` / Linux `systemd --user` 开机自启；<br>2. 支持 `airelay connect <url> --code` 一次性接入码与 Device Code 同步，设备令牌经 HMAC-SHA256 哈希存储且一次性消费；<br>3. 内置零污染 `airelay run <cc\|codex\|agy>`、三端持久化适配器（自动备份）以及 `add` / `test` / `balance` 多中转运维命令。 |
