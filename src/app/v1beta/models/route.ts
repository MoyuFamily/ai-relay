// ============================================================
// AI API Relay — GET /v1beta/models (Gemini Native Model List)
// ============================================================

import { NextRequest } from 'next/server';
import { validateAuth } from '@/lib/relay';
import { getAllProviders } from '@/lib/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!(await validateAuth(request))) {
    return Response.json(
      {
        error: {
          code: 401,
          message: 'Invalid API key. Provide a valid key via x-goog-api-key, ?key=, or Authorization: Bearer.',
          status: 'UNAUTHENTICATED',
        },
      },
      { status: 401 }
    );
  }

  const allProviders = await getAllProviders();
  const seen = new Set<string>();
  const models: Array<Record<string, unknown>> = [];

  for (const provider of Object.values(allProviders)) {
    if (!provider.models) continue;
    for (const m of provider.models) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      models.push({
        name: `models/${m.id}`,
        displayName: m.displayName || m.id,
        description: `Served via AI Relay (${provider.displayName})`,
        inputTokenLimit: m.contextWindow || 128000,
        outputTokenLimit: m.maxOutput || 65536,
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      });
    }
  }

  return Response.json({ models });
}
