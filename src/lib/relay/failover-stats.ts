// ============================================================
// AI API Relay — Failover Saved & Cost Savings Tracker
// ============================================================
// Lightweight KV-backed counters (works across Cloudflare KV,
// Upstash/Vercel KV, PostgresKVAdapter, and FileKVAdapter) that
// record how many requests were automatically rescued by multi-relay
// failover and estimated USD saved by Tier 1/2 low-cost relays.

import { getKV } from '../admin/admin-config';
import { runAfterResponse } from '../cf-env';
import { sendFailoverSurgeAlert } from '../webhooks';

export interface FailoverEvent {
  ts: string;
  model: string;
  fromProvider: string;
  toProvider: string;
  reason?: string;
}

export interface FailoverStatsSummary {
  today: {
    failoverSaved: number;
    estimatedSavedUsd: number;
  };
  total: {
    failoverSaved: number;
    estimatedSavedUsd: number;
  };
  recentEvents: FailoverEvent[];
}

const FAILOVER_TOTAL_KEY = 'stats:failover:total';
const FAILOVER_EVENTS_KEY = 'stats:failover:events';
const MAX_RECENT_EVENTS = 20;

const DEFAULT_FAILOVER_SURGE_THRESHOLD = 5;
const DEFAULT_FAILOVER_SURGE_WINDOW_MS = 5 * 60_000; // 5 minutes
const DEFAULT_SURGE_BUCKET_MS = 10_000; // 10s fixed buckets (<= 30 buckets per 5m window)
export const MAX_TRACKED_SURGE_PROVIDERS = 256;
export const MAX_SURGE_COUNT_PER_PROVIDER = 10_000;

interface SurgeBucketWindow {
  buckets: Map<number, number>; // bucketIndex -> count
  lastSeenAt: number;
}

/**
 * In-memory per-instance (`globalThis`) fixed-bucket failover surge tracker.
 * Scoped to a single Node process / Worker isolate (consistent with in-memory
 * circuit breakers and cooldowns). Bounded to `MAX_TRACKED_SURGE_PROVIDERS`
 * entries and fixed 10s buckets so high-QPS traffic never allocates unbounded
 * per-event timestamp arrays, and stale provider keys are pruned automatically.
 */
const failoverSurgeWindows: Map<string, SurgeBucketWindow> = ((globalThis as any).__aiRelayFailoverSurgeBuckets ??=
  new Map<string, SurgeBucketWindow>());

function getFailoverSurgeThreshold(): number {
  const raw = process.env.RELAY_FAILOVER_SURGE_THRESHOLD;
  if (raw === undefined || raw.trim() === '') return DEFAULT_FAILOVER_SURGE_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_FAILOVER_SURGE_THRESHOLD;
  return Math.floor(parsed); // 0 disables surge alert
}

function getFailoverSurgeWindowMs(): number {
  const raw = process.env.RELAY_FAILOVER_SURGE_WINDOW_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_FAILOVER_SURGE_WINDOW_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 10_000) return DEFAULT_FAILOVER_SURGE_WINDOW_MS;
  return Math.floor(parsed);
}

function getBucketMs(windowMs: number): number {
  return Math.min(DEFAULT_SURGE_BUCKET_MS, Math.max(1_000, Math.floor(windowMs / 10)));
}

/**
 * Prune expired buckets across tracked providers and remove providers whose
 * sliding window is now empty.
 */
export function pruneExpiredFailoverSurgeWindows(now = Date.now()): void {
  const windowMs = getFailoverSurgeWindowMs();
  const bucketMs = getBucketMs(windowMs);
  const cutoffBucket = Math.floor((now - windowMs) / bucketMs);

  for (const [provider, entry] of failoverSurgeWindows.entries()) {
    if (now - entry.lastSeenAt > windowMs) {
      failoverSurgeWindows.delete(provider);
      continue;
    }
    for (const bucketIdx of entry.buckets.keys()) {
      if (bucketIdx < cutoffBucket) {
        entry.buckets.delete(bucketIdx);
      }
    }
    if (entry.buckets.size === 0) {
      failoverSurgeWindows.delete(provider);
    }
  }
}

function trackFailoverSurge(fromProvider: string, now = Date.now()): {
  triggered: boolean;
  count: number;
  threshold: number;
  windowMinutes: number;
} {
  const threshold = getFailoverSurgeThreshold();
  const windowMs = getFailoverSurgeWindowMs();
  const windowMinutes = Math.max(1, Math.round(windowMs / 60_000));
  if (threshold <= 0) {
    return { triggered: false, count: 0, threshold: 0, windowMinutes };
  }

  pruneExpiredFailoverSurgeWindows(now);

  // Enforce bounded provider map size via oldest-lastSeenAt eviction
  if (!failoverSurgeWindows.has(fromProvider) && failoverSurgeWindows.size >= MAX_TRACKED_SURGE_PROVIDERS) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of failoverSurgeWindows.entries()) {
      if (v.lastSeenAt < oldestTs) {
        oldestTs = v.lastSeenAt;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      failoverSurgeWindows.delete(oldestKey);
    }
  }

  const bucketMs = getBucketMs(windowMs);
  const currentBucket = Math.floor(now / bucketMs);
  let entry = failoverSurgeWindows.get(fromProvider);
  if (!entry) {
    entry = { buckets: new Map<number, number>(), lastSeenAt: now };
    failoverSurgeWindows.set(fromProvider, entry);
  }

  const prevInBucket = entry.buckets.get(currentBucket) ?? 0;
  entry.buckets.set(currentBucket, Math.min(MAX_SURGE_COUNT_PER_PROVIDER, prevInBucket + 1));
  entry.lastSeenAt = now;

  let total = 0;
  for (const c of entry.buckets.values()) {
    total = Math.min(MAX_SURGE_COUNT_PER_PROVIDER, total + c);
  }

  return {
    triggered: total >= threshold,
    count: total,
    threshold,
    windowMinutes,
  };
}

export function getFailoverSurgeTrackedCountForTests(): number {
  return failoverSurgeWindows.size;
}

export function __resetFailoverSurgeForTests(): void {
  failoverSurgeWindows.clear();
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function dailyKey(date = todayKey()): string {
  return `stats:failover:daily:${date}`;
}

interface StoredCounter {
  failoverSaved: number;
  estimatedSavedUsd: number;
}

function parseCounter(raw: unknown): StoredCounter {
  if (!raw) return { failoverSaved: 0, estimatedSavedUsd: 0 };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === 'object') {
      return {
        failoverSaved: Number((parsed as any).failoverSaved || 0),
        estimatedSavedUsd: Number((parsed as any).estimatedSavedUsd || 0),
      };
    }
  } catch {
    // ignore malformed values
  }
  return { failoverSaved: 0, estimatedSavedUsd: 0 };
}

function parseEvents(raw: unknown): FailoverEvent[] {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) return parsed as FailoverEvent[];
  } catch {
    // ignore
  }
  return [];
}

/**
 * Record an automatic failover rescue event (fire-and-forget safe).
 */
export function recordFailoverSaved(input: {
  model: string;
  fromProvider: string;
  toProvider: string;
  reason?: string;
}): void {
  const surge = trackFailoverSurge(input.fromProvider);

  runAfterResponse(async () => {
    if (surge.triggered) {
      try {
        await sendFailoverSurgeAlert({
          fromProvider: input.fromProvider,
          toProvider: input.toProvider,
          model: input.model,
          count: surge.count,
          threshold: surge.threshold,
          windowMinutes: surge.windowMinutes,
          reason: input.reason,
        });
      } catch {
        // Never impact relay traffic or stats persistence
      }
    }

    try {
      const kv = await getKV();
      if (!kv) return;
      const dKey = dailyKey();
      const [dailyRaw, totalRaw, eventsRaw] = await Promise.all([
        kv.get(dKey),
        kv.get(FAILOVER_TOTAL_KEY),
        kv.get(FAILOVER_EVENTS_KEY),
      ]);
      const daily = parseCounter(dailyRaw);
      const total = parseCounter(totalRaw);
      const events = parseEvents(eventsRaw);

      daily.failoverSaved += 1;
      total.failoverSaved += 1;
      const event: FailoverEvent = {
        ts: new Date().toISOString(),
        model: input.model,
        fromProvider: input.fromProvider,
        toProvider: input.toProvider,
        ...(input.reason ? { reason: input.reason.slice(0, 120) } : {}),
      };
      const nextEvents = [event, ...events].slice(0, MAX_RECENT_EVENTS);

      await Promise.all([
        kv.set(dKey, JSON.stringify(daily)),
        kv.set(FAILOVER_TOTAL_KEY, JSON.stringify(total)),
        kv.set(FAILOVER_EVENTS_KEY, JSON.stringify(nextEvents)),
      ]);
    } catch {
      // Never impact relay traffic
    }
  });
}

/**
 * Record estimated cost savings when serving via a lower-cost relay
 * (`priceMultiplier < 1.0`).
 */
export function recordEstimatedCostSavings(savedUsd: number): void {
  if (!Number.isFinite(savedUsd) || savedUsd <= 0) return;
  runAfterResponse(async () => {
    try {
      const kv = await getKV();
      if (!kv) return;
      const dKey = dailyKey();
      const [dailyRaw, totalRaw] = await Promise.all([
        kv.get(dKey),
        kv.get(FAILOVER_TOTAL_KEY),
      ]);
      const daily = parseCounter(dailyRaw);
      const total = parseCounter(totalRaw);
      daily.estimatedSavedUsd = Number((daily.estimatedSavedUsd + savedUsd).toFixed(6));
      total.estimatedSavedUsd = Number((total.estimatedSavedUsd + savedUsd).toFixed(6));
      await Promise.all([
        kv.set(dKey, JSON.stringify(daily)),
        kv.set(FAILOVER_TOTAL_KEY, JSON.stringify(total)),
      ]);
    } catch {
      // Never impact relay traffic
    }
  });
}

/**
 * Fetch failover rescue and savings stats for Admin Overview.
 */
export async function getFailoverStatsSummary(): Promise<FailoverStatsSummary> {
  try {
    const kv = await getKV();
    if (!kv) {
      return {
        today: { failoverSaved: 0, estimatedSavedUsd: 0 },
        total: { failoverSaved: 0, estimatedSavedUsd: 0 },
        recentEvents: [],
      };
    }
    const [dailyRaw, totalRaw, eventsRaw] = await Promise.all([
      kv.get(dailyKey()),
      kv.get(FAILOVER_TOTAL_KEY),
      kv.get(FAILOVER_EVENTS_KEY),
    ]);
    return {
      today: parseCounter(dailyRaw),
      total: parseCounter(totalRaw),
      recentEvents: parseEvents(eventsRaw),
    };
  } catch {
    return {
      today: { failoverSaved: 0, estimatedSavedUsd: 0 },
      total: { failoverSaved: 0, estimatedSavedUsd: 0 },
      recentEvents: [],
    };
  }
}
