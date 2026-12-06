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

const esbuildBin = path.join(
  rootDir,
  'node_modules',
  '.bin',
  isWindows ? 'esbuild.cmd' : 'esbuild'
);

if (!fs.existsSync(esbuildBin)) {
  console.error('esbuild binary not found in node_modules/.bin/esbuild');
  process.exit(1);
}

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

// Bundle `commander` right into the ESM output so the published CLI has ZERO
// runtime npm dependencies (`npx airelay` stays tiny and fast). Optional server
// storage adapters (Postgres/Drizzle, Vercel KV, Next/Cloudflare) stay external
// because they are only behind lazy dynamic imports unused by local CLI mode.
const result = spawnSync(
  esbuildBin,
  [
    path.join(rootDir, 'cli', 'index.ts'),
    '--bundle',
    '--splitting',
    '--platform=node',
    '--format=esm',
    '--target=node18',
    '--minify-syntax',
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
    'api-gateway',
    'llm-gateway',
    'openai',
    'anthropic',
    'claude-code',
    'codex',
    'deepseek',
    'gemini',
    'openrouter',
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

// Generate focused npm README.md
const npmReadme = `# @moyutech/airelay

**Lightweight local AI API gateway CLI** (\`airelay\`) from [MoyuFamily/ai-relay](https://github.com/MoyuFamily/ai-relay) — one local endpoint (\`http://127.0.0.1:3147\`) for OpenAI, Anthropic (Claude), Google Gemini, DeepSeek, OpenRouter, and custom compatible providers.

- **Zero dependencies & instant startup** — pre-bundled ESM, runs in ~35ms via \`npx\` or global install
- **Bidirectional OpenAI ↔ Anthropic translation** — use OpenAI-compatible relays inside Claude Code, or Claude models via OpenAI SDKs
- **Multi-key rotation & failover** — round-robin key pools, automatic 429/5xx cooldowns, model aliases, and cross-provider fallback chains
- **Optional cloud sync** — pair with your self-hosted or free Cloudflare Workers / Vercel AI Relay console via \`airelay login\`

## Quick Start

\`\`\`bash
# Run directly with npx (no clone needed)
npx @moyutech/airelay init
npx @moyutech/airelay local:start

# Or install globally (provides the \`airelay\` command)
npm install -g @moyutech/airelay
airelay init && airelay local:start
\`\`\`

### Connect Claude Code / Codex / OpenAI SDK

\`\`\`bash
# Claude Code (Anthropic Messages API)
export ANTHROPIC_BASE_URL="http://127.0.0.1:3147"
export ANTHROPIC_API_KEY="local-relay"
claude

# Auto-configure Codex / check setup
airelay agent:install codex
airelay agent:doctor codex
\`\`\`

### Pair with Cloud / Self-Hosted Admin Console (Optional)

\`\`\`bash
airelay login https://your-relay.example.com
airelay local:start
\`\`\`

## Want a Visual Web Console (Free on Cloudflare / Vercel / Docker)?

Deploy the full AI Relay gateway + Admin Console in 30 seconds:
👉 **https://github.com/MoyuFamily/ai-relay**

## License

MIT
`;

fs.writeFileSync(path.join(outRoot, 'README.md'), npmReadme);

console.log(`\n✓ Built standalone npm package at ${outRoot} (@moyutech/airelay@${pkgVersion})`);
