import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as responsesPOST } from '@/app/v1/responses/route';
import { POST as messagesPOST } from '@/app/v1/messages/route';
import { POST as geminiPOST } from '@/app/v1beta/models/[...modelAction]/route';
import { buildImportedProviderConfig } from '@/app/admin/provider-import';
import { __adminConfigCacheForTests, createMemoryMockKV, saveCustomProvider, setManagedKeys } from '@/lib/admin/admin-config';
import { __resetRuntimeSettingsCacheForTests } from '@/lib/admin/runtime-settings';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { clearProvidersCache, type ProviderConfig } from '@/lib/providers';
import { __resetKeyPoolsForTests } from '@/lib/relay/key-pool';
import * as rateLimiter from '@/lib/relay/rate-limiter';
import { InlineConfigSource } from '../../cli/lib/config-source';
import { startLocalServer, type LocalServer } from '../../cli/local/server';

const CLIENT_HEADERS = {
  'user-agent': 'codex_cli_rs/0.146.0 (Mac OS 15.0; arm64)',
  originator: 'codex_cli_rs',
  version: '0.146.0',
  'openai-beta': 'responses=experimental',
  'x-codex-window-id': 'window-test',
  'x-codex-turn-metadata': '{"turn_id":"turn-test"}',
  session_id: 'session-test',
  thread_id: 'thread-test',
};
const UPSTREAM_KEY = 'sk-client-restricted-upstream';
const RESPONSE = {
  id: 'resp_client_identity',
  object: 'response',
  status: 'completed',
  output: [],
  usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
};
const STREAM_RESPONSE = [
  'event: response.completed',
  'data: ' + JSON.stringify({ type: 'response.completed', response: RESPONSE }),
  '',
  '',
].join('\n');

function makeProvider(): ProviderConfig {
  return {
    ...buildImportedProviderConfig({
      payload: { id: 'restricted', baseUrl: 'https://restricted.example.com/v1', apiKey: UPSTREAM_KEY },
      providers: [],
      models: [{ id: 'client-model', displayName: 'Client test model', contextWindow: 32000 }],
    }),
    isCustom: true,
    tier: 1,
  };
}

function requestBody(stream = false, model = 'client-model') {
  return {
    model,
    stream,
    store: false,
    instructions: 'You are a coding assistant.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
    client_metadata: { 'x-codex-window-id': 'window-test', 'x-codex-installation-id': 'installation-test' },
    prompt_cache_key: 'session-test',
  };
}

function makeRequest(body: string, headers: Record<string, string> = CLIENT_HEADERS): NextRequest {
  return new NextRequest('http://localhost/v1/responses', {
    method: 'POST',
    headers: {
      ...headers,
      authorization: 'Bearer relay-client-test-key',
      'content-type': 'application/json',
      cookie: 'private-session=test',
      'x-forwarded-for': '192.0.2.10',
    },
    body,
  });
}

describe('Client-restricted upstream compatibility', () => {
  let localServer: LocalServer | undefined;

  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('RELAY_API_KEY', 'relay-client-test-key');
    vi.stubEnv('RELAY_DAILY_LIMIT', '0');
    vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');
    vi.stubGlobal('_mockKVInstance', createMemoryMockKV());
    __adminConfigCacheForTests.resetClients();
    __resetDefaultConfigStore();
    __resetRuntimeSettingsCacheForTests();
    __resetKeyPoolsForTests();
    clearProvidersCache();
    vi.spyOn(rateLimiter, 'backoffSleep').mockResolvedValue(0);
  });

  afterEach(async () => {
    await localServer?.stop();
    localServer = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    __resetDefaultConfigStore();
    __resetRuntimeSettingsCacheForTests();
    __resetKeyPoolsForTests();
    clearProvidersCache();
    __adminConfigCacheForTests.resetClients();
  });

  it.each([
    { runtime: 'web', stream: false, mapped: false },
    { runtime: 'web', stream: true, mapped: false },
    { runtime: 'web', stream: true, mapped: true },
    { runtime: 'local', stream: false, mapped: false },
    { runtime: 'local', stream: true, mapped: false },
    { runtime: 'local', stream: true, mapped: true },
  ])('preserves Codex requests through $runtime (stream=$stream, mapped=$mapped)', async ({ runtime, stream, mapped }) => {
    const provider = makeProvider();
    if (mapped) {
      provider.modelPrefixes = ['client-'];
      provider.modelMapping = { 'client-alias': 'client-model' };
    }
    const body = requestBody(stream, mapped ? 'client-alias' : 'client-model');
    const rawBody = JSON.stringify(body, null, 2);
    const upstreamCalls: Array<{ url: string; headers: Headers; body: string }> = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      const headers = new Headers(init?.headers);
      upstreamCalls.push({ url, headers, body: String(init?.body) });
      // The original client supplies the UA/version, originator and engine
      // fingerprint signals checked by the restricted upstream fixture.
      const identityMatches = Object.entries(CLIENT_HEADERS).every(([name, value]) => headers.get(name) === value);
      if (!identityMatches) {
        return new Response(JSON.stringify({ error: { message: 'This account only allows Codex official clients' } }), {
          status: 403, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(stream ? STREAM_RESPONSE : JSON.stringify(RESPONSE), {
        headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
      });
    });

    const request = makeRequest(rawBody);
    let response: Response;
    if (runtime === 'local') {
      localServer = await startLocalServer({
        profile: { deviceName: 'client-test', listenHost: '127.0.0.1', listenPort: 0, configVersion: 1 },
        configSource: new InlineConfigSource({
          version: 1,
          providers: { [provider.name]: { ...provider, apiKeys: [UPSTREAM_KEY] } },
        }),
      });
      response = await realFetch('http://127.0.0.1:' + localServer.port + '/v1/responses', {
        method: 'POST', headers: request.headers, body: rawBody,
      });
    } else {
      await saveCustomProvider(provider);
      await setManagedKeys(provider.name, [UPSTREAM_KEY]);
      response = await responsesPOST(request);
    }

    expect(response.status).toBe(200);
    if (stream) {
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(await response.text()).toBe(STREAM_RESPONSE);
    } else {
      expect(await response.json()).toEqual(RESPONSE);
    }
    expect(upstreamCalls).toHaveLength(1);
    const upstream = upstreamCalls[0];
    expect(upstream.url).toBe(provider.baseUrl + '/responses');
    expect(upstream.headers.get('authorization')).toBe('Bearer ' + UPSTREAM_KEY);
    expect(upstream.headers.get('cookie')).toBeNull();
    expect(upstream.headers.get('x-forwarded-for')).toBeNull();
    expect(JSON.parse(upstream.body)).toEqual({ ...body, model: 'client-model' });
    if (!mapped) expect(upstream.body).toBe(rawBody);
  });

  it.each(['key rotation', 'provider fallback'])('preserves client identity during %s after an HTML rejection', async (retryMode) => {
    const primary = makeProvider();
    const backup: ProviderConfig = {
      ...primary,
      name: 'backup',
      baseUrl: 'https://backup.example.com/v1',
      userAgent: 'another-browser/1.0',
      tier: 2,
    };
    if (retryMode === 'provider fallback') {
      primary.fallbackProviders = [backup.name];
      await saveCustomProvider(backup);
      await setManagedKeys(backup.name, ['sk-backup-client-upstream']);
    }
    await saveCustomProvider(primary);
    await setManagedKeys(primary.name, retryMode === 'key rotation'
      ? [UPSTREAM_KEY, 'sk-second-client-upstream']
      : [UPSTREAM_KEY]);
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(RESPONSE), { headers: { 'content-type': 'application/json' } }));

    const body = requestBody();
    const response = await responsesPOST(makeRequest(JSON.stringify(body)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(RESPONSE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const credentials = new Set<string | null>();
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(CLIENT_HEADERS)) {
        expect(headers.get(name)).toBe(value);
      }
      credentials.add(headers.get('authorization'));
      expect(JSON.parse(String(init?.body))).toEqual(body);
    }
    expect(credentials.size).toBe(2);
    const expectedProvider = retryMode === 'provider fallback' ? backup : primary;
    expect(fetchMock.mock.calls[1][0]).toBe(expectedProvider.baseUrl + '/responses');
  });

  it.each([
    { client: 'cc', runtime: 'web', stream: false },
    { client: 'cc', runtime: 'web', stream: true },
    { client: 'cc', runtime: 'local', stream: false },
    { client: 'cc', runtime: 'local', stream: true },
    { client: 'agy', runtime: 'web', stream: false },
    { client: 'agy', runtime: 'web', stream: true },
    { client: 'agy', runtime: 'local', stream: false },
    { client: 'agy', runtime: 'local', stream: true },
  ])('preserves $client native requests through $runtime (stream=$stream)', async ({ client, runtime, stream }) => {
    const isClaude = client === 'cc';
    const model = isClaude ? 'claude-client-test' : 'gemini-client-test';
    const provider: ProviderConfig = {
      ...makeProvider(),
      headerFormat: isClaude ? 'anthropic' : 'gemini',
      baseUrl: isClaude ? 'https://restricted.example.com/v1' : 'https://restricted.example.com/v1beta',
      modelPrefixes: [model],
      models: [{ id: model, displayName: model, contextWindow: 32000 }],
    };
    // Representative client headers supplied by the caller. These fixtures
    // verify transport preservation without depending on installed CLI versions.
    const clientHeaders: Record<string, string> = isClaude ? {
      'user-agent': 'claude-cli/2.1.0 (external, cli)',
      'x-app': 'cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219',
      'x-stainless-lang': 'js',
      'x-claude-code-session-id': 'claude-session-test',
    } : {
      'user-agent': 'agy-cli/2.0',
      'x-goog-api-client': 'gl-node/22.0.0 gccl/1.20.0',
      'x-goog-request-params': 'model=models/' + model,
    };
    const body = isClaude ? {
      model,
      stream,
      max_tokens: 16,
      system: [{ type: 'text', text: 'Client system instructions', cache_control: { type: 'ephemeral' } }],
      metadata: { user_id: JSON.stringify({ device_id: 'device-test', session_id: 'session-test' }) },
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
    } : {
      systemInstruction: { parts: [{ text: 'Client system instructions' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello', thoughtSignature: 'signature-test' }] }],
      generationConfig: { maxOutputTokens: 16 },
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'object', properties: {} } }] }],
    };
    const reply = isClaude ? {
      id: 'msg_client_test', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 2 },
    } : {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
    };
    const responseText = stream
      ? ['data: ' + JSON.stringify(reply), '', ''].join('\n')
      : JSON.stringify(reply);
    const rawBody = JSON.stringify(body, null, 2);
    const action = model + (stream ? ':streamGenerateContent' : ':generateContent');
    const path = isClaude ? '/v1/messages' : '/v1beta/models/' + action;
    const realFetch = globalThis.fetch;
    const upstreamCalls: Array<{ url: string; headers: Headers; body: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      upstreamCalls.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response(responseText, {
        headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
      });
    });
    const request = new NextRequest('http://localhost' + path, {
      method: 'POST',
      headers: {
        ...clientHeaders,
        [isClaude ? 'x-api-key' : 'x-goog-api-key']: 'relay-client-test-key',
        'content-type': 'application/json',
      },
      body: rawBody,
    });
    let response: Response;
    if (runtime === 'local') {
      localServer = await startLocalServer({
        profile: { deviceName: 'client-test', listenHost: '127.0.0.1', listenPort: 0, configVersion: 1 },
        configSource: new InlineConfigSource({
          version: 1,
          providers: { [provider.name]: { ...provider, apiKeys: [UPSTREAM_KEY] } },
        }),
      });
      response = await realFetch('http://127.0.0.1:' + localServer.port + path, {
        method: 'POST', headers: request.headers, body: rawBody,
      });
    } else {
      await saveCustomProvider(provider);
      await setManagedKeys(provider.name, [UPSTREAM_KEY]);
      response = isClaude
        ? await messagesPOST(request)
        : await geminiPOST(request, { params: Promise.resolve({ modelAction: [action] }) });
    }
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(responseText);
    expect(upstreamCalls).toHaveLength(1);
    const upstream = upstreamCalls[0];
    expect(upstream.url).toBe('https://restricted.example.com' + path + (!isClaude && stream ? '?alt=sse' : ''));
    expect(upstream.body).toBe(rawBody);
    for (const [name, value] of Object.entries(clientHeaders)) {
      expect(upstream.headers.get(name)).toBe(value);
    }
    expect(upstream.headers.get(isClaude ? 'x-api-key' : 'x-goog-api-key')).toBe(UPSTREAM_KEY);
    expect(upstream.headers.get('authorization')).toBeNull();
  });

  it('keeps an upstream client restriction effective for other clients', async () => {
    const provider = makeProvider();
    await saveCustomProvider(provider);
    await setManagedKeys(provider.name, [UPSTREAM_KEY]);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: { message: 'This account only allows Codex official clients' } }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    ));
    const response = await responsesPOST(makeRequest(JSON.stringify(requestBody()), { 'user-agent': 'another-agent/1.0' }));
    expect(response.status).toBe(502);
    await response.text();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get('user-agent')).toBe('another-agent/1.0');
    expect(headers.get('originator')).toBeNull();
    expect(headers.get('x-codex-window-id')).toBeNull();
  });
});
