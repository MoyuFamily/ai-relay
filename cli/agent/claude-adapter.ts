// ============================================================
// AI Relay CLI — Claude Code (cc) Agent Adapter
// ============================================================
// Safely manages ~/.claude/settings.json (`env` block) with automatic
// backup to ~/.ai-relay/backups/ and clean uninstall.

import type {
  AgentAdapter,
  InstallOptions,
  InstallResult,
  DoctorResult,
  UninstallOptions,
  UninstallResult,
} from './adapter';
import { getHomeDir, getProfileDir, loadProfile } from '../local/profile';
import * as fs from 'fs';
import * as path from 'path';

function getClaudeSettingsPath(): string {
  return path.join(getHomeDir(), '.claude', 'settings.json');
}

function getBackupDir(): string {
  const dir = path.join(getProfileDir(), 'backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function readJsonFileSafe(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

export class ClaudeAdapter implements AgentAdapter {
  id = 'claude' as const;
  label = 'Claude Code (cc)';

  async detect(): Promise<{ installed: boolean; configPath?: string }> {
    const configPath = getClaudeSettingsPath();
    const claudeDir = path.dirname(configPath);
    return {
      installed: fs.existsSync(configPath) || fs.existsSync(claudeDir),
      configPath: fs.existsSync(configPath) ? configPath : undefined,
    };
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const configPath = getClaudeSettingsPath();
    const cleanUrl = options.localRelayUrl.replace(/\/+$/, '');

    let settings: Record<string, unknown> = {};
    try {
      settings = readJsonFileSafe(configPath);
    } catch (err) {
      return {
        success: false,
        message: `Failed to parse ${configPath}: ${(err as Error).message}`,
      };
    }

    const existingEnv =
      settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
        ? { ...(settings.env as Record<string, unknown>) }
        : {};

    const nextSettings: Record<string, unknown> = {
      ...settings,
      env: {
        ...existingEnv,
        ANTHROPIC_BASE_URL: cleanUrl,
        ANTHROPIC_AUTH_TOKEN: options.relayKey,
        ANTHROPIC_API_KEY: options.relayKey,
      },
    };

    if (options.dryRun) {
      return {
        success: true,
        configPath,
        message: `Would update ${configPath} env block:\n${JSON.stringify(nextSettings.env, null, 2)}`,
      };
    }

    let backupPath: string | undefined;
    if (fs.existsSync(configPath)) {
      backupPath = path.join(getBackupDir(), `claude-settings.json.backup.${Date.now()}`);
      fs.copyFileSync(configPath, backupPath);
    } else {
      fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    }

    fs.writeFileSync(configPath, `${JSON.stringify(nextSettings, null, 2)}\n`, { mode: 0o600 });

    return {
      success: true,
      configPath,
      message:
        `✅ Configured Claude Code in ${configPath}\n` +
        `   ANTHROPIC_BASE_URL = ${cleanUrl}\n` +
        (backupPath ? `   Backup: ${backupPath}\n` : '') +
        `   Launch with: claude  (or zero-pollution: airelay run cc)`,
    };
  }

  async doctor(): Promise<DoctorResult> {
    const configPath = getClaudeSettingsPath();
    const profile = await loadProfile().catch(() => null);
    const expectedBaseUrl = `http://${profile?.listenHost || '127.0.0.1'}:${profile?.listenPort || 3147}`;
    const checks: DoctorResult['checks'] = [];

    const hasFile = fs.existsSync(configPath);
    checks.push({
      name: 'Claude Code settings.json',
      status: hasFile ? 'pass' : 'warn',
      message: hasFile ? `Found ${configPath}` : `Not found (${configPath}). Run "airelay agent:install cc" or use "airelay run cc".`,
    });

    let configuredUrl = process.env.ANTHROPIC_BASE_URL || '';
    let hasKey = Boolean(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY);

    if (hasFile) {
      try {
        const settings = readJsonFileSafe(configPath);
        const env = (settings.env || {}) as Record<string, unknown>;
        if (typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL) {
          configuredUrl = env.ANTHROPIC_BASE_URL;
        }
        if (typeof env.ANTHROPIC_AUTH_TOKEN === 'string' || typeof env.ANTHROPIC_API_KEY === 'string') {
          hasKey = true;
        }
      } catch (err) {
        checks.push({
          name: 'Parse settings.json',
          status: 'fail',
          message: `Invalid JSON: ${(err as Error).message}`,
        });
      }
    }

    checks.push({
      name: 'ANTHROPIC_BASE_URL',
      status: configuredUrl ? 'pass' : 'warn',
      message: configuredUrl
        ? `Configured: ${configuredUrl}`
        : `Not set (expected ${expectedBaseUrl} or your cloud relay URL)`,
    });

    checks.push({
      name: 'ANTHROPIC_AUTH_TOKEN / API_KEY',
      status: hasKey ? 'pass' : 'warn',
      message: hasKey ? 'API key configured' : 'Missing API key',
    });

    if (configuredUrl) {
      try {
        const healthUrl = `${configuredUrl.replace(/\/+$/, '')}/health`;
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2500) });
        checks.push({
          name: 'Relay reachability',
          status: res.ok ? 'pass' : 'warn',
          message: res.ok ? `${healthUrl} responded HTTP ${res.status}` : `${healthUrl} returned HTTP ${res.status}`,
        });
      } catch {
        checks.push({
          name: 'Relay reachability',
          status: 'warn',
          message: `Could not reach ${configuredUrl}/health — start local gateway with "airelay start -d"`,
        });
      }
    }

    return {
      ok: checks.every((c) => c.status === 'pass'),
      checks,
    };
  }

  async uninstall(options?: UninstallOptions): Promise<UninstallResult> {
    const configPath = getClaudeSettingsPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Claude Code settings not found at ${configPath}` };
    }

    const settings = readJsonFileSafe(configPath);
    const env =
      settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
        ? { ...(settings.env as Record<string, unknown>) }
        : null;

    if (!env || (!('ANTHROPIC_BASE_URL' in env) && !('ANTHROPIC_AUTH_TOKEN' in env) && !('ANTHROPIC_API_KEY' in env))) {
      return { success: false, message: 'No AI Relay env overrides found in ~/.claude/settings.json' };
    }

    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;

    const nextSettings: Record<string, unknown> = { ...settings };
    if (Object.keys(env).length > 0) {
      nextSettings.env = env;
    } else {
      delete nextSettings.env;
    }

    if (options?.dryRun) {
      return {
        success: true,
        message: `Would remove ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY from ${configPath}`,
      };
    }

    const backupPath = path.join(getBackupDir(), `claude-settings.json.uninstall.${Date.now()}`);
    fs.copyFileSync(configPath, backupPath);
    fs.writeFileSync(configPath, `${JSON.stringify(nextSettings, null, 2)}\n`, { mode: 0o600 });

    return {
      success: true,
      backupPath,
      message: `✅ Removed AI Relay settings from ${configPath}\n   Backup: ${backupPath}`,
    };
  }
}
