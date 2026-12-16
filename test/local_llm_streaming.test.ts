import { describe, it, expect, vi, afterEach } from 'vitest';
import { DeepSeekLlm, readChatStream, sseJson } from '../src/core/utils/deepseek_llm.js';

const enc = new TextEncoder();
/** A body that delivers the given pieces as separate network chunks. */
const body = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (d: Record<string, unknown>, extra: Record<string, unknown> = {}) => sse({ choices: [{ delta: d }], ...extra });

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

describe('sseJson', () => {
  it('reads data lines, whatever the chunk boundaries, and stops at [DONE]', async () => {
    const whole = sse({ a: 1 }) + sse({ b: 2 }) + 'data: [DONE]\n\n' + sse({ never: true });
    // cut in the middle of a line, and of a multi-byte character
    const cut = [whole.slice(0, 9), whole.slice(9, 31), whole.slice(31)];
    expect(await collect(sseJson(body(...cut)))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('ignores comments, keep-alives and lines that are not JSON, and handles CRLF and a missing final newline', async () => {
    const text = ': keep-alive\r\n\r\ndata: not json\r\n\r\ndata: {"a":1}\r\n\r\nevent: x\r\ndata: {"b":2}';
    expect(await collect(sseJson(body(text)))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('keeps multi-byte characters that a network chunk splits', async () => {
    const bytes = enc.encode(sse({ t: 'héllo→' }));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 14)); // inside "é" (2 bytes) or the arrow (3 bytes)
        c.enqueue(bytes.slice(14));
        c.close();
      },
    });
    expect(await collect(sseJson(stream))).toEqual([{ t: 'héllo→' }]);
  });
});

describe('readChatStream', () => {
  it('reports progress as partial responses and ends with the whole message and its usage', async () => {
    let clock = 0;
    const stream = body(
      delta({ content: 'Hel' }),
      delta({ content: 'lo' }),
      delta({ content: ' world' }),
      sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } }),
      'data: [DONE]\n\n',
    );
    const out = await collect(readChatStream(stream, () => (clock += 250)));
    const partials = out.filter((r) => r.partial);
    const final = out[out.length - 1];
    expect(partials.length).toBeGreaterThan(0);
    expect(partials.flatMap((r) => r.content!.parts!).map((p: any) => p.text).join('')).toBe('Hello world');
    expect(final.partial).toBeFalsy();
    expect(final.content!.parts).toEqual([{ text: 'Hello world' }]);
    expect(final.usageMetadata).toEqual({ promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 });
  });

  it('does not report more often than every 200 ms, but the final message still has every token', async () => {
    const stream = body(...Array.from({ length: 50 }, (_, i) => delta({ content: `t${i} ` })), 'data: [DONE]\n\n');
    const out = await collect(readChatStream(stream, () => 1_000)); // the clock never moves
    expect(out.filter((r) => r.partial)).toHaveLength(1);
    expect((out[out.length - 1].content!.parts![0] as any).text).toBe(Array.from({ length: 50 }, (_, i) => `t${i} `).join(''));
  });

  it('counts thinking and tool-call tokens as progress without adding them to the answer', async () => {
    const out = await collect(
      readChatStream(body(delta({ reasoning_content: 'hmm' }), delta({ tool_calls: [{ index: 0, function: { arguments: '{"a"' } }] }), 'data: [DONE]\n\n'), (() => {
        let t = 0;
        return () => (t += 500);
      })()),
    );
    const partials = out.filter((r) => r.partial);
    expect(partials).toHaveLength(2);
    for (const p of partials) expect(p.content!.parts).toEqual([{ text: '', thought: true }]);
  });

  it('assembles tool calls from fragments, in index order', async () => {
    const out = await collect(
      readChatStream(
        body(
          delta({ tool_calls: [{ index: 1, id: 'c2', function: { name: 'list_dir', arguments: '{"path":' } }] }),
          delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"a' } }] }),
          delta({ tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] }),
          delta({ tool_calls: [{ index: 1, function: { arguments: '"src"}' } }] }),
          'data: [DONE]\n\n',
        ),
      ),
    );
    expect(out[out.length - 1].content!.parts).toEqual([
      { functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.ts' } } },
      { functionCall: { id: 'c2', name: 'list_dir', args: { path: 'src' } } },
    ]);
  });

  it('answers with the reasoning when the model produced only that, like the non-streaming path', async () => {
    const out = await collect(readChatStream(body(delta({ reasoning_content: ' the answer ' }), 'data: [DONE]\n\n')));
    expect(out[out.length - 1].content!.parts).toEqual([{ text: 'the answer' }]);
  });

  it('survives a stream with no tokens at all', async () => {
    const out = await collect(readChatStream(body('data: [DONE]\n\n')));
    expect(out).toHaveLength(1);
    expect(out[0].content!.parts).toEqual([]);
  });
});

describe('DeepSeekLlm streaming', () => {
  afterEach(() => vi.unstubAllGlobals());
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], config: {} } as any;
  const local = () => new DeepSeekLlm({ provider: 'local', model: 'gemma', baseUrl: 'http://localhost:1234/v1' });

  it('asks a local server to stream when the runner wants a stream, and yields partials then the final response', async () => {
    const fetchMock = vi.fn(async () => new Response(body(delta({ content: 'ok' }), 'data: [DONE]\n\n'), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await collect(local().generateContentAsync(request, true));
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as any)[1].body));
    expect(sent).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(out.some((r) => r.partial)).toBe(true);
    expect(out[out.length - 1].content!.parts).toEqual([{ text: 'ok' }]);
  });

  it('does not stream when the runner does not ask, or for a remote provider', async () => {
    const json = () => new Response(JSON.stringify({ choices: [{ message: { content: 'plain' } }] }), { status: 200 });
    const fetchMock = vi.fn(async () => json());
    vi.stubGlobal('fetch', fetchMock);

    const a = await collect(local().generateContentAsync(request, false));
    expect(JSON.parse(String((fetchMock.mock.calls[0] as any)[1].body)).stream).toBeUndefined();
    expect(a).toHaveLength(1);
    expect(a[0].partial).toBeFalsy();

    const remote = new DeepSeekLlm({ model: 'deepseek-chat', apiKey: 'k' });
    const b = await collect(remote.generateContentAsync(request, true));
    expect(JSON.parse(String((fetchMock.mock.calls[1] as any)[1].body)).stream).toBeUndefined();
    expect(b).toHaveLength(1);
  });

  it('still prunes and retries a streamed request that overflows the context', async () => {
    const overflow = () => new Response('{"error":{"type":"exceed_context_size_error","n_ctx":4096}}', { status: 400 });
    const ok = () => new Response(body(delta({ content: 'fit' }), 'data: [DONE]\n\n'), { status: 200 });
    const fetchMock = vi.fn().mockResolvedValueOnce(overflow()).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);
    const big = { contents: [{ role: 'user', parts: [{ text: 'x'.repeat(60_000) }] }], config: {} } as any;
    const out = await collect(local().generateContentAsync(big, true));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1] as any)[1].body)).stream).toBe(true);
    expect(out[out.length - 1].content!.parts).toEqual([{ text: 'fit' }]);
  });
});
