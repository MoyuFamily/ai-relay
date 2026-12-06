// ============================================================
// AI Relay — Isolated Read-Only Public Demo API (/api/demo/*)
// ============================================================
// Always-available read-only mock data for `/demo`. Completely
// isolated from /api/admin/*, /v1/*, /api/cron/*, and real keys.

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
