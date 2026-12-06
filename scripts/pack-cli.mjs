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
    '--external:next/*',
    '--external:@vercel/kv',
    '--external:drizzle-orm',
    '--external:drizzle-orm/*',
    '--external:postgres',
    `--alias:@=${path.join(rootDir, 'src')}`,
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
    'Lightweight personal AI API gateway CLI — unified OpenAI & Anthropic endpoint for Claude Code, Codex, Cursor, and local scripts',
  type: 'module',
  bin: {
    airelay: 'bin/airelay.mjs',
  },
  publishConfig: {
    access: 'public',
    registry: 'https://registry.npmjs.org',
  },
  files: ['bin', 'dist', 'README.md', 'LICENSE'],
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
    'cursor',
    'deepseek',
    'gemini',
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

### \`@moyutech/airelay\` — Lightweight Personal AI API Gateway CLI

**One local endpoint (\`http://127.0.0.1:3147\`) for OpenAI, Anthropic (Claude), Google Gemini, DeepSeek, OpenRouter & custom compatible relays.**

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

- **⚡ Zero Dependencies & ~35ms Startup** — Pre-bundled code-split ESM (~100 KB); runs instantly via \`npx\` or global install without pulling heavy runtimes.
- **🔀 Bidirectional OpenAI ↔ Anthropic Translation** — Connect **Claude Code** (\`/v1/messages\`) to any OpenAI-compatible upstream (DeepSeek, OpenRouter, NewAPI relays, etc.), or call Claude via OpenAI SDKs.
- **🛡️ Multi-Key Rotation & Auto-Failover** — Round-robin key pools, automatic \`429\`/\`5xx\` cooldowns, model aliases, and cycle-safe cross-provider fallback chains.
- **💻 Local Direct Execution (No Serverless Timeouts)** — Streams straight from your machine with zero Vercel/Cloudflare timeout limits or invocation quotas.
- **☁️ Optional Cloud Admin Sync** — Pair with your self-hosted or free Cloudflare Workers / Vercel AI Relay console via \`airelay login\` to sync keys & routing rules every 30s.

---

## 🚀 Quick Start

\`\`\`bash
# Option 1: Run directly with npx (no install needed)
npx @moyutech/airelay init
npx @moyutech/airelay local:start

# Option 2: Install globally (exposes the \`airelay\` command)
npm install -g @moyutech/airelay
airelay init && airelay local:start

# Option 3: Zero-config start using inline environment variables
OPENAI_KEYS="sk-key-1,sk-key-2" CLAUDE_KEYS="sk-ant-key-1" npx @moyutech/airelay local:start
\`\`\`

---

## 🔌 Connect Coding Agents & Clients

### Claude Code (\`/v1/messages\`)

\`\`\`bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:3147"
export ANTHROPIC_API_KEY="local-relay"
claude
\`\`\`

### Codex CLI

\`\`\`bash
airelay agent:install codex
airelay agent:doctor codex
\`\`\`

### OpenAI SDK / Cursor / Cherry Studio / curl

\`\`\`bash
curl -X POST http://127.0.0.1:3147/v1/chat/completions \\
  -H "Authorization: Bearer local-relay" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Hello!"}]}'
\`\`\`

---

## 📋 CLI Commands

| Command | Description |
| :--- | :--- |
| \`airelay init\` | Interactive wizard to create \`~/.ai-relay/relay-config.json\` |
| \`airelay local:start [-p 3147] [-c <config>]\` | Start local HTTP gateway (OpenAI & Anthropic endpoints) |
| \`airelay local:status\` | Inspect current device profile, listen address & active config source |
| \`airelay login <cloud-url>\` | Bind this machine to a cloud or self-hosted AI Relay Admin console |
| \`airelay agent:install <codex \\| claude-code>\` | Auto-configure Codex (with backup) or print Claude Code env snippet |
| \`airelay agent:doctor <codex \\| claude-code>\` | Verify local agent configuration and connectivity |
| \`airelay agent:uninstall <codex \\| claude-code>\` | Cleanly remove AI Relay configuration from local agent |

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
