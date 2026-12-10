// ============================================================
// AI Relay CLI — Local HTTP Server
// ============================================================

import * as http from 'http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProfileDir, type LocalProfile } from './profile';
import { FileConfigSource, type ConfigSource } from '../lib/config-source';
import { ensureLocalDataDir, LocalFileKVConfigSource, syncRelayConfigFileToLocalKV } from './storage-bridge';
import { handleLocalWebUi, isWebUiAvailable } from './web-ui';
import { createUsageEvent, generateRequestId } from '../../src/lib/usage/sdk';
import { createUsageStorage } from '../../src/lib/usage/factory';
import { getDefaultRequestLogStore } from '../../src/lib/observability/request-log-store';
import type { ConfigSnapshot, ConfigStore, ModelAliasConfig } from '../../src/lib/config-store/types';
import type { ProviderConfig } from '../../src/lib/providers/types';
import type { PriorityRule } from '../../src/lib/admin/priority-rules-core';
import { setDefaultConfigStore } from '../../src/lib/config-store';
import { clearProvidersCache, getAllProviders } from '../../src/lib/providers';
import { relayRequest } from '../../src/lib/relay/relay';
import { collectPassthroughHeaders } from '../../src/lib/relay/passthrough';
import { transformAnthropicMessageToOpenAIChat, transformOpenAIToAnthropic } from '../../src/lib/relay/transform';
import {
  getKeyPool,
  getKeyPoolStats,
  initAllKeyPools,
  validateAuth,
  validateContentLengthHeader,
  validateRequestSize,
  parseGeminiModelAction,
  transformOpenAIToGemini,
  transformOpenAIStreamToGeminiSSE,
} from '../../src/lib/relay';
import { RelayError } from '../../src/lib/errors';
import { resolveConfigSource } from '../lib/config-resolver';
import pkg from '../../package.json';

export interface LocalServer {
  port: number;
  stop(): Promise<void>;
}

export interface StartServerOptions {
  profile: LocalProfile;
  configArg?: string;
  configSource?: ConfigSource;
}

class SnapshotConfigStore implements ConfigStore {
  constructor(private getSnapshot: () => ConfigSnapshot | null) {}

  async getProviders(): Promise<Record<string, ProviderConfig>> {
    return this.getSnapshot()?.providers || {};
  }

  async getProviderKeys(provider: string): Promise<string[] | null> {
    const keys = this.getSnapshot()?.providerKeys?.[provider];
    return keys && keys.length > 0 ? keys : null;
  }

  async getProviderKeysVersion(): Promise<number> {
    return this.getSnapshot()?.version || 0;
  }

  async getModelAliases(): Promise<ModelAliasConfig> {
    return this.getSnapshot()?.modelAliases || { aliases: {}, hidden: [] };
  }

  async getPriorityRules(): Promise<PriorityRule[]> {
    return this.getSnapshot()?.priorityRules || [];
  }

  async getFallbackChain(provider: string, staticFallbacks?: string[] | string): Promise<string[]> {
    const cloudChain = this.getSnapshot()?.fallbackChains?.[provider];
    if (cloudChain && cloudChain.length > 0) return cloudChain;
    if (!staticFallbacks) return [];
    return Array.isArray(staticFallbacks) ? staticFallbacks : [staticFallbacks];
  }

  async getConfigVersion(): Promise<number> {
    return this.getSnapshot()?.version || 0;
  }
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function logRelayTraffic(entry: {
  method: string;
  path: string;
  model: string;
  provider: string;
  status: number;
  latencyMs: number;
  stream?: boolean;
}): void {
  const ts = new Date().toTimeString().slice(0, 8);
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  const ok = entry.status >= 200 && entry.status < 300;
  const statusStr = useColor
    ? ok
      ? `\x1b[32m${entry.status}\x1b[0m`
      : entry.status === 429
        ? `\x1b[33m${entry.status}\x1b[0m`
        : `\x1b[31m${entry.status}\x1b[0m`
    : String(entry.status);
  const streamTag = entry.stream ? ' [stream]' : '';
  console.log(
    `[${ts}] ${entry.method} ${entry.path}  ${entry.model} -> ${entry.provider} (${statusStr})  ${entry.latencyMs}ms${streamTag}`
  );
}

function readNodeRequestBody(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new RelayError(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit.`, 'invalid_request_error', 400));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function toWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (Array.isArray(v)) {
      headers.set(k, v.join(', '));
    } else if (typeof v === 'string') {
      headers.set(k, v);
    }
  }
  return headers;
}

export async function startLocalServer(options: StartServerOptions): Promise<LocalServer> {
  const { profile, configArg, configSource: explicitSource } = options;

  // Resolve config source (falls back cleanly to embedded Local WebUI FileKV store)
  const resolvedSource = explicitSource || resolveConfigSource({
    configArg,
    profile,
    env: process.env,
  });

  const isDefaultLocalFile =
    !explicitSource &&
    !configArg &&
    !process.env.RELAY_CONFIG_PATH &&
    resolvedSource instanceof FileConfigSource;
  const useLocalFileKV =
    !explicitSource &&
    (!resolvedSource || resolvedSource instanceof LocalFileKVConfigSource || isDefaultLocalFile);

  let configSource: ConfigSource;
  let relayConfigWatcher: fs.FSWatcher | undefined;

  if (useLocalFileKV) {
    ensureLocalDataDir();
    const defaultRelayConfigPath = path.join(getProfileDir(), 'relay-config.json');
    if (fs.existsSync(defaultRelayConfigPath)) {
      const imported = await syncRelayConfigFileToLocalKV(defaultRelayConfigPath);
      if (imported > 0) {
        console.log('🔄 Synced ' + imported + ' provider/key update(s) from relay-config.json');
      }
      try {
        let debounce: NodeJS.Timeout | undefined;
        relayConfigWatcher = fs.watch(defaultRelayConfigPath, () => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => {
            syncRelayConfigFileToLocalKV(defaultRelayConfigPath).catch(() => {});
          }, 200);
        });
        relayConfigWatcher.unref?.();
      } catch {
        // Ignore watch errors on unsupported filesystems
      }
    }
    configSource = new LocalFileKVConfigSource();
  } else {
    configSource = resolvedSource!;
  }

  console.log(`📋 Config source: ${configSource.describe()}`);

  let config: ConfigSnapshot | null = null;
  let configVersion = 1;
  const pendingUsageEvents: Array<Record<string, unknown>> = [];

  if (useLocalFileKV) {
    setDefaultConfigStore(null);
    clearProvidersCache();
    try {
      const initial = await configSource.load();
      configVersion = initial.version || 1;
    } catch {
      configVersion = 1;
    }
    console.log(`✅ Local storage ready (v${configVersion})`);
  } else {
    // Load initial snapshot config (cloud sync, explicit --config, inline env, or tests)
    try {
      config = await configSource.load();
      configVersion = config.version;
      setDefaultConfigStore(new SnapshotConfigStore(() => config));
      clearProvidersCache();
      console.log(`✅ Config loaded (v${configVersion})`);
    } catch (err) {
      console.error('❌ Failed to load initial config:', (err as Error).message);
      throw err;
    }
  }

  // Setup config watching/syncing if supported
  if (configSource.watch) {
    configSource.watch(async () => {
      try {
        const updated = await configSource.load();
        if (updated.version !== configVersion) {
          config = updated;
          configVersion = updated.version;
          clearProvidersCache();
          console.log(`✅ Config synced (v${configVersion})`);
        }
      } catch (err) {
        console.error('❌ Config sync failed:', (err as Error).message);
      }
    });
  }

  // Heartbeat & usage batch upload loop (only if connected to cloud)
  let heartbeatInterval: NodeJS.Timeout | undefined;
  if (profile.cloudUrl && profile.deviceToken) {
    heartbeatInterval = setInterval(async () => {
      const batch = pendingUsageEvents.splice(0, 200);
      try {
        const res = await fetch(`${profile.cloudUrl}/api/local/usage/batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${profile.deviceToken}`,
          },
          body: JSON.stringify({ events: batch }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok && batch.length > 0) {
          pendingUsageEvents.unshift(...batch);
        }
      } catch (err) {
        if (batch.length > 0) {
          pendingUsageEvents.unshift(...batch);
        }
        console.error('❌ Heartbeat failed:', (err as Error).message);
      }
    }, 60_000);
    if (typeof heartbeatInterval.unref === 'function') {
      heartbeatInterval.unref();
    }
  }

  const requireAuth = !isLoopbackHost(profile.listenHost) || Boolean(process.env.RELAY_API_KEY?.trim());
  const isCloudConnected = Boolean(profile.cloudUrl && profile.deviceToken);
  const recordLocalUsage = (event: {
    provider: string;
    model: string;
    apiKeyHash: string;
    statusCode: number;
    promptTokens: number;
    completionTokens: number;
    latencyMs: number;
    isStream: boolean;
  }) => {
    if (isCloudConnected) {
      if (pendingUsageEvents.length >= 2000) {
        pendingUsageEvents.splice(0, 200);
      }
      pendingUsageEvents.push(event);
    }
    if (useLocalFileKV) {
      const usageEvent = createUsageEvent(event);
      createUsageStorage()
        .then((storage) => storage.record(usageEvent))
        .catch(() => {});
      const logStore = getDefaultRequestLogStore();
      logStore
        .append({
          traceId: usageEvent.requestId || generateRequestId(),
          timestamp: new Date().toISOString(),
          apiKeyHash: event.apiKeyHash,
          model: event.model,
          provider: event.provider,
          status: event.statusCode >= 200 && event.statusCode < 400 ? 'success' : 'error',
          httpStatus: event.statusCode,
          latencyMs: event.latencyMs,
          promptTokens: event.promptTokens,
          completionTokens: event.completionTokens,
          totalTokens: event.promptTokens + event.completionTokens,
          isStream: event.isStream,
        })
        .catch(() => {});
    }
  };

  let adminApiModulePromise: Promise<typeof import('./admin-api')> | null = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const isAdminOrInternalApi =
      url.pathname === '/api/admin' ||
      url.pathname.startsWith('/api/admin/') ||
      url.pathname.startsWith('/api/local/') ||
      url.pathname === '/api/cron/probe' ||
      url.pathname === '/api/status';

    // CORS preflight support for local browser tools on /v1/* and /v1beta/*;
    // keep /api/admin/* strictly same-origin (no wildcard CORS).
    if (!isAdminOrInternalApi) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Goog-Api-Key, Anthropic-Version, Anthropic-Beta, X-Request-ID');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: pkg.version, config_version: configVersion, web_ui: isWebUiAvailable() }));
      return;
    }

    // Embedded WebUI static SPA & assets (/, /admin, /_airelay-web/*)
    if (handleLocalWebUi(req, res, url)) {
      return;
    }

    const webHeaders = toWebHeaders(req.headers);

    // Embedded Admin & Local API routes
    if (isAdminOrInternalApi) {
      if (!useLocalFileKV) {
        ensureLocalDataDir();
      }
      adminApiModulePromise ??= import('./admin-api');
      const { handleLocalAdminApi } = await adminApiModulePromise;
      const handled = await handleLocalAdminApi(req, res, url, webHeaders);
      if (handled) return;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
      return;
    }
    if (requireAuth) {
      const fakeReq = new Request(url.toString(), { headers: webHeaders });
      if (!(await validateAuth(fakeReq))) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key.', type: 'authentication_error', code: 401 } }));
        return;
      }
    }

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      try {
        const allProviders = await getAllProviders();
        await initAllKeyPools(allProviders);
        const poolStats = getKeyPoolStats();
        const hidden = new Set(config?.modelAliases?.hidden || []);
        const created = Math.floor(Date.now() / 1000);
        const data: Array<Record<string, unknown>> = [];

        for (const [providerId, pConfig] of Object.entries(allProviders)) {
          const hasKeys = (poolStats[providerId]?.available || 0) > 0;
          for (const model of pConfig.models || []) {
            if (hidden.has(model.id)) continue;
            data.push({
              id: model.id,
              object: 'model',
              created,
              owned_by: providerId,
              display_name: model.displayName,
              context_window: model.contextWindow,
              configured: hasKeys,
            });
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (err as Error).message, type: 'server_error', code: 500 } }));
      }
      return;
    }

    if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') {
      try {
        const requestedModel = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
        const allProviders = await getAllProviders();
        const created = Math.floor(Date.now() / 1000);

        for (const [providerId, pConfig] of Object.entries(allProviders)) {
          const found = (pConfig.models || []).find((m) => m.id === requestedModel);
          if (found) {
            await getKeyPool(pConfig);
            const poolStats = getKeyPoolStats();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: found.id,
                object: 'model',
                created,
                owned_by: providerId,
                display_name: found.displayName,
                context_window: found.contextWindow,
                configured: (poolStats[providerId]?.available || 0) > 0,
              })
            );
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Model '${requestedModel}' not found.`, type: 'not_found_error', code: 404 } }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (err as Error).message, type: 'server_error', code: 500 } }));
      }
      return;
    }

    if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
      try {
        const rawBody = await readNodeRequestBody(req);
        let body: any;
        try {
          body = JSON.parse(rawBody);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid JSON in request body.' } }));
          return;
        }
        const inputTokens = Math.max(1, Math.ceil(JSON.stringify({
          system: body?.system ?? '',
          messages: body?.messages ?? [],
          tools: body?.tools ?? [],
        }).length / 4));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: inputTokens }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'server_error', message: (err as Error).message } }));
      }
      return;
    }

    // Gemini native model list: GET /v1beta/models
    if (req.method === 'GET' && url.pathname === '/v1beta/models') {
      const providers = await getAllProviders();
      const seen = new Set<string>();
      const models: Array<Record<string, unknown>> = [];
      for (const provider of Object.values(providers)) {
        for (const m of provider.models || []) {
          if (!m.id || seen.has(m.id)) continue;
          seen.add(m.id);
          models.push({
            name: `models/${m.id}`,
            displayName: m.displayName || m.id,
            inputTokenLimit: m.contextWindow || 128000,
            outputTokenLimit: m.maxOutput || 65536,
            supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models }));
      return;
    }

    // Gemini native protocol: POST /v1beta/models/{model}:generateContent | :streamGenerateContent
    if (req.method === 'POST' && url.pathname.startsWith('/v1beta/models/')) {
      const rawAction = url.pathname.slice('/v1beta/models/'.length);
      const parsedAction = parseGeminiModelAction(rawAction);
      if (!parsedAction) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: `Unsupported Gemini model action: ${rawAction}. Expected {model}:generateContent or {model}:streamGenerateContent.`,
              status: 'INVALID_ARGUMENT',
            },
          })
        );
        return;
      }

      const startTime = Date.now();
      const clientAbortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) clientAbortController.abort();
      };
      res.once('close', onResClose);

      try {
        const headerSizeCheck = validateContentLengthHeader(webHeaders);
        if (!headerSizeCheck.valid) {
          throw new RelayError(headerSizeCheck.error || 'Payload too large', 'invalid_request_error', 400);
        }
        const rawBody = await readNodeRequestBody(req);
        const sizeCheck = validateRequestSize(Buffer.byteLength(rawBody, 'utf8'));
        if (!sizeCheck.valid) {
          throw new RelayError(sizeCheck.error || 'Payload too large', 'invalid_request_error', 400);
        }

        let geminiBody: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawBody);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not object');
          }
          geminiBody = parsed as Record<string, unknown>;
        } catch {
          throw new RelayError('Invalid JSON in request body.', 'invalid_request_error', 400);
        }

        const userAgent = webHeaders.get('user-agent') || undefined;
        const passthroughHeaders = collectPassthroughHeaders(webHeaders);
        const { response, provider, apiKey, geminiTranslatedFromOpenAI, abortUpstream } = await relayRequest(
          { model: parsedAction.model, stream: parsedAction.isStream, geminiBody },
          'geminiNative',
          userAgent,
          rawBody,
          passthroughHeaders,
          clientAbortController.signal
        );

        logRelayTraffic({
          method: 'POST',
          path: '/v1beta/models',
          model: parsedAction.model,
          provider: provider.name,
          status: response.status,
          latencyMs: Date.now() - startTime,
          stream: parsedAction.isStream,
        });

        if (parsedAction.isStream && response.ok && response.body) {
          const outStream = geminiTranslatedFromOpenAI
            ? transformOpenAIStreamToGeminiSSE(response.body, { abortUpstream })
            : response.body;
          res.writeHead(response.status, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Relay-Provider': provider.name,
            'X-Relay-Key': apiKey.hash,
          });
          const reader = outStream.getReader();
          let streamBytes = 0;
          let clientClosed = clientAbortController.signal.aborted;
          const onStreamAbort = () => {
            clientClosed = true;
            reader.cancel().catch(() => {});
            abortUpstream?.();
          };
          if (clientClosed) {
            onStreamAbort();
          } else {
            clientAbortController.signal.addEventListener('abort', onStreamAbort, { once: true });
          }
          try {
            while (!clientClosed) {
              const { done, value } = await reader.read();
              if (done || clientClosed) break;
              if (value) {
                streamBytes += value.byteLength;
                if (!res.write(value)) {
                  await new Promise<void>((resolve) => {
                    const onDone = () => {
                      res.off('drain', onDone);
                      res.off('close', onDone);
                      res.off('error', onDone);
                      resolve();
                    };
                    res.once('drain', onDone);
                    res.once('close', onDone);
                    res.once('error', onDone);
                  });
                }
              }
            }
          } finally {
            clientAbortController.signal.removeEventListener('abort', onStreamAbort);
            if (!res.writableEnded) res.end();
          }
          if (isCloudConnected || useLocalFileKV) {
            recordLocalUsage({
              provider: provider.name,
              model: parsedAction.model,
              apiKeyHash: apiKey.hash,
              statusCode: response.status,
              promptTokens: Math.max(1, Math.ceil(rawBody.length / 4)),
              completionTokens: Math.max(1, Math.round(streamBytes / 20)),
              latencyMs: Date.now() - startTime,
              isStream: true,
            });
          }
          return;
        }

        let responseText = await response.text();
        if (response.ok && geminiTranslatedFromOpenAI) {
          try {
            responseText = JSON.stringify(transformOpenAIToGemini(JSON.parse(responseText)));
          } catch {
            // Forward non-JSON body as-is
          }
        }
        res.writeHead(response.status, {
          'Content-Type': response.headers.get('content-type') || 'application/json',
          'X-Relay-Provider': provider.name,
          'X-Relay-Key': apiKey.hash,
        });
        res.end(responseText);
      } catch (err) {
        if (res.writableEnded || clientAbortController.signal.aborted) return;
        const status = err instanceof RelayError ? err.status : 500;
        const msg = err instanceof Error ? err.message : 'Internal server error';
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: status, message: msg, status: status === 400 ? 'INVALID_ARGUMENT' : 'INTERNAL' } }));
      } finally {
        res.off('close', onResClose);
      }
      return;
    }

    if (
      req.method === 'POST' &&
      (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/messages' || url.pathname === '/v1/responses')
    ) {
      const apiType =
        url.pathname === '/v1/messages'
          ? 'anthropicMessages'
          : url.pathname === '/v1/responses'
            ? 'responses'
            : 'chat';
      const startTime = Date.now();
      const clientAbortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) {
          clientAbortController.abort();
        }
      };
      res.once('close', onResClose);

      try {
        const headerSizeCheck = validateContentLengthHeader(webHeaders);
        if (!headerSizeCheck.valid) {
          throw new RelayError(headerSizeCheck.error || 'Payload too large', 'invalid_request_error', 400);
        }

        const rawBody = await readNodeRequestBody(req);
        const sizeCheck = validateRequestSize(Buffer.byteLength(rawBody, 'utf8'));
        if (!sizeCheck.valid) {
          throw new RelayError(sizeCheck.error || 'Payload too large', 'invalid_request_error', 400);
        }

        let body: any;
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new RelayError('Invalid JSON in request body.', 'invalid_request_error', 400);
        }

        if (!body?.model || typeof body.model !== 'string') {
          throw new RelayError('Missing required field: model.', 'invalid_request_error', 400);
        }

        const userAgent = webHeaders.get('user-agent') || undefined;
        const passthroughHeaders = collectPassthroughHeaders(webHeaders);
        const { response, provider, apiKey, abortUpstream } = await relayRequest(
          body,
          apiType,
          userAgent,
          rawBody,
          passthroughHeaders,
          clientAbortController.signal
        );
        const latencyMs = Date.now() - startTime;
        logRelayTraffic({
          method: 'POST',
          path: url.pathname,
          model: body.model,
          provider: provider.name,
          status: response.status,
          latencyMs,
          stream: Boolean(body.stream),
        });

        if (body.stream && response.ok && response.body) {
          res.writeHead(response.status, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Relay-Provider': provider.name,
            'X-Relay-Key': apiKey.hash,
          });
          const reader = response.body.getReader();
          let streamBytes = 0;
          let clientClosed = clientAbortController.signal.aborted;
          const onStreamAbort = () => {
            clientClosed = true;
            reader.cancel().catch(() => {});
            abortUpstream?.();
          };
          if (clientClosed) {
            onStreamAbort();
          } else {
            clientAbortController.signal.addEventListener('abort', onStreamAbort, { once: true });
          }
          try {
            while (!clientClosed) {
              const { done, value } = await reader.read();
              if (done || clientClosed) break;
              if (value) {
                streamBytes += value.byteLength;
                // Zero-copy Uint8Array write with downstream backpressure
                if (!res.write(value)) {
                  await new Promise<void>((resolve) => {
                    const onDone = () => {
                      res.off('drain', onDone);
                      res.off('close', onDone);
                      res.off('error', onDone);
                      resolve();
                    };
                    res.once('drain', onDone);
                    res.once('close', onDone);
                    res.once('error', onDone);
                  });
                }
              }
            }
          } finally {
            clientAbortController.signal.removeEventListener('abort', onStreamAbort);
            if (!res.writableEnded) res.end();
          }
          if (isCloudConnected) {
            recordLocalUsage({
              provider: provider.name,
              model: body.model,
              apiKeyHash: apiKey.hash,
              statusCode: response.status,
              promptTokens: Math.max(1, Math.ceil(rawBody.length / 4)),
              completionTokens: Math.max(1, Math.round(streamBytes / 20)),
              latencyMs: Date.now() - startTime,
              isStream: true,
            });
          }
          return;
        }

        let responseText = await response.text();
        const needsChatFromAnthropic = apiType === 'chat' && provider.headerFormat === 'anthropic';
        const needsAnthropicFromOpenAI = apiType === 'anthropicMessages' && provider.headerFormat !== 'anthropic';
        // Skip JSON.parse when no protocol translation or usage recording is needed.
        if (response.ok && (needsChatFromAnthropic || needsAnthropicFromOpenAI || isCloudConnected || useLocalFileKV)) {
          try {
            const parsed = JSON.parse(responseText);
            if (needsChatFromAnthropic) {
              responseText = JSON.stringify(transformAnthropicMessageToOpenAIChat(parsed, body.model));
            } else if (needsAnthropicFromOpenAI) {
              responseText = JSON.stringify(transformOpenAIToAnthropic(parsed, body.model));
            }
            if (isCloudConnected || useLocalFileKV) {
              recordLocalUsage({
                provider: provider.name,
                model: body.model,
                apiKeyHash: apiKey.hash,
                statusCode: response.status,
                promptTokens: Number(parsed?.usage?.prompt_tokens ?? parsed?.usage?.input_tokens ?? 0),
                completionTokens: Number(parsed?.usage?.completion_tokens ?? parsed?.usage?.output_tokens ?? 0),
                latencyMs,
                isStream: false,
              });
            }
          } catch {
            // Non-JSON upstream body; forward as-is
          }
        }

        res.writeHead(response.status, {
          'Content-Type': response.headers.get('content-type') || 'application/json',
          'X-Relay-Provider': provider.name,
          'X-Relay-Key': apiKey.hash,
        });
        res.end(responseText);
      } catch (err) {
        if (res.writableEnded || clientAbortController.signal.aborted) {
          return;
        }
        if (err instanceof RelayError) {
          res.writeHead(err.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: err.message, type: err.type, code: err.status } }));
          return;
        }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Internal relay error.', type: 'server_error', code: 500 } }));
      } finally {
        res.off('close', onResClose);
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not Found', type: 'not_found_error', code: 404 } }));
  });

  // Keep local agent connections warm across tool-call pauses
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(profile.listenPort, profile.listenHost, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : profile.listenPort;
      resolve({
        port: actualPort,
        async stop() {
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          relayConfigWatcher?.close();
          configSource.dispose?.();
          setDefaultConfigStore(null);
          return new Promise((done) => {
            server.close(() => done());
            // Immediately close idle keep-alive sockets instead of stalling 4-65s on shutdown
            if (typeof server.closeIdleConnections === 'function') {
              server.closeIdleConnections();
            }
          });
        },
      });
    });
  });
}
