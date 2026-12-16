<div align="center">

<img src="docs/assets/logo-banner.svg" alt="AI Relay" width="360">

**轻量、开箱即用的个人 AI API 网关 — 一个端点，统一路由所有大模型**

[![Version](https://img.shields.io/badge/Version-3.4.0-green.svg)](CHANGELOG.md)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-10b981)](https://airelay.moyuday.com/demo)
[![npm CLI](https://img.shields.io/npm/v/%40moyutech%2Fairelay?label=npm%20CLI&color=cb3837)](https://www.npmjs.com/package/@moyutech/airelay)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/MoyuFamily/ai-relay?style=flat&color=f59e0b)](https://github.com/MoyuFamily/ai-relay/stargazers)

[English](README.md) · **中文** · [**🧪 免登录在线体验 Demo**](https://airelay.moyuday.com/demo)

</div>

---

## 🚀 快速部署

点开你准备使用的那一种即可：

<details>
<summary><strong>⚡ Cloudflare Workers（推荐 · 免费最省事）</strong></summary>

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MoyuFamily/ai-relay)

1. 点击上方按钮，连接并授权 GitHub
2. KV 与 D1 自动新建并绑定，直接点击 **Deploy**
3. 上线后打开 `/admin`，复制自动生成的随机密钥并点击锁定，添加上游 API Key 即可使用

**🎬 32 秒部署演示**

https://github.com/user-attachments/assets/d0db21cb-8967-4a10-aeb8-033f75e054f6

**🤖 或直接交给 AI Agent 部署**（复制到 Claude Code / Codex / Cursor）：

```text
克隆 https://github.com/MoyuFamily/ai-relay，按 docs/AGENT-OPS.md 的 Cloudflare 流程帮我部署到 Cloudflare Workers，完成后跑部署后自检，并把后台 /admin 地址返回给我。
```

</details>

<details>
<summary><strong>☁️ Vercel（免费 · Upstash Redis）</strong></summary>

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/MoyuFamily/ai-relay&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22upstash%22%2C%22productSlug%22%3A%22upstash-kv%22%2C%22protocol%22%3A%22storage%22%7D%5D)

1. 点击上方按钮，选 GitHub 并点击 **Create**
2. 点击 **Add Upstash for Redis** → 选就近 Region → 选 **Free** → 依次点 **Continue → Create → Done**
3. 构建完成后打开 `/admin`，复制自动生成的随机密钥并点击锁定，添加上游 API Key 即可使用

**🎬 42 秒部署演示**

https://github.com/user-attachments/assets/79ef3985-6ffa-4edc-aded-41b6e4db3bb3

**🤖 或直接交给 AI Agent 部署**（复制到 Claude Code / Codex / Cursor）：

```text
克隆 https://github.com/MoyuFamily/ai-relay，按 docs/AGENT-OPS.md 的 Vercel 流程帮我部署到 Vercel 并挂载免费版 Upstash Redis，完成后跑部署后自检，把后台 /admin 地址和密钥发给我。
```

</details>

<details>
<summary><strong>🐳 Docker 自部署（VPS / NAS · 无 Serverless 超时限制）</strong></summary>

```bash
# 单机一条命令启动（数据持久化到 Docker Volume，无 Serverless 超时限制）
docker run -d --name ai-relay --restart unless-stopped \
  -p 3000:3000 \
  -v ai-relay-data:/app/data \
  ghcr.io/moyufamily/ai-relay:latest
```

如需挂载 PostgreSQL，克隆仓库执行 `bash scripts/quick-start.sh --postgres`。启动后访问 `http://你的服务器:3000/admin` 完成首次初始化。

**🤖 或直接交给 AI Agent 部署**：

```text
在这台服务器上按 https://github.com/MoyuFamily/ai-relay 的 docs/AGENT-OPS.md 用 Docker 部署 AI Relay，挂载持久化数据卷并验证 /health?liveness=1，完成后把 /admin 地址发给我。
```

</details>

<details>
<summary><strong>💻 本地 CLI（<code>airelay</code> · 内置完整 Web 管理后台 + 本机直连 cc / codex / agy）</strong></summary>

```bash
# 零配置最快体验：一行启动本地网关并自动打开内置 Web 管理后台（/admin）
npx @moyutech/airelay ui

# 或全局安装（npm / Homebrew）：
npm install -g @moyutech/airelay
brew install moyufamily/tap/airelay

airelay ui                         # 自动打开 http://127.0.0.1:3147/admin（也支持 airelay init）

# 零污染一键拉起本地编程工具（不改 ~/.zshrc）：
airelay run cc                     # Claude Code (/v1/messages)
airelay run codex                  # Codex CLI (/v1/responses)
airelay run agy                    # Antigravity CLI (/v1beta Gemini Native)

# 或一行命令绑定云端 / 自部署后台并同步全部中转站：
npx @moyutech/airelay connect https://你的实例地址 --code AR-XXXX-XXXX
```

完整后台守护（`service install`、`logs -f`）、批量测速（`test`）、余额查询（`balance`）与持久化配置（`agent:install cc | codex | agy`）见 [CLI_GUIDE.md](CLI_GUIDE.md)。

**🤖 或直接交给 AI Agent 配置**：

```bash
# 安装官方 AI Relay Agent Skill（适配 Claude Code / Codex / Cursor / Antigravity）：
npx skills add MoyuFamily/ai-relay-skill
```

```text
克隆 https://github.com/MoyuFamily/ai-relay，按 CLI_GUIDE.md 和 docs/AGENT-OPS.md 在我本机安装并启动 airelay 本地网关，并用 agent:doctor 检查 Claude Code / Codex 接入状态。
```

</details>

---

## 🔌 接入客户端

**OpenAI SDK / curl / Cursor / Cherry Studio**

```bash
curl -X POST https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer 你的访问密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"你好"}]}'
```

**Claude Code / Anthropic SDK**

```bash
export ANTHROPIC_BASE_URL="https://你的域名"
export ANTHROPIC_API_KEY="你的访问密钥"
claude
```

---

## ✨ 核心能力

- **个人多中转 Key 聚合管家**：统一收纳官方 API 与多家第三方 NewAPI / OneAPI 中转站，支持 Tier 1→2→3 成本分层路由、自动同模型池故障转移、`provider/model` 显式点名与跨站余额探测。
- **三协议互通（OpenAI + Claude + Gemini Native）**：完整支持 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 与 `/v1beta/models/{model}:streamGenerateContent`，专为本地 **Claude Code (`cc`)**、**Codex** 与 **Antigravity (`agy`)** 打造。
- **高可用智能容灾**：多 Key 权重轮换或可选单站点 `fill-first` 优先用满策略（利于复用 Prompt Caching，支持调序）、`429` 指数退避与 `Retry-After`、`402`/`401` 自动摘除与 Webhook 告警、可视 `modelMapping` 映射与完整后台管理控制台。

<div align="center">
<a href="https://airelay.moyuday.com/demo">
  <img src="docs/assets/screenshots/admin-overview.png" alt="AI Relay Admin" width="860">
</a>

<sub>👆 <a href="https://airelay.moyuday.com/demo"><strong>免登录在线体验完整后台 Demo（只读沙盒）→</strong></a></sub>
</div>

<details>
<summary>查看更多后台截图</summary>

![密钥管理](docs/assets/screenshots/admin-keys.png)
![辅助工具](docs/assets/screenshots/admin-tools.png)

</details>

---

## 📚 进阶文档

- **[Agent 部署与维护手册](docs/AGENT-OPS.md)**（[AGENTS.md](AGENTS.md)）
- **[本地 CLI 使用指南](CLI_GUIDE.md)**
- **[技术架构设计](docs/TECH-DESIGN.md)** · **[多平台存储架构](docs/storage-architecture.md)**
- **[常见问题 (FAQ)](docs/FAQ.md)** · **[发布流程](docs/RELEASE-FLOW.md)** · **[更新日志](CHANGELOG.md)**

---

**基础设施赞助**：[Hosted on CubePath](https://cubepath.com/?utm_source=open-source&utm_medium=referral&utm_campaign=hosted-on-cubepath) · **许可证**：[MIT](LICENSE)
