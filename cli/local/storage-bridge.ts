// ============================================================
// AI Relay CLI — Unified Local FileKV Storage Bridge
// ============================================================
// Bridges ~/.ai-relay/data/kv-store.json (FileKVAdapter used by the embedded
// /admin WebUI & /api/admin/* routes) with ~/.ai-relay/relay-config.json
// (written by `airelay init` and `airelay add`).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProfileDir } from './profile';
import { fileConfigToSnapshot, type ConfigSource, type FileConfig } from '../lib/config-source';
import type { ConfigSnapshot } from '../../src/lib/config-store/types';
import { PROVIDERS } from '../../src/lib/providers/registry';
import {
  getCustomProviders,
  getManagedKeys,
  saveCustomProvider,
  setManagedKeys,
} from '../../src/lib/admin/admin-config';
import { clearProvidersCache, getAllProviders } from '../../src/lib/providers';
import { getDefaultConfigStore } from '../../src/lib/config-store';

export function getLocalDataDir(): string {
  return process.env.RELAY_DATA_DIR?.trim() || path.join(getProfileDir(), 'data');
}

export function getLocalKvFilePath(): string {
  if (process.env.RELAY_STORAGE_PATH?.trim()) {
    return process.env.RELAY_STORAGE_PATH.trim();
  }
  return path.join(getLocalDataDir(), 'kv-store.json');
}

/**
 * Ensure FileKVAdapter is active for local CLI mode by pointing RELAY_DATA_DIR
 * at ~/.ai-relay/data (unless user already configured explicit storage env).
 */
export function ensureLocalDataDir(): string {
  const dataDir = getLocalDataDir();
  if (!process.env.RELAY_DATA_DIR && !process.env.RELAY_STORAGE_PATH) {
    process.env.RELAY_DATA_DIR = dataDir;
  }
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  return dataDir;
}

/**
 * Read the bootstrapped local API key from ~/.ai-relay/data/kv-store.json
 * synchronously (used by `airelay run` and `airelay agent:install`).
 */
export function getLocalBootstrappedKeySync(): string | null {
  try {
    const kvPath = getLocalKvFilePath();
    if (!fs.existsSync(kvPath)) return null;
    const raw = JSON.parse(fs.readFileSync(kvPath, 'utf-8'));
    const entry = raw?.entries?.['admin:bootstrap:auth'];
    if (!entry) return null;
    const val = typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value;
    if (val && typeof val.apiKey === 'string' && val.apiKey.trim()) {
      return val.apiKey.trim();
    }
  } catch {
    // Ignore corrupt or missing file
  }
  return null;
}

/**
 * Import providers and API keys from a relay-config.json file into FileKVAdapter
 * without clobbering existing providers/keys added via the WebUI.
 */
export async function syncRelayConfigFileToLocalKV(filePath: string): Promise<number> {
  if (!fs.existsSync(filePath)) return 0;
  ensureLocalDataDir();

  let parsed: FileConfig;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as FileConfig;
  } catch {
    return 0;
  }

  const snapshot = fileConfigToSnapshot(parsed);
  const existingCustom = await getCustomProviders(true);
  let importedCount = 0;

  for (const [id, provider] of Object.entries(snapshot.providers)) {
    const isBuiltin = Boolean(PROVIDERS[id]);
    if (!isBuiltin && !existingCustom[id]) {
      await saveCustomProvider({
        ...provider,
        name: id,
        isCustom: true,
      });
      importedCount++;
    }

    const fileKeys = snapshot.providerKeys[id] || [];
    if (fileKeys.length > 0) {
      const currentKeys = (await getManagedKeys(id, true)) || [];
      const merged = Array.from(new Set([...currentKeys, ...fileKeys]));
      if (merged.length !== currentKeys.length) {
        await setManagedKeys(id, merged);
        importedCount++;
      }
    }
  }

  if (importedCount > 0) {
    clearProvidersCache();
  }
  return importedCount;
}

/**
 * ConfigSource backed directly by the local FileKVAdapter (~/.ai-relay/data/kv-store.json)
 * so `airelay balance`, `airelay test`, and `airelay status` see WebUI-managed providers.
 */
export class LocalFileKVConfigSource implements ConfigSource {
  private readonly kvPath: string;

  constructor(kvPath?: string) {
    this.kvPath = kvPath || getLocalKvFilePath();
  }

  async load(): Promise<ConfigSnapshot> {
    ensureLocalDataDir();
    const providers = await getAllProviders(true);
    const store = getDefaultConfigStore();
    const providerKeys: Record<string, string[]> = {};
    const activeProviders: Record<string, (typeof providers)[string]> = {};

    for (const [id, cfg] of Object.entries(providers)) {
      const keys = await store.getProviderKeys(id);
      if (keys && keys.length > 0) {
        providerKeys[id] = keys;
        activeProviders[id] = cfg;
      } else if (cfg.isCustom) {
        activeProviders[id] = cfg;
      }
    }

    const [modelAliases, priorityRules, version] = await Promise.all([
      store.getModelAliases(),
      store.getPriorityRules(),
      store.getConfigVersion(),
    ]);

    return {
      version: version || 1,
      generatedAt: new Date().toISOString(),
      providers: activeProviders,
      providerKeys,
      modelAliases,
      priorityRules,
      fallbackChains: {},
    };
  }

  describe(): string {
    return 'Local WebUI Store (' + this.kvPath + ')';
  }
}
