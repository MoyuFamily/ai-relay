// ============================================================
// AI Relay CLI — Local Multi-Relay Management & TTFT Benchmark
// ============================================================
// Provides:
//   - Free-text / link / NewAPI JSON smart relay parser
//   - `airelay add` to add custom relay providers to ~/.ai-relay/relay-config.json
//   - `airelay test [model]` concurrent connectivity & TTFT benchmark table

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { getDefaultConfigPath, resolveConfigSource } from './config-resolver';
import type { FileConfig } from './config-source';
import { loadOrCreateProfile } from '../local/profile';
import type { ProviderConfig } from '../../src/lib/providers/types';

export interface ParsedFreeTextRelay {
  baseUrl: string;
  apiKeys: string[];
  suggestedId: string;
  displayName: string;
  headerFormat: 'openai' | 'anthropic' | 'gemini';
}

function normalizeId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'custom_relay';
}

function deriveNameFromUrl(baseUrl: string): { id: string; displayName: string } {
  try {
    const parsed = new URL(baseUrl);
    const parts = parsed.hostname.toLowerCase().split('.');
    const strip = new Set(['api', 'relay', 'openkey', 'gateway', 'gw', 'www']);
    if (parts.length > 2 && strip.has(parts[0])) {
      parts.shift();
    }
    const base = parts.slice(0, Math.max(1, parts.length - 1)).join('_') || parts[0];
    const id = normalizeId(base);
    const displayName = id
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return { id, displayName: displayName || 'Custom Relay' };
  } catch {
    return { id: 'custom_relay', displayName: 'Custom Relay' };
  }
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/[),.;]+$/, '').replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/v1';
      return parsed.toString().replace(/\/+$/, '');
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * Extract relay URL(s) and API key(s) from arbitrary pasted text, Cherry Studio
 * deep links, or NewAPI channel JSON.
 */
export function parseFreeTextRelays(input: string): ParsedFreeTextRelay | null {
  const text = input.trim();
  if (!text) return null;

  // 1. Cherry Studio link: cherrystudio://providers/api-keys?v=1&data=<base64>
  if (/^cherrystudio:\/\//i.test(text) || /^ccswitch:\/\//i.test(text)) {
    try {
      const parsedUrl = new URL(text);
      const dataParam = parsedUrl.searchParams.get('data');
      if (dataParam) {
        const padded = dataParam.replace(/-/g, '+').replace(/_/g, '/');
        const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as Record<string, unknown>;
        const rawBase = String(json.baseUrl || json.apiHost || json.endpoint || '').trim();
        const rawKey = String(json.apiKey || json.key || '').trim();
        if (rawBase && rawKey) {
          const baseUrl = normalizeBaseUrl(rawBase);
          const derived = deriveNameFromUrl(baseUrl);
          const id = json.id ? normalizeId(String(json.id)) : derived.id;
          return {
            baseUrl,
            apiKeys: rawKey.split(',').map((k) => k.trim()).filter(Boolean),
            suggestedId: id,
            displayName: String(json.name || derived.displayName),
            headerFormat: String(json.type || '').toLowerCase().includes('anthropic') ? 'anthropic' : 'openai',
          };
        }
      }
    } catch {
      // Fall through to generic extraction
    }
  }

  // 2. JSON object (NewAPI / OneAPI / generic JSON)
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const rawBase = String(json.base_url || json.baseUrl || json.url || json.endpoint || '').trim();
      const rawKey = String(json.key || json.api_key || json.apiKey || '').trim();
      if (rawBase && rawKey) {
        const baseUrl = normalizeBaseUrl(rawBase);
        const derived = deriveNameFromUrl(baseUrl);
        return {
          baseUrl,
          apiKeys: rawKey.split(/[\n,]+/).map((k) => k.trim()).filter(Boolean),
          suggestedId: json.name ? normalizeId(String(json.name)) : derived.id,
          displayName: String(json.name || derived.displayName),
          headerFormat: 'openai',
        };
      }
    } catch {
      // Fall through to free-text regex
    }
  }

  // 3. Free-text extraction: find https:// URL and API keys (sk-*, AIza*, etc.)
  const urlMatch = text.match(/https?:\/\/[^\s"'<>`]+/i);
  const keyMatches = text.match(/\b(?:sk-[A-Za-z0-9._-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g) || [];
  const uniqueKeys = Array.from(new Set(keyMatches));

  if (!urlMatch || uniqueKeys.length === 0) return null;

  const baseUrl = normalizeBaseUrl(urlMatch[0]);
  const derived = deriveNameFromUrl(baseUrl);
  const isGemini = baseUrl.toLowerCase().includes('generativelanguage.googleapis.com') || uniqueKeys[0].startsWith('AIza');
  const isAnthropic = baseUrl.toLowerCase().includes('anthropic.com') || uniqueKeys[0].startsWith('sk-ant-');

  return {
    baseUrl,
    apiKeys: uniqueKeys,
    suggestedId: derived.id,
    displayName: derived.displayName,
    headerFormat: isGemini ? 'gemini' : isAnthropic ? 'anthropic' : 'openai',
  };
}

async function fetchModelsFromUpstream(baseUrl: string, apiKey: string): Promise<string[]> {
  try {
    const clean = baseUrl.replace(/\/+$/, '');
    const res = await fetch(`${clean}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(json.data)) return [];
    return json.data.map((m) => String(m.id || '')).filter(Boolean).slice(0, 60);
  } catch {
    return [];
  }
}

export interface AddRelayOptions {
  name?: string;
  url?: string;
  key?: string;
  format?: 'openai' | 'anthropic' | 'gemini';
  paste?: string;
}

export async function addRelayCommand(options: AddRelayOptions = {}): Promise<void> {
  const configPath = getDefaultConfigPath();
  let config: FileConfig = {
    version: 1,
    providers: {},
    modelAliases: { aliases: {}, hidden: [] },
    routing: { strategy: 'latency', fallbackChains: {} },
  };

  try {
    const existing = await fs.readFile(configPath, 'utf-8');
    const parsed = JSON.parse(existing) as FileConfig;
    if (parsed && typeof parsed === 'object') {
      config = { ...config, ...parsed, providers: { ...(parsed.providers || {}) } };
    }
  } catch {
    // New config file
  }

  let parsed: ParsedFreeTextRelay | null = null;

  if (options.paste) {
    parsed = parseFreeTextRelays(options.paste);
    if (!parsed) {
      console.error('❌ Could not extract Base URL and API Key from --paste text.');
      process.exit(1);
    }
  } else if (options.url && options.key) {
    const baseUrl = normalizeBaseUrl(options.url);
    const derived = deriveNameFromUrl(baseUrl);
    parsed = {
      baseUrl,
      apiKeys: options.key.split(',').map((k) => k.trim()).filter(Boolean),
      suggestedId: options.name ? normalizeId(options.name) : derived.id,
      displayName: options.name || derived.displayName,
      headerFormat: options.format || 'openai',
    };
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));
    try {
      console.log('\n➕ Add Custom Relay / Upstream Provider\n');
      console.log('Tip: You can paste a Cherry Studio link, NewAPI JSON, or free text containing URL + sk-... keys!\n');
      const firstLine = (await ask('Base URL (or paste full text/link): ')).trim();
      const auto = parseFreeTextRelays(firstLine);
      if (auto) {
        parsed = auto;
        console.log(`✨ Detected ${auto.displayName} (${auto.baseUrl}) with ${auto.apiKeys.length} key(s).`);
        const customName = (await ask(`Provider ID [${auto.suggestedId}]: `)).trim();
        if (customName) {
          parsed.suggestedId = normalizeId(customName);
          parsed.displayName = customName;
        }
      } else {
        const baseUrl = normalizeBaseUrl(firstLine);
        const keyInput = (await ask('API Key(s) (comma-separated for rotation): ')).trim();
        const apiKeys = keyInput.split(',').map((k) => k.trim()).filter(Boolean);
        if (!baseUrl || apiKeys.length === 0) {
          console.error('❌ Both Base URL and at least one API Key are required.');
          process.exit(1);
        }
        const derived = deriveNameFromUrl(baseUrl);
        const nameInput = (await ask(`Provider ID [${derived.id}]: `)).trim();
        const fmtInput = (await ask('Protocol format [openai/anthropic/gemini] (default: openai): ')).trim().toLowerCase();
        parsed = {
          baseUrl,
          apiKeys,
          suggestedId: nameInput ? normalizeId(nameInput) : derived.id,
          displayName: nameInput || derived.displayName,
          headerFormat: fmtInput === 'anthropic' || fmtInput === 'gemini' ? fmtInput : 'openai',
        };
      }
    } finally {
      rl.close();
    }
  }

  console.log(`🔍 Fetching upstream models from ${parsed.baseUrl}...`);
  const discovered = await fetchModelsFromUpstream(parsed.baseUrl, parsed.apiKeys[0]);
  const models = discovered.map((id) => ({
    id,
    displayName: id,
    contextWindow: 128000,
    supportsStream: true,
    supportsTools: true,
  }));

  const defaultPrefixes = ['gpt-', 'claude-', 'gemini-', 'deepseek-'];
  const providerId = options.name ? normalizeId(options.name) : parsed.suggestedId;
  config.providers![providerId] = {
    name: providerId,
    displayName: options.name || parsed.displayName,
    baseUrl: parsed.baseUrl,
    headerFormat: options.format || parsed.headerFormat,
    modelPrefixes: defaultPrefixes,
    envKeyField: `${providerId.toUpperCase()}_KEYS`,
    apiKeys: parsed.apiKeys,
    isCustom: true,
    ...(models.length > 0 ? { models } : {}),
  };

  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  console.log(`\n✅ Saved provider "${providerId}" (${parsed.apiKeys.length} key(s), ${models.length} models discovered)`);
  console.log(`   Config: ${configPath}`);
  console.log('   Run `airelay test` to benchmark TTFT latency, or `airelay start -d` to launch.\n');
}

interface ProviderTestResult {
  provider: string;
  model: string;
  ok: boolean;
  status: number;
  ttftMs: number;
  note: string;
}

async function probeProviderTTFT(
  provider: ProviderConfig,
  apiKey: string,
  requestedModel?: string
): Promise<ProviderTestResult> {
  const model =
    requestedModel ||
    provider.models?.[0]?.id ||
    (provider.headerFormat === 'anthropic'
      ? 'claude-haiku-5-5'
      : provider.headerFormat === 'gemini'
        ? 'gemini-4-hydrogen'
        : 'gpt-6-luna');

  const start = Date.now();
  const base = provider.baseUrl.replace(/\/+$/, '');

  try {
    let url = `${base}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let body: Record<string, unknown> = {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 4,
      stream: false,
    };

    if (provider.headerFormat === 'anthropic') {
      url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
      body = { model, max_tokens: 4, messages: [{ role: 'user', content: 'ping' }] };
    } else if (provider.headerFormat === 'gemini' || provider.name === 'google') {
      const geminiBase = base.replace(/\/openai$/i, '');
      url = `${geminiBase}/models/${encodeURIComponent(model)}:generateContent`;
      headers['x-goog-api-key'] = apiKey;
      body = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 4 } };
    } else if (provider.headerFormat === 'azure') {
      headers['api-key'] = apiKey;
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    const ttftMs = Date.now() - start;
    if (res.ok) {
      await res.text().catch(() => {});
      return { provider: provider.displayName, model, ok: true, status: res.status, ttftMs, note: 'OK' };
    }
    const errText = (await res.text().catch(() => '')).slice(0, 80).replace(/\s+/g, ' ');
    return { provider: provider.displayName, model, ok: false, status: res.status, ttftMs, note: errText || `HTTP ${res.status}` };
  } catch (err) {
    return {
      provider: provider.displayName,
      model,
      ok: false,
      status: 0,
      ttftMs: Date.now() - start,
      note: (err as Error).message.slice(0, 70),
    };
  }
}

export async function testRelaysCommand(model?: string, options: { config?: string } = {}): Promise<void> {
  const profile = await loadOrCreateProfile();
  const source = resolveConfigSource({ configArg: options.config, profile, env: process.env });
  if (!source) {
    console.error('❌ No config found. Run `airelay init` or `airelay add` first.');
    process.exit(1);
  }

  const snapshot = await source.load();
  const entries = Object.entries(snapshot.providers).filter(([id]) => (snapshot.providerKeys[id]?.length || 0) > 0);
  if (entries.length === 0) {
    console.error('❌ No providers with API keys configured.');
    process.exit(1);
  }

  console.log(`\n🧪 Testing ${entries.length} provider(s)${model ? ` with model "${model}"` : ''}...\n`);
  const results = await Promise.all(
    entries.map(([id, cfg]) => probeProviderTTFT(cfg, snapshot.providerKeys[id][0], model))
  );

  results.sort((a, b) => (a.ok === b.ok ? a.ttftMs - b.ttftMs : a.ok ? -1 : 1));

  console.log('Provider'.padEnd(24) + 'Model'.padEnd(26) + 'Status'.padEnd(10) + 'TTFT'.padEnd(10) + 'Details');
  console.log('─'.repeat(88));
  for (const r of results) {
    const icon = r.ok ? '✅' : '❌';
    const statusStr = r.status ? `${icon} ${r.status}` : `${icon} ERR`;
    console.log(
      r.provider.slice(0, 22).padEnd(24) +
        r.model.slice(0, 24).padEnd(26) +
        statusStr.padEnd(10) +
        `${r.ttftMs}ms`.padEnd(10) +
        r.note
    );
  }
  console.log('');
}

/**
 * Probe remaining credit balances across all configured relays (`airelay balance`).
 */
export async function balanceRelaysCommand(options: { config?: string } = {}): Promise<void> {
  const profile = await loadOrCreateProfile();
  const source = resolveConfigSource({ configArg: options.config, profile, env: process.env });
  if (!source) {
    console.error('❌ No config found. Run `airelay init` or `airelay add` first.');
    process.exit(1);
  }

  const snapshot = await source.load();
  const entries = Object.entries(snapshot.providers).filter(([id]) => (snapshot.providerKeys[id]?.length || 0) > 0);
  if (entries.length === 0) {
    console.error('❌ No providers with API keys configured.');
    process.exit(1);
  }

  const { probeProviderBalanceWithKey } = await import('../../src/lib/billing/balance');
  console.log(`\n💰 Probing balance across ${entries.length} provider(s)...\n`);

  const results = await Promise.all(
    entries.map(async ([id, cfg]) => ({
      tier: cfg.tier ?? 2,
      res: await probeProviderBalanceWithKey(cfg, snapshot.providerKeys[id][0]),
    }))
  );

  console.log(
    'Provider'.padEnd(24) +
      'Tier'.padEnd(8) +
      'Remaining'.padEnd(16) +
      'Used'.padEnd(14) +
      'Source / Status'
  );
  console.log('─'.repeat(84));

  for (const { tier, res } of results) {
    const symbol = res.currency === 'CNY' ? '¥' : '$';
    let remStr = '-';
    if (res.status === 'ok') {
      remStr = res.unlimited
        ? '∞ Unlimited'
        : res.remaining !== undefined
          ? `${symbol}${res.remaining.toFixed(2)}`
          : '-';
    } else if (res.status === 'unsupported') {
      remStr = 'N/A';
    } else {
      remStr = 'ERR';
    }
    const usedStr =
      res.status === 'ok' && res.totalUsed !== undefined ? `${symbol}${res.totalUsed.toFixed(2)}` : '-';
    const detail =
      res.status === 'ok'
        ? `✅ ${res.source || 'ok'}${res.expiresAt ? ` (exp ${res.expiresAt.slice(0, 10)})` : ''}`
        : res.status === 'unsupported'
          ? '⚪ Unsupported (no public billing API)'
          : `❌ ${res.error || 'Error'}`;

    console.log(
      res.displayName.slice(0, 22).padEnd(24) +
        `T${tier}`.padEnd(8) +
        remStr.padEnd(16) +
        usedStr.padEnd(14) +
        detail
    );
  }
  console.log('');
}
