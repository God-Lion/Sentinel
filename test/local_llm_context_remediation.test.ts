import { describe, it, expect, vi } from 'vitest';
import { pruneMessagesForContext, DeepSeekLlm, isContextLengthError, isToolCallParseFailure } from '../src/core/utils/deepseek_llm.js';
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

  it('drops orphaned tool responses when pruning older assistant tool_calls turns', () => {
    const messages = [
      { role: 'system', content: 'System prompt' },
      { role: 'assistant', content: 'Calling tool', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(5000) },
      { role: 'user', content: 'Follow-up' },
      { role: 'assistant', content: 'Final answer' },
    ];
    const pruned = pruneMessagesForContext(messages, 500);
    expect(pruned[0].role).toBe('system');
    expect(pruned.some((m) => m.role === 'tool')).toBe(false);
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

  it('recognizes Ollama, LM Studio, and OpenAI context length error formats', () => {
    expect(isContextLengthError('{"error":{"message":"the prompt is longer than the context length currently available to the model; shorten the prompt"}}')).toBe(true);
    expect(isContextLengthError('exceed_context_size_error')).toBe(true);
    expect(isContextLengthError('This model maximum context length is 4096 tokens')).toBe(true);
    expect(isContextLengthError('Invalid JSON schema in tool call')).toBe(false);
  });

  it('progressively remediates Ollama 400 errors (without n_ctx) accounting for tool schema overhead', async () => {
    const attemptLengths: number[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const totalChars =
        body.messages.reduce((sum: number, m: any) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0) +
        (body.tools ? JSON.stringify(body.tools).length : 0);
      attemptLengths.push(totalChars);

      // Simulate Ollama 4096-token slot rejecting prompts above ~10000 chars
      if (totalChars > 10000) {
        return {
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error: {
                message: 'the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length',
                type: 'invalid_request_error',
              },
            }),
        } as any;
      }

      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"ok": true}' } }],
          usage: { prompt_tokens: 2400, completion_tokens: 20, total_tokens: 2420 },
        }),
      } as any;
    });

    try {
      const llm = new DeepSeekLlm({ provider: 'local', model: 'gemma4:12b' });
      const req: any = {
        config: {
          maxOutputTokens: 1024,
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'big_tool',
                  description: 'D'.repeat(2500),
                  parameters: { type: 'OBJECT', properties: { query: { type: 'STRING' } } },
                },
              ],
            },
          ],
        },
        contents: [{ role: 'user', parts: [{ text: 'Prompt body: ' + 'Z'.repeat(18000) }] }],
      };

      const responses: any[] = [];
      for await (const res of llm.generateContentAsync(req)) {
        responses.push(res);
      }

      expect(attemptLengths.length).toBeGreaterThanOrEqual(2);
      expect(attemptLengths.length).toBeLessThanOrEqual(4);
      for (let i = 1; i < attemptLengths.length; i++) {
        expect(attemptLengths[i]).toBeLessThan(attemptLengths[i - 1]);
      }
      expect(attemptLengths[attemptLengths.length - 1]).toBeLessThanOrEqual(10000);
      expect(responses[0].content.parts[0].text).toBe('{"ok": true}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('retries once with a trimmed prompt when local Ollama returns a transient 500 error', async () => {
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return new Response('{"error":"llama runner process has terminated"}', { status: 500 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Recovered after 500' } }],
          usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as any;

    try {
      const llm = new DeepSeekLlm({
        model: 'gemma4:12b',
        provider: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'local',
      });
      const responses: any[] = [];
      for await (const res of llm.generateContentAsync({
        contents: [{ role: 'user', parts: [{ text: 'A'.repeat(2000) }] }],
      } as any)) {
        responses.push(res);
      }
      expect(calls).toBe(2);
      expect(responses[0].content.parts[0].text).toBe('Recovered after 500');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('recovers from Ollama gemma4 tool-call parse 500s via secondary fallback (same baseUrl) or non-tool retry', async () => {
    expect(isToolCallParseFailure("gemma4.go: expected '{' in tool call")).toBe(true);
    expect(isToolCallParseFailure('tool call parsing failed: unexpected EOF')).toBe(true);

    const prevSecondaryModel = process.env.SECONDARY_SLM_MODEL;
    const prevSecondaryUrl = process.env.SECONDARY_SLM_BASE_URL;
    const originalFetch = globalThis.fetch;

    try {
      // Case 1: SECONDARY_SLM_MODEL is set on same Ollama server (SECONDARY_SLM_BASE_URL unset)
      process.env.SECONDARY_SLM_MODEL = 'qwen3:8b';
      delete process.env.SECONDARY_SLM_BASE_URL;
      const seenModels: string[] = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        seenModels.push(body.model);
        if (seenModels.length === 1) {
          return new Response("{\"error\":\"expected '{' in tool call\"}", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Recovered on secondary model' } }],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as any;

      const llm = new DeepSeekLlm({
        model: 'gemma4:12b',
        provider: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'local',
      });
      const out1: any[] = [];
      for await (const res of llm.generateContentAsync({
        contents: [{ role: 'user', parts: [{ text: 'Edit file' }] }],
      } as any)) {
        out1.push(res);
      }
      expect(seenModels).toEqual(['gemma4:12b', 'qwen3:8b']);
      expect(out1[0].content.parts[0].text).toBe('Recovered on secondary model');

      // Case 2: Secondary throws -> cleanly falls back to non-tool retry with plain-text/JSON nudge
      const seenBodies: any[] = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return new Response('{"error":"tool call parsing failed"}', { status: 500 });
        }
        if (seenBodies.length === 2) {
          throw new Error('secondary connection reset');
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '{"status":"recovered_no_tools"}' } }],
            usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as any;

      const out2: any[] = [];
      for await (const res of llm.generateContentAsync({
        config: {
          tools: [{ functionDeclarations: [{ name: 'read_workspace_file', description: 'read', parameters: { type: 'OBJECT', properties: {} } }] }],
        },
        contents: [{ role: 'user', parts: [{ text: 'Inspect file' }] }],
      } as any)) {
        out2.push(res);
      }
      expect(seenBodies).toHaveLength(3);
      expect(seenBodies[2].tools).toBeUndefined();
      expect(seenBodies[2].messages[seenBodies[2].messages.length - 1].content).toContain('without tool calls');
      expect(out2[0].content.parts[0].text).toBe('{"status":"recovered_no_tools"}');
    } finally {
      globalThis.fetch = originalFetch;
      if (prevSecondaryModel === undefined) delete process.env.SECONDARY_SLM_MODEL;
      else process.env.SECONDARY_SLM_MODEL = prevSecondaryModel;
      if (prevSecondaryUrl === undefined) delete process.env.SECONDARY_SLM_BASE_URL;
      else process.env.SECONDARY_SLM_BASE_URL = prevSecondaryUrl;
    }
  });
});
