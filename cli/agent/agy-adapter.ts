// ============================================================
// AI Relay CLI — Antigravity CLI (agy) Agent Adapter
// ============================================================
// Safely manages ~/.gemini/antigravity-cli/settings.json:
//   - modelProvider: "gemini"
//   - customModelsConfig.customModels:
//       { "<model>": { modelName: "<model>", apiProvider: "API_PROVIDER_GOOGLE_GEMINI" } }
// The launcher supplies GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL.
// Backs up existing settings to ~/.ai-relay/backups/ before any edit.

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

const DEFAULT_AGY_MODELS = [
  'gemini-4-neon',
  'gemini-4-argon',
  'claude-sonnet-5-5',
  'gpt-6-luna',
];

const AI_RELAY_LABEL_SUFFIX = ' (AI Relay)';

interface AgyCustomModelEntry {
  modelName: string;
  label?: string;
  [key: string]: unknown;
}

function getAgySettingsPath(): string {
  return path.join(getHomeDir(), '.gemini', 'antigravity-cli', 'settings.json');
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

function readCustomModels(value: unknown): Record<string, AgyCustomModelEntry> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object') {
    throw new Error('customModels must be a model map or a legacy model array');
  }
  if (!Array.isArray(value)) return value as Record<string, AgyCustomModelEntry>;

  // Older airelay versions wrote arrays. Retain every user entry during migration.
  const models: Record<string, AgyCustomModelEntry> = {};
  for (const entry of value as AgyCustomModelEntry[]) {
    if (!entry || typeof entry.modelName !== 'string') {
      throw new Error('Legacy customModels entries must contain modelName');
    }
    addCustomModel(models, entry);
  }
  return models;
}

function addCustomModel(models: Record<string, AgyCustomModelEntry>, entry: AgyCustomModelEntry): void {
  // Preserve an existing selector by allocating a separate key for duplicates.
  let selector = entry.modelName;
  for (let suffix = 1; Object.hasOwn(models, selector); suffix++) {
    selector = `${entry.modelName} (${suffix})`;
  }
  Object.defineProperty(models, selector, { value: entry, enumerable: true, configurable: true, writable: true });
}

function isAiRelayEntry(entry: AgyCustomModelEntry): boolean {
  return Boolean(
    entry &&
      typeof entry.modelName === 'string' &&
      ((typeof entry.label === 'string' && entry.label.endsWith(AI_RELAY_LABEL_SUFFIX)) ||
        entry.modelName.includes('127.0.0.1:3147/v1beta/models/'))
  );
}

export class AgyAdapter implements AgentAdapter {
  id = 'agy' as const;
  label = 'Antigravity CLI (agy)';

  async detect(): Promise<{ installed: boolean; configPath?: string }> {
    const configPath = getAgySettingsPath();
    const dir = path.dirname(configPath);
    return {
      installed: fs.existsSync(configPath) || fs.existsSync(dir),
      configPath: fs.existsSync(configPath) ? configPath : undefined,
    };
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const configPath = getAgySettingsPath();

    let settings: Record<string, unknown>;
    let existingCustomCfg: Record<string, unknown>;
    let existingModels: Record<string, AgyCustomModelEntry>;
    try {
      settings = readJsonFileSafe(configPath);
      existingCustomCfg = (settings.customModelsConfig || {}) as Record<string, unknown>;
      existingModels = readCustomModels(existingCustomCfg.customModels);
    } catch (err) {
      return {
        success: false,
        message: `Failed to parse ${configPath}: ${(err as Error).message}`,
      };
    }

    const previousModels = Object.values(existingModels)
      .filter(isAiRelayEntry)
      .map((entry) => entry.modelName.replace(/^gemini-api:\/\/.*?\/v1beta\/models\//, ''));
    const models = options.models?.length
      ? options.models
      : previousModels.length > 0 ? previousModels : DEFAULT_AGY_MODELS;
    const customModels = Object.fromEntries(
      Object.entries(existingModels).filter(([, entry]) => !isAiRelayEntry(entry))
    );
    const registeredModels = [...new Set(models)];
    for (const modelId of registeredModels) {
      addCustomModel(customModels, {
        modelName: modelId,
        label: `${modelId}${AI_RELAY_LABEL_SUFFIX}`,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      });
    }

    const nextSettings: Record<string, unknown> = {
      ...settings,
      modelProvider: 'gemini',
      customModelsConfig: {
        ...existingCustomCfg,
        customModels,
      },
    };

    if (options.dryRun) {
      return {
        success: true,
        configPath,
        message: `Would update ${configPath}:\n${JSON.stringify({ modelProvider: 'gemini', customModelsConfig: nextSettings.customModelsConfig }, null, 2)}`,
      };
    }

    let backupPath: string | undefined;
    if (fs.existsSync(configPath)) {
      backupPath = path.join(getBackupDir(), `agy-settings.json.backup.${Date.now()}`);
      fs.copyFileSync(configPath, backupPath);
    } else {
      fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    }

    fs.writeFileSync(configPath, `${JSON.stringify(nextSettings, null, 2)}\n`, { mode: 0o600 });

    return {
      success: true,
      configPath,
      message:
        `✅ Configured Antigravity CLI (agy) in ${configPath}\n` +
        `   modelProvider = "gemini" (${registeredModels.length} AI Relay models registered)\n` +
        (backupPath ? `   Backup: ${backupPath}\n` : '') +
        '   Local gateway launch: airelay run agy\n' +
        `   Direct endpoint launch: airelay run agy --cloud ${JSON.stringify(options.localRelayUrl)}\n` +
        '   Supply the relay key through RELAY_API_KEY or --key.',
    };
  }

  async doctor(): Promise<DoctorResult> {
    const configPath = getAgySettingsPath();
    const profile = await loadProfile().catch(() => null);
    const expectedBaseUrl = `http://${profile?.listenHost || '127.0.0.1'}:${profile?.listenPort || 3147}`;
    const checks: DoctorResult['checks'] = [];

    const hasFile = fs.existsSync(configPath);
    checks.push({
      name: 'Antigravity CLI settings.json',
      status: hasFile ? 'pass' : 'warn',
      message: hasFile
        ? `Found ${configPath}`
        : `Not found (${configPath}). Run "airelay agent:install agy" first.`,
    });

    if (hasFile) {
      try {
        const settings = readJsonFileSafe(configPath);
        const isGeminiProvider = settings.modelProvider === 'gemini';
        checks.push({
          name: 'modelProvider = "gemini"',
          status: isGeminiProvider ? 'pass' : 'warn',
          message: isGeminiProvider
            ? 'modelProvider is set to "gemini"'
            : `Current modelProvider is ${JSON.stringify(settings.modelProvider ?? '(unset)')}; run "airelay agent:install agy"`,
        });

        const customCfg = (settings.customModelsConfig || {}) as Record<string, unknown>;
        const legacy = Array.isArray(customCfg.customModels);
        const relayModels = Object.values(readCustomModels(customCfg.customModels)).filter(isAiRelayEntry);
        const compatible = !legacy && relayModels.every(
          (entry) => entry.apiProvider === 'API_PROVIDER_GOOGLE_GEMINI' && !entry.modelName.startsWith('gemini-api://')
        );
        checks.push({
          name: 'AI Relay customModels entries',
          status: compatible && relayModels.length > 0 ? 'pass' : 'warn',
          message:
            !compatible
              ? 'Legacy agy configuration detected. Run "airelay agent:install agy" to migrate'
              : relayModels.length > 0
                ? `Found ${relayModels.length} AI Relay model(s) in customModelsConfig`
                : 'No AI Relay models configured; run "airelay agent:install agy"',
        });
      } catch (err) {
        checks.push({
          name: 'Parse settings.json',
          status: 'fail',
          message: `Invalid JSON: ${(err as Error).message}`,
        });
      }
    }

    checks.push({
      name: 'GEMINI_API_KEY environment variable',
      status: process.env.GEMINI_API_KEY ? 'pass' : 'warn',
      message: process.env.GEMINI_API_KEY
        ? 'GEMINI_API_KEY is set in current shell'
        : 'Not set in shell (launch via "airelay run agy" to inject automatically)',
    });
    checks.push({
      name: 'GOOGLE_GEMINI_BASE_URL environment variable',
      status: process.env.GOOGLE_GEMINI_BASE_URL ? 'pass' : 'warn',
      message: process.env.GOOGLE_GEMINI_BASE_URL
        ? 'GOOGLE_GEMINI_BASE_URL is set in current shell'
        : 'Launch via "airelay run agy" to inject the relay root URL automatically',
    });

    try {
      const res = await fetch(`${expectedBaseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      checks.push({
        name: 'Local relay reachability',
        status: res.ok ? 'pass' : 'warn',
        message: res.ok
          ? `${expectedBaseUrl}/health responded HTTP ${res.status}`
          : `${expectedBaseUrl}/health returned HTTP ${res.status}`,
      });
    } catch {
      checks.push({
        name: 'Local relay reachability',
        status: 'warn',
        message: `Local relay not running at ${expectedBaseUrl} — start with "airelay start -d"`,
      });
    }

    return {
      ok: checks.every((c) => c.status === 'pass'),
      checks,
    };
  }

  async uninstall(options?: UninstallOptions): Promise<UninstallResult> {
    const configPath = getAgySettingsPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Antigravity CLI settings not found at ${configPath}` };
    }

    const settings = readJsonFileSafe(configPath);
    const customCfg =
      settings.customModelsConfig && typeof settings.customModelsConfig === 'object'
        ? { ...(settings.customModelsConfig as Record<string, unknown>) }
        : null;
    const entries = Object.entries(readCustomModels(customCfg?.customModels));
    const remaining = entries.filter(([, entry]) => !isAiRelayEntry(entry));

    if (remaining.length === entries.length) {
      return { success: false, message: 'No AI Relay configuration found in ~/.gemini/antigravity-cli/settings.json' };
    }

    const nextSettings: Record<string, unknown> = { ...settings };
    if (customCfg) {
      if (remaining.length > 0) {
        nextSettings.customModelsConfig = { ...customCfg, customModels: Object.fromEntries(remaining) };
      } else {
        delete customCfg.customModels;
        if (Object.keys(customCfg).length > 0) {
          nextSettings.customModelsConfig = customCfg;
        } else {
          delete nextSettings.customModelsConfig;
        }
      }
    }
    if (remaining.length === 0 && nextSettings.modelProvider === 'gemini') {
      delete nextSettings.modelProvider;
    }

    if (options?.dryRun) {
      return {
        success: true,
        message: `Would remove AI Relay customModels entries from ${configPath}`,
      };
    }

    const backupPath = path.join(getBackupDir(), `agy-settings.json.uninstall.${Date.now()}`);
    fs.copyFileSync(configPath, backupPath);
    fs.writeFileSync(configPath, `${JSON.stringify(nextSettings, null, 2)}\n`, { mode: 0o600 });

    return {
      success: true,
      backupPath,
      message: `✅ Removed AI Relay settings from ${configPath}\n   Backup: ${backupPath}`,
    };
  }
}
