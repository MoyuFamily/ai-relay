// ============================================================
// AI API Relay — Admin: Unified Provider Balance Probing API
// GET /api/admin/providers/balance?provider=&refresh=1
// ============================================================

import { NextRequest } from 'next/server';
import { requireAdminAuth } from '@/lib/admin';
import { probeAllProviderBalances } from '@/lib/billing/balance';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: NextRequest) {
  const authErr = await requireAdminAuth(request);
  if (authErr) return authErr;

  const { searchParams } = new URL(request.url);
  const providerName = searchParams.get('provider')?.trim() || undefined;
  const forceRefresh = searchParams.get('refresh') === '1';

  try {
    const data = await probeAllProviderBalances({
      providerName,
      forceRefresh,
    });
    return Response.json(data, {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
      },
    });
  } catch (err) {
    return Response.json(
      {
        error: {
          message: err instanceof Error ? err.message : 'Failed to probe provider balances',
          code: 500,
        },
      },
      { status: 500 }
    );
  }
}
