import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearProvidersCache,
  parsePinnedProviderModel,
  resolveCandidateProvidersFromData,
  type ProviderConfig,
} from '@/lib/providers';
import { __resetPoolRotationCountersForTests } from '@/lib/providers/resolver';
import {
  __resetKeyPoolsForTests,
  clearKeyCooldown,
  getKeyCooldownUntil,
  hashKey,
  markCooldown,
  parseRetryAfterMs,
  recordKeySuccess,
  selectKey,
  updateMemoryKeyMeta,
  updateMemoryKeyPool,
} from '@/lib/relay/key-pool';
import { __adminConfigCacheForTests, saveCustomProvider, setManagedKeys, setProviderOverride } from '@/lib/admin/admin-config';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { relayRequest } from '@/lib/relay/relay';
import { getFailoverStatsSummary } from '@/lib/relay/failover-stats';
import { PROVIDERS } from '@/lib/providers/registry';

function makeProvider(overrides: Partial<ProviderConfig> & { name: string }): ProviderConfig {
  return {
    displayName: overrides.name,
    baseUrl: `https://${overrides.name}.example.com/v1`,
    modelPrefixes: ['claude-'],
    headerFormat: 'openai',
    envKeyField: `${overrides.name.toUpperCase()}_KEYS`,
    isCustom: true,
    ...overrides,
  };
}

beforeEach(() => {
  (global as any)._mockKVInstance = undefined;
  __adminConfigCacheForTests.resetClients();
  __resetDefaultConfigStore();
  __resetKeyPoolsForTests();
  __resetPoolRotationCountersForTests();
  clearProvidersCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearProvidersCache();
});

describe('Multi-relay model pool, Tier routing & provider pinning', () => {
  it('orders same-model relays by Tier ascending (1 -> 2 -> 3) and skips disabled providers', () => {
    const all: Record<string, ProviderConfig> = {
      official: makeProvider({ name: 'official', tier: 3, isCustom: false }),
      promo: makeProvider({ name: 'promo', tier: 1 }),
      regular: makeProvider({ name: 'regular', tier: 2 }),
      disabled_promo: makeProvider({ name: 'disabled_promo', tier: 1, enabled: false }),
    };

    const plan = resolveCandidateProvidersFromData('claude-sonnet-5-5', all);
    expect(plan.pinned).toBe(false);
    expect(plan.candidates.map((p) => p.name)).toEqual(['promo', 'regular', 'official']);
  });

  it('distributes same-tier traffic via weighted round-robin', () => {
    const all: Record<string, ProviderConfig> = {
      site_a: makeProvider({ name: 'site_a', tier: 1, weight: 3 }),
      site_b: makeProvider({ name: 'site_b', tier: 1, weight: 1 }),
    };

    const picks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const plan = resolveCandidateProvidersFromData('claude-sonnet-5-5', all, null, { advanceCounter: true });
      picks.push(plan.candidates[0].name);
    }
    expect(picks.filter((n) => n === 'site_a')).toHaveLength(3);
    expect(picks.filter((n) => n === 'site_b')).toHaveLength(1);
  });

  it('supports provider/model pinning for custom relays and provider::model for built-ins without breaking OpenRouter', () => {
    const all: Record<string, ProviderConfig> = {
      ...PROVIDERS,
      site_a: makeProvider({ name: 'site_a', tier: 1 }),
      site_disabled: makeProvider({ name: 'site_disabled', tier: 1, enabled: false }),
    };

    // Custom relay pinning with `/`
    const customPin = parsePinnedProviderModel('site_a/claude-sonnet-5-5', all);
    expect(customPin.pinnedProvider?.name).toBe('site_a');
    expect(customPin.modelName).toBe('claude-sonnet-5-5');

    // Built-in pinning with `::`
    const builtinPin = parsePinnedProviderModel('openai::gpt-6-luna', all);
    expect(builtinPin.pinnedProvider?.name).toBe('openai');
    expect(builtinPin.modelName).toBe('gpt-6-luna');

    // OpenRouter `openai/gpt-6.2-sol` must NOT be hijacked as openai pinning
    const openrouterModel = parsePinnedProviderModel('openai/gpt-6.2-sol', all);
    expect(openrouterModel.pinnedProvider).toBeNull();
    const orPlan = resolveCandidateProvidersFromData('openai/gpt-6.2-sol', all);
    expect(orPlan.candidates[0].name).toBe('openrouter');

    // Disabled pinned provider is flagged
    const disabledPin = parsePinnedProviderModel('site_disabled/claude-sonnet-5-5', all);
    expect(disabledPin.pinnedDisabled).toBe(true);
    expect(disabledPin.pinnedProvider).toBeNull();
  });
});

describe('Key pool metadata, expiry, weights & exponential 429 cooldowns', () => {
  it('skips disabled, expired, exhausted, and invalid keys and respects weights', async () => {
    const provider = makeProvider({ name: 'pool_test' });
    const kGood = 'sk-good-111111111111';
    const kDisabled = 'sk-disabled-2222222222';
    const kExpired = 'sk-expired-3333333333';
    const kExhausted = 'sk-exhausted-444444444';
    const kInvalid = 'sk-invalid-5555555555';

    updateMemoryKeyPool(provider.name, [kGood, kDisabled, kExpired, kExhausted, kInvalid]);
    updateMemoryKeyMeta(provider.name, {
      [hashKey(kGood)]: { label: 'Primary', enabled: true, weight: 2 },
      [hashKey(kDisabled)]: { enabled: false },
      [hashKey(kExpired)]: { expiresAt: new Date(Date.now() - 60_000).toISOString() },
      [hashKey(kExhausted)]: { status: 'exhausted' },
      [hashKey(kInvalid)]: { status: 'invalid' },
    });

    for (let i = 0; i < 5; i++) {
      const picked = await selectKey(provider);
      expect(picked?.key).toBe(kGood);
    }
  });

  it('applies exponential 429 cooldown (30s -> 120s -> 600s) and honors Retry-After header', () => {
    const key = { key: 'sk-test-429', hash: hashKey('sk-test-429'), provider: 'site_a' };

    expect(parseRetryAfterMs('45')).toBe(45_000);
    expect(markCooldown(key, { is429: true })).toBe(30_000);
    expect(markCooldown(key, { is429: true })).toBe(120_000);
    expect(markCooldown(key, { is429: true })).toBe(600_000);
    expect(markCooldown(key, { is429: true, retryAfterHeader: '90' })).toBe(90_000);
    expect(getKeyCooldownUntil(key.hash)).not.toBeNull();

    recordKeySuccess(key);
    clearKeyCooldown(key.hash);
    expect(getKeyCooldownUntil(key.hash)).toBeNull();
    expect(markCooldown(key, { is429: true })).toBe(30_000);
  });
});

describe('End-to-end Tier failover & 402/401 intelligent triage in relayRequest', () => {
  it('quarantines exhausted (402) Tier-1 key, auto-fails over to Tier-2 relay, and records failoverSaved', async () => {
    await saveCustomProvider({
      name: 'cheap_site',
      displayName: 'Cheap Site',
      baseUrl: 'https://cheap.example.com/v1',
      modelPrefixes: ['claude-'],
      headerFormat: 'openai',
      envKeyField: 'CHEAP_SITE_KEYS',
      tier: 1,
      priceMultiplier: 0.2,
      isCustom: true,
    });
    await saveCustomProvider({
      name: 'backup_site',
      displayName: 'Backup Site',
      baseUrl: 'https://backup.example.com/v1',
      modelPrefixes: ['claude-'],
      headerFormat: 'openai',
      envKeyField: 'BACKUP_SITE_KEYS',
      tier: 2,
      priceMultiplier: 0.8,
      isCustom: true,
    });
    // Disable built-in anthropic so only our two test relays handle claude-*
    await setProviderOverride('anthropic', { enabled: false });

    await setManagedKeys('cheap_site', ['sk-cheap-empty-key']);
    await setManagedKeys('backup_site', ['sk-backup-healthy-key']);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('cheap.example.com')) {
        return new Response(JSON.stringify({ error: { message: 'insufficient_quota: 余额不足' } }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          model: 'claude-sonnet-5-5',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const result = await relayRequest({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(result.provider.name).toBe('backup_site');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Exhausted key on cheap_site should now be removed from rotation
    const nextCheapKey = await selectKey({
      name: 'cheap_site',
      displayName: 'Cheap Site',
      baseUrl: 'https://cheap.example.com/v1',
      modelPrefixes: ['claude-'],
      headerFormat: 'openai',
      envKeyField: 'CHEAP_SITE_KEYS',
    });
    expect(nextCheapKey).toBeNull();

    // Allow fire-and-forget failover counter write to settle
    await new Promise((r) => setTimeout(r, 30));
    const stats = await getFailoverStatsSummary();
    expect(stats.today.failoverSaved).toBeGreaterThanOrEqual(1);
    expect(stats.recentEvents[0]?.fromProvider).toBe('cheap_site');
    expect(stats.recentEvents[0]?.toProvider).toBe('backup_site');
  });
});
