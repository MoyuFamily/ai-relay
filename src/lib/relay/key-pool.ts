// ============================================================
// AI API Relay — Key Pool Management & Rotation
// ============================================================

import type { ApiKey, KeyPool, ProviderConfig, ProviderKeyMeta } from '../providers/types';
import { getCachedRuntimeSettingsSync } from '../admin/runtime-settings';
import { getKeyMetaMap, setKeyMeta } from '../admin/admin-config';
import { getDefaultConfigStore } from '../config-store';
import { isCloudflareSync, runAfterResponse } from '../cf-env';
import { sendKeyHealthAlert } from '../webhooks';

interface SharedKeyPoolState {
  keyPools: Map<string, KeyPool>;
  cooldowns: Map<string, number>;
  consecutive429s: Map<string, number>;
  keyMetaMaps: Map<string, Record<string, ProviderKeyMeta>>;
  keyMetaLoadedAt: Map<string, number>;
  lastManagedVersionCheck: Map<string, number>;
  knownManagedVersions: Map<string, number>;
  inflightInit: Map<string, Promise<KeyPool>>;
  inflightVersionCheck: Set<string>;
}

const sharedState: SharedKeyPoolState = ((globalThis as any).__aiRelayKeyPoolState ??= {
  keyPools: new Map<string, KeyPool>(),
  cooldowns: new Map<string, number>(),
  consecutive429s: new Map<string, number>(),
  keyMetaMaps: new Map<string, Record<string, ProviderKeyMeta>>(),
  keyMetaLoadedAt: new Map<string, number>(),
  lastManagedVersionCheck: new Map<string, number>(),
  knownManagedVersions: new Map<string, number>(),
  inflightInit: new Map<string, Promise<KeyPool>>(),
  inflightVersionCheck: new Set<string>(),
});
sharedState.consecutive429s ??= new Map<string, number>();
sharedState.keyMetaMaps ??= new Map<string, Record<string, ProviderKeyMeta>>();
sharedState.keyMetaLoadedAt ??= new Map<string, number>();
sharedState.inflightInit ??= new Map<string, Promise<KeyPool>>();
sharedState.inflightVersionCheck ??= new Set<string>();

/** In-memory key pools (shared across route bundles in the same runtime isolate/process) */
const keyPools = sharedState.keyPools;

/** Cooldown tracking: key hash → expiry timestamp */
const cooldowns = sharedState.cooldowns;
const consecutive429s = sharedState.consecutive429s;
const keyMetaMaps = sharedState.keyMetaMaps;
const keyMetaLoadedAt = sharedState.keyMetaLoadedAt;

const COOLDOWN_MS = 60_000; // Default 60s cooldown after 5xx/403
const EXPONENTIAL_429_COOLDOWNS_MS = [30_000, 120_000, 600_000] as const; // 30s -> 2m -> 10m
const KEY_META_TTL_MS = 30_000;

/** Version check interval for managed keys. Full key lists are fetched only when the version changes. */
const DEFAULT_KEY_VERSION_CHECK_TTL_MS = 30_000;
const lastManagedVersionCheck = sharedState.lastManagedVersionCheck;
const knownManagedVersions = sharedState.knownManagedVersions;

function keyVersionCheckTtlMs(): number {
  const configured = getCachedRuntimeSettingsSync().keyPoolVersionCheckTtlMs;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1_000) {
    return Math.floor(configured);
  }
  const raw = Number(process.env.RELAY_KEY_POOL_VERSION_CHECK_TTL_MS || DEFAULT_KEY_VERSION_CHECK_TTL_MS);
  if (!Number.isFinite(raw) || raw < 1_000) return DEFAULT_KEY_VERSION_CHECK_TTL_MS;
  return raw;
}

/**
 * Hash a key to a 16-char hex identifier (for KV storage / logging).
 * Uses dual FNV-1a (two 32-bit hashes with different offsets) for 64-bit output.
 * Synchronous and Edge Runtime compatible — no Node.js crypto dependency.
 */
export function hashKey(key: string): string {
  // FNV-1a with standard offset
  let h1 = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h1 ^= key.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  // FNV-1a with alternate offset for second 32 bits
  let h2 = 0x050c5d1f;
  for (let i = 0; i < key.length; i++) {
    h2 ^= key.charCodeAt(i);
    h2 = Math.imul(h2, 0x01000193);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
}

/**
 * Parse comma-separated API keys from environment variable.
 */
function parseKeys(envValue: string | undefined, provider: string): ApiKey[] {
  if (!envValue) return [];
  return envValue
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0)
    .map((key) => ({
      key,
      hash: hashKey(key),
      provider,
    }));
}

/**
 * Try to load managed keys from admin KV config.
 * Returns null if KV is not configured or no managed keys exist.
 * Returns undefined if an error / network exception occurs.
 */
async function loadManagedKeys(providerName: string, forceRefresh = false): Promise<ApiKey[] | null | undefined> {
  try {
    const store = getDefaultConfigStore();
    const managed = await store.getProviderKeys(providerName, forceRefresh, { throwOnError: true });
    if (managed === undefined) return undefined;
    if (managed !== null) {
      return managed.map((key) => ({
        key,
        hash: hashKey(key),
        provider: providerName,
      }));
    }
    return null;
  } catch {
    return undefined;
  }
}

async function loadManagedKeysVersion(providerName: string, forceRefresh = false): Promise<number | undefined> {
  try {
    const store = getDefaultConfigStore();
    const version = store.getProviderKeysVersion
      ? await store.getProviderKeysVersion(providerName, { forceRefresh, throwOnError: true })
      : await store.getConfigVersion();
    if (version === undefined) return undefined;
    return version;
  } catch {
    return undefined;
  }
}

/**
 * Initialize or refresh key pools from environment variables.
 */
function initKeyPool(config: ProviderConfig): KeyPool {
  const keys = parseKeys(process.env[config.envKeyField], config.name);
  const pool: KeyPool = {
    provider: config.name,
    keys,
    counter: 0,
  };
  keyPools.set(config.name, pool);
  return pool;
}

async function refreshKeyPoolVersionInBackground(config: ProviderConfig): Promise<void> {
  if (sharedState.inflightVersionCheck.has(config.name)) return;
  sharedState.inflightVersionCheck.add(config.name);
  try {
    const remoteVersion = await loadManagedKeysVersion(config.name, true);
    if (remoteVersion !== undefined) {
      const knownVersion = knownManagedVersions.get(config.name) || 0;
      if (remoteVersion > knownVersion) {
        const managed = await loadManagedKeys(config.name, true);
        if (managed !== undefined) {
          // Re-read current pool and re-check version so we never mutate an orphaned pool
          // or regress a newer version set by updateMemoryKeyPool/getKeyPool(forceRefresh).
          const latestKnown = knownManagedVersions.get(config.name) || 0;
          if (remoteVersion >= latestKnown) {
            const currentPool = keyPools.get(config.name);
            const nextKeys = managed ?? parseKeys(process.env[config.envKeyField], config.name);
            if (currentPool) {
              currentPool.keys = nextKeys;
            } else {
              keyPools.set(config.name, { provider: config.name, keys: nextKeys, counter: 0 });
            }
            knownManagedVersions.set(config.name, remoteVersion);
            lastManagedVersionCheck.set(config.name, Date.now());
          }
        }
      } else {
        lastManagedVersionCheck.set(config.name, Date.now());
      }
    }
  } catch {
    // Keep current state on error and retry later
  } finally {
    sharedState.inflightVersionCheck.delete(config.name);
  }
}

/**
 * Get the key pool for a provider, initializing if needed.
 * Checks KV for managed keys first; falls back to env vars.
 * Uses stale-while-revalidate for periodic version checks and singleflight
 * deduplication on cold starts (off Cloudflare to respect workerd IoContext isolation).
 */
export async function getKeyPool(config: ProviderConfig, forceRefresh = false): Promise<KeyPool> {
  const existing = keyPools.get(config.name);
  if (existing && !forceRefresh) {
    const lastCheck = lastManagedVersionCheck.get(config.name) || 0;
    if (Date.now() - lastCheck > keyVersionCheckTtlMs()) {
      // Stale-while-revalidate: serve existing pool immediately and refresh in background.
      runAfterResponse(() => refreshKeyPoolVersionInBackground(config));
    }
    return existing;
  }

  // Singleflight deduplication on Node/Vercel (disabled on CF Workers to respect IoContext)
  const allowSingleflight = !forceRefresh && !isCloudflareSync();
  if (allowSingleflight) {
    const pending = sharedState.inflightInit.get(config.name);
    if (pending) return pending;
  }

  const initPromise = (async (): Promise<KeyPool> => {
    try {
      const [managed, version] = await Promise.all([
        loadManagedKeys(config.name, forceRefresh),
        loadManagedKeysVersion(config.name, forceRefresh),
      ]);
      if (managed !== undefined && version !== undefined) {
        if (managed) {
          const pool: KeyPool = { provider: config.name, keys: managed, counter: 0 };
          keyPools.set(config.name, pool);
          knownManagedVersions.set(config.name, version);
          lastManagedVersionCheck.set(config.name, Date.now());
          return pool;
        }
        const pool = initKeyPool(config);
        knownManagedVersions.set(config.name, version);
        lastManagedVersionCheck.set(config.name, Date.now());
        return pool;
      }
    } catch {
      // fall through to fallback
    }

    // Fallback to env keys or existing pool if it's already there
    if (existing) return existing;
    const pool = initKeyPool(config);
    lastManagedVersionCheck.set(config.name, Date.now());
    return pool;
  })();

  if (allowSingleflight) {
    sharedState.inflightInit.set(config.name, initPromise);
  }
  try {
    return await initPromise;
  } finally {
    if (allowSingleflight && sharedState.inflightInit.get(config.name) === initPromise) {
      sharedState.inflightInit.delete(config.name);
    }
  }
}

async function ensureKeyMetaLoaded(providerName: string, forceRefresh = false): Promise<Record<string, ProviderKeyMeta>> {
  const cached = keyMetaMaps.get(providerName);
  const loadedAt = keyMetaLoadedAt.get(providerName) || 0;
  if (!forceRefresh && cached && Date.now() - loadedAt < KEY_META_TTL_MS) {
    return cached;
  }
  try {
    const meta = await getKeyMetaMap(providerName, forceRefresh);
    keyMetaMaps.set(providerName, meta);
    keyMetaLoadedAt.set(providerName, Date.now());
    return meta;
  } catch {
    return cached ?? {};
  }
}

export function isKeyMetaEligible(meta: ProviderKeyMeta | undefined, now = Date.now()): boolean {
  if (!meta) return true;
  if (meta.enabled === false) return false;
  if (meta.status === 'exhausted' || meta.status === 'invalid') return false;
  if (meta.expiresAt) {
    const exp = Date.parse(meta.expiresAt);
    if (!Number.isNaN(exp) && exp <= now) return false;
  }
  return true;
}

/**
 * Parse HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 * Returns null if header is absent or unparseable.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, now = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(3_600_000, Math.max(5_000, Math.round(secs * 1000)));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - now;
    if (delta > 0) {
      return Math.min(3_600_000, Math.max(5_000, delta));
    }
  }
  return null;
}

function pickEarliestCooldownKey(eligibleKeys: ApiKey[]): ApiKey {
  let earliest = eligibleKeys[0];
  let earliestTime = cooldowns.get(earliest.hash) ?? Infinity;
  for (let i = 1; i < eligibleKeys.length; i++) {
    const key = eligibleKeys[i];
    const cd = cooldowns.get(key.hash) ?? Infinity;
    if (cd < earliestTime) {
      earliest = key;
      earliestTime = cd;
    }
  }
  return earliest;
}

/**
 * Select the next available key using the provider's configured `keyStrategy`
 * (`'round-robin'` weighted rotation by default, or `'fill-first'` strict list
 * order), with metadata filtering (enabled, status, expiry) and cooldown skip.
 * In `'fill-first'` mode, per-key `weight` is ignored and traffic returns to an
 * earlier eligible key once its cooldown expires.
 * Returns null if no eligible keys remain.
 */
export async function selectKey(config: ProviderConfig): Promise<ApiKey | null> {
  const [pool, metaMap] = await Promise.all([
    getKeyPool(config),
    ensureKeyMetaLoaded(config.name),
  ]);
  if (pool.keys.length === 0) return null;

  const now = Date.now();
  const eligibleKeys = pool.keys.filter((k) => isKeyMetaEligible(metaMap[k.hash], now));
  if (eligibleKeys.length === 0) return null;

  if (config.keyStrategy === 'fill-first') {
    for (const candidate of eligibleKeys) {
      const cooldownUntil = cooldowns.get(candidate.hash);
      if (!cooldownUntil || now >= cooldownUntil) {
        return candidate;
      }
    }
    return pickEarliestCooldownKey(eligibleKeys);
  }

  // Build weighted slot list (default weight 1, clamped 1..20)
  const slots: ApiKey[] = [];
  for (const key of eligibleKeys) {
    const rawWeight = metaMap[key.hash]?.weight ?? 1;
    const weight = Math.min(20, Math.max(1, Math.round(rawWeight)));
    for (let w = 0; w < weight; w++) {
      slots.push(key);
    }
  }

  const totalSlots = slots.length;
  for (let i = 0; i < totalSlots; i++) {
    const idx = (pool.counter + i) % totalSlots;
    const candidate = slots[idx];
    const cooldownUntil = cooldowns.get(candidate.hash);

    if (!cooldownUntil || now >= cooldownUntil) {
      pool.counter = (idx + 1) % totalSlots;
      return candidate;
    }
  }

  // All eligible keys are on cooldown — return the eligible one with earliest expiry
  const earliest = pickEarliestCooldownKey(eligibleKeys);
  pool.counter = (pool.counter + 1) % totalSlots;
  return earliest;
}

/**
 * Mark a key as on cooldown.
 * For 429 responses: respects Retry-After header when present, otherwise applies
 * exponential backoff (30s -> 120s -> 600s) per consecutive 429.
 */
export function markCooldown(
  key: ApiKey,
  options?: { durationMs?: number; retryAfterHeader?: string | null; is429?: boolean }
): number {
  const now = Date.now();
  let durationMs = options?.durationMs ?? COOLDOWN_MS;
  if (options?.is429) {
    const retryAfterMs = parseRetryAfterMs(options.retryAfterHeader, now);
    const streak = (consecutive429s.get(key.hash) ?? 0) + 1;
    consecutive429s.set(key.hash, streak);
    if (retryAfterMs !== null) {
      durationMs = retryAfterMs;
    } else {
      const idx = Math.min(streak - 1, EXPONENTIAL_429_COOLDOWNS_MS.length - 1);
      durationMs = EXPONENTIAL_429_COOLDOWNS_MS[idx];
    }
  }
  const until = now + durationMs;
  cooldowns.set(key.hash, until);
  return durationMs;
}

/**
 * Reset exponential 429 streak after a successful upstream call on this key.
 */
export function recordKeySuccess(key: ApiKey): void {
  consecutive429s.delete(key.hash);
}

/**
 * Clear cooldown and 429 streak for a key (e.g., when manually restored in Admin UI).
 */
export function clearKeyCooldown(keyHash: string): void {
  cooldowns.delete(keyHash);
  consecutive429s.delete(keyHash);
}

export function getKeyCooldownUntil(keyHash: string): number | null {
  const until = cooldowns.get(keyHash);
  if (until !== undefined && Date.now() < until) return until;
  return null;
}

/**
 * Immediately mark a key as `exhausted` (402/quota) or `invalid` (401), remove
 * it from active rotation in memory, persist the status asynchronously, and emit
 * a deduplicated webhook alert.
 */
export function markKeyStatus(
  providerName: string,
  key: ApiKey,
  status: 'exhausted' | 'invalid',
  reason: string
): void {
  const currentMap = { ...(keyMetaMaps.get(providerName) || {}) };
  const prev = currentMap[key.hash] || {};
  currentMap[key.hash] = {
    ...prev,
    status,
    statusReason: reason.slice(0, 200),
    statusUpdatedAt: new Date().toISOString(),
  };
  keyMetaMaps.set(providerName, currentMap);
  keyMetaLoadedAt.set(providerName, Date.now());

  runAfterResponse(async () => {
    try {
      await setKeyMeta(providerName, key.hash, {
        status,
        statusReason: reason,
      });
    } catch {
      // KV may be read-only / unconfigured; in-memory removal still protects traffic
    }
    try {
      await sendKeyHealthAlert({
        provider: providerName,
        keyHash: key.hash,
        status,
        reason,
      });
    } catch {
      // Never fail relay traffic on webhook errors
    }
  });
}

export function updateMemoryKeyMeta(providerName: string, metaMap: Record<string, ProviderKeyMeta>): void {
  keyMetaMaps.set(providerName, { ...metaMap });
  keyMetaLoadedAt.set(providerName, Date.now());
}

/**
 * Eagerly initialize all provider key pools from environment variables.
 * Call this in admin/status endpoints so stats reflect all configured providers,
 * not just ones that have handled a request in this invocation.
 */
export async function initAllKeyPools(configs: Record<string, { envKeyField: string; name: string }>, forceRefresh = false): Promise<void> {
  await Promise.all(
    Object.values(configs).map(async (config) => {
      await Promise.all([
        getKeyPool(config as ProviderConfig, forceRefresh),
        ensureKeyMetaLoaded(config.name, forceRefresh),
      ]);
    })
  );
}

/**
 * Get key pool stats for admin/status page.
 */
export function getKeyPoolStats(): Record<string, { total: number; available: number; keyHashes: string[]; cooldownKeyHashes: string[] }> {
  const now = Date.now();
  const stats: Record<string, { total: number; available: number; keyHashes: string[]; cooldownKeyHashes: string[] }> = {};

  for (const [name, pool] of keyPools) {
    const metaMap = keyMetaMaps.get(name) || {};
    const cooldownKeyHashes: string[] = [];
    let available = 0;
    for (const k of pool.keys) {
      if (!isKeyMetaEligible(metaMap[k.hash], now)) {
        continue;
      }
      const cd = cooldowns.get(k.hash);
      if (cd !== undefined && now < cd) {
        cooldownKeyHashes.push(k.hash);
      } else {
        available++;
      }
    }
    stats[name] = {
      total: pool.keys.length,
      available,
      keyHashes: pool.keys.map((k) => k.hash),
      cooldownKeyHashes,
    };
  }

  return stats;
}

/**
 * Update the memory key pool directly (called when admin modifies keys via KV).
 */
export function updateMemoryKeyPool(providerName: string, rawKeys: string[], version?: number): void {
  const existing = keyPools.get(providerName);
  const keys = rawKeys.map((key) => ({
    key,
    hash: hashKey(key),
    provider: providerName,
  }));
  if (existing) {
    existing.keys = keys;
  } else {
    keyPools.set(providerName, {
      provider: providerName,
      keys,
      counter: 0,
    });
  }
  lastManagedVersionCheck.set(providerName, Date.now());
  if (version !== undefined) {
    knownManagedVersions.set(providerName, version);
  }
}

export function __resetKeyPoolsForTests(): void {
  keyPools.clear();
  cooldowns.clear();
  consecutive429s.clear();
  keyMetaMaps.clear();
  keyMetaLoadedAt.clear();
  lastManagedVersionCheck.clear();
  knownManagedVersions.clear();
  sharedState.inflightInit.clear();
  sharedState.inflightVersionCheck.clear();
}
