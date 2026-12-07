// ============================================================
// AI Relay API — Admin: Generate One-Time Local Connect Code
// POST /api/local/devices/connect-code
// ============================================================

import { NextRequest } from 'next/server';
import { getKV, requireAdminAuth } from '@/lib/admin';
import { getRuntimeSettings } from '@/lib/admin/runtime-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateShortConnectCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `AR-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

async function resolvePublicOrigin(request: NextRequest): Promise<string> {
  const runtimeDeployUrl = (await getRuntimeSettings()).deployUrl?.trim();
  const configuredDeployUrl = runtimeDeployUrl || process.env.DEPLOY_URL?.trim();
  if (configuredDeployUrl && /^https?:\/\//i.test(configuredDeployUrl)) {
    return configuredDeployUrl.replace(/\/+$/, '');
  }
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const hostHeader = forwardedHost || request.headers.get('host')?.trim();
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (hostHeader && !hostHeader.startsWith('0.0.0.0')) {
    const fallbackProto = new URL(request.url).protocol.replace(':', '') || 'https';
    return `${forwardedProto || fallbackProto}://${hostHeader}`;
  }
  return new URL(request.url).origin;
}

export async function POST(request: NextRequest) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const kv = await getKV();
  if (!kv) {
    return Response.json(
      { error: { message: 'KV storage is not configured on this instance', code: 503 } },
      { status: 503 }
    );
  }

  const code = generateShortConnectCode();
  const ttlSeconds = 600; // 10 minutes
  const record = {
    code,
    created_at: Date.now(),
    expires_at: Date.now() + ttlSeconds * 1000,
  };

  await kv.set(`connect_code:${code}`, JSON.stringify(record), { ex: ttlSeconds });

  const origin = await resolvePublicOrigin(request);
  const command = `npx @moyutech/airelay connect ${origin} --code ${code}`;

  return Response.json(
    {
      code,
      expires_in: ttlSeconds,
      origin,
      command,
    },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
