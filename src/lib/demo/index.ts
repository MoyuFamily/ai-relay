// ============================================================
// AI Relay — Built-In Read-Only Live Demo Sandbox (/demo & /api/demo/*)
// ============================================================
// Pure mock read-only data: zero storage I/O, zero access to real keys or env,
// zero outbound upstream calls. Always safe to expose alongside a private /admin:
//   - GET /api/demo/* serves realistic, dynamically timestamped sample data.
//   - All write methods (POST/PUT/PATCH/DELETE), /v1/*, and /api/cron/*
//     are rejected with HTTP 403 (`demo_read_only`).
//   - Production auth (`src/lib/admin/auth.ts`) remains untouched.

import { PROVIDERS } from '@/lib/providers/registry';

export const DEMO_READ_ONLY_ERROR = {
  error: {
    message:
      'Read-only demo mode: write operations and live relay requests are disabled. Deploy your own free instance in 30 seconds to make changes.',
    type: 'demo_read_only',
    code: 403,
  },
} as const;

interface DemoKeyEntry {
  hash: string;
  masked: string;
  source: 'managed';
  label?: string;
  enabled?: boolean;
  weight?: number;
  expiresAt?: string;
  status?: 'active' | 'exhausted' | 'invalid';
  statusReason?: string;
}

const DEMO_CUSTOM_PROVIDER = {
  name: 'demo_relay_backup',
  displayName: 'Promo Relay (NewAPI · T1)',
  baseUrl: 'https://relay.example.com/v1',
  modelPrefixes: ['gpt-', 'claude-', 'gemini-'],
  headerFormat: 'openai' as const,
  isCustom: true,
  enabled: true,
  tier: 1 as const,
  weight: 2,
  priceMultiplier: 0.25,
  modelMapping: {
    'claude-sonnet-5-5': 'claude-sonnet-5-5-202610',
  },
  models: [
    {
      id: 'gpt-6-luna',
      displayName: 'GPT-6 Luna (Promo Relay)',
      contextWindow: 1000000,
      maxOutput: 128000,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    },
    {
      id: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5 (Promo Relay)',
      contextWindow: 1000000,
      maxOutput: 128000,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    },
  ],
};

const DEMO_PROVIDER_TIERS: Record<string, { tier: 1 | 2 | 3; weight: number; priceMultiplier?: number }> = {
  demo_relay_backup: { tier: 1, weight: 2, priceMultiplier: 0.25 },
  deepseek: { tier: 1, weight: 1, priceMultiplier: 0.3 },
  openrouter: { tier: 2, weight: 1, priceMultiplier: 1.0 },
  openai: { tier: 3, weight: 1, priceMultiplier: 1.0 },
  anthropic: { tier: 3, weight: 1, priceMultiplier: 1.0 },
  google: { tier: 2, weight: 1, priceMultiplier: 1.0 },
};

const DEMO_KEYS_BY_PROVIDER: Record<string, DemoKeyEntry[]> = {
  openai: [
    { hash: 'oa9f2a1c0e8b', masked: 'sk-d***a1c0', source: 'managed', label: 'Official Primary', enabled: true, weight: 2, status: 'active' },
    { hash: 'oa4d7e3b9f12', masked: 'sk-d***3b9f', source: 'managed', label: 'Team Org #2', enabled: true, weight: 1, status: 'active' },
    { hash: 'oa8c1b5d2e44', masked: 'sk-d***5d2e', source: 'managed', label: 'Backup Key', enabled: true, weight: 1, status: 'active' },
  ],
  anthropic: [
    { hash: 'an7b3c9d1e05', masked: 'sk-a***9d1e', source: 'managed', label: 'Claude Pro Official', enabled: true, weight: 2, status: 'active' },
    { hash: 'an2e8f4a6b91', masked: 'sk-a***4a6b', source: 'managed', label: 'Fallback Key', enabled: true, weight: 1, status: 'active' },
  ],
  google: [
    { hash: 'gg5c1a8d4f20', masked: 'AIza***8d4f', source: 'managed', label: 'AI Studio #1', enabled: true, weight: 1, status: 'active' },
    { hash: 'gg9e2b7c3a11', masked: 'AIza***7c3a', source: 'managed', label: 'AI Studio #2', enabled: true, weight: 1, status: 'active' },
  ],
  deepseek: [
    { hash: 'ds3f6e1b8c72', masked: 'sk-d***1b8c', source: 'managed', label: 'DeepSeek Main', enabled: true, weight: 2, status: 'active' },
    { hash: 'ds8a4d2c9e15', masked: 'sk-d***2c9e', source: 'managed', label: 'DeepSeek Pool #2', enabled: true, weight: 1, status: 'active' },
  ],
  openrouter: [
    { hash: 'or1d5c8f3b60', masked: 'sk-o***8f3b', source: 'managed', label: 'OpenRouter Unified', enabled: true, weight: 1, status: 'active' },
  ],
  demo_relay_backup: [
    { hash: 'bk6a2e9c4d88', masked: 'sk-r***9c4d', source: 'managed', label: 'NewAPI Promo #1', enabled: true, weight: 2, expiresAt: '2027-06-30T23:59:59.000Z', status: 'active' },
    { hash: 'bk9c3f1a7e20', masked: 'sk-r***7e20', source: 'managed', label: 'Trial Key (Depleted)', enabled: true, weight: 1, status: 'exhausted', statusReason: 'HTTP 402 insufficient_quota — auto-quarantined & failed over' },
  ],
};

const DEMO_FALLBACKS: Record<string, string[]> = {
  anthropic: ['openrouter:anthropic/claude-sonnet-5-5', 'demo_relay_backup:claude-sonnet-5-5'],
  openai: ['openrouter:openai/gpt-6-luna', 'demo_relay_backup:gpt-6-luna'],
  google: ['openrouter:google/gemini-4-argon'],
  deepseek: ['openrouter:deepseek/deepseek-flash'],
  openrouter: ['demo_relay_backup'],
  demo_relay_backup: [],
};

const DEMO_LATENCY_MS: Record<string, number> = {
  openai: 412,
  anthropic: 538,
  google: 345,
  deepseek: 618,
  openrouter: 724,
  demo_relay_backup: 486,
};

const ACTIVE_DEMO_PROVIDER_IDS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'openrouter',
  'demo_relay_backup',
] as const;

function getDemoProviderCatalog() {
  return {
    openai: PROVIDERS.openai,
    anthropic: PROVIDERS.anthropic,
    google: PROVIDERS.google,
    deepseek: PROVIDERS.deepseek,
    openrouter: PROVIDERS.openrouter,
    demo_relay_backup: DEMO_CUSTOM_PROVIDER,
  };
}

function isoDateOffset(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function enumerateDates(from: string, to: string, maxDays = 90): string[] {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [isoDateOffset(0)];
  }
  const dates: string[] = [];
  const cur = new Date(start);
  while (cur <= end && dates.length < maxDays) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

function buildDemoUsageTrend(granularity: 'day' | 'week' | 'month', range: string) {
  const count =
    granularity === 'day'
      ? range === '30d'
        ? 30
        : 7
      : granularity === 'week'
        ? range === '12w'
          ? 12
          : 4
        : range === '12m'
          ? 12
          : 6;

  const multiplier = granularity === 'day' ? 1 : granularity === 'week' ? 7 : 28;
  const providerWeights: Record<string, number> = {
    anthropic: 0.36,
    openai: 0.28,
    deepseek: 0.16,
    google: 0.12,
    openrouter: 0.08,
  };

  const labels: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    if (granularity === 'day') {
      labels.push(isoDateOffset(i));
    } else if (granularity === 'week') {
      labels.push(isoDateOffset(i * 7));
    } else {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - i);
      labels.push(d.toISOString().slice(0, 7));
    }
  }

  const global = labels.map((date, idx) => {
    // Deterministic realistic wave pattern
    const wave = 0.78 + ((idx * 17 + 5) % 11) * 0.045;
    const requests = Math.round(620 * multiplier * wave);
    const promptTokens = Math.round(requests * 1840);
    const completionTokens = Math.round(requests * 620);
    return {
      date,
      requests,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  });

  const providers = Object.entries(providerWeights).map(([provider, weight]) => ({
    provider,
    data: global.map((point) => {
      const requests = Math.round(point.requests * weight);
      const promptTokens = Math.round(point.promptTokens * weight);
      const completionTokens = Math.round(point.completionTokens * weight);
      return {
        date: point.date,
        requests,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    }),
  }));

  return {
    range,
    granularity,
    sampling: { sampleRate: 1, estimated: false },
    global,
    providers,
  };
}

function buildDemoUsageReport(from: string, to: string) {
  const dates = enumerateDates(from, to);
  const reports = dates.map((date, idx) => {
    const wave = 0.8 + ((idx * 13 + 3) % 9) * 0.05;
    const anthropicReq = Math.round(230 * wave);
    const openaiReq = Math.round(185 * wave);
    const deepseekReq = Math.round(110 * wave);
    const googleReq = Math.round(78 * wave);
    const openrouterReq = Math.round(45 * wave);
    const totalRequests = anthropicReq + openaiReq + deepseekReq + googleReq + openrouterReq;
    const mk = (req: number, pPerReq: number, cPerReq: number) => ({
      requests: req,
      promptTokens: req * pPerReq,
      completionTokens: req * cPerReq,
      tokens: req * (pPerReq + cPerReq),
    });
    const byProvider = {
      anthropic: mk(anthropicReq, 2150, 680),
      openai: mk(openaiReq, 1780, 590),
      deepseek: mk(deepseekReq, 1620, 740),
      google: mk(googleReq, 1490, 480),
      openrouter: mk(openrouterReq, 1700, 560),
    };
    const promptTokens = Object.values(byProvider).reduce((s, v) => s + v.promptTokens, 0);
    const completionTokens = Object.values(byProvider).reduce((s, v) => s + v.completionTokens, 0);
    return {
      date,
      summary: {
        totalRequests,
        totalTokens: promptTokens + completionTokens,
        promptTokens,
        completionTokens,
        errorRate: 0.008,
        p95LatencyMs: 840,
      },
      byProvider,
      topModels: [
        { model: 'claude-sonnet-5-5', count: anthropicReq },
        { model: 'gpt-6-luna', count: openaiReq },
        { model: 'deepseek-v4-pro', count: deepseekReq },
        { model: 'gemini-4-argon', count: googleReq },
      ],
    };
  });

  const trend = reports.map((r) => ({
    date: r.date,
    requests: r.summary.totalRequests,
    tokens: r.summary.totalTokens,
    promptTokens: r.summary.promptTokens,
    completionTokens: r.summary.completionTokens,
  }));

  return {
    range: { from, to },
    reports,
    trend,
  };
}

function buildDemoAdminOverview() {
  const catalog = getDemoProviderCatalog();
  const providers = Object.entries(catalog).map(([id, cfg]) => {
    const keys = DEMO_KEYS_BY_PROVIDER[id] || [];
    const tierInfo = DEMO_PROVIDER_TIERS[id] || { tier: 2 as const, weight: 1 };
    const isDegraded = id === 'deepseek';
    const healthyKeyCount = keys.filter((k) => (k.status || 'active') === 'active' && k.enabled !== false).length;
    const availableKeys = isDegraded ? Math.max(1, healthyKeyCount - 1) : healthyKeyCount;
    return {
      name: cfg.displayName,
      id,
      keyCount: keys.length,
      availableKeys,
      configured: keys.length > 0,
      isCustom: 'isCustom' in cfg ? Boolean(cfg.isCustom) : false,
      enabled: true,
      tier: tierInfo.tier,
      weight: tierInfo.weight,
      priceMultiplier: tierInfo.priceMultiplier,
      modelMapping: 'modelMapping' in cfg ? cfg.modelMapping : undefined,
      modelPrefixes: cfg.modelPrefixes,
      models: cfg.models || [],
      envKeyField: 'envKeyField' in cfg ? cfg.envKeyField : undefined,
      baseUrl: cfg.baseUrl,
      headerFormat: cfg.headerFormat,
      errors: isDegraded ? { '429': 3 } : {},
      keyErrors: isDegraded
        ? [
            {
              keyHash: keys[1]?.hash || 'ds8a4d2c9e15',
              errors: {
                '429': { count: 3, reason: 'Upstream rate limit (auto-cooled down & rotated)' },
              },
            },
          ]
        : [],
    };
  });

  const now = Date.now();
  return {
    status: 'ok',
    demoMode: true,
    timestamp: new Date(now).toISOString(),
    providers,
    failoverStats: {
      today: { failoverSaved: 19, estimatedSavedUsd: 4.82 },
      total: { failoverSaved: 428, estimatedSavedUsd: 112.6 },
      recentEvents: [
        {
          ts: new Date(now - 6 * 60_000).toISOString(),
          model: 'claude-sonnet-5-5',
          fromProvider: 'demo_relay_backup',
          toProvider: 'anthropic',
          reason: 'HTTP 402 insufficient_quota — auto-quarantined & failed over to Tier 3',
        },
        {
          ts: new Date(now - 14 * 60_000).toISOString(),
          model: 'deepseek-v4-pro',
          fromProvider: 'deepseek',
          toProvider: 'openrouter',
          reason: '429 rate limit cooldown (30s) — seamlessly rescued by Tier 2',
        },
        {
          ts: new Date(now - 52 * 60_000).toISOString(),
          model: 'gpt-6-luna',
          fromProvider: 'demo_relay_backup',
          toProvider: 'openai',
          reason: 'Upstream 502 transient error — automatic failover',
        },
      ],
    },
    usage: {
      requests: 1284,
      tokens: 3_162_480,
      promptTokens: 2_348_120,
      completionTokens: 814_360,
      providers: {
        anthropic: { requests: 462, tokens: 1_240_500, promptTokens: 938_200, completionTokens: 302_300 },
        openai: { requests: 368, tokens: 892_400, promptTokens: 658_900, completionTokens: 233_500 },
        deepseek: { requests: 204, tokens: 498_200, promptTokens: 356_100, completionTokens: 142_100 },
        google: { requests: 152, tokens: 326_880, promptTokens: 245_320, completionTokens: 81_560 },
        openrouter: { requests: 98, tokens: 204_500, promptTokens: 149_600, completionTokens: 54_900 },
      },
      sampling: { sampleRate: 1, estimated: false },
    },
    quota: {
      daily: { used: 1284, limit: 10000 },
      monthly: { used: 28460, limit: 200000 },
      allowed: true,
      isOverride: true,
    },
    config: {
      dailyLimit: null,
      monthlyLimit: null,
      customDailyLimit: 10000,
      customMonthlyLimit: 200000,
      apiKeyMinLength: 20,
    },
  };
}

function buildDemoProviderHealth(historyLimit = 20) {
  const catalog = getDemoProviderCatalog();
  const now = Date.now();
  const pointsCount = Math.min(24, Math.max(5, historyLimit));

  const providers = Object.entries(catalog).map(([id, cfg]) => {
    const keys = DEMO_KEYS_BY_PROVIDER[id] || [];
    const baseMs = DEMO_LATENCY_MS[id] || 480;
    const isDegraded = id === 'deepseek';
    const history = Array.from({ length: pointsCount }, (_, idx) => {
      const offsetMin = (pointsCount - 1 - idx) * 15;
      const jitter = ((idx * 29 + id.length * 13) % 90) - 35;
      const hit429 = isDegraded && idx === pointsCount - 3;
      return {
        timestamp: new Date(now - offsetMin * 60_000).toISOString(),
        status: hit429 ? 'degraded' : 'healthy',
        responseTimeMs: Math.max(120, baseMs + jitter + (hit429 ? 420 : 0)),
        statusCode: hit429 ? 429 : 200,
      };
    });

    return {
      id,
      name: cfg.displayName,
      status: isDegraded ? 'degraded' : 'healthy',
      legacyStatus: isDegraded ? 'degraded' : 'available',
      keyCount: keys.length,
      availableKeys: isDegraded ? Math.max(1, keys.length - 1) : keys.length,
      errors: isDegraded ? { '429': 3 } : {},
      keyErrors: [],
      rateLimiter: {
        circuit: { state: 'closed', consecutiveFailures: 0, cooldownRemainingMs: 0 },
        tokenBucket: { tokens: 58, capacity: 60 },
      },
      responseTimeMs: baseMs,
      statusCode: 200,
      consecutiveFailures: 0,
      lastCheckedAt: new Date(now - 90_000).toISOString(),
      history,
    };
  });

  return {
    status: 'ok',
    timestamp: new Date(now).toISOString(),
    providers,
  };
}

function buildDemoRouting() {
  const catalog = getDemoProviderCatalog();
  const now = Date.now();
  const activeProviders = ACTIVE_DEMO_PROVIDER_IDS.map((id) => {
    const cfg = catalog[id];
    const keys = DEMO_KEYS_BY_PROVIDER[id] || [];
    const isDegraded = id === 'deepseek';
    return {
      provider: id,
      displayName: cfg.displayName,
      status: isDegraded ? 'degraded' : 'healthy',
      avgLatencyMs: DEMO_LATENCY_MS[id] || 480,
      successRate: isDegraded ? 0.964 : 0.996,
      consecutiveFailures: 0,
      lastFailureAt: isDegraded ? now - 14 * 60_000 : 0,
      lastSuccessAt: now - 12_000,
      availableKeys: isDegraded ? Math.max(1, keys.length - 1) : keys.length,
      totalKeys: keys.length,
    };
  });

  return {
    config: {
      enabled: false,
      strategy: 'latency',
      costWeights: [
        { provider: 'deepseek', costPerMillionTokens: 0.8, weight: 0.2 },
        { provider: 'google', costPerMillionTokens: 1.2, weight: 0.3 },
        { provider: 'openai', costPerMillionTokens: 2.5, weight: 0.5 },
        { provider: 'anthropic', costPerMillionTokens: 4.0, weight: 0.8 },
      ],
      maxLatencyMs: 5000,
      failureThreshold: 3,
      recoverySeconds: 60,
      stickySession: true,
      providerTimeoutMs: {},
      maxRetries: 3,
      preferredProviderTolerancePercent: 20,
      updatedAt: now - 3_600_000,
    },
    status: {
      strategy: 'latency',
      activeProviders,
      recentSwitches: [
        {
          from: 'deepseek',
          to: 'openrouter',
          reason: '429 rate limit cooldown — automatic fallback',
          timestamp: now - 14 * 60_000,
        },
        {
          from: 'anthropic',
          to: 'demo_relay_backup',
          reason: 'Upstream 502 transient error — failover recovered',
          timestamp: now - 78 * 60_000,
        },
      ],
    },
  };
}

function buildDemoPriorityRules() {
  const nowIso = new Date(Date.now() - 86_400_000).toISOString();
  return {
    rules: [
      {
        id: 'rule_claude_primary',
        name: 'Claude Code Primary + OpenRouter Fallback',
        enabled: true,
        modelPattern: 'claude-*',
        providerOrder: ['anthropic', 'openrouter', 'demo_relay_backup'],
        description: 'Route Anthropic Messages requests to primary pool with automatic failover.',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'rule_gpt_pool',
        name: 'OpenAI Multi-Key Pool',
        enabled: true,
        modelPattern: 'gpt-*',
        providerOrder: ['openai', 'openrouter', 'demo_relay_backup'],
        description: 'Round-robin across 3 OpenAI keys before falling back to OpenRouter.',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'rule_deepseek_fast',
        name: 'DeepSeek Direct First',
        enabled: true,
        modelPattern: 'deepseek-*',
        providerOrder: ['deepseek', 'openrouter'],
        description: 'Use direct DeepSeek endpoint and fall back on peak-hour 429.',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    conflicts: [],
    limit: 20,
  };
}

function buildDemoSecurity() {
  const catalog = getDemoProviderCatalog();
  const keys: Array<{
    provider: string;
    providerId: string;
    keyHash: string;
    keyIndex: number;
    totalKeys: number;
    status: 'healthy' | 'warning' | 'critical' | 'cooldown';
    totalRequests: number;
    errorCount: number;
    errorRate: number;
    errorsByCode: Record<string, { count: number; reason: string }>;
  }> = [];

  for (const id of ACTIVE_DEMO_PROVIDER_IDS) {
    const list = DEMO_KEYS_BY_PROVIDER[id] || [];
    list.forEach((k, idx) => {
      const isCooling = id === 'deepseek' && idx === 1;
      keys.push({
        provider: catalog[id].displayName,
        providerId: id,
        keyHash: k.hash,
        keyIndex: idx + 1,
        totalKeys: list.length,
        status: isCooling ? 'cooldown' : 'healthy',
        totalRequests: 140 - idx * 22,
        errorCount: isCooling ? 3 : 0,
        errorRate: isCooling ? 2.5 : 0,
        errorsByCode: isCooling
          ? { '429': { count: 3, reason: 'Rate limit exceeded (auto-cooldown active)' } }
          : {},
      });
    });
  }

  return {
    overview: {
      totalKeys: keys.length,
      encryptedKeys: keys.length,
      needsRotation: 0,
      todayRequests: 1284,
      globalErrorRate: 0.2,
    },
    keys,
    timestamp: new Date().toISOString(),
  };
}

function buildDemoRequestLogs(searchParams: URLSearchParams) {
  const now = Date.now();
  const allItems = [
    {
      traceId: 'req_demo_9f41a2',
      timestamp: new Date(now - 35_000).toISOString(),
      apiKeyHash: 'an7b3c9d1e05',
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      status: 'success',
      httpStatus: 200,
      latencyMs: 612,
      promptTokens: 3240,
      completionTokens: 890,
      totalTokens: 4130,
      isStream: true,
    },
    {
      traceId: 'req_demo_8c20b7',
      timestamp: new Date(now - 110_000).toISOString(),
      apiKeyHash: 'oa9f2a1c0e8b',
      model: 'gpt-6-luna',
      provider: 'openai',
      status: 'success',
      httpStatus: 200,
      latencyMs: 384,
      promptTokens: 1420,
      completionTokens: 510,
      totalTokens: 1930,
      isStream: true,
    },
    {
      traceId: 'req_demo_7a19d4',
      timestamp: new Date(now - 240_000).toISOString(),
      apiKeyHash: 'gg5c1a8d4f20',
      model: 'gemini-4-argon',
      provider: 'google',
      status: 'success',
      httpStatus: 200,
      latencyMs: 329,
      promptTokens: 1980,
      completionTokens: 440,
      totalTokens: 2420,
      isStream: true,
    },
    {
      traceId: 'req_demo_6e52c1',
      timestamp: new Date(now - 420_000).toISOString(),
      apiKeyHash: 'ds8a4d2c9e15',
      model: 'deepseek-v4-pro',
      provider: 'deepseek',
      status: 'error',
      httpStatus: 429,
      latencyMs: 215,
      isStream: true,
      errorType: 'rate_limit_error',
      errorMessage: 'Upstream 429 Too Many Requests — key placed on cooldown and retried via fallback.',
    },
    {
      traceId: 'req_demo_6e52c2',
      timestamp: new Date(now - 418_000).toISOString(),
      apiKeyHash: 'or1d5c8f3b60',
      model: 'deepseek/deepseek-flash',
      provider: 'openrouter',
      status: 'success',
      httpStatus: 200,
      latencyMs: 704,
      promptTokens: 2140,
      completionTokens: 690,
      totalTokens: 2830,
      isStream: true,
    },
    {
      traceId: 'req_demo_5b38f0',
      timestamp: new Date(now - 690_000).toISOString(),
      apiKeyHash: 'an2e8f4a6b91',
      model: 'claude-haiku-5-5',
      provider: 'anthropic',
      status: 'success',
      httpStatus: 200,
      latencyMs: 276,
      promptTokens: 890,
      completionTokens: 210,
      totalTokens: 1100,
      isStream: false,
    },
    {
      traceId: 'req_demo_4d11e8',
      timestamp: new Date(now - 960_000).toISOString(),
      apiKeyHash: 'oa4d7e3b9f12',
      model: 'gpt-6.2-sol',
      provider: 'openai',
      status: 'success',
      httpStatus: 200,
      latencyMs: 548,
      promptTokens: 4120,
      completionTokens: 1240,
      totalTokens: 5360,
      isStream: true,
    },
    {
      traceId: 'req_demo_3c09a5',
      timestamp: new Date(now - 1_320_000).toISOString(),
      apiKeyHash: 'bk6a2e9c4d88',
      model: 'claude-sonnet-5-5',
      provider: 'demo_relay_backup',
      status: 'success',
      httpStatus: 200,
      latencyMs: 492,
      promptTokens: 2650,
      completionTokens: 780,
      totalTokens: 3430,
      isStream: true,
    },
  ];

  const provider = searchParams.get('provider') || '';
  const status = searchParams.get('status') || 'all';
  const traceId = searchParams.get('traceId') || '';
  const limit = Math.max(1, Math.min(200, Number(searchParams.get('limit') || 50)));

  const items = allItems
    .filter((item) => (!provider || item.provider === provider))
    .filter((item) => status === 'all' || item.status === status)
    .filter((item) => !traceId || item.traceId.includes(traceId))
    .slice(0, limit);

  return {
    status: 'ok',
    items,
    degraded: false,
    source: 'memory' as const,
    timestamp: new Date(now).toISOString(),
  };
}

function buildDemoModelAliases() {
  const aliases: Record<string, { target: string; source: 'system' | 'user' }> = {
    'gpt-best': { target: 'gpt-6.2-astra', source: 'system' },
    'gpt-latest': { target: 'gpt-6.2-sol', source: 'system' },
    'gpt-fast': { target: 'gpt-6-luna', source: 'system' },
    'claude-best': { target: 'claude-fable-5-2', source: 'system' },
    'claude-opus': { target: 'claude-opus-5-5', source: 'system' },
    'claude-sonnet': { target: 'claude-sonnet-5-5', source: 'system' },
    'claude-fast': { target: 'claude-haiku-5-5', source: 'system' },
    'gemini-best': { target: 'gemini-4-neon', source: 'system' },
    'gemini-latest': { target: 'gemini-4-argon', source: 'system' },
    'gemini-fast': { target: 'gemini-4-hydrogen', source: 'system' },
    'deepseek-fast': { target: 'deepseek-flash', source: 'system' },
    'deepseek-pro': { target: 'deepseek-v4-pro', source: 'system' },
    coding: { target: 'claude-sonnet-5-5', source: 'user' },
    fast: { target: 'gpt-6-luna', source: 'user' },
    cheap: { target: 'deepseek-flash', source: 'user' },
  };
  return {
    aliases,
    hidden: [],
    total: Object.keys(aliases).length,
  };
}

function buildDemoWebhooks() {
  const createdAt = new Date(Date.now() - 7 * 86_400_000).toISOString();
  return {
    success: true,
    settings: {
      webhooks: [
        {
          id: 'wh_demo_feishu_1',
          name: 'Feishu Daily Digest & Alerts',
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo-placeholder-001',
          platform: 'feishu',
          enabled: true,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: 'wh_demo_slack_2',
          name: 'Slack Provider Failover Alert',
          url: 'https://hooks.slack.com/services/T00000/B00000/DEMOPLACEHOLDER',
          platform: 'slack',
          enabled: true,
          createdAt,
          updatedAt: createdAt,
        },
      ],
      alertThresholds: [
        { provider: '*', dailyRequestLimit: 8000, dailyTokenLimit: 20_000_000 },
        { provider: 'anthropic', dailyRequestLimit: 3000 },
      ],
      reportTime: '21:00',
      reportTimezone: 'Asia/Shanghai',
    },
  };
}

function buildDemoRuntimeSettings() {
  return {
    settings: {
      upstreamTimeoutMs: 300000,
      fallbackOnTimeout: true,
      maxConcurrent: 20,
      maxQueue: 100,
      maxRequestBytes: 10 * 1024 * 1024,
      maxInlineImageBytes: 1024 * 1024,
      enableRequestLogs: true,
      requestLogsMaxEntries: 100,
      allowLocalKeySync: true,
      defaultUserAgent: '',
      deployUrl: '',
      extraClientKeys: [],
      cronSecret: '',
      kvUsageSampleRate: 1,
      kvKeyUsageMode: 'sampled',
      kvKeyUsageSampleRate: 0.1,
      kvErrorDetailSampleRate: 0.2,
      streamBytesPerToken: 20,
      keyPoolVersionCheckTtlMs: 30000,
      selfHostedProbeIntervalMinutes: 60,
      apiKeyMinLength: 20,
    },
    defaults: {
      upstreamTimeoutMs: 300000,
      fallbackOnTimeout: false,
      maxConcurrent: 20,
      maxQueue: 100,
      maxRequestBytes: 10 * 1024 * 1024,
      maxInlineImageBytes: 1024 * 1024,
      enableRequestLogs: false,
      requestLogsMaxEntries: 100,
      allowLocalKeySync: true,
      defaultUserAgent: '',
      deployUrl: '',
      hasEnvCronSecret: false,
      kvUsageSampleRate: 1,
      kvKeyUsageMode: 'off',
      kvKeyUsageSampleRate: 0.1,
      kvErrorDetailSampleRate: 0.2,
      streamBytesPerToken: 20,
      keyPoolVersionCheckTtlMs: 30000,
      selfHostedProbeIntervalMinutes: 60,
      apiKeyMinLength: 20,
    },
  };
}

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store, max-age=0',
      'X-AI-Relay-Demo': 'readonly',
    },
  });
}

/**
 * Handles requests to `/api/demo/*`.
 * Maps `/api/demo/...` onto virtual demo endpoints using pure sample data so
 * real `/admin`, `/api/admin/*`, `/v1/*`, and `/api/cron/*` routes stay
 * completely isolated and untouched.
 */
export function handleDemoApiRequest(
  request: Request,
  pathSegments: string[] = []
): Response {
  const url = new URL(request.url);
  const subPath = pathSegments.join('/');
  const mappedPath =
    subPath === ''
      ? '/api/admin'
      : subPath === 'health'
        ? '/health'
        : subPath === 'status'
          ? '/api/status'
          : subPath.startsWith('local/')
            ? `/api/${subPath}`
            : `/api/admin/${subPath}`;

  const mappedUrl = new URL(mappedPath + url.search, url.origin);
  const mappedReq = new Request(mappedUrl.toString(), { method: request.method });
  return handleDemoModeRequest(mappedReq);
}

/**
 * Internal dispatcher for demo endpoints.
 */
export function handleDemoModeRequest(request: Request): Response {

  const url = new URL(request.url);
  const { pathname, searchParams } = url;
  const method = request.method.toUpperCase();

  // Strictly block all live relay traffic & cron triggers in demo mode
  if (pathname.startsWith('/v1/') || pathname === '/v1' || pathname.startsWith('/api/cron/')) {
    return jsonNoStore(DEMO_READ_ONLY_ERROR, 403);
  }

  // Strictly block all write operations on /api/admin/* and /api/local/*
  if (method !== 'GET' && method !== 'HEAD') {
    if (pathname.startsWith('/api/admin') || pathname.startsWith('/api/local')) {
      return jsonNoStore(DEMO_READ_ONLY_ERROR, 403);
    }
  }

  // Health & Public Status
  if (pathname === '/health') {
    return jsonNoStore({
      status: 'healthy',
      demoMode: true,
      timestamp: new Date().toISOString(),
      providers: Object.fromEntries(
        ACTIVE_DEMO_PROVIDER_IDS.map((id) => {
          const total = DEMO_KEYS_BY_PROVIDER[id]?.length || 0;
          const available = id === 'deepseek' ? Math.max(1, total - 1) : total;
          return [id, { available, total }];
        })
      ),
    });
  }

  if (pathname === '/api/status') {
    const catalog = getDemoProviderCatalog();
    return jsonNoStore({
      status: 'ok',
      demoMode: true,
      timestamp: new Date().toISOString(),
      providers: ACTIVE_DEMO_PROVIDER_IDS.map((id) => {
        const total = DEMO_KEYS_BY_PROVIDER[id]?.length || 0;
        const available = id === 'deepseek' ? Math.max(1, total - 1) : total;
        return {
          name: catalog[id].displayName,
          keyCount: total,
          availableKeys: available,
          configured: total > 0,
          circuit: { state: 'closed', consecutiveFailures: 0, cooldownRemainingMs: 0 },
          tokenBucket: { tokens: 58, capacity: 60 },
        };
      }),
      usage: { requests: 1284, tokens: 3_162_480 },
    });
  }

  // Bootstrap status — signals /admin to auto-enter read-only demo without login
  if (pathname === '/api/admin/bootstrap') {
    return jsonNoStore({
      initialized: true,
      canBootstrap: false,
      source: 'demo',
      storageBackend: 'demo',
      demoMode: true,
    });
  }

  // Core Admin overview
  if (pathname === '/api/admin') {
    return jsonNoStore(buildDemoAdminOverview());
  }

  // Setup diagnostics
  if (pathname === '/api/admin/setup') {
    const overview = buildDemoAdminOverview();
    return jsonNoStore({
      status: 'ok',
      demoMode: true,
      timestamp: overview.timestamp,
      isCloudflare: false,
      runtime: 'self-hosted',
      storageBackend: 'demo',
      authSource: 'demo',
      checks: {
        adminKey: true,
        relayKey: true,
        kv: true,
        providerKeys: true,
      },
      providers: overview.providers.map((p) => ({
        id: p.id,
        name: p.name,
        configured: p.configured,
        keyCount: p.keyCount,
        availableKeys: p.availableKeys,
        envKeyField: p.envKeyField,
        models: p.models,
      })),
    });
  }

  // Provider keys: GET /api/admin/providers/:provider/keys
  const keysMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)\/keys$/);
  if (keysMatch) {
    const provider = decodeURIComponent(keysMatch[1]);
    const catalog = getDemoProviderCatalog();
    if (!(provider in catalog)) {
      return jsonNoStore({ error: { message: `Unknown provider: ${provider}`, code: 404 } }, 404);
    }
    const keys = DEMO_KEYS_BY_PROVIDER[provider] || [];
    return jsonNoStore({
      provider,
      source: 'managed',
      count: keys.length,
      keys,
    });
  }

  // Provider fallbacks: GET /api/admin/providers/:provider/fallbacks
  const fbMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)\/fallbacks$/);
  if (fbMatch) {
    const provider = decodeURIComponent(fbMatch[1]);
    const catalog = getDemoProviderCatalog();
    if (!(provider in catalog)) {
      return jsonNoStore({ error: { message: `Unknown provider: ${provider}`, code: 404 } }, 404);
    }
    const chain = DEMO_FALLBACKS[provider] || [];
    const availableModels: Record<string, { id: string; displayName: string }[]> = {};
    for (const [id, cfg] of Object.entries(catalog)) {
      if (id === provider) continue;
      availableModels[id] = (cfg.models || []).map((m) => ({ id: m.id, displayName: m.displayName }));
    }
    return jsonNoStore({
      provider,
      fallbacks: chain,
      staticDefault: null,
      staticDefaults: [],
      isOverride: chain.length > 0,
      availableModels,
    });
  }

  // Provider Balances: GET /api/admin/providers/balance
  if (pathname === '/api/admin/providers/balance') {
    const nowIso = new Date().toISOString();
    const providerFilter = searchParams.get('provider');
    const allBalances = [
      { provider: 'demo_relay_backup', displayName: 'Promo Relay (NewAPI · T1)', status: 'ok', source: 'newapi', currency: 'USD', totalGranted: 50, totalUsed: 11.6, remaining: 38.4, expiresAt: '2027-06-30T23:59:59.000Z', checkedAt: nowIso },
      { provider: 'openrouter', displayName: 'OpenRouter', status: 'ok', source: 'openrouter', currency: 'USD', totalGranted: 25, totalUsed: 6.5, remaining: 18.5, checkedAt: nowIso },
      { provider: 'deepseek', displayName: 'DeepSeek', status: 'ok', source: 'deepseek', currency: 'CNY', remaining: 42.8, checkedAt: nowIso },
      { provider: 'openai', displayName: 'OpenAI', status: 'unsupported', checkedAt: nowIso },
      { provider: 'anthropic', displayName: 'Anthropic', status: 'unsupported', checkedAt: nowIso },
      { provider: 'google', displayName: 'Google Gemini', status: 'unsupported', checkedAt: nowIso },
    ];
    const balances = providerFilter ? allBalances.filter((b) => b.provider === providerFilter) : allBalances;
    return jsonNoStore({
      timestamp: nowIso,
      thresholdUsd: 2,
      balances,
    });
  }

  // Provider Health
  if (pathname === '/api/admin/provider-health') {
    const limit = Number(searchParams.get('historyLimit') || 20);
    return jsonNoStore(buildDemoProviderHealth(Number.isFinite(limit) ? limit : 20));
  }

  // Smart Routing
  if (pathname === '/api/admin/routing') {
    return jsonNoStore(buildDemoRouting());
  }

  // Priority Rules
  if (pathname === '/api/admin/priority-rules') {
    return jsonNoStore(buildDemoPriorityRules());
  }

  // Usage Trend
  if (pathname === '/api/admin/usage-trend') {
    const g = searchParams.get('granularity') || 'day';
    const granularity = g === 'week' || g === 'month' ? g : 'day';
    const defaultRange = granularity === 'day' ? '7d' : granularity === 'week' ? '4w' : '6m';
    const range = searchParams.get('range') || defaultRange;
    return jsonNoStore(buildDemoUsageTrend(granularity, range));
  }

  // Usage Report
  if (pathname === '/api/admin/usage-report') {
    const to = searchParams.get('to') || isoDateOffset(0);
    const from = searchParams.get('from') || isoDateOffset(6);
    return jsonNoStore(buildDemoUsageReport(from, to));
  }

  // Security
  if (pathname === '/api/admin/security') {
    return jsonNoStore(buildDemoSecurity());
  }

  // Model Aliases
  if (pathname === '/api/admin/model-aliases' || pathname === '/api/admin/aliases') {
    return jsonNoStore(buildDemoModelAliases());
  }

  if (pathname === '/api/admin/model-aliases/export' || pathname === '/api/admin/aliases/export') {
    const csv = 'alias,target\ncoding,claude-sonnet-5-5\nfast,gpt-6-luna\ncheap,deepseek-flash\n';
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="ai-relay-demo-aliases.csv"',
        'Cache-Control': 'no-store, max-age=0',
        'X-AI-Relay-Demo': 'readonly',
      },
    });
  }

  // Request Logs
  if (pathname === '/api/admin/request-logs') {
    return jsonNoStore(buildDemoRequestLogs(searchParams));
  }

  // Runtime Settings
  if (pathname === '/api/admin/settings') {
    return jsonNoStore(buildDemoRuntimeSettings());
  }

  // Webhooks
  if (pathname === '/api/admin/webhooks') {
    return jsonNoStore(buildDemoWebhooks());
  }

  // Backup (sanitized sample export)
  if (pathname === '/api/admin/backup') {
    return jsonNoStore({
      version: '3.1',
      demoMode: true,
      exportedAt: new Date().toISOString(),
      providers: Object.keys(DEMO_KEYS_BY_PROVIDER),
      fallbacks: DEMO_FALLBACKS,
      modelAliases: {
        aliases: { coding: 'claude-sonnet-5-5', fast: 'gpt-6-luna', cheap: 'deepseek-flash' },
        hidden: [],
      },
      priorityRules: buildDemoPriorityRules().rules,
    });
  }

  if (pathname === '/api/admin/backup/stats') {
    const to = searchParams.get('endDate') || isoDateOffset(0);
    const from = searchParams.get('startDate') || isoDateOffset(6);
    return jsonNoStore({
      version: '3.1',
      demoMode: true,
      exportedAt: new Date().toISOString(),
      ...buildDemoUsageReport(from, to),
    });
  }

  // CcSwitch export
  if (pathname === '/api/admin/cc-switch/export') {
    return jsonNoStore({
      demoMode: true,
      mode: searchParams.get('mode') || 'relay',
      deepLink: 'ccswitch://v1/import?resource=provider&name=AI-Relay-Demo&endpoint=https%3A%2F%2Fyour-relay.example.com',
      providers: [],
    });
  }

  // Local Devices (for /admin/local-relay)
  if (pathname === '/api/local/devices') {
    const now = Date.now();
    return jsonNoStore({
      demoMode: true,
      devices: [
        {
          id: 'dev_demo_mbp',
          name: 'MacBook-Pro (Claude Code)',
          platform: 'darwin',
          status: 'online',
          last_heartbeat: now - 18_000,
        },
        {
          id: 'dev_demo_linux',
          name: 'Dev-Workstation (Codex)',
          platform: 'linux',
          status: 'online',
          last_heartbeat: now - 42_000,
        },
      ],
    });
  }

  // Fallback for any other unmatched route
  return jsonNoStore(DEMO_READ_ONLY_ERROR, 403);
}
