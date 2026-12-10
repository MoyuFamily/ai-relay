import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startLocalServer, type LocalServer } from '../../cli/local/server';
import { InlineConfigSource } from '../../cli/lib/config-source';
import { resolveConfigSource } from '../../cli/lib/config-resolver';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { __adminConfigCacheForTests } from '@/lib/admin/admin-config';
import { __resetBootstrapAuthCacheForTests } from '@/lib/admin/bootstrap-auth';

describe('CLI Local Relay HTTP Server & Config Resolver', () => {
  let localServer: LocalServer | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    __resetDefaultConfigStore();
  });

  afterEach(async () => {
    if (localServer) {
      await localServer.stop();
      localServer = null;
    }
    __resetDefaultConfigStore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('preserves provider underscore IDs and /v1 base URLs when resolving inline env keys', async () => {
    const source = resolveConfigSource({
      env: {
        OPENAI_KEYS: 'sk-openai-inline',
        XIAOMI_CODING_KEYS: 'sk-mimo-coding',
      } as any,
    });
    expect(source).not.toBeNull();
    const snap = await source!.load();

    expect(snap.providers.openai.baseUrl).toBe('https://api.openai.com/v1');
    expect(snap.providers.xiaomi_coding).toBeDefined();
    expect(snap.providers.xiaomi_coding.baseUrl).toBe('https://token-plan-cn.xiaomimimo.com/v1');
    expect(snap.providerKeys.xiaomi_coding).toEqual(['sk-mimo-coding']);
  });

  it('serves /health, /v1/models, and relays /v1/chat/completions end-to-end on ephemeral loopback port', async () => {
    const upstreamCalls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://127.0.0.1:')) {
        return realFetch(input, init);
      }
      upstreamCalls.push(url);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_local_1',
          object: 'chat.completion',
          created: 1700000000,
          model: 'gpt-5.4-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'pong from local relay' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const configSource = new InlineConfigSource({
      version: 3,
      providers: {
        openai: {
          name: 'openai',
          displayName: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          headerFormat: 'openai',
          modelPrefixes: ['gpt-'],
          envKeyField: 'OPENAI_KEYS',
          apiKeys: ['sk-local-test-key'],
          models: [{ id: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', contextWindow: 400000 }],
        },
      },
    });

    localServer = await startLocalServer({
      profile: {
        deviceName: 'test-mac',
        listenHost: '127.0.0.1',
        listenPort: 0, // OS-assigned ephemeral port
        configVersion: 3,
      },
      configSource,
    });

    const base = `http://127.0.0.1:${localServer.port}`;

    const healthRes = await realFetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson).toMatchObject({ status: 'ok', config_version: 3 });

    const modelsRes = await realFetch(`${base}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = await modelsRes.json();
    expect(modelsJson.data.some((m: any) => m.id === 'gpt-5.4-mini')).toBe(true);

    const chatRes = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.4-mini',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get('x-relay-provider')).toBe('openai');
    const chatJson = await chatRes.json();
    expect(chatJson.choices[0].message.content).toBe('pong from local relay');
    expect(upstreamCalls).toEqual(['https://api.openai.com/v1/chat/completions']);
  });

  it('serves embedded WebUI (/admin) and /api/admin/* backed by local FileKV with live relay sync', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'airelay-webui-test-'));
    vi.stubEnv('AIRELAY_HOME', tmpHome);
    vi.stubEnv('RELAY_DATA_DIR', path.join(tmpHome, 'data'));
    vi.stubEnv('RELAY_API_KEY', '');
    vi.stubEnv('RELAY_ADMIN_KEY', '');
    __adminConfigCacheForTests.resetClients();
    __resetBootstrapAuthCacheForTests();

    const upstreamCalls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://127.0.0.1:')) {
        return realFetch(input, init);
      }
      upstreamCalls.push(url);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_webui_1',
          object: 'chat.completion',
          created: 1700000001,
          model: 'webui-test-model',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'hello from webui provider' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      // Zero-config startup (no relay-config.json needed)
      localServer = await startLocalServer({
        profile: {
          deviceName: 'webui-test-mac',
          listenHost: '127.0.0.1',
          listenPort: 0,
          configVersion: 1,
        },
      });

      const base = `http://127.0.0.1:${localServer.port}`;

      // 1. Embedded WebUI routes (when built under cli/dist/web)
      const healthJson = await (await realFetch(`${base}/health`)).json();
      if (healthJson.web_ui) {
        const rootRes = await realFetch(`${base}/`, { redirect: 'manual' });
        expect(rootRes.status).toBe(302);
        expect(rootRes.headers.get('location')).toBe('/admin');

        const adminPage = await realFetch(`${base}/admin`);
        expect(adminPage.status).toBe(200);
        expect(await adminPage.text()).toContain('/_airelay-web/app.js');

        const jsRes = await realFetch(`${base}/_airelay-web/app.js`);
        expect(jsRes.status).toBe(200);

        const traversalRes = await realFetch(`${base}/_airelay-web/..%2Fpackage.json`);
        expect([400, 404]).toContain(traversalRes.status);
      }

      // 2. Bootstrap local admin key via /api/admin/bootstrap (no wildcard CORS)
      const bootGet = await realFetch(`${base}/api/admin/bootstrap`);
      expect(bootGet.status).toBe(200);
      expect(bootGet.headers.get('access-control-allow-origin')).toBeNull();
      const bootStatus = await bootGet.json();
      expect(bootStatus.initialized).toBe(false);
      expect(bootStatus.canBootstrap).toBe(true);
      expect(bootStatus.storageBackend).toBe('file');

      const bootPost = await realFetch(`${base}/api/admin/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(bootPost.status).toBe(201);
      const bootRecord = await bootPost.json();
      const adminKey = bootRecord.apiKey as string;
      expect(adminKey).toMatch(/^sk-relay-/);

      // 3. Unauthenticated /api/admin must be rejected
      const unauthRes = await realFetch(`${base}/api/admin`);
      expect(unauthRes.status).toBe(401);

      // 4. Add a custom provider + API key via /api/admin/providers and verify immediate live relay
      const addProvRes = await realFetch(`${base}/api/admin/providers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminKey}`,
        },
        body: JSON.stringify({
          name: 'webui_relay',
          displayName: 'WebUI Relay',
          baseUrl: 'https://relay.example.test/v1',
          headerFormat: 'openai',
          modelPrefixes: ['webui-test-'],
          models: [{ id: 'webui-test-model', displayName: 'WebUI Test Model', contextWindow: 128000 }],
        }),
      });
      expect(addProvRes.status).toBe(200);

      const addKeyRes = await realFetch(`${base}/api/admin/providers/webui_relay/keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminKey}`,
        },
        body: JSON.stringify({ key: 'sk-webui-upstream-1234567890' }),
      });
      expect(addKeyRes.status).toBe(200);

      const modelsRes = await realFetch(`${base}/v1/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = await modelsRes.json();
      expect(modelsJson.data.some((m: any) => m.id === 'webui-test-model')).toBe(true);

      const chatRes = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'webui-test-model',
          messages: [{ role: 'user', content: 'hi webui' }],
        }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get('x-relay-provider')).toBe('webui_relay');
      const chatJson = await chatRes.json();
      expect(chatJson.choices[0].message.content).toBe('hello from webui provider');
      expect(upstreamCalls).toEqual(['https://relay.example.test/v1/chat/completions']);
    } finally {
      if (localServer) {
        await localServer.stop();
        localServer = null;
      }
      __adminConfigCacheForTests.resetClients();
      __resetBootstrapAuthCacheForTests();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
