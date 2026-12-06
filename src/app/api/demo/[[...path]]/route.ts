// ============================================================
// AI Relay — Isolated Read-Only Public Demo API (/api/demo/*)
// ============================================================
// Serves read-only mock data ONLY when ENABLE_PUBLIC_DEMO=true
// (or RELAY_DEMO_MODE=true). Completely isolated from /api/admin/*,
// /v1/*, and /api/cron/* so an instance can host its own private
// /admin alongside a public /demo page.

import { NextRequest } from 'next/server';
import { handleDemoApiRequest } from '@/lib/demo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = Promise<{ path?: string[] }>;

async function handle(request: NextRequest, context: { params: Params }) {
  const { path = [] } = await context.params;
  return handleDemoApiRequest(request, path);
}

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
