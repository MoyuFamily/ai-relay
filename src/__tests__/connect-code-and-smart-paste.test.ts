import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as generateConnectCode } from '@/app/api/local/devices/connect-code/route';
import { POST as exchangeConnectCode } from '@/app/api/local/devices/exchange/route';
import { parseProviderImportLink } from '@/app/admin/provider-import';
import { __adminConfigCacheForTests } from '@/lib/admin/admin-config';

beforeEach(() => {
  (global as any)._mockKVInstance = undefined;
  __adminConfigCacheForTests.resetClients();
  process.env.RELAY_ADMIN_KEY = 'admin-connect-test-secret';
});

afterEach(() => {
  delete process.env.RELAY_ADMIN_KEY;
});

describe('One-line cloud-to-local connect code API', () => {
  it('requires admin auth to generate code, exchanges once for device credentials, and blocks replay', async () => {
    const unauth = await generateConnectCode(
      new NextRequest('https://relay.example.com/api/local/devices/connect-code', { method: 'POST' })
    );
    expect(unauth.status).toBe(401);

    const genRes = await generateConnectCode(
      new NextRequest('https://relay.example.com/api/local/devices/connect-code', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-connect-test-secret' },
      })
    );
    expect(genRes.status).toBe(200);
    const genData = await genRes.json();
    expect(genData.code).toMatch(/^AR-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(genData.command).toContain(`npx @moyutech/airelay connect https://relay.example.com --code ${genData.code}`);

    // First exchange succeeds
    const ex1 = await exchangeConnectCode(
      new NextRequest('https://relay.example.com/api/local/devices/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: genData.code, device_name: 'MacBook-Pro', platform: 'darwin' }),
      })
    );
    expect(ex1.status).toBe(200);
    const ex1Data = await ex1.json();
    expect(ex1Data.device_id).toMatch(/^device_/);
    expect(ex1Data.device_token).toMatch(/^dt_/);

    // Replay with the same code is rejected (one-time use)
    const ex2 = await exchangeConnectCode(
      new NextRequest('https://relay.example.com/api/local/devices/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: genData.code, device_name: 'Replay-Box', platform: 'linux' }),
      })
    );
    expect(ex2.status).toBe(404);
  });
});

describe('Admin free-text smart paste import', () => {
  it('extracts baseUrl and multiple deduplicated keys from pasted chat/relay text', () => {
    const parsed = parseProviderImportLink(
      '推荐公益站 https://api.fastrelay.dev/v1\n主号：sk-1111222233334444\n备号：sk-5555666677778888\n重复：sk-1111222233334444'
    );
    expect(parsed.baseUrl).toBe('https://api.fastrelay.dev/v1');
    expect(parsed.apiKey).toBe('sk-1111222233334444');
    expect(parsed.apiKeys).toEqual(['sk-1111222233334444', 'sk-5555666677778888']);
  });
});
