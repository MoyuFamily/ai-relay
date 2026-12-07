// ============================================================
// AI Relay API — Exchange One-Time Connect Code for Device Token
// POST /api/local/devices/exchange
// ============================================================

import { NextRequest } from 'next/server';
import { getKV } from '@/lib/admin';
import { hashDeviceToken } from '@/lib/local/device-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const kv = await getKV();
  if (!kv) {
    return Response.json(
      { error: { message: 'KV storage is not configured on this instance', code: 503 } },
      { status: 503 }
    );
  }

  let body: { code?: unknown; device_name?: unknown; platform?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: { message: 'Invalid JSON body', code: 400 } }, { status: 400 });
  }

  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  if (!code || !/^AR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    return Response.json(
      { error: { message: 'Invalid connect code format', code: 400 } },
      { status: 400 }
    );
  }

  const kvKey = `connect_code:${code}`;
  const raw = await kv.get(kvKey);
  if (!raw) {
    return Response.json(
      { error: { message: 'Connect code not found or already used', code: 404 } },
      { status: 404 }
    );
  }

  // One-time use: delete immediately before issuing device credentials
  await kv.del(kvKey);

  let parsed: { expires_at?: number } = {};
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : (raw as { expires_at?: number });
  } catch {
    // ignore
  }

  if (parsed.expires_at && Date.now() > Number(parsed.expires_at)) {
    return Response.json(
      { error: { message: 'Connect code expired. Generate a new code in Admin.', code: 410 } },
      { status: 410 }
    );
  }

  const deviceName =
    typeof body.device_name === 'string' && body.device_name.trim()
      ? body.device_name.trim().slice(0, 100)
      : 'Local CLI Device';
  const platform =
    typeof body.platform === 'string' && body.platform.trim()
      ? body.platform.trim().slice(0, 50)
      : 'unknown';

  const deviceId = `device_${crypto.randomUUID()}`;
  const deviceToken = `dt_${crypto.randomUUID().replace(/-/g, '')}`;
  const tokenHash = await hashDeviceToken(deviceToken);

  await kv.hset(`device:${deviceId}`, {
    name: deviceName,
    platform,
    token_hash: tokenHash,
    status: 'online',
    config_version: 0,
    last_heartbeat: Date.now(),
    created_at: Date.now(),
  });
  await kv.set(`device_token:${tokenHash}`, deviceId);

  return Response.json(
    {
      device_id: deviceId,
      device_token: deviceToken,
    },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
