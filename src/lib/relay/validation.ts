import { getCachedRuntimeSettingsSync } from '../admin/runtime-settings';

const DEFAULT_MAX_INLINE_IMAGE_BYTES = 1024 * 1024; // 1MB
const MIN_INLINE_IMAGE_BYTES = 1_024; // 1KB
const MAX_INLINE_IMAGE_BYTES_CEILING = 50 * 1024 * 1024; // 50MB

export function getDefaultMaxInlineImageBytes(): number {
  return DEFAULT_MAX_INLINE_IMAGE_BYTES;
}

/**
 * Effective single inline base64 image size cap in bytes.
 * Precedence: RuntimeSettings (`maxInlineImageBytes`) > `RELAY_MAX_INLINE_IMAGE_BYTES` > 1MB default.
 * `0` disables the per-image cap (total request body limit still applies).
 */
export function getMaxInlineImageBytes(): number {
  const configured = getCachedRuntimeSettingsSync().maxInlineImageBytes;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return configured === 0
      ? 0
      : Math.min(MAX_INLINE_IMAGE_BYTES_CEILING, Math.max(MIN_INLINE_IMAGE_BYTES, Math.floor(configured)));
  }
  const raw = process.env.RELAY_MAX_INLINE_IMAGE_BYTES;
  const fallback = getDefaultMaxInlineImageBytes();
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  if (parsed === 0) return 0;
  return Math.min(MAX_INLINE_IMAGE_BYTES_CEILING, Math.max(MIN_INLINE_IMAGE_BYTES, Math.floor(parsed)));
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb}MB` : `${Number(mb.toFixed(2))}MB`;
  }
  const kb = bytes / 1024;
  return Number.isInteger(kb) ? `${kb}KB` : `${Number(kb.toFixed(2))}KB`;
}

function checkBase64Length(base64Length: number, limitBytes: number): { valid: boolean; error?: string } {
  if (limitBytes <= 0) return { valid: true };
  const approximateBytes = Math.ceil((base64Length * 3) / 4);
  if (approximateBytes > limitBytes) {
    const sizeInMB = (approximateBytes / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      error: `Base64 image size exceeds the limit of ${formatByteLimit(limitBytes)} (current size: ${sizeInMB}MB).`,
    };
  }
  return { valid: true };
}

function checkBase64Bytes(base64Data: string, limitBytes: number): { valid: boolean; error?: string } {
  return checkBase64Length(base64Data.length, limitBytes);
}

function checkDataUrl(url: string, limitBytes: number): { valid: boolean; error?: string } {
  if (!url.startsWith('data:')) return { valid: true };
  const commaIdx = url.indexOf(',');
  if (commaIdx === -1) return { valid: true };
  // Compute length directly instead of slicing multi-MB base64 strings.
  return checkBase64Length(url.length - (commaIdx + 1), limitBytes);
}

/**
 * Validate base64 image sizes in request body across OpenAI Chat Completions,
 * Anthropic Messages, and OpenAI Responses API formats.
 * Respects hot-configured `RuntimeSettings.maxInlineImageBytes` and
 * `RELAY_MAX_INLINE_IMAGE_BYTES` (default 1MB; 0 disables the per-image cap).
 */
export function validateBase64ImageSizes(body: any): { valid: boolean; error?: string } {
  if (!body || typeof body !== 'object') {
    return { valid: true };
  }

  const limitBytes = getMaxInlineImageBytes();
  if (limitBytes === 0) {
    return { valid: true };
  }

  // OpenAI Chat Completions & Anthropic Messages (`messages` array)
  if (Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      if (!msg || !Array.isArray(msg.content)) continue;
      for (let j = 0; j < msg.content.length; j++) {
        const part = msg.content[j];
        if (!part || typeof part !== 'object') continue;

        // OpenAI format: { type: 'image_url', image_url: { url: 'data:...' } }
        if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
          const check = checkDataUrl(part.image_url.url, limitBytes);
          if (!check.valid) return check;
        }

        // Anthropic format: { type: 'image', source: { type: 'base64', data: '...' } }
        if (part.type === 'image' && typeof part.source?.data === 'string') {
          const check = checkBase64Bytes(part.source.data, limitBytes);
          if (!check.valid) return check;
        }
      }
    }
  }

  // OpenAI Responses API (`input` array)
  if (Array.isArray(body.input)) {
    for (let i = 0; i < body.input.length; i++) {
      const item = body.input[i];
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'input_image' && typeof item.image_url === 'string') {
        const check = checkDataUrl(item.image_url, limitBytes);
        if (!check.valid) return check;
      }
      if (Array.isArray(item.content)) {
        for (let j = 0; j < item.content.length; j++) {
          const part = item.content[j];
          if (!part || typeof part !== 'object') continue;
          const imgUrl =
            typeof part.image_url === 'string'
              ? part.image_url
              : typeof part.image_url?.url === 'string'
                ? part.image_url.url
                : null;
          if ((part.type === 'input_image' || part.type === 'image_url') && imgUrl) {
            const check = checkDataUrl(imgUrl, limitBytes);
            if (!check.valid) return check;
          }
        }
      }
    }
  }

  return { valid: true };
}

/**
 * Default cap for the total request-size guard:
 * - Vercel Hobby enforces a hard 4.5MB platform request body ceiling (413),
 *   so align our default guard to 4.5MB on Vercel to surface a structured JSON
 *   error rather than an opaque platform 413 whenever measurable.
 * - Cloudflare / VPS / Local keep a 10MB default ceiling.
 */
const DEFAULT_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const VERCEL_DEFAULT_MAX_REQUEST_BYTES = Math.floor(4.5 * 1024 * 1024);

export function getDefaultMaxRequestBytes(): number {
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    return VERCEL_DEFAULT_MAX_REQUEST_BYTES;
  }
  return DEFAULT_MAX_REQUEST_BYTES;
}

function maxRequestBytes(): number {
  const configured = getCachedRuntimeSettingsSync().maxRequestBytes;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return configured === 0 ? 0 : Math.floor(configured);
  }
  const raw = process.env.RELAY_MAX_REQUEST_BYTES;
  const fallback = getDefaultMaxRequestBytes();
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed; // 0 disables the cap
}

/**
 * Cheap O(1) total request-size guard for Cloudflare Free and pre-flight header checks.
 *
 * The precise per-image base64 scan (validateBase64ImageSizes) is O(body)
 * CPU, which CF Free's ~10ms budget can't afford on large requests. This
 * preserves equivalent abuse protection at constant cost by capping the
 * whole request size instead of scanning each image.
 * Set RELAY_MAX_REQUEST_BYTES=0 to disable.
 */
export function validateRequestSize(rawByteLength: number): { valid: boolean; error?: string } {
  const cap = maxRequestBytes();
  if (cap > 0 && rawByteLength > cap) {
    const sizeInMB = (rawByteLength / (1024 * 1024)).toFixed(2);
    const capInMB = (cap / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      error: `Request body size (${sizeInMB}MB) exceeds the limit of ${capInMB}MB.`,
    };
  }
  return { valid: true };
}

/**
 * Pre-parse Content-Length check so oversized bodies are rejected before
 * buffering `request.text()` / `request.json()` into isolate memory.
 */
export function validateContentLengthHeader(headers: Pick<Headers, 'get'>): { valid: boolean; error?: string } {
  const rawLen = headers.get('content-length');
  if (!rawLen) return { valid: true };
  const parsed = Number(rawLen);
  if (!Number.isFinite(parsed) || parsed <= 0) return { valid: true };
  return validateRequestSize(parsed);
}
