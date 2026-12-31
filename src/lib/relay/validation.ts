import { getCachedRuntimeSettingsSync } from '../admin/runtime-settings';

const DEFAULT_MAX_INLINE_IMAGE_BYTES = 1024 * 1024; // 1 MiB (decoded image bytes)
const MIN_INLINE_IMAGE_BYTES = 1_024; // 1 KiB
const MAX_INLINE_IMAGE_BYTES_CEILING = 50 * 1024 * 1024; // 50 MiB

/**
 * Un-disableable deployment hard cap for total HTTP request body size (UTF-8 bytes).
 * Setting `maxRequestBytes = 0` or `RELAY_MAX_REQUEST_BYTES = 0` disables ONLY the
 * configurable soft cap; this hard cap always bounds streaming body reads to protect
 * Node/VPS memory against unbounded-body DoS attacks.
 */
export const MAX_REQUEST_BYTES_HARD_CAP = 100 * 1024 * 1024; // 100 MiB
const MIN_REQUEST_BYTES = 1_024; // 1 KiB

/**
 * Default soft caps for total HTTP request body size (complete UTF-8 JSON bytes,
 * including base64-encoded inline images which expand ~33% over decoded bytes):
 * - Vercel Hobby / Functions enforces an upstream platform request ceiling of ~4.5 MiB
 *   (413 before Next.js runs). We align the Vercel default soft cap to 4.5 MiB so
 *   oversized requests surface as structured JSON rather than an opaque platform 413.
 *   Note: raising soft cap on Vercel cannot bypass Vercel's platform 4.5 MiB ceiling;
 *   large vision payloads (e.g. Teacher CPA-first >= 8 MiB UTF-8 JSON) require VPS/Node.
 * - VPS / Docker / Local Node & Cloudflare Workers default to 10 MiB (>= 8 MiB).
 */
const DEFAULT_MAX_REQUEST_BYTES = 10 * 1024 * 1024; // 10 MiB
export const VERCEL_PLATFORM_MAX_REQUEST_BYTES = Math.floor(4.5 * 1024 * 1024); // ~4.5 MiB

export function getDefaultMaxInlineImageBytes(): number {
  return DEFAULT_MAX_INLINE_IMAGE_BYTES;
}

export function getHardMaxRequestBytes(): number {
  return MAX_REQUEST_BYTES_HARD_CAP;
}

/**
 * Effective single inline base64 image size cap in DECODED bytes.
 * Precedence: RuntimeSettings (`maxInlineImageBytes`) > `RELAY_MAX_INLINE_IMAGE_BYTES` > 1 MiB default.
 * `0` disables the per-image cap (total UTF-8 request body cap still applies).
 *
 * Cross-platform note: On Cloudflare Workers, per-image O(body) scanning is intentionally
 * skipped to stay within the ~10ms Free CPU budget; Cloudflare enforces total UTF-8
 * `maxRequestBytes` (bounded by the 100 MiB hard cap) instead.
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
      error: `Base64 image size exceeds the limit of ${formatByteLimit(limitBytes)} (decoded size: ~${sizeInMB}MB; inline base64 adds ~33% to total UTF-8 request body — raise RuntimeSettings.maxInlineImageBytes or RELAY_MAX_INLINE_IMAGE_BYTES on VPS/Node if larger HD images are expected).`,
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
 * Validate base64 image sizes (decoded bytes) in request body across OpenAI Chat Completions,
 * Anthropic Messages, and OpenAI Responses API formats.
 * Respects hot-configured `RuntimeSettings.maxInlineImageBytes` and
 * `RELAY_MAX_INLINE_IMAGE_BYTES` (default 1 MiB; 0 disables the per-image cap).
 *
 * Note: Skipped on Cloudflare Workers (where only total UTF-8 `maxRequestBytes` is enforced).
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

export function getDefaultMaxRequestBytes(): number {
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    return VERCEL_PLATFORM_MAX_REQUEST_BYTES;
  }
  return DEFAULT_MAX_REQUEST_BYTES;
}

/**
 * Configurable soft request body cap (UTF-8 bytes).
 * Returns `0` when soft cap is disabled (the 100 MiB hard cap still applies).
 * Clamped to `[1024, MAX_REQUEST_BYTES_HARD_CAP]` for both RuntimeSettings and env var.
 */
export function getSoftMaxRequestBytes(): number {
  const configured = getCachedRuntimeSettingsSync().maxRequestBytes;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return configured === 0
      ? 0
      : Math.min(MAX_REQUEST_BYTES_HARD_CAP, Math.max(MIN_REQUEST_BYTES, Math.floor(configured)));
  }
  const raw = process.env.RELAY_MAX_REQUEST_BYTES;
  const fallback = getDefaultMaxRequestBytes();
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  if (parsed === 0) return 0; // disables soft cap only; hard cap still applies
  return Math.min(MAX_REQUEST_BYTES_HARD_CAP, Math.max(MIN_REQUEST_BYTES, Math.floor(parsed)));
}

/**
 * Effective request body byte limit (UTF-8 bytes) enforced on both header pre-checks
 * and bounded streaming body reads. Always capped by `MAX_REQUEST_BYTES_HARD_CAP` (100 MiB).
 */
export function getEffectiveMaxRequestBytes(): { limitBytes: number; isHardCapOnly: boolean } {
  const hardCap = getHardMaxRequestBytes();
  const softCap = getSoftMaxRequestBytes();
  if (softCap <= 0) {
    return { limitBytes: hardCap, isHardCapOnly: true };
  }
  return { limitBytes: Math.min(softCap, hardCap), isHardCapOnly: false };
}

/**
 * Exact UTF-8 byte length of a string (avoids JS `string.length` UTF-16 undercounting
 * on non-ASCII / CJK / emoji payloads).
 */
export function getUtf8ByteLength(text: string): number {
  if (typeof Buffer !== 'undefined') {
    return Buffer.byteLength(text, 'utf8');
  }
  return new TextEncoder().encode(text).byteLength;
}

function buildRequestSizeError(rawByteLength: number, limitBytes: number, isHardCapOnly: boolean): string {
  const sizeInMB = (rawByteLength / (1024 * 1024)).toFixed(2);
  const capInMB = (limitBytes / (1024 * 1024)).toFixed(2);
  if (isHardCapOnly) {
    return `Request body size (${sizeInMB}MB UTF-8) exceeds the limit of ${capInMB}MB (deployment hard cap).`;
  }
  return `Request body size (${sizeInMB}MB UTF-8) exceeds the limit of ${capInMB}MB (total JSON payload; inline base64 images expand ~33% over decoded size).`;
}

/**
 * O(1) total UTF-8 request-size guard.
 * Setting `maxRequestBytes = 0` / `RELAY_MAX_REQUEST_BYTES = 0` disables the soft cap
 * only; the 100 MiB hard cap is always enforced.
 */
export function validateRequestSize(rawByteLength: number): { valid: boolean; error?: string } {
  const { limitBytes, isHardCapOnly } = getEffectiveMaxRequestBytes();
  if (rawByteLength > limitBytes) {
    return {
      valid: false,
      error: buildRequestSizeError(rawByteLength, limitBytes, isHardCapOnly),
    };
  }
  return { valid: true };
}

/**
 * Pre-parse Content-Length check so oversized bodies are rejected before
 * reading request streams into memory.
 */
export function validateContentLengthHeader(headers: Pick<Headers, 'get'>): { valid: boolean; error?: string } {
  const rawLen = headers.get('content-length');
  if (!rawLen) return { valid: true };
  const parsed = Number(rawLen);
  if (!Number.isFinite(parsed) || parsed <= 0) return { valid: true };
  return validateRequestSize(parsed);
}

export type BoundedBodyReadResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large'; byteLength: number; error: string }
  | { ok: false; reason: 'read_error'; byteLength: number };

/**
 * Read a Request body as UTF-8 text while enforcing the effective byte limit
 * incrementally on incoming stream chunks (cancelling the stream immediately
 * upon overflow instead of buffering an unbounded body into Node/VPS memory).
 * Returns exact UTF-8 `byteLength`.
 */
export async function readRequestTextWithLimit(
  request: Request,
  overrideLimitBytes?: number
): Promise<BoundedBodyReadResult> {
  const effective = getEffectiveMaxRequestBytes();
  const hardCap = getHardMaxRequestBytes();
  const limitBytes =
    typeof overrideLimitBytes === 'number' && Number.isFinite(overrideLimitBytes) && overrideLimitBytes > 0
      ? Math.min(Math.floor(overrideLimitBytes), hardCap)
      : effective.limitBytes;
  const isHardCapOnly =
    overrideLimitBytes !== undefined ? limitBytes >= hardCap : effective.isHardCapOnly;

  // Fast reject on Content-Length before pulling chunks
  const rawLen = request.headers?.get?.('content-length');
  if (rawLen) {
    const parsedLen = Number(rawLen);
    if (Number.isFinite(parsedLen) && parsedLen > limitBytes) {
      if (request.body && typeof request.body.cancel === 'function') {
        await request.body.cancel().catch(() => {});
      }
      return {
        ok: false,
        reason: 'too_large',
        byteLength: parsedLen,
        error: buildRequestSizeError(parsedLen, limitBytes, isHardCapOnly),
      };
    }
  }

  // Stream-bounded read when ReadableStream body is available
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > limitBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            reason: 'too_large',
            byteLength: totalBytes,
            error: buildRequestSizeError(totalBytes, limitBytes, isHardCapOnly),
          };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return { ok: true, text, byteLength: totalBytes };
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: 'read_error', byteLength: totalBytes };
    }
  }

  // Fallback for synthetic/null-body Requests
  try {
    const text = await request.text();
    const byteLength = getUtf8ByteLength(text);
    if (byteLength > limitBytes) {
      return {
        ok: false,
        reason: 'too_large',
        byteLength,
        error: buildRequestSizeError(byteLength, limitBytes, isHardCapOnly),
      };
    }
    return { ok: true, text, byteLength };
  } catch {
    return { ok: false, reason: 'read_error', byteLength: 0 };
  }
}
