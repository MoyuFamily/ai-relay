import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __adminConfigCacheForTests,
  createMemoryMockKV,
  saveCustomProvider,
  setFallbackChain,
  setManagedKeys,
} from '@/lib/admin/admin-config';
import { clearProvidersCache } from '@/lib/providers';
import { relayRequest } from '@/lib/relay';
import { clearKeyCooldown, updateMemoryKeyPool } from '@/lib/relay/key-pool';
import * as rateLimiter from '@/lib/relay/rate-limiter';

function installMockKV() {
  const mock = createMemoryMockKV();
  (global as any)._mockKVInstance = mock;
  (global as any)._mockKVInstance._isMock = true;
  return mock;
}

function resetGlobalRelayState() {
  __adminConfigCacheForTests.clear();
  clearProvidersCache();
  const pools = (globalThis as any).__aiRelayKeyPools as Map<string, unknown> | undefined;
  pools?.clear();
  const cooldowns = (globalThis as any).__aiRelayCooldowns as Map<string, unknown> | undefined;
  cooldowns?.clear();
  const buckets = (globalThis as any).__aiRelayRateLimitBuckets as Map<string, unknown> | undefined;
  buckets?.clear();
  const circuits = (globalThis as any).__aiRelayCircuitBreakers as Map<string, unknown> | undefined;
  circuits?.clear();
}

function okChatResponse(model: string) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('service_tier upstream compatibility', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetGlobalRelayState();
    installMockKV();
    clearKeyCooldown('sk-test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('strips service_tier and disables rawPayload forwarding for prod_adaptionlabs_ai', async () => {
    await saveCustomProvider({
      name: 'prod_adaptionlabs_ai',
      displayName: 'Adaption Labs',
      baseUrl: 'https://prod.adaptionlabs.ai/v1',
      modelPrefixes: ['qwen4-'],
      headerFormat: 'openai',
      envKeyField: 'PROD_ADAPTIONLABS_AI_KEYS',
      models: [{ id: 'qwen4-35b-a3b', displayName: 'Qwen4 35B A3B', contextWindow: 131072, supportsVision: true }],
      isCustom: true,
    });
    await setManagedKeys('prod_adaptionlabs_ai', ['sk-adaption-1']);

    let sentRawBody: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentRawBody = typeof init?.body === 'string' ? init.body : undefined;
        return okChatResponse('qwen4-35b-a3b');
      })
    );

    const rawBody =
      '{  "model" : "qwen4-35b-a3b" , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    const result = await relayRequest(JSON.parse(rawBody), 'chat', undefined, rawBody);

    expect(result.provider.name).toBe('prod_adaptionlabs_ai');
    expect(sentRawBody).toBeDefined();
    expect(sentRawBody).not.toBe(rawBody);
    const parsed = JSON.parse(sentRawBody!);
    expect(parsed.model).toBe('qwen4-35b-a3b');
    expect('service_tier' in parsed).toBe(false);
  });

  it('strips service_tier for pinned prod_adaptionlabs_ai::qwen4-35b-a3b and on Cloudflare streaming requests', async () => {
    vi.stubEnv('CF_PAGES', '1');
    await saveCustomProvider({
      name: 'prod_adaptionlabs_ai',
      displayName: 'Adaption Labs',
      baseUrl: 'https://prod.adaptionlabs.ai/v1',
      modelPrefixes: ['qwen4-'],
      headerFormat: 'openai',
      envKeyField: 'PROD_ADAPTIONLABS_AI_KEYS',
      models: [{ id: 'qwen4-35b-a3b', displayName: 'Qwen4 35B A3B', contextWindow: 131072, supportsVision: true }],
      isCustom: true,
    });
    await setManagedKeys('prod_adaptionlabs_ai', ['sk-adaption-1']);

    const sentPayloads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (typeof init?.body === 'string') sentPayloads.push(init.body);
        return okChatResponse('qwen4-35b-a3b');
      })
    );

    const cfStreamRaw =
      '{  "model" : "qwen4-35b-a3b" , "stream" : true , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(cfStreamRaw), 'chat', undefined, cfStreamRaw);

    const pinnedRaw =
      '{  "model" : "prod_adaptionlabs_ai::qwen4-35b-a3b" , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(pinnedRaw), 'chat', undefined, pinnedRaw);

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]).not.toBe(cfStreamRaw);
    expect(JSON.parse(sentPayloads[0])).toMatchObject({ model: 'qwen4-35b-a3b', stream: true });
    expect('service_tier' in JSON.parse(sentPayloads[0])).toBe(false);
    expect(JSON.parse(sentPayloads[1])).toMatchObject({ model: 'qwen4-35b-a3b' });
    expect('service_tier' in JSON.parse(sentPayloads[1])).toBe(false);
  });

  it('keeps rawPayload forwarding for prod_adaptionlabs_ai when service_tier is absent', async () => {
    await saveCustomProvider({
      name: 'prod_adaptionlabs_ai',
      displayName: 'Adaption Labs',
      baseUrl: 'https://prod.adaptionlabs.ai/v1',
      modelPrefixes: ['qwen4-'],
      headerFormat: 'openai',
      envKeyField: 'PROD_ADAPTIONLABS_AI_KEYS',
      models: [{ id: 'qwen4-35b-a3b', displayName: 'Qwen4 35B A3B', contextWindow: 131072, supportsVision: true }],
      isCustom: true,
    });
    await setManagedKeys('prod_adaptionlabs_ai', ['sk-adaption-1']);

    let sentRawBody: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentRawBody = typeof init?.body === 'string' ? init.body : undefined;
        return okChatResponse('qwen4-35b-a3b');
      })
    );

    const rawBody = '{  "model" : "qwen4-35b-a3b" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(rawBody), 'chat', undefined, rawBody);

    expect(sentRawBody).toBe(rawBody);
  });

  it('strips service_tier for non-OpenAI DeepSeek upstream and responses API', async () => {
    vi.stubEnv('DEEPSEEK_KEYS', 'sk-deepseek-1');
    updateMemoryKeyPool('deepseek', ['sk-deepseek-1'], 1);

    const sentPayloads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (typeof init?.body === 'string') sentPayloads.push(init.body);
        return okChatResponse('deepseek-flash');
      })
    );

    const chatRaw =
      '{  "model" : "deepseek-flash" , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(chatRaw), 'chat', undefined, chatRaw);

    const responsesRaw =
      '{  "model" : "deepseek-flash" , "service_tier" : "priority" , "input" : "hi"  }';
    await relayRequest(JSON.parse(responsesRaw), 'responses', undefined, responsesRaw);

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]).not.toBe(chatRaw);
    expect('service_tier' in JSON.parse(sentPayloads[0])).toBe(false);
    expect(sentPayloads[1]).not.toBe(responsesRaw);
    expect('service_tier' in JSON.parse(sentPayloads[1])).toBe(false);
  });

  it('preserves service_tier and rawPayload forwarding for OpenAI', async () => {
    vi.stubEnv('OPENAI_KEYS', 'sk-openai-1');
    updateMemoryKeyPool('openai', ['sk-openai-1'], 1);

    let sentRawBody: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentRawBody = typeof init?.body === 'string' ? init.body : undefined;
        return okChatResponse('gpt-6-luna');
      })
    );

    const rawBody =
      '{  "model" : "gpt-6-luna" , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(rawBody), 'chat', undefined, rawBody);

    expect(sentRawBody).toBe(rawBody);
    expect(JSON.parse(sentRawBody!).service_tier).toBe('priority');
  });

  it('preserves service_tier and rawPayload forwarding for evomap_ai', async () => {
    await saveCustomProvider({
      name: 'evomap_ai',
      displayName: 'EvoMap AI',
      baseUrl: 'https://evomap.example.com/v1',
      modelPrefixes: ['evomap-'],
      headerFormat: 'openai',
      envKeyField: 'EVOMAP_AI_KEYS',
      models: [
        { id: 'evomap-deepseek-flash', displayName: 'EvoMap DeepSeek Flash', contextWindow: 1048576, supportsVision: false },
      ],
      isCustom: true,
    });
    await setManagedKeys('evomap_ai', ['sk-evomap-1']);

    let sentRawBody: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentRawBody = typeof init?.body === 'string' ? init.body : undefined;
        return okChatResponse('evomap-deepseek-flash');
      })
    );

    const rawBody =
      '{  "model" : "evomap-deepseek-flash" , "service_tier" : "priority" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(rawBody), 'chat', undefined, rawBody);

    expect(sentRawBody).toBe(rawBody);
    expect(JSON.parse(sentRawBody!).service_tier).toBe('priority');
  });

  it('preserves native Anthropic service_tier and rawPayload forwarding on /v1/messages', async () => {
    vi.stubEnv('CLAUDE_KEYS', 'sk-claude-1');
    updateMemoryKeyPool('anthropic', ['sk-claude-1'], 1);

    let sentRawBody: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentRawBody = typeof init?.body === 'string' ? init.body : undefined;
        return new Response(
          JSON.stringify({ id: 'msg-1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const rawBody =
      '{  "model" : "claude-sonnet-5-5" , "max_tokens" : 128 , "service_tier" : "standard_only" , "messages" : [{"role":"user","content":"hi"}]  }';
    await relayRequest(JSON.parse(rawBody), 'anthropicMessages', undefined, rawBody);

    expect(sentRawBody).toBe(rawBody);
    expect(JSON.parse(sentRawBody!).service_tier).toBe('standard_only');
  });

  it('strips service_tier only on non-OpenAI hops without mutating body for subsequent supported fallbacks', async () => {
    vi.spyOn(rateLimiter, 'backoffSleep').mockResolvedValue(0);

    await saveCustomProvider({
      name: 'prod_adaptionlabs_ai',
      displayName: 'Adaption Labs',
      baseUrl: 'https://prod.adaptionlabs.ai/v1',
      modelPrefixes: ['qwen4-'],
      headerFormat: 'openai',
      envKeyField: 'PROD_ADAPTIONLABS_AI_KEYS',
      modelMapping: { 'gpt-6-luna': 'qwen4-35b-a3b' },
      models: [{ id: 'qwen4-35b-a3b', displayName: 'Qwen4 35B A3B', contextWindow: 131072, supportsVision: true }],
      isCustom: true,
    });
    await saveCustomProvider({
      name: 'evomap_ai',
      displayName: 'EvoMap AI',
      baseUrl: 'https://evomap.example.com/v1',
      modelPrefixes: ['evomap-'],
      headerFormat: 'openai',
      envKeyField: 'EVOMAP_AI_KEYS',
      modelMapping: { 'gpt-6-luna': 'evomap-gpt-6-luna' },
      models: [{ id: 'evomap-gpt-6-luna', displayName: 'EvoMap GPT-6 Luna', contextWindow: 1000000, supportsVision: true }],
      isCustom: true,
    });
    await setManagedKeys('openai', ['sk-openai-1']);
    await setManagedKeys('prod_adaptionlabs_ai', ['sk-adaption-1']);
    await setManagedKeys('evomap_ai', ['sk-evomap-1']);
    await setFallbackChain('openai', ['prod_adaptionlabs_ai', 'evomap_ai']);

    const sentAttempts: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        sentAttempts.push({ url, body: parsed });
        if (!url.includes('evomap.example.com')) {
          return new Response(JSON.stringify({ error: { message: 'upstream error' } }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return okChatResponse(parsed.model);
      })
    );

    const reqBody = {
      model: 'gpt-6-luna',
      service_tier: 'priority',
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const result = await relayRequest(reqBody);

    expect(result.provider.name).toBe('evomap_ai');
    expect(sentAttempts).toHaveLength(3);
    expect(sentAttempts[0].body.service_tier).toBe('priority');
    expect('service_tier' in sentAttempts[1].body).toBe(false);
    expect(sentAttempts[1].body.model).toBe('qwen4-35b-a3b');
    expect(sentAttempts[2].body.service_tier).toBe('priority');
    expect(sentAttempts[2].body.model).toBe('evomap-gpt-6-luna');
    expect(reqBody.service_tier).toBe('priority');
  });
});
