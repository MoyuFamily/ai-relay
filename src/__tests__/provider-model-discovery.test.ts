import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

function req(body: unknown) {
  return new NextRequest('http://localhost/api/admin/providers/models', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer admin-test-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('admin provider upstream model discovery', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('RELAY_ADMIN_KEY', 'admin-test-key');
    vi.restoreAllMocks();
  });

  it('fetches OpenAI-compatible /models and normalizes model rows', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      object: 'list',
      data: [
        { id: 'gpt-5.4-mini', object: 'model' },
        { id: 'gpt-5.4', object: 'model' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'custom_openai',
        displayName: 'Custom OpenAI',
        baseUrl: 'https://example.com/v1/chat/completions',
        headerFormat: 'openai',
        modelPrefixes: ['gpt-'],
        envKeyField: 'CUSTOM_OPENAI_KEYS',
      },
      key: 'sk-test-key',
    }));

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/v1/models', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer sk-test-key' }),
    }));
    expect(json.models).toEqual([
      expect.objectContaining({ id: 'gpt-5.4', displayName: 'gpt-5.4', supportsStream: true }),
      expect.objectContaining({ id: 'gpt-5.4-mini', displayName: 'gpt-5.4-mini', supportsStream: true }),
    ]);
  });

  it('returns upstream error details when model discovery fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'invalid api key' },
    }), { status: 401, headers: { 'Content-Type': 'application/json' } })));

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'bad_provider',
        displayName: 'Bad Provider',
        baseUrl: 'https://example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['bad-'],
        envKeyField: 'BAD_PROVIDER_KEYS',
      },
      key: 'sk-bad-key',
    }));

    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toContain('invalid api key');
  });

  it('summarizes upstream HTML error pages instead of returning the full page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`
      <!doctype html>
      <html>
        <head>
          <title>403 | Forbidden</title>
          <meta name="description" content="Access to this page is forbidden">
          <style>${'body{color:red;}'.repeat(100)}</style>
        </head>
        <body><svg>${'<path d="M0 0h1v1z"/>'.repeat(100)}</svg></body>
      </html>
    `, { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'html_provider',
        displayName: 'HTML Provider',
        baseUrl: 'https://example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['html-'],
        envKeyField: 'HTML_PROVIDER_KEYS',
      },
      key: 'sk-test-key',
    }));

    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toContain('403 | Forbidden');
    expect(json.error.message).toContain('Access to this page is forbidden');
    expect(json.error.message).not.toContain('<html');
    expect(json.error.message).not.toContain('<svg');
    expect(json.error.message.length).toBeLessThan(120);
  });

  it('returns the fallback /v1 JSON error instead of the first HTML page error', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('<!doctype html><title>403 | Forbidden</title>', {
        status: 403,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: '无效的令牌' },
      }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'newapi_root',
        displayName: 'NewAPI Root',
        baseUrl: 'https://example.com',
        headerFormat: 'openai',
        modelPrefixes: ['gpt-'],
        envKeyField: 'NEWAPI_ROOT_KEYS',
      },
      key: 'sk-test-key',
    }));

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://example.com/models', expect.anything());
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://example.com/v1/models', expect.anything());
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toContain('无效的令牌');
    expect(json.error.message).not.toContain('<!doctype html>');
  });

  it('retries HTML challenge responses with the alternate User-Agent', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('<!doctype html><title>Just a moment...</title>', {
        status: 403,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        object: 'list',
        data: [{ id: 'gpt-5.4-mini', object: 'model' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'newapi_challenge',
        displayName: 'NewAPI Challenge',
        baseUrl: 'https://example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['gpt-'],
        envKeyField: 'NEWAPI_CHALLENGE_KEYS',
        userAgent: 'Mozilla/5.0',
      },
      key: 'sk-test-key',
    }));

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://example.com/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ 'User-Agent': 'Mozilla/5.0' }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://example.com/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ 'User-Agent': 'openai-python/2.40.0' }),
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.userAgent).toBeNull();
    expect(json.models).toEqual([
      expect.objectContaining({ id: 'gpt-5.4-mini' }),
    ]);
  });

  it('resolves key from hash: prefix in body.key', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      object: 'list',
      data: [{ id: 'gpt-5.4-mini', object: 'model' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const testSecret = 'sk-hashed-secret-key';
    const { hashKey } = await import('../lib/relay/key-pool');
    const computedHash = hashKey(testSecret);

    vi.stubEnv('CUSTOM_OPENAI_KEYS', testSecret);

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'custom_openai',
        displayName: 'Custom OpenAI',
        baseUrl: 'https://example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['gpt-'],
        envKeyField: 'CUSTOM_OPENAI_KEYS',
      },
      key: `hash:${computedHash}`,
    }));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${testSecret}` }),
    }));
  });

  it('returns structured 502 error when network fetch throws error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch failed');
    }));

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'custom_openai',
        displayName: 'Custom OpenAI',
        baseUrl: 'https://example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['gpt-'],
        envKeyField: 'CUSTOM_OPENAI_KEYS',
      },
      key: 'sk-test-key',
    }));

    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toContain('Upstream models fetch failed: fetch failed');
  });

  it('automatically infers context window, max output, and capabilities for discovered models while respecting explicit upstream values', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      object: 'list',
      data: [
        { id: 'anthropic/claude-sonnet-5-5' },
        { id: 'gemini-4-neon' },
        { id: 'deepseek-v4-pro' },
        { id: 'qwen-vl-max' },
        { id: 'text-embedding-3-large' },
        { id: 'my-custom-llm', context_length: 65536, max_tokens: 8192 },
        { id: 'unknown-chat-model' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { POST } = await import('../app/api/admin/providers/models/route');
    const res = await POST(req({
      providerConfig: {
        name: 'smart_relay',
        displayName: 'Smart Relay',
        baseUrl: 'https://relay.example.com/v1',
        headerFormat: 'openai',
        modelPrefixes: ['claude-', 'gemini-'],
        envKeyField: 'SMART_RELAY_KEYS',
      },
      key: 'sk-test-key',
    }));

    expect(res.status).toBe(200);
    const json = await res.json();
    const byId = Object.fromEntries(json.models.map((m: any) => [m.id, m]));

    expect(byId['anthropic/claude-sonnet-5-5']).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      supportsVision: true,
      supportsTools: true,
    });
    expect(byId['gemini-4-neon']).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 65_536,
      supportsVision: true,
      supportsTools: true,
    });
    expect(byId['deepseek-v4-pro']).toMatchObject({
      contextWindow: 1_048_576,
      maxOutput: 128_000,
      supportsVision: false,
      supportsTools: true,
    });
    expect(byId['qwen-vl-max']).toMatchObject({
      contextWindow: 131_072,
      maxOutput: 16_384,
      supportsVision: true,
      supportsTools: true,
    });
    expect(byId['text-embedding-3-large']).toMatchObject({
      contextWindow: 8192,
      supportsStream: false,
      supportsVision: false,
      supportsTools: false,
    });
    expect(byId['my-custom-llm']).toMatchObject({
      contextWindow: 65_536,
      maxOutput: 8192,
    });
    expect(byId['unknown-chat-model']).toMatchObject({
      contextWindow: 128_000,
      maxOutput: 16_384,
      supportsStream: true,
      supportsTools: true,
    });
  });
});
