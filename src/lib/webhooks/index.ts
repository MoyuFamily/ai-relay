// ============================================================
// AI API Relay — Webhook Sender Service
// ============================================================
// High-level service that ties together:
//   - Webhook settings (from KV)
//   - Platform adapters (format + dispatch)
//   - Usage data (for daily reports & alerts)
// ============================================================

import type { WebhookSettings, WebhookResult, DailyReportData, AlertData } from './types';
import type { WebhookMessage } from './adapters/types';
import { dispatchAll } from './adapters';
import { getWebhookSettings } from '../admin/admin-config';

export { dispatchWebhook, dispatchAll, getAdapter } from './adapters';
export * from './types';
export type { WebhookAdapter, WebhookMessage } from './adapters';

/**
 * Send a daily report to all enabled webhooks.
 * Returns results for each webhook.
 */
export async function sendDailyReport(report: DailyReportData): Promise<WebhookResult[]> {
  const settings = await getWebhookSettings();
  if (settings.webhooks.length === 0) return [];

  const msg: WebhookMessage = {
    type: 'daily_report',
    title: `AI-Relay 日报 (${report.date})`,
    data: report,
  };

  return dispatchAll(settings.webhooks, msg);
}

/**
 * Send a quota alert to all enabled webhooks.
 * Returns results for each webhook.
 */
export async function sendQuotaAlert(alert: AlertData): Promise<WebhookResult[]> {
  const settings = await getWebhookSettings();
  if (settings.webhooks.length === 0) return [];

  const msg: WebhookMessage = {
    type: 'alert',
    title: `AI-Relay 配额告警 — ${alert.provider}`,
    data: alert,
  };

  return dispatchAll(settings.webhooks, msg);
}

/**
 * In-memory alert deduplication cache on `globalThis` (per-instance / single-isolate
 * scope; resets on cold start and is not synchronized across multi-replica pods).
 * Dedup timestamps are committed ONLY after confirming at least one enabled webhook
 * succeeded, so missing/disabled webhooks or transient delivery failures never suppress
 * subsequent alerts.
 */
const alertDedupMap: Map<string, number> = ((globalThis as any).__aiRelayAlertDedup ??= new Map<string, number>());
const alertInFlightSet: Set<string> = ((globalThis as any).__aiRelayAlertInFlight ??= new Set<string>());
const ALERT_DEDUP_MS = 30 * 60_000; // 30 minutes per (provider, key, status)
export const CIRCUIT_ALERT_DEDUP_MS = 15 * 60_000; // 15 minutes per provider
export const FAILOVER_SURGE_ALERT_DEDUP_MS = 15 * 60_000; // 15 minutes per source provider
const MAX_ALERT_DEDUP_ENTRIES = 256;

export function __resetAlertDedupForTests(): void {
  alertDedupMap.clear();
  alertInFlightSet.clear();
}

function pruneAlertDedupMap(now: number): void {
  if (alertDedupMap.size <= MAX_ALERT_DEDUP_ENTRIES) return;
  const maxTtl = 6 * 60 * 60_000;
  for (const [key, ts] of alertDedupMap.entries()) {
    if (now - ts >= maxTtl) {
      alertDedupMap.delete(key);
    }
  }
  while (alertDedupMap.size > MAX_ALERT_DEDUP_ENTRIES) {
    const oldestKey = alertDedupMap.keys().next().value;
    if (oldestKey === undefined) break;
    alertDedupMap.delete(oldestKey);
  }
}

async function dispatchDeduplicatedAlert(
  dedupKey: string,
  dedupMs: number,
  buildMessage: () => WebhookMessage
): Promise<WebhookResult[]> {
  const now = Date.now();
  const prev = alertDedupMap.get(dedupKey);
  if (prev && now - prev < dedupMs) {
    return [];
  }
  if (alertInFlightSet.has(dedupKey)) {
    return [];
  }

  // Acquire in-flight guard synchronously BEFORE any await so concurrent bursts in
  // the same tick cannot race past `getWebhookSettings()` and send duplicate alerts.
  alertInFlightSet.add(dedupKey);
  try {
    const settings = await getWebhookSettings();
    const enabledWebhooks = settings.webhooks.filter((w) => w.enabled);
    if (enabledWebhooks.length === 0) {
      return [];
    }

    const results = await dispatchAll(enabledWebhooks, buildMessage());
    if (results.some((r) => r.success)) {
      const committedAt = Date.now();
      alertDedupMap.set(dedupKey, committedAt);
      pruneAlertDedupMap(committedAt);
    }
    return results;
  } finally {
    alertInFlightSet.delete(dedupKey);
  }
}

/**
 * Send a key health alert (invalid 401 or exhausted 402/quota) to all enabled webhooks.
 * Deduplicated per provider+keyHash+status for 30 minutes (single-instance scope)
 * after successful delivery.
 */
export async function sendKeyHealthAlert(input: {
  provider: string;
  keyHash: string;
  status: 'exhausted' | 'invalid';
  reason: string;
}): Promise<WebhookResult[]> {
  const dedupKey = `key:${input.provider}:${input.keyHash}:${input.status}`;
  return dispatchDeduplicatedAlert(dedupKey, ALERT_DEDUP_MS, () => {
    const statusLabel = input.status === 'exhausted' ? '余额/额度耗尽 (已自动摘除)' : 'Key 失效 (已自动摘除)';
    return {
      type: 'alert',
      title: `AI-Relay Key 告警 — ${input.provider} (${statusLabel})`,
      data: {
        provider: `${input.provider} [key:${input.keyHash.slice(0, 8)}]`,
        metric: 'key_health',
        currentValue: 0,
        threshold: 1,
        exceededBy: 100,
        date: new Date().toISOString().slice(0, 10),
        detail: `${statusLabel}: ${input.reason}`,
      },
    };
  });
}

/**
 * Send a low-balance alert to all enabled webhooks (deduplicated per provider for 6 hours
 * after successful delivery, single-instance scope).
 */
export async function sendLowBalanceAlert(input: {
  provider: string;
  remainingUsd: number;
  thresholdUsd: number;
}): Promise<WebhookResult[]> {
  const dedupKey = `balance:${input.provider}`;
  return dispatchDeduplicatedAlert(dedupKey, 6 * 60 * 60_000, () => ({
    type: 'alert',
    title: `AI-Relay 低余额告警 — ${input.provider} ($${input.remainingUsd.toFixed(2)})`,
    data: {
      provider: input.provider,
      metric: 'low_balance',
      currentValue: Number(input.remainingUsd.toFixed(2)),
      threshold: input.thresholdUsd,
      exceededBy: 100,
      date: new Date().toISOString().slice(0, 10),
      detail: `Remaining balance $${input.remainingUsd.toFixed(2)} is below threshold $${input.thresholdUsd.toFixed(2)}`,
    },
  }));
}

/**
 * Send a circuit-breaker-open alert to all enabled webhooks (Feishu / WeCom / DingTalk / Slack / Generic).
 * Deduplicated per provider for 15 minutes (single-instance scope) only after at least one
 * enabled webhook delivery succeeds.
 */
export async function sendCircuitBreakerAlert(input: {
  provider: string;
  consecutiveFailures: number;
  threshold: number;
  cooldownMs: number;
  statusCode?: number;
  reason?: string;
}): Promise<WebhookResult[]> {
  const dedupKey = `circuit:${input.provider}`;
  return dispatchDeduplicatedAlert(dedupKey, CIRCUIT_ALERT_DEDUP_MS, () => {
    const cooldownSec = Math.max(1, Math.ceil(input.cooldownMs / 1000));
    const statusPart = input.statusCode ? `（最近状态: HTTP ${input.statusCode}）` : '';
    const reasonPart = input.reason ? `；最近错误: ${input.reason.slice(0, 160)}` : '';
    return {
      type: 'alert',
      title: `AI-Relay 熔断告警 — ${input.provider}`,
      data: {
        provider: input.provider,
        metric: 'circuit_open',
        currentValue: input.consecutiveFailures,
        threshold: input.threshold,
        exceededBy: 100,
        date: new Date().toISOString().slice(0, 10),
        detail: `Provider ${input.provider} 连续失败 ${input.consecutiveFailures} 次${statusPart}，熔断器已打开（冷却 ${cooldownSec}s 后进入半开探测）${reasonPart}`,
      },
    };
  });
}

/**
 * Send a failover-surge alert to all enabled webhooks (Feishu / WeCom / DingTalk / Slack / Generic).
 * Deduplicated per source provider for 15 minutes (single-instance scope) only after at least
 * one enabled webhook delivery succeeds.
 */
export async function sendFailoverSurgeAlert(input: {
  fromProvider: string;
  toProvider: string;
  model: string;
  count: number;
  threshold: number;
  windowMinutes: number;
  reason?: string;
}): Promise<WebhookResult[]> {
  const dedupKey = `failover_surge:${input.fromProvider}`;
  return dispatchDeduplicatedAlert(dedupKey, FAILOVER_SURGE_ALERT_DEDUP_MS, () => {
    const reasonPart = input.reason ? `，最近原因: ${input.reason.slice(0, 160)}` : '';
    const exceededBy =
      input.threshold > 0
        ? Math.max(0, ((input.count - input.threshold) / input.threshold) * 100)
        : 100;
    return {
      type: 'alert',
      title: `AI-Relay Failover 激增告警 — ${input.fromProvider}`,
      data: {
        provider: `${input.fromProvider} → ${input.toProvider}`,
        metric: 'failover_surge',
        currentValue: input.count,
        threshold: input.threshold,
        exceededBy,
        date: new Date().toISOString().slice(0, 10),
        detail: `近 ${input.windowMinutes} 分钟内 ${input.fromProvider} 已触发 ${input.count} 次自动切换（阈值 ${input.threshold}），最近切换至 ${input.toProvider}（模型: ${input.model}${reasonPart}）`,
      },
    };
  });
}

/**
 * Send a test message to a specific webhook config.
 * Returns the result.
 */
export async function sendTestMessage(
  webhookConfig: import('./types').WebhookConfig,
): Promise<WebhookResult> {
  const testReport: DailyReportData = {
    date: new Date().toISOString().slice(0, 10),
    totalRequests: 42,
    totalTokens: 123456,
    promptTokens: 80000,
    completionTokens: 43456,
    providers: {
      'test-provider': {
        requests: 42,
        tokens: 123456,
        promptTokens: 80000,
        completionTokens: 43456,
      },
    },
    topModels: [{ model: 'gpt-6-luna', count: 42 }],
  };

  const msg: WebhookMessage = {
    type: 'daily_report',
    title: 'AI-Relay Webhook 测试消息',
    data: testReport,
  };

  const { dispatchWebhook } = await import('./adapters');
  return dispatchWebhook(webhookConfig, msg);
}
