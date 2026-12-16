import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  resolveProvider,
  providerConfigured,
  modelForProvider,
  modelNameOf,
  resolveFallbackRing,
  type Provider,
} from '../src/core/config/env.js';
import { DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';

const NEW_PROVIDERS: { provider: Provider; key: string; alt?: string }[] = [
  { provider: 'groq', key: 'GROQ_API_KEY' },
  { provider: 'openrouter', key: 'OPENROUTER_API_KEY' },
  { provider: 'huggingface', key: 'HUGGINGFACE_API_KEY', alt: 'HF_TOKEN' },
  { provider: 'cerebras', key: 'CEREBRAS_API_KEY' },
  { provider: 'mistral', key: 'MISTRAL_API_KEY' },
  { provider: 'cloudflare', key: 'CLOUDFLARE_API_KEY' },
];

describe('the six new frontier ring members', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LLM_PROVIDER = 'gemini';
    for (const { key, alt } of NEW_PROVIDERS) {
      delete process.env[key];
      if (alt) delete process.env[alt];
    }
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_BASE_URL;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('LLM_PROVIDER recognises each new provider name, and its aliases', () => {
    for (const { provider } of NEW_PROVIDERS) {
      process.env.LLM_PROVIDER = provider;
      expect(resolveProvider()).toBe(provider);
    }
    process.env.LLM_PROVIDER = 'hf';
    expect(resolveProvider()).toBe('huggingface');
    process.env.LLM_PROVIDER = 'cloudflare-workers-ai';
    expect(resolveProvider()).toBe('cloudflare');
  });

  it('providerConfigured is false without a key and true once one is set', () => {
    for (const { provider, key } of NEW_PROVIDERS) {
      expect(providerConfigured(provider)).toBe(false);
      process.env[key] = 'test-key';
      if (provider === 'cloudflare') {
        // Cloudflare's endpoint is account-scoped: a key alone has nowhere to call
        expect(providerConfigured('cloudflare')).toBe(false);
        process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-1';
        expect(providerConfigured('cloudflare')).toBe(true);
      } else {
        expect(providerConfigured(provider)).toBe(true);
      }
      delete process.env[key];
    }
  });

  it("huggingface also accepts HF_TOKEN", () => {
    process.env.HF_TOKEN = 'hf-test';
    expect(providerConfigured('huggingface')).toBe(true);
  });

  it('modelForProvider returns a tagged DeepSeekLlm instance for each', () => {
    for (const { provider } of NEW_PROVIDERS) {
      const m = modelForProvider(provider);
      expect(m).toBeInstanceOf(DeepSeekLlm);
      expect((m as DeepSeekLlm).provider).toBe(provider);
      expect(modelNameOf(provider)).toBeTruthy();
    }
  });

  it('joins the fallback ring once configured, and leaves it otherwise', () => {
    expect(resolveFallbackRing('gemini').map((f) => f.provider)).not.toContain('groq');
    process.env.GROQ_API_KEY = 'g-test';
    expect(resolveFallbackRing('gemini').map((f) => f.provider)).toContain('groq');
  });
});
