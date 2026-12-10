// ============================================================
// AI Relay CLI — Embedded WebUI Static Asset Server & Browser Opener
// ============================================================

import type * as http from 'node:http';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

let cachedWebDir: string | null | undefined;

/**
 * Locate the bundled static WebUI directory in both standalone npm installs
 * (`<pkg>/web/`) and repository builds (`cli/dist/web/`).
 */
export function resolveWebUiDir(): string | null {
  if (cachedWebDir !== undefined) return cachedWebDir;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../web'),
    path.resolve(currentDir, './web'),
    path.resolve(currentDir, '../../cli/dist/web'),
    path.resolve(currentDir, '../../dist-npm/web'),
    path.resolve(process.cwd(), 'cli/dist/web'),
  ];

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      cachedWebDir = dir;
      return dir;
    }
  }

  cachedWebDir = null;
  return null;
}

export function isWebUiAvailable(): boolean {
  return resolveWebUiDir() !== null;
}

const SPA_ROUTES = new Set([
  '/admin',
  '/admin/',
  '/admin/local-relay',
  '/admin/local-relay/',
  '/admin/local-relay/verify',
  '/admin/local-relay/verify/',
]);

/**
 * Serve embedded WebUI HTML and static bundle assets.
 * Returns true if the request was handled.
 */
export function handleLocalWebUi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  const webDir = resolveWebUiDir();
  if (!webDir) return false;

  if (url.pathname === '/') {
    res.writeHead(302, { Location: '/admin' });
    res.end();
    return true;
  }

  if (SPA_ROUTES.has(url.pathname)) {
    const indexPath = path.join(webDir, 'index.html');
    const html = fs.readFileSync(indexPath);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(html);
    }
    return true;
  }

  if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') {
    const iconPath = path.join(webDir, 'favicon.svg');
    if (fs.existsSync(iconPath)) {
      const svg = fs.readFileSync(iconPath);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(method === 'HEAD' ? undefined : svg);
      return true;
    }
  }

  if (url.pathname.startsWith('/_airelay-web/')) {
    const rel = url.pathname.slice('/_airelay-web/'.length);
    if (!rel || rel.includes('..') || rel.includes('\\')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return true;
    }
    const filePath = path.resolve(webDir, rel);
    if (!filePath.startsWith(webDir + path.sep) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return true;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(method === 'HEAD' ? undefined : content);
    return true;
  }

  return false;
}

/**
 * Best-effort open URL in the user's default browser.
 */
export function openBrowser(targetUrl: string): boolean {
  try {
    const platform = process.platform;
    let cmd: string;
    let args: string[];
    if (platform === 'darwin') {
      cmd = 'open';
      args = [targetUrl];
    } else if (platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', targetUrl];
    } else {
      cmd = 'xdg-open';
      args = [targetUrl];
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
