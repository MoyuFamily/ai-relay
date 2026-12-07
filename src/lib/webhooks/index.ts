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

const alertDedupMap: Map<string, number> = ((globalThis as any).__aiRelayAlertDedup ??= new Map<string, number>());
const ALERT_DEDUP_MS = 30 * 60_000; // 30 minutes per (provider, key, status)

/**
 * Send a key health alert (invalid 401 or exhausted 402/quota) to all enabled webhooks.
 * Deduplicated per provider+keyHash+status for 30 minutes to prevent alert storms.
 */
export async function sendKeyHealthAlert(input: {
  provider: string;
  keyHash: string;
  status: 'exhausted' | 'invalid';
  reason: string;
}): Promise<WebhookResult[]> {
  const dedupKey = `key:${input.provider}:${input.keyHash}:${input.status}`;
  const now = Date.now();
  const prev = alertDedupMap.get(dedupKey);
  if (prev && now - prev < ALERT_DEDUP_MS) {
    return [];
  }
  alertDedupMap.set(dedupKey, now);

  const settings = await getWebhookSettings();
  if (settings.webhooks.length === 0) return [];

  const statusLabel = input.status === 'exhausted' ? '余额/额度耗尽 (已自动摘除)' : 'Key 失效 (已自动摘除)';
  const msg: WebhookMessage = {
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

  return dispatchAll(settings.webhooks, msg);
}

/**
 * Send a low-balance alert to all enabled webhooks (deduplicated per provider for 6 hours).
 */
export async function sendLowBalanceAlert(input: {
  provider: string;
  remainingUsd: number;
  thresholdUsd: number;
}): Promise<WebhookResult[]> {
  const dedupKey = `balance:${input.provider}`;
  const now = Date.now();
  const prev = alertDedupMap.get(dedupKey);
  if (prev && now - prev < 6 * 60 * 60_000) {
    return [];
  }
  alertDedupMap.set(dedupKey, now);

  const settings = await getWebhookSettings();
  if (settings.webhooks.length === 0) return [];

  const msg: WebhookMessage = {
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
  };

  return dispatchAll(settings.webhooks, msg);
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
