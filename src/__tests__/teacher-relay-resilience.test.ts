import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  __adminConfigCacheForTests,
  createMemoryMockKV,
  saveCustomProvider,
  saveModelAliasConfig,
  saveWebhookSettings,
  setFallbackChain,
  setManagedKeys,
  setProviderOverride,
} from '@/lib/admin/admin-config';
import {
  __resetRuntimeSettingsCacheForTests,
  saveRuntimeSettings,
} from '@/lib/admin/runtime-settings';
import { __resetDefaultConfigStore } from '@/lib/config-store';
import { clearProvidersCache, resolveFallbackModel } from '@/lib/providers/resolver';
import { inferModelMetadata } from '@/lib/providers/model-metadata';
import {
  getDefaultMaxInlineImageBytes,
  getMaxInlineImageBytes,
  validateBase64ImageSizes,
} from '@/lib/relay/validation';
import {
  CIRCUIT_BREAKER_RESET_MS,
  CIRCUIT_BREAKER_THRESHOLD,
  __resetRateLimiterForTests,
  checkRateLimit,
  circuitAllows,
  getCircuitStatus,
  record429,
  record5xx,
  recordSuccess,
} from '@/lib/relay/rate-limiter';
import * as rateLimiter from '@/lib/relay/rate-limiter';
import { __resetKeyPoolsForTests } from '@/lib/relay/key-pool';
import { __resetFailoverSurgeForTests, recordFailoverSaved } from '@/lib/relay/failover-stats';
import { relayRequest } from '@/lib/relay/relay';
import {
  __resetAlertDedupForTests,
  sendCircuitBreakerAlert,
  sendFailoverSurgeAlert,
} from '@/lib/webhooks';
import { FeishuAdapter } from '@/lib/webhooks/adapters/feishu';

function installMockKV() {
  const mock = createMemoryMockKV();
  (global as any)._mockKVInstance = mock;
  (global as any)._mockKVInstance._isMock = true;
  return mock;
}

describe('Phase 0 Teacher relay resilience', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env.RELAY_MAX_INLINE_IMAGE_BYTES;
    delete process.env.RELAY_MAX_REQUEST_BYTES;
    delete process.env.RELAY_FAILOVER_SURGE_THRESHOLD;
    delete process.env.RELAY_FAILOVER_SURGE_WINDOW_MS;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.CF_PAGES;
    installMockKV();
    __adminConfigCacheForTests.resetClients();
    __resetDefaultConfigStore();
    __resetRuntimeSettingsCacheForTests();
    __resetKeyPoolsForTests();
    __resetRateLimiterForTests();
    __resetFailoverSurgeForTests();
    __resetAlertDedupForTests();
    clearProvidersCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.env = { ...originalEnv };
    delete (global as any)._mockKVInstance;
    __adminConfigCacheForTests.resetClients();
    __resetDefaultConfigStore();
    __resetRuntimeSettingsCacheForTests();
    __resetKeyPoolsForTests();
    __resetRateLimiterForTests();
    __resetFailoverSurgeForTests();
    __resetAlertDedupForTests();
    clearProvidersCache();
  });

  describe('Hot-configurable maxInlineImageBytes', () => {
    // 2_400_000 base64 chars ≈ 1.80 MB decoded
    const img1_8MbBase64 = 'A'.repeat(2_400_000);
    // 7_000_000 base64 chars ≈ 5.25 MB decoded
    const img5_25MbBase64 = 'B'.repeat(7_000_000);

    it('defaults to 1MB and respects RELAY_MAX_INLINE_IMAGE_BYTES env override', () => {
      expect(getDefaultMaxInlineImageBytes()).toBe(1024 * 1024);
      expect(getMaxInlineImageBytes()).toBe(1024 * 1024);

      const defaultCheck = validateBase64ImageSizes({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img1_8MbBase64}` } }],
          },
        ],
      });
      expect(defaultCheck.valid).toBe(false);
      expect(defaultCheck.error).toContain('limit of 1MB');

      // Relax to 5MB via env var (Teacher 2560px original image scenario)
      vi.stubEnv('RELAY_MAX_INLINE_IMAGE_BYTES', String(5 * 1024 * 1024));
      expect(getMaxInlineImageBytes()).toBe(5 * 1024 * 1024);

      expect(
        validateBase64ImageSizes({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img1_8MbBase64}` } }],
            },
          ],
        }).valid
      ).toBe(true);

      // Anthropic Messages format
      expect(
        validateBase64ImageSizes({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', source: { type: 'base64', data: img1_8MbBase64 } }],
            },
          ],
        }).valid
      ).toBe(true);

      // Responses API format
      expect(
        validateBase64ImageSizes({
          input: [{ type: 'input_image', image_url: `data:image/png;base64,${img1_8MbBase64}` }],
        }).valid
      ).toBe(true);

      // >5MB is still rejected with the updated limit in the message
      const over5Mb = validateBase64ImageSizes({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img5_25MbBase64}` } }],
          },
        ],
      });
      expect(over5Mb.valid).toBe(false);
      expect(over5Mb.error).toContain('limit of 5MB');
    });

    it('applies RuntimeSettings > Env > Default precedence, supports 0 (disabled), and validates bounds via /api/admin/settings', async () => {
      vi.stubEnv('RELAY_ADMIN_KEY', 'admin-secret-key');
      vi.stubEnv('RELAY_MAX_INLINE_IMAGE_BYTES', String(2 * 1024 * 1024));
      const { GET, PUT } = await import('@/app/api/admin/settings/route');

      const getBefore = await GET(
        new NextRequest('http://localhost/api/admin/settings', {
          headers: { Authorization: 'Bearer admin-secret-key' },
        })
      );
      expect(getBefore.status).toBe(200);
      const beforeJson = await getBefore.json();
      expect(beforeJson.defaults.maxInlineImageBytes).toBe(2 * 1024 * 1024);

      // Hot-update to 5MB via Admin API (overrides 2MB env)
      const put5Mb = await PUT(
        new NextRequest('http://localhost/api/admin/settings', {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer admin-secret-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ maxInlineImageBytes: 5 * 1024 * 1024 }),
        })
      );
      expect(put5Mb.status).toBe(200);
      expect(getMaxInlineImageBytes()).toBe(5 * 1024 * 1024);

      // Set 0 to disable per-image cap
      const putZero = await PUT(
        new NextRequest('http://localhost/api/admin/settings', {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer admin-secret-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ maxInlineImageBytes: 0 }),
        })
      );
      expect(putZero.status).toBe(200);
      expect(getMaxInlineImageBytes()).toBe(0);
      expect(
        validateBase64ImageSizes({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img5_25MbBase64}` } }],
            },
          ],
        }).valid
      ).toBe(true);

      // Reject out-of-range values (< 1024, negative, > 50MB)
      for (const badVal of [512, -1, 51 * 1024 * 1024]) {
        const badRes = await PUT(
          new NextRequest('http://localhost/api/admin/settings', {
            method: 'PUT',
            headers: {
              Authorization: 'Bearer admin-secret-key',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ maxInlineImageBytes: badVal }),
          })
        );
        expect(badRes.status).toBe(400);
      }

      // Reset to null falls back to env (2MB)
      const resetRes = await PUT(
        new NextRequest('http://localhost/api/admin/settings', {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer admin-secret-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ maxInlineImageBytes: null }),
        })
      );
      expect(resetRes.status).toBe(200);
      expect(getMaxInlineImageBytes()).toBe(2 * 1024 * 1024);
    });

    it('warms persisted RuntimeSettings on cold start before validating inline images in /v1/chat/completions', async () => {
      vi.stubEnv('RELAY_API_KEY', 'relay-env-key');
      vi.stubEnv('OPENAI_KEYS', 'sk-openai-vision-test');
      vi.stubEnv('RELAY_DAILY_LIMIT', '0');
      vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');

      await saveRuntimeSettings({ maxInlineImageBytes: 5 * 1024 * 1024 });
      // Simulate cold-start / expired cache while KV still holds the saved setting
      __resetRuntimeSettingsCacheForTests();

      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-vision',
            object: 'chat.completion',
            model: 'gpt-6-luna',
            choices: [{ index: 0, message: { role: 'assistant', content: 'saw image' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      vi.stubGlobal('fetch', fetchMock);

      const { POST } = await import('@/app/v1/chat/completions/route');
      const res = await POST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer relay-env-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-6-luna',
            messages: [
              {
                role: 'user',
                content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img1_8MbBase64}` } }],
              },
            ],
          }),
        })
      );

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveFallbackModel() modelMapping priority', () => {
    it('prioritizes target provider modelMapping instead of falling back to models[0]', async () => {
      await saveCustomProvider({
        name: 'evomap_ai',
        displayName: 'EvoMap AI',
        baseUrl: 'https://evomap.example.com/v1',
        modelPrefixes: ['evomap-'],
        headerFormat: 'openai',
        envKeyField: 'EVOMAP_AI_KEYS',
        modelMapping: {
          'gpt-6-luna': 'evomap-gpt-6-luna',
          'gpt-6.2-sol': 'evomap-gpt-6.2-sol',
        },
        models: [
          { id: 'evomap-deepseek-v4', displayName: 'EvoMap DeepSeek V4', contextWindow: 128000, supportsVision: false },
          { id: 'evomap-gpt-6-luna', displayName: 'EvoMap GPT-6 Luna', contextWindow: 1000000, supportsVision: true },
        ],
        isCustom: true,
      });

      // Exact & case-insensitive modelMapping hit (does NOT fall back to text-only models[0])
      expect(await resolveFallbackModel('gpt-6-luna', 'evomap_ai')).toBe('evomap-gpt-6-luna');
      expect(await resolveFallbackModel('GPT-6-Luna', 'evomap_ai')).toBe('evomap-gpt-6-luna');
      expect(await resolveFallbackModel('gpt-6.2-sol', 'evomap_ai')).toBe('evomap-gpt-6.2-sol');

      // Model alias resolves to canonical model before looking up modelMapping
      await saveModelAliasConfig({
        aliases: { 'teacher-vision': 'gpt-6-luna' },
        hidden: [],
      });
      expect(await resolveFallbackModel('teacher-vision', 'evomap_ai')).toBe('evomap-gpt-6-luna');

      // Unmapped model still falls back to models[0]
      expect(await resolveFallbackModel('claude-sonnet-5-5', 'evomap_ai')).toBe('evomap-deepseek-v4');
    });

    it('prefers modelMapping over wildcard modelPrefixes and checks exact declared models', async () => {
      await saveCustomProvider({
        name: 'hub_linux_do',
        displayName: 'LinuxDo Hub',
        baseUrl: 'https://hub.example.com/v1',
        modelPrefixes: ['gpt-'],
        headerFormat: 'openai',
        envKeyField: 'HUB_LINUX_DO_KEYS',
        modelMapping: {
          'gpt-6-luna': 'gpt-5.6-luna',
        },
        models: [
          { id: 'deepseek-flash', displayName: 'DeepSeek Flash', contextWindow: 128000, supportsVision: false },
          { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', contextWindow: 400000, supportsVision: true },
          { id: 'custom-vision-v1', displayName: 'Custom Vision', contextWindow: 128000, supportsVision: true },
        ],
        isCustom: true,
      });

      // modelMapping wins over wildcard `gpt-` prefix
      expect(await resolveFallbackModel('gpt-6-luna', 'hub_linux_do')).toBe('gpt-5.6-luna');
      // Declared model exact match wins over models[0] even when prefix doesn't match
      expect(await resolveFallbackModel('custom-vision-v1', 'hub_linux_do')).toBe('custom-vision-v1');
      // Wildcard prefix still passes through unmapped gpt-* models
      expect(await resolveFallbackModel('gpt-6.2-sol', 'hub_linux_do')).toBe('gpt-6.2-sol');
    });

    it('preserves mapped vision model end-to-end when relayRequest fails over to evomap_ai', async () => {
      await saveCustomProvider({
        name: 'evomap_ai',
        displayName: 'EvoMap AI',
        baseUrl: 'https://evomap.example.com/v1',
        modelPrefixes: ['evomap-'],
        headerFormat: 'openai',
        envKeyField: 'EVOMAP_AI_KEYS',
        modelMapping: {
          'gpt-6-luna': 'evomap-gpt-6-luna',
        },
        models: [
          { id: 'evomap-deepseek-v4', displayName: 'EvoMap DeepSeek V4', contextWindow: 128000, supportsVision: false },
          { id: 'evomap-gpt-6-luna', displayName: 'EvoMap GPT-6 Luna', contextWindow: 1000000, supportsVision: true },
        ],
        isCustom: true,
      });
      await setManagedKeys('openai', ['sk-openai-primary']);
      await setManagedKeys('evomap_ai', ['sk-evomap-backup']);
      await setFallbackChain('openai', ['evomap_ai']);

      const sentModels: Array<{ url: string; model: string }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        sentModels.push({ url, model: parsed.model });
        if (url.includes('api.openai.com')) {
          return new Response(JSON.stringify({ error: { message: 'upstream bad gateway' } }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-evomap',
            object: 'chat.completion',
            model: parsed.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const result = await relayRequest({
        model: 'gpt-6-luna',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            ],
          },
        ],
      } as any);

      expect(result.provider.name).toBe('evomap_ai');
      expect(sentModels).toEqual([
        { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-6-luna' },
        { url: 'https://evomap.example.com/v1/chat/completions', model: 'evomap-gpt-6-luna' },
      ]);
    });
  });

  describe('evomap-gpt-* vision metadata inference', () => {
    it('marks evomap-gpt-* models as vision-capable with matching GPT family context/output defaults', () => {
      expect(inferModelMetadata('evomap-gpt-6-luna')).toMatchObject({
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        supportsStream: true,
        supportsVision: true,
        supportsTools: true,
      });

      expect(inferModelMetadata('evomap-gpt-6.2-sol')).toMatchObject({
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        supportsVision: true,
      });

      expect(inferModelMetadata('evomap-gpt-5.6-luna')).toMatchObject({
        contextWindow: 400_000,
        maxOutput: 128_000,
        supportsVision: true,
      });

      expect(inferModelMetadata('evomap-gpt-4o')).toMatchObject({
        contextWindow: 128_000,
        maxOutput: 16_384,
        supportsVision: true,
      });

      // Text-only EvoMap DeepSeek models must NOT be falsely flagged as vision
      expect(inferModelMetadata('evomap-deepseek-v4')).toMatchObject({
        supportsVision: false,
      });

      // Explicit upstream metadata override is still respected
      expect(inferModelMetadata('evomap-gpt-6-luna', { supportsVision: false }).supportsVision).toBe(false);
    });
  });

  describe('5xx circuit breaker & deduplicated Feishu alerts', () => {
    it('counts 5xx failures into the circuit breaker and supports half-open recovery/re-trip', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-31T04:00:00Z'));

      for (let i = 1; i < CIRCUIT_BREAKER_THRESHOLD; i++) {
        const res = record5xx('cpa_openai', 502);
        expect(res.openedNow).toBe(false);
        expect(res.state).toBe('closed');
        expect(circuitAllows('cpa_openai')).toBe(true);
      }

      // 5th consecutive failure opens the circuit
      const tripped = record5xx('cpa_openai', 503);
      expect(tripped.openedNow).toBe(true);
      expect(tripped.state).toBe('open');
      expect(tripped.lastFailureStatus).toBe(503);

      const blocked = checkRateLimit('cpa_openai');
      expect(blocked.allowed).toBe(false);
      expect(blocked.circuitOpen).toBe(true);
      expect(blocked.reason).toContain('HTTP 503');

      // Additional failures while already open do NOT re-emit openedNow
      expect(record429('cpa_openai').openedNow).toBe(false);

      // After cooldown, circuit transitions to half-open
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      expect(circuitAllows('cpa_openai')).toBe(true);
      expect(getCircuitStatus('cpa_openai').state).toBe('half-open');

      // Failed probe in half-open immediately re-opens circuit
      const reTripped = record5xx('cpa_openai', 504);
      expect(reTripped.openedNow).toBe(true);
      expect(reTripped.state).toBe('open');

      // After another cooldown, a successful probe resets to closed
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      expect(circuitAllows('cpa_openai')).toBe(true);
      recordSuccess('cpa_openai');
      expect(getCircuitStatus('cpa_openai')).toMatchObject({
        state: 'closed',
        consecutiveFailures: 0,
      });
    });

    it('trips circuit breaker on consecutive 5xx in relayRequest, skips primary once open, and sends deduplicated Feishu alert', async () => {
      vi.spyOn(rateLimiter, 'backoffSleep').mockResolvedValue(0);

      await saveCustomProvider({
        name: 'backup_relay',
        displayName: 'Backup Relay',
        baseUrl: 'https://backup.example.com/v1',
        modelPrefixes: ['gpt-'],
        headerFormat: 'openai',
        envKeyField: 'BACKUP_RELAY_KEYS',
        tier: 2,
        isCustom: true,
      });
      await setProviderOverride('openai', { tier: 1 });
      await setManagedKeys('openai', ['sk-openai-1']);
      await setManagedKeys('backup_relay', ['sk-backup-1']);
      await setFallbackChain('openai', ['backup_relay']);
      await saveWebhookSettings({
        webhooks: [
          {
            id: 'wh-feishu-1',
            name: 'Ops Feishu',
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
            platform: 'feishu',
            enabled: true,
            createdAt: '2026-12-31T00:00:00.000Z',
            updatedAt: '2026-12-31T00:00:00.000Z',
          },
        ],
        alertThresholds: [],
        reportTime: '21:00',
        reportTimezone: 'Asia/Shanghai',
      });

      let openaiAttempts = 0;
      const feishuPayloads: any[] = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('open.feishu.cn')) {
          feishuPayloads.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }
        if (url.includes('api.openai.com')) {
          openaiAttempts += 1;
          return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-backup',
            object: 'chat.completion',
            model: 'gpt-6-luna',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      // 6 requests: first 5 hit openai (502 -> trips circuit on 5th) and fail over to backup_relay;
      // 6th request bypasses openai completely because circuit is open!
      for (let i = 0; i < 6; i++) {
        const res = await relayRequest({
          model: 'gpt-6-luna',
          messages: [{ role: 'user', content: `req-${i}` }],
        });
        expect(res.provider.name).toBe('backup_relay');
      }

      // Allow fire-and-forget webhook dispatches to settle
      await new Promise((r) => setTimeout(r, 30));

      expect(openaiAttempts).toBe(CIRCUIT_BREAKER_THRESHOLD);
      expect(getCircuitStatus('openai').state).toBe('open');

      // Both circuit_open (1x deduplicated) and failover_surge (1x deduplicated on 5th failover, not re-sent on 6th)
      const titles = feishuPayloads.map((p) => p.card?.header?.title?.content || '');
      expect(titles.filter((t) => t.includes('熔断告警'))).toHaveLength(1);
      expect(titles.filter((t) => t.includes('Failover 激增告警'))).toHaveLength(1);
    });

    it('deduplicates circuit-open and failover-surge Feishu alerts and formats interactive cards with detail', async () => {
      await saveWebhookSettings({
        webhooks: [
          {
            id: 'wh-feishu-2',
            name: 'Ops Feishu',
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-dedup',
            platform: 'feishu',
            enabled: true,
            createdAt: '2026-12-31T00:00:00.000Z',
            updatedAt: '2026-12-31T00:00:00.000Z',
          },
        ],
        alertThresholds: [],
        reportTime: '21:00',
        reportTimezone: 'Asia/Shanghai',
      });

      const sentBodies: any[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      });

      // Circuit alert: first sends, second within dedup window is skipped
      const firstCb = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 5,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
        reason: 'Upstream server error (HTTP 502)',
      });
      const secondCb = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 6,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
      });
      expect(firstCb).toHaveLength(1);
      expect(secondCb).toHaveLength(0);

      // Failover surge alert: triggered via recordFailoverSaved once threshold (5) is reached, deduplicated on 6th
      for (let i = 0; i < 6; i++) {
        recordFailoverSaved({
          model: 'gpt-6-luna',
          fromProvider: 'evomap_ai',
          toProvider: 'hub_linux_do',
          reason: 'HTTP 503',
        });
      }
      await new Promise((r) => setTimeout(r, 30));

      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0].card.header.template).toBe('red');
      expect(sentBodies[0].card.header.title.content).toContain('AI-Relay 熔断告警 — openai');
      expect(JSON.stringify(sentBodies[0].card.elements)).toContain('熔断触发');
      expect(JSON.stringify(sentBodies[0].card.elements)).toContain('HTTP 502');

      expect(sentBodies[1].card.header.title.content).toContain('AI-Relay Failover 激增告警 — evomap_ai');
      expect(JSON.stringify(sentBodies[1].card.elements)).toContain('Failover 激增');
      expect(JSON.stringify(sentBodies[1].card.elements)).toContain('hub_linux_do');

      // Direct unit check on FeishuAdapter for explicit detail & direct sendFailoverSurgeAlert dedup
      const dupSurge = await sendFailoverSurgeAlert({
        fromProvider: 'evomap_ai',
        toProvider: 'hub_linux_do',
        model: 'gpt-6-luna',
        count: 7,
        threshold: 5,
        windowMinutes: 5,
      });
      expect(dupSurge).toHaveLength(0);

      const adapterCard = new FeishuAdapter().format({
        type: 'alert',
        title: 'AI-Relay Key 告警 — inferaft_com',
        data: {
          provider: 'inferaft_com [key:abcd1234]',
          metric: 'key_health',
          currentValue: 0,
          threshold: 1,
          exceededBy: 100,
          date: '2026-12-31',
          detail: 'Key 失效 (已自动摘除): Auth failed (401)',
        },
      }) as any;
      expect(adapterCard.card.header.title.content).toContain('AI-Relay Key 告警 — inferaft_com');
      expect(JSON.stringify(adapterCard.card.elements)).toContain('Key 健康');
      expect(JSON.stringify(adapterCard.card.elements)).toContain('Auth failed (401)');
    });
  });
});
