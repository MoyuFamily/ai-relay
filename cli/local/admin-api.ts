// ============================================================
// AI Relay CLI — Embedded Admin & Local API Route Dispatcher
// ============================================================
// Reuses the exact Next.js App Router API handlers from src/app/api/*
// directly inside the lightweight local Node.js HTTP server.

import type * as http from 'node:http';
import { NextRequest } from 'next/server';

import * as adminRoot from '../../src/app/api/admin/route';
import * as adminBootstrap from '../../src/app/api/admin/bootstrap/route';
import * as adminSetup from '../../src/app/api/admin/setup/route';
import * as adminSettings from '../../src/app/api/admin/settings/route';
import * as adminSecurity from '../../src/app/api/admin/security/route';
import * as adminProviders from '../../src/app/api/admin/providers/route';
import * as adminProvidersBalance from '../../src/app/api/admin/providers/balance/route';
import * as adminProvidersModels from '../../src/app/api/admin/providers/models/route';
import * as adminProviderKeys from '../../src/app/api/admin/providers/[provider]/keys/route';
import * as adminProviderKeysTest from '../../src/app/api/admin/providers/[provider]/keys/test/route';
import * as adminProviderFallbacks from '../../src/app/api/admin/providers/[provider]/fallbacks/route';
import * as adminProviderHealth from '../../src/app/api/admin/provider-health/route';
import * as adminPriorityRules from '../../src/app/api/admin/priority-rules/route';
import * as adminRouting from '../../src/app/api/admin/routing/route';
import * as adminQuota from '../../src/app/api/admin/quota/route';
import * as adminUsage from '../../src/app/api/admin/usage/route';
import * as adminUsageReport from '../../src/app/api/admin/usage-report/route';
import * as adminUsageTrend from '../../src/app/api/admin/usage-trend/route';
import * as adminRequestLogs from '../../src/app/api/admin/request-logs/route';
import * as adminAliases from '../../src/app/api/admin/aliases/route';
import * as adminAliasesExport from '../../src/app/api/admin/aliases/export/route';
import * as adminAliasesImport from '../../src/app/api/admin/aliases/import/route';
import * as adminBackup from '../../src/app/api/admin/backup/route';
import * as adminBackupStats from '../../src/app/api/admin/backup/stats/route';
import * as adminCcSwitchExport from '../../src/app/api/admin/cc-switch/export/route';
import * as adminTempKeys from '../../src/app/api/admin/temp-keys/route';
import * as adminWebhooks from '../../src/app/api/admin/webhooks/route';
import * as adminWebhooksThresholds from '../../src/app/api/admin/webhooks/thresholds/route';
import * as adminWebhooksTest from '../../src/app/api/admin/webhooks/test/route';
import * as cronProbe from '../../src/app/api/cron/probe/route';
import * as statusRoute from '../../src/app/api/status/route';
import * as localDevices from '../../src/app/api/local/devices/route';
import * as localDevicesConnectCode from '../../src/app/api/local/devices/connect-code/route';
import * as localDevicesExchange from '../../src/app/api/local/devices/exchange/route';
import * as localDevicesSession from '../../src/app/api/local/devices/session/route';
import * as localDevicesVerify from '../../src/app/api/local/devices/verify/route';
import * as localConfigSnapshot from '../../src/app/api/local/config/snapshot/route';
import * as localConfigVersion from '../../src/app/api/local/config/version/route';
import * as localUsageBatch from '../../src/app/api/local/usage/batch/route';

type RouteHandler = (request: NextRequest, context?: any) => Promise<Response> | Response;
type RouteModule = Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', RouteHandler>>;

const STATIC_ROUTES: Record<string, RouteModule> = {
  '/api/admin': adminRoot,
  '/api/admin/bootstrap': adminBootstrap,
  '/api/admin/setup': adminSetup,
  '/api/admin/settings': adminSettings,
  '/api/admin/security': adminSecurity,
  '/api/admin/providers': adminProviders,
  '/api/admin/providers/balance': adminProvidersBalance,
  '/api/admin/providers/models': adminProvidersModels,
  '/api/admin/provider-health': adminProviderHealth,
  '/api/admin/priority-rules': adminPriorityRules,
  '/api/admin/routing': adminRouting,
  '/api/admin/quota': adminQuota,
  '/api/admin/usage': adminUsage,
  '/api/admin/usage-report': adminUsageReport,
  '/api/admin/usage-trend': adminUsageTrend,
  '/api/admin/request-logs': adminRequestLogs,
  '/api/admin/aliases': adminAliases,
  '/api/admin/aliases/export': adminAliasesExport,
  '/api/admin/aliases/import': adminAliasesImport,
  '/api/admin/model-aliases': adminAliases,
  '/api/admin/model-aliases/export': adminAliasesExport,
  '/api/admin/model-aliases/import': adminAliasesImport,
  '/api/admin/backup': adminBackup,
  '/api/admin/backup/stats': adminBackupStats,
  '/api/admin/cc-switch/export': adminCcSwitchExport,
  '/api/admin/temp-keys': adminTempKeys,
  '/api/admin/webhooks': adminWebhooks,
  '/api/admin/webhooks/thresholds': adminWebhooksThresholds,
  '/api/admin/webhooks/test': adminWebhooksTest,
  '/api/cron/probe': cronProbe,
  '/api/status': statusRoute,
  '/api/local/devices': localDevices,
  '/api/local/devices/connect-code': localDevicesConnectCode,
  '/api/local/devices/exchange': localDevicesExchange,
  '/api/local/devices/session': localDevicesSession,
  '/api/local/devices/verify': localDevicesVerify,
  '/api/local/config/snapshot': localConfigSnapshot,
  '/api/local/config/version': localConfigVersion,
  '/api/local/usage/batch': localUsageBatch,
};

const DYNAMIC_PROVIDER_KEYS = /^\/api\/admin\/providers\/([^/]+)\/keys$/;
const DYNAMIC_PROVIDER_KEYS_TEST = /^\/api\/admin\/providers\/([^/]+)\/keys\/test$/;
const DYNAMIC_PROVIDER_FALLBACKS = /^\/api\/admin\/providers\/([^/]+)\/fallbacks$/;

function matchRoute(pathname: string): { mod: RouteModule; params?: Record<string, string> } | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const direct = STATIC_ROUTES[normalized];
  if (direct) return { mod: direct };

  let m = DYNAMIC_PROVIDER_KEYS.exec(normalized);
  if (m) return { mod: adminProviderKeys, params: { provider: decodeURIComponent(m[1]) } };

  m = DYNAMIC_PROVIDER_KEYS_TEST.exec(normalized);
  if (m) return { mod: adminProviderKeysTest, params: { provider: decodeURIComponent(m[1]) } };

  m = DYNAMIC_PROVIDER_FALLBACKS.exec(normalized);
  if (m) return { mod: adminProviderFallbacks, params: { provider: decodeURIComponent(m[1]) } };

  return null;
}

function readBodyBuffer(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function writeWebResponse(webRes: Response, res: http.ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    headers[key] = value;
  });
  const getSetCookie = (webRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    const cookies = getSetCookie.call(webRes.headers);
    if (cookies.length > 0) {
      headers['set-cookie'] = cookies;
    }
  }

  res.writeHead(webRes.status, headers);
  if (!webRes.body) {
    res.end();
    return;
  }
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

export async function handleLocalAdminApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  webHeaders: Headers
): Promise<boolean> {
  const matched = matchRoute(url.pathname);
  if (!matched) return false;

  const method = (req.method || 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  const handler = matched.mod[method];
  if (!handler) {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Method ' + method + ' Not Allowed', code: 405 } }));
    return true;
  }

  try {
    const hasBody =
      method !== 'GET' && method !== 'DELETE'
        ? true
        : Number(req.headers['content-length'] || 0) > 0 || Boolean(req.headers['transfer-encoding']);
    const bodyBuf = hasBody ? await readBodyBuffer(req) : undefined;
    const init: { method: string; headers: Headers; body?: BodyInit } = {
      method,
      headers: webHeaders,
    };
    if (bodyBuf && bodyBuf.byteLength > 0) {
      init.body = new Uint8Array(bodyBuf);
    }

    const nextReq = new NextRequest(url.toString(), init as ConstructorParameters<typeof NextRequest>[1]);
    const context = matched.params ? { params: Promise.resolve(matched.params) } : undefined;
    const webRes = await handler(nextReq, context);
    await writeWebResponse(webRes, res);
  } catch (err) {
    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: err instanceof Error ? err.message : 'Internal admin API error',
            code: 500,
          },
        })
      );
    }
  }

  return true;
}
