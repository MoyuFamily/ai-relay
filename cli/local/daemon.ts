// ============================================================
// AI Relay CLI — Background Daemon, Log Viewer & OS Service
// ============================================================

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureDirectories, getHomeDir, getProfileDir, loadOrCreateProfile } from './profile';
import { isWebUiAvailable, openBrowser } from './web-ui';

export interface DaemonStartOptions {
  config?: string;
  port?: string;
  host?: string;
  open?: boolean;
}

export function getPidFilePath(): string {
  return path.join(getProfileDir(), 'relay.pid');
}

export function getLogFilePath(): string {
  return path.join(getProfileDir(), 'logs', 'relay.log');
}

export function readRunningPid(): number | null {
  const pidPath = getPidFilePath();
  if (!fs.existsSync(pidPath)) return null;
  const raw = fs.readFileSync(pidPath, 'utf-8').trim();
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    // Stale PID file
    try {
      fs.unlinkSync(pidPath);
    } catch {}
    return null;
  }
}

export async function isLocalRelayHealthy(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Start AI Relay local gateway in background (detached daemon mode).
 */
export async function startDaemon(options: DaemonStartOptions = {}): Promise<{ pid: number; host: string; port: number; alreadyRunning?: boolean }> {
  ensureDirectories();
  const profile = await loadOrCreateProfile();
  const host = options.host || profile.listenHost || '127.0.0.1';
  const port = options.port ? parseInt(options.port, 10) : profile.listenPort || 3147;

  const existingPid = readRunningPid();
  if (existingPid && (await isLocalRelayHealthy(host, port))) {
    console.log(`✅ AI Relay daemon is already running (PID ${existingPid}) at http://${host}:${port}`);
    if (isWebUiAvailable()) {
      const webUiUrl = `http://${host}:${port}/admin`;
      console.log(`   Web UI:   ${webUiUrl}`);
      if (options.open) openBrowser(webUiUrl);
    }
    return { pid: existingPid, host, port, alreadyRunning: true };
  }

  // Also check if another foreground instance is already serving on this port
  if (await isLocalRelayHealthy(host, port)) {
    console.log(`✅ AI Relay is already listening at http://${host}:${port}`);
    if (isWebUiAvailable()) {
      const webUiUrl = `http://${host}:${port}/admin`;
      console.log(`   Web UI:   ${webUiUrl}`);
      if (options.open) openBrowser(webUiUrl);
    }
    return { pid: existingPid ?? 0, host, port, alreadyRunning: true };
  }

  const logPath = getLogFilePath();
  // Rotate log if > 5MB
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 5 * 1024 * 1024) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
  } catch {}

  const outFd = fs.openSync(logPath, 'a');
  const cliEntry = process.argv[1];
  const childArgs = [cliEntry, 'local:start', '--host', host, '--port', String(port)];
  if (options.config) {
    childArgs.push('--config', options.config);
  }

  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, AIRELAY_DAEMON: '1' },
  });
  fs.closeSync(outFd);
  child.unref();

  const pid = child.pid;
  if (!pid) {
    throw new Error('Failed to spawn AI Relay background daemon.');
  }

  fs.writeFileSync(getPidFilePath(), `${pid}\n`, { mode: 0o600 });

  // Wait up to 5 seconds for /health to respond
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await isLocalRelayHealthy(host, port, 500)) {
      const webUiUrl = `http://${host}:${port}/admin`;
      console.log(`🚀 AI Relay daemon started (PID ${pid})`);
      if (isWebUiAvailable()) {
        console.log(`   Web UI:   ${webUiUrl}`);
      }
      console.log(`   Endpoint: http://${host}:${port}`);
      console.log(`   OpenAI:   http://${host}:${port}/v1`);
      console.log(`   Claude:   http://${host}:${port}`);
      console.log(`   Gemini:   http://${host}:${port}/v1beta`);
      console.log(`   Logs:     ${logPath}  (tail with: airelay logs -f)\n`);
      if (options.open && isWebUiAvailable()) {
        openBrowser(webUiUrl);
      }
      return { pid, host, port };
    }
    try {
      process.kill(pid, 0);
    } catch {
      // Child exited early
      const tail = readTailLines(logPath, 20);
      try {
        fs.unlinkSync(getPidFilePath());
      } catch {}
      throw new Error(`AI Relay daemon exited unexpectedly.\n${tail}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  console.log(`⚠️  Daemon spawned (PID ${pid}) but /health did not respond within 5s. Inspect logs: airelay logs`);
  return { pid, host, port };
}

export async function stopDaemon(): Promise<boolean> {
  const pid = readRunningPid();
  if (!pid) {
    console.log('ℹ️  AI Relay daemon is not running.');
    return false;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    console.error(`❌ Failed to signal PID ${pid}: ${(err as Error).message}`);
    return false;
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      break;
    }
  }

  try {
    fs.unlinkSync(getPidFilePath());
  } catch {}

  console.log(`✅ Stopped AI Relay daemon (PID ${pid})`);
  return true;
}

export async function restartDaemon(options: DaemonStartOptions = {}): Promise<void> {
  await stopDaemon();
  await startDaemon(options);
}

function readTailLines(filePath: string, lineCount: number): string {
  if (!fs.existsSync(filePath)) return '';
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');
  return lines.slice(Math.max(0, lines.length - lineCount)).join('\n');
}

export async function showLogs(options: { follow?: boolean; lines?: number } = {}): Promise<void> {
  const logPath = getLogFilePath();
  if (!fs.existsSync(logPath)) {
    console.log(`ℹ️  No daemon log file yet (${logPath}). Start daemon with: airelay start -d`);
    return;
  }

  const count = options.lines && options.lines > 0 ? options.lines : 50;
  const tail = readTailLines(logPath, count);
  if (tail) process.stdout.write(`${tail}\n`);

  if (!options.follow) return;

  let offset = fs.statSync(logPath).size;
  console.log(`--- Streaming ${logPath} (Ctrl+C to stop) ---`);
  const watcher = fs.watch(logPath, () => {
    try {
      const size = fs.statSync(logPath).size;
      if (size < offset) offset = 0;
      if (size > offset) {
        const fd = fs.openSync(logPath, 'r');
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset = size;
        process.stdout.write(buf.toString('utf-8'));
      }
    } catch {}
  });

  await new Promise<void>((resolve) => {
    const cleanup = () => {
      watcher.close();
      resolve();
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  });
}

// ── OS Service Install / Uninstall (macOS launchd / Linux systemd --user) ──

function getLaunchdPlistPath(): string {
  return path.join(getHomeDir(), 'Library', 'LaunchAgents', 'com.moyutech.airelay.plist');
}

function getSystemdUnitPath(): string {
  return path.join(getHomeDir(), '.config', 'systemd', 'user', 'airelay.service');
}

export async function installOsService(): Promise<void> {
  ensureDirectories();
  const profile = await loadOrCreateProfile();
  const host = profile.listenHost || '127.0.0.1';
  const port = profile.listenPort || 3147;
  const logPath = getLogFilePath();
  const cliEntry = path.resolve(process.argv[1]);
  const nodeBin = process.execPath;

  if (process.platform === 'darwin') {
    const plistPath = getLaunchdPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.moyutech.airelay</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${cliEntry}</string>
    <string>local:start</string>
    <string>--host</string>
    <string>${host}</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plist, { mode: 0o644 });
    spawnSync('launchctl', ['unload', plistPath], { stdio: 'ignore' });
    const res = spawnSync('launchctl', ['load', '-w', plistPath], { stdio: 'inherit' });
    if (res.status !== 0) {
      throw new Error(`launchctl load failed (exit ${res.status})`);
    }
    console.log(`✅ Installed macOS LaunchAgent: ${plistPath}`);
    console.log(`   AI Relay will now auto-start on login at http://${host}:${port}`);
    return;
  }

  if (process.platform === 'linux') {
    const unitPath = getSystemdUnitPath();
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    const unit = `[Unit]
Description=AI Relay Local API Gateway
After=network.target

[Service]
Type=simple
ExecStart=${nodeBin} ${cliEntry} local:start --host ${host} --port ${port}
Restart=on-failure
RestartSec=3
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
    fs.writeFileSync(unitPath, unit, { mode: 0o644 });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    const res = spawnSync('systemctl', ['--user', 'enable', '--now', 'airelay.service'], { stdio: 'inherit' });
    if (res.status !== 0) {
      throw new Error(`systemctl enable --now failed (exit ${res.status})`);
    }
    console.log(`✅ Installed systemd user service: ${unitPath}`);
    console.log(`   AI Relay will now auto-start on login at http://${host}:${port}`);
    return;
  }

  console.log('⚠️  Auto-service install currently supports macOS (launchd) and Linux (systemd --user).');
  console.log('   On Windows, run `airelay start -d` or register a Startup task.');
}

export async function uninstallOsService(): Promise<void> {
  if (process.platform === 'darwin') {
    const plistPath = getLaunchdPlistPath();
    if (!fs.existsSync(plistPath)) {
      console.log('ℹ️  macOS LaunchAgent is not installed.');
      return;
    }
    spawnSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
    fs.unlinkSync(plistPath);
    console.log(`✅ Uninstalled macOS LaunchAgent: ${plistPath}`);
    return;
  }

  if (process.platform === 'linux') {
    const unitPath = getSystemdUnitPath();
    if (!fs.existsSync(unitPath)) {
      console.log('ℹ️  systemd user service is not installed.');
      return;
    }
    spawnSync('systemctl', ['--user', 'disable', '--now', 'airelay.service'], { stdio: 'ignore' });
    fs.unlinkSync(unitPath);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    console.log(`✅ Uninstalled systemd user service: ${unitPath}`);
    return;
  }

  console.log('ℹ️  No OS service managed on this platform.');
}
