// ============================================================
// AI API Relay — Request Log Store Factory
// ============================================================

import type { RequestLogStore } from './types';
import { MemoryRequestLogStore } from './memory-store';
import { KVRequestLogStore } from './kv-store';
import { D1RequestLogStore } from './d1-store';
import { PostgresRequestLogStore } from './postgres-store';
import * as cfEnvModule from '@/lib/cf-env';
import {
  getRedisRestConfig,
  hasExplicitFileStorageEnv,
  shouldUseSelfHostedPostgres,
} from '@/lib/config/env';

// Shared across route bundles via globalThis so capture-flag caches,
// prune counters, and in-memory log stores stay consistent across /v1/* and /api/admin/*.
interface SharedRequestLogStoreState {
  override: RequestLogStore | null;
  d1Store: D1RequestLogStore | null;
  kvStore: KVRequestLogStore | null;
  pgStore: PostgresRequestLogStore | null;
  memStore: MemoryRequestLogStore | null;
}

const logStoreState: SharedRequestLogStoreState = ((globalThis as any).__aiRelayRequestLogStoreState ??= {
  override: null,
  d1Store: null,
  kvStore: null,
  pgStore: null,
  memStore: null,
});

/**
 * Get the default request log store based on environment.
 *
 * The backend is chosen on EVERY call (not locked on first use), because the
 * CF signal is request-scoped: the first caller in an isolate must not be able
 * to pin every later request onto the wrong backend.
 *
 * - Cloudflare Pages/Workers with D1 binding: D1RequestLogStore (100k rows
 *   written/day Free Tier budget, instead of CF KV's 1,000 writes/day limit)
 * - Cloudflare Pages/Workers without D1 binding: KVRequestLogStore fallback
 * - VPS/Server (DATABASE_URL set, not Vercel/CF): Postgres
 * - Vercel / external KV: KV
 * - Fallback (dev/test, no backend): In-memory
 */
export function getDefaultRequestLogStore(): RequestLogStore {
  if (logStoreState.override) return logStoreState.override;

  // Cloudflare Pages/Workers: prefer D1 when bound to stay off CF KV's
  // 1,000 writes/deletes/lists daily Free Tier ceiling; fall back to CF KV
  // when only KV is bound.
  if (cfEnvModule.isCloudflareSync()) {
    let cfEnv: { DB?: unknown } | null = null;
    try {
      if (typeof cfEnvModule.getCFEnvSync === 'function') {
        cfEnv = cfEnvModule.getCFEnvSync();
      }
    } catch {
      cfEnv = null;
    }
    if (cfEnv?.DB) {
      return (logStoreState.d1Store ??= new D1RequestLogStore());
    }
    return (logStoreState.kvStore ??= new KVRequestLogStore());
  }
  // VPS/Server: Postgres (takes precedence over default Docker RELAY_DATA_DIR)
  if (shouldUseSelfHostedPostgres()) {
    return (logStoreState.pgStore ??= new PostgresRequestLogStore());
  }
  // Explicit self-hosted persistent disk storage
  if (hasExplicitFileStorageEnv() && !process.env.VERCEL && !process.env.CF_PAGES) {
    return (logStoreState.kvStore ??= new KVRequestLogStore());
  }
  // Vercel / external KV / self-hosted production disk KV
  if (
    process.env.VERCEL ||
    process.env.CF_PAGES ||
    getRedisRestConfig() ||
    (process.env.NODE_ENV === 'production' && !process.env.VITEST && process.env.NEXT_PHASE !== 'phase-production-build')
  ) {
    return (logStoreState.kvStore ??= new KVRequestLogStore());
  }
  // Fallback: in-memory (dev/test)
  return (logStoreState.memStore ??= new MemoryRequestLogStore());
}

/**
 * Override the default store (useful for testing).
 */
export function setDefaultRequestLogStore(store: RequestLogStore): void {
  logStoreState.override = store;
}

/**
 * Reset all cached stores and any override (test helper).
 */
export function __resetDefaultRequestLogStore(): void {
  logStoreState.override = null;
  logStoreState.d1Store = null;
  logStoreState.kvStore = null;
  logStoreState.pgStore = null;
  logStoreState.memStore = null;
}

export * from './types';
export { MemoryRequestLogStore } from './memory-store';
export { KVRequestLogStore } from './kv-store';
export { D1RequestLogStore } from './d1-store';
export { PostgresRequestLogStore } from './postgres-store';
