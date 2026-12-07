// ============================================================
// AI API Relay — Unified Provider Balance Prober
// ============================================================
// Automatically probes remaining balance across:
//   1. OpenRouter (`/api/v1/auth/key`)
//   2. DeepSeek (`/user/balance`)
//   3. SiliconFlow (`/v1/user/info`)
//   4. NewAPI / OneAPI / VoAPI / OpenAI-compatible billing
//      (`/v1/dashboard/billing/subscription` + `/usage`)
// Gracefully degrades to `status: 'unsupported'` for upstreams
// without a public billing API. Caches results for 10 minutes
// on `globalThis` so route bundles share state.

import type { ProviderConfig } from '../providers/types';
import { getAllProviders } from '../providers';
import { getKeyPool, isKeyMetaEligible } from '../relay/key-pool';
import { getKeyMetaMap } from '../admin/admin-config';
import { sendLowBalanceAlert } from '../webhooks';

export type BalanceSource = 'newapi' | 'openrouter' | 'deepseek' | 'siliconflow';

export interface ProviderBalanceResult {
  provider: string;
  displayName: string;
  status: 'ok' | 'unsupported' | 'error' | 'no_keys';
  source?: BalanceSource;
  currency?: 'USD' | 'CNY';
  totalGranted?: number;
  totalUsed?: number;
  remaining?: number;
  unlimited?: boolean;
  expiresAt?: string;
  checkedAt: string;
  error?: string;
}

const BALANCE_CACHE_TTL_MS = 10 * 60_000; // 10 minutes
const BALANCE_FETCH_TIMEOUT_MS = 5_000;

interface CachedBalanceEntry {
  result: ProviderBalanceResult;
  expiresAt: number;
}

const balanceCache: Map<string, CachedBalanceEntry> = ((globalThis as any).__aiRelayBalanceCache ??=
  new Map<string, CachedBalanceEntry>());

export function clearBalanceCache(providerName?: string): void {
  if (providerName) {
    balanceCache.delete(providerName);
  } else {
    balanceCache.clear();
  }
}

export function getLowBalanceThresholdUsd(): number {
  const raw = process.env.RELAY_LOW_BALANCE_THRESHOLD_USD;
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function fetchJsonSafe(
  url: string,
  apiKey: string,
  timeoutMs = BALANCE_FETCH_TIMEOUT_MS
): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }
  if (!contentType.includes('application/json') && !contentType.includes('text/plain')) {
    // Reject HTML SPA fallback pages cleanly
    const text = await res.text().catch(() => '');
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: res.status, data: null };
    }
  }
  try {
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: res.status, data: null };
  }
}

function getOriginAndBase(baseUrl: string): { origin: string; normalizedBase: string } | null {
  try {
    const u = new URL(baseUrl.trim());
    return {
      origin: u.origin,
      normalizedBase: baseUrl.trim().replace(/\/+$/, ''),
    };
  } catch {
    return null;
  }
}

function formatDateYMD(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Probe balance for a single provider using a concrete API key.
 * Pure protocol helper usable both from Next.js Admin API and standalone CLI.
 */
export async function probeProviderBalanceWithKey(
  provider: Pick<ProviderConfig, 'name' | 'displayName' | 'baseUrl' | 'headerFormat'>,
  apiKey: string
): Promise<ProviderBalanceResult> {
  const checkedAt = new Date().toISOString();
  const baseLower = provider.baseUrl.trim().toLowerCase();
  const parsed = getOriginAndBase(provider.baseUrl);
  if (!parsed) {
    return {
      provider: provider.name,
      displayName: provider.displayName,
      status: 'unsupported',
      checkedAt,
      error: 'Invalid baseUrl',
    };
  }

  try {
    // 1. OpenRouter (`/api/v1/auth/key`)
    if (baseLower.includes('openrouter.ai')) {
      const res = await fetchJsonSafe('https://openrouter.ai/api/v1/auth/key', apiKey);
      if (res.ok && res.data && typeof res.data.data === 'object') {
        const d = res.data.data;
        const limit = typeof d.limit === 'number' ? d.limit : undefined;
        const usage = typeof d.usage === 'number' ? d.usage : 0;
        const remaining =
          typeof d.limit_remaining === 'number'
            ? d.limit_remaining
            : limit !== undefined
              ? Math.max(0, limit - usage)
              : undefined;
        return {
          provider: provider.name,
          displayName: provider.displayName,
          status: 'ok',
          source: 'openrouter',
          currency: 'USD',
          totalGranted: limit,
          totalUsed: Number(usage.toFixed(4)),
          remaining: remaining !== undefined ? Number(remaining.toFixed(4)) : undefined,
          unlimited: limit === undefined || limit === null,
          checkedAt,
        };
      }
      return {
        provider: provider.name,
        displayName: provider.displayName,
        status: res.status === 401 ? 'error' : 'unsupported',
        source: 'openrouter',
        checkedAt,
        error: res.status === 401 ? 'Unauthorized (HTTP 401)' : `HTTP ${res.status}`,
      };
    }

    // 2. DeepSeek official (`/user/balance`)
    if (baseLower.includes('api.deepseek.com')) {
      const res = await fetchJsonSafe('https://api.deepseek.com/user/balance', apiKey);
      if (res.ok && res.data && Array.isArray(res.data.balance_infos) && res.data.balance_infos.length > 0) {
        const info = res.data.balance_infos[0];
        const remaining = Number(info.total_balance ?? 0);
        const currency = info.currency === 'CNY' ? 'CNY' : 'USD';
        return {
          provider: provider.name,
          displayName: provider.displayName,
          status: 'ok',
          source: 'deepseek',
          currency,
          remaining: Number.isFinite(remaining) ? Number(remaining.toFixed(4)) : 0,
          checkedAt,
        };
      }
      return {
        provider: provider.name,
        displayName: provider.displayName,
        status: 'unsupported',
        source: 'deepseek',
        checkedAt,
      };
    }

    // 3. SiliconFlow (`/v1/user/info`)
    if (baseLower.includes('siliconflow.')) {
      const res = await fetchJsonSafe(`${parsed.origin}/v1/user/info`, apiKey);
      if (res.ok && res.data && res.data.data) {
        const bal = Number(res.data.data.totalBalance ?? res.data.data.balance ?? NaN);
        if (Number.isFinite(bal)) {
          return {
            provider: provider.name,
            displayName: provider.displayName,
            status: 'ok',
            source: 'siliconflow',
            currency: 'CNY',
            remaining: Number(bal.toFixed(4)),
            checkedAt,
          };
        }
      }
      return {
        provider: provider.name,
        displayName: provider.displayName,
        status: 'unsupported',
        source: 'siliconflow',
        checkedAt,
      };
    }

    // 4. Skip official hosts known not to expose key-level billing endpoints
    if (
      baseLower.includes('api.openai.com') ||
      baseLower.includes('api.anthropic.com') ||
      baseLower.includes('generativelanguage.googleapis.com') ||
      baseLower.includes('api.groq.com') ||
      baseLower.includes('127.0.0.1') ||
      baseLower.includes('localhost')
    ) {
      return {
        provider: provider.name,
        displayName: provider.displayName,
        status: 'unsupported',
        checkedAt,
      };
    }

    // 5. NewAPI / OneAPI / VoAPI billing endpoints
    const subCandidates = [
      `${parsed.origin}/v1/dashboard/billing/subscription`,
      `${parsed.origin}/dashboard/billing/subscription`,
    ];

    let subRes: { ok: boolean; status: number; data: any } | null = null;
    let usedV1Prefix = true;
    for (let i = 0; i < subCandidates.length; i++) {
      const attempt = await fetchJsonSafe(subCandidates[i], apiKey);
      if (attempt.ok && attempt.data && typeof attempt.data === 'object') {
        const d = attempt.data;
        if (
          typeof d.hard_limit_usd === 'number' ||
          typeof d.system_hard_limit_usd === 'number' ||
          typeof d.soft_limit_usd === 'number'
        ) {
          subRes = attempt;
          usedV1Prefix = i === 0;
          break;
        }
      }
    }

    if (!subRes) {
      return {
        provider: provider.name,
        displayName: provider.displayName,
        status: 'unsupported',
        checkedAt,
      };
    }

    const sub = subRes.data;
    const hardLimit = Number(sub.hard_limit_usd ?? sub.system_hard_limit_usd ?? sub.soft_limit_usd ?? 0);
    const unlimited = hardLimit >= 100_000_000;
    const expiresAt =
      typeof sub.access_until === 'number' && sub.access_until > 0
        ? new Date(sub.access_until * 1000).toISOString()
        : undefined;

    // Fetch total usage over the last 99 days (NewAPI/OneAPI standard query)
    const now = new Date();
    const start = new Date(now.getTime() - 99 * 24 * 60 * 60 * 1000);
    const usagePrefix = usedV1Prefix ? '/v1/dashboard/billing/usage' : '/dashboard/billing/usage';
    const usageUrl = `${parsed.origin}${usagePrefix}?start_date=${formatDateYMD(start)}&end_date=${formatDateYMD(now)}`;
    const usageRes = await fetchJsonSafe(usageUrl, apiKey);

    let totalUsed: number | undefined;
    if (usageRes.ok && usageRes.data && typeof usageRes.data.total_usage === 'number') {
      // OpenAI/OneAPI/NewAPI returns `total_usage` in cents
      totalUsed = Number((usageRes.data.total_usage / 100).toFixed(4));
    }

    const remaining = unlimited
      ? undefined
      : totalUsed !== undefined
        ? Number(Math.max(0, hardLimit - totalUsed).toFixed(4))
        : Number(hardLimit.toFixed(4));

    return {
      provider: provider.name,
      displayName: provider.displayName,
      status: 'ok',
      source: 'newapi',
      currency: 'USD',
      totalGranted: unlimited ? undefined : Number(hardLimit.toFixed(4)),
      totalUsed,
      remaining,
      unlimited,
      ...(expiresAt ? { expiresAt } : {}),
      checkedAt,
    };
  } catch (err) {
    return {
      provider: provider.name,
      displayName: provider.displayName,
      status: 'error',
      checkedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe balance for a configured provider (with 10-minute cache on `globalThis`).
 */
export async function probeProviderBalance(
  provider: ProviderConfig,
  options?: { forceRefresh?: boolean }
): Promise<ProviderBalanceResult> {
  const now = Date.now();
  if (!options?.forceRefresh) {
    const cached = balanceCache.get(provider.name);
    if (cached && now < cached.expiresAt) {
      return cached.result;
    }
  }

  const [pool, metaMap] = await Promise.all([
    getKeyPool(provider, options?.forceRefresh),
    getKeyMetaMap(provider.name, options?.forceRefresh).catch(() => ({} as Record<string, any>)),
  ]);

  const activeKey = pool.keys.find((k) => isKeyMetaEligible(metaMap[k.hash], now)) ?? pool.keys[0];
  if (!activeKey) {
    const result: ProviderBalanceResult = {
      provider: provider.name,
      displayName: provider.displayName,
      status: 'no_keys',
      checkedAt: new Date().toISOString(),
    };
    balanceCache.set(provider.name, { result, expiresAt: now + BALANCE_CACHE_TTL_MS });
    return result;
  }

  const result = await probeProviderBalanceWithKey(provider, activeKey.key);
  balanceCache.set(provider.name, { result, expiresAt: now + BALANCE_CACHE_TTL_MS });
  return result;
}

/**
 * Probe all configured providers in parallel and optionally fire low-balance
 * webhook alerts when a provider's USD remaining balance drops below threshold.
 */
export async function probeAllProviderBalances(options?: {
  providerName?: string;
  forceRefresh?: boolean;
  alertThresholdUsd?: number;
}): Promise<{
  timestamp: string;
  thresholdUsd: number;
  balances: ProviderBalanceResult[];
}> {
  const allProviders = await getAllProviders(options?.forceRefresh);
  const targets = options?.providerName
    ? allProviders[options.providerName]
      ? [allProviders[options.providerName]]
      : []
    : Object.values(allProviders).filter((p) => p.enabled !== false);

  const balances = await Promise.all(
    targets.map((provider) =>
      probeProviderBalance(provider, { forceRefresh: options?.forceRefresh })
    )
  );

  const thresholdUsd =
    options?.alertThresholdUsd !== undefined
      ? options.alertThresholdUsd
      : getLowBalanceThresholdUsd();

  if (thresholdUsd > 0) {
    await Promise.allSettled(
      balances
        .filter(
          (b) =>
            b.status === 'ok' &&
            !b.unlimited &&
            b.currency !== 'CNY' &&
            typeof b.remaining === 'number' &&
            b.remaining < thresholdUsd
        )
        .map((b) =>
          sendLowBalanceAlert({
            provider: b.provider,
            remainingUsd: b.remaining!,
            thresholdUsd,
          })
        )
    );
  }

  return {
    timestamp: new Date().toISOString(),
    thresholdUsd,
    balances,
  };
}
