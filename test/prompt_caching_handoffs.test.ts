import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCacheableHandoffPrompt,
  canonicalSerialize,
  computePrefixHash,
  HANDOFF_DYNAMIC_DELIMITER,
  splitHandoffSystemPrompt,
} from '../src/core/app/handoffs.js';
import { AnthropicLlm, buildAnthropicSystemPayload } from '../src/core/utils/anthropic_llm.js';
import { DeepSeekLlm, toOpenAiMessages } from '../src/core/utils/deepseek_llm.js';

describe('handoff prompt caching: static prefix / dynamic suffix & canonical hashing', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('produces identical prefixHash and cache breakpoints across different runIds, diffs, and key orders', () => {
    const tools = [
      { name: 'read_workspace_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ];

    const turnA = buildCacheableHandoffPrompt({
      roleIdentity: 'You are SystemArchitectAgent.\r\nFollow strict module boundaries.   ',
      workflowInvariants: { zRule: 'no barrel shadowing', aRule: 'serialize merges' },
      workspaceRules: 'Do not edit src/core/models/types.ts.',
      toolSchemas: tools,
      dynamicContext: {
        runId: 'run-AAA-111',
        stage: 'LeadArchitectNode',
        variables: { branch: 'agent/task-1' },
        journalDelta: '+ added src/core/feature/a.ts',
        recentErrors: ['TS2307 on turn 1'],
      },
    });

    const turnB = buildCacheableHandoffPrompt({
      roleIdentity: 'You are SystemArchitectAgent.\nFollow strict module boundaries.',
      workflowInvariants: { aRule: 'serialize merges', zRule: 'no barrel shadowing' },
      workspaceRules: 'Do not edit src/core/models/types.ts.  ',
      toolSchemas: tools,
      dynamicContext: {
        runId: 'run-BBB-999',
        stage: 'LeadArchitectNode',
        variables: { branch: 'agent/task-2', retry: 2 },
        journalDelta: '+ modified src/core/feature/b.ts\n- deleted old.ts',
        recentErrors: [],
      },
    });

    expect(turnA.staticPrefix).toBe(turnB.staticPrefix);
    expect(turnA.prefixHash).toBe(turnB.prefixHash);
    expect(turnA.dynamicSuffix).not.toBe(turnB.dynamicSuffix);
    expect(turnA.combined).toContain(HANDOFF_DYNAMIC_DELIMITER);

    const sysA = buildAnthropicSystemPayload(turnA.combined);
    const sysB = buildAnthropicSystemPayload(turnB.combined);
    expect(sysA.cacheEnabled).toBe(true);
    expect(sysB.cacheEnabled).toBe(true);
    expect(Array.isArray(sysA.system)).toBe(true);
    expect(Array.isArray(sysB.system)).toBe(true);
    if (Array.isArray(sysA.system) && Array.isArray(sysB.system)) {
      // Identical cached prefix block at index 0
      expect(sysA.system[0]).toEqual(sysB.system[0]);
      expect(sysA.system[0].cache_control).toEqual({ type: 'ephemeral' });
      // Dynamic suffix at index 1 stays outside the cache breakpoint
      expect(sysA.system[1].cache_control).toBeUndefined();
      expect(sysB.system[1].cache_control).toBeUndefined();
      expect(sysA.system[1].text).not.toBe(sysB.system[1].text);
    }
  });

  it('enforces context-budget guardrails respecting OLLAMA_CONTEXT_LENGTH before attaching cacheable blocks', () => {
    const prompt = buildCacheableHandoffPrompt(
      {
        roleIdentity: 'EngineArchitectAgent instructions: ' + 'R'.repeat(30_000),
        workspaceRules: 'W'.repeat(10_000),
        dynamicContext: {
          runId: 'run-big-diff',
          journalDelta: 'D'.repeat(40_000),
        },
      },
      { OLLAMA_CONTEXT_LENGTH: '8192' } as NodeJS.ProcessEnv
    );

    expect(prompt.budget.maxContextTokens).toBe(8192);
    expect(prompt.budget.prefixTrimmed).toBe(true);
    expect(prompt.budget.suffixTrimmed).toBe(true);
    expect(prompt.staticPrefix.length + prompt.dynamicSuffix.length).toBeLessThanOrEqual(prompt.budget.maxPromptChars + 64);
    expect(splitHandoffSystemPrompt(prompt.combined).hasSplit).toBe(true);
  });

  it('emits Anthropic cache_control breakpoints and reports prefixHash + cache token telemetry', async () => {
    const handoff = buildCacheableHandoffPrompt({
      roleIdentity: 'You are a careful reviewer.',
      dynamicContext: { runId: 'run-anth-1', journalDelta: 'diff --git a/x.ts' },
    });

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'looks good' }],
          usage: {
            input_tokens: 1200,
            output_tokens: 40,
            cache_creation_input_tokens: 800,
            cache_read_input_tokens: 400,
          },
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const llm = new AnthropicLlm({ model: 'claude-sonnet-5-5', apiKey: 'test-key' });
    const responses: any[] = [];
    for await (const r of llm.generateContentAsync({
      config: {
        systemInstruction: handoff.combined,
        tools: [{ functionDeclarations: [{ name: 'read_file', description: 'Read file', parameters: { type: 'OBJECT', properties: {} } }] }],
      },
      contents: [{ role: 'user', parts: [{ text: 'Review this.' }] }],
    } as any)) {
      responses.push(r);
    }

    const body = JSON.parse(String((fetchMock.mock.calls[0] as any)[1].body));
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system[1].cache_control).toBeUndefined();
    expect(body.tools[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(responses[0].customMetadata).toMatchObject({
      provider: 'anthropic',
      cacheCreationInputTokens: 800,
      cacheReadInputTokens: 400,
    });
    expect(typeof responses[0].customMetadata.prefixHash).toBe('string');
    expect(responses[0].customMetadata.prefixHash).toHaveLength(64);
  });

  it('keeps DeepSeek/OpenAI static prefix at index 0 and logs identical prefixHash + cache hit tokens', async () => {
    const handoff1 = buildCacheableHandoffPrompt({
      roleIdentity: 'You are a TypeScript engineer.',
      dynamicContext: { runId: 'run-1', journalDelta: 'diff A' },
    });
    const handoff2 = buildCacheableHandoffPrompt({
      roleIdentity: 'You are a TypeScript engineer.',
      dynamicContext: { runId: 'run-2', journalDelta: 'diff B' },
    });

    const msgs1 = toOpenAiMessages({ config: { systemInstruction: handoff1.combined }, contents: [{ role: 'user', parts: [{ text: 'go' }] }] } as any);
    const msgs2 = toOpenAiMessages({ config: { systemInstruction: handoff2.combined }, contents: [{ role: 'user', parts: [{ text: 'go' }] }] } as any);
    expect(msgs1[0]).toEqual(msgs2[0]);
    expect(msgs1[0].role).toBe('system');
    expect(msgs1[1].role).toBe('system');
    expect(msgs1[1].content).not.toBe(msgs2[1].content);

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520, prompt_cache_hit_tokens: 350 },
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const llm = new DeepSeekLlm({ provider: 'deepseek', apiKey: 'ds-key', model: 'deepseek-chat' });
    const out1: any[] = [];
    const out2: any[] = [];
    for await (const r of llm.generateContentAsync({ config: { systemInstruction: handoff1.combined }, contents: [{ role: 'user', parts: [{ text: 'go' }] }] } as any)) out1.push(r);
    for await (const r of llm.generateContentAsync({ config: { systemInstruction: handoff2.combined }, contents: [{ role: 'user', parts: [{ text: 'go' }] }] } as any)) out2.push(r);

    expect(out1[0].customMetadata.prefixHash).toBe(out2[0].customMetadata.prefixHash);
    expect(out1[0].customMetadata.cacheReadInputTokens).toBe(350);
    expect(computePrefixHash(handoff1.staticPrefix)).toBe(out1[0].customMetadata.prefixHash);
    expect(canonicalSerialize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});
