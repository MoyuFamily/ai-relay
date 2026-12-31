// ============================================================
// AI API Relay — /v1/messages Route Handler
//
// Anthropic Messages API support for Claude-compatible clients.
// ============================================================

import { NextRequest } from 'next/server';
import { validateAuth, relayRequest, validateBase64ImageSizes, validateRequestSize, validateContentLengthHeader, readRequestTextWithLimit } from '@/lib/relay';
import { transformOpenAIToAnthropic } from '@/lib/relay/transform';
import { collectPassthroughHeaders } from '@/lib/relay/passthrough';
import { RelayError, RELAY_ERROR_CATEGORY_HEADER, normalizeUpstreamErrorResponse, type RelayErrorCategory } from '@/lib/errors';
import { createUsageEvent, getBatchRecorder, type UsageStorage } from '@/lib/usage';
import { createUsageStorage } from '@/lib/usage/factory';
import { recordRequestLog } from '@/lib/observability/request-logs';
import { chunkHasUsage, jsonStringFieldLength, createByteCountingStream, estimateCompletionTokensFromStreamBytes } from '@/lib/usage/stream-usage';
import { isCloudflareSync, runAfterResponse, createAfterStreamHook, type AfterStreamHook } from '@/lib/cf-env';
import { getRuntimeSettings } from '@/lib/admin/runtime-settings';
import type { AnthropicMessagesRequest } from '@/lib/types';

export const runtime = 'nodejs';
// Vercel Hobby (Fluid Compute) supports up to 300s maxDuration.
export const maxDuration = 300;

const batchRecorder = getBatchRecorder();

const CHARS_PER_TOKEN = 4;

function jsonError(
  status: number,
  message: string,
  type = 'invalid_request_error',
  traceId?: string,
  category?: RelayErrorCategory,
  extraHeaders?: Record<string, string>
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(traceId ? { 'X-Request-ID': traceId } : {}),
    ...(category ? { [RELAY_ERROR_CATEGORY_HEADER]: category } : {}),
    ...extraHeaders,
  };
  return new Response(
    JSON.stringify({
      error: {
        type,
        message,
        ...(category ? { category } : {}),
      },
    }),
    { status, headers }
  );
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}

function estimateTokensFromChars(charCount: number): number {
  return Math.max(1, Math.ceil(charCount / CHARS_PER_TOKEN));
}

const OPENAI_TO_ANTHROPIC_STOP_REASON: Record<string, string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  content_filter: 'stop_sequence',
};

function countContentChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part && typeof part === 'object') {
      const text = (part as Record<string, unknown>).text;
      if (typeof text === 'string') total += text.length;
    }
  }
  return total;
}

function estimatePromptTokens(body: AnthropicMessagesRequest): number {
  let totalChars = countContentChars(body.system);
  const msgs = body.messages;
  if (Array.isArray(msgs)) {
    for (let i = 0; i < msgs.length; i++) {
      totalChars += countContentChars(msgs[i]?.content);
    }
    if (msgs.length > 0) totalChars += msgs.length;
  }
  return estimateTokensFromChars(totalChars);
}

function countOutputChars(data: Record<string, unknown>): number {
  if (!Array.isArray(data.content)) return 0;
  let total = 0;
  for (let i = 0; i < data.content.length; i++) {
    const part = data.content[i];
    if (part && typeof part === 'object') {
      const text = (part as Record<string, unknown>).text;
      if (typeof text === 'string') total += text.length;
    }
  }
  return total;
}

function wrapAnthropicStreamWithUsageTracking(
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
  let accumulatedContentChars = 0;
  let lastUsage: { input_tokens?: number; output_tokens?: number } | null = null;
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
        const finalize = async () => {
          try {
            if (lastUsage) {
              await recordUsage(lastUsage.input_tokens ?? getRequestPromptTokens(), lastUsage.output_tokens ?? 0);
            } else if (accumulatedContentChars > 0) {
              await recordUsage(getRequestPromptTokens(), estimateTokensFromChars(accumulatedContentChars));
            }
          } catch (error) {
            console.error('[Usage] anthropic stream recordUsage failed:', error);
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

      controller.enqueue(value);

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ')) continue;
        const data = trimmed.slice(6);

        // Fast path: skip JSON.parse for content_block_delta chunks (the bulk
        // of a large generation). Usage lives only in message_start /
        // message_delta, which always carry a *_tokens field.
        if (!chunkHasUsage(data)) {
          if (!lastUsage?.output_tokens) {
            accumulatedContentChars += jsonStringFieldLength(data, 'text');
          }
          continue;
        }

        try {
          const parsed = JSON.parse(data);
          if (parsed.type === 'message_start' && parsed.message?.usage) {
            lastUsage = {
              input_tokens: parsed.message.usage.input_tokens,
              output_tokens: parsed.message.usage.output_tokens,
            };
          }
          if (parsed.type === 'message_delta' && parsed.usage) {
            lastUsage = {
              input_tokens: lastUsage?.input_tokens,
              output_tokens: parsed.usage.output_tokens,
            };
          }
        } catch {
          // Ignore non-JSON SSE payloads.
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

function wrapOpenAIStreamToAnthropic(
  openAiStream: ReadableStream<Uint8Array>,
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
  const reader = openAiStream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let messageId = `msg_${Date.now().toString(36)}`;
  let hasSentStart = false;
  let accumulatedCompletionChars = 0;
  let recorded = false;
  let lastFinishReason: string | null = null;
  let inputTokensFromUsage: number | null = null;
  let outputTokensFromUsage: number | null = null;
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

  // Anthropic content blocks are addressed by a monotonic index. A text block
  // (if any) occupies the lowest indices; each OpenAI tool_call becomes its own
  // tool_use block. We track which blocks are open so we can emit the matching
  // content_block_stop before moving on / finishing.
  let nextBlockIndex = 0;
  let textBlockIndex: number | null = null;
  let textBlockOpen = false;
  // OpenAI streams tool_calls keyed by their own `index`; map that to our
  // Anthropic block index and remember whether the block is still open.
  const toolBlocks = new Map<number, { blockIndex: number; open: boolean }>();

  async function recordUsage(pTokens: number, cTokens: number): Promise<void> {
    if (recorded) return;
    recorded = true;
    const latencyMs = Date.now() - startTime;
    const event = createUsageEvent({
      provider: providerName,
      model,
      apiKeyHash,
      statusCode: 200,
      promptTokens: pTokens,
      completionTokens: cTokens,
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
      promptTokens: pTokens,
      completionTokens: cTokens,
      totalTokens: pTokens + cTokens,
      isStream: true,
    });
  }

  function formatSseEvent(event: Record<string, unknown>): Uint8Array {
    return encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  function ensureStarted(controller: ReadableStreamDefaultController<Uint8Array>) {
    if (hasSentStart) return;
    hasSentStart = true;
    controller.enqueue(formatSseEvent({
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokensFromUsage ?? getRequestPromptTokens(),
          output_tokens: 0,
        },
      },
    }));
    controller.enqueue(formatSseEvent({ type: 'ping' }));
  }

  function closeTextBlock(controller: ReadableStreamDefaultController<Uint8Array>) {
    if (textBlockOpen && textBlockIndex !== null) {
      controller.enqueue(formatSseEvent({ type: 'content_block_stop', index: textBlockIndex }));
      textBlockOpen = false;
    }
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            // Empty upstream stream: ensure we at least emit message_start/stop so
            // the client gets a parseable (albeit empty) response instead of hanging.
            if (!hasSentStart) {
              ensureStarted(controller);
            }

            if (hasSentStart) {
              closeTextBlock(controller);
              for (const tb of toolBlocks.values()) {
                if (tb.open) {
                  controller.enqueue(formatSseEvent({ type: 'content_block_stop', index: tb.blockIndex }));
                  tb.open = false;
                }
              }

              const stopReason = lastFinishReason
                ? (OPENAI_TO_ANTHROPIC_STOP_REASON[lastFinishReason] || 'end_turn')
                : 'end_turn';

              const finalPromptTokens = inputTokensFromUsage ?? getRequestPromptTokens();
              const finalCompletionTokens =
                outputTokensFromUsage ?? (accumulatedCompletionChars > 0 ? estimateTokensFromChars(accumulatedCompletionChars) : 0);

              controller.enqueue(formatSseEvent({
                type: 'message_delta',
                delta: {
                  stop_reason: stopReason,
                  stop_sequence: null,
                },
                usage: {
                  output_tokens: finalCompletionTokens,
                },
              }));

              controller.enqueue(formatSseEvent({
                type: 'message_stop',
              }));

              const finalize = async () => {
                try {
                  await recordUsage(finalPromptTokens, finalCompletionTokens);
                  if (onVercel) {
                    await batchRecorder.flushForServerlessAfter();
                  }
                } catch (error) {
                  console.error('[Usage] translate stream recordUsage failed:', error);
                }
              };
              if (afterStream) {
                afterStream.schedule(finalize);
              } else {
                runAfterResponse(finalize);
              }
              controller.close();
            } else {
              afterStream?.complete();
              controller.close();
            }
            return;
          }

          let emitted = false;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6).trim();
            if (data === '[DONE]') continue;

            try {
              const parsed = JSON.parse(data);
              if (parsed.id) messageId = parsed.id;

              if (parsed.usage) {
                if (typeof parsed.usage.prompt_tokens === 'number') {
                  inputTokensFromUsage = parsed.usage.prompt_tokens;
                }
                if (typeof parsed.usage.completion_tokens === 'number') {
                  outputTokensFromUsage = parsed.usage.completion_tokens;
                }
              }

              const choice = parsed.choices?.[0];
              if (!choice) continue;

              if (choice.finish_reason) {
                lastFinishReason = choice.finish_reason;
              }

              const delta = choice.delta || {};
              const content: string = delta.content || '';

              // --- Text delta ---
              if (content) {
                ensureStarted(controller);
                if (textBlockIndex === null) {
                  textBlockIndex = nextBlockIndex++;
                }
                if (!textBlockOpen) {
                  textBlockOpen = true;
                  controller.enqueue(formatSseEvent({
                    type: 'content_block_start',
                    index: textBlockIndex,
                    content_block: { type: 'text', text: '' },
                  }));
                }
                accumulatedCompletionChars += content.length;
                controller.enqueue(formatSseEvent({
                  type: 'content_block_delta',
                  index: textBlockIndex,
                  delta: { type: 'text_delta', text: content },
                }));
                emitted = true;
              }

              // --- Tool call deltas ---
              if (Array.isArray(delta.tool_calls)) {
                ensureStarted(controller);
                for (const tc of delta.tool_calls) {
                  const oaIndex = typeof tc.index === 'number' ? tc.index : 0;
                  let block = toolBlocks.get(oaIndex);

                  if (!block) {
                    closeTextBlock(controller);
                    const blockIndex = nextBlockIndex++;
                    block = { blockIndex, open: true };
                    toolBlocks.set(oaIndex, block);
                    controller.enqueue(formatSseEvent({
                      type: 'content_block_start',
                      index: blockIndex,
                      content_block: {
                        type: 'tool_use',
                        id: tc.id || `toolu_${Date.now().toString(36)}_${oaIndex}`,
                        name: tc.function?.name || '',
                        input: {},
                      },
                    }));
                    emitted = true;
                  }

                  const argChunk: string = tc.function?.arguments || '';
                  if (argChunk) {
                    accumulatedCompletionChars += argChunk.length;
                    controller.enqueue(formatSseEvent({
                      type: 'content_block_delta',
                      index: block.blockIndex,
                      delta: { type: 'input_json_delta', partial_json: argChunk },
                    }));
                    emitted = true;
                  }
                }
              }
            } catch {
              // Ignore non-JSON SSE payloads.
            }
          }

          // Yield back to downstream pull() for backpressure once at least one chunk is enqueued.
          if (emitted) return;
        }
      } catch (err) {
        afterStream?.complete();
        controller.error(err);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
      abortUpstream?.();
      afterStream?.complete();
    },
  });
}

function validateBody(body: Partial<AnthropicMessagesRequest>): string | null {
  if (!body.model || typeof body.model !== 'string') {
    return 'Missing required field: model.';
  }
  if (!Number.isFinite(body.max_tokens) || Number(body.max_tokens) <= 0) {
    return 'Missing or invalid required field: max_tokens.';
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return 'Missing or empty required field: messages.';
  }
  return null;
}

export async function POST(request: NextRequest) {
  const incomingTraceId = request.headers.get('x-request-id')?.trim();
  const traceId = incomingTraceId || `trace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const routeStartTime = Date.now();

  if (!(await validateAuth(request))) {
    return jsonError(
      401,
      'Invalid API key. Provide a valid key in the Authorization or x-api-key header.',
      'authentication_error',
      traceId,
      'relay_auth'
    );
  }

  await getRuntimeSettings().catch(() => {});
  const headerSizeCheck = validateContentLengthHeader(request.headers);
  if (!headerSizeCheck.valid) {
    return jsonError(
      400,
      headerSizeCheck.error || 'Request body too large.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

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
      return jsonError(400, rawBodyResult.error, 'invalid_request_error', traceId, 'upstream_invalid_request');
    }
    return jsonError(400, 'Invalid JSON in request body.', 'invalid_request_error', traceId, 'upstream_invalid_request');
  }

  let body: AnthropicMessagesRequest;
  const rawBody: string = rawBodyResult.text;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonError(400, 'Invalid JSON in request body.', 'invalid_request_error', traceId, 'upstream_invalid_request');
  }

  const totalSizeCheck = validateRequestSize(rawBodyResult.byteLength);
  const sizeCheck = !totalSizeCheck.valid
    ? totalSizeCheck
    : onCloudflare
      ? totalSizeCheck
      : validateBase64ImageSizes(body);
  if (!sizeCheck.valid) {
    return jsonError(
      400,
      sizeCheck.error || 'Request payload exceeds size limit.',
      'invalid_request_error',
      traceId,
      'upstream_invalid_request'
    );
  }

  const validationError = validateBody(body);
  if (validationError) {
    return jsonError(400, validationError, 'invalid_request_error', traceId, 'upstream_invalid_request');
  }

  const quota = await usageStorage.checkQuota(true);
  if (!quota.allowed) {
    return jsonError(
      429,
      `Rate limit exceeded. Daily: ${quota.dailyUsed}/${quota.dailyLimit}, Monthly: ${quota.monthlyUsed}/${quota.monthlyLimit}. Retry after ${quota.retryAfter}s.`,
      'rate_limit_error',
      traceId,
      'relay_quota',
      { 'Retry-After': String(quota.retryAfter || 60) }
    );
  }

  let cachedPromptTokens: number | null = null;
  const getEstimatedPromptTokens = (): number => {
    if (cachedPromptTokens === null) {
      cachedPromptTokens = estimatePromptTokens(body);
    }
    return cachedPromptTokens;
  };

  try {
    const startTime = Date.now();
    const userAgent = request.headers.get('user-agent') || undefined;
    const passthroughHeaders = collectPassthroughHeaders(request.headers);
    const { response, provider, apiKey, abortUpstream } = await relayRequest(
      body,
      'anthropicMessages',
      userAgent,
      rawBody,
      passthroughHeaders,
      request.signal
    );
    const latencyMs = Date.now() - startTime;

    const isAnthropic = provider.headerFormat === 'anthropic';

    if (body.stream && response.ok && response.body) {
      // Cloudflare Free (~10ms CPU/request): the precise wrapper is O(response
      // bytes) and blows the budget on large generations. Pass chunks straight
      // through, tally only byte length, and estimate completion tokens once —
      // trading usage precision for near-constant per-byte CPU. Vercel keeps the
      // exact wrapper below.
      //
      // Only valid when upstream is already Anthropic SSE: the bytes are
      // forwarded unchanged. For non-anthropic providers the OpenAI→Anthropic
      // stream translation below is mandatory, so CF must fall through to it.
      if (isCloudflareSync() && isAnthropic) {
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
      const wrappedBody = isAnthropic
        ? wrapAnthropicStreamWithUsageTracking(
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
          )
        : wrapOpenAIStreamToAnthropic(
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
    }

    let responseBody = await response.text();

    if (response.ok) {
      try {
        let promptTokens: number;
        let completionTokens: number;

        if (isAnthropic) {
          const data = JSON.parse(responseBody);
          promptTokens = data.usage?.input_tokens ?? getEstimatedPromptTokens();
          completionTokens = data.usage?.output_tokens ?? estimateTokensFromChars(countOutputChars(data));
        } else {
          // Translate OpenAI response to Anthropic format
          const openAiData = JSON.parse(responseBody);
          const translatedData = transformOpenAIToAnthropic(openAiData, body.model);
          responseBody = JSON.stringify(translatedData);
          promptTokens = openAiData.usage?.prompt_tokens ?? getEstimatedPromptTokens();
          completionTokens = openAiData.usage?.completion_tokens ?? estimateTokensFromChars(countOutputChars(translatedData as any));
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
      } catch (error) {
        console.error('[Usage] response translation / usage tracking failed:', error);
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
      'Content-Type': isAnthropic ? (response.headers.get('content-type') || 'application/json') : 'application/json',
      'X-Relay-Provider': provider.name,
      'X-Relay-Key': apiKey.hash,
      'X-Request-ID': traceId,
    };
    if (!response.ok) {
      const normalized = normalizeUpstreamErrorResponse(response.status, responseBody, { format: 'anthropic' });
      outBody = normalized.body;
      responseHeaders['Content-Type'] = normalized.contentType;
      responseHeaders[RELAY_ERROR_CATEGORY_HEADER] = normalized.category;
    }

    return new Response(outBody, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error) {
    const errLatencyMs = Date.now() - routeStartTime;
    if (error instanceof RelayError) {
      runAfterResponse(() =>
        recordRequestLog({
          traceId,
          timestamp: new Date().toISOString(),
          model: body?.model,
          status: 'error',
          httpStatus: error.status,
          latencyMs: errLatencyMs,
          isStream: Boolean(body?.stream),
          errorType: error.type,
          errorMessage: error.message,
        })
      );
      return jsonError(error.status, error.message, error.type, traceId, error.category);
    }

    console.error('Anthropic relay error:', error);
    runAfterResponse(() =>
      recordRequestLog({
        traceId,
        timestamp: new Date().toISOString(),
        model: body?.model,
        status: 'error',
        httpStatus: 500,
        latencyMs: errLatencyMs,
        isStream: Boolean(body?.stream),
        errorType: 'server_error',
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    );
    return jsonError(500, 'Internal relay error.', 'server_error', traceId, 'relay_unavailable');
  }
}
