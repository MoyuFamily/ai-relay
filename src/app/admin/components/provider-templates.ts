import { isAllowedProviderBaseUrl } from '@/lib/providers/url-validation';
import {
  deriveProviderIdFromBaseUrl,
  formatProviderDisplayName,
  normalizeProviderId,
  resolveImportedProviderId,
  type ProviderIdentity,
} from '../provider-import';

export type ProviderHeaderFormat = 'openai' | 'anthropic' | 'azure';
export type ProviderTemplateCategory = 'popular' | 'cn' | 'other';

export interface ProviderTemplate {
  id: string;
  label: string;
  shortLabel?: string;
  description: string;
  descriptionZh?: string;
  category?: ProviderTemplateCategory;
  name: string;
  displayName: string;
  baseUrl: string;
  headerFormat: ProviderHeaderFormat;
  modelPrefixes: string[];
  envKeyField: string;
  keyPlaceholder?: string;
  keyHintZh?: string;
  keyHintEn?: string;
  consoleUrl?: string;
  keyOptional?: boolean;
  isCustom?: boolean;
  requiresBaseUrl?: boolean;
  requiresModelPrefixes?: boolean;
}

export interface ProviderTemplateForm {
  id: string;
  displayName: string;
  baseUrl: string;
  headerFormat: ProviderHeaderFormat;
  modelPrefixes: string[];
  envKeyField: string;
}

export interface DraftProviderPayload {
  name: string;
  displayName: string;
  baseUrl: string;
  headerFormat: ProviderHeaderFormat;
  modelPrefixes: string[];
  envKeyField: string;
  userAgent?: string;
  models: Array<{
    id: string;
    displayName: string;
    contextWindow: number;
    maxOutput?: number;
    supportsStream?: boolean;
    supportsVision?: boolean;
    supportsTools?: boolean;
    pricing?: { input: number; output: number };
  }>;
}

export const PROVIDER_TEMPLATES: ProviderTemplate[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    shortLabel: 'OpenAI',
    description: 'GPT-6 / GPT-6.2 / embeddings / audio models',
    descriptionZh: '官方 GPT 系列模型，直接粘贴 API Key 即可',
    category: 'popular',
    name: 'openai',
    displayName: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    headerFormat: 'openai',
    modelPrefixes: ['gpt-', 'chatgpt-', 'whisper-', 'tts-', 'text-embedding-'],
    envKeyField: 'OPENAI_KEYS',
    keyPlaceholder: 'sk-proj-... 或 sk-...',
    keyHintZh: '在 OpenAI Platform 生成，通常以 sk- 开头',
    keyHintEn: 'Created in OpenAI Platform, usually starts with sk-',
    consoleUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    shortLabel: 'Anthropic',
    description: 'Claude 5.5 / Fable 5.2 via x-api-key auth',
    descriptionZh: '官方 Claude 系列模型，已自动配置 x-api-key 认证',
    category: 'popular',
    name: 'anthropic',
    displayName: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    headerFormat: 'anthropic',
    modelPrefixes: ['claude-'],
    envKeyField: 'CLAUDE_KEYS',
    keyPlaceholder: 'sk-ant-api03-...',
    keyHintZh: '在 Anthropic Console 生成，通常以 sk-ant- 开头',
    keyHintEn: 'Created in Anthropic Console, usually starts with sk-ant-',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    id: 'google',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    description: 'Gemini 4 (Neon / Argon / Hydrogen) & 3.8 Flash OpenAI-compatible endpoint',
    descriptionZh: 'Google AI Studio 官方接口，免费额度友好',
    category: 'popular',
    name: 'google',
    displayName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    headerFormat: 'openai',
    modelPrefixes: ['gemini-'],
    envKeyField: 'GEMINI_KEYS',
    keyPlaceholder: 'AIzaSy...',
    keyHintZh: '在 Google AI Studio 免费创建，通常以 AIza 开头',
    keyHintEn: 'Created in Google AI Studio, usually starts with AIza',
    consoleUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    description: 'Unified aggregator for 300+ models via one key',
    descriptionZh: '一个 Key 聚合 300+ 模型（OpenAI / Claude / Gemini 等）',
    category: 'popular',
    name: 'openrouter',
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    headerFormat: 'openai',
    modelPrefixes: ['openrouter/', 'openai/', 'anthropic/', 'google/', 'deepseek/', 'meta-llama/', 'x-ai/', 'qwen/', 'mistralai/'],
    envKeyField: 'OPENROUTER_KEYS',
    keyPlaceholder: 'sk-or-v1-...',
    keyHintZh: '在 OpenRouter Keys 页面创建，通常以 sk-or- 开头',
    keyHintEn: 'Created in OpenRouter Keys, usually starts with sk-or-',
    consoleUrl: 'https://openrouter.ai/keys',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    shortLabel: '硅基流动',
    description: 'DeepSeek / Qwen / GLM high-speed OpenAI-compatible API',
    descriptionZh: '国内高速聚合 DeepSeek / Qwen / GLM，注册即送额度',
    category: 'cn',
    name: 'siliconflow',
    displayName: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    headerFormat: 'openai',
    modelPrefixes: ['deepseek-ai/', 'Qwen/', 'THUDM/', 'Pro/'],
    envKeyField: 'SILICONFLOW_KEYS',
    keyPlaceholder: 'sk-...',
    keyHintZh: '在硅基流动控制台「API 密钥」页面创建',
    keyHintEn: 'Created under SiliconFlow Console → API Keys',
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'aliyun',
    label: '阿里云通义',
    shortLabel: '阿里云通义',
    description: 'Qwen / 通义千问 via DashScope OpenAI-compatible API',
    descriptionZh: '阿里云百炼 / 通义千问 Qwen 官方接口',
    category: 'cn',
    name: 'aliyun',
    displayName: '阿里云通义',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    headerFormat: 'openai',
    modelPrefixes: ['qwen-'],
    envKeyField: 'ALIYUN_KEYS',
    keyPlaceholder: 'sk-...',
    keyHintZh: '在阿里云百炼控制台创建 API Key',
    keyHintEn: 'Created in Alibaba Cloud Model Studio (DashScope)',
    consoleUrl: 'https://bailian.console.aliyun.com/',
  },
  {
    id: 'volcengine',
    label: '火山方舟 Ark',
    shortLabel: '火山方舟',
    description: '豆包 Doubao & DeepSeek via Volcengine Ark OpenAI API',
    descriptionZh: '字节跳动豆包 Doubao & DeepSeek 满血版接口',
    category: 'cn',
    name: 'volcengine',
    displayName: '火山方舟 Ark',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    headerFormat: 'openai',
    modelPrefixes: ['doubao-', 'ep-'],
    envKeyField: 'VOLCENGINE_KEYS',
    keyPlaceholder: '输入火山方舟 API Key...',
    keyHintZh: '在火山方舟控制台「API Key 管理」中创建',
    keyHintEn: 'Created in Volcengine Ark → API Key Management',
    consoleUrl: 'https://console.volcengine.com/ark',
  },
  {
    id: 'zhipu',
    label: '智谱清言 Zhipu',
    shortLabel: '智谱 GLM',
    description: 'GLM models via BigModel OpenAI-compatible API',
    descriptionZh: '智谱 BigModel 开放平台 GLM 系列接口',
    category: 'cn',
    name: 'zhipu',
    displayName: '智谱清言 Zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    headerFormat: 'openai',
    modelPrefixes: ['glm-'],
    envKeyField: 'ZHIPU_KEYS',
    keyPlaceholder: '输入智谱 API Key...',
    keyHintZh: '在智谱开放平台「API Keys」页面获取',
    keyHintEn: 'Created in Zhipu BigModel → API Keys',
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  {
    id: 'baidu',
    label: '百度文心',
    shortLabel: '百度文心',
    description: 'ERNIE / 文心大模型 via Qianfan OpenAI-compatible API',
    descriptionZh: '百度智能云千帆大模型平台兼容接口',
    category: 'cn',
    name: 'baidu',
    displayName: '百度文心',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    headerFormat: 'openai',
    modelPrefixes: ['ernie-'],
    envKeyField: 'BAIDU_KEYS',
    keyPlaceholder: 'bce-v3/...',
    keyHintZh: '在百度千帆控制台创建 API Key',
    keyHintEn: 'Created in Baidu Qianfan Console',
    consoleUrl: 'https://console.bce.baidu.com/qianfan/ais/console/apiKey',
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    shortLabel: 'xAI Grok',
    description: 'Grok models via xAI OpenAI-compatible API',
    descriptionZh: 'xAI 官方 Grok 模型接口',
    category: 'other',
    name: 'xai',
    displayName: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    headerFormat: 'openai',
    modelPrefixes: ['grok-'],
    envKeyField: 'XAI_KEYS',
    keyPlaceholder: 'xai-...',
    keyHintZh: '在 xAI Console 创建，通常以 xai- 开头',
    keyHintEn: 'Created in xAI Console, usually starts with xai-',
    consoleUrl: 'https://console.x.ai/',
  },
  {
    id: 'azure',
    label: 'Azure OpenAI',
    shortLabel: 'Azure',
    description: 'Azure endpoint + deployment prefixes supplied by user',
    descriptionZh: '微软 Azure OpenAI，需填写你的专属部署地址',
    category: 'other',
    name: 'azure_openai',
    displayName: 'Azure OpenAI',
    baseUrl: '',
    headerFormat: 'azure',
    modelPrefixes: [],
    envKeyField: 'AZURE_OPENAI_KEYS',
    keyPlaceholder: '输入 Azure API Key...',
    keyHintZh: '在 Azure Portal 的「密钥和终结点」页面复制',
    keyHintEn: 'Copied from Azure Portal → Keys and Endpoint',
    requiresBaseUrl: true,
    requiresModelPrefixes: true,
  },
  {
    id: 'mistral',
    label: 'Mistral',
    shortLabel: 'Mistral',
    description: 'Mistral and Codestral OpenAI-compatible API',
    descriptionZh: 'Mistral / Codestral 官方接口',
    category: 'other',
    name: 'mistral',
    displayName: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    headerFormat: 'openai',
    modelPrefixes: ['mistral-', 'codestral-'],
    envKeyField: 'MISTRAL_KEYS',
    keyPlaceholder: '输入 Mistral API Key...',
    keyHintZh: '在 Mistral Console 创建 API Key',
    keyHintEn: 'Created in Mistral Console',
    consoleUrl: 'https://console.mistral.ai/api-keys/',
  },
  {
    id: 'groq',
    label: 'Groq',
    shortLabel: 'Groq',
    description: 'Fast OpenAI-compatible Llama / Mixtral / Gemma inference',
    descriptionZh: '超低延迟 Llama / Gemma 推理接口',
    category: 'other',
    name: 'groq',
    displayName: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    headerFormat: 'openai',
    modelPrefixes: ['llama-', 'mixtral-', 'gemma-'],
    envKeyField: 'GROQ_KEYS',
    keyPlaceholder: 'gsk_...',
    keyHintZh: '在 Groq Console 创建，通常以 gsk_ 开头',
    keyHintEn: 'Created in Groq Console, usually starts with gsk_',
    consoleUrl: 'https://console.groq.com/keys',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    shortLabel: 'DeepSeek',
    description: 'DeepSeek OpenAI-compatible endpoint',
    descriptionZh: 'DeepSeek 官方高性价比接口，直接贴 Key 即可',
    category: 'popular',
    name: 'deepseek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    headerFormat: 'openai',
    modelPrefixes: ['deepseek-'],
    envKeyField: 'DEEPSEEK_KEYS',
    keyPlaceholder: 'sk-...',
    keyHintZh: '在 DeepSeek 开放平台创建，通常以 sk- 开头',
    keyHintEn: 'Created in DeepSeek Platform, usually starts with sk-',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'ollama',
    label: 'Ollama (本地)',
    shortLabel: 'Ollama 本地',
    description: 'Local Ollama / LM Studio OpenAI-compatible endpoint',
    descriptionZh: '本机或局域网运行的 Ollama / LM Studio，无需真实密钥',
    category: 'other',
    name: 'ollama',
    displayName: 'Ollama Local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    headerFormat: 'openai',
    modelPrefixes: ['llama', 'qwen', 'mistral', 'gemma'],
    envKeyField: 'OLLAMA_KEYS',
    keyPlaceholder: 'ollama（本地可留空）',
    keyHintZh: '本地 Ollama 通常无需鉴权，留空会自动使用占位值',
    keyHintEn: 'Local Ollama needs no real key; leave blank to use default placeholder',
    keyOptional: true,
    requiresBaseUrl: true,
  },
  {
    id: 'custom',
    label: '自定义 / Custom',
    shortLabel: '中转站 / 自定义',
    description: 'Manual provider configuration for any compatible upstream',
    descriptionZh: '任意第三方中转站（NewAPI / OneAPI / 公益站等），只需填网址和 Key',
    category: 'popular',
    name: '',
    displayName: '',
    baseUrl: '',
    headerFormat: 'openai',
    modelPrefixes: [],
    envKeyField: '',
    keyPlaceholder: 'sk-...',
    keyHintZh: '填写中转站地址和 API Key，保存时会自动识别模型与路由规则',
    keyHintEn: 'Enter your relay URL & API Key — models and routing prefixes are auto-detected',
    isCustom: true,
    requiresBaseUrl: true,
    requiresModelPrefixes: true,
  },
];

export function findProviderTemplate(templateId: string): ProviderTemplate | undefined {
  return PROVIDER_TEMPLATES.find((template) => template.id === templateId);
}

export function buildEnvKeyField(providerId: string): string {
  return providerId.trim() ? `${providerId.trim().toUpperCase()}_KEYS` : '';
}

export function applyProviderTemplate(template: ProviderTemplate): ProviderTemplateForm {
  return {
    id: template.name,
    displayName: template.displayName,
    baseUrl: template.baseUrl,
    headerFormat: template.headerFormat,
    modelPrefixes: [...template.modelPrefixes],
    envKeyField: template.envKeyField,
  };
}

export function parseModelPrefixes(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((prefix) => prefix.trim())
    .filter(Boolean);
}

export function buildDraftProvider(input: {
  id: string;
  displayName: string;
  baseUrl: string;
  headerFormat: ProviderHeaderFormat;
  modelPrefixesText: string;
  userAgent?: string;
  models: DraftProviderPayload['models'];
}): DraftProviderPayload {
  const name = input.id.trim();
  const userAgent = input.userAgent?.trim();
  return {
    name,
    displayName: input.displayName.trim(),
    baseUrl: input.baseUrl.trim(),
    headerFormat: input.headerFormat,
    modelPrefixes: parseModelPrefixes(input.modelPrefixesText),
    envKeyField: buildEnvKeyField(name),
    userAgent: userAgent || undefined,
    models: input.models,
  };
}

export const buildDraftProviderFromForm = buildDraftProvider;

export function validateApiKeyInput(apiKey: string, minLength = 20): string | null {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    return 'missing-api-key';
  }
  if (minLength > 0 && trimmed.length < minLength) {
    return 'api-key-too-short';
  }
  if (/\s/.test(trimmed)) {
    return 'api-key-has-space';
  }
  return null;
}

export const isAllowedBaseUrl = isAllowedProviderBaseUrl;

export function validateDraftProvider(provider: DraftProviderPayload): string | null {
  if (!provider.name.trim() || !/^[a-zA-Z0-9_]+$/.test(provider.name.trim())) {
    return 'invalid-provider-id';
  }
  if (!provider.displayName.trim()) {
    return 'missing-display-name';
  }
  if (!isAllowedBaseUrl(provider.baseUrl)) {
    return 'invalid-base-url';
  }
  if (!provider.modelPrefixes.length) {
    return 'missing-model-prefixes';
  }
  return null;
}

/**
 * Translate internal validation error codes into friendly, actionable guidance.
 */
export function formatValidationError(
  code: string | null | undefined,
  lang: 'zh' | 'en',
  minLength = 20
): string {
  if (!code) return '';
  const zh: Record<string, string> = {
    'missing-api-key': '请先粘贴 API Key',
    'api-key-too-short': `API Key 长度不足（至少 ${minLength} 位），请检查是否复制完整`,
    'api-key-has-space': 'API Key 中不能包含空格或换行，请检查粘贴内容',
    'invalid-provider-id': '供应商 ID 仅支持英文字母、数字和下划线（可在高级设置中调整）',
    'missing-display-name': '请填写供应商名称',
    'invalid-base-url': '接口地址必须以 https:// 开头（本机 Ollama 允许 http://127.0.0.1 或 localhost）',
    'missing-model-prefixes': '请填写至少一个模型前缀，或先点击“自动识别模型”',
  };
  const en: Record<string, string> = {
    'missing-api-key': 'Please paste an API Key first.',
    'api-key-too-short': `API Key looks too short (minimum ${minLength} characters). Make sure you copied the full key.`,
    'api-key-has-space': 'API Key cannot contain spaces or line breaks.',
    'invalid-provider-id': 'Provider ID must contain only letters, numbers, and underscores (see Advanced Settings).',
    'missing-display-name': 'Please enter a provider name.',
    'invalid-base-url': 'Base URL must start with https:// (local http://localhost or 127.0.0.1 is allowed for Ollama).',
    'missing-model-prefixes': 'Enter at least one model prefix, or click "Auto-detect models" first.',
  };
  const dict = lang === 'zh' ? zh : en;
  return dict[code] || code;
}

/**
 * Detects whether a pasted string looks like a Cherry Studio import link
 * or NewAPI channel JSON so beginners can paste it anywhere.
 */
export function detectSmartPaste(input: string): 'cherrystudio' | 'newapi-json' | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^cherrystudio:\/\/providers\/api-keys/i.test(trimmed)) {
    return 'cherrystudio';
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      const hasUrl = typeof parsed?.url === 'string' || typeof parsed?.baseUrl === 'string';
      const hasKey = typeof parsed?.key === 'string' || typeof parsed?.apiKey === 'string';
      if (hasUrl && hasKey) return 'newapi-json';
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Generates a clean, collision-free Provider ID and Display Name for a custom provider
 * from the Base URL or user-entered Display Name so beginners never have to craft IDs manually.
 */
export function autoGenerateCustomProviderIdentity(
  baseUrl: string,
  displayName: string,
  existingProviders: ProviderIdentity[]
): { id: string; displayName: string } {
  const trimmedName = displayName.trim();
  const trimmedUrl = baseUrl.trim();
  let rawBase = '';

  if (trimmedUrl) {
    try {
      // Only derive from URL when it parses as a real URL with hostname
      const parsed = new URL(trimmedUrl);
      if (parsed.hostname) {
        rawBase = deriveProviderIdFromBaseUrl(trimmedUrl);
      }
    } catch {
      rawBase = '';
    }
  }

  if (!rawBase && trimmedName) {
    const asciiCandidate = normalizeProviderId(trimmedName);
    rawBase = asciiCandidate !== 'newapi' ? asciiCandidate : 'custom_relay';
  }

  const candidateId = rawBase || 'custom_relay';
  const safeId = resolveImportedProviderId(candidateId, existingProviders);
  const safeDisplayName = trimmedName || formatProviderDisplayName(rawBase || safeId);

  return {
    id: safeId,
    displayName: safeDisplayName,
  };
}
