#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Automated Pack, Smoke-Test & npm Publish Script
// ============================================================
// Usage:
//   pnpm run publish:cli                     # uses existing `npm login` session
//   NPM_TOKEN=npm_xxx pnpm run publish:cli   # token-based non-interactive publish
//   pnpm run publish:cli -- --dry-run        # full pack + smoke test + dry-run
//   pnpm run publish:cli -- --smoke-only --browser  # test with installed Chrome, skip publishing
//   pnpm run publish:cli -- --version 3.1.1  # explicit version override

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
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

async function checkAdminInBrowser(base) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ locale: 'en-US' });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base + '/admin');
    const confirm = page.getByRole('button', { name: /Confirm & Lock|确认并锁定/ });
    const [bootstrap, setup] = await Promise.all([
      page.waitForResponse((res) => res.url() === base + '/api/admin/bootstrap' && res.request().method() === 'POST'),
      page.waitForResponse(base + '/api/admin/setup'),
      confirm.click(),
    ]);
    if (bootstrap.status() !== 201) throw new Error('Admin initialization failed: ' + bootstrap.status());
    if (!setup.ok()) throw new Error('Could not load setup data: ' + setup.status());
    const activeTab = page.locator('.admin-desktop-tabs .tab-btn.active');
    await activeTab.filter({ hasText: /Setup|初始化向导/ }).waitFor();
    await page.getByRole('button', { name: /Add First Key|添加第一个密钥/ }).waitFor();
    await page.getByRole('button', { name: /^(Local CLI|本地 CLI)$/ }).click();
    await page.getByText('npx @moyutech/airelay@latest run cc --cloud ' + base, { exact: true }).waitFor();
    await page.reload();
    await activeTab.filter({ hasText: /Overview|运行概览/ }).waitFor();
    if (errors.length) throw new Error('WebUI failed: ' + errors.join(', '));
    console.log('✓ Chrome: first-time setup and signed-in reload passed');
  } finally {
    await browser.close();
  }
}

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
  const smokeHome = path.join(smokeDir, 'home');
  fs.mkdirSync(smokeHome, { recursive: true });
  const isolated = {
    cwd: smokeHome,
    env: { PATH: process.env.PATH, AIRELAY_HOME: smokeHome, RELAY_DATA_DIR: path.join(smokeHome, 'data') },
  };
  run(process.execPath, [binPath, '--version'], isolated);
  run(process.execPath, [binPath, '--help'], { ...isolated, stdio: 'ignore' });
  run(process.execPath, [binPath, 'local:status'], { ...isolated, stdio: 'ignore' });
  if (!fs.existsSync(path.join(unpackedDir, 'package', 'web', 'index.html'))) {
    throw new Error('Expected bundled web/index.html inside tarball');
  }

  // Boot the unpacked zero-dependency binary on an ephemeral port and verify /admin + /api/admin/bootstrap
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
  const child = spawn(process.execPath, [binPath, 'start', '--host', '127.0.0.1', '--port', String(freePort)], {
    ...isolated,
    stdio: 'ignore',
  });
  const closed = once(child, 'close');
  try {
    const base = `http://127.0.0.1:${freePort}`;
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const h = await fetch(`${base}/health`);
        if (h.ok) {
          const hj = await h.json();
          if (hj.web_ui === true) {
            ready = true;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) throw new Error('Unpacked CLI server failed to start with embedded WebUI');
    const adminHtml = await fetch(`${base}/admin`);
    const scriptPath = (await adminHtml.text()).match(/src="(\/_airelay-web\/app\.js\?v=[a-f0-9]+)"/)?.[1];
    if (adminHtml.status !== 200 || !scriptPath) {
      throw new Error(`Expected /admin HTML shell, got status ${adminHtml.status}`);
    }
    const appJs = await fetch(base + scriptPath);
    if (appJs.status !== 200) throw new Error(`Expected /_airelay-web/app.js 200, got ${appJs.status}`);
    const boot = await fetch(`${base}/api/admin/bootstrap`);
    if (boot.status !== 200) throw new Error(`Expected /api/admin/bootstrap 200, got ${boot.status}`);
    const bootJson = await boot.json();
    if (bootJson.canBootstrap !== true) {
      throw new Error(`Expected canBootstrap=true on fresh local store, got ${JSON.stringify(bootJson)}`);
    }
    if (args.includes('--browser')) await checkAdminInBrowser(base);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
  console.log('✓ Tarball smoke test passed (0 runtime dependencies + embedded WebUI & /api/admin)');
} finally {
  fs.rmSync(smokeDir, { recursive: true, force: true });
}

if (args.includes('--smoke-only')) process.exit(0);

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
