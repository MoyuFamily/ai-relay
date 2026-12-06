// ============================================================
// AI API Relay — Smart Route Engine
// ============================================================
// Core routing engine with:
// - In-memory route table (refreshed every 5 min from KV)
// - Auto-failover: 3 consecutive failures → switch provider
// - Auto-recovery: provider recovers → switch back
// - Integrates with existing circuit breaker + rate limiter

import type {
  RoutingConfig,
  RoutingDecision,
  RoutingStatus,
  ProviderHealthInfo,
  ProviderHealthStatus,
  LatencyStats,
} from './types';
import { getKV } from './kv-client';
import { getLatencyStats, getProviderMetrics, recordLatency } from './latency-tracker';
import { routeByStrategy } from './strategy';
import { getAllProviders, providerSupportsModel } from '../providers';
import { getKeyPoolStats } from '../relay/key-pool';
import { isCloudflareSync } from '../cf-env';

// ---------------------------------------------------------------------------
// In-memory route table + health tracking (shared on globalThis across route bundles)
// ---------------------------------------------------------------------------

const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_SWITCH_LOG = 50;

interface SharedRouteEngineState {
  cachedConfig: RoutingConfig | null;
  lastConfigFetch: number;
  inflightConfig: Promise<RoutingConfig> | null;
  failureCounters: Map<string, number>;
  lastFailureAt: Map<string, number>;
  lastSuccessAt: Map<string, number>;
  recentSwitches: Array<{
    from: string;
    to: string;
    reason: string;
    timestamp: number;
  }>;
  lastProbeAt: Map<string, number>;
  totalRequests: number;
  routingSince: number;
}

const routeState: SharedRouteEngineState = ((globalThis as any).__aiRelayRouteEngineState ??= {
  cachedConfig: null,
  lastConfigFetch: 0,
  inflightConfig: null,
  failureCounters: new Map<string, number>(),
  lastFailureAt: new Map<string, number>(),
  lastSuccessAt: new Map<string, number>(),
  recentSwitches: [],
  lastProbeAt: new Map<string, number>(),
  totalRequests: 0,
  routingSince: Date.now(),
});

const failureCounters = routeState.failureCounters;
const lastFailureAt = routeState.lastFailureAt;
const lastSuccessAt = routeState.lastSuccessAt;
const recentSwitches = routeState.recentSwitches;
const lastProbeAt = routeState.lastProbeAt;

// ---------------------------------------------------------------------------
// Config management
// ---------------------------------------------------------------------------

/**
 * Load routing config from KV with in-memory cache + singleflight deduplication.
 */
export async function getRoutingConfig(): Promise<RoutingConfig> {
  const now = Date.now();
  if (routeState.cachedConfig && now - routeState.lastConfigFetch < CONFIG_CACHE_TTL_MS) {
    return routeState.cachedConfig;
  }
  const allowSingleflight = !isCloudflareSync();
  if (allowSingleflight && routeState.inflightConfig) {
    return routeState.inflightConfig;
  }

  const loadPromise = (async (): Promise<RoutingConfig> => {
    try {
      const kv = await getKV();
      if (kv) {
        const stored = (await kv.get('relay:route:config')) as RoutingConfig | null;
        if (stored && typeof stored === 'object') {
          routeState.cachedConfig = { ...getDefaultConfig(), ...stored };
          routeState.lastConfigFetch = Date.now();
          return routeState.cachedConfig;
        }
      }
    } catch {
      // Fall through to default
    }

    routeState.cachedConfig = getDefaultConfig();
    routeState.lastConfigFetch = Date.now();
    return routeState.cachedConfig;
  })();

  if (allowSingleflight) {
    routeState.inflightConfig = loadPromise;
  }
  try {
    return await loadPromise;
  } finally {
    if (allowSingleflight && routeState.inflightConfig === loadPromise) {
      routeState.inflightConfig = null;
    }
  }
}

/**
 * Smart routing is considered configured only after the routing config has
 * been explicitly saved. The default config has updatedAt = 0 and should not
 * add KV latency reads to the main request path.
 */
export async function isSmartRoutingConfigured(): Promise<boolean> {
  const config = await getRoutingConfig();
  return config.enabled && config.updatedAt > 0;
}

/**
 * Save routing config to KV and update cache.
 */
export async function saveRoutingConfig(config: Partial<RoutingConfig>): Promise<RoutingConfig> {
  const current = await getRoutingConfig();
  const updated: RoutingConfig = {
    ...current,
    ...config,
    updatedAt: Date.now(),
  };

  try {
    const kv = await getKV();
    if (kv) {
      await kv.set('relay:route:config', updated);
    }
  } catch {
    // Best effort
  }

  routeState.cachedConfig = updated;
  routeState.lastConfigFetch = Date.now();
  return updated;
}

function getDefaultConfig(): RoutingConfig {
  return {
    enabled: false,
    strategy: 'latency',
    costWeights: [],
    maxLatencyMs: 2000,
    failureThreshold: 3,
    recoverySeconds: 30,
    stickySession: false,
    providerTimeoutMs: {},
    maxRetries: 3,
    preferredProviderTolerancePercent: 20,
    updatedAt: 0,
  };
}

// ---------------------------------------------------------------------------
// Health tracking
// ---------------------------------------------------------------------------

/**
 * Record a request result for a provider.
 * Updates failure counters and triggers failover if threshold exceeded.
 */
export function recordProviderResult(
  provider: string,
  success: boolean,
  latencyMs: number,
  statusCode?: number
): void {
  // Record latency
  recordLatency(provider, latencyMs, success, statusCode);

  routeState.totalRequests++;

  if (success) {
    failureCounters.set(provider, 0);
    lastSuccessAt.set(provider, Date.now());
  } else {
    const failures = (failureCounters.get(provider) || 0) + 1;
    failureCounters.set(provider, failures);
    lastFailureAt.set(provider, Date.now());
  }
}

async function getProviderHealthWithStats(
  provider: string,
  displayName?: string
): Promise<{ health: ProviderHealthInfo; stats: LatencyStats }> {
  const { stats: latencyStats, successRate } = await getProviderMetrics(provider);
  const failures = failureCounters.get(provider) || 0;

  let status: ProviderHealthStatus = 'unknown';
  if (latencyStats.sampleCount > 0) {
    if (successRate >= 0.95) status = 'healthy';
    else if (successRate >= 0.8) status = 'degraded';
    else status = 'down';
  }

  return {
    health: {
      provider,
      displayName: displayName || provider,
      status,
      avgLatencyMs: latencyStats.avgLatencyMs,
      successRate,
      consecutiveFailures: failures,
      lastFailureAt: lastFailureAt.get(provider) || 0,
      lastSuccessAt: lastSuccessAt.get(provider) || 0,
      availableKeys: 0, // Filled by caller from key pool stats
      totalKeys: 0,
    },
    stats: latencyStats,
  };
}

/**
 * Get health info for a provider.
 */
export async function getProviderHealth(provider: string, displayName?: string): Promise<ProviderHealthInfo> {
  const { health } = await getProviderHealthWithStats(provider, displayName);
  return health;
}

/**
 * Check if a provider should be auto-failed-over.
 */
export function shouldFailover(provider: string, config?: RoutingConfig): boolean {
  const threshold = config?.failureThreshold || 3;
  const failures = failureCounters.get(provider) || 0;
  return failures >= threshold;
}

/**
 * Check if a provider has recovered (stable for recoverySeconds).
 */
export function hasRecovered(provider: string, config?: RoutingConfig): boolean {
  const recoveryMs = (config?.recoverySeconds || 30) * 1000;
  const lastSuccess = lastSuccessAt.get(provider) || 0;
  const lastFailure = lastFailureAt.get(provider) || 0;

  // Recovered when there's been a success after the last failure AND
  // at least recoveryMs has elapsed since that last failure.
  return lastSuccess > lastFailure && (Date.now() - lastFailure) >= recoveryMs;
}

// ---------------------------------------------------------------------------
// Main routing entry point
// ---------------------------------------------------------------------------

/**
 * Smart route a request to the best provider.
 * This is the main entry point called from the relay.
 *
 * @param requestedProvider  The provider originally resolved from the model name
 * @param requestedModel     The alias-resolved model being requested. Used to
 *                           restrict the candidate pool to providers that
 *                           actually serve this model — smart routing must never
 *                           switch a claude-* request onto a gpt-only provider.
 * @param providerHealthMap  Optional pre-built health map (for efficiency). When
 *                           supplied, the caller is responsible for having
 *                           already filtered it to model-compatible providers.
 * @returns Routing decision
 */
export async function smartRoute(
  requestedProvider: string,
  requestedModel: string,
  providerHealthMap?: Map<string, ProviderHealthInfo>
): Promise<RoutingDecision> {
  const config = await getRoutingConfig();

  const latencyMap = new Map<string, LatencyStats>();

  if (!providerHealthMap) {
    providerHealthMap = new Map();
    const allProviders = await getAllProviders();
    const poolStats = getKeyPoolStats() as Record<string, { total: number; available: number }>;

    const lowerModel = requestedModel.toLowerCase();
    const healthPromises = Object.entries(allProviders).map(async ([name, p]) => {
      // Only consider providers that can actually serve the requested model.
      // The originally-resolved provider is always included so the request has
      // a valid home even if matching is stricter than resolveProvider's.
      if (name !== requestedProvider && !providerSupportsModel(p, lowerModel)) {
        return null;
      }
      const { health, stats: latencyStats } = await getProviderHealthWithStats(name, p.displayName);
      const stats = poolStats[name];
      if (stats) {
        health.availableKeys = stats.available;
        health.totalKeys = stats.total;
      }
      return [name, health, latencyStats] as const;
    });

    const healthEntries = (await Promise.all(healthPromises)).filter(
      (entry): entry is readonly [string, ProviderHealthInfo, LatencyStats] => entry !== null
    );
    for (const [name, health, latencyStats] of healthEntries) {
      providerHealthMap.set(name, health);
      latencyMap.set(name, latencyStats);
    }
  } else {
    // Caller provided a pre-built health map — fetch latency stats in parallel
    const names = Array.from(providerHealthMap.keys());
    const statsList = await Promise.all(names.map((name) => getLatencyStats(name)));
    for (let i = 0; i < names.length; i++) {
      latencyMap.set(names[i], statsList[i]);
    }
  }

  // If recovery condition is met, clear the failure counter so the provider becomes eligible again.
  if (hasRecovered(requestedProvider, config)) {
    failureCounters.set(requestedProvider, 0);
  }

  if (shouldFailover(requestedProvider, config)) {
    // Recovery probe: periodically route one request to the failed provider
    // to give it a chance to prove it has recovered.
    const recoveryMs = (config.recoverySeconds || 30) * 1000;
    const lastProbe = lastProbeAt.get(requestedProvider) || 0;
    if (Date.now() - lastProbe >= recoveryMs) {
      lastProbeAt.set(requestedProvider, Date.now());
      return {
        provider: requestedProvider,
        reason: 'Recovery probe',
        score: 0,
        fallbackChain: [],
      };
    }

    const decision = await routeByStrategy(config, providerHealthMap, undefined, latencyMap);
    if (decision.provider !== requestedProvider) {
      logSwitch(requestedProvider, decision.provider, `Auto-failover: ${failureCounters.get(requestedProvider)} consecutive failures`);
      return decision;
    }
  }

  const decision = await routeByStrategy(config, providerHealthMap, requestedProvider, latencyMap);

  if (decision.provider !== requestedProvider) {
    logSwitch(requestedProvider, decision.provider, decision.reason);
  }

  return decision;
}

/**
 * Get current routing status for the admin dashboard.
 */
export async function getRoutingStatus(
  providerNames: string[],
  displayNames?: Record<string, string>
): Promise<RoutingStatus> {
  const config = await getRoutingConfig();
  const poolStats = getKeyPoolStats() as Record<string, { total: number; available: number }>;

  const activeProviders = await Promise.all(
    providerNames.map(async (name) => {
      const health = await getProviderHealth(name, displayNames?.[name]);
      const stats = poolStats[name];
      if (stats) {
        health.availableKeys = stats.available;
        health.totalKeys = stats.total;
      }
      return health;
    })
  );

  return {
    strategy: config.strategy,
    activeProviders,
    recentSwitches: [...recentSwitches].reverse(),
    totalRequests: routeState.totalRequests,
    routingSince: routeState.routingSince,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function logSwitch(from: string, to: string, reason: string): void {
  recentSwitches.push({ from, to, reason, timestamp: Date.now() });
  while (recentSwitches.length > MAX_SWITCH_LOG) {
    recentSwitches.shift();
  }
}

/**
 * Reset failure counter for a provider (e.g., after manual intervention).
 */
export function resetProviderFailures(provider: string): void {
  failureCounters.set(provider, 0);
}
