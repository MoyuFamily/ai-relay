#!/usr/bin/env node
// ============================================================
// AI Relay — Multi-Platform Build Entrypoint
// ============================================================
// Runs `opennextjs-cloudflare build` automatically inside Cloudflare
// Workers Builds (`WORKERS_CI=1`), where the platform defaults to
// `pnpm run build` + `npx wrangler deploy`.
// Everywhere else (Vercel, Docker, GitHub CI, local dev) runs plain `next build`.
// Uses `OPENNEXT_BUILD_ACTIVE=1` to prevent recursion when OpenNext invokes `pnpm run build`.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binDir = path.resolve(__dirname, '..', 'node_modules', '.bin');
const isWindows = process.platform === 'win32';

const isWorkersCI = process.env.WORKERS_CI === '1' || process.env.WORKERS_CI === 'true';
const alreadyInOpenNext = process.env.OPENNEXT_BUILD_ACTIVE === '1';

const useOpenNext = isWorkersCI && !alreadyInOpenNext;
const binName = useOpenNext ? 'opennextjs-cloudflare' : 'next';
const localBin = path.join(binDir, isWindows ? `${binName}.cmd` : binName);

const useLocalBin = fs.existsSync(localBin);
const cmd = useLocalBin ? localBin : (isWindows ? 'npx.cmd' : 'npx');
const args = useLocalBin
  ? (useOpenNext ? ['build', '--dangerouslyUseUnsupportedNextVersion'] : ['build'])
  : (useOpenNext
      ? ['opennextjs-cloudflare', 'build', '--dangerouslyUseUnsupportedNextVersion']
      : ['next', 'build']);

if (useOpenNext) {
  console.log('[ai-relay] Cloudflare Workers Builds detected (WORKERS_CI=1) — running OpenNext build...');
}

const result = spawnSync(cmd, args, {
  stdio: 'inherit',
  shell: isWindows,
  env: {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: process.env.NEXT_TELEMETRY_DISABLED || '1',
    ...(useOpenNext ? { OPENNEXT_BUILD_ACTIVE: '1' } : {}),
  },
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
