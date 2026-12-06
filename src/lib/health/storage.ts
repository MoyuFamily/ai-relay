// ============================================================
// AI Relay — Provider Health Probe Storage
// ============================================================

import { withTimeout } from '@/lib/utils/timeout';
import { getKV as getSharedKV } from '@/lib/admin/admin-config';

export type ProviderHealthStatus = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface ProviderHealthRecord {
  id: string;
  name: string;
  status: ProviderHealthStatus;
  responseTimeMs: number | null;
  statusCode?: number | null;
  consecutiveFailures: number;
  lastCheckedAt: string;
  error?: string;
}

export interface ProviderHealthHistoryRecord extends ProviderHealthRecord {
  checkedAt: string;
}

export interface ProbeResultInput {
  providerId: string;
  providerName: string;
  ok: boolean;
  statusCode?: number | null;
  responseTimeMs?: number | null;
  checkedAt?: string;
  error?: string;
  skipped?: boolean;
}

interface CacheEntry<T> { data: T; expiresAt: number }

const CACHE_TTL_MS = 60_000;
const HISTORY_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_HISTORY_LIMIT = 336;
// Share health cache across Next.js / OpenNext route bundles via globalThis
// so /api/cron/probe invalidates /api/admin/provider-health immediately.
const cache: Map<string, CacheEntry<unknown>> = ((globalThis as any).__aiRelayHealthCache ??= new Map<string, CacheEntry<unknown>>());

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (entry && Date.now() < entry.expiresAt) return entry.data as T;
  if (entry) cache.delete(key);
  return null;
}

function setCached(key: string, data: unknown): void {
  cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function clearHealthCache(): void {
  cache.clear();
}

export const healthKeys = {
  last: (provider: string) => `relay:health:last:${provider}`,
  log: (provider: string, ts: string) => `relay:health:log:${provider}:${ts}`,
  consecutive: (provider: string) => `relay:health:consecutive:${provider}`,
};

async function getKV() {
  return getSharedKV();
}

function parseRecord(raw: unknown): ProviderHealthRecord | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as ProviderHealthRecord; } catch { return null; }
  }
  if (typeof raw === 'object') return raw as ProviderHealthRecord;
  return null;
}

function statusFor(input: ProbeResultInput, previous: ProviderHealthRecord | null): { status: ProviderHealthStatus; failures: number } {
  if (input.skipped) return { status: 'unknown', failures: 0 };
  const statusCode = input.statusCode ?? 0;
  if (input.ok) {
    if ((input.responseTimeMs ?? 0) > 5000 || statusCode === 429) {
      return { status: 'degraded', failures: 0 };
    }
    return { status: 'healthy', failures: 0 };
  }

  if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
    return { status: 'degraded', failures: previous?.consecutiveFailures ?? 0 };
  }

  const failures = (previous?.consecutiveFailures ?? 0) + 1;
  return { status: failures >= 2 ? 'down' : 'degraded', failures };
}

export async function recordHealthProbeResult(input: ProbeResultInput): Promise<ProviderHealthRecord> {
  const kv = await getKV();
  const checkedAt = input.checkedAt || new Date().toISOString();
  const previous = kv ? parseRecord(await withTimeout(kv.get(healthKeys.last(input.providerId)), 1000, null, 'health:last')) : null;
  const nextState = statusFor(input, previous);
  const record: ProviderHealthRecord = {
    id: input.providerId,
    name: input.providerName,
    status: nextState.status,
    responseTimeMs: input.responseTimeMs ?? null,
    statusCode: input.statusCode ?? null,
    consecutiveFailures: nextState.failures,
    lastCheckedAt: checkedAt,
    ...(input.error ? { error: input.error } : {}),
  };

  if (kv) {
    const logKey = healthKeys.log(input.providerId, checkedAt);
    await withTimeout(Promise.all([
      kv.set(healthKeys.last(input.providerId), record),
      kv.set(logKey, { ...record, checkedAt }, { ex: HISTORY_TTL_SECONDS }),
    ]), 2000, null, 'health:write');
  }
  clearHealthCache();
  return record;
}

export async function getProviderHealthSnapshot(
  providerIds: string[] = [],
  options: { forceRefresh?: boolean; historyLimit?: number } = {}
): Promise<{ timestamp: string; providers: Array<ProviderHealthRecord & { history: ProviderHealthHistoryRecord[] }> }> {
  const historyLimit = Math.max(1, Math.min(DEFAULT_HISTORY_LIMIT, options.historyLimit ?? DEFAULT_HISTORY_LIMIT));
  const cacheKey = `snapshot:${historyLimit}:${providerIds.join(',')}`;
  if (!options.forceRefresh) {
    const cached = getCached<{ timestamp: string; providers: Array<ProviderHealthRecord & { history: ProviderHealthHistoryRecord[] }> }>(cacheKey);
    if (cached) return cached;
  }

  const kv = await getKV();
  if (!kv) return { timestamp: new Date().toISOString(), providers: [] };

  const ids = providerIds.length > 0 ? providerIds : [];
  if (ids.length === 0) {
    const empty = { timestamp: new Date().toISOString(), providers: [] };
    setCached(cacheKey, empty);
    return empty;
  }

  // Batch all `last` status keys in a single mget and run history scans in parallel
  const lastKeys = ids.map((id) => healthKeys.last(id));
  const [rawLastValues, rawScans] = await Promise.all([
    typeof kv.mget === 'function'
      ? withTimeout(kv.mget(lastKeys), 1500, [] as unknown[], 'health:snapshot:last:mget')
      : Promise.all(lastKeys.map((k) => withTimeout(kv.get(k), 1000, null, 'health:snapshot:last'))),
    Promise.all(
      ids.map((id) =>
        withTimeout(
          kv.scan(0, { match: `relay:health:log:${id}:*`, count: 200 }),
          1000,
          [0, []] as [number, string[]],
          'health:snapshot:scan'
        )
      )
    ),
  ]);

  // Flatten top-N history keys per provider into one batched mget
  const perProviderKeySlices: string[][] = [];
  const allHistoryKeys: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const rawScan = rawScans[i];
    const scanKeys = Array.isArray(rawScan?.[1]) ? (rawScan[1] as string[]) : [];
    const sliced = scanKeys.sort().reverse().slice(0, historyLimit);
    perProviderKeySlices.push(sliced);
    for (const k of sliced) allHistoryKeys.push(k);
  }

  const allHistoryValues =
    allHistoryKeys.length > 0
      ? await withTimeout(kv.mget(allHistoryKeys), 1500, [] as unknown[], 'health:snapshot:mget')
      : [];

  const providers: Array<ProviderHealthRecord & { history: ProviderHealthHistoryRecord[] }> = [];
  let offset = 0;
  for (let i = 0; i < ids.length; i++) {
    const keySlice = perProviderKeySlices[i];
    const sliceValues = allHistoryValues.slice(offset, offset + keySlice.length);
    offset += keySlice.length;

    const last = parseRecord(rawLastValues[i]);
    if (!last) continue;

    const history = sliceValues
      .map((v: unknown) => parseRecord(v) as ProviderHealthHistoryRecord | null)
      .filter((v: ProviderHealthHistoryRecord | null): v is ProviderHealthHistoryRecord => Boolean(v));
    providers.push({ ...last, history });
  }

  const result = { timestamp: new Date().toISOString(), providers };
  setCached(cacheKey, result);
  return result;
}

export const __healthStoreForTests = {
  clearCache(): void {
    clearHealthCache();
  },
};
