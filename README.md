<div align="center">

<img src="docs/assets/logo-banner.svg" alt="AI Relay" width="360">

**Lightweight personal AI API gateway — one endpoint for all your LLM providers**

[![Version](https://img.shields.io/badge/Version-3.4.0-green.svg)](CHANGELOG.md)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Try%20Now-10b981)](https://airelay.moyuday.com/demo)
[![npm CLI](https://img.shields.io/npm/v/%40moyutech%2Fairelay?label=npm%20CLI&color=cb3837)](https://www.npmjs.com/package/@moyutech/airelay)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/MoyuFamily/ai-relay?style=flat&color=f59e0b)](https://github.com/MoyuFamily/ai-relay/stargazers)

**English** · [中文](README_CN.md) · [**🧪 Live Demo (No Login)**](https://airelay.moyuday.com/demo)

</div>

---

## 🚀 Quick Deploy

Expand only the deployment option you want:

<details>
<summary><strong>⚡ Cloudflare Workers (Recommended · Easiest & Free)</strong></summary>

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MoyuFamily/ai-relay)

1. Click the button above and authorize GitHub
2. KV and D1 are auto-provisioned — simply click **Deploy**
3. Open `/admin`, copy & lock your auto-generated access key, then add your upstream provider keys

**🎬 32s deploy walkthrough**

https://github.com/user-attachments/assets/d0db21cb-8967-4a10-aeb8-033f75e054f6

**🤖 Or let your AI Agent deploy it** (paste into Claude Code / Codex / Cursor):

```text
Clone https://github.com/MoyuFamily/ai-relay, follow the Cloudflare Workers workflow in docs/AGENT-OPS.md to deploy it, run the post-deploy smoke tests, and return my /admin URL.
```

</details>

<details>
<summary><strong>☁️ Vercel (Free · Upstash Redis)</strong></summary>

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/MoyuFamily/ai-relay&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22upstash%22%2C%22productSlug%22%3A%22upstash-kv%22%2C%22protocol%22%3A%22storage%22%7D%5D)

1. Click the button above, choose GitHub, and click **Create**
2. Click **Add Upstash for Redis** → pick a Region → select **Free** → **Continue → Create → Done**
3. Open `/admin`, copy & lock your auto-generated access key, then add your upstream provider keys

**🎬 42s deploy walkthrough**

https://github.com/user-attachments/assets/79ef3985-6ffa-4edc-aded-41b6e4db3bb3

**🤖 Or let your AI Agent deploy it** (paste into Claude Code / Codex / Cursor):

```text
Clone https://github.com/MoyuFamily/ai-relay, follow the Vercel workflow in docs/AGENT-OPS.md to deploy it with free Upstash Redis, run the post-deploy smoke tests, and return my /admin URL and access key.
```

</details>

<details>
<summary><strong>🐳 Self-Host with Docker (VPS / NAS · No Serverless Timeouts)</strong></summary>

```bash
# Single-container quick start (persists to Docker volume, zero external DB needed)
docker run -d --name ai-relay --restart unless-stopped \
  -p 3000:3000 \
  -v ai-relay-data:/app/data \
  ghcr.io/moyufamily/ai-relay:latest
```

To use PostgreSQL storage instead, clone the repo and run `bash scripts/quick-start.sh --postgres`. Then open `http://your-host:3000/admin` to finish first-time setup.

**🤖 Or let your AI Agent deploy it**:

```text
Deploy https://github.com/MoyuFamily/ai-relay on this server using Docker per docs/AGENT-OPS.md, mount persistent storage, verify /health?liveness=1, and return the /admin URL.
```

</details>

<details>
<summary><strong>💻 Run Locally (<code>airelay</code> CLI · Built-in Web Admin Console + Direct Local Gateway)</strong></summary>

```bash
# Fastest zero-config start: launch local gateway + open built-in Web UI (/admin)
npx @moyutech/airelay ui

# Or install globally (npm / Homebrew):
npm install -g @moyutech/airelay
brew install moyufamily/tap/airelay

airelay ui                         # opens http://127.0.0.1:3147/admin (or: airelay init)

# Zero-pollution launch (never modifies ~/.zshrc):
airelay run cc                     # Claude Code (/v1/messages)
airelay run codex                  # Codex CLI (/v1/responses)
airelay run agy                    # Antigravity CLI (/v1beta Gemini Native)

# Or one-line sync with your deployed Admin console:
npx @moyutech/airelay connect https://your-relay.example.com --code AR-XXXX-XXXX
```

See [CLI_GUIDE.md](CLI_GUIDE.md) for daemon management (`service install`, `logs -f`, `test`, `balance`) and persistent agent adapters (`agent:install cc | codex | agy`).

**🤖 Or let your AI Agent set it up**:

```bash
# Install the official AI Relay Agent Skill (Claude Code / Codex / Cursor / Antigravity):
npx skills add MoyuFamily/ai-relay-skill
```

```text
Clone https://github.com/MoyuFamily/ai-relay, install and start the local airelay gateway following CLI_GUIDE.md and docs/AGENT-OPS.md, and verify Claude Code / Codex integration with agent:doctor.
```

</details>

---

## 🔌 Connect Any Client

**OpenAI SDK / curl / Cursor / Cherry Studio**

```bash
curl -X POST https://your-domain/v1/chat/completions \
  -H "Authorization: Bearer YOUR_ACCESS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Hello!"}]}'
```

**Claude Code / Anthropic SDK**

```bash
export ANTHROPIC_BASE_URL="https://your-domain"
export ANTHROPIC_API_KEY="YOUR_ACCESS_KEY"
claude
```

---

## ✨ Highlights

- **Personal Multi-Relay Hub**: Aggregate official APIs and third-party NewAPI / OneAPI relays into one unified endpoint with Tier 1→2→3 cost-priority routing, automatic same-model pools, explicit `provider/model` pinning, and unified balance probing.
- **Tri-Protocol Engine (OpenAI + Claude + Gemini Native)**: Seamless cross-protocol translation across `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, and `/v1beta/models/{model}:streamGenerateContent` — built for **Claude Code (`cc`)**, **Codex**, and **Antigravity (`agy`)**.
- **Built for Reliability**: Multi-key weighted rotation or optional per-provider `fill-first` ordering (for prompt cache reuse, see [docs/AGENT-OPS.md](docs/AGENT-OPS.md)), `429` exponential cooldown / `Retry-After`, automatic `402`/`401` key quarantine + Webhook alerts, cycle-safe failover chains, and full visual Admin Console with 1-click backup/migration.

<div align="center">
<a href="https://airelay.moyuday.com/demo">
  <img src="docs/assets/screenshots/admin-overview.png" alt="AI Relay Admin" width="860">
</a>

<sub>👆 <a href="https://airelay.moyuday.com/demo"><strong>Try the interactive Live Demo (read-only, no login required) →</strong></a></sub>
</div>

<details>
<summary>More Admin screenshots</summary>

![Key Management](docs/assets/screenshots/admin-keys.png)
![Tools](docs/assets/screenshots/admin-tools.png)

</details>

---

## 📚 Documentation

- **[Agent Deployment & Maintenance Runbook](docs/AGENT-OPS.md)** ([AGENTS.md](AGENTS.md))
- **[CLI & Local Relay Guide](CLI_GUIDE.md)**
- **[Technical Design](docs/TECH-DESIGN.md)** · **[Storage Architecture](docs/storage-architecture.md)**
- **[FAQ](docs/FAQ.md)** · **[Release Flow](docs/RELEASE-FLOW.md)** · **[Changelog](CHANGELOG.md)**

---

**Infrastructure Sponsor**: [Hosted on CubePath](https://cubepath.com/?utm_source=open-source&utm_medium=referral&utm_campaign=hosted-on-cubepath) · **License**: [MIT](LICENSE)
