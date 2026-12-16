// ============================================================
// AI API Relay — Admin: Custom Provider Management API
// POST/DELETE /api/admin/providers
// ============================================================

import { NextRequest } from 'next/server';
import { requireAdminAuth, getCustomProviders, saveCustomProvider, deleteCustomProvider, setProviderOverride } from '@/lib/admin';
import { clearProvidersCache, getAllProviders, type KeyPoolStrategy, type ProviderOverride } from '@/lib/providers';
import { inferModelMetadata } from '@/lib/providers/model-metadata';
import { isAllowedProviderBaseUrl } from '@/lib/providers/url-validation';

export const runtime = 'nodejs';

function isValidKeyPoolStrategy(value: unknown): value is KeyPoolStrategy {
  return value === 'round-robin' || value === 'fill-first';
}

/**
 * POST /api/admin/providers
 * Create or update a custom provider.
 */
export async function POST(request: NextRequest) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  // Validate ProviderConfig
  const { name, displayName, baseUrl, headerFormat, modelPrefixes, models } = body;
  if (!name || typeof name !== 'string' || !/^[a-zA-Z0-9_]+$/.test(name)) {
    return Response.json(
      { error: { message: 'Invalid provider ID/name. Alphanumeric and underscore only.', code: 400 } },
      { status: 400 }
    );
  }
  if (!displayName || typeof displayName !== 'string' || displayName.trim().length === 0) {
    return Response.json(
      { error: { message: 'Display name is required', code: 400 } },
      { status: 400 }
    );
  }
  if (!baseUrl || typeof baseUrl !== 'string' || !isAllowedProviderBaseUrl(baseUrl)) {
    return Response.json(
      { error: { message: 'Base URL is required and must use https:// (or local/LAN http:// for Ollama/LM Studio)', code: 400 } },
      { status: 400 }
    );
  }
  if (!headerFormat || !['openai', 'anthropic', 'azure', 'gemini'].includes(headerFormat)) {
    return Response.json(
      { error: { message: 'Invalid header format. Must be openai, anthropic, azure, or gemini.', code: 400 } },
      { status: 400 }
    );
  }
  if (!Array.isArray(modelPrefixes) || modelPrefixes.length === 0) {
    return Response.json(
      { error: { message: 'At least one model prefix is required', code: 400 } },
      { status: 400 }
    );
  }
  if (body.keyStrategy !== undefined && !isValidKeyPoolStrategy(body.keyStrategy)) {
    return Response.json(
      { error: { message: 'Invalid keyStrategy. Must be "round-robin" or "fill-first".', code: 400 } },
      { status: 400 }
    );
  }

  const normalizedModels = Array.isArray(models)
    ? models
        .filter((m: any) => m && typeof m.id === 'string' && m.id.trim().length > 0)
        .map((m: any) => inferModelMetadata(m.id, m))
    : [];

  const normalizedMapping =
    body.modelMapping && typeof body.modelMapping === 'object' && !Array.isArray(body.modelMapping)
      ? Object.fromEntries(
          Object.entries(body.modelMapping as Record<string, unknown>)
            .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim())
            .map(([k, v]) => [k.trim(), (v as string).trim()])
        )
      : undefined;

  let resolvedKeyStrategy: KeyPoolStrategy | undefined;
  if (isValidKeyPoolStrategy(body.keyStrategy)) {
    resolvedKeyStrategy = body.keyStrategy;
  } else {
    const existingCustom = await getCustomProviders(true).catch(() => ({} as Record<string, { keyStrategy?: unknown }>));
    if (isValidKeyPoolStrategy(existingCustom[name]?.keyStrategy)) {
      resolvedKeyStrategy = existingCustom[name].keyStrategy;
    }
  }

  const providerConfig = {
    name,
    displayName,
    baseUrl,
    headerFormat,
    modelPrefixes: modelPrefixes.map((p: string) => p.trim()).filter(Boolean),
    envKeyField: body.envKeyField || `${name.toUpperCase()}_KEYS`,
    envBaseUrlField: body.envBaseUrlField || undefined,
    userAgent: typeof body.userAgent === 'string' && body.userAgent.trim() ? body.userAgent.trim() : undefined,
    models: normalizedModels,
    ...(normalizedMapping && Object.keys(normalizedMapping).length > 0 ? { modelMapping: normalizedMapping } : {}),
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(body.tier === 1 || body.tier === 2 || body.tier === 3 ? { tier: body.tier as 1 | 2 | 3 } : {}),
    ...(typeof body.weight === 'number' && Number.isFinite(body.weight) && body.weight > 0 ? { weight: Math.min(100, Math.max(1, Math.round(body.weight))) } : {}),
    ...(typeof body.priceMultiplier === 'number' && Number.isFinite(body.priceMultiplier) && body.priceMultiplier >= 0 ? { priceMultiplier: Number(body.priceMultiplier.toFixed(4)) } : {}),
    ...(resolvedKeyStrategy ? { keyStrategy: resolvedKeyStrategy } : {}),
    isCustom: true,
  };

  try {
    await saveCustomProvider(providerConfig);
    clearProvidersCache();
    return Response.json({ success: true, provider: providerConfig });
  } catch (err: any) {
    return Response.json(
      { error: { message: err.message, code: 500 } },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/admin/providers
 * Update multi-relay routing attributes (enabled, tier, weight, priceMultiplier, keyStrategy, modelMapping)
 * on any provider (built-in or custom).
 */
export async function PATCH(request: NextRequest) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  const { name } = body;
  if (!name || typeof name !== 'string') {
    return Response.json(
      { error: { message: 'Provider name is required', code: 400 } },
      { status: 400 }
    );
  }

  const allProviders = await getAllProviders(true);
  if (!allProviders[name]) {
    return Response.json(
      { error: { message: `Unknown provider: ${name}`, code: 404 } },
      { status: 404 }
    );
  }

  const patch: ProviderOverride = {};
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (body.tier === 1 || body.tier === 2 || body.tier === 3) patch.tier = body.tier;
  if (typeof body.weight === 'number' && Number.isFinite(body.weight) && body.weight > 0) {
    patch.weight = Math.min(100, Math.max(1, Math.round(body.weight)));
  }
  if (typeof body.priceMultiplier === 'number' && Number.isFinite(body.priceMultiplier) && body.priceMultiplier >= 0) {
    patch.priceMultiplier = Number(body.priceMultiplier.toFixed(4));
  }
  if (body.keyStrategy !== undefined) {
    if (!isValidKeyPoolStrategy(body.keyStrategy)) {
      return Response.json(
        { error: { message: 'Invalid keyStrategy. Must be "round-robin" or "fill-first".', code: 400 } },
        { status: 400 }
      );
    }
    patch.keyStrategy = body.keyStrategy;
  }
  if (body.modelMapping && typeof body.modelMapping === 'object' && !Array.isArray(body.modelMapping)) {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.modelMapping as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
        cleaned[k.trim()] = v.trim();
      }
    }
    patch.modelMapping = cleaned;
  }

  try {
    const updated = await setProviderOverride(name, patch);
    clearProvidersCache();
    return Response.json({ success: true, name, override: updated });
  } catch (err: any) {
    const message = err?.message || String(err);
    const isStorageUnavailable = /KV storage not configured/i.test(message);
    return Response.json(
      { error: { message, code: isStorageUnavailable ? 503 : 500 } },
      { status: isStorageUnavailable ? 503 : 500 }
    );
  }
}

/**
 * DELETE /api/admin/providers
 * Delete a custom provider.
 */
export async function DELETE(request: NextRequest) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  const { name } = body;
  if (!name || typeof name !== 'string') {
    return Response.json(
      { error: { message: 'Provider name is required', code: 400 } },
      { status: 400 }
    );
  }

  try {
    await deleteCustomProvider(name);
    clearProvidersCache();
    return Response.json({ success: true });
  } catch (err: any) {
    return Response.json(
      { error: { message: err.message, code: 500 } },
      { status: 500 }
    );
  }
}
