// ============================================================
// AI API Relay — Provider Resolver
// ============================================================

import type { ProviderConfig } from './types';
import { PROVIDERS } from './registry';
import { getDefaultConfigStore } from '../config-store';
import { findMatchingPriorityRule, type PriorityRule } from '../admin/priority-rules-core';
import { getProviderOverrides } from '../admin/admin-config';
import { isCloudflareSync } from '../cf-env';

/**
 * Model alias mapping — lets users request common names that get
 * transparently rewritten to the actual upstream model ID.
 */
const MODEL_ALIASES: Record<string, string> = {
  'gpt-best': 'gpt-6.2-astra',
  'gpt-latest': 'gpt-6.2-sol',
  'gpt-fast': 'gpt-6-luna',
  'claude-best': 'claude-fable-5-2',
  'claude-opus': 'claude-opus-5-5',
  'claude-sonnet': 'claude-sonnet-5-5',
  'claude-fast': 'claude-haiku-5-5',
  'gemini-best': 'gemini-4-neon',
  'gemini-latest': 'gemini-4-argon',
  'gemini-fast': 'gemini-4-hydrogen',
  'deepseek-fast': 'deepseek-flash',
  'deepseek-pro': 'deepseek-v4-pro',
};

/**
 * Resolve a model alias to its actual model name.
 * Returns the original name if no alias exists.
 */
export async function resolveModelAlias(model: string, forceRefresh = false): Promise<string> {
  const original = model;
  let requested = model.toLowerCase();
  const seen = new Set<string>();
  try {
    const store = getDefaultConfigStore();
    const config = await store.getModelAliases();
    for (let depth = 0; depth < 5; depth++) {
      if (seen.has(requested)) return original;
      seen.add(requested);
      const next = config.aliases[requested] || MODEL_ALIASES[requested];
      if (!next) return depth === 0 ? original : requested;
      requested = next.toLowerCase();
    }
    return original;
  } catch {
    return MODEL_ALIASES[requested] || model;
  }
}

/**
 * Resolve which provider a model name belongs to.
 * Automatically resolves aliases before matching.
 * Returns null if no provider matches.
 */
interface PrefixIndexEntry {
  lowerPrefix: string;
  isWildcard: boolean;
  provider: ProviderConfig;
}

interface ProviderLookupIndex {
  exactModels: Map<string, ProviderConfig>;
  exactPrefixes: Map<string, ProviderConfig>;
  wildcardPrefixes: PrefixIndexEntry[]; // sorted descending by prefix length
}

function isWildcardPrefix(lowerPrefix: string): boolean {
  const last = lowerPrefix.charCodeAt(lowerPrefix.length - 1);
  // '-', '.', '_', '/', ':'
  return last === 45 || last === 46 || last === 95 || last === 47 || last === 58;
}

function buildProviderLookupIndex(allProviders: Record<string, ProviderConfig>): ProviderLookupIndex {
  const exactModels = new Map<string, ProviderConfig>();
  const exactPrefixes = new Map<string, ProviderConfig>();
  const wildcardPrefixes: PrefixIndexEntry[] = [];

  const values = Object.values(allProviders).filter((p) => p.enabled !== false);
  // Sort by tier ascending (1 < 2 < 3, default 2) so lower-tier (cheaper) providers win lookup
  values.sort((a, b) => (a.tier ?? 2) - (b.tier ?? 2));
  // Custom providers take precedence on exact model matches within the same tier.
  // Register declared `models` before `modelMapping` keys so fallback mappings
  // (e.g. xiaomi mapping mimo-v2.6-flash-coding) never hijack another provider's primary model.
  for (const provider of values) {
    if (!provider.isCustom || !provider.models) continue;
    for (const m of provider.models) {
      if (m.id) {
        const key = m.id.toLowerCase();
        if (!exactModels.has(key)) exactModels.set(key, provider);
      }
    }
  }
  for (const provider of values) {
    if (provider.isCustom || !provider.models) continue;
    for (const m of provider.models) {
      if (m.id) {
        const key = m.id.toLowerCase();
        if (!exactModels.has(key)) exactModels.set(key, provider);
      }
    }
  }
  for (const provider of values) {
    if (!provider.isCustom || !provider.modelMapping) continue;
    for (const mappedKey of Object.keys(provider.modelMapping)) {
      const key = mappedKey.toLowerCase();
      if (!exactModels.has(key)) exactModels.set(key, provider);
    }
  }

  for (const provider of values) {
    for (const prefix of provider.modelPrefixes) {
      const lowerPrefix = prefix.toLowerCase();
      if (!lowerPrefix) continue;
      if (isWildcardPrefix(lowerPrefix)) {
        wildcardPrefixes.push({ lowerPrefix, isWildcard: true, provider });
      } else {
        const existing = exactPrefixes.get(lowerPrefix);
        if (!existing) exactPrefixes.set(lowerPrefix, provider);
      }
    }
  }
  // Sort by tier ascending first, then longest wildcard prefix first
  wildcardPrefixes.sort((a, b) => {
    const tierDiff = (a.provider.tier ?? 2) - (b.provider.tier ?? 2);
    if (tierDiff !== 0) return tierDiff;
    return b.lowerPrefix.length - a.lowerPrefix.length;
  });

  return { exactModels, exactPrefixes, wildcardPrefixes };
}

const PROVIDERS_CACHE_TTL_MS = 60_000;
const PROVIDERS_ERROR_TTL_MS = 5_000;

const sharedProvidersCache: {
  providers: Record<string, ProviderConfig> | null;
  index: ProviderLookupIndex | null;
  expiresAt: number;
  inflight: Promise<Record<string, ProviderConfig>> | null;
} = ((globalThis as any).__aiRelayProvidersCache ??= {
  providers: null,
  index: null,
  expiresAt: 0,
  inflight: null,
});

export async function getAllProviders(forceRefresh = false): Promise<Record<string, ProviderConfig>> {
  const now = Date.now();
  const allowSingleflight = !forceRefresh && !isCloudflareSync();
  if (!forceRefresh && sharedProvidersCache.providers && now < sharedProvidersCache.expiresAt) {
    return sharedProvidersCache.providers;
  }
  if (allowSingleflight && sharedProvidersCache.inflight) {
    return sharedProvidersCache.inflight;
  }
  const loadPromise = (async () => {
    try {
      const store = getDefaultConfigStore();
      const [custom, overrides] = await Promise.all([
        store.getProviders(forceRefresh),
        getProviderOverrides(forceRefresh).catch(() => ({} as Record<string, Partial<ProviderConfig>>)),
      ]);
      const merged: Record<string, ProviderConfig> = {};
      for (const [name, config] of Object.entries(PROVIDERS)) {
        const ov = overrides[name];
        merged[name] = ov ? { ...config, ...ov } : config;
      }
      for (const [name, config] of Object.entries(custom)) {
        const ov = overrides[name];
        merged[name] = {
          ...config,
          ...(ov || {}),
          isCustom: true,
        };
      }
      sharedProvidersCache.providers = merged;
      sharedProvidersCache.index = buildProviderLookupIndex(merged);
      sharedProvidersCache.expiresAt = Date.now() + PROVIDERS_CACHE_TTL_MS;
      return merged;
    } catch (err) {
      console.error('[getAllProviders] Error loading custom providers:', err);
      const fallback = sharedProvidersCache.providers ?? { ...PROVIDERS };
      sharedProvidersCache.providers = fallback;
      sharedProvidersCache.index = sharedProvidersCache.index ?? buildProviderLookupIndex(fallback);
      sharedProvidersCache.expiresAt = Date.now() + PROVIDERS_ERROR_TTL_MS;
      return fallback;
    }
  })();

  if (allowSingleflight) {
    sharedProvidersCache.inflight = loadPromise;
  }
  try {
    return await loadPromise;
  } finally {
    if (allowSingleflight && sharedProvidersCache.inflight === loadPromise) {
      sharedProvidersCache.inflight = null;
    }
  }
}

export function clearProvidersCache(): void {
  sharedProvidersCache.providers = null;
  sharedProvidersCache.index = null;
  sharedProvidersCache.expiresAt = 0;
  sharedProvidersCache.inflight = null;
}

/**
 * Whether a provider can serve the given (already alias-resolved, lower-cased)
 * model. Mirrors the matching used by resolveProvider: an exact model-id match
 * in the provider's `models` list, or a prefix match against `modelPrefixes`
 * (wildcard prefixes end with -/./_///:; otherwise the prefix must equal the model).
 *
 * Used by smart routing to restrict the candidate pool to providers that
 * actually support the requested model, rather than every configured provider.
 */
export function providerSupportsModel(provider: ProviderConfig, lowerModel: string): boolean {
  if (provider.enabled === false) return false;
  if (provider.models) {
    for (const m of provider.models) {
      if (m.id && m.id.toLowerCase() === lowerModel) return true;
    }
  }
  if (provider.modelMapping) {
    for (const mappedKey of Object.keys(provider.modelMapping)) {
      if (mappedKey.toLowerCase() === lowerModel) return true;
    }
  }
  for (const prefix of provider.modelPrefixes) {
    const lowerPrefix = prefix.toLowerCase();
    const isWildcard =
      lowerPrefix.endsWith('-') ||
      lowerPrefix.endsWith('.') ||
      lowerPrefix.endsWith('_') ||
      lowerPrefix.endsWith('/') ||
      lowerPrefix.endsWith(':');
    if (isWildcard) {
      if (lowerModel.startsWith(lowerPrefix)) return true;
    } else if (lowerModel === lowerPrefix) {
      return true;
    }
  }
  return false;
}

/**
 * Parse explicit provider pinning syntax:
 *   - `provider::model` (always unambiguous, works for built-in and custom providers)
 *   - `provider/model`  (pins when `provider` exists and is custom, or when no other
 *                        provider claims `${provider}/` in its modelPrefixes such as OpenRouter)
 */
export function parsePinnedProviderModel(
  model: string,
  allProviders: Record<string, ProviderConfig>
): {
  pinnedProvider: ProviderConfig | null;
  pinnedName?: string;
  pinnedDisabled?: boolean;
  modelName: string;
} {
  const doubleColonIdx = model.indexOf('::');
  if (doubleColonIdx > 0 && doubleColonIdx < model.length - 2) {
    const candidateName = model.slice(0, doubleColonIdx).trim();
    const restModel = model.slice(doubleColonIdx + 2).trim();
    const target = allProviders[candidateName];
    if (target && restModel) {
      if (target.enabled === false) {
        return { pinnedProvider: null, pinnedName: candidateName, pinnedDisabled: true, modelName: restModel };
      }
      return { pinnedProvider: target, pinnedName: candidateName, modelName: restModel };
    }
  }

  const slashIdx = model.indexOf('/');
  if (slashIdx > 0 && slashIdx < model.length - 1) {
    const candidateName = model.slice(0, slashIdx).trim();
    const restModel = model.slice(slashIdx + 1).trim();
    const target = allProviders[candidateName];
    if (target && restModel) {
      const prefixWithSlash = `${candidateName.toLowerCase()}/`;
      const claimedByOther = Object.values(allProviders).some(
        (p) =>
          p.name !== candidateName &&
          p.enabled !== false &&
          p.modelPrefixes.some((pf) => pf.toLowerCase() === prefixWithSlash)
      );
      if (target.isCustom || !claimedByOther) {
        if (target.enabled === false) {
          return { pinnedProvider: null, pinnedName: candidateName, pinnedDisabled: true, modelName: restModel };
        }
        return { pinnedProvider: target, pinnedName: candidateName, modelName: restModel };
      }
    }
  }

  return { pinnedProvider: null, modelName: model };
}

/** Shared weighted round-robin counters across route bundles (on globalThis). */
const poolRotationCounters: Map<string, number> = ((globalThis as any).__aiRelayPoolCounters ??=
  new Map<string, number>());

export function __resetPoolRotationCountersForTests(): void {
  poolRotationCounters.clear();
}

/**
 * Rotate a same-tier provider list using weighted round-robin while returning
 * all remaining providers in deterministic failover order.
 */
function orderSameTierCandidates(
  bucketKey: string,
  candidates: ProviderConfig[],
  advanceCounter: boolean
): ProviderConfig[] {
  if (candidates.length <= 1) return candidates;

  // Preserve legacy custom-before-builtin preference when all providers share
  // default tier 2 with default weight 1 and mix custom + built-in providers.
  const hasExplicitTierOrWeight = candidates.some(
    (p) => p.tier !== undefined || (typeof p.weight === 'number' && p.weight > 1)
  );
  const customOnly = candidates.filter((p) => p.isCustom);
  const builtinOnly = candidates.filter((p) => !p.isCustom);
  if (!hasExplicitTierOrWeight && customOnly.length > 0 && builtinOnly.length > 0) {
    return [
      ...orderSameTierCandidates(`${bucketKey}:custom`, customOnly, advanceCounter),
      ...orderSameTierCandidates(`${bucketKey}:builtin`, builtinOnly, advanceCounter),
    ];
  }

  // Build weighted slot list (clamped 1..20 per provider to bound memory)
  const weightedSlots: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const w = Math.min(20, Math.max(1, Math.round(candidates[i].weight ?? 1)));
    for (let k = 0; k < w; k++) {
      weightedSlots.push(i);
    }
  }

  const counter = poolRotationCounters.get(bucketKey) ?? 0;
  const startProviderIdx = weightedSlots[counter % weightedSlots.length];
  if (advanceCounter) {
    poolRotationCounters.set(bucketKey, (counter + 1) % weightedSlots.length);
  }

  const ordered: ProviderConfig[] = [candidates[startProviderIdx]];
  for (let offset = 1; offset < candidates.length; offset++) {
    ordered.push(candidates[(startProviderIdx + offset) % candidates.length]);
  }
  return ordered;
}

/**
 * Resolve ALL candidate providers capable of serving a model, ordered by:
 *   1. Explicit pinning (`provider/model` or `provider::model`)
 *   2. Priority Rules (`providerOrder`)
 *   3. Tier ascending (`tier: 1` cheap/promo → `tier: 2` regular → `tier: 3` official/backup)
 *   4. Weighted round-robin within each tier
 */
export function resolveCandidateProvidersFromData(
  rawOrResolvedModel: string,
  allProviders: Record<string, ProviderConfig>,
  priorityRules?: PriorityRule[] | null,
  options?: { advanceCounter?: boolean }
): {
  candidates: ProviderConfig[];
  effectiveModel: string;
  pinned: boolean;
  pinnedDisabled?: boolean;
  pinnedName?: string;
} {
  const pin = parsePinnedProviderModel(rawOrResolvedModel, allProviders);
  if (pin.pinnedDisabled) {
    return {
      candidates: [],
      effectiveModel: pin.modelName,
      pinned: true,
      pinnedDisabled: true,
      pinnedName: pin.pinnedName,
    };
  }
  if (pin.pinnedProvider) {
    return {
      candidates: [pin.pinnedProvider],
      effectiveModel: pin.modelName,
      pinned: true,
      pinnedName: pin.pinnedName,
    };
  }

  const lowerModel = rawOrResolvedModel.toLowerCase();
  const advanceCounter = options?.advanceCounter ?? false;
  const seen = new Set<string>();
  const ordered: ProviderConfig[] = [];

  // 1. Priority rules first
  if (priorityRules && priorityRules.length > 0) {
    const priorityRule = findMatchingPriorityRule(priorityRules, lowerModel);
    if (priorityRule) {
      for (const pName of priorityRule.providerOrder) {
        const prov = allProviders[pName];
        if (prov && prov.enabled !== false && !seen.has(prov.name)) {
          ordered.push(prov);
          seen.add(prov.name);
        }
      }
    }
  }

  const supporting = Object.values(allProviders).filter(
    (p) => !seen.has(p.name) && providerSupportsModel(p, lowerModel)
  );

  // Within each tier, keep exact-model / exact-prefix matches ahead of shorter wildcard
  // prefixes when they differ in specificity, while still applying WRR across peer relays.
  const matchSpecificity = (p: ProviderConfig): number => {
    if (p.models?.some((m) => m.id?.toLowerCase() === lowerModel)) return 2;
    if (p.modelMapping && Object.keys(p.modelMapping).some((k) => k.toLowerCase() === lowerModel)) return 2;
    if (p.modelPrefixes.some((pf) => pf.toLowerCase() === lowerModel)) return 2;
    return 1;
  };

  // Group by tier (1, 2, 3)
  const byTier: Record<1 | 2 | 3, ProviderConfig[]> = { 1: [], 2: [], 3: [] };
  for (const p of supporting) {
    const tier: 1 | 2 | 3 = p.tier === 1 || p.tier === 3 ? p.tier : 2;
    byTier[tier].push(p);
  }

  for (const tier of [1, 2, 3] as const) {
    const bucket = byTier[tier];
    if (bucket.length === 0) continue;
    const exactBucket = bucket.filter((p) => matchSpecificity(p) === 2).sort((a, b) => a.name.localeCompare(b.name));
    const wildcardBucket = bucket.filter((p) => matchSpecificity(p) === 1).sort((a, b) => a.name.localeCompare(b.name));
    const rotated = [
      ...orderSameTierCandidates(`${lowerModel}:t${tier}:exact`, exactBucket, advanceCounter),
      ...orderSameTierCandidates(`${lowerModel}:t${tier}:wild`, wildcardBucket, advanceCounter),
    ];
    for (const p of rotated) {
      ordered.push(p);
      seen.add(p.name);
    }
  }

  return {
    candidates: ordered,
    effectiveModel: rawOrResolvedModel,
    pinned: false,
  };
}

export async function resolveCandidateProviders(
  model: string,
  options?: { advanceCounter?: boolean }
): Promise<{
  candidates: ProviderConfig[];
  effectiveModel: string;
  pinned: boolean;
  pinnedDisabled?: boolean;
  pinnedName?: string;
}> {
  const store = getDefaultConfigStore();
  const [allProviders, priorityRules] = await Promise.all([
    getAllProviders(),
    store.getPriorityRules().catch(() => [] as PriorityRule[]),
  ]);

  // Check pinning BEFORE alias resolution so `site_a/claude-sonnet` resolves alias after stripping prefix
  const pin = parsePinnedProviderModel(model, allProviders);
  if (pin.pinnedDisabled) {
    return {
      candidates: [],
      effectiveModel: pin.modelName,
      pinned: true,
      pinnedDisabled: true,
      pinnedName: pin.pinnedName,
    };
  }
  if (pin.pinnedProvider) {
    const resolvedInner = await resolveModelAlias(pin.modelName);
    return {
      candidates: [pin.pinnedProvider],
      effectiveModel: resolvedInner,
      pinned: true,
      pinnedName: pin.pinnedName,
    };
  }

  const resolved = await resolveModelAlias(model);
  return resolveCandidateProvidersFromData(resolved, allProviders, priorityRules, options);
}

/**
 * Synchronous provider resolution using pre-fetched providers & priority rules
 * plus the precomputed O(1) exact model index.
 */
export function resolveProviderFromData(
  lowerModel: string,
  allProviders: Record<string, ProviderConfig>,
  priorityRules?: PriorityRule[] | null
): ProviderConfig | null {
  const pin = parsePinnedProviderModel(lowerModel, allProviders);
  if (pin.pinnedDisabled) return null;
  if (pin.pinnedProvider) return pin.pinnedProvider;

  if (priorityRules && priorityRules.length > 0) {
    const priorityRule = findMatchingPriorityRule(priorityRules, lowerModel);
    if (priorityRule) {
      const preferred = priorityRule.providerOrder.find(
        (providerName) => allProviders[providerName] && allProviders[providerName].enabled !== false
      );
      if (preferred) return allProviders[preferred];
    }
  }

  // Use precomputed index when resolving against the current cached provider table
  const index =
    sharedProvidersCache.providers === allProviders && sharedProvidersCache.index
      ? sharedProvidersCache.index
      : buildProviderLookupIndex(allProviders);

  const exactModelHit = index.exactModels.get(lowerModel);
  const exactPrefixHit = index.exactPrefixes.get(lowerModel);
  const exactPrefixLen = exactPrefixHit ? lowerModel.length : 0;

  // Check wildcard prefixes: a wildcard only beats exactPrefixHit if it has a strictly
  // better (lower) tier OR longer prefix.
  let wildcardHit: ProviderConfig | null = null;
  for (let i = 0; i < index.wildcardPrefixes.length; i++) {
    const entry = index.wildcardPrefixes[i];
    if (lowerModel.startsWith(entry.lowerPrefix)) {
      if (!wildcardHit) {
        wildcardHit = entry.provider;
      } else if ((entry.provider.tier ?? 2) < (wildcardHit.tier ?? 2)) {
        wildcardHit = entry.provider;
      }
    }
  }

  const bestExact = exactModelHit ?? exactPrefixHit ?? null;
  if (bestExact) {
    if (wildcardHit && (wildcardHit.tier ?? 2) < (bestExact.tier ?? 2)) {
      return wildcardHit;
    }
    if (!exactModelHit && exactPrefixHit && wildcardHit && (wildcardHit.tier ?? 2) === (exactPrefixHit.tier ?? 2)) {
      // At equal tier, exact prefix match wins over shorter wildcard prefix (e.g. mimo-v2.6-flash-coding vs mimo-)
      const bestWildcardLen = index.wildcardPrefixes.find(
        (e) => e.provider === wildcardHit && lowerModel.startsWith(e.lowerPrefix)
      )?.lowerPrefix.length ?? 0;
      if (bestWildcardLen > exactPrefixLen) {
        return wildcardHit;
      }
    }
    return bestExact;
  }

  return wildcardHit;
}

/**
 * Resolve which provider a model name belongs to.
 * Automatically resolves aliases before matching.
 * Returns null if no provider matches.
 */
export async function resolveProvider(model: string): Promise<ProviderConfig | null> {
  const store = getDefaultConfigStore();
  const [allProviders, priorityRules] = await Promise.all([
    getAllProviders(),
    store.getPriorityRules().catch(() => [] as PriorityRule[]),
  ]);
  const pin = parsePinnedProviderModel(model, allProviders);
  if (pin.pinnedDisabled) return null;
  if (pin.pinnedProvider) return pin.pinnedProvider;

  const resolved = await resolveModelAlias(model);
  return resolveProviderFromData(resolved.toLowerCase(), allProviders, priorityRules);
}

/**
 * Get the upstream URL for a provider's chat completions endpoint.
 */
function lookupModelMapping(
  modelMapping: Record<string, string> | undefined,
  candidate: string
): string | undefined {
  if (!modelMapping) return undefined;
  const direct = modelMapping[candidate];
  if (direct) return direct;
  const lowerCandidate = candidate.toLowerCase();
  const lowerDirect = modelMapping[lowerCandidate];
  if (lowerDirect) return lowerDirect;
  for (const [key, value] of Object.entries(modelMapping)) {
    if (key.toLowerCase() === lowerCandidate && value) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolve the upstream model ID for a provider.
 * If the provider has a modelMapping, the user-facing model name is
 * translated to the real upstream model ID. Otherwise, returns as-is.
 */
export function resolveUpstreamModel(model: string, provider: ProviderConfig): string {
  const mapped = lookupModelMapping(provider.modelMapping, model);
  return mapped || model;
}

/**
 * Normalize an Anthropic provider base URL into one safe to append `/messages`
 * (and `/messages/count_tokens`) to.
 *
 * Anthropic's API contract is unambiguous: the endpoint is always
 * `/v1/messages`. But base URLs arrive from many sources — built-in registry,
 * provider templates, cc-switch imports, the admin "custom provider" form — and
 * not all of them include the `/v1` prefix (the anthropic provider templates
 * store a bare `https://api.anthropic.com`, and cc-switch deep links carry a
 * bare origin because the Claude CLI normally appends `/v1/messages` itself). A
 * bare origin like `https://sub.100xlabs.space` would otherwise build
 * `https://sub.100xlabs.space/messages`, which on SPA-backed gateways 200s with
 * the site's index.html instead of the API, and the client fails to parse it.
 *
 * Rule: if the base has no path (just an origin, or a trailing `/`), default it
 * to `/v1`. Any base that already carries a path (`/v1`, `/v1beta`, `/v2`, …) is
 * left untouched. Trailing slashes are always stripped. Mirrors
 * normalizeImportedBaseUrl so configured and imported providers behave alike.
 *
 * This is intentionally NOT applied to OpenAI-format providers: a bare base for
 * an OpenAI-compatible gateway (NewAPI et al.) is genuinely ambiguous — the API
 * may live at the root or under `/v1` — so we leave those untouched and let the
 * key-test route probe both candidates (see getFallbackOpenAIUrl).
 */
const normalizedBaseCache = new Map<string, string>();

export function normalizeUpstreamBase(base: string): string {
  const cached = normalizedBaseCache.get(base);
  if (cached !== undefined) return cached;

  const trimmed = base.trim().replace(/\/+$/, '');
  let result = trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.pathname || url.pathname === '/') {
      url.pathname = '/v1';
      result = url.toString().replace(/\/+$/, '');
    }
  } catch {
    result = trimmed;
  }
  if (normalizedBaseCache.size >= 128) normalizedBaseCache.clear();
  normalizedBaseCache.set(base, result);
  return result;
}

function resolveProviderBase(provider: ProviderConfig): string {
  const customBase = provider.envBaseUrlField
    ? process.env[provider.envBaseUrlField]
    : undefined;
  return customBase || provider.baseUrl;
}

export function getUpstreamUrl(provider: ProviderConfig): string {
  const base = resolveProviderBase(provider);

  if (provider.headerFormat === 'anthropic') {
    return `${normalizeUpstreamBase(base)}/messages`;
  }
  return `${base}/chat/completions`;
}

/**
 * Get the upstream URL for an Anthropic provider's token-counting endpoint.
 * Only Anthropic-format upstreams expose /messages/count_tokens; for any other
 * format we have no real endpoint to forward to (callers fall back to a local
 * estimate instead). Throws for non-Anthropic providers.
 */
export function getUpstreamCountTokensUrl(provider: ProviderConfig): string {
  if (provider.headerFormat !== 'anthropic') {
    throw new Error(
      `count_tokens is only supported for Anthropic-format providers (${provider.displayName}).`
    );
  }
  return `${normalizeUpstreamBase(resolveProviderBase(provider))}/messages/count_tokens`;
}

/**
 * Get the upstream URL for a provider's responses endpoint.
 * Returns /responses path for OpenAI-compatible providers.
 * Throws for Anthropic (Responses API is OpenAI-only).
 */
export function getUpstreamResponsesUrl(provider: ProviderConfig): string {
  if (provider.headerFormat === 'anthropic') {
    throw new Error(
      `Responses API is not supported for Anthropic-format providers (${provider.displayName}). ` +
      `Only OpenAI-compatible providers support /v1/responses.`
    );
  }
  const base = resolveProviderBase(provider);
  return `${base}/responses`;
}

/**
 * Whether a provider speaks native Google Gemini `/v1beta/models/{model}:generateContent`.
 * True for explicit `headerFormat: 'gemini'`, the built-in `google` provider, or any
 * base URL pointing to `generativelanguage.googleapis.com` or ending in `/v1beta`.
 */
export function isGeminiNativeProvider(provider: ProviderConfig): boolean {
  if (provider.headerFormat === 'gemini') return true;
  if (provider.name === 'google') return true;
  const base = resolveProviderBase(provider).trim().toLowerCase().replace(/\/+$/, '');
  return base.includes('generativelanguage.googleapis.com') || base.endsWith('/v1beta');
}

/**
 * Build the native Google Gemini upstream URL for generateContent / streamGenerateContent.
 * Strips `/openai` from OpenAI-compat Gemini URLs (`.../v1beta/openai` -> `.../v1beta`)
 * and appends `/v1beta` to bare origins.
 */
export function getUpstreamGeminiUrl(
  provider: ProviderConfig,
  model: string,
  isStream: boolean
): string {
  const rawBase = resolveProviderBase(provider).trim().replace(/\/+$/, '');
  let base = rawBase.replace(/\/openai$/i, '');
  try {
    const parsed = new URL(base);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/v1beta';
      base = parsed.toString().replace(/\/+$/, '');
    } else if (/\/v1$/i.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/v1$/i, '/v1beta');
      base = parsed.toString().replace(/\/+$/, '');
    }
  } catch {
    // Keep as-is
  }
  const action = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${base}/models/${encodeURIComponent(model)}:${action}`;
}

/**
 * Resolves a model ID suitable for the fallback provider based on the original model ID.
 * Priority:
 *   1. Target provider's explicit `modelMapping` (prevents falling back to `models[0]`
 *      such as a text-only model when `modelPrefixes` does not match).
 *   2. Exact match in target provider's declared `models`.
 *   3. Prefix match against target provider's `modelPrefixes`.
 *   4. Built-in provider family mapping, or target provider's `models[0]` / original model.
 */
export async function resolveFallbackModel(originalModel: string, targetProviderName: string): Promise<string> {
  const allProviders = await getAllProviders();
  const targetProvider = allProviders[targetProviderName];
  const resolvedAlias = await resolveModelAlias(originalModel);
  const candidates =
    resolvedAlias.toLowerCase() !== originalModel.toLowerCase()
      ? [originalModel, resolvedAlias]
      : [originalModel];

  if (targetProvider) {
    // 1. Prioritize explicit modelMapping on the target provider.
    if (targetProvider.modelMapping) {
      for (const candidate of candidates) {
        const mapped = lookupModelMapping(targetProvider.modelMapping, candidate);
        if (mapped) {
          return mapped;
        }
      }
    }

    // 2. Check exact model declaration in target provider's `models`.
    if (targetProvider.models && targetProvider.models.length > 0) {
      for (const candidate of candidates) {
        const lowerCandidate = candidate.toLowerCase();
        const exact = targetProvider.models.find((m) => m.id && m.id.toLowerCase() === lowerCandidate);
        if (exact) {
          return exact.id;
        }
      }
    }

    // 3. If the model matches one of the target provider's prefixes, keep it directly.
    for (const candidate of candidates) {
      const lowerCandidate = candidate.toLowerCase();
      for (const prefix of targetProvider.modelPrefixes) {
        const lowerPrefix = prefix.toLowerCase();
        if (!lowerPrefix) continue;
        if (isWildcardPrefix(lowerPrefix)) {
          if (lowerCandidate.startsWith(lowerPrefix)) {
            return candidate;
          }
        } else if (lowerCandidate === lowerPrefix) {
          return candidate;
        }
      }
    }
  }

  // 4. Otherwise, map based on the target provider
  const lowerModel = resolvedAlias.toLowerCase();
  switch (targetProviderName) {
    case 'deepseek':
      if (
        lowerModel.includes('astra') ||
        lowerModel.includes('fable') ||
        lowerModel.includes('opus') ||
        lowerModel.includes('neon') ||
        lowerModel.includes('pro') ||
        lowerModel.includes('reasoner')
      ) {
        return 'deepseek-v4-pro';
      }
      return 'deepseek-flash';

    case 'google':
      if (
        lowerModel.includes('luna') ||
        lowerModel.includes('haiku') ||
        lowerModel.includes('flash') ||
        lowerModel.includes('hydrogen') ||
        lowerModel.includes('mini')
      ) {
        return 'gemini-4-hydrogen';
      }
      if (
        lowerModel.includes('astra') ||
        lowerModel.includes('fable') ||
        lowerModel.includes('opus') ||
        lowerModel.includes('pro')
      ) {
        return 'gemini-4-neon';
      }
      return 'gemini-4-argon';

    case 'openrouter':
      if (
        lowerModel.includes('luna') ||
        lowerModel.includes('haiku') ||
        lowerModel.includes('flash') ||
        lowerModel.includes('hydrogen') ||
        lowerModel.includes('mini')
      ) {
        return 'openai/gpt-6-luna';
      }
      return 'anthropic/claude-sonnet-5-5';

    case 'xiaomi_sgp_coding':
      if (lowerModel.includes('flash') || lowerModel.includes('luna') || lowerModel.includes('haiku')) {
        return 'mimo-v2.6-flash-sgp';
      }
      return 'mimo-v2.6-pro-sgp';

    case 'xiaomi':
      if (lowerModel.includes('flash') || lowerModel.includes('luna') || lowerModel.includes('haiku')) {
        return 'mimo-v2.6-flash';
      }
      return 'mimo-v2.6-pro';

    case 'xiaomi_coding':
      if (lowerModel.includes('flash') || lowerModel.includes('luna') || lowerModel.includes('haiku')) {
        return 'mimo-v2.6-flash-coding';
      }
      return 'mimo-v2.6-pro-coding';

    case 'openai':
      if (
        lowerModel.includes('astra') ||
        lowerModel.includes('fable') ||
        lowerModel.includes('opus') ||
        lowerModel.includes('neon') ||
        lowerModel.includes('pro')
      ) {
        return 'gpt-6.2-astra';
      }
      if (
        lowerModel.includes('luna') ||
        lowerModel.includes('haiku') ||
        lowerModel.includes('flash') ||
        lowerModel.includes('hydrogen') ||
        lowerModel.includes('mini')
      ) {
        return 'gpt-6-luna';
      }
      return 'gpt-6.2-sol';

    case 'anthropic':
      if (
        lowerModel.includes('luna') ||
        lowerModel.includes('haiku') ||
        lowerModel.includes('flash') ||
        lowerModel.includes('hydrogen') ||
        lowerModel.includes('mini')
      ) {
        return 'claude-haiku-5-5';
      }
      if (
        lowerModel.includes('astra') ||
        lowerModel.includes('fable') ||
        lowerModel.includes('neon') ||
        lowerModel.includes('opus') ||
        lowerModel.includes('pro')
      ) {
        return 'claude-opus-5-5';
      }
      return 'claude-sonnet-5-5';

    default:
      // Fallback: use the first model ID in the provider's model list if available
      if (targetProvider && targetProvider.models && targetProvider.models.length > 0) {
        return targetProvider.models[0].id;
      }
      return originalModel;
  }
}
