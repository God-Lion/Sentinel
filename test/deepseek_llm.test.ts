import { describe, it, expect } from 'vitest';
import { toOpenAiMessages, toOpenAiTools, DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';
import { resolveModel, resolveProvider, providerConfigured } from '../src/core/config/env.js';

describe('DeepSeek adapter', () => {
  it('maps ADK contents and tools to OpenAI format', () => {
    const req: any = {
      config: {
        systemInstruction: 'be brief',
        tools: [{ functionDeclarations: [{ name: 't', parameters: { type: 'OBJECT', properties: { a: { type: 'STRING' } } } }] }],
      },
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ functionCall: { id: 'c1', name: 't', args: { a: 'x' } } }] },
        { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 't', response: { ok: 1 } } }] },
      ],
    };
    const m = toOpenAiMessages(req);
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(m[2].tool_calls[0].function.arguments).toBe('{"a":"x"}');
    expect(toOpenAiTools(req)![0].function.parameters.properties.a.type).toBe('string');
  });

  it('resolveModel returns a string for gemini and DeepSeekLlm for deepseek', () => {
    const saved = process.env.LLM_PROVIDER;
    process.env.LLM_PROVIDER = 'gemini';
    process.env.LLM_PROVIDER_TESTROLE = 'deepseek';
    expect(typeof resolveModel()).toBe('string');
    expect(resolveModel('testrole')).toBeInstanceOf(DeepSeekLlm);
    delete process.env.LLM_PROVIDER_TESTROLE;
    if (saved === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = saved;
  });

  it('resolveModel returns a keyless local model for the local provider and never fails over to it', () => {
    const saved = process.env.LLM_PROVIDER;
    process.env.LLM_PROVIDER = 'local';
    const m = resolveModel() as DeepSeekLlm;
    expect(m).toBeInstanceOf(DeepSeekLlm);
    expect(m.provider).toBe('local');
    expect(providerConfigured('local')).toBe(false);
    expect(resolveProvider('x')).toBe('local');
    if (saved === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = saved;
  });
});
