// ============================================================
// AI API Relay — /v1beta/models/[...modelAction] Route Handler
// ============================================================
// Native Google Gemini API protocol support for Antigravity CLI (`agy`),
// Gemini CLI, and Google GenAI SDKs:
//   POST /v1beta/models/{model}:generateContent
//   POST /v1beta/models/{model}:streamGenerateContent?alt=sse

import { NextRequest } from 'next/server';
import {
  validateAuth,
  relayRequest,
  validateRequestSize,
  validateContentLengthHeader,
  parseGeminiModelAction,
  transformOpenAIToGemini,
  transformOpenAIStreamToGeminiSSE,
  estimateGeminiPromptTokens,
} from '@/lib/relay';
import { collectPassthroughHeaders } from '@/lib/relay/passthrough';
import { RelayError } from '@/lib/errors';
import { createUsageEvent, getBatchRecorder, type UsageStorage } from '@/lib/usage';
import { createUsageStorage } from '@/lib/usage/factory';
import { recordRequestLog } from '@/lib/observability/request-logs';
import { estimateCompletionTokensFromStreamBytes } from '@/lib/usage/stream-usage';
import { runAfterResponse, createAfterStreamHook, type AfterStreamHook } from '@/lib/cf-env';

export const runtime = 'nodejs';
export const maxDuration = 300;

const batchRecorder = getBatchRecorder();

function geminiError(status: number, message: string, statusText = 'INVALID_ARGUMENT'): Response {
  return Response.json(
    {
      error: {
        code: status,
        message,
        status: statusText,
      },
    },
    { status }
  );
}

function wrapGeminiNativeStreamWithUsageTracking(
  upstreamBody: ReadableStream<Uint8Array>,
  apiKeyHash: string,
  providerName: string,
  model: string,
  startTime: number,
  getPromptEstimate: () => number,
  traceId: string,
  abortUpstream?: () => void,
  afterStream?: AfterStreamHook,
  usageStorage?: UsageStorage
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let streamBytes = 0;
  let lastPromptTokens = 0;
  let lastCompletionTokens = 0;
  let recorded = false;
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

  async function finalizeUsage(): Promise<void> {
    if (recorded) return;
    recorded = true;
    const promptTokens = lastPromptTokens > 0 ? lastPromptTokens : getPromptEstimate();
    const completionTokens =
      lastCompletionTokens > 0 ? lastCompletionTokens : estimateCompletionTokensFromStreamBytes(streamBytes);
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

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = await reader.read());
      } catch (err) {
        afterStream?.complete();
        controller.error(err);
        return;
      }

      if (done) {
        const bg = async () => {
          try {
            await finalizeUsage();
          } finally {
            afterStream?.complete();
          }
        };
        if (afterStream) {
          void bg();
        } else {
          runAfterResponse(bg);
        }
        controller.close();
        return;
      }

      if (value) {
        streamBytes += value.byteLength;
        const text = decoder.decode(value, { stream: true });
        if (text.includes('usageMetadata')) {
          const promptMatch = text.match(/"promptTokenCount"\s*:\s*(\d+)/);
          const candMatch = text.match(/"candidatesTokenCount"\s*:\s*(\d+)/);
          if (promptMatch) lastPromptTokens = Number(promptMatch[1]);
          if (candMatch) lastCompletionTokens = Number(candMatch[1]);
        }
        controller.enqueue(value);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
      abortUpstream?.();
      const bg = async () => {
        try {
          await finalizeUsage();
        } finally {
          afterStream?.complete();
        }
      };
      if (afterStream) {
        void bg();
      } else {
        runAfterResponse(bg);
      }
    },
  });
}

type Params = Promise<{ modelAction: string[] }>;

export async function POST(request: NextRequest, context: { params: Params }) {
  const startTime = Date.now();
  const traceId = request.headers.get('x-request-id') || `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  if (!(await validateAuth(request))) {
    return geminiError(
      401,
      'Invalid API key. Provide a valid key via x-goog-api-key, ?key=, or Authorization: Bearer.',
      'UNAUTHENTICATED'
    );
  }

  const { modelAction } = await context.params;
  const parsedAction = parseGeminiModelAction(modelAction.join('/'));
  if (!parsedAction) {
    return geminiError(
      400,
      `Unsupported Gemini model action: ${modelAction.join('/')}. Expected {model}:generateContent or {model}:streamGenerateContent.`
    );
  }

  const headerSizeCheck = validateContentLengthHeader(request.headers);
  if (!headerSizeCheck.valid) {
    return geminiError(400, headerSizeCheck.error || 'Payload too large');
  }

  const [usageStorage, rawBody] = await Promise.all([
    createUsageStorage(),
    request.text(),
  ]);

  const sizeCheck = validateRequestSize(new TextEncoder().encode(rawBody).byteLength);
  if (!sizeCheck.valid) {
    return geminiError(400, sizeCheck.error || 'Payload too large');
  }

  let geminiBody: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return geminiError(400, 'Request body must be a JSON object.');
    }
    geminiBody = parsed as Record<string, unknown>;
  } catch {
    return geminiError(400, 'Invalid JSON in request body.');
  }

  const quotaCheck = await usageStorage.checkQuota();
  if (!quotaCheck.allowed) {
    return geminiError(429, 'Global request quota exceeded.', 'RESOURCE_EXHAUSTED');
  }

  const { model, isStream } = parsedAction;
  const userAgent = request.headers.get('user-agent') || undefined;
  const passthroughHeaders = collectPassthroughHeaders(request.headers);
  const getPromptEstimate = () => estimateGeminiPromptTokens(geminiBody);

  try {
    const { response: upstreamResponse, provider, apiKey, geminiTranslatedFromOpenAI, abortUpstream } =
      await relayRequest(
        { model, stream: isStream, geminiBody },
        'geminiNative',
        userAgent,
        rawBody,
        passthroughHeaders,
        request.signal
      );

    // Upstream non-OK response
    if (!upstreamResponse.ok) {
      const errText = await upstreamResponse.text();
      const latencyMs = Date.now() - startTime;
      runAfterResponse(() =>
        recordRequestLog({
          traceId,
          timestamp: new Date().toISOString(),
          apiKeyHash: apiKey.hash,
          model,
          provider: provider.name,
          status: 'error',
          httpStatus: upstreamResponse.status,
          latencyMs,
          isStream,
          errorType: 'upstream_error',
          errorMessage: errText.slice(0, 500),
        })
      );
      return new Response(errText, {
        status: upstreamResponse.status,
        headers: {
          'Content-Type': upstreamResponse.headers.get('content-type') || 'application/json',
          'X-Relay-Provider': provider.name,
          'X-Relay-Key': apiKey.hash,
          'X-Request-ID': traceId,
        },
      });
    }

    // Streaming response
    if (isStream && upstreamResponse.body) {
      const afterStream = createAfterStreamHook();
      let stream: ReadableStream<Uint8Array>;

      if (geminiTranslatedFromOpenAI) {
        const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
        stream = transformOpenAIStreamToGeminiSSE(upstreamResponse.body, {
          abortUpstream,
          onUsage: (promptTokens, completionTokens) => {
            const p = promptTokens > 0 ? promptTokens : getPromptEstimate();
            const c = completionTokens > 0 ? completionTokens : 1;
            const latencyMs = Date.now() - startTime;
            const bg = async () => {
              try {
                await batchRecorder.record(
                  createUsageEvent({
                    provider: provider.name,
                    model,
                    apiKeyHash: apiKey.hash,
                    statusCode: 200,
                    promptTokens: p,
                    completionTokens: c,
                    latencyMs,
                    isStream: true,
                  }),
                  usageStorage
                );
                await recordRequestLog({
                  traceId,
                  timestamp: new Date().toISOString(),
                  apiKeyHash: apiKey.hash,
                  model,
                  provider: provider.name,
                  status: 'success',
                  httpStatus: 200,
                  latencyMs,
                  promptTokens: p,
                  completionTokens: c,
                  totalTokens: p + c,
                  isStream: true,
                });
                if (onVercel) {
                  await batchRecorder.flushForServerlessAfter();
                }
              } finally {
                afterStream?.complete();
              }
            };
            if (afterStream) {
              void bg();
            } else {
              runAfterResponse(bg);
            }
          },
        });
      } else {
        stream = wrapGeminiNativeStreamWithUsageTracking(
          upstreamResponse.body,
          apiKey.hash,
          provider.name,
          model,
          startTime,
          getPromptEstimate,
          traceId,
          abortUpstream,
          afterStream,
          usageStorage
        );
      }

      return new Response(stream, {
        status: upstreamResponse.status,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Relay-Provider': provider.name,
          'X-Relay-Key': apiKey.hash,
          'X-Request-ID': traceId,
        },
      });
    }

    // Non-streaming response
    let responseText = await upstreamResponse.text();
    let promptTokens = 0;
    let completionTokens = 0;

    try {
      const parsed = JSON.parse(responseText) as Record<string, unknown>;
      if (geminiTranslatedFromOpenAI) {
        const geminiResp = transformOpenAIToGemini(parsed);
        responseText = JSON.stringify(geminiResp);
        const usageMeta = geminiResp.usageMetadata as Record<string, unknown> | undefined;
        promptTokens = Number(usageMeta?.promptTokenCount || 0);
        completionTokens = Number(usageMeta?.candidatesTokenCount || 0);
      } else {
        const usageMeta = parsed.usageMetadata as Record<string, unknown> | undefined;
        promptTokens = Number(usageMeta?.promptTokenCount || 0);
        completionTokens = Number(usageMeta?.candidatesTokenCount || 0);
      }
    } catch {
      // Forward non-JSON body as-is
    }

    const finalPrompt = promptTokens > 0 ? promptTokens : getPromptEstimate();
    const finalCompletion = completionTokens > 0 ? completionTokens : Math.max(1, Math.ceil(responseText.length / 8));
    const latencyMs = Date.now() - startTime;
    const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

    runAfterResponse(async () => {
      await batchRecorder.record(
        createUsageEvent({
          provider: provider.name,
          model,
          apiKeyHash: apiKey.hash,
          statusCode: upstreamResponse.status,
          promptTokens: finalPrompt,
          completionTokens: finalCompletion,
          latencyMs,
          isStream: false,
        }),
        usageStorage
      );
      await recordRequestLog({
        traceId,
        timestamp: new Date().toISOString(),
        apiKeyHash: apiKey.hash,
        model,
        provider: provider.name,
        status: 'success',
        httpStatus: upstreamResponse.status,
        latencyMs,
        promptTokens: finalPrompt,
        completionTokens: finalCompletion,
        totalTokens: finalPrompt + finalCompletion,
        isStream: false,
      });
      if (onVercel) {
        await batchRecorder.flushForServerlessAfter();
      }
    });

    return new Response(responseText, {
      status: upstreamResponse.status,
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Provider': provider.name,
        'X-Relay-Key': apiKey.hash,
        'X-Request-ID': traceId,
      },
    });
  } catch (err) {
    const latencyMs = Date.now() - startTime;
    if (err instanceof RelayError) {
      runAfterResponse(() =>
        recordRequestLog({
          traceId,
          timestamp: new Date().toISOString(),
          model,
          status: 'error',
          httpStatus: err.status,
          latencyMs,
          isStream,
          errorType: err.type,
          errorMessage: err.message,
        })
      );
      const statusMap: Record<number, string> = {
        400: 'INVALID_ARGUMENT',
        401: 'UNAUTHENTICATED',
        403: 'PERMISSION_DENIED',
        404: 'NOT_FOUND',
        429: 'RESOURCE_EXHAUSTED',
        503: 'UNAVAILABLE',
        504: 'DEADLINE_EXCEEDED',
      };
      return geminiError(err.status, err.message, statusMap[err.status] || 'INTERNAL');
    }

    const message = err instanceof Error ? err.message : 'Internal relay error';
    runAfterResponse(() =>
      recordRequestLog({
        traceId,
        timestamp: new Date().toISOString(),
        model,
        status: 'error',
        httpStatus: 500,
        latencyMs,
        isStream,
        errorType: 'internal_error',
        errorMessage: message,
      })
    );
    return geminiError(500, message, 'INTERNAL');
  }
}
