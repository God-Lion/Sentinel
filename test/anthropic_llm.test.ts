import { describe, it, expect, vi, afterEach } from 'vitest';
import { AnthropicLlm, toAnthropicMessages, toAnthropicTools } from '../src/core/utils/anthropic_llm.js';
import { ProviderHttpError, errorStatusOf, isFailoverError, parseRetryAfterHeader, retryAfterMsOf } from '../src/core/config/model_ring.js';

const req = (contents: any[], config: any = {}) => ({ contents, config }) as any;

describe('toAnthropicMessages', () => {
  it('maps a tool call and its answer to tool_use and tool_result blocks that share an id', () => {
    const { system, messages } = toAnthropicMessages(
      req(
        [
          { role: 'user', parts: [{ text: 'read it' }] },
          { role: 'model', parts: [{ text: 'on it' }, { functionCall: { id: 'call 1!', name: 'read_file', args: { path: 'a.ts' } } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'call 1!', name: 'read_file', response: { text: 'x' } } }] },
        ],
        { systemInstruction: 'be brief' },
      ),
    );
    expect(system).toBe('be brief');
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const use = messages[1].content.find((b) => b.type === 'tool_use');
    const result = messages[2].content[0];
    expect(use).toMatchObject({ id: 'call_1_', name: 'read_file', input: { path: 'a.ts' } });
    expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1_', content: '{"text":"x"}' });
  });

  it('pairs calls that carry no id with their answers, oldest first per tool', () => {
    const { messages } = toAnthropicMessages(
      req([
        { role: 'user', parts: [{ text: 'go' }] },
        { role: 'model', parts: [{ functionCall: { name: 't', args: {} } }, { functionCall: { name: 't', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 't', response: { n: 1 } } }, { functionResponse: { name: 't', response: { n: 2 } } }] },
      ]),
    );
    const ids = messages[1].content.map((b) => b.id);
    expect(new Set(ids).size).toBe(2);
    expect(messages[2].content.map((b) => b.tool_use_id)).toEqual(ids);
  });

  it('merges same-role turns, puts tool results first, and opens with the user', () => {
    const { messages } = toAnthropicMessages(
      req([
        { role: 'model', parts: [{ text: 'hello' }] },
        { role: 'user', parts: [{ text: 'a' }, { functionResponse: { id: 'x', name: 't', response: {} } }] },
        { role: 'user', parts: [{ text: 'b' }] },
      ]),
    );
    expect(messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
    expect(messages).toHaveLength(3);
    expect(messages[2].content.map((b) => b.type)).toEqual(['tool_result', 'text', 'text']);
  });
});

describe('toAnthropicTools', () => {
  it('turns function declarations into tools with an object input schema', () => {
    const tools = toAnthropicTools(
      req([], { tools: [{ functionDeclarations: [{ name: 'a', description: 'd', parameters: { type: 'OBJECT', properties: { p: { type: 'STRING' } } } }, { name: 'b' }] }] }),
    );
    expect(tools).toEqual([
      { name: 'a', description: 'd', input_schema: { type: 'object', properties: { p: { type: 'string' } } } },
      { name: 'b', description: '', input_schema: { type: 'object', properties: {} } },
    ]);
    expect(toAnthropicTools(req([]))).toBeUndefined();
  });
});

describe('AnthropicLlm', () => {
  afterEach(() => vi.unstubAllGlobals());
  const collect = async (llm: AnthropicLlm, r: any) => {
    const out: any[] = [];
    for await (const x of llm.generateContentAsync(r)) out.push(x);
    return out;
  };

  it('calls the Messages API and returns text, tool calls and usage in ADK shape', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a' } }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const llm = new AnthropicLlm({ model: 'claude-test', apiKey: 'k', baseUrl: 'https://api.example.com/' });
    const [res] = await collect(llm, req([{ role: 'user', parts: [{ text: 'q' }] }], { systemInstruction: 's', responseMimeType: 'application/json', maxOutputTokens: 99 }));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/messages');
    expect((init.headers as any)['x-api-key']).toBe('k');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model: 'claude-test', max_tokens: 99 });
    expect(body.system).toContain('s');
    expect(body.system).toContain('valid JSON');
    expect(res.content?.parts).toEqual([{ text: 'hi' }, { functionCall: { id: 'tu_1', name: 'read_file', args: { path: 'a' } } }]);
    expect(res.usageMetadata).toEqual({ promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
  });

  it('throws a typed error that carries the status and the retry-after header', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"slow down"}', { status: 429, headers: { 'retry-after': '12' } })));
    const err: any = await collect(new AnthropicLlm({ apiKey: 'k' }), req([])).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(12_000);
    expect(isFailoverError(err)).toBe(true);
  });

  it('needs a key', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await expect(collect(new AnthropicLlm(), req([]))).rejects.toThrow(/ANTHROPIC_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});

describe('error reading', () => {
  it('reads how long a provider asked us to wait', () => {
    expect(retryAfterMsOf(new Error('429 RESOURCE_EXHAUSTED. Please retry in 21.907486728s.'))).toBe(21_908);
    expect(retryAfterMsOf(new Error('{"retryDelay":"21s"}'))).toBe(21_000);
    expect(retryAfterMsOf(Object.assign(new Error('x'), { retryAfterMs: 1500 }))).toBe(1500);
    expect(retryAfterMsOf(new Error('429 quota'))).toBeUndefined();
  });

  it('reads retry-after headers as seconds or as a date', () => {
    expect(parseRetryAfterHeader('5')).toBe(5000);
    expect(parseRetryAfterHeader('Wed, 21 Oct 2026 07:28:10 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))).toBe(10_000);
    expect(parseRetryAfterHeader('soon')).toBeUndefined();
    expect(parseRetryAfterHeader(null)).toBeUndefined();
  });

  it('reads a status and decides what another provider can get past', () => {
    expect(errorStatusOf(new Error('503 Service Unavailable'))).toBe(503);
    expect(errorStatusOf(Object.assign(new Error('x'), { status: 529 }))).toBe(529);
    expect(isFailoverError(new Error('404 model gemini-x is no longer available'))).toBe(true);
    expect(isFailoverError(Object.assign(new Error('upstream'), { status: 500 }))).toBe(true);
    expect(isFailoverError(new Error('TypeError: x is undefined'))).toBe(false);
    expect(isFailoverError(new Error('read 500 bytes'))).toBe(false);
    // A request bug stays a failure; a provider's own API rules or silence are something another provider can get past
    expect(isFailoverError(new Error('400 Bad Request: messages must not be empty'))).toBe(false);
    expect(isFailoverError(new Error("400 Invalid value at 'tools[0].function_declarations[12].parameters.properties[3].value.any_of[0].enum[0]' (TYPE_STRING), 1"))).toBe(true);
    expect(isFailoverError(new Error('TriageAgent returned no text (timed out: no progress for 30s, or over the 30s ceiling)'))).toBe(true);
    expect(errorStatusOf(new Error('{"error":{"code":503,"message":"The model is overloaded."}}'))).toBe(503);
    expect(errorStatusOf(new Error('DeepSeek API 500: boom'))).toBe(500);
  });
});
