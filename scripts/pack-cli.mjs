#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Standalone npm Package Builder (`airelay`)
// ============================================================
// Produces a self-contained, zero-dependency npm package under `dist-npm/`
// ready for `npm pack` / `npm publish --access public` so users can run:
//   npx @moyutech/airelay init
//   npx @moyutech/airelay local:start
//   npm install -g @moyutech/airelay

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCliWebUi } from './build-cli-web.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outRoot = path.join(rootDir, 'dist-npm');
const distDir = path.join(outRoot, 'dist');
const binDir = path.join(outRoot, 'bin');
const isWindows = process.platform === 'win32';

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

// Optional `--version X.Y.Z` override for tag-driven CI releases
const versionFlagIdx = process.argv.indexOf('--version');
const versionOverride =
  versionFlagIdx !== -1 && process.argv[versionFlagIdx + 1]
    ? process.argv[versionFlagIdx + 1].replace(/^v/, '')
    : null;
const pkgVersion = versionOverride || rootPkg.version;

function resolveEsbuild() {
  const directBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    isWindows ? 'esbuild.cmd' : 'esbuild'
  );
  if (fs.existsSync(directBin)) {
    return { cmd: directBin, prefixArgs: [] };
  }

  // Fallback for strict pnpm CI installs where esbuild is a transitive dep
  const pnpmDir = path.join(rootDir, 'node_modules', '.pnpm');
  if (fs.existsSync(pnpmDir)) {
    const candidates = fs
      .readdirSync(pnpmDir)
      .filter((entry) => entry.startsWith('esbuild@'))
      .sort()
      .reverse();
    for (const entry of candidates) {
      const binFile = path.join(pnpmDir, entry, 'node_modules', 'esbuild', 'bin', isWindows ? 'esbuild.exe' : 'esbuild');
      if (fs.existsSync(binFile)) {
        return { cmd: binFile, prefixArgs: [] };
      }
      const fallbackBin = path.join(pnpmDir, entry, 'node_modules', 'esbuild', 'bin', 'esbuild');
      if (fs.existsSync(fallbackBin)) {
        return { cmd: fallbackBin, prefixArgs: [] };
      }
    }
  }

  console.error('esbuild binary not found in node_modules/.bin/esbuild or node_modules/.pnpm');
  process.exit(1);
}

const esbuild = resolveEsbuild();

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

// Bundle `commander` right into the ESM output so the published CLI has ZERO
// runtime npm dependencies (`npx airelay` stays tiny and fast). Optional server
// storage adapters (Postgres/Drizzle, Vercel KV, Next/Cloudflare) stay external
// because they are only behind lazy dynamic imports unused by local CLI mode.
const result = spawnSync(
  esbuild.cmd,
  [
    ...esbuild.prefixArgs,
    path.join(rootDir, 'cli', 'index.ts'),
    '--bundle',
    '--splitting',
    '--platform=node',
    '--format=esm',
    '--target=node18',
    '--minify-syntax',
    `--define:__AIRELAY_VERSION__=${JSON.stringify(pkgVersion)}`,
    '--banner:js=import { createRequire as __airelayCreateRequire } from "node:module"; const require = __airelayCreateRequire(import.meta.url);',
    '--external:@opennextjs/cloudflare',
    `--alias:@=${path.join(rootDir, 'src')}`,
    `--alias:next/server=${path.join(rootDir, 'cli', 'shims', 'next-server.ts')}`,
    `--alias:drizzle-orm=${path.join(rootDir, 'cli', 'shims', 'optional-server-deps.ts')}`,
    `--alias:drizzle-orm/pg-core=${path.join(rootDir, 'cli', 'shims', 'optional-server-deps.ts')}`,
    `--alias:drizzle-orm/postgres-js=${path.join(rootDir, 'cli', 'shims', 'optional-server-deps.ts')}`,
    `--alias:postgres=${path.join(rootDir, 'cli', 'shims', 'optional-server-deps.ts')}`,
    `--alias:@vercel/kv=${path.join(rootDir, 'cli', 'shims', 'optional-server-deps.ts')}`,
    `--outdir=${distDir}`,
    '--out-extension:.js=.mjs',
  ],
  {
    stdio: 'inherit',
    shell: isWindows,
  }
);

if (result.error || (result.status ?? 0) !== 0) {
  console.error(`Failed to bundle standalone CLI: ${result.error?.message || `exit ${result.status}`}`);
  process.exit(result.status ?? 1);
}

// Build embedded WebUI SPA into dist-npm/web/
buildCliWebUi(path.join(outRoot, 'web'));

// Write lightweight executable launcher
const binPath = path.join(binDir, 'airelay.mjs');
fs.writeFileSync(
  binPath,
  "#!/usr/bin/env node\nimport '../dist/index.mjs';\n",
  { mode: 0o755 }
);
fs.chmodSync(binPath, 0o755);

// Generate standalone package.json
const cliPkg = {
  name: '@moyutech/airelay',
  version: pkgVersion,
  description:
    'Personal multi-relay AI API gateway CLI — unified OpenAI, Claude & Gemini (/v1beta) gateway for Claude Code (cc), Codex, and Antigravity (agy)',
  type: 'module',
  bin: {
    airelay: 'bin/airelay.mjs',
  },
  publishConfig: {
    access: 'public',
    registry: 'https://registry.npmjs.org',
  },
  files: ['bin', 'dist', 'web', 'README.md', 'LICENSE'],
  engines: {
    node: '>=18',
  },
  keywords: [
    'ai',
    'llm',
    'ai-gateway',
    'api-gateway',
    'llm-gateway',
    'llm-router',
    'openai',
    'openai-proxy',
    'anthropic',
    'anthropic-proxy',
    'claude',
    'claude-code',
    'codex',
    'antigravity',
    'agy',
    'cursor',
    'deepseek',
    'gemini',
    'gemini-native',
    'newapi',
    'oneapi',
    'multi-relay',
    'openrouter',
    'key-rotation',
    'failover',
    'self-hosted',
    'cloudflare-workers',
    'proxy',
    'relay',
    'cli',
  ],
  homepage: 'https://github.com/MoyuFamily/ai-relay#readme',
  repository: {
    type: 'git',
    url: 'git+https://github.com/MoyuFamily/ai-relay.git',
  },
  bugs: {
    url: 'https://github.com/MoyuFamily/ai-relay/issues',
  },
  license: 'MIT',
  dependencies: {},
};

fs.writeFileSync(path.join(outRoot, 'package.json'), `${JSON.stringify(cliPkg, null, 2)}\n`);

// Copy LICENSE
const licenseSrc = path.join(rootDir, 'LICENSE');
if (fs.existsSync(licenseSrc)) {
  fs.copyFileSync(licenseSrc, path.join(outRoot, 'LICENSE'));
}

// Generate rich, visual npm README.md (uses absolute GitHub raw URLs for images)
const npmReadme = `<div align="center">

<img src="https://raw.githubusercontent.com/MoyuFamily/ai-relay/main/docs/assets/logo-banner.svg" alt="AI Relay" width="320">

### \`@moyutech/airelay\` — Personal Multi-Relay AI API Gateway CLI

**One local endpoint (\`http://127.0.0.1:3147\`) for OpenAI (\`/v1\`), Claude (\`/v1/messages\`), and Gemini Native (\`/v1beta\`) — built for \`codex\`, \`cc\` (Claude Code), and \`agy\` (Antigravity CLI).**

[![npm version](https://img.shields.io/npm/v/%40moyutech%2Fairelay?color=cb3837)](https://www.npmjs.com/package/@moyutech/airelay)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Try%20Now-10b981)](https://airelay.moyuday.com/demo)
[![npm downloads](https://img.shields.io/npm/dm/%40moyutech%2Fairelay?color=blue)](https://www.npmjs.com/package/@moyutech/airelay)
[![GitHub Stars](https://img.shields.io/github/stars/MoyuFamily/ai-relay?style=flat&color=f59e0b)](https://github.com/MoyuFamily/ai-relay)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/MoyuFamily/ai-relay/blob/main/LICENSE)

[GitHub Repository](https://github.com/MoyuFamily/ai-relay) · [**🧪 Live Demo (No Login)**](https://airelay.moyuday.com/demo) · [Full CLI Guide (中文)](https://github.com/MoyuFamily/ai-relay/blob/main/CLI_GUIDE.md) · [Deploy Free Web Console](#want-a-visual-web-console)

</div>

---

## ✨ Why \`@moyutech/airelay\`?

- **🖥️ Built-in Web Admin Console (Zero Docker / Cloud Required)** — Run \`npx @moyutech/airelay ui\` to launch the full visual Admin Console at \`http://127.0.0.1:3147/admin\` (manage providers, keys, Tier routing, live request logs, usage trends, balance probes) backed by local persistent disk storage (\`~/.ai-relay/data/kv-store.json\`).
- **⚡ Zero Dependencies & Background Daemon** — Self-contained ESM package; run in background (\`airelay start -d\`) or install as macOS \`launchd\` / Linux \`systemd\` login service (\`airelay service install\`).
- **🎯 First-Class \`cc\`, \`codex\` & \`agy\` Support** — Zero-pollution \`airelay run <cc|codex|agy>\` (never pollutes \`~/.zshrc\`) or persistent \`airelay agent:install <cc|codex|agy>\` with automatic backups.
- **🔀 Tri-Protocol Engine (OpenAI + Claude + Gemini Native)** — Full \`/v1/chat/completions\`, \`/v1/responses\`, \`/v1/messages\`, and \`/v1beta/models/{model}:streamGenerateContent\` cross-protocol translation.
- **🛡️ Multi-Relay Aggregation, Tier Routing & Smart Triage** — Pool multiple third-party relays (NewAPI / OneAPI / OpenRouter / official) with Tier 1→2→3 priority, \`429\` exponential cooldown, \`402\`/\`401\` auto-quarantine, unified \`airelay balance\`, and \`airelay test\` TTFT benchmarks.
- **☁️ One-Line Cloud Admin Sync** — Pair with your Cloudflare Workers / Vercel / Docker Admin console in one command: \`npx @moyutech/airelay connect <url> --code AR-XXXX-XXXX\`.

---

## 🚀 Quick Start

\`\`\`bash
# Option 1 (Fastest): Zero-config launch with built-in Web Admin Console
npx @moyutech/airelay ui
# -> Starts local gateway at http://127.0.0.1:3147 and opens /admin in your browser

# Option 2: Install globally & use CLI + zero-pollution agent launcher
npm install -g @moyutech/airelay
airelay ui             # or: airelay init && airelay start -d

# Zero-pollution launch for Claude Code, Codex, or Antigravity CLI:
airelay run cc
airelay run codex
airelay run agy

# Option 3: One-line pair with your deployed Cloudflare / Vercel / Docker console
npx @moyutech/airelay connect https://your-relay.example.com --code AR-XXXX-XXXX

# Option 4: Inline environment variables (no files needed)
OPENAI_KEYS="sk-key-1,sk-key-2" CLAUDE_KEYS="sk-ant-key-1" npx @moyutech/airelay start -d
\`\`\`

---

## 📋 CLI Commands

| Command | Description |
| :--- | :--- |
| \`airelay ui\` (alias \`dashboard\`) | Start local gateway (if needed) and open the built-in Web Admin Console (\`/admin\`) |
| \`airelay init\` / \`airelay add\` | Interactive setup or smart paste third-party relays (free text / Cherry Studio / NewAPI JSON) |
| \`airelay start [-d] [--open]\` / \`stop\` / \`restart\` | Manage local HTTP gateway + built-in Web UI (\`/admin\`, \`/v1\`, \`/v1/messages\`, \`/v1beta\`) |
| \`airelay logs [-f]\` / \`status\` | Stream live routing/failover traffic logs or check daemon PID & active config |
| \`airelay service <install \\| uninstall>\` | Register auto-start on boot (macOS \`launchd\` / Linux \`systemd --user\`) |
| \`airelay run <cc \\| codex \\| agy>\` | Zero-pollution launch with scoped env vars (auto-starts daemon if needed) |
| \`airelay agent:install <cc \\| codex \\| agy>\` | Persistently configure \`~/.claude/settings.json\`, \`~/.codex/config.toml\`, or \`~/.gemini/antigravity-cli/settings.json\` |
| \`airelay test [model]\` / \`airelay balance\` | Benchmark TTFT latency & probe remaining balances (NewAPI / OpenRouter / DeepSeek / SiliconFlow) |
| \`airelay connect <url> --code <CODE>\` | One-line bind to cloud/self-hosted Admin, sync keys & start local daemon |

---

## ☁️ Want a Visual Web Console?

Deploy the full **AI Relay** web gateway + visual Admin Console (key pools, live testing, health probes, Smart Routing, usage analytics, Slack/Feishu/WeCom/DingTalk alerts) in **30 seconds for free**:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MoyuFamily/ai-relay)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/MoyuFamily/ai-relay&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22upstash%22%2C%22productSlug%22%3A%22upstash-kv%22%2C%22protocol%22%3A%22storage%22%7D%5D)

<div align="center">
<a href="https://airelay.moyuday.com/demo">
  <img src="https://raw.githubusercontent.com/MoyuFamily/ai-relay/main/docs/assets/screenshots/admin-overview.png" alt="AI Relay Admin Console" width="820">
</a>

<sub>👆 <a href="https://airelay.moyuday.com/demo"><strong>Try the interactive Live Demo (read-only, no login required) →</strong></a></sub>
</div>

Then pair your local CLI to your deployed console:

\`\`\`bash
airelay login https://your-relay.example.com
airelay local:start
\`\`\`

---

## ⭐ Support & License

If \`@moyutech/airelay\` saves you time, please consider starring the repo on GitHub:
👉 **[github.com/MoyuFamily/ai-relay](https://github.com/MoyuFamily/ai-relay)**

Licensed under [MIT](https://github.com/MoyuFamily/ai-relay/blob/main/LICENSE).
`;

fs.writeFileSync(path.join(outRoot, 'README.md'), npmReadme);

console.log(`\n✓ Built standalone npm package at ${outRoot} (@moyutech/airelay@${pkgVersion})`);
