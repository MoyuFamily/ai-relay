#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Fast Code-Split esbuild Pre-Bundler
// ============================================================
// Bundles `cli/index.ts` → `cli/dist/` with ESM code-splitting so
// lightweight commands (`--help`, `local:status`) load only ~6KB (~35ms)
// instead of spawning `npx -y tsx` (~540-2500ms).

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCliWebUi } from './build-cli-web.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const isWindows = process.platform === 'win32';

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

const outDir = path.join(rootDir, 'cli', 'dist');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const result = spawnSync(
  esbuildBin,
  [
    path.join(rootDir, 'cli', 'index.ts'),
    '--bundle',
    '--splitting',
    '--platform=node',
    '--format=esm',
    '--target=node18',
    '--packages=external',
    `--alias:@=${path.join(rootDir, 'src')}`,
    `--alias:next/server=${path.join(rootDir, 'cli', 'shims', 'next-server.ts')}`,
    `--outdir=${outDir}`,
    '--out-extension:.js=.mjs',
  ],
  {
    stdio: 'inherit',
    shell: isWindows,
  }
);

if (result.error) {
  console.error(`Failed to bundle CLI: ${result.error.message}`);
  process.exit(1);
}
if ((result.status ?? 0) !== 0) {
  process.exit(result.status ?? 1);
}

buildCliWebUi(path.join(outDir, 'web'));
process.exit(0);
