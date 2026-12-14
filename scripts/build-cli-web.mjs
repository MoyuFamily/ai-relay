#!/usr/bin/env node
// ============================================================
// AI Relay CLI — Embedded WebUI Static SPA Bundler
// ============================================================
// Compiles `cli/web/main.tsx` (reusing `src/app/admin/AdminConsole.tsx`)
// into a self-contained static bundle served at `/admin` by the local CLI.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const isWindows = process.platform === 'win32';

export function resolveEsbuild() {
  const directBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    isWindows ? 'esbuild.cmd' : 'esbuild'
  );
  if (fs.existsSync(directBin)) {
    return { cmd: directBin, prefixArgs: [] };
  }

  const pnpmDir = path.join(rootDir, 'node_modules', '.pnpm');
  if (fs.existsSync(pnpmDir)) {
    const candidates = fs
      .readdirSync(pnpmDir)
      .filter((entry) => entry.startsWith('esbuild@'))
      .sort()
      .reverse();
    for (const entry of candidates) {
      const binFile = path.join(
        pnpmDir,
        entry,
        'node_modules',
        'esbuild',
        'bin',
        isWindows ? 'esbuild.exe' : 'esbuild'
      );
      if (fs.existsSync(binFile)) return { cmd: binFile, prefixArgs: [] };
      const fallbackBin = path.join(pnpmDir, entry, 'node_modules', 'esbuild', 'bin', 'esbuild');
      if (fs.existsSync(fallbackBin)) return { cmd: fallbackBin, prefixArgs: [] };
    }
  }

  throw new Error('esbuild binary not found in node_modules/.bin/esbuild or node_modules/.pnpm');
}

export function buildCliWebUi(outDir) {
  const esbuild = resolveEsbuild();
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const result = spawnSync(
    esbuild.cmd,
    [
      ...esbuild.prefixArgs,
      path.join(rootDir, 'cli', 'web', 'main.tsx'),
      '--bundle',
      '--splitting',
      '--format=esm',
      '--platform=browser',
      '--target=es2020',
      '--jsx=automatic',
      '--minify',
      '--define:process.env.NODE_ENV="production"',
      // Next injects deployment metadata for hosted builds. The local SPA has no Node process.
      '--define:process.env.NEXT_PUBLIC_DEPLOY_TIME=undefined',
      '--define:process.env.NEXT_PUBLIC_DEPLOY_COMMIT=undefined',
      '--public-path=/_airelay-web/',
      '--entry-names=app',
      '--chunk-names=chunk-[hash]',
      '--alias:@=' + path.join(rootDir, 'src'),
      '--alias:next/link=' + path.join(rootDir, 'cli', 'shims', 'next-link.tsx'),
      '--alias:next/dynamic=' + path.join(rootDir, 'cli', 'shims', 'next-dynamic.tsx'),
      '--alias:next/navigation=' + path.join(rootDir, 'cli', 'shims', 'next-navigation.ts'),
      '--outdir=' + outDir,
    ],
    {
      stdio: 'inherit',
      shell: isWindows,
    }
  );

  if (result.error || (result.status ?? 0) !== 0) {
    throw new Error(
      'Failed to bundle CLI WebUI: ' + (result.error?.message || 'exit ' + result.status)
    );
  }

  const faviconSrc = path.join(rootDir, 'public', 'favicon.svg');
  if (fs.existsSync(faviconSrc)) {
    fs.copyFileSync(faviconSrc, path.join(outDir, 'favicon.svg'));
  }

  const hasCss = fs.existsSync(path.join(outDir, 'app.css'));
  const assetUrl = (file) => {
    const hash = createHash('sha256').update(fs.readFileSync(path.join(outDir, file))).digest('hex');
    return `/_airelay-web/${file}?v=${hash.slice(0, 16)}`;
  };
  const indexHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AI Relay — Local Admin Console</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  ${hasCss ? `<link rel="stylesheet" href="${assetUrl('app.css')}" />` : ''}
</head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background-color:#0a0a0f;color:#e0e0e0;">
  <div id="root"></div>
  <script type="module" src="${assetUrl('app.js')}"></script>
</body>
</html>
`;
  fs.writeFileSync(path.join(outDir, 'index.html'), indexHtml);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const targetDir = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.join(rootDir, 'cli', 'dist', 'web');
  buildCliWebUi(targetDir);
  console.log('✓ Built CLI WebUI bundle in ' + path.relative(rootDir, targetDir));
}
