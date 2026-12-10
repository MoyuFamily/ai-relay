// ============================================================
// AI Relay CLI — Entry Point
// ============================================================

import { Command } from 'commander';
import * as os from 'os';
import pkg from '../package.json';

declare const __AIRELAY_VERSION__: string | undefined;
const CLI_VERSION = typeof __AIRELAY_VERSION__ !== 'undefined' ? __AIRELAY_VERSION__ : pkg.version;

const SUPPORTED_AGENTS = ['codex', 'cc', 'claude-code', 'agy'] as const;
type NormalizedAgent = 'codex' | 'claude-code' | 'agy';

function normalizeAgentName(agent: string): NormalizedAgent | null {
  const normalized = agent.trim().toLowerCase();
  if (normalized === 'codex') return 'codex';
  if (normalized === 'cc' || normalized === 'claude-code' || normalized === 'claude') return 'claude-code';
  if (normalized === 'agy' || normalized === 'antigravity') return 'agy';
  return null;
}

async function createAgentAdapter(agent: NormalizedAgent) {
  if (agent === 'codex') {
    const { CodexAdapter } = await import('./agent/codex-adapter.js');
    return new CodexAdapter();
  }
  if (agent === 'claude-code') {
    const { ClaudeAdapter } = await import('./agent/claude-adapter.js');
    return new ClaudeAdapter();
  }
  const { AgyAdapter } = await import('./agent/agy-adapter.js');
  return new AgyAdapter();
}

const program = new Command();

program
  .name('airelay')
  .version(CLI_VERSION)
  .description('AI Relay Local Runtime CLI — unified gateway for Codex, Claude Code (cc), and Antigravity (agy)')
  .addHelpText(
    'after',
    `
Quick Start:
  1. Launch built-in Web UI:     airelay ui     (starts local gateway + opens /admin)
  2. Or terminal setup wizard:   airelay init   (or: airelay add)
  3. Zero-pollution launch:      airelay run cc | codex | agy
  4. Or install permanently:     airelay agent:install cc | codex | agy

Multi-Relay Diagnostics:
  airelay test [model]           Benchmark connectivity & TTFT across relays
  airelay balance                Check remaining credits across configured relays
  airelay logs -f                Stream real-time routing & failover logs

Sync with Cloud / Self-Hosted Admin (optional):
  npx @moyutech/airelay connect https://your-relay.example.com --code AR-XXXX-XXXX
  airelay login https://your-relay.example.com && airelay start -d

Docs & Free 1-Click Web Console:
  https://github.com/MoyuFamily/ai-relay
`
  );

program
  .command('init')
  .description('Interactive setup wizard for local relay configuration')
  .action(async () => {
    const { interactiveConfigSetup } = await import('./lib/interactive-config.js');
    await interactiveConfigSetup();
  });

program
  .command('add')
  .description('Add a custom third-party relay / upstream provider (supports free-text paste, Cherry Studio links, NewAPI JSON)')
  .option('--name <name>', 'Provider display name / ID')
  .option('--url <url>', 'Upstream Base URL (e.g. https://relay.example.com/v1)')
  .option('--key <keys>', 'Upstream API key(s), comma-separated')
  .option('--format <format>', 'Protocol format: openai | anthropic | gemini')
  .option('--paste <text>', 'Paste free text, Cherry Studio link, or NewAPI JSON to auto-parse')
  .action(async (options) => {
    const { addRelayCommand } = await import('./lib/relay-tools.js');
    await addRelayCommand(options);
  });

program
  .command('test [model]')
  .description('Benchmark connectivity and TTFT latency across all configured relays')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .action(async (model: string | undefined, options: { config?: string }) => {
    const { testRelaysCommand } = await import('./lib/relay-tools.js');
    await testRelaysCommand(model, options);
  });

program
  .command('balance')
  .description('Probe remaining balance across configured relays (NewAPI/OneAPI, OpenRouter, DeepSeek, SiliconFlow)')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .action(async (options: { config?: string }) => {
    const { balanceRelaysCommand } = await import('./lib/relay-tools.js');
    await balanceRelaysCommand(options);
  });

program
  .command('connect <cloud-url>')
  .description('One-line cloud-to-local setup: bind with --code, sync config, start daemon & detect cc/codex/agy')
  .option('--code <code>', 'One-time connect code generated from Admin -> Local Relay')
  .option('--no-start', 'Bind device without auto-starting the background daemon')
  .action(async (cloudUrl: string, options: { code?: string; start?: boolean }) => {
    const { connect } = await import('./local/login.js');
    await connect(cloudUrl, {
      device_name: os.hostname(),
      platform: os.platform(),
      code: options.code,
      noStart: options.start === false,
    });
  });

program
  .command('login [cloud-url]')
  .description('Bind this device to a cloud or self-hosted admin instance (optional)')
  .action(async (cloudUrl?: string) => {
    if (!cloudUrl) {
      console.log('Cloud login is optional. You can also:');
      console.log('  - Run wizard:       airelay init');
      console.log('  - Add custom relay: airelay add');
      console.log('  - Use local config: airelay start -d --config ./relay-config.json');
      console.log('  - Use inline keys:  OPENAI_KEYS=sk-xxx airelay start');
      console.log('\nFor cloud login, provide the URL:');
      console.log('  airelay login <cloud-url>');
      return;
    }

    const { login } = await import('./local/login.js');
    await login(cloudUrl, { device_name: os.hostname(), platform: os.platform() });
  });

// Primary lifecycle commands (short aliases + backwards-compatible local:* commands)
program
  .command('ui')
  .alias('dashboard')
  .description('Start local AI Relay gateway (if needed) and open the built-in Web Admin Console (/admin)')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .option('-p, --port <port>', 'Listen port (default: 3147)')
  .option('--host <host>', 'Listen host (default: 127.0.0.1)')
  .option('--no-open', 'Start gateway and print Web UI URL without opening browser')
  .action(async (options: { config?: string; port?: string; host?: string; open?: boolean }) => {
    const { uiCommand } = await import('./local/commands.js');
    await uiCommand(options);
  });

program
  .command('start')
  .description('Start local AI Relay gateway + built-in Web UI (use -d for background daemon)')
  .option('-d, --daemon', 'Run in background daemon mode')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .option('-p, --port <port>', 'Listen port (default: 3147)')
  .option('--host <host>', 'Listen host (default: 127.0.0.1)')
  .option('--open', 'Automatically open the built-in Web Admin Console in your browser')
  .action(async (options: { daemon?: boolean; config?: string; port?: string; host?: string; open?: boolean }) => {
    if (options.daemon) {
      const { startDaemon } = await import('./local/daemon.js');
      await startDaemon(options);
      return;
    }
    const { startCommand } = await import('./local/commands.js');
    await startCommand(options);
  });

program
  .command('stop')
  .description('Stop background AI Relay daemon')
  .action(async () => {
    const { stopDaemon } = await import('./local/daemon.js');
    await stopDaemon();
  });

program
  .command('restart')
  .description('Restart background AI Relay daemon')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .option('-p, --port <port>', 'Listen port (default: 3147)')
  .option('--host <host>', 'Listen host (default: 127.0.0.1)')
  .action(async (options: { config?: string; port?: string; host?: string }) => {
    const { restartDaemon } = await import('./local/daemon.js');
    await restartDaemon(options);
  });

program
  .command('logs')
  .description('View background AI Relay daemon logs')
  .option('-f, --follow', 'Stream live log output')
  .option('-n, --lines <count>', 'Number of tail lines to print (default: 50)')
  .action(async (options: { follow?: boolean; lines?: string }) => {
    const { showLogs } = await import('./local/daemon.js');
    await showLogs({
      follow: Boolean(options.follow),
      lines: options.lines ? parseInt(options.lines, 10) : 50,
    });
  });

program
  .command('status')
  .description('Show local relay status, daemon PID, and configuration')
  .action(async () => {
    const [{ statusCommand }, { readRunningPid }] = await Promise.all([
      import('./local/commands.js'),
      import('./local/daemon.js'),
    ]);
    const pid = readRunningPid();
    if (pid) {
      console.log(`🟢 Daemon running (PID ${pid})`);
    }
    await statusCommand();
  });

program
  .command('service <action>')
  .description('Install or uninstall OS auto-start service (install | uninstall)')
  .action(async (action: string) => {
    const { installOsService, uninstallOsService } = await import('./local/daemon.js');
    if (action === 'install') {
      await installOsService();
      return;
    }
    if (action === 'uninstall') {
      await uninstallOsService();
      return;
    }
    console.error(`❌ Unknown service action "${action}". Use: install | uninstall`);
    process.exit(1);
  });

program
  .command('run <agent> [args...]')
  .description('Zero-pollution launch of cc (claude), codex, or agy routed through AI Relay')
  .option('--cloud <url>', 'Route directly to a cloud/VPS AI Relay URL instead of local daemon')
  .option('--key <key>', 'Override relay access key for this launch')
  .option('-c, --config <source>', 'Local config source if auto-starting daemon')
  .allowUnknownOption()
  .action(async (agent: string, args: string[], options: { cloud?: string; key?: string; config?: string }) => {
    const { runAgentCommand } = await import('./local/run.js');
    await runAgentCommand(agent, { ...options, extraArgs: args });
  });

program
  .command('local')
  .description('Manage local relay server')
  .action(() => {
    program.help();
  });

program
  .command('local:start')
  .description('Start local relay server (alias of `start`)')
  .option('-d, --daemon', 'Run in background daemon mode')
  .option('-c, --config <source>', 'Config source (URL or file path)')
  .option('-p, --port <port>', 'Listen port (default: 3147)')
  .option('--host <host>', 'Listen host (default: 127.0.0.1)')
  .option('--open', 'Automatically open the built-in Web Admin Console in your browser')
  .action(async (options: { daemon?: boolean; config?: string; port?: string; host?: string; open?: boolean }) => {
    if (options.daemon) {
      const { startDaemon } = await import('./local/daemon.js');
      await startDaemon(options);
      return;
    }
    const { startCommand } = await import('./local/commands.js');
    await startCommand(options);
  });

program
  .command('local:status')
  .description('Show local relay status and configuration (alias of `status`)')
  .action(async () => {
    const { statusCommand } = await import('./local/commands.js');
    await statusCommand();
  });

program
  .command('agent:install <agent>')
  .description('Configure a local AI agent permanently with backup (supported: codex, cc/claude-code, agy)')
  .option('--cloud <url>', 'Point agent directly to a cloud/VPS AI Relay URL instead of local daemon')
  .option('--key <key>', 'Override relay access key')
  .option('--models <list>', 'Comma-separated model IDs to register (for agy)')
  .option('--dry-run', 'Show what would be changed')
  .action(async (agent: string, options: { cloud?: string; key?: string; models?: string; dryRun?: boolean }) => {
    const resolved = normalizeAgentName(agent);
    if (!resolved) {
      console.error(`❌ Unsupported agent: "${agent}". Supported agents: ${SUPPORTED_AGENTS.join(', ')}`);
      process.exit(1);
    }

    const [{ loadOrCreateProfile }, { getLocalBootstrappedKeySync }] = await Promise.all([
      import('./local/profile.js'),
      import('./local/storage-bridge.js'),
    ]);
    const profile = await loadOrCreateProfile();
    const localRelayUrl = options.cloud
      ? options.cloud.replace(/\/+$/, '')
      : `http://${profile.listenHost}:${profile.listenPort}`;
    const relayKey =
      options.key?.trim() ||
      process.env.RELAY_API_KEY?.split(',')[0]?.trim() ||
      profile.deviceToken ||
      (!options.cloud ? getLocalBootstrappedKeySync() : null) ||
      'local-relay';
    const models = options.models
      ? options.models.split(',').map((m) => m.trim()).filter(Boolean)
      : undefined;

    const adapter = await createAgentAdapter(resolved);
    const result = await adapter.install({
      localRelayUrl,
      relayKey,
      models,
      dryRun: options.dryRun || false,
    });

    if (result.success) {
      console.log(result.message);
    } else {
      console.error(`❌ ${result.message}`);
      process.exit(1);
    }
  });

program
  .command('agent:doctor <agent>')
  .description('Check agent configuration and connectivity (supported: codex, cc/claude-code, agy)')
  .action(async (agent: string) => {
    const resolved = normalizeAgentName(agent);
    if (!resolved) {
      console.error(`❌ Unsupported agent: "${agent}". Supported agents: ${SUPPORTED_AGENTS.join(', ')}`);
      process.exit(1);
    }

    const adapter = await createAgentAdapter(resolved);
    const result = await adapter.doctor();

    console.log(`\n🔍 Checking ${adapter.label} configuration:\n`);
    for (const check of result.checks) {
      const icon = check.status === 'pass' ? '✅' : check.status === 'warn' ? '⚠️' : '❌';
      console.log(`${icon} ${check.name}`);
      console.log(`   ${check.message}\n`);
    }

    if (result.ok) {
      console.log('✅ All checks passed!\n');
    } else {
      console.log('⚠️  Some checks need attention\n');
      process.exit(1);
    }
  });

program
  .command('agent:uninstall <agent>')
  .description('Cleanly remove AI Relay configuration from agent (supported: codex, cc/claude-code, agy)')
  .option('--dry-run', 'Show what would be changed')
  .action(async (agent: string, options: { dryRun?: boolean }) => {
    const resolved = normalizeAgentName(agent);
    if (!resolved) {
      console.error(`❌ Unsupported agent: "${agent}". Supported agents: ${SUPPORTED_AGENTS.join(', ')}`);
      process.exit(1);
    }

    const adapter = await createAgentAdapter(resolved);
    const result = await adapter.uninstall({ dryRun: options.dryRun });

    if (result.success) {
      console.log(result.message);
    } else {
      console.error(`❌ ${result.message}`);
      process.exit(1);
    }
  });

program.parse();
