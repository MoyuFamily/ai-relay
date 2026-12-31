// ============================================================
// AI API Relay — Automatic Model Metadata Inference
// ============================================================
// Infers contextWindow, maxOutput, and capability flags from:
//   1. Explicit fields returned by upstream / stored in config
//   2. Built-in PROVIDERS catalog exact match (with or without vendor prefix)
//   3. Well-known model family patterns
//   4. Unified sensible defaults (128K context, 16K maxOutput, tools enabled)

import { PROVIDERS } from './registry';
import type { ModelInfo } from './types';

const NON_CHAT_PATTERN = /(embed|rerank|whisper|tts|audio|speech|transcribe|moderation|dall-e|image|flux|stable-diffusion|midjourney|cogview|wanx)/i;
const VISION_HINT_PATTERN = /(vision|[-_]vl\b|omni|multimodal|pixtral|llama-4)/i;
/** Explicit text-only naming suffix/token guard so models like `evomap-gpt-6-text` are never misclassified as vision. */
const TEXT_ONLY_HINT_PATTERN = /(?:^|[-_])text(?:-only)?(?:$|[-_])/i;
/** Confirmed vendor-prefixed GPT relay namespaces verified to mirror OpenAI multimodal models. */
const CONFIRMED_GPT_RELAY_PREFIX_PATTERN = /^evomap[-_]/;

interface InferredDefaults {
  contextWindow: number;
  maxOutput: number;
  supportsStream: boolean;
  supportsVision: boolean;
  supportsTools: boolean;
  pricing?: { input: number; output: number };
}

/** Lazy-built lookup index of built-in models by full ID and bare (prefix-stripped) ID */
let builtInModelMap: Map<string, ModelInfo> | null = null;

function getBuiltInModelMap(): Map<string, ModelInfo> {
  if (builtInModelMap) return builtInModelMap;
  const map = new Map<string, ModelInfo>();
  for (const provider of Object.values(PROVIDERS)) {
    for (const model of provider.models || []) {
      const fullKey = model.id.toLowerCase();
      if (!map.has(fullKey)) {
        map.set(fullKey, model);
      }
      const slashIdx = fullKey.lastIndexOf('/');
      if (slashIdx >= 0) {
        const bareKey = fullKey.slice(slashIdx + 1);
        if (bareKey && !map.has(bareKey)) {
          map.set(bareKey, model);
        }
      }
    }
  }
  builtInModelMap = map;
  return map;
}

function findBuiltInModel(modelId: string): ModelInfo | undefined {
  const map = getBuiltInModelMap();
  const normalized = modelId.trim().toLowerCase();
  const direct = map.get(normalized);
  if (direct) return direct;

  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx >= 0) {
    return map.get(normalized.slice(slashIdx + 1));
  }
  return undefined;
}

function inferFamilyDefaults(modelId: string): InferredDefaults {
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;

  // 1. Utility / non-chat models (embeddings, audio, image generation, moderation)
  if (NON_CHAT_PATTERN.test(bare)) {
    return {
      contextWindow: /(embed|rerank)/i.test(bare) ? 8192 : 4096,
      maxOutput: 4096,
      supportsStream: false,
      supportsVision: false,
      supportsTools: false,
    };
  }

  // 2. Built-in curated model exact match
  const builtIn = findBuiltInModel(lower);
  if (builtIn) {
    return {
      contextWindow: builtIn.contextWindow,
      maxOutput: builtIn.maxOutput ?? 16384,
      supportsStream: builtIn.supportsStream ?? true,
      supportsVision: builtIn.supportsVision ?? false,
      supportsTools: builtIn.supportsTools ?? true,
      pricing: builtIn.pricing,
    };
  }

  // 3. Model family heuristics
  if (bare.startsWith('gemini-') || bare.includes('gemini')) {
    return {
      contextWindow: 1_000_000,
      maxOutput: 65_536,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    };
  }

  if (bare.startsWith('claude-') || bare.includes('claude')) {
    const isGen5 = /claude-(?:[a-z]+-)?5(?:\.|-|$)/i.test(bare);
    return {
      contextWindow: isGen5 ? 1_000_000 : 200_000,
      maxOutput: isGen5 ? 128_000 : 64_000,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    };
  }

  // Normalize only confirmed OpenAI-compatible relay prefixes (e.g. `evomap-gpt-6-luna`),
  // never arbitrary unknown vendor prefixes such as `vendor-gpt-6-text`.
  const normalizedGptBare = CONFIRMED_GPT_RELAY_PREFIX_PATTERN.test(bare)
    ? bare.replace(CONFIRMED_GPT_RELAY_PREFIX_PATTERN, '')
    : bare;
  const isTextOnlyModel = TEXT_ONLY_HINT_PATTERN.test(bare);

  if (/^gpt-6(?:\b|[-.])/.test(normalizedGptBare)) {
    return {
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      supportsStream: true,
      supportsVision: !isTextOnlyModel,
      supportsTools: true,
    };
  }

  if (/^gpt-5(?:\b|[-.])/.test(normalizedGptBare)) {
    return {
      contextWindow: 400_000,
      maxOutput: 128_000,
      supportsStream: true,
      supportsVision: !isTextOnlyModel,
      supportsTools: true,
    };
  }

  if (/^(o3|o4)(?:\b|-)/.test(normalizedGptBare)) {
    return {
      contextWindow: 200_000,
      maxOutput: 100_000,
      supportsStream: true,
      supportsVision: !isTextOnlyModel,
      supportsTools: true,
    };
  }

  if (/^(gpt-|chatgpt-|o1\b|o1-)/.test(normalizedGptBare)) {
    return {
      contextWindow: 128_000,
      maxOutput: 16_384,
      supportsStream: true,
      supportsVision: !isTextOnlyModel,
      supportsTools: true,
    };
  }

  if (bare.includes('deepseek')) {
    const isV4OrFlash = /deepseek-(v4|flash)/i.test(bare);
    return {
      contextWindow: isV4OrFlash ? 1_048_576 : 128_000,
      maxOutput: isV4OrFlash ? 128_000 : 16_384,
      supportsStream: true,
      supportsVision: VISION_HINT_PATTERN.test(bare),
      supportsTools: true,
    };
  }

  if (bare.startsWith('mimo-')) {
    return {
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    };
  }

  if (bare.startsWith('grok-')) {
    return {
      contextWindow: 256_000,
      maxOutput: 32_768,
      supportsStream: true,
      supportsVision: true,
      supportsTools: true,
    };
  }

  if (/^(qwen|qwq)/i.test(bare)) {
    return {
      contextWindow: 131_072,
      maxOutput: 16_384,
      supportsStream: true,
      supportsVision: VISION_HINT_PATTERN.test(bare),
      supportsTools: true,
    };
  }

  if (/^(glm-|doubao-|ep-|ernie-|kimi-|moonshot-|minimax|mistral|codestral|llama|gemma)/i.test(bare)) {
    return {
      contextWindow: 128_000,
      maxOutput: 16_384,
      supportsStream: true,
      supportsVision: VISION_HINT_PATTERN.test(bare),
      supportsTools: true,
    };
  }

  // 4. Universal sensible fallback for any modern OpenAI-compatible chat model
  return {
    contextWindow: 128_000,
    maxOutput: 16_384,
    supportsStream: true,
    supportsVision: VISION_HINT_PATTERN.test(bare),
    supportsTools: true,
  };
}

function positiveNum(val: unknown): number | undefined {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function explicitBool(val: unknown): boolean | undefined {
  return typeof val === 'boolean' ? val : undefined;
}

/**
 * Normalizes a raw model record (from upstream `/models`, saved config, or UI input)
 * and automatically fills missing contextWindow, maxOutput, and capability metadata.
 */
export function inferModelMetadata(
  modelId: string,
  raw?: Partial<ModelInfo> & Record<string, any>
): ModelInfo {
  const id = modelId.trim();
  const defaults = inferFamilyDefaults(id);

  const contextWindow =
    positiveNum(raw?.contextWindow) ??
    positiveNum(raw?.context_window) ??
    positiveNum(raw?.context_length) ??
    positiveNum(raw?.max_context_length) ??
    defaults.contextWindow;

  const maxOutput =
    positiveNum(raw?.maxOutput) ??
    positiveNum(raw?.max_output) ??
    positiveNum(raw?.max_completion_tokens) ??
    positiveNum(raw?.max_tokens) ??
    defaults.maxOutput;

  const supportsStream =
    explicitBool(raw?.supportsStream) ??
    explicitBool(raw?.supports_stream) ??
    defaults.supportsStream;

  const supportsVision =
    explicitBool(raw?.supportsVision) ??
    explicitBool(raw?.supports_vision) ??
    defaults.supportsVision;

  const supportsTools =
    explicitBool(raw?.supportsTools) ??
    explicitBool(raw?.supports_tools) ??
    defaults.supportsTools;

  const displayName =
    typeof raw?.displayName === 'string' && raw.displayName.trim()
      ? raw.displayName.trim()
      : id;

  const pricing =
    raw?.pricing && typeof raw.pricing === 'object'
      ? {
          input: Number(raw.pricing.input) || 0,
          output: Number(raw.pricing.output) || 0,
        }
      : defaults.pricing;

  return {
    id,
    displayName,
    contextWindow,
    maxOutput,
    supportsStream,
    supportsVision,
    supportsTools,
    ...(pricing ? { pricing } : {}),
  };
}

/** Format token counts compactly for UI badges (e.g., 1000000 -> "1M", 128000 -> "128K") */
export function formatTokenCountCompact(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}
