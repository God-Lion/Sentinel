import { describe, it, expect, vi } from 'vitest';
import { pruneMessagesForContext, DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';
import { findLoadedLmsModel } from '../src/core/config/lms.js';

describe('Local LLM Context Auto-Remediation', () => {
  it('prunes messages to fit within target character budget', () => {
    const hugeText = 'A'.repeat(25000);
    const messages = [
      { role: 'system', content: `System prompt with instructions: ${hugeText}` },
      { role: 'user', content: 'Turn 1 user' },
      { role: 'assistant', content: 'Turn 1 assistant' },
      { role: 'user', content: `Analyze this massive code snippet: ${hugeText}` },
    ];

    const targetBudget = 10000;
    const pruned = pruneMessagesForContext(messages, targetBudget);

    const totalChars = pruned.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
      0
    );

    expect(totalChars).toBeLessThanOrEqual(targetBudget);
    expect(pruned[0].role).toBe('system');
    expect(pruned[pruned.length - 1].role).toBe('user');
  });

  it('detects loaded model context length via findLoadedLmsModel', () => {
    const loadedList = [
      {
        identifier: 'gemma-4-e2b-it-qat',
        modelKey: 'gemma-4-e2b-it-qat',
        contextLength: 32768,
        maxContextLength: 131072,
        status: 'idle',
      },
    ];

    const model = findLoadedLmsModel('gemma-4-e2b-it-qat', loadedList as any);
    expect(model).toBeDefined();
    expect(model?.contextLength).toBe(32768);
    expect(model?.maxContextLength).toBe(131072);
  });

  it('reactively recovers from 400 exceed_context_size_error and retries with pruned prompt', async () => {
    let callCount = 0;
    let finalBody: any = null;

    // Mock fetch
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      callCount++;
      const body = JSON.parse(init.body);
      if (callCount === 1) {
        // Simulate LM Studio returning 400 on context overflow
        return {
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error: {
                code: 400,
                message: 'request (22207 tokens) exceeds the available context size (8192 tokens), try increasing it',
                type: 'exceed_context_size_error',
                n_prompt_tokens: 22207,
                n_ctx: 8192,
              },
            }),
        } as any;
      }

      // Second call succeeds after auto-remediation
      finalBody = body;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"remediated": true}' } }],
          usage: { prompt_tokens: 6500, completion_tokens: 50, total_tokens: 6550 },
        }),
      } as any;
    });

    try {
      const llm = new DeepSeekLlm({ provider: 'local', model: 'gemma-4-e2b-it-qat' });
      const req: any = {
        config: { maxOutputTokens: 1024 },
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Massive prompt: ' + 'X'.repeat(40000) }],
          },
        ],
      };

      const generator = llm.generateContentAsync(req);
      const responses: any[] = [];
      for await (const res of generator) {
        responses.push(res);
      }

      expect(callCount).toBe(2);
      expect(responses.length).toBe(1);
      expect(responses[0].content.parts[0].text).toBe('{"remediated": true}');
      expect(finalBody.messages[0].content.length).toBeLessThan(30000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
