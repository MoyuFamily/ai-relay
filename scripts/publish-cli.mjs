#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Automated Pack, Smoke-Test & npm Publish Script
// ============================================================
// Usage:
//   pnpm run publish:cli                     # uses existing `npm login` session
//   NPM_TOKEN=npm_xxx pnpm run publish:cli   # token-based non-interactive publish
//   pnpm run publish:cli -- --dry-run        # full pack + smoke test + dry-run
//   pnpm run publish:cli -- --version 3.1.1  # explicit version override

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distNpmDir = path.join(rootDir, 'dist-npm');
const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const provenance = args.includes('--provenance');

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
}

const versionOverride = getFlagValue('--version');
const distTag = getFlagValue('--tag');

function run(cmd, cmdArgs, options = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    shell: isWindows,
    ...options,
  });
  if (res.error) {
    throw res.error;
  }
  if ((res.status ?? 0) !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(' ')}`);
  }
}

// 1. Build standalone zero-dependency package under dist-npm/
console.log('▶ Step 1/3: Building standalone airelay package...');
const packArgs = [path.join(rootDir, 'scripts', 'pack-cli.mjs')];
if (versionOverride) packArgs.push('--version', versionOverride);
run(process.execPath, packArgs, { cwd: rootDir });

// 2. Pack tarball and smoke-test in an isolated zero-node_modules directory
console.log('\n▶ Step 2/3: Smoke-testing unpacked zero-dependency tarball...');
const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airelay-smoke-'));
try {
  run(npmCmd, ['pack', '--pack-destination', smokeDir], { cwd: distNpmDir });
  const tgz = fs.readdirSync(smokeDir).find((f) => f.endsWith('.tgz'));
  if (!tgz) throw new Error('Expected .tgz artifact from npm pack');

  const unpackedDir = path.join(smokeDir, 'unpacked');
  fs.mkdirSync(unpackedDir, { recursive: true });
  run('tar', ['-xzf', path.join(smokeDir, tgz), '-C', unpackedDir]);

  const binPath = path.join(unpackedDir, 'package', 'bin', 'airelay.mjs');
  run(process.execPath, [binPath, '--version']);
  run(process.execPath, [binPath, '--help'], { stdio: 'ignore' });
  run(process.execPath, [binPath, 'local:status'], { stdio: 'ignore' });
  console.log('✓ Tarball smoke test passed (0 runtime dependencies)');
} finally {
  fs.rmSync(smokeDir, { recursive: true, force: true });
}

// 3. Publish to npm (supports NPM_TOKEN / NODE_AUTH_TOKEN, OIDC in CI, or local `npm login`)
console.log(`\n▶ Step 3/3: ${dryRun ? 'Dry-run publishing' : 'Publishing'} airelay to npm...`);
const rawToken = (process.env.NPM_TOKEN || process.env.NODE_AUTH_TOKEN || '').trim();
const token = rawToken && rawToken !== 'XXXXX-XXXXX-XXXXX-XXXXX' ? rawToken : '';
let tempNpmrc = null;

try {
  const registry = 'https://registry.npmjs.org';
  const publishArgs = ['publish', '--access', 'public', '--registry', registry];
  if (distTag) publishArgs.push('--tag', distTag);
  if (provenance) publishArgs.push('--provenance');
  if (dryRun) publishArgs.push('--dry-run');

  if (token) {
    tempNpmrc = path.join(os.tmpdir(), `airelay-npmrc-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tempNpmrc, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
    publishArgs.push('--userconfig', tempNpmrc);
  } else if (!dryRun && !process.env.GITHUB_ACTIONS) {
    // Verify local npm session against official registry before attempting publish
    const whoami = spawnSync(npmCmd, ['whoami', '--registry', registry], { stdio: 'pipe', shell: isWindows });
    if ((whoami.status ?? 1) !== 0) {
      console.error('\n❌ Not authenticated with https://registry.npmjs.org.');
      console.error('   Either run `npm login --registry https://registry.npmjs.org` first,');
      console.error('   or pass `NPM_TOKEN=npm_xxx pnpm run publish:cli`.\n');
      process.exit(1);
    }
  }

  run(npmCmd, publishArgs, { cwd: distNpmDir });
  console.log(`\n✓ ${dryRun ? 'Dry-run complete' : 'Published airelay to npm'}!`);
} finally {
  if (tempNpmrc) {
    fs.rmSync(tempNpmrc, { force: true });
  }
}
