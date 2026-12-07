import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clearBalanceCache,
  probeAllProviderBalances,
  probeProviderBalanceWithKey,
} from '@/lib/billing/balance';
import { clearProvidersCache } from '@/lib/providers';
import { __adminConfigCacheForTests, saveCustomProvider, setManagedKeys } from '@/lib/admin/admin-config';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { __resetKeyPoolsForTests } from '@/lib/relay/key-pool';
import * as webhooks from '@/lib/webhooks';
import { GET as balanceGetRoute } from '@/app/api/admin/providers/balance/route';

beforeEach(() => {
  (global as any)._mockKVInstance = undefined;
  __adminConfigCacheForTests.resetClients();
  __resetDefaultConfigStore();
  __resetKeyPoolsForTests();
  clearProvidersCache();
  clearBalanceCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.RELAY_ADMIN_KEY;
  delete process.env.RELAY_LOW_BALANCE_THRESHOLD_USD;
});

describe('Unified provider balance prober', () => {
  it('parses NewAPI/OneAPI subscription + usage billing endpoints', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/dashboard/billing/subscription')) {
        return new Response(
          JSON.stringify({ hard_limit_usd: 50, access_until: 1800000000 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/v1/dashboard/billing/usage')) {
        return new Response(
          JSON.stringify({ total_usage: 1234 }), // cents -> $12.34
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    const res = await probeProviderBalanceWithKey(
      {
        name: 'newapi_site',
        displayName: 'NewAPI Site',
        baseUrl: 'https://relay.example.com/v1',
        headerFormat: 'openai',
      },
      'sk-test-newapi'
    );

    expect(res.status).toBe('ok');
    expect(res.source).toBe('newapi');
    expect(res.currency).toBe('USD');
    expect(res.totalGranted).toBe(50);
    expect(res.totalUsed).toBe(12.34);
    expect(res.remaining).toBe(37.66);
    expect(res.expiresAt).toBeDefined();
  });

  it('parses OpenRouter /api/v1/auth/key response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ data: { limit: 25, usage: 6.5, limit_remaining: 18.5 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const res = await probeProviderBalanceWithKey(
      {
        name: 'openrouter',
        displayName: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        headerFormat: 'openai',
      },
      'sk-or-test'
    );

    expect(res.status).toBe('ok');
    expect(res.source).toBe('openrouter');
    expect(res.remaining).toBe(18.5);
    expect(res.totalUsed).toBe(6.5);
  });

  it('parses DeepSeek and SiliconFlow balance APIs and gracefully returns unsupported on HTML/404', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.80' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response('<html><body>SPA</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
      )
      .mockResolvedValueOnce(
        new Response('Not Found', { status: 404 })
      );

    const ds = await probeProviderBalanceWithKey(
      { name: 'deepseek', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', headerFormat: 'openai' },
      'sk-ds'
    );
    expect(ds.status).toBe('ok');
    expect(ds.source).toBe('deepseek');
    expect(ds.currency).toBe('CNY');
    expect(ds.remaining).toBe(42.8);

    const unsupported = await probeProviderBalanceWithKey(
      { name: 'custom_spa', displayName: 'Custom SPA', baseUrl: 'https://spa.example.com/v1', headerFormat: 'openai' },
      'sk-spa'
    );
    expect(unsupported.status).toBe('unsupported');
  });

  it('caches balance results for 10m, fires low-balance webhook alerts, and secures Admin API', async () => {
    await saveCustomProvider({
      name: 'low_relay',
      displayName: 'Low Relay',
      baseUrl: 'https://low.example.com/v1',
      modelPrefixes: ['claude-'],
      headerFormat: 'openai',
      envKeyField: 'LOW_RELAY_KEYS',
      isCustom: true,
    });
    await setManagedKeys('low_relay', ['sk-low-key']);

    const alertSpy = vi.spyOn(webhooks, 'sendLowBalanceAlert').mockResolvedValue([]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 10 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ total_usage: 950 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const first = await probeAllProviderBalances({ providerName: 'low_relay', alertThresholdUsd: 2 });
    expect(first.balances).toHaveLength(1);
    expect(first.balances[0].remaining).toBe(0.5);
    expect(alertSpy).toHaveBeenCalledWith({
      provider: 'low_relay',
      remainingUsd: 0.5,
      thresholdUsd: 2,
    });
    const callsAfterFirst = fetchSpy.mock.calls.length;

    // Second call hits 10m cache
    await probeAllProviderBalances({ providerName: 'low_relay' });
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);

    // Admin route requires auth
    process.env.RELAY_ADMIN_KEY = 'admin-secret-balance-test';
    const unauth = await balanceGetRoute(new NextRequest('http://localhost/api/admin/providers/balance'));
    expect(unauth.status).toBe(401);

    const authed = await balanceGetRoute(
      new NextRequest('http://localhost/api/admin/providers/balance?provider=low_relay', {
        headers: { Authorization: 'Bearer admin-secret-balance-test' },
      })
    );
    expect(authed.status).toBe(200);
    const json = await authed.json();
    expect(json.balances[0].remaining).toBe(0.5);
  });
});
