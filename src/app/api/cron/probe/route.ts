// ============================================================
// AI Relay — Cron Provider Probe
// GET /api/cron/probe
// ============================================================

import { NextRequest } from 'next/server';
import { requireCronOrAdminAuth } from '@/lib/admin';
import { probeAllProviders } from '@/lib/health/probe';
import { getLowBalanceThresholdUsd, probeAllProviderBalances } from '@/lib/billing/balance';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const auth = await requireCronOrAdminAuth(request);
  if (auth) return auth;

  const refresh = request.nextUrl.searchParams.get('refresh') === '1';
  const includeBalances =
    request.nextUrl.searchParams.get('balances') === '1' || getLowBalanceThresholdUsd() > 0;

  const [{ timestamp, providers }, balanceReport] = await Promise.all([
    probeAllProviders(refresh),
    includeBalances
      ? probeAllProviderBalances({ forceRefresh: refresh }).catch(() => null)
      : Promise.resolve(null),
  ]);

  return Response.json(
    {
      success: true,
      timestamp,
      providers,
      ...(balanceReport ? { balances: balanceReport.balances, lowBalanceThresholdUsd: balanceReport.thresholdUsd } : {}),
    },
    {
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    }
  );
}
