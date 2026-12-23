import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_RULES_CORE,
  CHAT_THINKING_DIRECTIVE,
  selectReasoningEffort,
} from '../src/core/channels/chat_prompt.js';
import { getAssistantProfileContext } from '../src/core/channels/identity.js';
import { LocalSlmClassifier } from '../src/core/channels/intent_classifier.js';
import { classifyReflex } from '../src/core/channels/reflex.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { buildSystemSnapshot } from '../src/core/channels/system_snapshot.js';
import { voicePrimingEnabled } from '../src/core/channels/voice_primer.js';
import {
  callLmStudio,
  dispatchPrompt,
  readChatCompletionStream,
  resetSlmDispatcherForTesting,
  voiceUsesPrimary,
} from '../src/core/channels/slm_dispatcher.js';
import { useA2ARuntime } from '../src/core/a2a/state.js';
import { getWorkspaceRoot, setWorkspaceRoot } from '../src/core/runtime/tools.js';
import { buildMcpCatalog } from '../src/core/tools/mcp/catalog.js';
import { normalizeSingleServer } from '../src/core/tools/mcp/normalizer.js';
import { readChatStream } from '../src/core/utils/deepseek_llm.js';

describe('synthetic brain persona and rules', () => {
  it('lifts the snapshot-only muzzle while keeping board IDs grounded', () => {
    expect(CHAT_RULES_CORE).not.toMatch(/use only facts in the snapshot/i);
    expect(CHAT_RULES_CORE).not.toMatch(/if the snapshot does not say, say you do not have that information/i);
    expect(CHAT_RULES_CORE).toMatch(/quote task IDs and titles verbatim/i);
    expect(CHAT_RULES_CORE).toMatch(/full reasoning/i);

    const profile = getAssistantProfileContext();
    expect(profile).toContain('synthetic brain');
    expect(profile).toContain('coordinator');
  });
});

describe('selectReasoningEffort', () => {
  it('defaults to off when PIPELINE_CHAT_THINKING is unset', () => {
    expect(selectReasoningEffort('Analyze our architecture trade-offs', { env: {} })).toBe('none');
  });

  it('adapts between none, low, and medium in auto mode', () => {
    const env = { PIPELINE_CHAT_THINKING: 'auto' };
    expect(selectReasoningEffort('hey', { env })).toBe('none');
    expect(selectReasoningEffort('what is running?', { voice: true, env })).toBe('none');
    expect(selectReasoningEffort('Why did the auth check fail?', { env })).toBe('low');
    expect(selectReasoningEffort('Explain how we can optimize the voice pipeline', { env })).toBe('low');
    expect(
      selectReasoningEffort('Design the architecture trade-offs for scaling multi-tenant memory', { env })
    ).toBe('medium');
    expect(selectReasoningEffort('x'.repeat(130), { env })).toBe('medium');
  });

  it('respects explicit low, medium, and off settings', () => {
    expect(selectReasoningEffort('hi', { env: { PIPELINE_CHAT_THINKING: 'low' } })).toBe('low');
    expect(selectReasoningEffort('hi', { env: { PIPELINE_CHAT_THINKING: 'medium' } })).toBe('medium');
    expect(selectReasoningEffort('Explain architecture', { env: { PIPELINE_CHAT_THINKING: 'off' } })).toBe('none');
  });
});

describe('Ollama reasoning field handling', () => {
  const sseOf = (...frames: Array<Record<string, unknown> | '[DONE]'>) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        for (const f of frames) {
          controller.enqueue(enc.encode(f === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(f)}\n\n`));
        }
        controller.close();
      },
    });

  it('captures Ollama delta.reasoning in readChatCompletionStream without leaking to onToken', async () => {
    const visible: string[] = [];
    let progressCalls = 0;
    const result = await readChatCompletionStream(
      sseOf(
        { choices: [{ delta: { reasoning: 'analyzing... ' } }] },
        { choices: [{ delta: { reasoning: 'done.' } }] },
        { choices: [{ delta: { content: 'Here is the answer.' } }] },
        '[DONE]'
      ),
      (d) => visible.push(d),
      undefined,
      () => {
        progressCalls++;
      }
    );
    expect(visible).toEqual(['Here is the answer.']);
    expect(result.content).toBe('Here is the answer.');
    expect(result.reasoning).toBe('analyzing... done.');
    expect(progressCalls).toBe(2);
  });

  it('captures Ollama delta.reasoning in DeepSeekLlm readChatStream', async () => {
    const chunks = [] as any[];
    for await (const part of readChatStream(
      sseOf(
        { choices: [{ delta: { reasoning: 'step 1' } }] },
        { choices: [{ delta: { content: 'Final' } }] },
        '[DONE]'
      ),
      (() => {
        let t = 0;
        return () => (t += 250);
      })()
    )) {
      chunks.push(part);
    }
    const finalMsg = chunks.at(-1);
    expect(finalMsg.content.parts[0].text).toBe('Final');
  });

  it('keeps a thinking stream alive past firstTokenTimeoutMs while reasoning tokens arrive', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        setTimeout(() => res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'thinking...' } }] })}\n\n`), 200);
        setTimeout(() => res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'more...' } }] })}\n\n`), 500);
        setTimeout(() => res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'almost...' } }] })}\n\n`), 800);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Sharp answer.' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        }, 1000);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      vi.stubEnv('PRIMARY_SLM_BASE_URL', baseUrl);
      vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma4:12b');
      const streamed: string[] = [];
      const reply = await callLmStudio([{ role: 'system', content: 'sys' }, { role: 'user', content: 'analyze' }], {
        directResponse: false,
        directive: CHAT_THINKING_DIRECTIVE,
        reasoningEffort: 'low',
        firstTokenTimeoutMs: 600,
        timeoutMs: 5000,
        onToken: (d) => streamed.push(d),
      });
      expect(reply).toBe('Sharp answer.');
      expect(streamed).toEqual(['Sharp answer.']);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('GPU primary voice routing and independent classifier routing', () => {
  afterEach(() => {
    resetSlmDispatcherForTesting();
    vi.unstubAllEnvs();
  });

  it('recognizes primary/lmstudio/colibri in voiceUsesPrimary and disables secondary voice priming', () => {
    expect(voiceUsesPrimary({ VOICE_SLM_PROVIDER: 'primary' })).toBe(true);
    expect(voiceUsesPrimary({ VOICE_SLM_PROVIDER: 'lmstudio' })).toBe(true);
    expect(voiceUsesPrimary({ VOICE_SLM_PROVIDER: 'colibri' })).toBe(true);
    expect(voiceUsesPrimary({ VOICE_SLM_PROVIDER: 'ollama' })).toBe(false);
    expect(voiceUsesPrimary({})).toBe(false);

    expect(voicePrimingEnabled({ VOICE_SLM_PROVIDER: 'primary', SECONDARY_SLM_MODEL: 'qwen3:8b' })).toBe(false);
  });

  it('routes voice replies to primary when VOICE_SLM_PROVIDER=primary while classifier still uses secondary', async () => {
    const primarySeen: string[] = [];
    const secondarySeen: string[] = [];

    const primaryServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'gemma4:12b' }] }));
        primarySeen.push(JSON.parse(body).model);
        res.end(JSON.stringify({ choices: [{ message: { content: 'Answered by primary Gemma 4.' } }] }));
      });
    });

    const secondaryServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }));
        secondarySeen.push(JSON.parse(body).model);
        res.end(JSON.stringify({ choices: [{ message: { content: '{"intent":"chat","command":null}' } }] }));
      });
    });

    await Promise.all([
      new Promise<void>((resolve) => primaryServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => secondaryServer.listen(0, '127.0.0.1', resolve)),
    ]);

    try {
      const pUrl = `http://127.0.0.1:${(primaryServer.address() as AddressInfo).port}/v1`;
      const sUrl = `http://127.0.0.1:${(secondaryServer.address() as AddressInfo).port}/v1`;

      vi.stubEnv('PRIMARY_SLM_BASE_URL', pUrl);
      vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma4:12b');
      vi.stubEnv('SECONDARY_SLM_BASE_URL', sUrl);
      vi.stubEnv('SECONDARY_SLM_MODEL', 'qwen3:8b');
      vi.stubEnv('VOICE_SLM_PROVIDER', 'primary');
      vi.stubEnv('CLASSIFY_SLM_PROVIDER', 'secondary');

      const classifier = new LocalSlmClassifier({ baseUrl: pUrl, model: 'gemma4:12b', log: () => {} });
      const cls = await classifier.classify('Compare event sourcing vs CRUD for an order service, just discussing.', { voice: true });
      expect(cls).toEqual({ intent: 'chat' });
      expect(secondarySeen).toEqual(['qwen3:8b']);
      expect(primarySeen).toEqual([]);

      const reply = await dispatchPrompt('Compare event sourcing vs CRUD for an order service, just discussing.', {
        voice: true,
        preferSecondary: false,
      });
      expect(reply.provider).toBe('lmstudio');
      expect(reply.routedToSecondary).toBe(false);
      expect(reply.content).toBe('Answered by primary Gemma 4.');
      expect(primarySeen).toEqual(['gemma4:12b']);
    } finally {
      primaryServer.closeAllConnections();
      secondaryServer.closeAllConnections();
      await Promise.all([
        new Promise((resolve) => primaryServer.close(resolve)),
        new Promise((resolve) => secondaryServer.close(resolve)),
      ]);
    }
  });
});

describe('codebase snapshot awareness, delegation, and cross-platform MCP config', () => {
  afterEach(() => {
    useA2ARuntime(undefined);
    vi.restoreAllMocks();
  });

  it('includes connected repo structure and Graphify stats in buildSystemSnapshot as prose', () => {
    const prevRoot = getWorkspaceRoot();
    setWorkspaceRoot(process.cwd());
    try {
      const snap = buildSystemSnapshot({
        text: 'How is this codebase structured and what does graphify show?',
        budgetChars: 12_000,
        toon: true,
      });
      expect(snap.topics).toContain('codebase');
      expect(snap.text).toContain('Connected codebase & architecture');
      expect(snap.text).toContain('sentinel');
      expect(snap.text).toContain('src/:');
      expect(snap.text).toContain('Code graph (graphify):');
      // Prose only: no TOON legend forced by the codebase section
      expect(snap.text).not.toContain('Tables:');
    } finally {
      setWorkspaceRoot(prevRoot);
    }
  });

  it('does not trap codebase audit/review/inspect/scan questions in classifyReflex', () => {
    for (const q of [
      'Could you audit your codebase?',
      'Can you review our src/ directory?',
      'Could you inspect the repository for bugs?',
      'Can you scan our codebase for issues?',
    ]) {
      expect(classifyReflex(q), q).toBeUndefined();
    }
    expect(classifyReflex('How does the approval gate work?')).toEqual({ intent: 'chat', via: 'rules' });
  });

  it('delegates codebase initiatives away from assistant to an engineering profile via A2A', async () => {
    const created: Array<{ app: string; title: string }> = [];
    const board = {
      snapshot: () => ({ tasks: [] }),
      create: vi.fn((app: string, input: { title: string }) => {
        created.push({ app, title: input.title });
        return { id: 'TASK-CODE1', title: input.title };
      }),
    };
    const fakeRuntime = {
      registry: () => ({
        list: () => [{ id: 'assistant' }, { id: 'software-engineering' }, { id: 'godlion' }],
      }),
      contextFor: () => ({ trace_id: 'trace-1' }),
      router: {
        route: vi.fn(async () => ({
          outcome: 'route',
          chosen: { profile: 'software-engineering' },
          candidates: [{ profile: 'software-engineering' }],
          reason: 'Codebase analysis belongs in software-engineering',
        })),
      },
    };
    useA2ARuntime(fakeRuntime as any);

    const gateway = new ChannelGateway({ board: board as any, defaultApp: 'assistant' });
    await (gateway as any).handleInitiative(
      { title: 'Analyze codebase architecture', description: 'Inspect src/core modules', domain: 'engineering' },
      'assistant',
      async () => {}
    );
    expect(created).toEqual([{ app: 'software-engineering', title: 'Analyze codebase architecture' }]);
  });

  it('keeps repo .mcp.json cross-platform and clean of Windows paths or broken placeholders', async () => {
    const rawText = readFileSync(resolve(process.cwd(), '.mcp.json'), 'utf8');
    expect(rawText).not.toMatch(/C:\/Users\//i);
    expect(rawText).not.toContain('[IP_ADDRESS]');
    expect(rawText).not.toContain('VOTRE_CLE_API_ICI');
    expect(rawText).not.toContain('votre_base');
    expect(rawText).not.toContain('mysql_mcp_server.exe');

    const catalog = await buildMcpCatalog(resolve(process.cwd(), '.mcp.json'));
    expect(catalog.findings).toEqual([]);
    expect(catalog.status).toBe('SUCCESS');

    const winServerOnLinux = normalizeSingleServer(
      'context7',
      { command: 'node', args: ['C:/Users/bicoz/node_modules/@upstash/context7-mcp/dist/index.js'] },
      'mcpServers_block',
      'linux'
    );
    expect(winServerOnLinux.problem).toMatch(/Windows-only path/i);
  });
});
