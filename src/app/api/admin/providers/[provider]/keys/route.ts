// ============================================================
// AI API Relay — Admin: Provider API Key Management
// GET/POST/PUT/PATCH/DELETE /api/admin/providers/:provider/keys
// ============================================================

import { NextRequest } from 'next/server';
import {
  requireAdminAuth,
  getManagedKeys,
  removeManagedKey,
  setManagedKeys,
  getKeyMetaMap,
  setKeyMeta,
  deleteKeyMeta,
  tryDecodeBase64,
} from '@/lib/admin';
import { getAllProviders } from '@/lib/providers';
import { clearKeyCooldown, getKeyCooldownUntil, hashKey, updateMemoryKeyPool } from '@/lib/relay';
import { createUsageStorage } from '@/lib/usage/factory';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = Promise<{ provider: string }>;

/** Mask an API key for safe display: show first 4 and last 4 chars */
function maskKey(key: string): string {
  if (key.length <= 12) return key.slice(0, 4) + '***';
  return key.slice(0, 4) + '***' + key.slice(-4);
}

/**
 * GET /api/admin/providers/:provider/keys
 *
 * Lists API keys for a provider (masked).
 * Returns managed keys from KV if set, otherwise shows env var keys.
 */
export async function GET(request: NextRequest, { params }: { params: Params }) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { provider } = await params;
  const allProviders = await getAllProviders(true);
  const config = allProviders[provider];
  if (!config) {
    return Response.json(
      { error: { message: `Unknown provider: ${provider}. Valid: ${Object.keys(allProviders).join(', ')}`, code: 404 } },
      { status: 404 }
    );
  }

  let managedKeys: string[] | null = null;
  try {
    managedKeys = await getManagedKeys(provider);
  } catch {
    // KV unavailable — fall back to env keys
  }
  const envKeys = config.envKeyField
    ? (process.env[config.envKeyField] || '').split(',').map((k) => k.trim()).filter(Boolean)
    : [];

  // If managed keys exist, those are authoritative; otherwise use env keys
  const source = managedKeys ? 'managed' : 'env';
  const keys = managedKeys ?? envKeys;
  const metaMap = await getKeyMetaMap(provider, true).catch(() => ({} as Record<string, any>));

  const keyList = keys.map((key) => {
    const hash = hashKey(key);
    const meta = metaMap[hash] || {};
    const cooldownUntil = getKeyCooldownUntil(hash);
    return {
      hash,
      masked: maskKey(key),
      source,
      label: meta.label,
      enabled: meta.enabled !== false,
      weight: meta.weight ?? 1,
      expiresAt: meta.expiresAt,
      status: meta.status || 'active',
      statusReason: meta.statusReason,
      statusUpdatedAt: meta.statusUpdatedAt,
      cooldownUntil,
    };
  });

  return Response.json({
    provider,
    source,
    count: keyList.length,
    keys: keyList,
  }, {
    headers: {
      'Cache-Control': 'no-store, max-age=0',
    }
  });
}

/**
 * POST /api/admin/providers/:provider/keys
 *
 * Add one or more API keys for a provider.
 * Body: { key: "sk-..." } or { keys: ["sk-...", "sk-..."] }
 */
export async function POST(request: NextRequest, { params }: { params: Params }) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { provider } = await params;
  const allProviders = await getAllProviders(true);
  const config = allProviders[provider];
  if (!config) {
    return Response.json(
      { error: { message: `Unknown provider: ${provider}`, code: 404 } },
      { status: 404 }
    );
  }

  let body: { key?: unknown; keys?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  const rawKeys = Array.isArray(body.keys)
    ? body.keys
    : typeof body.key === 'string'
      ? [body.key]
      : [];

  if (rawKeys.length === 0) {
    return Response.json(
      { error: { message: 'Provide body.key as a non-empty string or body.keys as an array', code: 400 } },
      { status: 400 }
    );
  }

  const decodedKeys = rawKeys
    .filter((key): key is string => typeof key === 'string')
    .map((key) => tryDecodeBase64(key.trim()))
    .filter(Boolean);

  if (decodedKeys.length === 0) {
    return Response.json(
      { error: { message: 'No valid keys provided', code: 400 } },
      { status: 400 }
    );
  }

  const envKeys = config.envKeyField
    ? (process.env[config.envKeyField] || '').split(',').map((k) => k.trim()).filter(Boolean)
    : [];
  let existing: string[] | null = null;
  try {
    existing = await getManagedKeys(provider);
  } catch {
    // KV unavailable — bootstrap from env keys
  }
  const current = existing ? [...existing] : [...envKeys];
  const initialCount = current.length;
  const addedKeys: string[] = [];
  const duplicateKeys: string[] = [];
  const results: Array<{ hash: string; masked: string; added: boolean; duplicate: boolean }> = [];

  for (const newKey of decodedKeys) {
    if (current.includes(newKey)) {
      duplicateKeys.push(newKey);
      results.push({
        hash: hashKey(newKey),
        masked: maskKey(newKey),
        added: false,
        duplicate: true,
      });
      continue;
    }
    current.push(newKey);
    addedKeys.push(newKey);
    results.push({
      hash: hashKey(newKey),
      masked: maskKey(newKey),
      added: true,
      duplicate: false,
    });
  }

  if (addedKeys.length > 0) {
    try {
      await setManagedKeys(provider, current);
      updateMemoryKeyPool(provider, current);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isStorageUnavailable = /KV storage not configured/i.test(message);
      return Response.json(
        {
          error: {
            message: isStorageUnavailable
              ? 'Persistent storage is not configured. On Vercel, attach Upstash for Redis in Storage and Redeploy; on Cloudflare, bind KV; on self-hosted, ensure RELAY_DATA_DIR is writable or set DATABASE_URL.'
              : message,
            type: isStorageUnavailable ? 'storage_not_configured' : 'server_error',
            code: isStorageUnavailable ? 503 : 500,
          },
        },
        { status: isStorageUnavailable ? 503 : 500 }
      );
    }
  }

  return Response.json({
    provider,
    keyHash: addedKeys.length === 1 ? hashKey(addedKeys[0]) : null,
    masked: addedKeys.length === 1 ? maskKey(addedKeys[0]) : null,
    totalCount: current.length,
    addedCount: addedKeys.length,
    duplicateCount: duplicateKeys.length,
    submittedCount: decodedKeys.length,
    message: addedKeys.length === 0
      ? 'Keys already exist'
      : addedKeys.length === 1
        ? 'Key added'
        : `${addedKeys.length} keys added`,
    added: current.length > initialCount,
    results,
  });
}

/**
 * PUT /api/admin/providers/:provider/keys
 *
 * Reorder API keys for a provider (used by strict `fill-first` selection).
 * Body: { order: ["<hash1>", "<hash2>", ...] }
 * Must contain the exact set of current key hashes with no duplicates or omissions.
 */
export async function PUT(request: NextRequest, { params }: { params: Params }) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { provider } = await params;
  const allProviders = await getAllProviders(true);
  const config = allProviders[provider];
  if (!config) {
    return Response.json(
      { error: { message: `Unknown provider: ${provider}`, code: 404 } },
      { status: 404 }
    );
  }

  let body: { order?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  if (!Array.isArray(body.order) || !body.order.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    return Response.json(
      { error: { message: 'Provide body.order as an array of non-empty key hashes', code: 400 } },
      { status: 400 }
    );
  }
  const normalizedOrder = body.order.map((item) => item.trim());

  const envKeys = config.envKeyField
    ? (process.env[config.envKeyField] || '').split(',').map((k) => k.trim()).filter(Boolean)
    : [];
  const existing = await getManagedKeys(provider, true).catch(() => null);
  const current = existing ? [...existing] : [...envKeys];

  const byHash = new Map<string, string>();
  for (const key of current) {
    const hash = hashKey(key);
    if (byHash.has(hash)) {
      return Response.json(
        { error: { message: 'Cannot safely reorder keys because duplicate key entries exist', code: 409 } },
        { status: 409 }
      );
    }
    byHash.set(hash, key);
  }

  if (normalizedOrder.length !== current.length) {
    return Response.json(
      { error: { message: `body.order must include all ${current.length} current key hashes`, code: 400 } },
      { status: 400 }
    );
  }

  const seen = new Set<string>();
  const reordered: string[] = [];
  for (const hash of normalizedOrder) {
    if (seen.has(hash)) {
      return Response.json(
        { error: { message: `Duplicate key hash in body.order: ${hash}`, code: 400 } },
        { status: 400 }
      );
    }
    const rawKey = byHash.get(hash);
    if (!rawKey) {
      return Response.json(
        { error: { message: `Unknown key hash in body.order: ${hash}`, code: 400 } },
        { status: 400 }
      );
    }
    seen.add(hash);
    reordered.push(rawKey);
  }

  const unchanged = reordered.every((key, idx) => key === current[idx]);
  if (!unchanged) {
    try {
      await setManagedKeys(provider, reordered);
      updateMemoryKeyPool(provider, reordered);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isStorageUnavailable = /KV storage not configured/i.test(message);
      return Response.json(
        {
          error: {
            message: isStorageUnavailable
              ? 'Persistent storage is not configured. On Vercel, attach Upstash for Redis in Storage and Redeploy; on Cloudflare, bind KV; on self-hosted, ensure RELAY_DATA_DIR is writable or set DATABASE_URL.'
              : message,
            type: isStorageUnavailable ? 'storage_not_configured' : 'server_error',
            code: isStorageUnavailable ? 503 : 500,
          },
        },
        { status: isStorageUnavailable ? 503 : 500 }
      );
    }
  }

  return Response.json({
    success: true,
    provider,
    source: existing || !unchanged ? 'managed' : 'env',
    count: reordered.length,
    order: normalizedOrder,
  });
}

/**
 * PATCH /api/admin/providers/:provider/keys
 *
 * Update per-key metadata (label, enabled, weight, expiresAt, status) or restore a quarantined key.
 * Body: { hash: "...", label?, enabled?, weight?, expiresAt?, clearExpiresAt?, status?, restore? }
 */
export async function PATCH(request: NextRequest, { params }: { params: Params }) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { provider } = await params;
  const allProviders = await getAllProviders(true);
  if (!allProviders[provider]) {
    return Response.json(
      { error: { message: `Unknown provider: ${provider}`, code: 404 } },
      { status: 404 }
    );
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  const hash = typeof body.hash === 'string' ? body.hash.trim() : '';
  if (!hash) {
    return Response.json(
      { error: { message: 'Provide body.hash to update key metadata', code: 400 } },
      { status: 400 }
    );
  }

  try {
    const patch: Record<string, unknown> = {};
    if (typeof body.label === 'string') patch.label = body.label;
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.weight === 'number' && Number.isFinite(body.weight) && body.weight > 0) {
      patch.weight = Math.min(100, Math.max(1, Math.round(body.weight)));
    }
    if (typeof body.expiresAt === 'string') patch.expiresAt = body.expiresAt;
    if (body.clearExpiresAt === true) patch.clearExpiresAt = true;
    if (body.restore === true || body.status === 'active') {
      patch.status = 'active';
      patch.enabled = body.enabled !== false ? true : false;
      patch.clearStatusReason = true;
      clearKeyCooldown(hash);
    } else if (body.status === 'exhausted' || body.status === 'invalid') {
      patch.status = body.status;
      if (typeof body.statusReason === 'string') patch.statusReason = body.statusReason;
    }

    const updated = await setKeyMeta(provider, hash, patch);
    return Response.json({
      success: true,
      provider,
      hash,
      meta: updated,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isStorageUnavailable = /KV storage not configured/i.test(message);
    return Response.json(
      { error: { message, code: isStorageUnavailable ? 503 : 500 } },
      { status: isStorageUnavailable ? 503 : 500 }
    );
  }
}

/**
 * DELETE /api/admin/providers/:provider/keys
 *
 * Remove an API key from a provider.
 * Body: { key: "full-key-value" } or { hash: "djb2hash" }
 */
export async function DELETE(request: NextRequest, { params }: { params: Params }) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { provider } = await params;
  const allProviders = await getAllProviders(true);
  const config = allProviders[provider];
  if (!config) {
    return Response.json(
      { error: { message: `Unknown provider: ${provider}`, code: 404 } },
      { status: 404 }
    );
  }

  let body: { key?: string; hash?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: { message: 'Invalid JSON body', code: 400 } },
      { status: 400 }
    );
  }

  if (!body.key && !body.hash) {
    return Response.json(
      { error: { message: 'Provide either body.key (full value) or body.hash (djb2 hash)', code: 400 } },
      { status: 400 }
    );
  }

  try {
    const envKeys = config.envKeyField
      ? (process.env[config.envKeyField] || '').split(',').map((k) => k.trim()).filter(Boolean)
      : [];

    // If hash is provided, we need to find the actual key first
    if (body.hash && !body.key) {
      const managed = await getManagedKeys(provider);
      const currentKeys = managed ?? envKeys;
      const match = currentKeys.find((k) => hashKey(k) === body.hash);
      if (!match) {
        return Response.json(
          { error: { message: `No key with hash ${body.hash}`, code: 404 } },
          { status: 404 }
        );
      }
      body.key = match;
    }

    const keyHash = hashKey(body.key!);
    const remaining = await removeManagedKey(provider, body.key!, envKeys);
    updateMemoryKeyPool(provider, remaining);
    await deleteKeyMeta(provider, keyHash).catch(() => {});

    // Clear key errors from storage when a key is deleted
    const usageStorage = await createUsageStorage();
    await usageStorage.clearKeyErrors(keyHash);

    return Response.json({
      provider,
      removedHash: keyHash,
      remainingCount: remaining.length,
      message: 'Key removed',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isStorageUnavailable = /KV storage not configured/i.test(message);
    const status = isStorageUnavailable ? 503 : 404;
    return Response.json(
      { error: { message, code: status } },
      { status }
    );
  }
}
