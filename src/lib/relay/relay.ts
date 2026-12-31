// ============================================================
// AI API Relay — Core Relay Logic (with 429 protection)
// ============================================================

import type { AnthropicMessagesRequest, ChatCompletionRequest, ResponsesAPIRequest } from '../types';
import type { RelayResult, ProviderConfig, ApiKey } from '../providers/types';
import { resolveProvider, resolveCandidateProvidersFromData, parsePinnedProviderModel, getUpstreamUrl, getUpstreamResponsesUrl, getUpstreamGeminiUrl, isGeminiNativeProvider, resolveModelAlias, resolveFallbackModel, resolveUpstreamModel, getAllProviders } from '../providers';
import { selectKey, markCooldown, markKeyStatus, recordKeySuccess, getKeyPool } from './key-pool';
import { recordFailoverSaved } from './failover-stats';
import { buildHeaders, shouldPreserveClientUserAgent, transformToAnthropic, transformAnthropicToOpenAI } from './transform';
import { transformGeminiToOpenAI } from './gemini-transform';
import { RelayError } from '../errors';
import { KVUsageStorage } from '../usage/storage/kv-storage';
import { createUsageStorage } from '../usage/factory';
import {
  checkRateLimit,
  record429,
  record5xx,
  recordSuccess,
  backoffSleep,
  type CircuitFailureResult,
} from './rate-limiter';
import { sendCircuitBreakerAlert } from '../webhooks';
import { withConcurrency } from './concurrency';
import { smartRoute, recordProviderResult, isSmartRoutingConfigured } from '../smart-routing';
import { isCloudflareSync, runAfterResponse } from '../cf-env';
import * as adminConfig from '../admin/admin-config';
import { findMatchingPriorityRule } from '../admin/priority-rules-core';
import { getCachedRuntimeSettingsSync, getRuntimeSettings } from '../admin/runtime-settings';

// Resolve usage/error storage per call instead of caching at module scope:
// on Cloudflare Workers, D1 bindings come from request-scoped AsyncLocalStorage
// (`getCloudflareContext()`), so reusing a D1UsageStorage across requests would
// violate workerd's cross-request I/O isolation.
async function getErrorStorage() {
  try {
    return await createUsageStorage();
  } catch {
    return new KVUsageStorage();
  }
}

async function cancelResponseBody(response: Response | null | undefined): Promise<void> {
  try {
    if (response?.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch {
    // Ignore already-consumed or mocked response streams
  }
}

export interface GeminiNativeRelayRequest {
  model: string;
  stream?: boolean;
  geminiBody: Record<string, unknown>;
}

type RelayApiType = 'chat' | 'responses' | 'anthropicMessages' | 'geminiNative';
type RelayRequestBody = ChatCompletionRequest | ResponsesAPIRequest | AnthropicMessagesRequest | GeminiNativeRelayRequest;

/**
 * Whether the original request text can be forwarded upstream byte-for-byte
 * instead of re-serializing the (possibly transformed) request body.
 *
 * Raw forwarding is the Cloudflare CPU optimization: it skips a JSON.stringify
 * of large request bodies. It is ONLY safe when the outgoing body is provably
 * semantically identical to the original request text — i.e. nothing rewrote
 * the body. The body IS rewritten (→ not eligible) when any of:
 *   - `modelChanged`: the upstream model differs from the requested one
 *     (alias resolution, virtual→real model mapping, or fallback override), or
 *   - `injectStreamOptions`: stream_options.include_usage was injected
 *     (chat / non-anthropic / non-CF streaming), or
 *   - chat → Anthropic transform (`apiType === 'chat' && isAnthropicProvider`,
 *     via transformToAnthropic), or
 *   - anthropicMessages → OpenAI transform (`apiType === 'anthropicMessages' &&
 *     !isAnthropicProvider`, via transformAnthropicToOpenAI).
 *
 * The anthropicMessages→anthropic and responses paths only swap the model, so
 * an unchanged model there leaves the body byte-identical and forwardable.
 *
 * Exported for direct unit testing of each disable condition.
 */
export function isRawForwardEligible(input: {
  apiType: RelayApiType;
  isAnthropicProvider: boolean;
  isGeminiNativeProvider?: boolean;
  modelChanged: boolean;
  injectStreamOptions: boolean;
}): boolean {
  const { apiType, isAnthropicProvider, isGeminiNativeProvider: isGeminiUpstream, modelChanged, injectStreamOptions } = input;
  if (apiType === 'geminiNative') {
    return Boolean(isGeminiUpstream);
  }
  const bodyRewritten =
    modelChanged ||
    injectStreamOptions ||
    (apiType === 'chat' && isAnthropicProvider) ||
    (apiType === 'anthropicMessages' && !isAnthropicProvider);
  return !bodyRewritten;
}

const BROWSER_COMPAT_USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  'Mozilla/5.0',
];
// Platform-aware default upstream header/TTFB timeouts:
// - Cloudflare Workers: 90s (aligns with CF's ~100s origin/idle proxy boundary
//   with 10s headroom; streaming after headers has no hard duration cap).
// - Vercel Hobby (Fluid Compute): 240s (aligns with maxDuration=300, leaving
//   60s headroom for streaming/post-response work).
// - Self-hosted VPS / Docker / Local CLI: 300s (5 minutes).
const DEFAULT_CLOUDFLARE_UPSTREAM_TIMEOUT_MS = 90_000;
const DEFAULT_VERCEL_UPSTREAM_TIMEOUT_MS = 240_000;
const DEFAULT_SELF_HOSTED_UPSTREAM_TIMEOUT_MS = 300_000;

class UpstreamTimeoutError extends Error {
  public readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Upstream request timed out after ${timeoutMs}ms`);
    this.name = 'UpstreamTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected before upstream responded');
    this.name = 'ClientDisconnectedError';
  }
}

export function getDefaultUpstreamTimeoutMs(): number {
  if (process.env.CF_PAGES || isCloudflareSync()) {
    return DEFAULT_CLOUDFLARE_UPSTREAM_TIMEOUT_MS;
  }
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    return DEFAULT_VERCEL_UPSTREAM_TIMEOUT_MS;
  }
  return DEFAULT_SELF_HOSTED_UPSTREAM_TIMEOUT_MS;
}

function shouldFallbackOnTimeout(): boolean {
  const configured = getCachedRuntimeSettingsSync().fallbackOnTimeout;
  if (typeof configured === 'boolean') return configured;
  const raw = process.env.RELAY_FALLBACK_ON_TIMEOUT?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function getUpstreamTimeoutMs(): number {
  const settingsTimeout = getCachedRuntimeSettingsSync().upstreamTimeoutMs;
  if (typeof settingsTimeout === 'number' && Number.isFinite(settingsTimeout)) {
    if (settingsTimeout <= 0) return 0;
    return Math.max(1_000, Math.floor(settingsTimeout));
  }
  const defaultTimeout = getDefaultUpstreamTimeoutMs();
  const raw = process.env.RELAY_UPSTREAM_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return defaultTimeout;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return defaultTimeout;
  if (parsed <= 0) return 0;
  return Math.max(1_000, Math.floor(parsed));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function getUserAgentCandidates(provider: ProviderConfig, clientUserAgent?: string): Array<string | undefined> {
  // Keep the client's identity consistent with originator and SDK fingerprint
  // headers on every attempt, including providers imported with a browser UA.
  if (shouldPreserveClientUserAgent(clientUserAgent)) return [undefined];

  const candidates: Array<string | undefined> = [
    provider.userAgent?.trim() || undefined,
    undefined,
    ...BROWSER_COMPAT_USER_AGENTS,
  ];
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = candidate || '__client_or_default_sdk__';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function shouldRetryWithAlternateUserAgent(response: Response): boolean {
  const contentType = typeof response?.headers?.get === 'function'
    ? (response.headers.get('content-type') || '')
    : '';
  return contentType.includes('text/html');
}

async function fetchUpstreamWithUserAgentCandidates(input: {
  provider: ProviderConfig;
  apiKey: string;
  isStream: boolean;
  clientUserAgent?: string;
  url: string;
  body: unknown;
  // When the request body is forwarded unchanged (no model rewrite /
  // transform / stream_options injection), the caller passes the original
  // request text here so we can skip a costly re-serialization of large
  // bodies. Falls back to JSON.stringify when absent. See tryProviderWithRetries.
  rawPayload?: string;
  passthroughHeaders?: Record<string, string>;
  clientSignal?: AbortSignal;
  headerFormatOverride?: ProviderConfig['headerFormat'];
}): Promise<{ response: Response; abortUpstream: () => void }> {
  const payload = input.rawPayload ?? JSON.stringify(input.body);
  let lastResult: { response: Response; abortUpstream: () => void } | null = null;
  const timeoutMs = getUpstreamTimeoutMs();

  const uaCandidates = getUserAgentCandidates(input.provider, input.clientUserAgent);

  for (let idx = 0; idx < uaCandidates.length; idx++) {
    if (input.clientSignal?.aborted) {
      throw new ClientDisconnectedError();
    }

    const customUserAgent = uaCandidates[idx];
    const controller = timeoutMs > 0 || input.clientSignal || input.isStream ? new AbortController() : null;
    let timedOut = false;
    let clientAborted = false;

    const onClientAbort = () => {
      clientAborted = true;
      controller?.abort();
    };
    if (input.clientSignal && controller) {
      input.clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }

    const detachClientAbort = () => {
      if (input.clientSignal) {
        input.clientSignal.removeEventListener('abort', onClientAbort);
      }
    };

    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : null;

    let response: Response;
    try {
      response = await fetch(input.url, {
        method: 'POST',
        headers: buildHeaders(
          input.headerFormatOverride ?? input.provider.headerFormat,
          input.apiKey,
          input.isStream,
          input.clientUserAgent,
          customUserAgent,
          input.passthroughHeaders
        ),
        body: payload,
        signal: controller?.signal,
      });
    } catch (error) {
      detachClientAbort();
      if (clientAborted || input.clientSignal?.aborted) {
        throw new ClientDisconnectedError();
      }
      if (timedOut || isAbortError(error)) {
        throw new UpstreamTimeoutError(timeoutMs);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }

    const abortUpstream = () => {
      detachClientAbort();
      try {
        controller?.abort();
      } catch {
        // Ignore already-aborted controller
      }
    };

    lastResult = { response, abortUpstream };
    if (!shouldRetryWithAlternateUserAgent(response)) {
      // For non-streaming responses we don't need to keep the clientSignal listener attached
      // after headers arrive if body is consumed quickly; still keep abortUpstream callable.
      if (!input.isStream) {
        detachClientAbort();
      }
      return lastResult;
    }
    // Release socket before retrying with the next User-Agent candidate
    // (skip on the final candidate so the caller can still inspect lastResult).
    if (idx < uaCandidates.length - 1) {
      detachClientAbort();
      await cancelResponseBody(response);
    }
  }

  return lastResult!;
}

/**
 * Record an upstream error to KV for admin dashboard tracking.
 * Fire-and-forget — never blocks the request.
 */
function recordError(
  provider: string,
  keyHash: string,
  statusCode: number,
  reason: string
): void {
  runAfterResponse(() => getErrorStorage().then((s) => s.recordError({ provider, keyHash, statusCode, reason })));
}

function notifyCircuitOpened(
  provider: string,
  outcome: CircuitFailureResult,
  reason?: string
): void {
  if (!outcome.openedNow) return;
  runAfterResponse(async () => {
    try {
      await sendCircuitBreakerAlert({
        provider,
        consecutiveFailures: outcome.consecutiveFailures,
        threshold: outcome.threshold,
        cooldownMs: outcome.cooldownMs,
        statusCode: outcome.lastFailureStatus,
        reason,
      });
    } catch {
      // Never impact relay traffic on webhook errors
    }
  });
}

async function readErrorSnippet(response: Response | null | undefined): Promise<string> {
  try {
    if (!response || typeof response.text !== 'function') return '';
    const text = await response.text();
    return text.slice(0, 2048);
  } catch {
    return '';
  }
}

function isQuotaExhaustedSnippet(snippet: string): boolean {
  if (!snippet) return false;
  return /insufficient[_\s-]?quota|insufficient[_\s-]?balance|quota[_\s-]?exceeded|exceeded your current quota|out of credits|credit balance is too low|billing[_\s-]?hard[_\s-]?limit|余额不足|额度不足|欠费/i.test(
    snippet
  );
}

/**
 * Core relay function — forwards a request to the upstream provider.
 * Supports both streaming and non-streaming, and both Chat Completions and Responses API.
 *
 * 429 protection layers:
 * 1. Token bucket — proactive rate limiting before the request
 * 2. Circuit breaker — stops requests after consecutive 429s
 * 3. Exponential backoff — reactive delay between retries
 * 4. Key rotation & triage — 429 exponential cooldown / Retry-After, 402 exhausted, 401 invalid
 * 5. Multi-relay pool & Tier failover — automatically fails over across same-model relays
 */
export async function relayRequest(
  body: RelayRequestBody,
  apiType: RelayApiType = 'chat',
  userAgent?: string,
  rawBody?: string,
  passthroughHeaders?: Record<string, string>,
  clientSignal?: AbortSignal
): Promise<RelayResult> {
  // Parallelize independent pre-flight lookups (runtime settings, provider resolution,
  // model alias, and smart-routing check) into a single concurrent batch.
  const maybePinned = body.model.includes('/') || body.model.includes('::');
  const [, provider, resolvedAliasRaw, smartRoutingConfigured, preloadedProviders] = await Promise.all([
    getRuntimeSettings().catch(() => {}),
    resolveProvider(body.model),
    resolveModelAlias(body.model),
    isSmartRoutingConfigured(),
    maybePinned ? getAllProviders() : Promise.resolve(null),
  ]);

  const pinInfo =
    maybePinned && preloadedProviders
      ? parsePinnedProviderModel(body.model, preloadedProviders)
      : { pinnedProvider: null, modelName: body.model };

  if (pinInfo.pinnedDisabled) {
    throw new RelayError(
      `Provider "${pinInfo.pinnedName}" is disabled.`,
      'invalid_request_error',
      400
    );
  }

  const isPinned = Boolean(pinInfo.pinnedProvider);
  const resolvedRequestedModel = isPinned
    ? await resolveModelAlias(pinInfo.modelName)
    : resolvedAliasRaw;

  if (!provider) {
    throw new RelayError(
      `Unknown model: ${body.model}. Supported prefixes: gpt-, claude-, deepseek-, mimo-`,
      'invalid_request_error',
      400
    );
  }

  // If pinned via `provider/model` or `provider::model`, rewrite body.model to the
  // unwrapped model name and disable raw-body forwarding so upstream receives the clean model ID.
  const effectiveBody: RelayRequestBody =
    isPinned && resolvedRequestedModel !== body.model
      ? { ...body, model: resolvedRequestedModel }
      : body;
  const effectiveRawBody =
    isPinned && resolvedRequestedModel !== body.model ? undefined : rawBody;

  if (apiType === 'anthropicMessages') {
    if (!resolvedRequestedModel.toLowerCase().startsWith('claude-')) {
      throw new RelayError(
        `/v1/messages requires a claude-* model. Got ${body.model} (resolves to ${resolvedRequestedModel}).`,
        'invalid_request_error',
        400
      );
    }
  }

  if (apiType === 'responses' && provider.headerFormat === 'anthropic') {
    throw new RelayError(
      `Responses API is not supported for Anthropic-format providers (${provider.displayName}). Only OpenAI-compatible providers support /v1/responses.`,
      'invalid_request_error',
      400
    );
  }

  let effectiveProvider = provider;
  let allProvidersCache: Record<string, ProviderConfig> | null = preloadedProviders;
  let precomputedFallbackNames: string[] | null = null;

  if (smartRoutingConfigured && !isPinned) {
    try {
      const [routingDecision, allProviders] = await Promise.all([
        smartRoute(provider.name, resolvedRequestedModel),
        allProvidersCache ? Promise.resolve(allProvidersCache) : getAllProviders(),
      ]);
      allProvidersCache = allProviders;
      if (routingDecision.provider !== provider.name) {
        const reroutedProvider = allProviders[routingDecision.provider];
        if (reroutedProvider && reroutedProvider.enabled !== false) {
          console.log(`[smart-route] Rerouting ${provider.displayName} → ${reroutedProvider.displayName} (${routingDecision.reason})`);
          effectiveProvider = reroutedProvider;
        }
      }
      const smartFallbacks = routingDecision.fallbackChain
        .filter((name) => allProviders[name] && allProviders[name].enabled !== false && name !== effectiveProvider.name);
      precomputedFallbackNames = smartFallbacks;
      console.log(`[smart-route] Fallback chain: ${precomputedFallbackNames.join(' → ') || 'none'}`);
    } catch (e) {
      console.error('[smart-route] Failed, falling back to traditional failover:', e);
      try {
        precomputedFallbackNames = await adminConfig.getFallbackChain(
          effectiveProvider.name,
          effectiveProvider.fallbackProviders || effectiveProvider.fallbackProvider
        );
      } catch {
        precomputedFallbackNames = [];
      }
    }
  }

  // Lazy fallback resolver: only consults priority-rule providerOrder, automatic
  // multi-relay pool candidates (same model ordered by Tier -> WRR), and static
  // fallback chains when primary is rate-limited or fails.
  const loadFallbackNames = async (): Promise<string[]> => {
    if (precomputedFallbackNames !== null) {
      return precomputedFallbackNames;
    }
    if (isPinned) {
      precomputedFallbackNames = [];
      return [];
    }

    // 1. Priority rule providerOrder takes precedence when configured
    try {
      const rules = await adminConfig.getPriorityRules();
      const priorityRule = findMatchingPriorityRule(rules, resolvedRequestedModel.toLowerCase());
      if (priorityRule && priorityRule.providerOrder.length > 1) {
        const currentIndex = priorityRule.providerOrder.indexOf(effectiveProvider.name);
        const remaining = currentIndex >= 0
          ? priorityRule.providerOrder.slice(currentIndex + 1)
          : priorityRule.providerOrder.filter((name) => name !== effectiveProvider.name);
        if (remaining.length > 0) {
          allProvidersCache = allProvidersCache ?? (await getAllProviders());
          const resolved = remaining.filter((name) => allProvidersCache![name] && allProvidersCache![name].enabled !== false);
          if (resolved.length > 0) {
            console.log(`[priority-fallback] Using providerOrder: ${resolved.join(' → ')}`);
            precomputedFallbackNames = resolved;
            return resolved;
          }
        }
      }
    } catch {
      // Ignore priority rule lookup failures
    }

    // 2. Automatic same-model multi-relay pool (ordered by Tier -> WRR) + static fallback chain
    const merged: string[] = [];
    const seenFb = new Set<string>([effectiveProvider.name]);
    const pushUnique = (entry: string) => {
      const colonIdx = entry.indexOf(':');
      const pName = colonIdx >= 0 ? entry.slice(0, colonIdx) : entry;
      if (!seenFb.has(pName)) {
        merged.push(entry);
        seenFb.add(pName);
      }
    };

    try {
      allProvidersCache = allProvidersCache ?? (await getAllProviders());
      const poolPlan = resolveCandidateProvidersFromData(resolvedRequestedModel, allProvidersCache, null, {
        advanceCounter: true,
      });
      for (const candidate of poolPlan.candidates) {
        if (candidate.name !== effectiveProvider.name) {
          pushUnique(candidate.name);
        }
      }
    } catch {
      // Ignore pool lookup failures
    }

    const staticChain = await adminConfig.getFallbackChain(
      effectiveProvider.name,
      effectiveProvider.fallbackProviders || effectiveProvider.fallbackProvider
    );
    for (const entry of staticChain) {
      pushUnique(entry);
    }

    precomputedFallbackNames = merged;
    return merged;
  };

  let primaryResult: { result: RelayResult | null; lastError: Error | null } = { result: null, lastError: null };

  // Pre-flight: check rate limiter (token bucket + circuit breaker) — consumes 1 token.
  const rateLimitCheck = checkRateLimit(effectiveProvider.name);

  if (!rateLimitCheck.allowed) {
    const fallbackNames = await loadFallbackNames();
    // If no fallbacks are configured, fail immediately with 429
    if (fallbackNames.length === 0) {
      throw new RelayError(
        rateLimitCheck.reason || 'Rate limit exceeded',
        'rate_limit_error',
        429
      );
    }
    primaryResult.lastError = new Error(rateLimitCheck.reason || 'Rate limit exceeded');
  } else {
    // Select an API key
    const apiKey = await selectKey(effectiveProvider);
    if (apiKey) {
      // Retry with key rotation + exponential backoff
      const pool = await getKeyPool(effectiveProvider);
      const maxRetries = Math.min(pool.keys.length, 3);

      // Try primary provider with retries (with concurrency control).
      // Pass skipFirstRateLimit=true so attempt 0 does not double-consume a token.
      primaryResult = await withConcurrency(
        () => tryProviderWithRetries(
          effectiveProvider,
          effectiveBody,
          apiKey,
          maxRetries,
          apiType,
          smartRoutingConfigured,
          userAgent,
          effectiveRawBody,
          passthroughHeaders,
          clientSignal,
          true
        )
      );
      if (primaryResult.result) {
        return primaryResult.result;
      }
    } else {
      primaryResult.lastError = new Error(`No API keys configured for provider: ${effectiveProvider.displayName}`);
    }
  }

  const fallbackNames = await loadFallbackNames();
  const errors: { provider: string; error: string }[] = [
    { provider: effectiveProvider.displayName, error: primaryResult.lastError?.message || 'unknown error' },
  ];

  const attemptedProviders = new Set<string>([effectiveProvider.name]);
  const allProviders = fallbackNames.length > 0 ? (allProvidersCache ?? (await getAllProviders())) : {};

  for (const fbEntry of fallbackNames) {
    // Parse "provider:model" format — model is optional
    const colonIdx = fbEntry.indexOf(':');
    const fbName = colonIdx >= 0 ? fbEntry.slice(0, colonIdx) : fbEntry;
    const explicitModel = colonIdx >= 0 ? fbEntry.slice(colonIdx + 1) : null;

    const fbProvider = allProviders[fbName];
    if (!fbProvider) {
      console.warn(`[fallback] Unknown provider: ${fbName}, skipping`);
      errors.push({ provider: fbName, error: 'Unknown provider' });
      continue;
    }

    if (fbProvider.enabled === false) {
      console.warn(`[fallback] Provider ${fbProvider.displayName} is disabled, skipping`);
      continue;
    }

    if (attemptedProviders.has(fbProvider.name)) {
      console.warn(`[fallback] Provider ${fbProvider.displayName} already attempted in this request, skipping to avoid loop`);
      continue;
    }
    attemptedProviders.add(fbProvider.name);

    console.log(`Trying fallback: ${fbProvider.displayName}${explicitModel ? ` (model: ${explicitModel})` : ''} (after ${effectiveProvider.displayName} failed)`);
    const fbKey = await selectKey(fbProvider);
    if (!fbKey) {
      console.warn(`[fallback] ${fbProvider.displayName} has no API keys (env: ${fbProvider.envKeyField})`);
      errors.push({ provider: fbProvider.displayName, error: 'No API keys configured' });
      continue;
    }
    const fbPool = await getKeyPool(fbProvider);
    const fbMaxRetries = Math.min(fbPool.keys.length, 3);
    if (fbMaxRetries === 0) {
      console.warn(`[fallback] ${fbProvider.displayName} pool is empty, skipping`);
      errors.push({ provider: fbProvider.displayName, error: 'Key pool empty' });
      continue;
    }

    // If an explicit model was specified in the fallback entry, override the request model
    const fbBody = explicitModel ? { ...effectiveBody, model: explicitModel } : effectiveBody;

    // Skip Anthropic-format providers for Responses API or Gemini Native (unsupported)
    if ((apiType === 'responses' || apiType === 'geminiNative') && fbProvider.headerFormat === 'anthropic') {
      console.warn(`[fallback] ${fbProvider.displayName} does not support ${apiType}, skipping`);
      errors.push({ provider: fbProvider.displayName, error: `${apiType} not supported (Anthropic format)` });
      continue;
    }

    // Supported fallback to non-Anthropic format via request translation.

    const fbResult = await withConcurrency(
      () => tryProviderWithRetries(fbProvider, fbBody, fbKey, fbMaxRetries, apiType, smartRoutingConfigured, userAgent, undefined, passthroughHeaders, clientSignal)
    );
    if (fbResult.result) {
      recordFailoverSaved({
        model: resolvedRequestedModel,
        fromProvider: effectiveProvider.name,
        toProvider: fbProvider.name,
        reason: primaryResult.lastError?.message,
      });
      return fbResult.result;
    }
    errors.push({ provider: fbProvider.displayName, error: fbResult.lastError?.message || 'unknown error' });
  }

  // All providers failed — report every error
  const detail = errors.map(e => `${e.provider}: ${e.error}`).join('; ');
  throw new RelayError(
    `All providers failed — ${detail}`,
    'server_error',
    502
  );
}

/**
 * Try a provider with retries. Returns RelayResult on success, null if all retries failed.
 */
async function tryProviderWithRetries(
  provider: ProviderConfig,
  body: RelayRequestBody,
  initialKey: ApiKey | null,
  maxRetries: number,
  apiType: RelayApiType = 'chat',
  smartRoutingConfigured = false,
  userAgent?: string,
  // Original request text. When the outgoing body would be byte-identical to
  // it (no model rewrite / transform / stream_options injection), it is
  // forwarded as-is to skip a costly JSON.stringify of large bodies across
  // Cloudflare (10ms CPU budget), Vercel (Active CPU/memory), and Node.js.
  // Only supplied for the primary attempt; fallbacks may remap the model.
  rawBody?: string,
  passthroughHeaders?: Record<string, string>,
  clientSignal?: AbortSignal,
  skipFirstRateLimit = false
): Promise<{ result: RelayResult | null; lastError: Error | null }> {
  let currentKey = initialKey;
  let lastError: Error | null = null;

  const isAnthropic = provider.headerFormat === 'anthropic';
  const isGeminiUpstream = apiType === 'geminiNative' && isGeminiNativeProvider(provider);
  const geminiTranslatedFromOpenAI = apiType === 'geminiNative' && !isGeminiUpstream;

  if (apiType === 'geminiNative' && isAnthropic) {
    return {
      result: null,
      lastError: new Error(`Gemini native protocol cannot target Anthropic-format provider (${provider.displayName})`),
    };
  }

  // Resolve target model, alias, and upstream mapping once per provider (not per retry).
  const targetModel = await resolveFallbackModel(body.model, provider.name);
  const resolvedAlias = await resolveModelAlias(targetModel);
  const resolvedModel = resolveUpstreamModel(resolvedAlias, provider);

  const alreadyIncludesUsage =
    typeof (body as ChatCompletionRequest).stream_options === 'object' &&
    (body as ChatCompletionRequest).stream_options !== null &&
    ((body as ChatCompletionRequest).stream_options as Record<string, unknown>).include_usage === true;
  const injectStreamOptions =
    apiType === 'chat' && !!body.stream && !isAnthropic && !isCloudflareSync() && !alreadyIncludesUsage;

  const rawPayload =
    rawBody &&
    isRawForwardEligible({
      apiType,
      isAnthropicProvider: isAnthropic,
      isGeminiNativeProvider: isGeminiUpstream,
      modelChanged: resolvedModel !== body.model,
      injectStreamOptions,
    })
      ? rawBody
      : undefined;

  // Build transformed request body only when rawPayload cannot be forwarded directly.
  let requestBody: Record<string, unknown> = body as unknown as Record<string, unknown>;
  if (!rawPayload) {
    if (apiType === 'geminiNative') {
      const geminiReq = body as GeminiNativeRelayRequest;
      if (isGeminiUpstream) {
        requestBody = geminiReq.geminiBody;
      } else {
        requestBody = transformGeminiToOpenAI(geminiReq.geminiBody, resolvedModel, !!geminiReq.stream);
      }
    } else if (apiType === 'responses') {
      requestBody = { ...body, model: resolvedModel };
    } else if (apiType === 'anthropicMessages') {
      if (isAnthropic) {
        requestBody = { ...body, model: resolvedModel };
      } else {
        requestBody = transformAnthropicToOpenAI({ ...(body as AnthropicMessagesRequest), model: resolvedModel });
        if (body.stream) {
          const existingOpts = typeof requestBody.stream_options === 'object' && requestBody.stream_options !== null ? requestBody.stream_options : {};
          requestBody.stream_options = { include_usage: true, ...existingOpts };
        }
      }
    } else {
      const chatBody = body as ChatCompletionRequest;
      const bodyWithResolvedModel: Record<string, unknown> = { ...chatBody, model: resolvedModel };
      if (injectStreamOptions) {
        const existingOpts = typeof chatBody.stream_options === 'object' && chatBody.stream_options !== null ? chatBody.stream_options : {};
        bodyWithResolvedModel.stream_options = { include_usage: true, ...existingOpts };
      }
      requestBody = isAnthropic ? transformToAnthropic(bodyWithResolvedModel as ChatCompletionRequest) : bodyWithResolvedModel;
    }
  }

  let url: string;
  try {
    url =
      apiType === 'geminiNative'
        ? isGeminiUpstream
          ? getUpstreamGeminiUrl(provider, resolvedModel, !!body.stream)
          : getUpstreamUrl(provider)
        : apiType === 'responses'
          ? getUpstreamResponsesUrl(provider)
          : getUpstreamUrl(provider);
  } catch (error) {
    return { result: null, lastError: error instanceof Error ? error : new Error(String(error)) };
  }

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (clientSignal?.aborted) {
      throw new RelayError('Client disconnected.', 'client_closed_request', 499);
    }

    // Exponential backoff between retries (skip on first attempt)
    if (attempt > 0) {
      await backoffSleep(attempt - 1);
    }

    // Re-check circuit breaker / token bucket before retries (and fallback attempt 0);
    // primary attempt 0 already consumed its token in relayRequest pre-flight.
    if (!(attempt === 0 && skipFirstRateLimit)) {
      const retryCheck = checkRateLimit(provider.name);
      if (!retryCheck.allowed) {
        lastError = new Error(retryCheck.reason || 'Rate limit exceeded');
        if (retryCheck.circuitOpen) break;
        continue;
      }
    }

    // Select an API key if needed
    if (!currentKey) {
      currentKey = await selectKey(provider);
      if (!currentKey) {
        lastError = new Error(`No API keys configured for provider: ${provider.displayName}`);
        continue;
      }
    }

    const startTime = Date.now();
    try {
      const { response: upstreamResponse, abortUpstream } = await fetchUpstreamWithUserAgentCandidates({
        provider,
        apiKey: currentKey.key,
        isStream: !!body.stream,
        clientUserAgent: userAgent,
        url,
        body: requestBody,
        rawPayload,
        passthroughHeaders,
        clientSignal,
        headerFormatOverride: isGeminiUpstream ? 'gemini' : undefined,
      });

      const latencyMs = Date.now() - startTime;

      // 429 → intelligent triage: quota exhaustion -> exhausted; otherwise Retry-After / exponential cooldown
      if (upstreamResponse.status === 429) {
        const retryAfterHeader = typeof upstreamResponse.headers?.get === 'function'
          ? upstreamResponse.headers.get('retry-after')
          : null;
        const snippet = await readErrorSnippet(upstreamResponse);
        abortUpstream();
        if (isQuotaExhaustedSnippet(snippet)) {
          const reason = `Quota exhausted (429): ${snippet.slice(0, 120)}`;
          markKeyStatus(provider.name, currentKey, 'exhausted', reason);
          recordError(provider.name, currentKey.hash, 402, reason);
          if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, 402);
          lastError = new Error(reason);
        } else {
          const cbOutcome = record429(provider.name);
          notifyCircuitOpened(provider.name, cbOutcome, 'Rate limited by upstream (HTTP 429)');
          markCooldown(currentKey, { is429: true, retryAfterHeader });
          recordError(provider.name, currentKey.hash, 429, 'Rate limited by upstream');
          if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, 429);
          lastError = new Error('Rate limited by upstream');
          if (cbOutcome.state === 'open') break;
        }
        const nextKey = await selectKey(provider);
        if (!nextKey) break;
        if (nextKey.hash !== currentKey.hash) {
          currentKey = nextKey;
        }
        continue;
      }

      // 402 → quota / balance exhausted: immediately quarantine key and emit alert
      if (upstreamResponse.status === 402) {
        const snippet = await readErrorSnippet(upstreamResponse);
        abortUpstream();
        const reason = snippet ? `Balance/quota exhausted (402): ${snippet.slice(0, 120)}` : 'Balance/quota exhausted (HTTP 402)';
        markKeyStatus(provider.name, currentKey, 'exhausted', reason);
        recordError(provider.name, currentKey.hash, 402, reason);
        if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, 402);
        lastError = new Error(reason);
        const nextKey = await selectKey(provider);
        if (!nextKey) break;
        currentKey = nextKey;
        continue;
      }

      // 401 → invalid/revoked key: immediately quarantine key and emit alert
      if (upstreamResponse.status === 401) {
        const snippet = await readErrorSnippet(upstreamResponse);
        abortUpstream();
        const reason = snippet ? `Auth failed (401): ${snippet.slice(0, 120)}` : 'Auth failed — key invalid or revoked (HTTP 401)';
        markKeyStatus(provider.name, currentKey, 'invalid', reason);
        recordError(provider.name, currentKey.hash, 401, reason);
        if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, 401);
        lastError = new Error('Auth failed — key invalid or expired');
        const nextKey = await selectKey(provider);
        if (!nextKey) break;
        currentKey = nextKey;
        continue;
      }

      // 403 → check if quota exhausted; otherwise cooldown and rotate
      if (upstreamResponse.status === 403) {
        const snippet = await readErrorSnippet(upstreamResponse);
        abortUpstream();
        if (isQuotaExhaustedSnippet(snippet)) {
          const reason = `Quota exhausted (403): ${snippet.slice(0, 120)}`;
          markKeyStatus(provider.name, currentKey, 'exhausted', reason);
          recordError(provider.name, currentKey.hash, 403, reason);
          lastError = new Error(reason);
        } else {
          markCooldown(currentKey);
          recordError(provider.name, currentKey.hash, 403, 'Auth failed — key forbidden or model restricted');
          lastError = new Error('Auth failed — key invalid or expired');
        }
        if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, 403);
        const nextKey = await selectKey(provider);
        if (!nextKey) break;
        if (nextKey.hash !== currentKey.hash) {
          currentKey = nextKey;
        }
        continue;
      }

      // 5xx → count toward provider circuit breaker, cooldown key, and try next key
      if (upstreamResponse.status >= 500) {
        await cancelResponseBody(upstreamResponse);
        abortUpstream();
        const reason = `Upstream server error (HTTP ${upstreamResponse.status})`;
        const cbOutcome = record5xx(provider.name, upstreamResponse.status, reason);
        notifyCircuitOpened(provider.name, cbOutcome, reason);
        markCooldown(currentKey);
        recordError(provider.name, currentKey.hash, upstreamResponse.status, 'Upstream server error');
        if (smartRoutingConfigured) recordProviderResult(provider.name, false, latencyMs, upstreamResponse.status);
        lastError = new Error(reason);
        if (cbOutcome.state === 'open') break;
        const nextKey = await selectKey(provider);
        if (!nextKey) break;
        if (nextKey.hash !== currentKey.hash) {
          currentKey = nextKey;
          continue;
        }
        continue;
      }

      // Success → record in rate limiter & reset key 429 backoff streak
      recordKeySuccess(currentKey);
      recordSuccess(provider.name);

      if (smartRoutingConfigured) {
        recordProviderResult(provider.name, true, latencyMs, upstreamResponse.status);
      }

      // NOTE: Usage tracking is done in the route handler, not here.
      // This avoids double-counting for non-streaming responses.

      return {
        result: {
          response: upstreamResponse,
          provider,
          apiKey: currentKey,
          ...(geminiTranslatedFromOpenAI ? { geminiTranslatedFromOpenAI: true } : {}),
          abortUpstream,
        },
        lastError,
      };
    } catch (error) {
      if (error instanceof ClientDisconnectedError) {
        throw new RelayError('Client disconnected.', 'client_closed_request', 499);
      }
      lastError = error instanceof Error ? error : new Error(String(error));
      if (smartRoutingConfigured) recordProviderResult(provider.name, false, Date.now() - startTime);
      if (error instanceof UpstreamTimeoutError) {
        const timeoutReason = `Upstream timeout after ${error.timeoutMs}ms`;
        const cbOutcome = record5xx(provider.name, 504, timeoutReason);
        notifyCircuitOpened(provider.name, cbOutcome, timeoutReason);
        if (currentKey) {
          markCooldown(currentKey);
          recordError(provider.name, currentKey.hash, 504, timeoutReason);
        }
        // When RELAY_FALLBACK_ON_TIMEOUT=true (useful with short custom TTFB
        // timeouts on 300s Vercel Fluid Compute / VPS / 90s CF), fall through
        // to let relayRequest try the next fallback provider. Otherwise fail
        // fast with structured 504 before platform limits kill the function.
        if (shouldFallbackOnTimeout()) {
          return { result: null, lastError };
        }
        throw new RelayError(
          `${provider.displayName} timed out after ${error.timeoutMs}ms while waiting for upstream response.`,
          'upstream_error',
          504
        );
      }
      if (currentKey) {
        markCooldown(currentKey);
        const nextKey = await selectKey(provider);
        if (nextKey && nextKey.hash !== currentKey.hash) {
          currentKey = nextKey;
          continue;
        }
      }
    }
  }

  return { result: null, lastError };
}
