// ============================================================
// AI Relay CLI — Zero-Pollution Agent Launcher (`airelay run`)
// ============================================================
// Launches `claude` (cc), `codex`, or `agy` with scoped environment
// variables pointing to AI Relay without modifying ~/.zshrc or global env.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getHomeDir, loadOrCreateProfile } from './profile';
import { isLocalRelayHealthy, startDaemon } from './daemon';
import { getLocalBootstrappedKeySync } from './storage-bridge';

export type RunnableAgent = 'cc' | 'codex' | 'agy';

export function normalizeRunnableAgent(input: string): RunnableAgent | null {
  const lower = input.trim().toLowerCase();
  if (lower === 'cc' || lower === 'claude' || lower === 'claude-code') return 'cc';
  if (lower === 'codex') return 'codex';
  if (lower === 'agy' || lower === 'antigravity') return 'agy';
  return null;
}

export interface BuildRunLaunchInput {
  agent: RunnableAgent;
  relayUrl: string;
  relayKey: string;
  extraArgs?: string[];
  hasCodexProvider?: boolean;
}

export interface RunLaunchPlan {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Pure helper to construct the child command, args, and scoped env vars.
 */
export function buildAgentRunPlan(input: BuildRunLaunchInput): RunLaunchPlan {
  const cleanUrl = input.relayUrl.replace(/\/+$/, '');
  const extra = input.extraArgs || [];

  if (input.agent === 'cc') {
    return {
      command: 'claude',
      args: [...extra],
      env: {
        ANTHROPIC_BASE_URL: cleanUrl,
        ANTHROPIC_API_KEY: input.relayKey,
        ANTHROPIC_AUTH_TOKEN: input.relayKey,
      },
    };
  }

  if (input.agent === 'codex') {
    const hasProviderFlag = extra.some((arg) => arg.includes('model_provider='));
    const codexArgs =
      input.hasCodexProvider && !hasProviderFlag
        ? ['-c', 'model_provider=ai-relay-local', ...extra]
        : [...extra];
    return {
      command: 'codex',
      args: codexArgs,
      env: {
        OPENAI_BASE_URL: `${cleanUrl}/v1`,
        OPENAI_API_KEY: input.relayKey,
      },
    };
  }

  // Antigravity CLI (`agy`) uses GEMINI_API_KEY + ~/.gemini/antigravity-cli/settings.json
  return {
    command: 'agy',
    args: [...extra],
    env: {
      GEMINI_API_KEY: input.relayKey,
      // The Gemini SDK adds /v1beta itself, including for cloud launches.
      GOOGLE_GEMINI_BASE_URL: cleanUrl.replace(/\/v1(?:beta)?$/i, ''),
    },
  };
}

export interface RunAgentOptions {
  cloud?: string;
  key?: string;
  config?: string;
  extraArgs?: string[];
}

export async function runAgentCommand(agentInput: string, options: RunAgentOptions = {}): Promise<void> {
  const agent = normalizeRunnableAgent(agentInput);
  if (!agent) {
    console.error(`❌ Unsupported agent "${agentInput}". Supported: cc (claude), codex, agy`);
    process.exit(1);
  }

  const profile = await loadOrCreateProfile();
  let relayUrl: string;

  if (options.cloud) {
    relayUrl = options.cloud.replace(/\/+$/, '');
  } else {
    const host = profile.listenHost || '127.0.0.1';
    const port = profile.listenPort || 3147;
    if (!(await isLocalRelayHealthy(host, port))) {
      console.log('⚡ Local AI Relay not running — starting background daemon...');
      await startDaemon({ config: options.config, host, port: String(port) });
    }
    relayUrl = `http://${host}:${port}`;
  }

  const relayKey =
    options.key?.trim() ||
    process.env.RELAY_API_KEY?.split(',')[0]?.trim() ||
    profile.deviceToken ||
    getLocalBootstrappedKeySync() ||
    'local-relay';

  let hasCodexProvider = false;
  if (agent === 'codex') {
    try {
      const tomlPath = path.join(getHomeDir(), '.codex', 'config.toml');
      if (fs.existsSync(tomlPath)) {
        hasCodexProvider = fs.readFileSync(tomlPath, 'utf-8').includes('[model_providers.ai-relay-local]');
      }
    } catch {}
  }

  if (agent === 'agy') {
    const agySettingsPath = path.join(getHomeDir(), '.gemini', 'antigravity-cli', 'settings.json');
    const configured =
      fs.existsSync(agySettingsPath) &&
      fs.readFileSync(agySettingsPath, 'utf-8').includes('"modelProvider"');
    if (!configured) {
      console.log('💡 Tip: Run `airelay agent:install agy` once so agy registers AI Relay models in /model.');
    }
  }

  const plan = buildAgentRunPlan({
    agent,
    relayUrl,
    relayKey,
    extraArgs: options.extraArgs,
    hasCodexProvider,
  });

  console.log(`🚀 Launching ${plan.command} via AI Relay (${relayUrl})...\n`);

  const child = spawn(plan.command, plan.args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      ...plan.env,
    },
    shell: process.platform === 'win32',
  });

  child.on('error', (err) => {
    console.error(`❌ Failed to launch "${plan.command}": ${err.message}`);
    console.error(`   Make sure "${plan.command}" is installed and available in PATH.`);
    process.exit(1);
  });

  const code = await new Promise<number>((resolve) => {
    child.on('exit', (exitCode) => resolve(exitCode ?? 0));
  });

  process.exit(code);
}
