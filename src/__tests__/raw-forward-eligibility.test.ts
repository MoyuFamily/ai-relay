// ============================================================
// Raw-forward eligibility (Cloudflare Free CPU passthrough)
// ============================================================
//
// On Cloudflare, the relay forwards the ORIGINAL request text upstream
// (skipping a costly JSON.stringify of large bodies) — but ONLY when the
// outgoing body is provably byte-equivalent to that original text. These
// tests pin every condition that must DISABLE raw forwarding, so a future
// change that rewrites the body without updating the predicate can't
// silently ship a wrong payload to upstream.

import { describe, it, expect } from 'vitest';
import { isRawForwardEligible, supportsUpstreamServiceTier } from '@/lib/relay';
import { PROVIDERS } from '@/lib/providers';
import type { ProviderConfig } from '@/lib/providers/types';

// The eligible baseline: a request whose only change is (at most) a model
// swap that didn't actually change the model. Each test below flips exactly
// one rewrite condition and asserts forwarding is disabled.
const ELIGIBLE = {
  apiType: 'chat',
  isAnthropicProvider: false,
  modelChanged: false,
  injectStreamOptions: false,
} as const;

describe('isRawForwardEligible', () => {
  it('forwards when nothing rewrites the body (chat → openai, model unchanged)', () => {
    expect(isRawForwardEligible(ELIGIBLE)).toBe(true);
  });

  it('forwards for anthropicMessages → anthropic provider with unchanged model', () => {
    expect(
      isRawForwardEligible({
        apiType: 'anthropicMessages',
        isAnthropicProvider: true,
        modelChanged: false,
        injectStreamOptions: false,
      })
    ).toBe(true);
  });

  it('forwards for responses API with unchanged model', () => {
    expect(
      isRawForwardEligible({
        apiType: 'responses',
        isAnthropicProvider: false,
        modelChanged: false,
        injectStreamOptions: false,
      })
    ).toBe(true);
  });

  // ── Disable conditions ────────────────────────────────────

  it('disables forwarding when the upstream model changed (alias / mapping / fallback)', () => {
    expect(isRawForwardEligible({ ...ELIGIBLE, modelChanged: true })).toBe(false);
  });

  it('disables forwarding when stream_options.include_usage was injected', () => {
    expect(isRawForwardEligible({ ...ELIGIBLE, injectStreamOptions: true })).toBe(false);
  });

  it('disables forwarding when service_tier must be stripped', () => {
    expect(isRawForwardEligible({ ...ELIGIBLE, stripServiceTier: true })).toBe(false);
    expect(
      isRawForwardEligible({
        ...ELIGIBLE,
        apiType: 'responses',
        stripServiceTier: true,
      })
    ).toBe(false);
    expect(isRawForwardEligible({ ...ELIGIBLE, stripServiceTier: false })).toBe(true);
  });

  it('disables forwarding for the chat → Anthropic transform', () => {
    expect(
      isRawForwardEligible({ ...ELIGIBLE, apiType: 'chat', isAnthropicProvider: true })
    ).toBe(false);
  });

  it('disables forwarding for the anthropicMessages → OpenAI transform', () => {
    expect(
      isRawForwardEligible({
        apiType: 'anthropicMessages',
        isAnthropicProvider: false,
        modelChanged: false,
        injectStreamOptions: false,
      })
    ).toBe(false);
  });

  it('disables forwarding when a fallback overrides the model (modelChanged) even on an otherwise-eligible path', () => {
    // Fallback with an explicit "provider:model" entry → modelChanged is true,
    // so the primary-only raw text must never be reused for the remapped body.
    expect(
      isRawForwardEligible({
        apiType: 'responses',
        isAnthropicProvider: false,
        modelChanged: true,
        injectStreamOptions: false,
      })
    ).toBe(false);
  });

  it('stays disabled when multiple rewrite conditions hold at once', () => {
    expect(
      isRawForwardEligible({
        apiType: 'chat',
        isAnthropicProvider: true,
        modelChanged: true,
        injectStreamOptions: true,
        stripServiceTier: true,
      })
    ).toBe(false);
  });
});

describe('supportsUpstreamServiceTier', () => {
  const customProvider = (overrides: Partial<ProviderConfig>): ProviderConfig => ({
    name: 'prod_adaptionlabs_ai',
    displayName: 'Adaption Labs',
    baseUrl: 'https://prod.adaptionlabs.ai/v1',
    modelPrefixes: ['qwen4-'],
    headerFormat: 'openai',
    envKeyField: 'PROD_ADAPTIONLABS_AI_KEYS',
    isCustom: true,
    ...overrides,
  });

  it('returns true for built-in openai, official api.openai.com custom providers, and evomap_ai', () => {
    expect(supportsUpstreamServiceTier(PROVIDERS.openai, 'chat')).toBe(true);
    expect(supportsUpstreamServiceTier(PROVIDERS.openai, 'responses')).toBe(true);
    expect(
      supportsUpstreamServiceTier(
        customProvider({ name: 'openai_backup', baseUrl: 'https://api.openai.com/v1' }),
        'chat'
      )
    ).toBe(true);
    expect(
      supportsUpstreamServiceTier(
        customProvider({ name: 'openai_eu', baseUrl: 'https://eu.api.openai.com/v1' }),
        'chat'
      )
    ).toBe(true);
    expect(
      supportsUpstreamServiceTier(
        customProvider({ name: 'evomap_ai', baseUrl: 'https://evomap.example.com/v1' }),
        'chat'
      )
    ).toBe(true);
  });

  it('returns true for native Anthropic messages but false for non-OpenAI upstreams', () => {
    expect(supportsUpstreamServiceTier(PROVIDERS.anthropic, 'anthropicMessages')).toBe(true);
    expect(supportsUpstreamServiceTier(PROVIDERS.anthropic, 'chat')).toBe(false);

    expect(supportsUpstreamServiceTier(customProvider({}), 'chat')).toBe(false);
    expect(supportsUpstreamServiceTier(customProvider({}), 'responses')).toBe(false);
    expect(supportsUpstreamServiceTier(PROVIDERS.deepseek, 'chat')).toBe(false);
    expect(supportsUpstreamServiceTier(PROVIDERS.google, 'chat')).toBe(false);
    expect(supportsUpstreamServiceTier(PROVIDERS.openrouter, 'chat')).toBe(false);
    expect(supportsUpstreamServiceTier(PROVIDERS.xiaomi, 'chat')).toBe(false);
    expect(supportsUpstreamServiceTier(PROVIDERS.xiaomi_sgp_coding, 'chat')).toBe(false);
  });
});
