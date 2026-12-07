// ============================================================
// AI API Relay — Gemini Native Protocol Transforms
// ============================================================
// Supports Google Gemini native `/v1beta/models/{model}:generateContent`
// and `:streamGenerateContent` (used by Antigravity CLI `agy` and Gemini CLI):
//   - Direct pass-through to Gemini-native upstreams
//   - Bidirectional Gemini ↔ OpenAI translation for OpenAI-compatible relays

export type GeminiAction = 'generateContent' | 'streamGenerateContent';

export interface ParsedGeminiModelAction {
  model: string;
  action: GeminiAction;
  isStream: boolean;
}

/**
 * Parse `{model}:generateContent` or `{model}:streamGenerateContent`.
 * Also tolerates leading `models/` prefix if present.
 */
export function parseGeminiModelAction(rawSegment: string): ParsedGeminiModelAction | null {
  const decoded = decodeURIComponent(rawSegment).replace(/^models\//, '');
  const colonIdx = decoded.lastIndexOf(':');
  if (colonIdx <= 0) return null;

  const model = decoded.slice(0, colonIdx).trim();
  const action = decoded.slice(colonIdx + 1).trim();
  if (!model) return null;

  if (action !== 'generateContent' && action !== 'streamGenerateContent') {
    return null;
  }

  return {
    model,
    action,
    isStream: action === 'streamGenerateContent',
  };
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
  functionCall?: { name?: string; args?: Record<string, unknown> };
  functionResponse?: { name?: string; response?: unknown };
}

interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

function extractTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  const chunks: string[] = [];
  for (const part of parts) {
    if (part && typeof part === 'object' && typeof (part as GeminiPart).text === 'string') {
      chunks.push((part as GeminiPart).text!);
    }
  }
  return chunks.join('\n');
}

/**
 * Convert a Gemini native GenerateContent request payload into an OpenAI
 * Chat Completions request payload.
 */
export function transformGeminiToOpenAI(
  geminiBody: Record<string, unknown>,
  model: string,
  isStream: boolean
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  // System instruction (supports both camelCase and snake_case)
  const sysInstr = (geminiBody.systemInstruction ?? geminiBody.system_instruction) as
    | { parts?: GeminiPart[] }
    | string
    | undefined;
  if (typeof sysInstr === 'string' && sysInstr.trim()) {
    messages.push({ role: 'system', content: sysInstr });
  } else if (sysInstr && typeof sysInstr === 'object' && Array.isArray(sysInstr.parts)) {
    const sysText = extractTextFromParts(sysInstr.parts);
    if (sysText) {
      messages.push({ role: 'system', content: sysText });
    }
  }

  // Conversation contents
  const contents = Array.isArray(geminiBody.contents) ? (geminiBody.contents as GeminiContent[]) : [];
  let toolCallSeq = 0;

  for (const item of contents) {
    if (!item || typeof item !== 'object') continue;
    const rawRole = item.role || 'user';
    const parts = Array.isArray(item.parts) ? item.parts : [];

    // Handle function responses as OpenAI `tool` messages
    const fnResponses = parts.filter((p) => p && typeof p === 'object' && p.functionResponse);
    if (fnResponses.length > 0) {
      for (const p of fnResponses) {
        const fr = p.functionResponse!;
        messages.push({
          role: 'tool',
          tool_call_id: `call_${fr.name || 'fn'}_${++toolCallSeq}`,
          name: fr.name || 'function',
          content: typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response ?? {}),
        });
      }
      // Continue if there are also non-functionResponse parts
      const remaining = parts.filter((p) => !p?.functionResponse);
      if (remaining.length === 0) continue;
    }

    const role = rawRole === 'model' ? 'assistant' : rawRole === 'system' ? 'system' : 'user';
    const textParts: string[] = [];
    const multimodalParts: Array<Record<string, unknown>> = [];
    const toolCalls: Array<Record<string, unknown>> = [];
    let hasImage = false;

    for (const part of parts) {
      if (!part || typeof part !== 'object' || part.functionResponse) continue;
      if (typeof part.text === 'string') {
        textParts.push(part.text);
        multimodalParts.push({ type: 'text', text: part.text });
      }
      const inline = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mime_type, data: part.inline_data.data } : undefined);
      if (inline?.data) {
        hasImage = true;
        const mime = inline.mimeType || 'image/png';
        multimodalParts.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${inline.data}` },
        });
      }
      if (part.functionCall?.name) {
        toolCalls.push({
          id: `call_${part.functionCall.name}_${++toolCallSeq}`,
          type: 'function',
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      }
    }

    const msg: Record<string, unknown> = {
      role,
      content: hasImage ? multimodalParts : textParts.join('\n') || (toolCalls.length > 0 ? null : ''),
    };
    if (toolCalls.length > 0) {
      msg.tool_calls = toolCalls;
    }
    messages.push(msg);
  }

  const openaiReq: Record<string, unknown> = {
    model,
    messages,
    stream: isStream,
  };

  if (isStream) {
    openaiReq.stream_options = { include_usage: true };
  }

  // Generation config
  const genCfg = (geminiBody.generationConfig ?? geminiBody.generation_config) as Record<string, unknown> | undefined;
  if (genCfg && typeof genCfg === 'object') {
    if (typeof genCfg.temperature === 'number') openaiReq.temperature = genCfg.temperature;
    if (typeof genCfg.topP === 'number') openaiReq.top_p = genCfg.topP;
    if (typeof genCfg.maxOutputTokens === 'number') openaiReq.max_tokens = genCfg.maxOutputTokens;
    if (Array.isArray(genCfg.stopSequences) && genCfg.stopSequences.length > 0) {
      openaiReq.stop = genCfg.stopSequences;
    }
    if (genCfg.responseMimeType === 'application/json') {
      openaiReq.response_format = { type: 'json_object' };
    }
  }

  // Tools (functionDeclarations -> OpenAI tools)
  if (Array.isArray(geminiBody.tools)) {
    const openaiTools: Array<Record<string, unknown>> = [];
    for (const toolGroup of geminiBody.tools) {
      if (!toolGroup || typeof toolGroup !== 'object') continue;
      const decls = (toolGroup as Record<string, unknown>).functionDeclarations ??
        (toolGroup as Record<string, unknown>).function_declarations;
      if (!Array.isArray(decls)) continue;
      for (const fn of decls) {
        if (!fn || typeof fn !== 'object' || typeof (fn as Record<string, unknown>).name !== 'string') continue;
        const fnObj = fn as Record<string, unknown>;
        openaiTools.push({
          type: 'function',
          function: {
            name: fnObj.name,
            ...(fnObj.description ? { description: fnObj.description } : {}),
            ...(fnObj.parameters ? { parameters: fnObj.parameters } : {}),
          },
        });
      }
    }
    if (openaiTools.length > 0) {
      openaiReq.tools = openaiTools;
    }
  }

  return openaiReq;
}

const OPENAI_TO_GEMINI_FINISH_REASON: Record<string, string> = {
  stop: 'STOP',
  length: 'MAX_TOKENS',
  content_filter: 'SAFETY',
  tool_calls: 'STOP',
  function_call: 'STOP',
};

/**
 * Convert an OpenAI Chat Completions JSON response into a Gemini
 * GenerateContent JSON response.
 */
export function transformOpenAIToGemini(openaiBody: Record<string, unknown>): Record<string, unknown> {
  const choices = Array.isArray(openaiBody.choices) ? (openaiBody.choices as Array<Record<string, unknown>>) : [];
  const firstChoice = choices[0] || {};
  const message = (firstChoice.message || {}) as Record<string, unknown>;

  const parts: GeminiPart[] = [];
  if (typeof message.content === 'string' && message.content.length > 0) {
    parts.push({ text: message.content });
  }
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc?.function || {}) as Record<string, unknown>;
      if (typeof fn.name === 'string') {
        let parsedArgs: Record<string, unknown> = {};
        if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(fn.arguments);
          } catch {
            parsedArgs = { raw: fn.arguments };
          }
        }
        parts.push({ functionCall: { name: fn.name, args: parsedArgs } });
      }
    }
  }

  const finishReasonRaw = typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : 'stop';
  const finishReason = OPENAI_TO_GEMINI_FINISH_REASON[finishReasonRaw] || 'STOP';

  const usage = (openaiBody.usage || {}) as Record<string, unknown>;
  const promptTokenCount = Number(usage.prompt_tokens || 0);
  const candidatesTokenCount = Number(usage.completion_tokens || 0);
  const totalTokenCount = Number(usage.total_tokens || promptTokenCount + candidatesTokenCount);

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason,
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount,
      candidatesTokenCount,
      totalTokenCount,
    },
    ...(typeof openaiBody.model === 'string' ? { modelVersion: openaiBody.model } : {}),
  };
}

/**
 * Transform an OpenAI Chat Completions SSE stream into Gemini native SSE frames
 * (`data: {"candidates":[...],"usageMetadata":...}\n\n`) using pull() backpressure.
 */
export function transformOpenAIStreamToGeminiSSE(
  upstreamBody: ReadableStream<Uint8Array>,
  options?: {
    onUsage?: (promptTokens: number, completionTokens: number) => void;
    onComplete?: () => void;
    abortUpstream?: () => void;
  }
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let lastPromptTokens = 0;
  let lastCompletionTokens = 0;
  let finalized = false;

  // Buffer tool call deltas by index so we emit complete Gemini functionCall parts on finish
  const pendingToolCalls = new Map<number, { name: string; arguments: string }>();

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    options?.onUsage?.(lastPromptTokens, lastCompletionTokens);
    options?.onComplete?.();
  };

  function emitPendingToolCalls(): GeminiPart[] {
    if (pendingToolCalls.size === 0) return [];
    const parts: GeminiPart[] = [];
    const indices = Array.from(pendingToolCalls.keys()).sort((a, b) => a - b);
    for (const idx of indices) {
      const tc = pendingToolCalls.get(idx)!;
      if (!tc.name) continue;
      let parsedArgs: Record<string, unknown> = {};
      if (tc.arguments.trim()) {
        try {
          parsedArgs = JSON.parse(tc.arguments);
        } catch {
          parsedArgs = { raw: tc.arguments };
        }
      }
      parts.push({ functionCall: { name: tc.name, args: parsedArgs } });
    }
    pendingToolCalls.clear();
    return parts;
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        let done: boolean;
        let value: Uint8Array | undefined;
        try {
          ({ done, value } = await reader.read());
        } catch (err) {
          finalize();
          controller.error(err);
          return;
        }

        if (done) {
          const leftoverTools = emitPendingToolCalls();
          if (leftoverTools.length > 0) {
            const frame = {
              candidates: [{ content: { role: 'model', parts: leftoverTools }, finishReason: 'STOP', index: 0 }],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
          }
          finalize();
          controller.close();
          return;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        let emitted = false;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            const usage = parsed.usage as Record<string, unknown> | undefined;
            if (usage) {
              if (typeof usage.prompt_tokens === 'number') lastPromptTokens = usage.prompt_tokens;
              if (typeof usage.completion_tokens === 'number') lastCompletionTokens = usage.completion_tokens;
            }

            const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
            const choice = choices[0];
            if (!choice) {
              if (usage) {
                const usageFrame = {
                  candidates: [],
                  usageMetadata: {
                    promptTokenCount: lastPromptTokens,
                    candidatesTokenCount: lastCompletionTokens,
                    totalTokenCount: lastPromptTokens + lastCompletionTokens,
                  },
                };
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(usageFrame)}\n\n`));
                emitted = true;
              }
              continue;
            }

            const delta = (choice.delta || {}) as Record<string, unknown>;
            const parts: GeminiPart[] = [];

            if (typeof delta.content === 'string' && delta.content.length > 0) {
              parts.push({ text: delta.content });
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const tcDelta of delta.tool_calls as Array<Record<string, unknown>>) {
                const idx = typeof tcDelta.index === 'number' ? tcDelta.index : 0;
                const existing = pendingToolCalls.get(idx) ?? { name: '', arguments: '' };
                const fn = (tcDelta.function || {}) as Record<string, unknown>;
                if (typeof fn.name === 'string') existing.name += fn.name;
                if (typeof fn.arguments === 'string') existing.arguments += fn.arguments;
                pendingToolCalls.set(idx, existing);
              }
            }

            const finishRaw = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
            if (finishRaw) {
              parts.push(...emitPendingToolCalls());
            }

            if (parts.length > 0 || finishRaw) {
              const candidate: Record<string, unknown> = {
                content: { role: 'model', parts },
                index: 0,
              };
              if (finishRaw) {
                candidate.finishReason = OPENAI_TO_GEMINI_FINISH_REASON[finishRaw] || 'STOP';
              }
              const geminiFrame: Record<string, unknown> = {
                candidates: [candidate],
              };
              if (usage) {
                geminiFrame.usageMetadata = {
                  promptTokenCount: lastPromptTokens,
                  candidatesTokenCount: lastCompletionTokens,
                  totalTokenCount: lastPromptTokens + lastCompletionTokens,
                };
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(geminiFrame)}\n\n`));
              emitted = true;
            }
          } catch {
            // Skip malformed SSE line
          }
        }

        if (emitted) return;
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
      options?.abortUpstream?.();
      finalize();
    },
  });
}

/**
 * Rough token estimator for Gemini native request payloads (used when upstream
 * omits usageMetadata).
 */
export function estimateGeminiPromptTokens(geminiBody: Record<string, unknown>): number {
  let chars = 0;
  const sysInstr = (geminiBody.systemInstruction ?? geminiBody.system_instruction) as { parts?: GeminiPart[] } | undefined;
  if (sysInstr?.parts) {
    chars += extractTextFromParts(sysInstr.parts).length;
  }
  if (Array.isArray(geminiBody.contents)) {
    for (const item of geminiBody.contents as GeminiContent[]) {
      if (item?.parts) chars += extractTextFromParts(item.parts).length;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}
