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
  getDefaultMaxRequestBytes,
  getHardMaxRequestBytes,
  getMaxInlineImageBytes,
  getSoftMaxRequestBytes,
  getUtf8ByteLength,
  MAX_REQUEST_BYTES_HARD_CAP,
  readRequestTextWithLimit,
  validateBase64ImageSizes,
  validateRequestSize,
} from '@/lib/relay/validation';
import {
  CIRCUIT_BREAKER_PROBE_TIMEOUT_MS,
  CIRCUIT_BREAKER_RESET_MS,
  CIRCUIT_BREAKER_THRESHOLD,
  __resetRateLimiterForTests,
  checkRateLimit,
  circuitAllows,
  getCircuitStatus,
  record429,
  record5xx,
  recordSuccess,
  releaseHalfOpenProbe,
} from '@/lib/relay/rate-limiter';
import * as rateLimiter from '@/lib/relay/rate-limiter';
import { __resetKeyPoolsForTests } from '@/lib/relay/key-pool';
import {
  __resetFailoverSurgeForTests,
  getFailoverSurgeTrackedCountForTests,
  MAX_TRACKED_SURGE_PROVIDERS,
  pruneExpiredFailoverSurgeWindows,
  recordFailoverSaved,
} from '@/lib/relay/failover-stats';
import { relayRequest } from '@/lib/relay/relay';
import { RELAY_ERROR_CATEGORY_HEADER, normalizeUpstreamErrorResponse } from '@/lib/errors';
import { middleware } from '@/middleware';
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
    delete (globalThis as any)[Symbol.for('__cloudflare-context__')];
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

      // P2-4: Strict heuristic — unknown vendor prefixes and explicit text-only suffixes must NOT be flagged as vision
      expect(inferModelMetadata('vendor-gpt-6-text')).toMatchObject({
        supportsVision: false,
      });
      expect(inferModelMetadata('vendor-gpt-6-luna')).toMatchObject({
        supportsVision: false,
      });
      expect(inferModelMetadata('evomap-gpt-6-text')).toMatchObject({
        supportsVision: false,
      });
      expect(inferModelMetadata('evomap-gpt-5-text-only')).toMatchObject({
        supportsVision: false,
      });

      // Explicit upstream metadata override is still respected in both directions
      expect(inferModelMetadata('evomap-gpt-6-luna', { supportsVision: false }).supportsVision).toBe(false);
      expect(inferModelMetadata('vendor-gpt-6-text', { supportsVision: true }).supportsVision).toBe(true);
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
        expect(circuitAllows('cpa_openai')).toEqual({ allowed: true });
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

      // After cooldown, circuit transitions to half-open and returns a unique lease token
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      const probe1 = circuitAllows('cpa_openai');
      expect(probe1.allowed).toBe(true);
      expect(probe1.probeToken).toBeTypeOf('number');
      expect(getCircuitStatus('cpa_openai').state).toBe('half-open');

      // Failed probe with matching token immediately re-opens circuit
      const reTripped = record5xx('cpa_openai', 504, undefined, probe1.probeToken);
      expect(reTripped.openedNow).toBe(true);
      expect(reTripped.state).toBe('open');

      // After another cooldown, a successful probe with matching token resets to closed
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      const probe2 = circuitAllows('cpa_openai');
      expect(probe2.allowed).toBe(true);
      expect(probe2.probeToken).toBeGreaterThan(probe1.probeToken!);
      expect(recordSuccess('cpa_openai', probe2.probeToken)).toBe(true);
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

  describe('P1-1: Same-provider different-model fallback chain (openai -> hub -> evomap -> openai:gpt-5.6-luna)', () => {
    it('executes the full Plan C vision chain including final same-provider model downgrade, and skips true same-model repeats', async () => {
      vi.spyOn(rateLimiter, 'backoffSleep').mockResolvedValue(0);

      await saveCustomProvider({
        name: 'hub_linux_do',
        displayName: 'Hub LinuxDo',
        baseUrl: 'https://hub.example.com/v1',
        modelPrefixes: ['hub-'],
        headerFormat: 'openai',
        envKeyField: 'HUB_LINUX_DO_KEYS',
        modelMapping: { 'gpt-6-luna': 'hub-gpt-6-luna' },
        models: [{ id: 'hub-gpt-6-luna', displayName: 'Hub GPT-6 Luna', contextWindow: 1000000, supportsVision: true }],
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
      await setManagedKeys('hub_linux_do', ['sk-hub-1']);
      await setManagedKeys('evomap_ai', ['sk-evomap-1']);

      // Validate PUT /api/admin/providers/openai/fallbacks accepts openai:gpt-5.6-luna
      vi.stubEnv('RELAY_ADMIN_KEY', 'admin-secret-key');
      const { PUT: putFallbacks } = await import('@/app/api/admin/providers/[provider]/fallbacks/route');
      const fbRes = await putFallbacks(
        new NextRequest('http://localhost/api/admin/providers/openai/fallbacks', {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer admin-secret-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fallbacks: ['hub_linux_do', 'evomap_ai', 'openai:gpt-5.6-luna'],
          }),
        }),
        { params: Promise.resolve({ provider: 'openai' }) }
      );
      expect(fbRes.status).toBe(200);

      const calls: Array<{ url: string; model: string }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        calls.push({ url, model: parsed.model });

        // Fail first 3 hops (openai gpt-6-luna, hub_linux_do, evomap_ai); succeed on hop 4 (openai gpt-5.6-luna)
        if (url.includes('api.openai.com') && parsed.model === 'gpt-5.6-luna') {
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-escape-hatch',
              object: 'chat.completion',
              model: 'gpt-5.6-luna',
              choices: [{ index: 0, message: { role: 'assistant', content: 'rescued' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ error: { message: 'temporary 503' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const rescued = await relayRequest({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'grade homework image' }],
      });

      expect(rescued.provider.name).toBe('openai');
      expect(calls).toEqual([
        { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-6-luna' },
        { url: 'https://hub.example.com/v1/chat/completions', model: 'hub-gpt-6-luna' },
        { url: 'https://evomap.example.com/v1/chat/completions', model: 'evomap-gpt-6-luna' },
        { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5.6-luna' },
      ]);

      // When request ALREADY starts on `openai` with `gpt-5.6-luna`, final `openai:gpt-5.6-luna` MUST be skipped
      calls.length = 0;
      __resetRateLimiterForTests();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        calls.push({ url, model: parsed.model });
        return new Response(JSON.stringify({ error: { message: 'upstream 502' } }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      await expect(
        relayRequest({
          model: 'gpt-5.6-luna',
          messages: [{ role: 'user', content: 'same model loop guard' }],
        })
      ).rejects.toMatchObject({ status: 503, category: 'relay_unavailable' });

      // openai called ONLY ONCE (at primary), never repeated at hop 4
      expect(calls.filter((c) => c.url.includes('api.openai.com'))).toHaveLength(1);
    });

    it('P2: deduplicates equivalent models after alias + modelMapping without breaking openai -> hub -> evomap -> openai:gpt-5.6-luna', async () => {
      vi.spyOn(rateLimiter, 'backoffSleep').mockResolvedValue(0);

      await saveModelAliasConfig({
        aliases: { 'teacher-vision': 'gpt-6-luna' },
        hidden: [],
      });
      await saveCustomProvider({
        name: 'hub_linux_do',
        displayName: 'Hub LinuxDo',
        baseUrl: 'https://hub-map.example.com/v1',
        modelPrefixes: ['hub-'],
        headerFormat: 'openai',
        envKeyField: 'HUB_LINUX_DO_KEYS',
        // hub_linux_do maps gpt-6-luna -> gpt-5.6-luna (same model name as hop 4, different provider!)
        modelMapping: { 'gpt-6-luna': 'gpt-5.6-luna' },
        models: [{ id: 'gpt-5.6-luna', displayName: 'Hub GPT-5.6 Luna', contextWindow: 400000, supportsVision: true }],
        isCustom: true,
      });
      await saveCustomProvider({
        name: 'evomap_ai',
        displayName: 'EvoMap AI',
        baseUrl: 'https://evomap-map.example.com/v1',
        modelPrefixes: ['evomap-'],
        headerFormat: 'openai',
        envKeyField: 'EVOMAP_AI_KEYS',
        modelMapping: { 'gpt-6-luna': 'evomap-gpt-6-luna' },
        models: [{ id: 'evomap-gpt-6-luna', displayName: 'EvoMap GPT-6 Luna', contextWindow: 1000000, supportsVision: true }],
        isCustom: true,
      });

      await setManagedKeys('openai', ['sk-openai-map']);
      await setManagedKeys('hub_linux_do', ['sk-hub-map']);
      await setManagedKeys('evomap_ai', ['sk-evomap-map']);
      // Intentionally include duplicate post-mapping target `evomap_ai` + `evomap_ai:evomap-gpt-6-luna`
      await setFallbackChain('openai', [
        'hub_linux_do',
        'evomap_ai',
        'evomap_ai:evomap-gpt-6-luna',
        'openai:gpt-5.6-luna',
      ]);

      const calls: Array<{ url: string; model: string }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        calls.push({ url, model: parsed.model });
        if (url.includes('api.openai.com') && parsed.model === 'gpt-5.6-luna') {
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-hop4-ok',
              object: 'chat.completion',
              model: 'gpt-5.6-luna',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{"error":"503"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
      });

      const res = await relayRequest({
        model: 'teacher-vision',
        messages: [{ role: 'user', content: 'vision request via alias' }],
      });
      expect(res.provider.name).toBe('openai');
      // evomap_ai tried ONCE (duplicate evomap_ai:evomap-gpt-6-luna deduplicated after modelMapping),
      // and hop 4 openai:gpt-5.6-luna still ran despite hub_linux_do mapping to gpt-5.6-luna!
      expect(calls).toEqual([
        { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-6-luna' },
        { url: 'https://hub-map.example.com/v1/chat/completions', model: 'gpt-5.6-luna' },
        { url: 'https://evomap-map.example.com/v1/chat/completions', model: 'evomap-gpt-6-luna' },
        { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5.6-luna' },
      ]);

      // When primary openai ITSELF maps `gpt-6-luna -> gpt-5.6-luna`, trailing `openai:gpt-5.6-luna` MUST be deduped!
      calls.length = 0;
      __resetRateLimiterForTests();
      await setProviderOverride('openai', { modelMapping: { 'gpt-6-luna': 'gpt-5.6-luna' } });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const parsed = JSON.parse(String(init?.body));
        calls.push({ url, model: parsed.model });
        return new Response('{"error":"502"}', { status: 502, headers: { 'Content-Type': 'application/json' } });
      });

      await expect(
        relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'mapped primary dedup' }] })
      ).rejects.toMatchObject({ status: 503, category: 'relay_unavailable' });

      expect(calls.filter((c) => c.url.includes('api.openai.com'))).toHaveLength(1);
    });
  });

  describe('P1-2: Half-open single concurrent probe lease', () => {
    it('allows only one concurrent probe in half-open, routes concurrent requests away, and recovers on success/failure/timeout', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-31T06:00:00Z'));

      // Trip circuit open
      for (let i = 0; i < CIRCUIT_BREAKER_THRESHOLD; i++) {
        record5xx('probe_provider', 502);
      }
      expect(getCircuitStatus('probe_provider').state).toBe('open');

      // Advance past cooldown -> first caller acquires half-open probe lease with token A
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      const first = checkRateLimit('probe_provider');
      expect(first.allowed).toBe(true);
      expect(first.acquiredHalfOpenProbe).toBe(true);
      expect(first.halfOpenProbeToken).toBeTypeOf('number');
      expect(getCircuitStatus('probe_provider')).toMatchObject({
        state: 'half-open',
        probeInFlight: true,
      });

      // Concurrent callers while probe is in flight MUST be blocked (halfOpenBusy=true)
      const second = checkRateLimit('probe_provider');
      const third = checkRateLimit('probe_provider');
      expect(second.allowed).toBe(false);
      expect(second.circuitOpen).toBe(true);
      expect(second.halfOpenBusy).toBe(true);
      expect(third.allowed).toBe(false);
      expect(third.halfOpenBusy).toBe(true);

      // Probe lease timeout (30s) reclaims the slot with a newer token B
      vi.advanceTimersByTime(CIRCUIT_BREAKER_PROBE_TIMEOUT_MS + 1);
      const reclaimed = checkRateLimit('probe_provider');
      expect(reclaimed.allowed).toBe(true);
      expect(reclaimed.acquiredHalfOpenProbe).toBe(true);
      expect(reclaimed.halfOpenProbeToken).toBeGreaterThan(first.halfOpenProbeToken!);

      // Stale probe A (token A) and untokened callers MUST NOT release or settle B's active lease
      expect(releaseHalfOpenProbe('probe_provider', first.halfOpenProbeToken)).toBe(false);
      expect(releaseHalfOpenProbe('probe_provider')).toBe(false);
      expect(recordSuccess('probe_provider', first.halfOpenProbeToken)).toBe(false);
      expect(recordSuccess('probe_provider')).toBe(false);
      expect(record5xx('probe_provider', 502, 'late 502', first.halfOpenProbeToken)).toMatchObject({
        state: 'half-open',
        openedNow: false,
        ignoredStaleProbe: true,
      });
      expect(getCircuitStatus('probe_provider')).toMatchObject({
        state: 'half-open',
        probeInFlight: true,
      });
      expect(checkRateLimit('probe_provider').halfOpenBusy).toBe(true);

      // Explicit release with matching token B frees the slot immediately without closing circuit
      expect(releaseHalfOpenProbe('probe_provider', reclaimed.halfOpenProbeToken)).toBe(true);
      expect(getCircuitStatus('probe_provider')).toMatchObject({
        state: 'half-open',
        probeInFlight: false,
      });

      // Probe C fails with matching token -> immediately re-opens circuit
      const probeC = checkRateLimit('probe_provider');
      expect(probeC.allowed).toBe(true);
      const failedProbe = record5xx('probe_provider', 503, undefined, probeC.halfOpenProbeToken);
      expect(failedProbe.state).toBe('open');
      expect(failedProbe.openedNow).toBe(true);
      expect(checkRateLimit('probe_provider').allowed).toBe(false);

      // Next cooldown elapses -> probe D succeeds -> closes circuit and allows concurrency again
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);
      const probeD = checkRateLimit('probe_provider');
      expect(probeD.allowed).toBe(true);
      expect(recordSuccess('probe_provider', probeD.halfOpenProbeToken)).toBe(true);
      expect(getCircuitStatus('probe_provider')).toMatchObject({
        state: 'closed',
        consecutiveFailures: 0,
      });

      // Even after probe D closes the circuit, stale probe A arriving late cannot corrupt closed state
      expect(record5xx('probe_provider', 504, 'very late timeout', first.halfOpenProbeToken)).toMatchObject({
        state: 'closed',
        consecutiveFailures: 0,
        openedNow: false,
        ignoredStaleProbe: true,
      });
      expect(checkRateLimit('probe_provider').allowed).toBe(true);
      expect(checkRateLimit('probe_provider').allowed).toBe(true);
    });

    it('protects replacement half-open probe B when timed-out probe A finishes late in relayRequest', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-31T06:45:00Z'));

      await saveCustomProvider({
        name: 'backup_lease',
        displayName: 'Backup Lease',
        baseUrl: 'https://backup-lease.example.com/v1',
        modelPrefixes: ['gpt-'],
        headerFormat: 'openai',
        envKeyField: 'BACKUP_LEASE_KEYS',
        tier: 2,
        isCustom: true,
      });
      await setProviderOverride('openai', { tier: 1 });
      await setManagedKeys('openai', ['sk-openai-lease']);
      await setManagedKeys('backup_lease', ['sk-backup-lease']);
      await setFallbackChain('openai', ['backup_lease']);
      // Disable upstream fetch timeout so probe A can stay pending across the 30s probe lease window
      vi.stubEnv('RELAY_UPSTREAM_TIMEOUT_MS', '0');

      for (let i = 0; i < CIRCUIT_BREAKER_THRESHOLD; i++) {
        record5xx('openai', 502);
      }
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);

      const primaryResolvers: Array<(res: Response) => void> = [];
      let backupHits = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input);
        if (url.includes('api.openai.com')) {
          return new Promise<Response>((resolve) => {
            primaryResolvers.push(resolve);
          });
        }
        backupHits += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `chatcmpl-backup-${backupHits}`,
              object: 'chat.completion',
              model: 'gpt-6-luna',
              choices: [{ index: 0, message: { role: 'assistant', content: 'backup' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      });

      // 1. Probe A acquires token 1 and hangs
      const probeA = relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'probe-A' }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(primaryResolvers).toHaveLength(1);

      // 2. After 30s probe timeout, probe B reclaims lease with token 2
      vi.advanceTimersByTime(CIRCUIT_BREAKER_PROBE_TIMEOUT_MS + 1);
      const probeB = relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'probe-B' }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(primaryResolvers).toHaveLength(2);

      // 3. Stale probe A finishes late with 404 (triggers releaseHalfOpenProbe with stale token 1)
      primaryResolvers[0](
        new Response(JSON.stringify({ error: { message: 'late 404' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      const probeARes = await probeA;
      expect(probeARes.response.status).toBe(404);

      // 4. Concurrent request C arriving while B is still in flight MUST still hit backup (B's lease intact!)
      const concurrentC = await relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'req-C' }] });
      expect(concurrentC.provider.name).toBe('backup_lease');
      expect(primaryResolvers).toHaveLength(2);

      // 5. Probe B succeeds -> closes circuit, and subsequent request D returns to openai
      primaryResolvers[1](
        new Response(
          JSON.stringify({
            id: 'chatcmpl-probe-B',
            object: 'chat.completion',
            model: 'gpt-6-luna',
            choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const probeBRes = await probeB;
      expect(probeBRes.provider.name).toBe('openai');
      expect(getCircuitStatus('openai')).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
    });

    it('routes concurrent in-flight requests to fallback while a single half-open probe executes in relayRequest', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-31T06:30:00Z'));

      await saveCustomProvider({
        name: 'backup_probe',
        displayName: 'Backup Probe',
        baseUrl: 'https://backup-probe.example.com/v1',
        modelPrefixes: ['gpt-'],
        headerFormat: 'openai',
        envKeyField: 'BACKUP_PROBE_KEYS',
        tier: 2,
        isCustom: true,
      });
      await setProviderOverride('openai', { tier: 1 });
      await setManagedKeys('openai', ['sk-openai-probe']);
      await setManagedKeys('backup_probe', ['sk-backup-probe']);
      await setFallbackChain('openai', ['backup_probe']);

      for (let i = 0; i < CIRCUIT_BREAKER_THRESHOLD; i++) {
        record5xx('openai', 502);
      }
      vi.advanceTimersByTime(CIRCUIT_BREAKER_RESET_MS + 1);

      let resolvePrimaryProbe!: (res: Response) => void;
      let openaiCalls = 0;
      let backupCalls = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input);
        if (url.includes('api.openai.com')) {
          openaiCalls += 1;
          return new Promise<Response>((resolve) => {
            resolvePrimaryProbe = resolve;
          });
        }
        backupCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'chatcmpl-backup',
              object: 'chat.completion',
              model: 'gpt-6-luna',
              choices: [{ index: 0, message: { role: 'assistant', content: 'from-backup' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      });

      const probeReq = relayRequest({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'probe-1' }],
      });
      const concurrentReq = relayRequest({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'concurrent-2' }],
      });

      // Concurrent request immediately takes backup without hitting openai
      const concurrentRes = await concurrentReq;
      expect(concurrentRes.provider.name).toBe('backup_probe');
      expect(openaiCalls).toBe(1);
      expect(backupCalls).toBe(1);

      // Finish the single half-open probe with 200 -> closes circuit
      resolvePrimaryProbe(
        new Response(
          JSON.stringify({
            id: 'chatcmpl-primary',
            object: 'chat.completion',
            model: 'gpt-6-luna',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-primary' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const probeRes = await probeReq;
      expect(probeRes.provider.name).toBe('openai');
      expect(getCircuitStatus('openai').state).toBe('closed');
    });
  });

  describe('P1-3, P1-4 & P2-1: Bounded streaming body reads, hard/soft caps, UTF-8 byte length & Cloudflare contract', () => {
    it('aborts streaming reads immediately upon exceeding limit without pulling remaining chunks', async () => {
      let chunksPulled = 0;
      let streamCanceled = false;
      const chunk = new Uint8Array(1024).fill(65); // 1 KiB per chunk

      const bodyStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          streamCanceled = true;
        },
      });

      const req = new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        body: bodyStream,
        // @ts-expect-error duplex is required in Node fetch Request with ReadableStream body
        duplex: 'half',
      });

      const res = await readRequestTextWithLimit(req, 3 * 1024); // 3 KiB cap
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('too_large');
      }
      expect(streamCanceled).toBe(true);
      expect(chunksPulled).toBeLessThanOrEqual(5); // stopped early instead of reading all 20 chunks
    });

    it('keeps un-disableable 100 MiB hard cap when maxRequestBytes=0, clamps env var to 100 MiB, and measures UTF-8 bytes accurately', async () => {
      expect(getHardMaxRequestBytes()).toBe(MAX_REQUEST_BYTES_HARD_CAP);

      // Soft cap disabled (0) -> 50 MiB passes, > 100 MiB STILL rejected by hard cap
      vi.stubEnv('RELAY_MAX_REQUEST_BYTES', '0');
      expect(getSoftMaxRequestBytes()).toBe(0);
      expect(validateRequestSize(50 * 1024 * 1024).valid).toBe(true);
      const overHard = validateRequestSize(MAX_REQUEST_BYTES_HARD_CAP + 1);
      expect(overHard.valid).toBe(false);
      expect(overHard.error).toContain('hard cap');

      // Env var above 100 MiB is clamped to 100 MiB (matching admin settings API)
      vi.stubEnv('RELAY_MAX_REQUEST_BYTES', String(200 * 1024 * 1024));
      expect(getSoftMaxRequestBytes()).toBe(MAX_REQUEST_BYTES_HARD_CAP);

      // VPS/Node default (10 MiB) supports >= 8 MiB Teacher payloads; Vercel defaults to ~4.5 MiB
      delete process.env.RELAY_MAX_REQUEST_BYTES;
      expect(getDefaultMaxRequestBytes()).toBe(10 * 1024 * 1024);
      expect(validateRequestSize(8.5 * 1024 * 1024).valid).toBe(true);

      vi.stubEnv('VERCEL', '1');
      expect(getDefaultMaxRequestBytes()).toBe(Math.floor(4.5 * 1024 * 1024));
      expect(validateRequestSize(5 * 1024 * 1024).valid).toBe(false);
      delete process.env.VERCEL;

      // UTF-8 accuracy: 500 Chinese chars = 500 UTF-16 code units (< 1024), but 1500 UTF-8 bytes (> 1024)!
      const cjkPayload = JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: '批'.repeat(500) }] });
      expect(cjkPayload.length).toBeLessThan(1024);
      expect(getUtf8ByteLength(cjkPayload)).toBeGreaterThan(1024);

      vi.stubEnv('RELAY_MAX_REQUEST_BYTES', '1024');
      vi.stubEnv('RELAY_API_KEY', 'relay-utf8-key');
      const { POST } = await import('@/app/v1/chat/completions/route');
      const cjkRes = await POST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer relay-utf8-key',
            'Content-Type': 'application/json',
            'X-Request-ID': 'trace-utf8-limit',
          },
          body: cjkPayload,
        })
      );
      expect(cjkRes.status).toBe(400);
      expect(cjkRes.headers.get('X-Request-ID')).toBe('trace-utf8-limit');
      expect(cjkRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');
    });

    it('P2-1 Cloudflare path skips per-image 1 MiB scan while still enforcing total UTF-8 maxRequestBytes', async () => {
      vi.stubEnv('CF_PAGES', '1');
      (globalThis as any)[Symbol.for('__cloudflare-context__')] = { env: {} };
      vi.stubEnv('RELAY_API_KEY', 'relay-cf-key');
      vi.stubEnv('OPENAI_KEYS', 'sk-openai-cf');
      vi.stubEnv('RELAY_DAILY_LIMIT', '0');
      vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');

      const img1_8MbBase64 = 'A'.repeat(2_400_000); // ~1.8 MiB decoded (> 1 MiB per-image default, < 10 MiB total)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              id: 'chatcmpl-cf',
              object: 'chat.completion',
              model: 'gpt-6-luna',
              choices: [{ index: 0, message: { role: 'assistant', content: 'cf-ok' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      );

      const { POST } = await import('@/app/v1/chat/completions/route');
      const passRes = await POST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer relay-cf-key',
            'Content-Type': 'application/json',
            'X-Request-ID': 'trace-cf-pass',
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
      expect(passRes.status).toBe(200);
      expect(passRes.headers.get('X-Request-ID')).toBe('trace-cf-pass');

      // Total request cap is still enforced on Cloudflare
      vi.stubEnv('RELAY_MAX_REQUEST_BYTES', String(1024 * 1024)); // 1 MiB total cap
      const failRes = await POST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer relay-cf-key',
            'Content-Type': 'application/json',
            'X-Request-ID': 'trace-cf-too-large',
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
      expect(failRes.status).toBe(400);
      expect(failRes.headers.get('X-Request-ID')).toBe('trace-cf-too-large');
    });
  });

  describe('P1-5: X-Request-ID & X-Relay-Error-Category response header contracts across all three /v1/* routes', () => {
    it('sets X-Request-ID on every early error, quota error, success, stream, fallback, and 503 across chat, responses, and messages', async () => {
      vi.stubEnv('RELAY_API_KEY', 'relay-contract-key');
      vi.stubEnv('OPENAI_KEYS', 'sk-openai-contract');
      vi.stubEnv('CLAUDE_KEYS', 'sk-claude-contract');
      vi.stubEnv('RELAY_DAILY_LIMIT', '0');
      vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');

      const { POST: chatPOST } = await import('@/app/v1/chat/completions/route');
      const { POST: responsesPOST } = await import('@/app/v1/responses/route');
      const { POST: messagesPOST } = await import('@/app/v1/messages/route');

      const routes: Array<{
        name: string;
        url: string;
        post: (req: NextRequest) => Promise<Response>;
        authHeader: Record<string, string>;
        validBody: Record<string, unknown>;
        missingFieldBody: Record<string, unknown>;
      }> = [
        {
          name: 'chat',
          url: 'http://localhost/v1/chat/completions',
          post: chatPOST,
          authHeader: { Authorization: 'Bearer relay-contract-key' },
          validBody: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] },
          missingFieldBody: { model: 'gpt-6-luna' },
        },
        {
          name: 'responses',
          url: 'http://localhost/v1/responses',
          post: responsesPOST,
          authHeader: { Authorization: 'Bearer relay-contract-key' },
          validBody: { model: 'gpt-6-luna', input: 'hi' },
          missingFieldBody: { model: 'gpt-6-luna' },
        },
        {
          name: 'messages',
          url: 'http://localhost/v1/messages',
          post: messagesPOST,
          authHeader: { 'x-api-key': 'relay-contract-key' },
          validBody: { model: 'claude-sonnet-5-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          missingFieldBody: { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }] },
        },
      ];

      for (const r of routes) {
        // 1. Auth failure (401)
        const authRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-auth` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(authRes.status).toBe(401);
        expect(authRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-auth`);
        expect(authRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('relay_auth');

        // 2. Invalid JSON (400)
        const badJsonRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-json` },
            body: '{not-json',
          })
        );
        expect(badJsonRes.status).toBe(400);
        expect(badJsonRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-json`);
        expect(badJsonRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');

        // 3. Oversized Content-Length header & oversized streaming body (400)
        vi.stubEnv('RELAY_MAX_REQUEST_BYTES', '1024');
        const bigHeaderRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: {
              ...r.authHeader,
              'Content-Type': 'application/json',
              'Content-Length': '4096',
              'X-Request-ID': `tid-${r.name}-hdrsize`,
            },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(bigHeaderRes.status).toBe(400);
        expect(bigHeaderRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-hdrsize`);
        expect(bigHeaderRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');

        const bigRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-size` },
            body: JSON.stringify({ ...r.validBody, pad: 'x'.repeat(2048) }),
          })
        );
        expect(bigRes.status).toBe(400);
        expect(bigRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-size`);
        expect(bigRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');
        delete process.env.RELAY_MAX_REQUEST_BYTES;

        // 4. Missing required field (400)
        const missingRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-missing` },
            body: JSON.stringify(r.missingFieldBody),
          })
        );
        expect(missingRes.status).toBe(400);
        expect(missingRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-missing`);
        expect(missingRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');

        // 5. Quota exceeded (429) — reserve 1 allowed then reject 2nd
        vi.stubEnv('RELAY_DAILY_LIMIT', '1');
        vi.stubEnv('RELAY_MONTHLY_LIMIT', '10');
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            new Response(
              JSON.stringify(
                r.name === 'messages'
                  ? { id: 'msg-1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }
                  : { id: 'ok-1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], output: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          )
        );
        // First uses the 1-request daily quota (also verifies generated X-Request-ID when header omitted)
        const okRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get('X-Request-ID')).toMatch(/^trace_/);

        const quotaRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-quota` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(quotaRes.status).toBe(429);
        expect(quotaRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-quota`);
        expect(quotaRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('relay_quota');
        vi.stubEnv('RELAY_DAILY_LIMIT', '0');
        vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');
        installMockKV();
        __adminConfigCacheForTests.resetClients();

        // 6. Streaming success (200)
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            new Response('data: {"id":"s1","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
          )
        );
        const streamRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-stream` },
            body: JSON.stringify({ ...r.validBody, stream: true }),
          })
        );
        expect(streamRes.status).toBe(200);
        expect(streamRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-stream`);
        await streamRes.text();

        // 6.5. Fallback success (200) preserves X-Request-ID
        await saveCustomProvider({
          name: `fb_contract_${r.name}`,
          displayName: `FB Contract ${r.name}`,
          baseUrl: `https://fb-${r.name}.example.com/v1`,
          modelPrefixes: r.name === 'messages' ? ['claude-'] : ['gpt-'],
          headerFormat: 'openai',
          envKeyField: `FB_CONTRACT_${r.name.toUpperCase()}_KEYS`,
          tier: 3,
          isCustom: true,
        });
        await setManagedKeys(`fb_contract_${r.name}`, ['sk-fb-contract']);
        await setFallbackChain(r.name === 'messages' ? 'anthropic' : 'openai', [`fb_contract_${r.name}`]);
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input) => {
            const url = String(input);
            if (url.includes(`fb-${r.name}.example.com`)) {
              return new Response(
                JSON.stringify({
                  id: 'fb-ok',
                  choices: [{ index: 0, message: { role: 'assistant', content: 'from-fb' }, finish_reason: 'stop' }],
                  output: [],
                  usage: { prompt_tokens: 2, completion_tokens: 2 },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              );
            }
            return new Response('{"error":"primary 502"}', { status: 502, headers: { 'Content-Type': 'application/json' } });
          })
        );
        const fbOkRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-fb` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(fbOkRes.status).toBe(200);
        expect(fbOkRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-fb`);
        expect(fbOkRes.headers.get('X-Relay-Provider')).toBe(`fb_contract_${r.name}`);
        await setFallbackChain(r.name === 'messages' ? 'anthropic' : 'openai', []);
        __resetRateLimiterForTests();

        // 7. All providers failed (503 for relay_unavailable so Cloudflare Edge preserves contract headers & JSON body)
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response('{"error":"down"}', { status: 503, headers: { 'Content-Type': 'application/json' } }))
        );
        const failRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-503` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(failRes.status).toBe(503);
        expect(failRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-503`);
        expect(failRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('relay_unavailable');
        expect((await failRes.json()).error.category).toBe('relay_unavailable');
        __resetRateLimiterForTests();
      }
    });
  });

  describe('P2-2, P2-3 & P2-5: Bounded surge buckets, post-delivery alert dedup, and 4xx failure streak preservation', () => {
    it('P2-2 bounds tracked surge providers and prunes expired provider keys', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-31T07:00:00Z'));

      for (let i = 0; i < MAX_TRACKED_SURGE_PROVIDERS + 25; i++) {
        recordFailoverSaved({
          model: 'gpt-6-luna',
          fromProvider: `prov_${i}`,
          toProvider: 'backup',
        });
      }
      expect(getFailoverSurgeTrackedCountForTests()).toBeLessThanOrEqual(MAX_TRACKED_SURGE_PROVIDERS);

      // Advance beyond 5m window -> pruning deletes all stale provider entries
      vi.advanceTimersByTime(6 * 60_000);
      pruneExpiredFailoverSurgeWindows();
      expect(getFailoverSurgeTrackedCountForTests()).toBe(0);
    });

    it('P2-3 does not poison alert dedup when webhooks are missing/disabled or delivery fails, and deduplicates only after success', async () => {
      // 1. No webhooks configured -> returns [] and does NOT suppress future alert once webhook is added
      const noHookRes = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 5,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
      });
      expect(noHookRes).toEqual([]);

      // 2. Add enabled Feishu webhook, first delivery fails (500) -> does NOT poison dedup
      await saveWebhookSettings({
        webhooks: [
          {
            id: 'wh-feishu-retry',
            name: 'Ops Feishu',
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-retry',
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

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('feishu down', { status: 500 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      const failedDelivery = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 5,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
      });
      expect(failedDelivery).toHaveLength(1);
      expect(failedDelivery[0].success).toBe(false);

      // 3. Retry after transient failure succeeds -> commits 15m dedup
      const okDelivery = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 6,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
      });
      expect(okDelivery).toHaveLength(1);
      expect(okDelivery[0].success).toBe(true);

      // 4. Subsequent call within 15m IS deduplicated
      const suppressed = await sendCircuitBreakerAlert({
        provider: 'openai',
        consecutiveFailures: 7,
        threshold: 5,
        cooldownMs: 120_000,
        statusCode: 502,
      });
      expect(suppressed).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('P2-5 preserves consecutive 5xx/429 failure count across passthrough 400/404 responses', async () => {
      await setManagedKeys('openai', ['sk-openai-4xx']);

      let callCount = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        callCount += 1;
        // Calls 1..4: 502; Call 5: 404 (must NOT reset streak!); Call 6: 502 -> trips circuit!
        if (callCount === 5) {
          return new Response(JSON.stringify({ error: { message: 'model not found' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      for (let i = 0; i < 4; i++) {
        await expect(
          relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: `f-${i}` }] })
        ).rejects.toMatchObject({ status: 503, category: 'relay_unavailable' });
      }
      expect(getCircuitStatus('openai')).toMatchObject({ state: 'closed', consecutiveFailures: 4 });

      // 404 passes through without resetting consecutiveFailures!
      const notFoundRes = await relayRequest({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'missing-model' }],
      });
      expect(notFoundRes.response.status).toBe(404);
      expect(getCircuitStatus('openai')).toMatchObject({ state: 'closed', consecutiveFailures: 4 });

      // 5th 502 trips the circuit immediately!
      await expect(
        relayRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'f-5' }] })
      ).rejects.toMatchObject({ status: 503, category: 'relay_unavailable' });
      expect(getCircuitStatus('openai')).toMatchObject({ state: 'open', consecutiveFailures: 5 });
    });
  });

  describe('Cross-repo error category contract (X-Relay-Error-Category & error.category)', () => {
    it('classifies upstream_auth, upstream_quota, upstream_invalid_request, and relay_unavailable accurately', async () => {
      vi.stubEnv('RELAY_API_KEY', 'relay-cat-key');
      vi.stubEnv('RELAY_DAILY_LIMIT', '0');
      vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');
      const { POST: chatPOST } = await import('@/app/v1/chat/completions/route');

      // CORS middleware exposes X-Relay-Error-Category
      const corsRes = middleware(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'OPTIONS',
          headers: { Origin: 'https://teacher.example.com' },
        })
      );
      expect(corsRes.headers.get('Access-Control-Expose-Headers')).toContain(RELAY_ERROR_CATEGORY_HEADER);

      // 1. Upstream 401 (with unconfigured fallback) -> 502 + upstream_auth (NOT relay_unavailable!)
      await setManagedKeys('openai', ['sk-openai-bad-401']);
      await setFallbackChain('openai', ['deepseek']); // deepseek has no keys -> config skip
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":{"message":"invalid api key"}}', { status: 401 }))
      );
      const authErrRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(authErrRes.status).toBe(502);
      expect(authErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_auth');
      expect((await authErrRes.json()).error.category).toBe('upstream_auth');

      // 1b. Upstream 403 non-quota -> remains 502 + upstream_auth (NOT rewritten to 503/relay_unavailable)
      __resetKeyPoolsForTests();
      __resetRateLimiterForTests();
      await setManagedKeys('openai', ['sk-openai-bad-403']);
      await setFallbackChain('openai', []);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":{"message":"forbidden model"}}', { status: 403 }))
      );
      const forbiddenErrRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(forbiddenErrRes.status).toBe(502);
      expect(forbiddenErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_auth');
      expect((await forbiddenErrRes.json()).error.category).toBe('upstream_auth');

      // 2. Upstream 402 / 429 quota exhaustion -> 502 + upstream_quota
      __resetKeyPoolsForTests();
      __resetRateLimiterForTests();
      await setManagedKeys('openai', ['sk-openai-empty-402']);
      await setFallbackChain('openai', []);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":{"message":"insufficient_quota"}}', { status: 402 }))
      );
      const quotaErrRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(quotaErrRes.status).toBe(502);
      expect(quotaErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_quota');
      expect((await quotaErrRes.json()).error.category).toBe('upstream_quota');

      // 3. Upstream 404 model not found passthrough -> 404 + matching header & JSON error.category
      __resetKeyPoolsForTests();
      __resetRateLimiterForTests();
      await setManagedKeys('openai', ['sk-openai-ok']);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":{"message":"model_not_found","category":"relay_unavailable"}}', { status: 404 }))
      );
      const notFoundRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6-nonexistent', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');
      expect(await notFoundRes.json()).toMatchObject({
        error: { message: 'model_not_found', category: 'upstream_invalid_request' },
      });

      // 4. Upstream 503 outage -> 503 + relay_unavailable (eligible for Teacher CPA direct escape hatch!)
      __resetKeyPoolsForTests();
      __resetRateLimiterForTests();
      await setManagedKeys('openai', ['sk-openai-503']);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":{"message":"service unavailable"}}', { status: 503 }))
      );
      const outageRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json', 'X-Request-ID': 'tid-outage-503' },
          body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(outageRes.status).toBe(503);
      expect(outageRes.headers.get('X-Request-ID')).toBe('tid-outage-503');
      expect(outageRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('relay_unavailable');
      const outageBody = await outageRes.json();
      expect(outageBody.error.code).toBe(503);
      expect(outageBody.error.category).toBe('relay_unavailable');

      // 5. Zero-key provider (unconfigured channel) -> 503 + relay_unavailable (avoids CF Edge 502 rewrite)
      __resetKeyPoolsForTests();
      __resetRateLimiterForTests();
      await setManagedKeys('openai', []);
      await setFallbackChain('openai', []);
      const zeroKeyRes = await chatPOST(
        new NextRequest('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer relay-cat-key', 'Content-Type': 'application/json', 'X-Request-ID': 'tid-zerokey-503' },
          body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
        })
      );
      expect(zeroKeyRes.status).toBe(503);
      expect(zeroKeyRes.headers.get('X-Request-ID')).toBe('tid-zerokey-503');
      expect(zeroKeyRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('relay_unavailable');
      const zeroKeyBody = await zeroKeyRes.json();
      expect(zeroKeyBody.error.code).toBe(503);
      expect(zeroKeyBody.error.category).toBe('relay_unavailable');
    });

    it('P1-2 normalizes upstream non-2xx JSON and non-JSON error bodies across /v1/chat/completions, /v1/responses, and /v1/messages so header === error.category', async () => {
      vi.stubEnv('RELAY_API_KEY', 'relay-norm-key');
      vi.stubEnv('OPENAI_KEYS', 'sk-openai-norm');
      vi.stubEnv('CLAUDE_KEYS', 'sk-claude-norm');
      vi.stubEnv('RELAY_DAILY_LIMIT', '0');
      vi.stubEnv('RELAY_MONTHLY_LIMIT', '0');

      const { POST: chatPOST } = await import('@/app/v1/chat/completions/route');
      const { POST: responsesPOST } = await import('@/app/v1/responses/route');
      const { POST: messagesPOST } = await import('@/app/v1/messages/route');

      // Direct unit check on non-standard JSON `{ detail: ... }`
      const detailNorm = normalizeUpstreamErrorResponse(422, JSON.stringify({ detail: 'bad parameter' }));
      expect(detailNorm.category).toBe('upstream_invalid_request');
      expect(JSON.parse(detailNorm.body)).toMatchObject({
        error: { message: 'bad parameter', code: 422, category: 'upstream_invalid_request' },
      });

      const routes: Array<{
        name: string;
        url: string;
        post: (req: NextRequest) => Promise<Response>;
        authHeader: Record<string, string>;
        validBody: Record<string, unknown>;
      }> = [
        {
          name: 'chat',
          url: 'http://localhost/v1/chat/completions',
          post: chatPOST,
          authHeader: { Authorization: 'Bearer relay-norm-key' },
          validBody: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] },
        },
        {
          name: 'responses',
          url: 'http://localhost/v1/responses',
          post: responsesPOST,
          authHeader: { Authorization: 'Bearer relay-norm-key' },
          validBody: { model: 'gpt-6-luna', input: 'hi' },
        },
        {
          name: 'messages',
          url: 'http://localhost/v1/messages',
          post: messagesPOST,
          authHeader: { 'x-api-key': 'relay-norm-key' },
          validBody: { model: 'claude-sonnet-5-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        },
      ];

      for (const r of routes) {
        // Case A: Upstream JSON error object without category (or with spoofed category) -> injects/overwrites error.category
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            new Response(
              JSON.stringify({
                error: { type: 'invalid_request_error', message: `${r.name} bad arg`, category: 'relay_unavailable' },
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            )
          )
        );
        const jsonErrRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-400json` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(jsonErrRes.status).toBe(400);
        expect(jsonErrRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-400json`);
        expect(jsonErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');
        const jsonErrBody = await jsonErrRes.json();
        expect(jsonErrBody.error.category).toBe(jsonErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER));
        expect(jsonErrBody.error.message).toBe(`${r.name} bad arg`);

        // Case B: Upstream plain-text / non-JSON 422 -> wrapped into unified JSON envelope with matching header & category
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            new Response(`plain text error for ${r.name}`, {
              status: 422,
              headers: { 'Content-Type': 'text/plain' },
            })
          )
        );
        const textErrRes = await r.post(
          new NextRequest(r.url, {
            method: 'POST',
            headers: { ...r.authHeader, 'Content-Type': 'application/json', 'X-Request-ID': `tid-${r.name}-422text` },
            body: JSON.stringify(r.validBody),
          })
        );
        expect(textErrRes.status).toBe(422);
        expect(textErrRes.headers.get('Content-Type')).toBe('application/json');
        expect(textErrRes.headers.get('X-Request-ID')).toBe(`tid-${r.name}-422text`);
        expect(textErrRes.headers.get(RELAY_ERROR_CATEGORY_HEADER)).toBe('upstream_invalid_request');
        const textErrBody = await textErrRes.json();
        expect(textErrBody.error.category).toBe('upstream_invalid_request');
        expect(textErrBody.error.message).toContain(`plain text error for ${r.name}`);
      }
    });
  });
});
