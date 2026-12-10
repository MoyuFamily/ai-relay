# AI Relay CLI (`airelay`) 使用指南

`airelay` 是 AI Relay 的本机轻量运行时工具（内置完整可视化 Web 管理后台 `/admin`，零 Docker / 零云端依赖）。它默认在本机启动 `http://127.0.0.1:3147`，完整开放管理后台（`/admin`）以及 OpenAI（`/v1`）、Claude（`/v1/messages`）与 Gemini Native（`/v1beta`）三大协议入口，让 **Claude Code (`cc`)**、**Codex**、**Antigravity (`agy`)** 与 Cursor 等本地工具零延迟直连你聚合的多个中转站。

---

## 1. 安装与验证

### 方式 A：通过 npm / npx 零 clone 运行（推荐）

```bash
# 免安装直接启动本地网关并打开内置 Web 管理后台（http://127.0.0.1:3147/admin）
npx @moyutech/airelay ui

# 或全局安装（提供 airelay 命令）
npm install -g @moyutech/airelay
airelay ui
```

### 方式 A2：通过 Homebrew 安装（macOS / Linux）

```bash
brew install moyufamily/tap/airelay
airelay --help
```

公式仓库：[MoyuFamily/homebrew-tap](https://github.com/MoyuFamily/homebrew-tap)（自动同步最新 npm 版本）。

### 方式 B：从源码安装

```bash
git clone https://github.com/MoyuFamily/ai-relay.git
cd ai-relay
pnpm install

# 注册全局 airelay 命令（也可以直接使用 pnpm run cli -- <command>）
pnpm link --global

# 验证安装
airelay --help
```

> 无需全局链接也可以直接通过仓库脚本运行：`pnpm run local:start` 或 `pnpm run cli -- init`。
> 维护者发版说明见 [docs/RELEASE-FLOW.md](docs/RELEASE-FLOW.md)。

---

## 2. 命令一览

| 命令 | 说明 |
|------|------|
| `airelay ui`（别名 `dashboard`） | 启动本机网关（若未运行）并在浏览器自动打开内置可视化 Web 管理后台（`/admin`） |
| `airelay init` | 交互式初始化向导，优先引导添加第三方中转站或官方 Key，生成 `~/.ai-relay/relay-config.json` |
| `airelay add [--paste <text>]` | 快速新增第三方中转站（支持粘贴 Cherry Studio 链接、NewAPI JSON 或群公告纯文本自动提取 URL 与多个 `sk-` Key） |
| `airelay start [-d] [--open]` / `stop` / `restart` | 启动（`-d` 后台守护，`--open` 打开 `/admin`）、停止或重启本机网关（默认监听 `127.0.0.1:3147`） |
| `airelay logs [-f]` / `status` | 实时查看带颜色的单行路由/故障转移日志，或查看后台 PID 与配置状态 |
| `airelay service <install \| uninstall>` | 一键注册/卸载开机自启服务（macOS `launchd` / Linux `systemd --user`） |
| `airelay run <cc \| codex \| agy>` | **零污染一键启动**（自动拉起后台网关 + 注入作用域环境变量，绝不污染 `~/.zshrc`） |
| `airelay agent:install <cc \| codex \| agy>` | 持久化配置 `~/.claude/settings.json`、`~/.codex/config.toml` 或 `~/.gemini/antigravity-cli/settings.json`（自动备份至 `~/.ai-relay/backups/`，支持 `--cloud <url>`） |
| `airelay agent:doctor <cc \| codex \| agy>` | 一键体检客户端配置与本地网关连通性 |
| `airelay agent:uninstall <cc \| codex \| agy>` | 干净移除 AI Relay 配置块并保留用户原有设置 |
| `airelay test [model]` | 并发测速所有中转站连通性与 TTFT 首字延迟 |
| `airelay balance` | 统一探测 NewAPI/OneAPI、OpenRouter、DeepSeek、SiliconFlow 剩余额度 |
| `airelay connect <url> --code <CODE>` | 一行命令绑定云端/自部署后台、同步配置、启动守护并检测本机 `cc` / `codex` / `agy` |
| `airelay login [cloud-url]` | 浏览器设备授权码登录云端后台（`local:start` / `local:status` 保留兼容） |

`airelay start`（以及兼容别名 `local:start`）支持的参数：
- `-d, --daemon`：后台守护进程模式运行（PID 写入 `~/.ai-relay/relay.pid`，日志输出至 `~/.ai-relay/logs/relay.log`）
- `-c, --config <source>`：指定本地 JSON 配置文件路径或远程快照 URL
- `-p, --port <port>`：自定义监听端口（默认 `3147`）
- `--host <host>`：自定义监听地址（默认 `127.0.0.1`；若设为 `0.0.0.0` 请务必配置 `RELAY_API_KEY`）

---

## 3. 四种配置来源（按优先级从高到低）

`airelay local:start` 会按以下顺序自动解析配置来源：

### 方式 1：命令行显式指定（`--config`）

```bash
cat > relay-config.json << 'EOF'
{
  "version": 1,
  "providers": {
    "openai": {
      "name": "openai",
      "displayName": "OpenAI",
      "baseUrl": "https://api.openai.com/v1",
      "modelPrefixes": ["gpt-"],
      "headerFormat": "openai",
      "envKeyField": "OPENAI_KEYS",
      "apiKeys": ["sk-your-openai-key"]
    },
    "anthropic": {
      "name": "anthropic",
      "displayName": "Anthropic",
      "baseUrl": "https://api.anthropic.com/v1",
      "modelPrefixes": ["claude-"],
      "headerFormat": "anthropic",
      "envKeyField": "CLAUDE_KEYS",
      "apiKeys": ["sk-ant-your-claude-key"]
    }
  },
  "modelAliases": {
    "aliases": { "fast": "gpt-6-luna" },
    "hidden": []
  }
}
EOF

airelay local:start --config ./relay-config.json
```

### 方式 2：环境变量指定配置源（`RELAY_CONFIG_PATH` / `RELAY_CLOUD_URL`）

```bash
export RELAY_CONFIG_PATH=./relay-config.json
airelay local:start
```

### 方式 3：本地默认配置文件（`~/.ai-relay/relay-config.json`）

运行 `airelay init` 可通过交互式向导生成 `~/.ai-relay/relay-config.json`，之后直接执行 `airelay local:start` 即可自动加载。

### 方式 4：绑定云端 / 自部署实例同步配置（推荐已有后台用户）

**推荐方式（v3.3.0 一行接入）**：在已部署后台进入 `/admin/local-relay`，点击 **Generate Connect Command** 生成 10 分钟一次性接入码，在本机终端直接执行：

```bash
npx @moyutech/airelay connect https://your-relay.example.com --code AR-XXXX-XXXX
```

该命令会自动完成：**设备绑定 → 同步全部中转站与密钥 → 启动本地后台守护 → 自动检测本机 `cc` / `codex` / `agy`**。

也支持传统的浏览器设备码登录：

```bash
# 1. 发起设备绑定，按终端提示打开浏览器并输入 Admin Key 批准设备
airelay login https://your-relay.example.com

# 2. 后台启动本机服务（每 30 秒检查配置版本并热更新，每 60 秒上报心跳与聚合用量）
airelay start -d
```

> 默认自动同步上游 Provider Key；如服务端希望禁止向本地设备下发明文 Key，可直接在 `/admin` → **辅助工具 → 运行时配置** 中关闭「允许本地 CLI 同步上游密钥」（或设置环境变量 `ALLOW_LOCAL_KEY_SYNC=false`）。也可以访问后台的 `/admin/local-relay` 页面查看当前在线设备列表与最近心跳时间。

### 方式 5：纯环境变量内联 Key（零配置文件最快启动）

自动扫描环境变量中的 `OPENAI_KEYS`、`CLAUDE_KEYS`、`DEEPSEEK_KEYS`、`XIAOMI_KEYS` 等 `*_KEYS` 变量（支持逗号分隔多 Key 轮换与对应的 `*_BASE_URL`）：

```bash
export OPENAI_KEYS="sk-key-1,sk-key-2"
export CLAUDE_KEYS="sk-ant-key-1"
airelay local:start
```

---

## 4. 本地目录与安全模型

- **Profile 路径**：`~/.ai-relay/config.json`（权限 `0600`，保存 `deviceName`、`listenHost`、`listenPort` 以及可选的 `cloudUrl` / `deviceId` / `deviceToken`）。
- **本地多中转配置**：`~/.ai-relay/relay-config.json`（由 `airelay init` / `airelay add` 管理，支持为每个站点配置 `tier`、`weight`、`priceMultiplier`、`modelMapping` 与 `enabled`）。
- **守护进程与日志**：`~/.ai-relay/relay.pid` 与 `~/.ai-relay/logs/relay.log`（超过 5MB 自动轮转，通过 `airelay logs -f` 实时查看带颜色的转发与故障转移日志）。
- **备份目录**：`~/.ai-relay/backups/`（执行 `agent:install` / `agent:uninstall` 修改客户端配置前自动生成带时间戳备份）。
- **请求鉴权**：
  - 当监听回环地址（`127.0.0.1` / `localhost` / `::1`）且未设置 `RELAY_API_KEY` 时，允许本机工具免密或使用任意占位 Key 直接调用。
  - 若设置了 `RELAY_API_KEY`，或将 `--host` 暴露到非回环网卡（如 `0.0.0.0`），服务端会强制校验 `Authorization: Bearer <key>`、`X-API-Key` 或 `x-goog-api-key` / `?key=`。
- **云端同步安全**：`/api/local/config/version` 与 `/api/local/config/snapshot` 均要求有效的设备令牌（`deviceToken`）或 Admin 密钥鉴权，设备授权码与 `connect-code` 均强制一次性消费。

---

## 5. 本地接口验证

默认端口为 `3147`：

```bash
# 1. 健康检查
curl http://127.0.0.1:3147/health

# 2. 查看可用模型列表
curl http://127.0.0.1:3147/v1/models

# 3. 测试 OpenAI Chat Completions
curl http://127.0.0.1:3147/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Hello!"}]}'

# 4. 测试 Anthropic Messages
curl http://127.0.0.1:3147/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":512,"messages":[{"role":"user","content":"Hello!"}]}'

# 5. 测试 OpenAI Responses API
curl http://127.0.0.1:3147/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6.2-sol","input":"Hello!"}'

# 6. 测试 Gemini Native API (/v1beta，供 Antigravity CLI / Gemini SDK 使用)
curl "http://127.0.0.1:3147/v1beta/models/gemini-4-argon:generateContent" \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: local-relay" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello!"}]}]}'
```

---

## 6. 接入本地 AI 编程工具（Claude Code / Codex / Antigravity）

### 方式 A：零污染一键启动（推荐，绝不改动 `~/.zshrc` 或全局配置）

```bash
# 若本地网关未运行，会自动以守护进程模式拉起，并仅向当前子进程注入环境变量
airelay run cc                     # Claude Code (/v1/messages)
airelay run codex                  # Codex CLI (/v1/responses)
airelay run agy                    # Antigravity CLI (/v1beta Gemini Native)

# 也可直连云端 / VPS 实例，无需启动本地网关：
airelay run cc --cloud https://your-relay.example.com --key YOUR_ACCESS_KEY
```

### 方式 B：持久化配置（写入客户端原生配置文件，自动备份 + 一键体检/卸载）

```bash
# 1. Claude Code（写入 ~/.claude/settings.json 的 env 块）
airelay agent:install cc
airelay agent:doctor cc

# 2. Codex CLI（写入 ~/.codex/config.toml 的 [model_providers.ai-relay-local]）
airelay agent:install codex
airelay agent:doctor codex

# 3. Antigravity CLI（写入 ~/.gemini/antigravity-cli/settings.json 的 modelProvider 与 customModelsConfig）
airelay agent:install agy
airelay agent:doctor agy

# 均支持 --dry-run 预览、--cloud <url> 直连云端，以及无损移除：
airelay agent:uninstall <cc | codex | agy>
```

agy 的模型配置使用 `customModelsConfig.customModels` 映射表，`modelName` 保存原始模型 ID，并指定 `apiProvider: "API_PROVIDER_GOOGLE_GEMINI"`。升级后重新运行 `airelay agent:install agy` 可迁移旧数组配置，并沿用此前注册的 AI Relay 模型。`--models` 可指定新的模型列表，已有用户模型会保留。

通过 `airelay run agy` 启动时会自动注入 `GEMINI_API_KEY` 和 `GOOGLE_GEMINI_BASE_URL`。直连云端时使用 `airelay run agy --cloud https://your-relay.example.com --key YOUR_ACCESS_KEY`。手动启动 agy 时需设置这两个环境变量，根地址例如 `https://your-relay.example.com`，SDK 会追加 `/v1beta`。模型 ID 支持 `供应商::模型` 和含 `/` 的名称。

### 方式 C：多中转日常运维（快速添站 / 测速 / 查余额 / 开机自启）

```bash
airelay add                        # 粘贴任意中转站 URL + sk- Key / Cherry Studio 链接 / NewAPI JSON
airelay test [model]               # 并发测试所有中转站连通性与 TTFT 首字延迟
airelay balance                    # 统一查看 NewAPI/OneAPI、OpenRouter、DeepSeek、SiliconFlow 剩余额度
airelay service install            # 注册 macOS launchd / Linux systemd --user 开机自启
airelay logs -f                    # 实时查看单行彩色转发与自动故障转移日志
```

---

## 7. Shell 自动补全

仓库内置了 Bash 与 Zsh 补全脚本：

```bash
# Zsh
echo "source $(pwd)/cli/completions.zsh" >> ~/.zshrc
source ~/.zshrc

# Bash
echo "source $(pwd)/cli/completions.sh" >> ~/.bashrc
source ~/.bashrc
```

卸载全局链接：

```bash
npm unlink -g airelay
```
