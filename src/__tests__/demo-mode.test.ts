import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { handleDemoApiRequest, handleDemoModeRequest, isDemoMode } from '@/lib/demo';
import { GET as demoRouteGet, POST as demoRoutePost, DELETE as demoRouteDelete } from '@/app/api/demo/[[...path]]/route';

const originalEnablePublicDemo = process.env.ENABLE_PUBLIC_DEMO;
const originalRelayDemoMode = process.env.RELAY_DEMO_MODE;

afterEach(() => {
  if (originalEnablePublicDemo === undefined) {
    delete process.env.ENABLE_PUBLIC_DEMO;
  } else {
    process.env.ENABLE_PUBLIC_DEMO = originalEnablePublicDemo;
  }
  if (originalRelayDemoMode === undefined) {
    delete process.env.RELAY_DEMO_MODE;
  } else {
    process.env.RELAY_DEMO_MODE = originalRelayDemoMode;
  }
});

describe('Isolated /demo & /api/demo/* read-only sandbox', () => {
  it('is disabled by default and returns 404 from /api/demo/*', async () => {
    delete process.env.ENABLE_PUBLIC_DEMO;
    delete process.env.RELAY_DEMO_MODE;
    expect(isDemoMode()).toBe(false);

    const res = handleDemoApiRequest(new Request('https://demo.example.com/api/demo/bootstrap'), ['bootstrap']);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error?.type).toBe('demo_disabled');
  });

  it('activates via ENABLE_PUBLIC_DEMO=true or RELAY_DEMO_MODE=true', () => {
    delete process.env.RELAY_DEMO_MODE;
    process.env.ENABLE_PUBLIC_DEMO = 'true';
    expect(isDemoMode()).toBe(true);

    delete process.env.ENABLE_PUBLIC_DEMO;
    process.env.RELAY_DEMO_MODE = '1';
    expect(isDemoMode()).toBe(true);

    process.env.RELAY_DEMO_MODE = 'false';
    expect(isDemoMode()).toBe(false);
  });

  it('serves realistic read-only data across all /api/demo/* endpoints via the catch-all route', async () => {
    process.env.ENABLE_PUBLIC_DEMO = 'true';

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
    process.env.ENABLE_PUBLIC_DEMO = 'true';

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

  it('keeps /v1/* and /api/cron/* blocked inside internal demo dispatcher', async () => {
    process.env.ENABLE_PUBLIC_DEMO = 'true';
    for (const [method, path] of [
      ['POST', '/v1/chat/completions'],
      ['GET', '/v1/models'],
      ['GET', '/api/cron/probe'],
    ] as const) {
      const res = handleDemoModeRequest(new Request(`https://demo.example.com${path}`, { method }));
      expect(res?.status).toBe(403);
      expect((await res!.json()).error?.type).toBe('demo_read_only');
    }
  });
});
