// ============================================================
// AI API Relay — /v1/responses Route Handler
//
// OpenAI Responses API support.
// Forwards requests to upstream providers via the relay layer.
//
// Usage tracking strategy (mirrors chat/completions):
// - Non-streaming: parse JSON response, extract usage → record
// - Streaming: wrap SSE stream, intercept usage events → record
// ============================================================

import { NextRequest } from 'next/server';
import { validateAuth, relayRequest, validateBase64ImageSizes, validateRequestSize, validateContentLengthHeader, readRequestTextWithLimit } from '@/lib/relay';
import { collectPassthroughHeaders } from '@/lib/relay/passthrough';
import { RelayError, RELAY_ERROR_CATEGORY_HEADER, normalizeUpstreamErrorResponse, type RelayErrorCategory } from '@/lib/errors';
import { createUsageEvent, getBatchRecorder, type UsageStorage } from '@/lib/usage';
import { createUsageStorage } from '@/lib/usage/factory';
import { recordRequestLog } from '@/lib/observability/request-logs';
import { chunkHasUsage, jsonStringFieldLength, createByteCountingStream, estimateCompletionTokensFromStreamBytes } from '@/lib/usage/stream-usage';
import { isCloudflareSync, runAfterResponse, createAfterStreamHook, type AfterStreamHook } from '@/lib/cf-env';
import { getRuntimeSettings } from '@/lib/admin/runtime-settings';

export const runtime = 'nodejs';
// Vercel Hobby (Fluid Compute) supports up to 300s maxDuration.
export const maxDuration = 300;

const batchRecorder = getBatchRecorder();

/** Rough chars-per-token estimate for fallback */
const CHARS_PER_TOKEN = 4;

/**
 * Estimate token count from text (rough fallback).
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimateTokensFromChars(charCount: number): number {
  return Math.ceil(charCount / CHARS_PER_TOKEN);
}

/**
 * Extract output text from a Responses API response for token estimation.
 */
function extractOutputText(data: Record<string, unknown>): string | null {
  if (!Array.isArray(data.output)) return null;
  let text = '';
  for (const item of data.output) {
    if (item && typeof item === 'object' && 'type' in item) {
      const obj = item as Record<string, unknown>;
      if (obj.type === 'message' && Array.isArray(obj.content)) {
        for (const part of obj.content) {
          if (part && typeof part === 'object' && 'text' in part) {
            text += String((part as { text: string }).text);
          }
        }
      }
    }
  }
  return text || null;
}

/**
 * Estimate prompt tokens from Responses API request body.
 * input can be a string or an array of items.
 */
function estimatePromptTokens(body: { input?: unknown; instructions?: string }): number {
  let totalChars = 0;

  // Count instructions
  if (body.instructions) {
    totalChars += body.instructions.length;
  }

  if (!body.input) return Math.max(1, Math.ceil(totalChars / CHARS_PER_TOKEN));

  if (typeof body.input === 'string') {
    totalChars += body.input.length;
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === 'string') {
        totalChars += item.length;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.content === 'string') {
          totalChars += obj.content.length;
        } else if (Array.isArray(obj.content)) {
          for (const part of obj.content) {
            if (typeof part === 'object' && part !== null && 'text' in part) {
              totalChars += String((part as { text: string }).text).length;
            }
          }
        }
      }
    }
  }

  return Math.max(1, Math.ceil(totalChars / CHARS_PER_TOKEN));
}

/**
 * Wrap a streaming SSE response to intercept and track token usage
 * for Responses API format.
 *
 * Responses API streaming events include:
 * - response.created
 * - response.output_item.done (contains usage in some implementations)
 * - response.completed (contains final usage)
 */
function wrapStreamWithUsageTracking(
  upstreamBody: ReadableStream<Uint8Array>,
  apiKeyHash: string,
  providerName: string,
  model: string,
  startTime: number,
  getRequestPromptTokens: () => number,
  traceId: string,
  abortUpstream?: () => void,
  afterStream?: AfterStreamHook,
  usageStorage?: UsageStorage
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastUsage: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number } | null = null;
  let accumulatedContentChars = 0;
  let recorded = false;
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

  async function recordUsage(promptTokens: number, completionTokens: number): Promise<void> {
    if (recorded) return;
    recorded = true;
    const latencyMs = Date.now() - startTime;
    const event = createUsageEvent({
      provider: providerName,
      model,
      apiKeyHash,
      statusCode: 200,
      promptTokens,
      completionTokens,
      latencyMs,
      isStream: true,
    });
    await batchRecorder.record(event, usageStorage);
    await recordRequestLog({
      traceId,
      timestamp: new Date().toISOString(),
      apiKeyHash,
      model,
      provider: providerName,
      status: 'success',
      httpStatus: 200,
      latencyMs,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      isStream: true,
    });
    if (onVercel) {
      await batchRecorder.flushForServerlessAfter();
    }
  }

  return new ReadableStream({
    async pull(controller) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = await reader.read());
      } catch (error) {
        afterStream?.complete();
        controller.error(error);
        return;
      }

      if (done) {
        // Flush remaining buffer content
        const flushed = decoder.decode();
        if (flushed) buffer += flushed;
        if (buffer.trim()) {
          const trimmed = buffer.trim();
          if (trimmed.startsWith('data: ')) {
            const data = trimmed.slice(6).trim();
            if (data !== '[DONE]') {
              try {
                const parsed = JSON.parse(data);
                if (parsed.usage) lastUsage = parsed.usage;
                if (parsed.type === 'response.completed' && parsed.response?.usage) {
                  lastUsage = parsed.response.usage;
                }
              } catch { /* not valid JSON */ }
            }
          }
        }

        // Record usage (best-effort, never stall the stream)
        const finalize = async () => {
          try {
            if (lastUsage) {
              const prompt = lastUsage.prompt_tokens ?? lastUsage.input_tokens ?? getRequestPromptTokens();
              const completion = lastUsage.completion_tokens ?? lastUsage.output_tokens ?? 0;
              await recordUsage(prompt, completion);
            } else if (accumulatedContentChars > 0) {
              await recordUsage(getRequestPromptTokens(), estimateTokensFromChars(accumulatedContentChars));
            }
          } catch (e) {
            console.error('[Usage] streaming recordUsage failed:', e);
          }
        };
        if (afterStream) {
          afterStream.schedule(finalize);
        } else {
          runAfterResponse(finalize);
        }
        controller.close();
        return;
      }

      // Pass through the chunk unchanged
      controller.enqueue(value);

      // Parse SSE lines to find usage data
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();

        if (trimmed.startsWith('data: ')) {
          const data = trimmed.slice(6).trim();
          if (data === '[DONE]') continue;

          // Fast path: response.output_text.delta chunks (the bulk of a large
          // generation) never carry token usage. Skip JSON.parse and measure
          // the delta length with a substring scan to stay under Cloudflare's
          // CPU-time budget. Usage lives only in chunks with a *_tokens field.
          if (!chunkHasUsage(data)) {
            if (!lastUsage) {
              accumulatedContentChars += jsonStringFieldLength(data, 'delta');
            }
            continue;
          }

          try {
            const parsed = JSON.parse(data);

            // Responses API usage fields
            if (parsed.usage) {
              lastUsage = parsed.usage;
            }

            // Also handle response.completed which may have final usage
            if (parsed.type === 'response.completed' && parsed.response?.usage) {
              lastUsage = parsed.response.usage;
            }
          } catch {
            // Not valid JSON, skip
          }
        }
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
      abortUpstream?.();
      afterStream?.complete();
    },
  });
}

/**
 * POST /v1/responses
 *
 * OpenAI Responses API endpoint.
 * Routes requests to the appropriate upstream provider based on model prefix.
 */
function buildResponsesErrorResponse(
  status: number,
  message: string,
  type: string,
  traceId: string,
  category: RelayErrorCategory,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code: status,
        category,
      },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': traceId,
        [RELAY_ERROR_CATEGORY_HEADER]: category,
        ...extraHeaders,
      },
    }
  );
}

export async function POST(request: NextRequest) {
  const incomingTraceId = request.headers.get('x-request-id')?.trim();
  const traceId = incomingTraceId || `trace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const routeStartTime = Date.now();
  let requestedModel: string | undefined;

  // 1. Validate authentication first so unauthenticated 401s never touch storage or buffer body
  if (!(await validateAuth(request))) {
    return buildResponsesErrorResponse(
      401,
      'Invalid API key. Provide a valid key in the Authorization header.',
      'authentication_error',
      traceId,
      'relay_auth'
    );
  }

  // 1.5. Warm RuntimeSettings (cache hit when warm) then run O(1) Content-Length pre-check
  await getRuntimeSettings().catch(() => {});
  const headerSizeCheck = validateContentLengthHeader(request.headers);
  if (!headerSizeCheck.valid) {
    return buildResponsesErrorResponse(
      400,
      headerSizeCheck.error || 'Request body too large.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  // 2. Initialize usage storage in parallel with bounded streaming body read (exact UTF-8 bytes)
  const onCloudflare = isCloudflareSync();
  const [usageStorage, rawBodyResult] = await Promise.all([
    createUsageStorage(),
    readRequestTextWithLimit(request),
  ]);
  if (!onCloudflare) {
    batchRecorder.setStorage(usageStorage as any);
  }

  if (!rawBodyResult.ok) {
    if (rawBodyResult.reason === 'too_large') {
      return buildResponsesErrorResponse(
        400,
        rawBodyResult.error,
        'invalid_request_error',
        traceId,
        'upstream_invalid_request'
      );
    }
    return buildResponsesErrorResponse(
      400,
      'Invalid JSON in request body.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  let body;
  const rawBody: string = rawBodyResult.text;
  try {
    body = JSON.parse(rawBody);
    requestedModel = body?.model;
  } catch {
    return buildResponsesErrorResponse(
      400,
      'Invalid JSON in request body.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  const totalSizeCheck = validateRequestSize(rawBodyResult.byteLength);
  const sizeCheck = !totalSizeCheck.valid
    ? totalSizeCheck
    : onCloudflare
      ? totalSizeCheck
      : validateBase64ImageSizes(body);
  if (!sizeCheck.valid) {
    return buildResponsesErrorResponse(
      400,
      sizeCheck.error || 'Request payload exceeds size limit.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  // 3. Validate required fields
  if (!body.model) {
    return buildResponsesErrorResponse(
      400,
      'Missing required field: model.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  if (body.input === undefined || body.input === null) {
    return buildResponsesErrorResponse(
      400,
      'Missing required field: input.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  if ((typeof body.input === 'string' && body.input.length === 0) ||
      (Array.isArray(body.input) && body.input.length === 0)) {
    return buildResponsesErrorResponse(
      400,
      'Field "input" must not be empty.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  // 3.5. Check rate limits (quota)
  const quota = await usageStorage.checkQuota(true);
  if (!quota.allowed) {
    return buildResponsesErrorResponse(
      429,
      `Rate limit exceeded. Daily: ${quota.dailyUsed}/${quota.dailyLimit}, Monthly: ${quota.monthlyUsed}/${quota.monthlyLimit}. Retry after ${quota.retryAfter}s.`,
      'rate_limit_error',
      traceId,
      'relay_quota',
      { 'Retry-After': String(quota.retryAfter || 60) }
    );
  }

  // Lazily estimate prompt tokens only if fallback estimation is needed
  let cachedPromptTokens: number | null = null;
  const getEstimatedPromptTokens = (): number => {
    if (cachedPromptTokens === null) {
      cachedPromptTokens = estimatePromptTokens(body);
    }
    return cachedPromptTokens;
  };

  // 4. Relay the request
  try {
    const startTime = Date.now();
    const userAgent = request.headers.get('user-agent') || undefined;
    const passthroughHeaders = collectPassthroughHeaders(request.headers);
    const { response, provider, apiKey, abortUpstream } = await relayRequest(
      body,
      'responses',
      userAgent,
      rawBody,
      passthroughHeaders,
      request.signal
    );
    const latencyMs = Date.now() - startTime;

    // 5. Stream or return the response
    if (body.stream && response.ok && response.body) {
      // Cloudflare Free (~10ms CPU/request): the precise wrapper is O(response
      // bytes) and blows the budget on large generations. Pass chunks straight
      // through, tally only byte length, and estimate completion tokens once —
      // trading usage precision for near-constant per-byte CPU. Vercel keeps the
      // exact wrapper below.
      if (isCloudflareSync()) {
        const cfBody = createByteCountingStream(
          response.body,
          (totalBytes) => {
            // Schedule usage recording in the background so slow D1/log writes
            // don't delay the client's stream close. See runAfterResponse.
            const promptTokens = getEstimatedPromptTokens();
            const completionTokens = estimateCompletionTokensFromStreamBytes(totalBytes);
            const recordLatencyMs = Date.now() - startTime;
            const event = createUsageEvent({
              provider: provider.name,
              model: body.model,
              apiKeyHash: apiKey.hash,
              statusCode: 200,
              promptTokens,
              completionTokens,
              latencyMs: recordLatencyMs,
              isStream: true,
            });
            runAfterResponse(async () => {
              await batchRecorder.record(event, usageStorage);
              await recordRequestLog({
                traceId,
                timestamp: new Date().toISOString(),
                apiKeyHash: apiKey.hash,
                model: body.model,
                provider: provider.name,
                status: 'success',
                httpStatus: 200,
                latencyMs: recordLatencyMs,
                promptTokens,
                completionTokens,
                totalTokens: promptTokens + completionTokens,
                isStream: true,
              });
            });
          },
          abortUpstream
        );
        return new Response(cfBody, {
          status: response.status,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Relay-Provider': provider.name,
            'X-Relay-Key': apiKey.hash,
            'X-Request-ID': traceId,
          },
        });
      }

      const afterStream = createAfterStreamHook();
      const wrappedBody = wrapStreamWithUsageTracking(
        response.body,
        apiKey.hash,
        provider.name,
        body.model,
        startTime,
        getEstimatedPromptTokens,
        traceId,
        abortUpstream,
        afterStream,
        usageStorage
      );
      return new Response(wrappedBody, {
        status: response.status,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Relay-Provider': provider.name,
          'X-Relay-Key': apiKey.hash,
          'X-Request-ID': traceId,
        },
      });
    } else {
      const responseBody = await response.text();

      // Track usage for non-streaming
      if (response.ok) {
        try {
          const data = JSON.parse(responseBody);
          let promptTokens = data.usage?.prompt_tokens ?? data.usage?.input_tokens ?? 0;
          let completionTokens = data.usage?.completion_tokens ?? data.usage?.output_tokens ?? 0;

          // Fallback: only when upstream omitted usage entirely
          if (!data.usage) {
            const outputText = extractOutputText(data);
            const estimatedCompletion = outputText ? estimateTokens(outputText) : estimateTokens(responseBody);
            promptTokens = getEstimatedPromptTokens();
            completionTokens = estimatedCompletion;
            console.log(`[Usage] responses non-stream fallback estimation: prompt=${promptTokens}, completion=${completionTokens}, model=${body.model}`);
          }

          const event = createUsageEvent({
            provider: provider.name,
            model: body.model,
            apiKeyHash: apiKey.hash,
            statusCode: response.status,
            promptTokens,
            completionTokens,
            latencyMs,
            isStream: false,
          });
          const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
          runAfterResponse(async () => {
            await batchRecorder.record(event, usageStorage);
            if (onVercel) {
              await batchRecorder.flushForServerlessAfter();
            }
            await recordRequestLog({
              traceId,
              timestamp: new Date().toISOString(),
              apiKeyHash: apiKey.hash,
              model: body.model,
              provider: provider.name,
              status: 'success',
              httpStatus: response.status,
              latencyMs,
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
              isStream: false,
            });
          });
        } catch (e) {
          console.error('[Usage] responses non-stream track failed:', e);
        }
      } else {
        runAfterResponse(() =>
          recordRequestLog({
            traceId,
            timestamp: new Date().toISOString(),
            apiKeyHash: apiKey.hash,
            model: body.model,
            provider: provider.name,
            status: 'error',
            httpStatus: response.status,
            latencyMs,
            isStream: Boolean(body.stream),
            errorType: 'upstream_error',
            errorMessage: responseBody.slice(0, 500),
          })
        );
      }

      let outBody = responseBody;
      const responseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Relay-Provider': provider.name,
        'X-Relay-Key': apiKey.hash,
        'X-Request-ID': traceId,
      };
      if (!response.ok) {
        const normalized = normalizeUpstreamErrorResponse(response.status, responseBody, { format: 'openai' });
        outBody = normalized.body;
        responseHeaders['Content-Type'] = normalized.contentType;
        responseHeaders[RELAY_ERROR_CATEGORY_HEADER] = normalized.category;
      }

      return new Response(outBody, {
        status: response.status,
        headers: responseHeaders,
      });
    }
  } catch (error) {
    const errLatencyMs = Date.now() - routeStartTime;
    if (error instanceof RelayError) {
      runAfterResponse(() =>
        recordRequestLog({
          traceId,
          timestamp: new Date().toISOString(),
          model: requestedModel,
          status: 'error',
          httpStatus: error.status,
          latencyMs: errLatencyMs,
          isStream: Boolean(body?.stream),
          errorType: error.type,
          errorMessage: error.message,
        })
      );
      return error.toResponse(traceId);
    }

    // Handle Responses API specific errors (e.g., Anthropic provider not supported)
    if (error instanceof Error && error.message.includes('not supported for Anthropic')) {
      runAfterResponse(() =>
        recordRequestLog({
          traceId,
          timestamp: new Date().toISOString(),
          model: requestedModel,
          status: 'error',
          httpStatus: 400,
          latencyMs: errLatencyMs,
          isStream: Boolean(body?.stream),
          errorType: 'invalid_request_error',
          errorMessage: error.message,
        })
      );
      return buildResponsesErrorResponse(
        400,
        error.message,
        'invalid_request_error',
        traceId,
        'upstream_invalid_request'
      );
    }

    console.error('Relay error:', error);
    runAfterResponse(() =>
      recordRequestLog({
        traceId,
        timestamp: new Date().toISOString(),
        model: requestedModel,
        status: 'error',
        httpStatus: 500,
        latencyMs: errLatencyMs,
        isStream: Boolean(body?.stream),
        errorType: 'server_error',
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    );
    return buildResponsesErrorResponse(500, 'Internal relay error.', 'server_error', traceId, 'relay_unavailable');
  }
}
