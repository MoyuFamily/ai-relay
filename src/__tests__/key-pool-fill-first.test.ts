import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clearProvidersCache,
  getAllProviders,
  type ProviderConfig,
} from '@/lib/providers';
import {
  __resetKeyPoolsForTests,
  clearKeyCooldown,
  hashKey,
  markCooldown,
  selectKey,
  updateMemoryKeyMeta,
  updateMemoryKeyPool,
} from '@/lib/relay/key-pool';
import {
  __adminConfigCacheForTests,
  exportBackupData,
  getManagedKeys,
  importBackupData,
  saveCustomProvider,
  setManagedKeys,
  setProviderOverride,
} from '@/lib/admin/admin-config';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { relayRequest } from '@/lib/relay/relay';
import { PUT as reorderKeysPut } from '@/app/api/admin/providers/[provider]/keys/route';

function makeProvider(overrides: Partial<ProviderConfig> & { name: string }): ProviderConfig {
  return {
    displayName: overrides.name,
    baseUrl: `https://${overrides.name}.example.com/v1`,
    modelPrefixes: ['gpt-'],
    headerFormat: 'openai',
    envKeyField: `${overrides.name.toUpperCase()}_KEYS`,
    isCustom: true,
    ...overrides,
  };
}

function resetRateLimiterState() {
  const rl = (globalThis as any).__aiRelayRateLimiterState;
  rl?.circuits?.clear();
  rl?.buckets?.clear();
}

beforeEach(() => {
  (global as any)._mockKVInstance = undefined;
  __adminConfigCacheForTests.resetClients();
  __resetDefaultConfigStore();
  __resetKeyPoolsForTests();
  clearProvidersCache();
  resetRateLimiterState();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearProvidersCache();
  resetRateLimiterState();
});

describe('Key pool fill-first strategy', () => {
  it('stays on the first eligible key regardless of higher weight on later keys', async () => {
    const provider = makeProvider({ name: 'ff_weight', keyStrategy: 'fill-first' });
    const k1 = 'sk-ff-1';
    const k2 = 'sk-ff-2';
    const k3 = 'sk-ff-3';

    updateMemoryKeyPool(provider.name, [k1, k2, k3]);
    updateMemoryKeyMeta(provider.name, {
      [hashKey(k1)]: { weight: 1 },
      [hashKey(k2)]: { weight: 15 },
      [hashKey(k3)]: { weight: 20 },
    });

    for (let i = 0; i < 6; i++) {
      expect((await selectKey(provider))?.key).toBe(k1);
    }

    // Switching to round-robin restores weighted rotation
    const rrProvider: ProviderConfig = { ...provider, keyStrategy: 'round-robin' };
    const picks = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const picked = await selectKey(rrProvider);
      if (picked) picks.add(picked.key);
    }
    expect(picks.size).toBeGreaterThan(1);
  });

  it('skips disabled, expired, exhausted, and invalid keys and returns null when none remain', async () => {
    const provider = makeProvider({ name: 'ff_filter', keyStrategy: 'fill-first' });
    const kDisabled = 'sk-disabled';
    const kExpired = 'sk-expired';
    const kExhausted = 'sk-exhausted';
    const kInvalid = 'sk-invalid';
    const kActive = 'sk-active';

    updateMemoryKeyPool(provider.name, [kDisabled, kExpired, kExhausted, kInvalid, kActive]);
    updateMemoryKeyMeta(provider.name, {
      [hashKey(kDisabled)]: { enabled: false },
      [hashKey(kExpired)]: { expiresAt: new Date(Date.now() - 10_000).toISOString() },
      [hashKey(kExhausted)]: { status: 'exhausted' },
      [hashKey(kInvalid)]: { status: 'invalid' },
    });

    expect((await selectKey(provider))?.key).toBe(kActive);

    updateMemoryKeyMeta(provider.name, {
      [hashKey(kDisabled)]: { enabled: false },
      [hashKey(kExpired)]: { expiresAt: new Date(Date.now() - 10_000).toISOString() },
      [hashKey(kExhausted)]: { status: 'exhausted' },
      [hashKey(kInvalid)]: { status: 'invalid' },
      [hashKey(kActive)]: { status: 'exhausted' },
    });

    expect(await selectKey(provider)).toBeNull();
  });

  it('fails over during cooldown and returns to the earlier key once cooldown expires or is cleared', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const provider = makeProvider({ name: 'ff_cooldown', keyStrategy: 'fill-first' });
    const k1 = 'sk-cd-1';
    const k2 = 'sk-cd-2';
    updateMemoryKeyPool(provider.name, [k1, k2]);
    updateMemoryKeyMeta(provider.name, {});

    const first = (await selectKey(provider))!;
    expect(first.key).toBe(k1);

    markCooldown(first, { durationMs: 30_000 });
    expect((await selectKey(provider))?.key).toBe(k2);
    expect((await selectKey(provider))?.key).toBe(k2);

    now += 29_999;
    expect((await selectKey(provider))?.key).toBe(k2);

    // Exact expiry immediately returns to k1 (strict / non-sticky)
    now += 1;
    expect((await selectKey(provider))?.key).toBe(k1);

    // Manual cooldown clear also returns immediately to k1
    markCooldown(first, { durationMs: 60_000 });
    expect((await selectKey(provider))?.key).toBe(k2);
    clearKeyCooldown(first.hash);
    expect((await selectKey(provider))?.key).toBe(k1);
  });

  it('picks the earliest-expiring key when all eligible keys are on cooldown, breaking ties by order', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const provider = makeProvider({ name: 'ff_all_cd', keyStrategy: 'fill-first' });
    const k1 = 'sk-all-1';
    const k2 = 'sk-all-2';
    const k3 = 'sk-all-3';
    updateMemoryKeyPool(provider.name, [k1, k2, k3]);
    updateMemoryKeyMeta(provider.name, {});

    markCooldown({ key: k1, hash: hashKey(k1), provider: provider.name }, { durationMs: 60_000 });
    markCooldown({ key: k2, hash: hashKey(k2), provider: provider.name }, { durationMs: 20_000 });
    markCooldown({ key: k3, hash: hashKey(k3), provider: provider.name }, { durationMs: 20_000 });

    // k2 and k3 tie at 20s -> earlier in pool (k2) wins
    expect((await selectKey(provider))?.key).toBe(k2);

    now += 5_000;
    markCooldown({ key: k2, hash: hashKey(k2), provider: provider.name }, { durationMs: 90_000 });
    // Now k3 expires earliest (at t+20s)
    expect((await selectKey(provider))?.key).toBe(k3);
  });

  it('persists keyStrategy via providerOverrides and round-trips through backup export/import', async () => {
    await saveCustomProvider({
      name: 'ff_custom',
      displayName: 'FF Custom',
      baseUrl: 'https://ff-custom.example.com/v1',
      modelPrefixes: ['ff-'],
      headerFormat: 'openai',
      envKeyField: 'FF_CUSTOM_KEYS',
      keyStrategy: 'fill-first',
      isCustom: true,
    });
    await setProviderOverride('anthropic', { keyStrategy: 'fill-first' });
    await setProviderOverride('openai', { keyStrategy: 'invalid' as any });

    const providers = await getAllProviders(true);
    expect(providers.anthropic.keyStrategy).toBe('fill-first');
    expect(providers.ff_custom.keyStrategy).toBe('fill-first');
    expect(providers.openai.keyStrategy).toBeUndefined();

    const backup = await exportBackupData();
    (global as any)._mockKVInstance = undefined;
    __adminConfigCacheForTests.resetClients();
    __resetDefaultConfigStore();
    clearProvidersCache();

    await importBackupData(backup);
    const restored = await getAllProviders(true);
    expect(restored.anthropic.keyStrategy).toBe('fill-first');
    expect(restored.ff_custom.keyStrategy).toBe('fill-first');
  });

  it('keeps relayRequest traffic on key 1, fails over to key 2 on 429, and returns to key 1 after expiry', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    await saveCustomProvider({
      name: 'ff_relay',
      displayName: 'FF Relay',
      baseUrl: 'https://ff-relay.example.com/v1',
      modelPrefixes: ['ffmodel-'],
      headerFormat: 'openai',
      envKeyField: 'FF_RELAY_KEYS',
      keyStrategy: 'fill-first',
      isCustom: true,
    });
    await setManagedKeys('ff_relay', ['sk-relay-primary', 'sk-relay-backup']);

    let rateLimitPrimary = false;
    const seenAuthHeaders: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') || '';
      seenAuthHeaders.push(auth);
      if (rateLimitPrimary && auth === 'Bearer sk-relay-primary') {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '10' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-ff',
          object: 'chat.completion',
          model: 'ffmodel-1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const body = { model: 'ffmodel-1', messages: [{ role: 'user' as const, content: 'hi' }] };
    const r1 = await relayRequest(body);
    const r2 = await relayRequest(body);
    expect(r1.apiKey.key).toBe('sk-relay-primary');
    expect(r2.apiKey.key).toBe('sk-relay-primary');

    // Primary hits 429 -> retries seamlessly onto backup
    rateLimitPrimary = true;
    const r3 = await relayRequest(body);
    expect(r3.apiKey.key).toBe('sk-relay-backup');

    // Subsequent request stays on backup while primary cools down
    const r4 = await relayRequest(body);
    expect(r4.apiKey.key).toBe('sk-relay-backup');

    // Cooldown expires -> returns to primary
    rateLimitPrimary = false;
    now += 10_000;
    const r5 = await relayRequest(body);
    expect(r5.apiKey.key).toBe('sk-relay-primary');

    expect(seenAuthHeaders).toEqual([
      'Bearer sk-relay-primary',
      'Bearer sk-relay-primary',
      'Bearer sk-relay-primary',
      'Bearer sk-relay-backup',
      'Bearer sk-relay-backup',
      'Bearer sk-relay-primary',
    ]);
  });
});

describe('PUT /api/admin/providers/:provider/keys (reorder)', () => {
  const adminKey = 'test-admin-secret-key';

  function putOrder(provider: string, body: unknown) {
    return reorderKeysPut(
      new NextRequest(`http://localhost/api/admin/providers/${provider}/keys`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ provider }) }
    );
  }

  beforeEach(() => {
    vi.stubEnv('RELAY_ADMIN_KEY', adminKey);
  });

  it('reorders managed keys and updates in-memory fill-first selection immediately', async () => {
    await setProviderOverride('openai', { keyStrategy: 'fill-first' });
    await setManagedKeys('openai', ['sk-a', 'sk-b', 'sk-c']);
    const [ha, hb, hc] = ['sk-a', 'sk-b', 'sk-c'].map(hashKey);

    const res = await putOrder('openai', { order: [hc, ha, hb] });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      provider: 'openai',
      source: 'managed',
      count: 3,
      order: [hc, ha, hb],
    });

    expect(await getManagedKeys('openai', true)).toEqual(['sk-c', 'sk-a', 'sk-b']);
    const provider = (await getAllProviders(true)).openai;
    expect((await selectKey(provider))?.key).toBe('sk-c');
  });

  it('rejects unknown providers, invalid payloads, missing/duplicate/unknown hashes, and duplicate env keys', async () => {
    await setManagedKeys('openai', ['sk-a', 'sk-b']);
    const [ha, hb] = ['sk-a', 'sk-b'].map(hashKey);

    expect((await putOrder('does_not_exist', { order: [ha] })).status).toBe(404);
    expect((await putOrder('openai', { order: 'not-an-array' })).status).toBe(400);
    expect((await putOrder('openai', { order: [ha] })).status).toBe(400);
    expect((await putOrder('openai', { order: [ha, ha] })).status).toBe(400);
    expect((await putOrder('openai', { order: [ha, 'deadbeef00000000'] })).status).toBe(400);
    expect(await getManagedKeys('openai', true)).toEqual(['sk-a', 'sk-b']);

    vi.stubEnv('DEEPSEEK_KEYS', 'sk-dup,sk-dup');
    expect((await putOrder('deepseek', { order: [hashKey('sk-dup'), hashKey('sk-dup')] })).status).toBe(409);

    // Valid order still passes
    expect((await putOrder('openai', { order: [hb, ha] })).status).toBe(200);
  });

  it('skips KV writes when env key order is unchanged and migrates to managed storage when reordered', async () => {
    vi.stubEnv('DEEPSEEK_KEYS', 'sk-env-1,sk-env-2');
    const [h1, h2] = ['sk-env-1', 'sk-env-2'].map(hashKey);

    const noopRes = await putOrder('deepseek', { order: [h1, h2] });
    expect(noopRes.status).toBe(200);
    await expect(noopRes.json()).resolves.toMatchObject({ source: 'env', count: 2 });
    expect(await getManagedKeys('deepseek', true)).toBeNull();

    const movedRes = await putOrder('deepseek', { order: [h2, h1] });
    expect(movedRes.status).toBe(200);
    await expect(movedRes.json()).resolves.toMatchObject({ source: 'managed', count: 2 });
    expect(await getManagedKeys('deepseek', true)).toEqual(['sk-env-2', 'sk-env-1']);
  });
});
