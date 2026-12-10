// ============================================================
// AI Relay CLI — Local Commands
// ============================================================

import { loadProfile, loadOrCreateProfile } from './profile.js';
import { resolveConfigSource } from '../lib/config-resolver.js';
import { isWebUiAvailable, openBrowser } from './web-ui.js';
import { getLocalKvFilePath } from './storage-bridge.js';

export interface StartCommandOptions {
  config?: string;
  port?: string;
  host?: string;
  open?: boolean;
}

export async function startCommand(options: StartCommandOptions = {}) {
  // Load or create profile
  let profile = await loadProfile();

  if (!profile) {
    console.log('📝 No profile found, creating default profile...');
    profile = await loadOrCreateProfile();
  }

  // Override profile settings with CLI options
  if (options.port) {
    const port = parseInt(options.port, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      console.error(`❌ Invalid port: ${options.port}`);
      console.error('   Port must be a number between 1 and 65535');
      process.exit(1);
    }
    profile.listenPort = port;
  }
  if (options.host) {
    profile.listenHost = options.host;
  }

  // Resolve config source
  const configSource = resolveConfigSource({
    configArg: options.config,
    profile,
    env: process.env,
  });

  console.log('🚀 Starting AI Relay Local Server...\n');
  console.log(`   Device: ${profile.deviceName}`);
  console.log(`   Config: ${configSource ? configSource.describe() : 'Local WebUI Store (' + getLocalKvFilePath() + ')'}`);
  console.log(`   Listen: http://${profile.listenHost}:${profile.listenPort}\n`);

  const { startLocalServer } = await import('./server.js');
  const server = await startLocalServer({
    profile,
    configArg: options.config,
  });

  const webUiUrl = `http://${profile.listenHost}:${server.port}/admin`;
  console.log('✅ Server started!\n');
  if (isWebUiAvailable()) {
    console.log(`   Web UI:   ${webUiUrl}`);
  }
  console.log(`   Health:   http://${profile.listenHost}:${server.port}/health`);
  console.log(`   OpenAI:   http://${profile.listenHost}:${server.port}/v1`);
  console.log(`   Claude:   http://${profile.listenHost}:${server.port}`);
  console.log(`   Gemini:   http://${profile.listenHost}:${server.port}/v1beta`);

  if (configSource?.describe().startsWith('Cloud API')) {
    console.log('\n🔄 Syncing config from cloud every 30s, heartbeat every 60s');
  } else {
    console.log('\n📋 Running in standalone mode — manage providers & keys in Web UI');
  }

  if (options.open && isWebUiAvailable()) {
    if (openBrowser(webUiUrl)) {
      console.log(`🌐 Opened Web UI in browser: ${webUiUrl}`);
    }
  }

  console.log('   Press Ctrl+C to stop\n');

  // Handle graceful shutdown on both SIGINT and SIGTERM
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n\n🛑 Stopping server...');
    await server.stop();
    console.log('✅ Server stopped');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export async function statusCommand() {
  const profile = await loadProfile();

  console.log('\n📊 Local Relay Status\n');
  console.log('═══════════════════════════════════════\n');

  if (!profile) {
    console.log('❌ No profile found\n');
    console.log('Run one of these commands to get started:');
    console.log('  - airelay login <cloud-url>');
    console.log('  - airelay local:start --config ./config.json');
    console.log('  - export RELAY_CONFIG_PATH=./config.json\n');
    return;
  }

  // Device info
  console.log('Device:');
  console.log(`  Name: ${profile.deviceName}`);
  console.log(`  Listen: ${profile.listenHost}:${profile.listenPort}`);
  if (isWebUiAvailable()) {
    console.log(`  Web UI: http://${profile.listenHost}:${profile.listenPort}/admin`);
  }
  console.log();

  // Config source
  const configSource = resolveConfigSource({
    profile,
    env: process.env,
  });

  console.log('Configuration:');
  if (configSource) {
    console.log(`  Source: ${configSource.describe()}`);
    console.log(`  Version: ${profile.configVersion || 0}`);
    if (profile.lastSyncAt) {
      console.log(`  Last Sync: ${profile.lastSyncAt}`);
    }
  } else {
    console.log('  ❌ No config source configured');
  }
  console.log();

  // Cloud connection
  if (profile.cloudUrl) {
    console.log('Cloud:');
    console.log(`  URL: ${profile.cloudUrl}`);
    console.log(`  Device ID: ${profile.deviceId}`);
    console.log(`  Status: ${profile.deviceToken ? '✅ Connected' : '❌ Not authenticated'}`);
    console.log();
  }

  // Environment variables
  const envVars = [];
  if (process.env.RELAY_CONFIG_URL) envVars.push('RELAY_CONFIG_URL');
  if (process.env.RELAY_CONFIG_PATH) envVars.push('RELAY_CONFIG_PATH');
  if (process.env.OPENAI_KEYS) envVars.push('OPENAI_KEYS');
  if (process.env.CLAUDE_KEYS) envVars.push('CLAUDE_KEYS');
  if (process.env.DEEPSEEK_KEYS) envVars.push('DEEPSEEK_KEYS');

  if (envVars.length > 0) {
    console.log('Environment Variables:');
    envVars.forEach(v => console.log(`  ✓ ${v}`));
    console.log();
  }

  console.log('═══════════════════════════════════════\n');
}

export interface UiCommandOptions {
  config?: string;
  port?: string;
  host?: string;
  open?: boolean;
}

export async function uiCommand(options: UiCommandOptions = {}) {
  const { startDaemon } = await import('./daemon.js');
  const started = await startDaemon({
    config: options.config,
    port: options.port,
    host: options.host,
  });
  const webUiUrl = `http://${started.host}:${started.port}/admin`;
  if (options.open !== false) {
    if (openBrowser(webUiUrl)) {
      console.log(`🌐 Opened Web UI: ${webUiUrl}`);
    } else {
      console.log(`🌐 Open in browser: ${webUiUrl}`);
    }
  } else {
    console.log(`🌐 Web UI: ${webUiUrl}`);
  }
}
