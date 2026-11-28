// ============================================================
// AI Relay — Free Provider Registry Tests
// ============================================================

import { describe, it, expect } from 'vitest';
import { FREE_PROVIDERS } from '../lib/providers/free-registry';
import { PROVIDERS, PROVIDER_NAMES } from '../lib/providers/registry';

describe('free provider registry', () => {
  it('loads a meaningful number of free providers and models', () => {
    const names = Object.keys(FREE_PROVIDERS);
    expect(names.length).toBeGreaterThanOrEqual(30);
    const modelCount = names.reduce((n, k) => n + (FREE_PROVIDERS[k].models?.length ?? 0), 0);
    expect(modelCount).toBeGreaterThanOrEqual(300);
  });

  it('uses the flm_ prefix and never collides with built-in providers', () => {
    for (const name of Object.keys(FREE_PROVIDERS)) {
      expect(name.startsWith('flm_')).toBe(true);
      expect(name).not.toBe('openai');
    }
    expect(() => PROVIDERS['openai']).not.toBeUndefined();
    expect(PROVIDER_NAMES).toContain('flm_aihorde');
  });

  it('every free provider has a valid public baseUrl and unique key field', () => {
    const envFields = new Set<string>();
    for (const [name, provider] of Object.entries(FREE_PROVIDERS)) {
      expect(provider.name).toBe(name);
      expect(provider.baseUrl).toMatch(/^https:\/\//);
      expect(provider.baseUrl).not.toContain('{');
      expect(provider.envKeyField).toBeTruthy();
      expect(envFields.has(provider.envKeyField)).toBe(false);
      envFields.add(provider.envKeyField);
      expect(provider.headerFormat).toBe('openai');
      expect(Array.isArray(provider.modelPrefixes)).toBe(true);
    }
  });

  it('every free model has an id and zero pricing', () => {
    for (const provider of Object.values(FREE_PROVIDERS)) {
      for (const model of provider.models ?? []) {
        expect(model.id).toBeTruthy();
        expect(model.contextWindow).toBeGreaterThan(0);
        expect(model.pricing).toEqual({ input: 0, output: 0 });
      }
    }
  });

  it('excludes known-broken upstreams', () => {
    const names = Object.keys(FREE_PROVIDERS).join(',');
    expect(names).not.toMatch(/groq|electronhub|llm7/);
  });

  it('keeps keyless providers available', () => {
    expect(FREE_PROVIDERS['flm_aihorde']).toBeDefined();
    expect(FREE_PROVIDERS['flm_aihorde'].displayName).toContain('Keyless');
    expect(FREE_PROVIDERS['flm_kilo']).toBeDefined();
    expect(FREE_PROVIDERS['flm_ovh']).toBeDefined();
  });
});
