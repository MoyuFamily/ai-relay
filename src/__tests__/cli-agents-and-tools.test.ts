import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeAdapter } from '../../cli/agent/claude-adapter';
import { AgyAdapter, buildAgyGeminiModelName } from '../../cli/agent/agy-adapter';
import { CodexAdapter } from '../../cli/agent/codex-adapter';
import { buildAgentRunPlan, normalizeRunnableAgent } from '../../cli/local/run';
import { parseFreeTextRelays } from '../../cli/lib/relay-tools';

let tmpHome = '';
const originalAiRelayHome = process.env.AIRELAY_HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'airelay-cli-test-'));
  process.env.AIRELAY_HOME = tmpHome;
});

afterEach(() => {
  if (originalAiRelayHome === undefined) delete process.env.AIRELAY_HOME;
  else process.env.AIRELAY_HOME = originalAiRelayHome;
  vi.restoreAllMocks();
  if (tmpHome) {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

describe('CLI Agent Adapters (codex / cc / agy)', () => {
  it('installs and uninstalls Claude Code (~/.claude/settings.json) while preserving existing keys', async () => {
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', env: { CUSTOM_VAR: 'keep-me' } }, null, 2));

    const adapter = new ClaudeAdapter();
    const res = await adapter.install({
      localRelayUrl: 'http://127.0.0.1:3147',
      relayKey: 'sk-local-test',
    });
    expect(res.success).toBe(true);

    const updated = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(updated.theme).toBe('dark');
    expect(updated.env.CUSTOM_VAR).toBe('keep-me');
    expect(updated.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3147');
    expect(updated.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-local-test');

    const un = await adapter.uninstall();
    expect(un.success).toBe(true);
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(afterUninstall.theme).toBe('dark');
    expect(afterUninstall.env.CUSTOM_VAR).toBe('keep-me');
    expect(afterUninstall.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it('installs and uninstalls Antigravity CLI (~/.gemini/antigravity-cli/settings.json)', async () => {
    expect(buildAgyGeminiModelName('http://127.0.0.1:3147', 'gemini-4-neon')).toBe(
      'gemini-api://127.0.0.1:3147/v1beta/models/gemini-4-neon'
    );
    expect(buildAgyGeminiModelName('https://airelay.moyuday.com/', 'claude-sonnet-5-5')).toBe(
      'gemini-api://airelay.moyuday.com/v1beta/models/claude-sonnet-5-5'
    );

    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    const settingsPath = path.join(agyDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        altScreenMode: 'always',
        customModelsConfig: {
          customModels: [{ modelName: 'gemini-api://custom.example.com/v1beta/models/my-model', label: 'My Own' }],
        },
      })
    );

    const adapter = new AgyAdapter();
    const res = await adapter.install({
      localRelayUrl: 'http://127.0.0.1:3147',
      relayKey: 'sk-local-test',
      models: ['gemini-4-neon', 'claude-sonnet-5-5'],
    });
    expect(res.success).toBe(true);

    const updated = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(updated.altScreenMode).toBe('always');
    expect(updated.modelProvider).toBe('gemini');
    expect(updated.customModelsConfig.customModels).toHaveLength(3);
    expect(updated.customModelsConfig.customModels[1].modelName).toBe(
      'gemini-api://127.0.0.1:3147/v1beta/models/gemini-4-neon'
    );

    const un = await adapter.uninstall();
    expect(un.success).toBe(true);
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(afterUninstall.customModelsConfig.customModels).toHaveLength(1);
    expect(afterUninstall.customModelsConfig.customModels[0].label).toBe('My Own');
  });

  it('auto-creates ~/.codex/config.toml on fresh install and cleanly uninstalls', async () => {
    const adapter = new CodexAdapter();
    const res = await adapter.install({
      localRelayUrl: 'https://airelay.moyuday.com',
      relayKey: 'sk-cloud-key',
    });
    expect(res.success).toBe(true);

    const tomlPath = path.join(tmpHome, '.codex', 'config.toml');
    expect(fs.existsSync(tomlPath)).toBe(true);
    expect(fs.readFileSync(tomlPath, 'utf-8')).toContain('base_url = "https://airelay.moyuday.com/v1"');

    const un = await adapter.uninstall();
    expect(un.success).toBe(true);
    expect(fs.readFileSync(tomlPath, 'utf-8')).not.toContain('[model_providers.ai-relay-local]');
  });
});

describe('Zero-pollution airelay run launcher & Free-text relay parser', () => {
  it('builds scoped child launch plans for cc, codex, and agy', () => {
    expect(normalizeRunnableAgent('claude')).toBe('cc');
    expect(normalizeRunnableAgent('cc')).toBe('cc');
    expect(normalizeRunnableAgent('codex')).toBe('codex');
    expect(normalizeRunnableAgent('agy')).toBe('agy');

    const ccPlan = buildAgentRunPlan({
      agent: 'cc',
      relayUrl: 'http://127.0.0.1:3147',
      relayKey: 'local-relay',
      extraArgs: ['--print', 'hi'],
    });
    expect(ccPlan.command).toBe('claude');
    expect(ccPlan.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3147');
    expect(ccPlan.args).toEqual(['--print', 'hi']);

    const codexPlan = buildAgentRunPlan({
      agent: 'codex',
      relayUrl: 'http://127.0.0.1:3147',
      relayKey: 'local-relay',
      hasCodexProvider: true,
    });
    expect(codexPlan.command).toBe('codex');
    expect(codexPlan.args).toEqual(['-c', 'model_provider=ai-relay-local']);
    expect(codexPlan.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:3147/v1');

    const agyPlan = buildAgentRunPlan({
      agent: 'agy',
      relayUrl: 'http://127.0.0.1:3147',
      relayKey: 'sk-relay-xyz',
    });
    expect(agyPlan.command).toBe('agy');
    expect(agyPlan.env.GEMINI_API_KEY).toBe('sk-relay-xyz');
  });

  it('extracts URL and deduplicated keys from free text, NewAPI JSON, and Cherry Studio links', () => {
    const freeText = parseFreeTextRelays(
      '公益站分享！地址：https://api.coolrelay.dev\nKey1: sk-abcdef1234567890\nKey2: sk-9876543210fedcba\n重复: sk-abcdef1234567890'
    );
    expect(freeText).not.toBeNull();
    expect(freeText!.baseUrl).toBe('https://api.coolrelay.dev/v1');
    expect(freeText!.apiKeys).toEqual(['sk-abcdef1234567890', 'sk-9876543210fedcba']);
    expect(freeText!.suggestedId).toBe('coolrelay');

    const newApi = parseFreeTextRelays(
      JSON.stringify({ name: 'MyNewAPI', base_url: 'https://relay.test.io', key: 'sk-testkey1234567890' })
    );
    expect(newApi?.baseUrl).toBe('https://relay.test.io/v1');
    expect(newApi?.suggestedId).toBe('mynewapi');

    const cherryData = Buffer.from(
      JSON.stringify({ id: 'cherry_site', name: 'Cherry Site', baseUrl: 'https://cherry.example.com', apiKey: 'sk-cherry1234567890' })
    ).toString('base64url');
    const cherry = parseFreeTextRelays(`cherrystudio://providers/api-keys?v=1&data=${cherryData}`);
    expect(cherry?.suggestedId).toBe('cherry_site');
    expect(cherry?.baseUrl).toBe('https://cherry.example.com/v1');
  });
});
