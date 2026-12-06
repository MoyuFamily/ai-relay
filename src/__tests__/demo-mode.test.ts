import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { handleDemoModeRequest } from '@/lib/demo';
import { GET as demoRouteGet, POST as demoRoutePost, DELETE as demoRouteDelete } from '@/app/api/demo/[[...path]]/route';

describe('Isolated /demo & /api/demo/* read-only sandbox', () => {
  it('serves realistic read-only data out of the box without any env vars', async () => {
    const routeCases: Array<{ path: string[]; query?: string }> = [
      { path: [] },
      { path: ['bootstrap'] },
      { path: ['health'] },
      { path: ['status'] },
      { path: ['setup'] },
      { path: ['providers', 'openai', 'keys'] },
      { path: ['providers', 'anthropic', 'fallbacks'] },
      { path: ['provider-health'], query: '?historyLimit=10' },
      { path: ['routing'] },
      { path: ['priority-rules'] },
      { path: ['usage-trend'], query: '?granularity=day&range=7d' },
      { path: ['usage-report'], query: '?from=2026-12-01&to=2026-12-06' },
      { path: ['security'] },
      { path: ['model-aliases'] },
      { path: ['request-logs'], query: '?status=all&limit=20' },
      { path: ['settings'] },
      { path: ['webhooks'] },
      { path: ['backup'] },
      { path: ['backup', 'stats'], query: '?startDate=2026-12-01&endDate=2026-12-06' },
      { path: ['cc-switch', 'export'], query: '?mode=relay' },
      { path: ['local', 'devices'] },
    ];

    for (const tc of routeCases) {
      const url = `https://demo.example.com/api/demo${tc.path.length ? `/${tc.path.join('/')}` : ''}${tc.query || ''}`;
      const res = await demoRouteGet(new NextRequest(url), {
        params: Promise.resolve({ path: tc.path }),
      });
      expect(res.status, `Expected 200 for /api/demo/${tc.path.join('/')}`).toBe(200);
      expect(res.headers.get('X-AI-Relay-Demo')).toBe('readonly');
      const data = await res.json();
      expect(data).toBeTruthy();
    }
  });

  it('blocks all write methods on /api/demo/* with 403 demo_read_only', async () => {
    const postRes = await demoRoutePost(
      new NextRequest('https://demo.example.com/api/demo/providers/openai/keys', { method: 'POST' }),
      { params: Promise.resolve({ path: ['providers', 'openai', 'keys'] }) }
    );
    expect(postRes.status).toBe(403);
    expect((await postRes.json()).error?.type).toBe('demo_read_only');

    const delRes = await demoRouteDelete(
      new NextRequest('https://demo.example.com/api/demo/webhooks', { method: 'DELETE' }),
      { params: Promise.resolve({ path: ['webhooks'] }) }
    );
    expect(delRes.status).toBe(403);
    expect((await delRes.json()).error?.type).toBe('demo_read_only');
  });

  it('blocks /v1/* and /api/cron/* inside demo dispatcher', async () => {
    for (const [method, path] of [
      ['POST', '/v1/chat/completions'],
      ['GET', '/v1/models'],
      ['GET', '/api/cron/probe'],
    ] as const) {
      const res = handleDemoModeRequest(new Request(`https://demo.example.com${path}`, { method }));
      expect(res.status).toBe(403);
      expect((await res.json()).error?.type).toBe('demo_read_only');
    }
  });
});
