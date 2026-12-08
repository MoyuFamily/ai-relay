import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  validateAuth,
  parseGeminiModelAction,
  transformGeminiToOpenAI,
  transformOpenAIToGemini,
  transformOpenAIStreamToGeminiSSE,
  buildHeaders,
} from '@/lib/relay';
import { isGeminiNativeProvider, getUpstreamGeminiUrl, clearProvidersCache } from '@/lib/providers';
import { POST as geminiActionPost } from '@/app/v1beta/models/[...modelAction]/route';
import { GET as geminiModelsGet } from '@/app/v1beta/models/route';
import { setDefaultConfigStore, __resetDefaultConfigStore } from '@/lib/config-store';
import type { ConfigStore } from '@/lib/config-store/types';
import type { ProviderConfig } from '@/lib/providers/types';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.RELAY_API_KEY = 'sk-relay-gemini-test-key';
  process.env.GEMINI_KEYS = 'AIza-upstream-google-key-1';
  process.env.OPENAI_KEYS = 'sk-upstream-openai-key-1';
  clearProvidersCache();
});

afterEach(() => {
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
  __resetDefaultConfigStore();
  clearProvidersCache();
  vi.restoreAllMocks();
});

describe('Gemini Native Protocol — Helpers & Auth', () => {
  it('authenticates x-goog-api-key header and ?key= query param', async () => {
    const reqHeader = new Request('https://relay.example.com/v1beta/models/gemini-4-neon:generateContent', {
      headers: { 'x-goog-api-key': 'sk-relay-gemini-test-key' },
    });
    expect(await validateAuth(reqHeader)).toBe(true);

    const reqQuery = new Request(
      'https://relay.example.com/v1beta/models/gemini-4-neon:generateContent?key=sk-relay-gemini-test-key'
    );
    expect(await validateAuth(reqQuery)).toBe(true);

    const reqBad = new Request(
      'https://relay.example.com/v1beta/models/gemini-4-neon:generateContent?key=wrong-key'
    );
    expect(await validateAuth(reqBad)).toBe(false);
  });

  it('parses Gemini model actions accurately', () => {
    expect(parseGeminiModelAction('gemini-4-neon:generateContent')).toEqual({
      model: 'gemini-4-neon',
      action: 'generateContent',
      isStream: false,
    });
    expect(parseGeminiModelAction('gemini-4-argon:streamGenerateContent')).toEqual({
      model: 'gemini-4-argon',
      action: 'streamGenerateContent',
      isStream: true,
    });
    expect(parseGeminiModelAction('models/gemini-4-neon:generateContent')).toEqual({
      model: 'gemini-4-neon',
      action: 'generateContent',
      isStream: false,
    });
    expect(parseGeminiModelAction('gemini-4-neon:countTokens')).toBeNull();
    expect(parseGeminiModelAction('invalid-no-colon')).toBeNull();
  });

  it('normalizes native Gemini upstream URLs from OpenAI-compat and bare origins', () => {
    const googleProvider: ProviderConfig = {
      name: 'google',
      displayName: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      modelPrefixes: ['gemini-'],
      headerFormat: 'openai',
      envKeyField: 'GEMINI_KEYS',
    };
    expect(isGeminiNativeProvider(googleProvider)).toBe(true);
    expect(getUpstreamGeminiUrl(googleProvider, 'gemini-4-neon', false)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent'
    );
    expect(getUpstreamGeminiUrl(googleProvider, 'gemini-4-neon', true)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'
    );

    const customGemini: ProviderConfig = {
      name: 'my_gemini_relay',
      displayName: 'My Gemini Relay',
      baseUrl: 'https://gemini.relay.example.com',
      modelPrefixes: ['gemini-'],
      headerFormat: 'gemini',
      envKeyField: 'MY_GEMINI_KEYS',
    };
    expect(isGeminiNativeProvider(customGemini)).toBe(true);
    expect(getUpstreamGeminiUrl(customGemini, 'gemini-4-argon', false)).toBe(
      'https://gemini.relay.example.com/v1beta/models/gemini-4-argon:generateContent'
    );
  });

  it('strips client x-goog-api-key from passthrough headers and sets upstream key', () => {
    const headers = buildHeaders(
      'gemini',
      'upstream-real-key',
      false,
      'agy-cli/2.0',
      undefined,
      { 'x-goog-api-key': 'client-relay-key-must-not-leak', 'x-custom-trace': 'abc' }
    );
    expect(headers['x-goog-api-key']).toBe('upstream-real-key');
    expect(headers['x-custom-trace']).toBe('abc');
    expect(headers['Authorization']).toBeUndefined();
  });
});

describe('Gemini Native Protocol — Bidirectional OpenAI Transforms', () => {
  it('converts Gemini GenerateContent body with systemInstruction, tools, images & generationConfig to OpenAI', () => {
    const openai = transformGeminiToOpenAI(
      {
        systemInstruction: { parts: [{ text: 'You are concise.' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Describe this' },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            ],
          },
          {
            role: 'model',
            parts: [{ functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } }],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'get_weather', response: { temp: 22 } } }],
          },
        ],
        generationConfig: {
          temperature: 0.3,
          topP: 0.9,
          maxOutputTokens: 1024,
          stopSequences: ['END'],
          responseMimeType: 'application/json',
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                description: 'Fetch weather',
                parameters: { type: 'object', properties: { city: { type: 'string' } } },
              },
            ],
          },
        ],
      },
      'gpt-6-luna',
      false
    );

    expect(openai.model).toBe('gpt-6-luna');
    expect(openai.temperature).toBe(0.3);
    expect(openai.max_tokens).toBe(1024);
    expect(openai.response_format).toEqual({ type: 'json_object' });
    const msgs = openai.messages as Array<Record<string, unknown>>;
    expect(msgs[0]).toEqual({ role: 'system', content: 'You are concise.' });
    expect(Array.isArray(msgs[1].content)).toBe(true);
    expect(msgs[2].role).toBe('assistant');
    expect(Array.isArray(msgs[2].tool_calls)).toBe(true);
    expect(msgs[3].role).toBe('tool');
    expect(Array.isArray(openai.tools)).toBe(true);
  });

  it('converts OpenAI Chat Completion JSON back to Gemini GenerateContent response', () => {
    const gemini = transformOpenAIToGemini({
      model: 'gpt-6-luna',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Hello from OpenAI relay!',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'ping', arguments: '{"ok":true}' },
              },
            ],
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    });

    const candidates = gemini.candidates as Array<Record<string, any>>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0].finishReason).toBe('STOP');
    expect(candidates[0].content.parts[0]).toEqual({ text: 'Hello from OpenAI relay!' });
    expect(candidates[0].content.parts[1]).toEqual({ functionCall: { name: 'ping', args: { ok: true } } });
    expect(gemini.usageMetadata).toEqual({
      promptTokenCount: 12,
      candidatesTokenCount: 8,
      totalTokenCount: 20,
    });
  });

  it('transforms OpenAI SSE stream into valid Gemini SSE frames with usage', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"choices":[{"index":0,"delta":{"content":"Hi "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"AGY!"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ];
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of sseChunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });

    let reportedPrompt = 0;
    let reportedCompletion = 0;
    const out = transformOpenAIStreamToGeminiSSE(upstream, {
      onUsage: (p, c) => {
        reportedPrompt = p;
        reportedCompletion = c;
      },
    });

    const text = await new Response(out).text();
    expect(text).toContain('"text":"Hi "');
    expect(text).toContain('"text":"AGY!"');
    expect(text).toContain('"finishReason":"STOP"');
    expect(text).toContain('"promptTokenCount":10');
    expect(reportedPrompt).toBe(10);
    expect(reportedCompletion).toBe(5);
  });
});

describe('Gemini Native Route Handlers (/v1beta/models/*)', () => {
  it('returns 401 UNAUTHENTICATED when API key is missing', async () => {
    const req = new NextRequest('https://relay.example.com/v1beta/models/gemini-4-neon:generateContent', {
      method: 'POST',
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    const res = await geminiActionPost(req, {
      params: Promise.resolve({ modelAction: ['gemini-4-neon:generateContent'] }),
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error?.status).toBe('UNAUTHENTICATED');
  });

  it('passes Gemini native request directly to Google Gemini upstream with x-goog-api-key', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      capturedBody = String(init?.body || '');
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Native Gemini reply' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
      });
    }) as typeof fetch;

    const rawReqBody = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] });
    const req = new NextRequest('https://relay.example.com/v1beta/models/gemini-4-neon:generateContent', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': 'sk-relay-gemini-test-key',
      },
      body: rawReqBody,
    });

    const res = await geminiActionPost(req, {
      params: Promise.resolve({ modelAction: ['gemini-4-neon:generateContent'] }),
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent');
    expect(capturedHeaders['x-goog-api-key']).toBe('AIza-upstream-google-key-1');
    expect(capturedBody).toBe(rawReqBody);
    const body = await res.json();
    expect(body.candidates[0].content.parts[0].text).toBe('Native Gemini reply');
  });

  it('translates Gemini native request when routed to an OpenAI-compatible provider', async () => {
    const customOpenAIRelay: ProviderConfig = {
      name: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      modelPrefixes: ['gpt-'],
      headerFormat: 'openai',
      envKeyField: 'OPENAI_KEYS',
      models: [{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna', contextWindow: 1000000 }],
    };

    const mockStore: ConfigStore = {
      getProviders: async () => ({ openai: customOpenAIRelay }),
      getProviderKeys: async () => ['sk-upstream-openai-key-1'],
      getModelAliases: async () => ({ aliases: {}, hidden: [] }),
      getPriorityRules: async () => [],
      getFallbackChain: async () => [],
      getConfigVersion: async () => 1,
    };
    setDefaultConfigStore(mockStore);
    clearProvidersCache();

    let capturedUrl = '';
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return Response.json({
        model: 'gpt-6-luna',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Translated from OpenAI' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 6, total_tokens: 13 },
      });
    }) as typeof fetch;

    const req = new NextRequest('https://relay.example.com/v1beta/models/gpt-6-luna:generateContent?key=sk-relay-gemini-test-key', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello via agy' }] }] }),
    });

    const res = await geminiActionPost(req, {
      params: Promise.resolve({ modelAction: ['gpt-6-luna:generateContent'] }),
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    const body = await res.json();
    expect(body.candidates[0].content.parts[0].text).toBe('Translated from OpenAI');
    expect(body.usageMetadata.totalTokenCount).toBe(13);
  });

  it('lists models on GET /v1beta/models in Gemini format', async () => {
    const req = new NextRequest('https://relay.example.com/v1beta/models?key=sk-relay-gemini-test-key');
    const res = await geminiModelsGet(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.models.some((m: { name: string }) => m.name === 'models/gemini-4-neon')).toBe(true);
  });

  it.each([
    { segments: ['vendor', 'model:generateContent'], stream: false, expectedModel: 'vendor/model' },
    { segments: ['slash_relay::vendor', 'nested', 'model:generateContent'], stream: false, expectedModel: 'vendor/nested/model' },
    { segments: ['slash_relay::vendor/nested/model:generateContent'], stream: false, expectedModel: 'vendor/nested/model' },
    { segments: ['slash_relay::vendor', 'nested', 'model:streamGenerateContent'], stream: true, expectedModel: 'vendor/nested/model' },
    { segments: ['slash_relay::vendor/nested/model:streamGenerateContent'], stream: true, expectedModel: 'vendor/nested/model' },
  ])('relays slash-containing models using catch-all params $segments', async ({ segments, stream, expectedModel }) => {
    const provider: ProviderConfig = {
      name: 'slash_relay',
      displayName: 'Slash model relay',
      baseUrl: 'https://slash.example.com/v1',
      modelPrefixes: ['vendor/'],
      headerFormat: 'openai',
      envKeyField: 'SLASH_RELAY_KEYS',
    };
    setDefaultConfigStore({
      getProviders: async () => ({ slash_relay: provider }),
      getProviderKeys: async () => ['sk-slash-upstream-key'],
      getModelAliases: async () => ({ aliases: {}, hidden: [] }),
      getPriorityRules: async () => [],
      getFallbackChain: async () => [],
      getConfigVersion: async () => 1,
    });
    clearProvidersCache();
    const upstreamFetch = vi.fn<typeof fetch>(async () => stream
      ? new Response('data: {"choices":[{"index":0,"delta":{"content":"Slash OK"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Slash OK' }, finish_reason: 'stop' }] })
    );
    globalThis.fetch = upstreamFetch as typeof fetch;
    const request = new NextRequest(`https://relay.example.com/v1beta/models/${segments.map(encodeURIComponent).join('/')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'sk-relay-gemini-test-key' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
    });
    const response = await geminiActionPost(request, { params: Promise.resolve({ modelAction: segments }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-relay-provider')).toBe('slash_relay');
    expect(upstreamFetch).toHaveBeenCalledWith('https://slash.example.com/v1/chat/completions', expect.objectContaining({
      body: expect.any(String),
    }));
    const upstreamBody = JSON.parse(upstreamFetch.mock.calls[0][1]?.body as string);
    expect(upstreamBody.model).toBe(expectedModel);
    expect(upstreamBody.stream).toBe(stream);
    expect(await response.text()).toContain('Slash OK');
  });
});
