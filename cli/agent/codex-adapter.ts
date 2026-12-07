// ============================================================
// AI Relay CLI — Codex Agent Adapter
// ============================================================

import type { AgentAdapter, InstallOptions, InstallResult, DoctorResult, UninstallOptions, UninstallResult } from './adapter';
import { getHomeDir, getProfileDir, loadProfile } from '../local/profile';
import * as fs from 'fs';
import * as path from 'path';

function getBackupDir(): string {
  const dir = path.join(getProfileDir(), 'backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export class CodexAdapter implements AgentAdapter {
  id = 'codex' as const;
  label = 'Codex';

  async detect(): Promise<{ installed: boolean; configPath?: string }> {
    const configPath = path.join(getHomeDir(), '.codex', 'config.toml');
    return {
      installed: fs.existsSync(configPath),
      configPath: fs.existsSync(configPath) ? configPath : undefined,
    };
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const configPath = path.join(getHomeDir(), '.codex', 'config.toml');
    const cleanBase = options.localRelayUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    const exists = fs.existsSync(configPath);
    const content = exists ? fs.readFileSync(configPath, 'utf-8') : '';

    // Check if already installed BEFORE creating any backup
    if (content.includes('[model_providers.ai-relay-local]')) {
      return {
        success: false,
        message: 'ai-relay-local provider already exists in ~/.codex/config.toml',
      };
    }

    // Escape URL for TOML string (prevent injection)
    const escapedUrl = cleanBase
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');

    const snippet = `
[model_providers.ai-relay-local]
name = "AI Relay Local"
base_url = "${escapedUrl}/v1"
wire_api = "responses"
requires_openai_auth = true
`;

    if (options.dryRun) {
      return {
        success: true,
        configPath,
        message: `Would append to ${configPath}:\n${snippet}`,
      };
    }

    let backupPath: string | undefined;
    if (exists) {
      // Backup to ~/.ai-relay/backups/
      backupPath = path.join(getBackupDir(), `codex-config.toml.backup.${Date.now()}`);
      fs.copyFileSync(configPath, backupPath);
      fs.appendFileSync(configPath, snippet);
    } else {
      fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(configPath, snippet.trimStart(), { mode: 0o600 });
    }

    return {
      success: true,
      configPath,
      backupPath,
      message:
        `✅ Added ai-relay-local provider to ${configPath}\n` +
        (backupPath ? `   Backup: ${backupPath}\n` : '') +
        `   Use with: codex -c model_provider=ai-relay-local  (or: airelay run codex)`,
    };
  }

  async doctor(): Promise<DoctorResult> {
    const detection = await this.detect();
    const profile = await loadProfile().catch(() => null);
    const expectedHost = profile?.listenHost || '127.0.0.1';
    const expectedPort = profile?.listenPort || 3147;
    const expectedBaseUrl = `http://${expectedHost}:${expectedPort}/v1`;

    const checks: DoctorResult['checks'] = [
      {
        name: 'Codex installed',
        status: detection.installed ? 'pass' : 'fail',
        message: detection.installed ? 'Found config at ~/.codex/config.toml' : 'Codex config not found',
      },
    ];

    if (detection.installed && detection.configPath) {
      const content = fs.readFileSync(detection.configPath, 'utf-8');
      const hasProvider = content.includes('[model_providers.ai-relay-local]');

      checks.push({
        name: 'AI Relay provider configured',
        status: hasProvider ? 'pass' : 'warn',
        message: hasProvider ? 'ai-relay-local provider found in config' : 'Run "airelay agent:install codex" first',
      });

      if (hasProvider) {
        const hasBaseUrl = content.includes(`base_url = "${expectedBaseUrl}"`);
        checks.push({
          name: 'Base URL points to local relay',
          status: hasBaseUrl ? 'pass' : 'warn',
          message: hasBaseUrl
            ? `Correctly points to ${expectedBaseUrl}`
            : `Expected base_url = "${expectedBaseUrl}" in ~/.codex/config.toml`,
        });
      }
    }

    return {
      ok: checks.every(c => c.status === 'pass'),
      checks,
    };
  }

  async uninstall(options?: UninstallOptions): Promise<UninstallResult> {
    const configPath = path.join(getHomeDir(), '.codex', 'config.toml');

    if (!fs.existsSync(configPath)) {
      throw new Error('Codex config not found');
    }

    const content = fs.readFileSync(configPath, 'utf-8');

    // Check if ai-relay-local section exists
    if (!content.includes('[model_providers.ai-relay-local]')) {
      return {
        success: false,
        message: 'ai-relay-local provider not found in config',
      };
    }

    // Remove ai-relay-local section only (preserve other user changes)
    const lines = content.split('\n');
    const filtered = [];
    let inSection = false;

    for (const line of lines) {
      if (line.trim() === '[model_providers.ai-relay-local]') {
        inSection = true;
        continue;
      }
      if (inSection && line.trim().startsWith('[')) {
        inSection = false;
      }
      if (!inSection) {
        filtered.push(line);
      }
    }

    const newContent = filtered.join('\n');

    if (options?.dryRun) {
      return {
        success: true,
        message: `Would remove ai-relay-local section from ${configPath}`,
      };
    }

    // Create backup in ~/.ai-relay/backups/ before uninstall
    const backupPath = path.join(getBackupDir(), `codex-config.toml.uninstall.${Date.now()}`);
    fs.copyFileSync(configPath, backupPath);

    // Write modified content
    fs.writeFileSync(configPath, newContent);

    return {
      success: true,
      message: `✅ Removed ai-relay-local provider\n   Backup: ${backupPath}`,
      backupPath,
    };
  }
}
