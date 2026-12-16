import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

function req(body: unknown) {
  return new NextRequest('http://localhost/api/admin/providers', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer admin-test-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function adminReq() {
  return new NextRequest('http://localhost/api/admin', {
    method: 'GET',
    headers: {
      Authorization: 'Bearer admin-test-key',
    },
  });
}

describe('admin custom provider management API', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('preserves custom User-Agent when saving a provider', async () => {
    const saveCustomProvider = vi.fn(async () => undefined);
    vi.doMock('@/lib/admin', () => ({
      requireAdminAuth: vi.fn(() => null),
      getCustomProviders: vi.fn(async () => ({})),
      saveCustomProvider,
      deleteCustomProvider: vi.fn(),
    }));
    vi.doMock('@/lib/providers', () => ({
      clearProvidersCache: vi.fn(),
    }));

    const { POST } = await import('../app/api/admin/providers/route');
    const res = await POST(req({
      name: 'custom_newapi',
      displayName: 'Custom NewAPI',
      baseUrl: 'https://example.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['deepseek-'],
      userAgent: ' Mozilla/5.0 ',
      models: [],
    }));

    expect(res.status).toBe(200);
    expect(saveCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      name: 'custom_newapi',
      userAgent: 'Mozilla/5.0',
    }));
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      provider: {
        name: 'custom_newapi',
        userAgent: 'Mozilla/5.0',
      },
    });
  });

  it('returns custom User-Agent in the admin provider list', async () => {
    vi.doMock('@/lib/admin', () => ({
      requireAdminAuth: vi.fn(() => null),
    }));
    vi.doMock('@/lib/relay', () => ({
      initAllKeyPools: vi.fn(async () => undefined),
      getKeyPoolStats: vi.fn(() => ({
        custom_newapi: { total: 1, available: 1, keyHashes: [] },
      })),
    }));
    vi.doMock('@/lib/usage/factory', () => ({
      createUsageStorage: vi.fn(async () => ({
        getGlobalUsage: vi.fn(async () => ({ requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} })),
        getMonthlyUsage: vi.fn(async () => ({ requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} })),
        checkQuota: vi.fn(async () => ({ dailyLimit: 0, dailyUsed: 0, monthlyLimit: 0, monthlyUsed: 0, allowed: true, isOverride: false })),
        getErrorStats: vi.fn(async () => ({})),
        getKeyErrors: vi.fn(async () => []),
      })),
    }));
    vi.doMock('@/lib/usage/storage/kv-storage', () => ({
      getUsageSamplingInfo: vi.fn(() => ({ enabled: false })),
    }));
    vi.doMock('@/lib/providers', () => ({
      getAllProviders: vi.fn(async () => ({
        custom_newapi: {
          name: 'custom_newapi',
          displayName: 'Custom NewAPI',
          baseUrl: 'https://example.com/v1',
          headerFormat: 'openai',
          envKeyField: 'CUSTOM_NEWAPI_KEYS',
          modelPrefixes: ['deepseek-'],
          models: [],
          isCustom: true,
          userAgent: 'Mozilla/5.0',
        },
      })),
    }));
    vi.doMock('@/lib/config/env', () => ({
      getApiKeyMinLength: vi.fn(() => 8),
    }));

    const { GET } = await import('../app/api/admin/route');
    const res = await GET(adminReq());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.providers[0]).toMatchObject({
      id: 'custom_newapi',
      userAgent: 'Mozilla/5.0',
      keyStrategy: 'round-robin',
    });
  });

  it('allows local Ollama HTTP base URLs while rejecting public plain HTTP base URLs', async () => {
    const saveCustomProvider = vi.fn(async () => undefined);
    vi.doMock('@/lib/admin', () => ({
      requireAdminAuth: vi.fn(() => null),
      getCustomProviders: vi.fn(async () => ({})),
      saveCustomProvider,
      deleteCustomProvider: vi.fn(),
    }));
    vi.doMock('@/lib/providers', () => ({
      clearProvidersCache: vi.fn(),
    }));

    const { POST } = await import('../app/api/admin/providers/route');

    const localRes = await POST(req({
      name: 'ollama',
      displayName: 'Ollama Local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      headerFormat: 'openai',
      modelPrefixes: ['llama', 'qwen'],
      models: [],
    }));
    expect(localRes.status).toBe(200);
    expect(saveCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
    }));

    const publicHttpRes = await POST(req({
      name: 'insecure_remote',
      displayName: 'Insecure Remote',
      baseUrl: 'http://api.openai.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['gpt-'],
      models: [],
    }));
    expect(publicHttpRes.status).toBe(400);
  });

  it('auto-enriches minimal model entries when saving a custom provider', async () => {
    const saveCustomProvider = vi.fn(async () => undefined);
    vi.doMock('@/lib/admin', () => ({
      requireAdminAuth: vi.fn(() => null),
      getCustomProviders: vi.fn(async () => ({})),
      saveCustomProvider,
      deleteCustomProvider: vi.fn(),
    }));
    vi.doMock('@/lib/providers', () => ({
      clearProvidersCache: vi.fn(),
    }));

    const { POST } = await import('../app/api/admin/providers/route');
    const res = await POST(req({
      name: 'my_relay',
      displayName: 'My Relay',
      baseUrl: 'https://relay.example.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['claude-', 'custom-'],
      models: [
        { id: 'claude-sonnet-5-5' },
        { id: 'custom-chat-v1', displayName: 'Custom Chat' },
      ],
    }));

    expect(res.status).toBe(200);
    expect(saveCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      models: [
        expect.objectContaining({
          id: 'claude-sonnet-5-5',
          contextWindow: 1_000_000,
          maxOutput: 128_000,
          supportsVision: true,
          supportsTools: true,
        }),
        expect.objectContaining({
          id: 'custom-chat-v1',
          displayName: 'Custom Chat',
          contextWindow: 128_000,
          maxOutput: 16_384,
          supportsStream: true,
          supportsTools: true,
        }),
      ],
    }));
  });

  it('validates and preserves keyStrategy across POST, PATCH, and GET /api/admin', async () => {
    const saveCustomProvider = vi.fn(async () => undefined);
    const setProviderOverride = vi.fn(async (_name: string, patch: unknown) => patch);
    const getCustomProviders = vi.fn(async () => ({
      existing_relay: { keyStrategy: 'fill-first' },
    }));
    vi.doMock('@/lib/admin', () => ({
      requireAdminAuth: vi.fn(() => null),
      getCustomProviders,
      saveCustomProvider,
      setProviderOverride,
      deleteCustomProvider: vi.fn(),
    }));
    vi.doMock('@/lib/providers', () => ({
      clearProvidersCache: vi.fn(),
      getAllProviders: vi.fn(async () => ({
        openai: {
          name: 'openai',
          displayName: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          headerFormat: 'openai',
          envKeyField: 'OPENAI_KEYS',
          modelPrefixes: ['gpt-'],
          keyStrategy: 'fill-first',
        },
      })),
    }));

    const { POST, PATCH } = await import('../app/api/admin/providers/route');

    const badPost = await POST(req({
      name: 'bad_strat',
      displayName: 'Bad',
      baseUrl: 'https://example.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['gpt-'],
      keyStrategy: 'sticky',
    }));
    expect(badPost.status).toBe(400);

    const updateWithoutStrategy = await POST(req({
      name: 'existing_relay',
      displayName: 'Existing Relay',
      baseUrl: 'https://example.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['gpt-'],
    }));
    expect(updateWithoutStrategy.status).toBe(200);
    expect(saveCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      name: 'existing_relay',
      keyStrategy: 'fill-first',
    }));

    const badPatch = await PATCH(new NextRequest('http://localhost/api/admin/providers', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer admin-test-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'openai', keyStrategy: 'invalid-mode' }),
    }));
    expect(badPatch.status).toBe(400);

    const goodPatch = await PATCH(new NextRequest('http://localhost/api/admin/providers', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer admin-test-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'openai', keyStrategy: 'fill-first' }),
    }));
    expect(goodPatch.status).toBe(200);
    expect(setProviderOverride).toHaveBeenCalledWith('openai', { keyStrategy: 'fill-first' });
  });
});
