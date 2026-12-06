#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Fast Cross-Platform Launcher
// ============================================================
// Runs the code-split pre-bundled ESM CLI (`cli/dist/index.mjs`) in-process
// (~35ms) when up-to-date, automatically rebuilding via local esbuild (~10ms)
// whenever CLI or shared `src/lib` sources change. Falls back to tsx otherwise.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const entryTs = path.join(__dirname, 'index.ts');
const distDir = path.join(__dirname, 'dist');
const distEntry = path.join(distDir, 'index.mjs');
const cliArgs = process.argv.slice(2);
const isWindows = process.platform === 'win32';

function latestMtimeMs(dir) {
  let max = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = latestMtimeMs(full);
      if (sub > max) max = sub;
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.json')) {
      try {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > max) max = mtime;
      } catch {}
    }
  }
  return max;
}

function isDistFresh() {
  try {
    const distMtime = fs.statSync(distEntry).mtimeMs;
    const srcMtime = Math.max(
      latestMtimeMs(__dirname),
      latestMtimeMs(path.join(rootDir, 'src', 'lib')),
      fs.statSync(path.join(rootDir, 'package.json')).mtimeMs
    );
    return distMtime >= srcMtime;
  } catch {
    return false;
  }
}

function tryBuildDist() {
  const esbuildBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    isWindows ? 'esbuild.cmd' : 'esbuild'
  );
  if (!fs.existsSync(esbuildBin)) return false;

  // Build into a PID-scoped temp dir then swap into place so concurrent CLI
  // launches cannot race on hashed chunk files and read-only installs degrade gracefully.
  const tmpDir = path.join(__dirname, `.dist-tmp-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const build = spawnSync(
      esbuildBin,
      [
        entryTs,
        '--bundle',
        '--splitting',
        '--platform=node',
        '--format=esm',
        '--target=node18',
        '--packages=external',
        `--alias:@=${path.join(rootDir, 'src')}`,
        `--outdir=${tmpDir}`,
        '--out-extension:.js=.mjs',
      ],
      {
        stdio: 'pipe',
        shell: isWindows,
      }
    );
    if (build.status !== 0 || !fs.existsSync(path.join(tmpDir, 'index.mjs'))) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return false;
    }
    const prevDir = path.join(__dirname, `.dist-old-${process.pid}-${Date.now()}`);
    if (fs.existsSync(distDir)) {
      fs.renameSync(distDir, prevDir);
    }
    fs.renameSync(tmpDir, distDir);
    fs.rmSync(prevDir, { recursive: true, force: true });
    return fs.existsSync(distEntry);
  } catch {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    return false;
  }
}

// Fast path: run code-split pre-bundled CLI in-process (no child process or npx/tsx overhead)
if (isDistFresh() || tryBuildDist()) {
  await import(pathToFileURL(distEntry).href);
} else {
  const localTsx = path.join(
    rootDir,
    'node_modules',
    '.bin',
    isWindows ? 'tsx.cmd' : 'tsx'
  );

  const cmd = fs.existsSync(localTsx) ? localTsx : (isWindows ? 'npx.cmd' : 'npx');
  const args = fs.existsSync(localTsx) ? [entryTs, ...cliArgs] : ['-y', 'tsx', entryTs, ...cliArgs];

  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: isWindows,
  });

  if (result.error) {
    console.error(`Failed to launch airelay CLI: ${result.error.message}`);
    process.exit(1);
  }

  process.exit(result.status ?? 0);
}
