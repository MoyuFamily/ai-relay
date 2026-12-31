// ============================================================
// AI API Relay — Error Handling (OpenAI-compatible format)
// ============================================================

/**
 * Standard error types matching OpenAI's error response format.
 * All errors in the relay use this class for consistent handling.
 */
export type ErrorType =
  | 'authentication_error'   // 401 — bad/missing API key
  | 'invalid_request_error'  // 400 — malformed request
  | 'rate_limit_error'       // 429 — quota exceeded
  | 'server_error'           // 500 — internal error
  | 'upstream_error'         // 502 — upstream provider failure
  | 'not_found_error'        // 404 — resource not found
  | 'client_closed_request'; // 499 — client disconnected before response

/**
 * Machine-readable error category exposed via `X-Relay-Error-Category` header
 * and `error.category` JSON field so downstream clients (e.g. Teacher Plan C)
 * can cleanly distinguish genuine relay infrastructure outages from upstream
 * credential, quota, or request-validation errors.
 *
 * Client escape-hatch rule: ONLY treat `relay_unavailable` (or network/transport
 * failures without a relay response) as eligible for direct-connect bypass.
 */
export type RelayErrorCategory =
  | 'upstream_auth'            // Upstream rejected credentials (401/403 non-quota)
  | 'upstream_quota'           // Upstream balance/quota/rate-limit exhausted (402/429/403-quota)
  | 'upstream_invalid_request' // Invalid request / unknown model / disabled provider / 400/404/422
  | 'relay_auth'               // Client's relay API key rejected (401)
  | 'relay_quota'              // Relay's own daily/monthly quota exceeded (429)
  | 'relay_unavailable';       // Genuine relay or upstream 5xx/504/network/circuit/unconfigured outage

export const RELAY_ERROR_CATEGORY_HEADER = 'X-Relay-Error-Category';

/**
 * Classify an HTTP status code passed straight through from an upstream provider.
 */
export function classifyUpstreamHttpStatus(status: number): RelayErrorCategory {
  if (status === 401 || status === 403) return 'upstream_auth';
  if (status === 402 || status === 429) return 'upstream_quota';
  if (status >= 400 && status < 500) return 'upstream_invalid_request';
  return 'relay_unavailable';
}

export interface NormalizedUpstreamError {
  body: string;
  category: RelayErrorCategory;
  contentType: 'application/json';
}

function defaultErrorTypeForStatus(status: number): ErrorType {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 400 && status < 500) return 'invalid_request_error';
  if (status >= 500) return 'upstream_error';
  return 'server_error';
}

/**
 * Normalize an upstream non-2xx error body so `X-Relay-Error-Category` and JSON
 * `error.category` always carry the identical final `RelayErrorCategory`.
 */
export function normalizeUpstreamErrorResponse(
  status: number,
  rawBody: string,
  options?: { format?: 'openai' | 'anthropic'; category?: RelayErrorCategory }
): NormalizedUpstreamError {
  const category = options?.category ?? classifyUpstreamHttpStatus(status);
  const format = options?.format ?? 'openai';

  try {
    const parsed = JSON.parse(rawBody);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.error &&
      typeof parsed.error === 'object' &&
      !Array.isArray(parsed.error)
    ) {
      return {
        body: JSON.stringify({
          ...parsed,
          error: {
            ...parsed.error,
            category,
          },
        }),
        category,
        contentType: 'application/json',
      };
    }

    const extractedMessage =
      (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.message === 'string'
            ? parsed.message
            : typeof parsed.detail === 'string'
              ? parsed.detail
              : null
        : null) || rawBody.trim().slice(0, 500) || `Upstream error (HTTP ${status})`;

    const errType = defaultErrorTypeForStatus(status);
    const wrapped =
      format === 'anthropic'
        ? { error: { type: errType, message: extractedMessage, category } }
        : { error: { message: extractedMessage, type: errType, code: status, category } };

    return {
      body: JSON.stringify(wrapped),
      category,
      contentType: 'application/json',
    };
  } catch {
    const trimmed = rawBody.trim();
    const message = trimmed ? trimmed.slice(0, 500) : `Upstream error (HTTP ${status})`;
    const errType = defaultErrorTypeForStatus(status);
    const wrapped =
      format === 'anthropic'
        ? { error: { type: errType, message, category } }
        : { error: { message, type: errType, code: status, category } };

    return {
      body: JSON.stringify(wrapped),
      category,
      contentType: 'application/json',
    };
  }
}

/**
 * Standardized relay error.
 * toResponse() returns an OpenAI-compatible JSON error body and sets
 * `X-Relay-Error-Category` when a category is attached.
 */
export class RelayError extends Error {
  public readonly type: ErrorType;
  public readonly status: number;
  public readonly category?: RelayErrorCategory;

  constructor(
    message: string,
    type: ErrorType = 'server_error',
    status: number = 500,
    category?: RelayErrorCategory
  ) {
    super(message);
    this.name = 'RelayError';
    this.type = type;
    this.status = status;
    this.category = category;
  }

  toResponse(traceId?: string): Response {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (traceId) {
      headers['X-Request-ID'] = traceId;
    }
    if (this.category) {
      headers[RELAY_ERROR_CATEGORY_HEADER] = this.category;
    }
    return new Response(
      JSON.stringify({
        error: {
          message: this.message,
          type: this.type,
          code: this.status,
          ...(this.category ? { category: this.category } : {}),
        },
      }),
      {
        status: this.status,
        headers,
      }
    );
  }
}

/**
 * Convenience factories for common error types.
 */
export function authError(message = 'Invalid API key. Provide a valid key in the Authorization header.') {
  return new RelayError(message, 'authentication_error', 401);
}

export function badRequest(message: string) {
  return new RelayError(message, 'invalid_request_error', 400);
}

export function rateLimitError(message: string, retryAfter?: number) {
  return new RelayError(message, 'rate_limit_error', 429);
}

export function upstreamError(message: string) {
  return new RelayError(message, 'upstream_error', 502);
}

export function serverError(message = 'Internal relay error.') {
  return new RelayError(message, 'server_error', 500);
}

/**
 * Standard JSON error response (for route handlers that don't use RelayError).
 */
export function jsonError(status: number, message: string, type: string = 'server_error') {
  return Response.json(
    { error: { message, type, code: status } },
    { status }
  );
}
