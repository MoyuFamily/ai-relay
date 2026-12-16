// ============================================================
// AI API Relay — Provider Types (Unified)
// ============================================================

export type ProviderTier = 1 | 2 | 3;

export type KeyPoolStrategy = 'round-robin' | 'fill-first';

export type ProviderKeyStatus = 'active' | 'exhausted' | 'invalid';

export interface ProviderKeyMeta {
  label?: string;                  // User-defined tag, e.g. "公益站A-主号"
  enabled?: boolean;               // Default true; disabled keys are skipped in rotation
  weight?: number;                 // Relative weight (>= 1, default 1)
  expiresAt?: string;              // ISO timestamp; expired keys are skipped
  status?: ProviderKeyStatus;      // 'active' (default) | 'exhausted' (402/quota) | 'invalid' (401)
  statusReason?: string;           // Human-readable reason for non-active status
  statusUpdatedAt?: string;        // ISO timestamp of last status transition
}

export interface ProviderOverride {
  enabled?: boolean;
  tier?: ProviderTier;
  weight?: number;
  priceMultiplier?: number;
  keyStrategy?: KeyPoolStrategy;
  modelMapping?: Record<string, string>;
}

/**
 * Unified provider configuration.
 * All providers follow this shape — no special cases.
 */
export interface ProviderConfig {
  name: string;                    // 'openai' | 'anthropic' | 'deepseek' | 'xiaomi'
  displayName: string;             // Human-readable name
  baseUrl: string;                 // Default upstream base URL
  modelPrefixes: string[];         // e.g. ['gpt-', 'chatgpt-']
  headerFormat: 'openai' | 'anthropic' | 'azure' | 'gemini';  // Auth header format
  envKeyField: string;             // Env var name for API keys
  envBaseUrlField?: string;        // Env var name for custom base URL
  userAgent?: string;              // Fallback User-Agent for absent or generic client UAs
  models?: ModelInfo[];            // Supported models list
  modelMapping?: Record<string, string>; // User-facing model ID → upstream model ID (for virtual model names)
  fallbackProvider?: string;       // Fallback provider name when this one fails (single, legacy)
  fallbackProviders?: string[];    // Chain of fallback providers (tried in order, supersede fallbackProvider)
  isCustom?: boolean;              // Distinguish custom KV providers from static ones
  enabled?: boolean;               // Default true; disabled providers are excluded from routing
  tier?: ProviderTier;             // 1 = cheap/promo/free, 2 = regular (default), 3 = official/backup
  weight?: number;                 // Relative load weight within the same tier (default 1)
  priceMultiplier?: number;        // Relative price multiplier vs official (e.g. 0.2 = 20%, 1.0 = official)
  keyStrategy?: KeyPoolStrategy;   // Key selection strategy: 'round-robin' (default, weighted) | 'fill-first'
}

/**
 * Model metadata for /v1/models endpoint.
 */
export interface ModelInfo {
  id: string;                      // e.g. 'gpt-6-luna', 'claude-sonnet-5-5'
  displayName: string;             // e.g. 'GPT-5.4', 'Claude Sonnet 4.6'
  contextWindow: number;           // Max context tokens
  maxOutput?: number;              // Max output tokens
  supportsStream?: boolean;        // Supports streaming
  supportsVision?: boolean;        // Supports image input
  supportsTools?: boolean;         // Supports function/tool calling
  pricing?: {                      // Per-token pricing (USD)
    input: number;                 // Per 1M input tokens
    output: number;                // Per 1M output tokens
  };
}

/**
 * A single API key with metadata.
 */
export interface ApiKey {
  key: string;                     // The raw key
  hash: string;                    // Short hash for KV/logging
  provider: string;                // Provider name
}

/**
 * Key pool for a provider.
 */
export interface KeyPool {
  provider: string;
  keys: ApiKey[];
  counter: number;                 // Round-robin counter
}

/**
 * Relay result — returned from relayRequest().
 */
export interface RelayResult {
  response: Response;
  provider: ProviderConfig;
  apiKey: ApiKey;
  /** True when a Gemini-native request was translated to an OpenAI-compatible upstream. */
  geminiTranslatedFromOpenAI?: boolean;
  /** Abort the active upstream fetch (e.g. when client disconnects mid-stream). */
  abortUpstream?: () => void;
}
