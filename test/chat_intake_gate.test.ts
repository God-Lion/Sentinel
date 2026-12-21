import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@google/adk';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { boardCreateTaskTool } from '../src/core/board/tools.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import {
  ChannelGateway,
  LocalSlmClassifier,
  WebAdapter,
  WebhookAdapter,
  assembleIntakeContext,
  classifyByRules,
  gatherIntakeEnrichment,
  parseIntent,
  resolveIntakeContextBudget,
  type IntentClassifier,
} from '../src/core/channels/index.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { mnemoryClient } from '../src/core/memory/mnemory/client.js';
import { useA2ARuntime } from '../src/core/a2a/state.js';
import { BUILTIN_PROFILES_DIR, REPO_ROOT } from '../src/core/app/profile.js';
import { loadRegistry, SemanticRouter, LexicalScorer } from '../src/core/a2a/index.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { FakeLauncher } from './support/fake_launcher.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('Chat Intake Gate (Analyze -> Clarify -> Scope -> Board Task)', () => {
  let boardStore: BoardStore;
  let chatStore: ChatStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let tempDirs: string[] = [];

  beforeEach(() => {
    boardStore = new BoardStore(':memory:');
    chatStore = new ChatStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    useChatStore(chatStore);
  });

  afterEach(async () => {
    useA2ARuntime(undefined);
    useChatStore(undefined);
    useBoardService(undefined);
    boardStore.close();
    chatStore.close();
    vi.unstubAllEnvs();
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    tempDirs = [];
  });

  const setupRegistryRuntime = () => {
    const repoProfiles = join(REPO_ROOT, 'profiles');
    const { registry } = loadRegistry({
      file: join(repoProfiles, 'registry.yaml'),
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: repoProfiles, builtin: false },
      ],
    });
    const router = new SemanticRouter(() => registry, new LexicalScorer());
    useA2ARuntime({
      registry: () => registry,
      router,
      contextFor: () => ({ trace_id: 'trace-intake' }),
    } as any);
  };

  it('gates vague requests like "fix the auth bug" with clarifying questions and zero board rows, then promotes across turns/instances', async () => {
    setupRegistryRuntime();
    const classifier: IntentClassifier = {
      classify: async () => ({ intent: 'initiative', domain: 'engineering' }),
    };

    const web1 = new WebAdapter({ timeoutMs: 15000 });
    const gateway1 = new ChannelGateway({
      adapters: [web1],
      board,
      launcher,
      defaultApp: 'assistant',
      intentClassifier: classifier,
      log: () => {},
    });
    await gateway1.start();

    const firstReply = await web1.dispatch('fix the auth bug', 'owner-1', { threadId: 'conv-auth-1' });
    expect(boardStore.list()).toHaveLength(0);
    expect(firstReply.text).toMatch(/clarify|file|module|acceptance/i);
    expect(chatStore.getIntakeDraft('web:conv-auth-1')).toBeDefined();
    await gateway1.stop();

    // Simulate a fresh ChannelGateway instance sharing the same SQLite ChatStore
    const web2 = new WebAdapter({ timeoutMs: 15000 });
    const gateway2 = new ChannelGateway({
      adapters: [web2],
      board,
      launcher,
      defaultApp: 'assistant',
      intentClassifier: classifier,
      log: () => {},
    });
    await gateway2.start();

    const secondReply = await web2.dispatch(
      'JWT refresh returns 401 in src/core/channels/auth.ts when tokens expire; acceptance: refresh returns 200 and unit tests pass',
      'owner-1',
      { threadId: 'conv-auth-1' }
    );

    const tasks = boardStore.list();
    expect(tasks).toHaveLength(1);
    const created = tasks[0];
    expect(created.app).toBe('software-engineering');
    expect(created.highImpact).toBe(true);
    expect(created.targetDirectory).toBe('src/core/channels');
    expect(created.description).toContain('src/core/channels/auth.ts');
    expect(created.description).toContain('Acceptance Criteria');
    expect(created.description).toContain('isHighImpact: true');
    expect(secondReply.text).toContain(created.id);
    expect(chatStore.getIntakeDraft('web:conv-auth-1')).toBeUndefined();
    await gateway2.stop();
  });

  it('supports multi-turn refinement, explicit confirm, cancel, and /clear without duplicate board tasks', async () => {
    const adapter = new WebhookAdapter({ allowUnsigned: true });
    const gateway = new ChannelGateway({
      adapters: [adapter],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    // Turn 1: vague -> held in draft
    await adapter.handlePayload({ text: 'improve performance', threadId: 't-multi', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-multi')).toBeDefined(), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(0);

    // Turn 2: still vague -> updates SAME draft, still 0 board rows
    await adapter.handlePayload({ text: 'specifically the slow startup', threadId: 't-multi', user: 'alice' });
    await vi.waitFor(
      () => {
        const row = chatStore.getIntakeDraft('webhook:t-multi');
        expect(row).toBeDefined();
        expect(JSON.parse(row!.payload).turns).toBe(2);
      },
      { timeout: 5000 }
    );
    expect(boardStore.list()).toHaveLength(0);

    // Turn 3: explicit confirm -> creates exactly 1 task and clears draft
    await adapter.handlePayload({ text: 'confirm', threadId: 't-multi', user: 'alice' });
    await vi.waitFor(() => expect(boardStore.list()).toHaveLength(1), { timeout: 5000 });
    expect(chatStore.getIntakeDraft('webhook:t-multi')).toBeUndefined();

    // Cancel path on another thread
    await adapter.handlePayload({ text: 'fix the broken build', threadId: 't-cancel', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-cancel')).toBeDefined(), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(1);
    await adapter.handlePayload({ text: 'cancel', threadId: 't-cancel', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-cancel')).toBeUndefined(), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(1);

    // /clear path discards pending draft
    await adapter.handlePayload({ text: 'fix the broken tests', threadId: 't-clear', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-clear')).toBeDefined(), { timeout: 5000 });
    await adapter.handlePayload({ text: '/clear', threadId: 't-clear', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-clear')).toBeUndefined(), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(1);

    await gateway.stop();
  });

  it('answers read-only status commands without dropping a pending intake draft', async () => {
    const adapter = new WebhookAdapter({ allowUnsigned: true });
    const gateway = new ChannelGateway({
      adapters: [adapter],
      board,
      launcher,
      defaultApp: 'godlion',
      intentClassifier: {
        classify: async (t) => (t.trim() === 'status' ? { intent: 'command', command: 'status' } : { intent: 'initiative' }),
      },
      log: () => {},
    });
    await gateway.start();

    await adapter.handlePayload({ text: 'fix the auth bug', threadId: 't-status', user: 'alice' });
    await vi.waitFor(() => expect(chatStore.getIntakeDraft('webhook:t-status')).toBeDefined(), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(0);

    await adapter.handlePayload({ text: 'status', threadId: 't-status', user: 'alice' });
    await vi.waitFor(() => expect(adapter.sentHistory.at(-1)?.message.text).toContain('Status:'), { timeout: 5000 });
    expect(chatStore.getIntakeDraft('webhook:t-status')).toBeDefined();

    await gateway.stop();
  });

  it('holds ambiguous profile placement until the owner chooses a target profile', async () => {
    useA2ARuntime({
      registry: () => ({ list: () => [{ id: 'godlion' }, { id: 'serafort' }], get: () => undefined }),
      router: {
        route: vi.fn(async () => ({
          outcome: 'ask_owner',
          confidence: 0.45,
          candidates: [
            { profile: 'godlion', score: 0.5, capabilities: ['code-implementation'] },
            { profile: 'serafort', score: 0.48, capabilities: ['enterprise-strategy'] },
          ],
          ambiguous: true,
          scorer: 'lexical',
          degraded: false,
          reason: 'too close',
          question: 'Which profile should handle this: godlion or serafort?',
        })),
      },
      contextFor: () => ({ trace_id: 'trace-ambig' }),
    } as any);

    const adapter = new WebhookAdapter({ allowUnsigned: true });
    const gateway = new ChannelGateway({
      adapters: [adapter],
      board,
      launcher,
      defaultApp: 'assistant',
      log: () => {},
    });
    await gateway.start();

    await adapter.handlePayload({
      text: 'Refactor token validation in src/core/auth.ts to support key rotation',
      threadId: 't-ambig',
      user: 'alice',
    });
    await vi.waitFor(() => expect(adapter.sentHistory.length).toBeGreaterThan(0), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(0);
    expect(adapter.sentHistory.at(-1)?.message.text).toContain('godlion or serafort');

    await adapter.handlePayload({ text: '@serafort', threadId: 't-ambig', user: 'alice' });
    await vi.waitFor(() => expect(boardStore.list()).toHaveLength(1), { timeout: 5000 });
    const tasks = boardStore.list();
    expect(tasks[0].app).toBe('serafort');

    await gateway.stop();
  });

  it('enriches intake from real graphify-out/graph.json, board tasks, and workspace files within ALLOWED_ROOTS', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'intake-enrich-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'src', 'auth'), { recursive: true });
    await fs.mkdir(path.join(dir, 'graphify-out'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'auth', 'refresh_token.ts'), 'export function refreshToken() {}', 'utf-8');
    await fs.writeFile(
      path.join(dir, 'graphify-out', 'graph.json'),
      JSON.stringify({
        nodes: [{ id: 'n1', label: 'refreshTokenHandler', source_file: 'src/auth/refresh_token.ts', file_type: 'ts' }],
        links: [],
      }),
      'utf-8'
    );

    board.create('godlion', { title: 'Audit refreshToken rotation', description: 'Check token expiry', assignee: { kind: 'team' } });

    const enriched = await gatherIntakeEnrichment('fix refreshToken bug', {
      board,
      workspaceRoot: dir,
      env: { PIPELINE_ALLOWED_ROOTS: dir },
    });

    expect(enriched.relatedTasks.some((t) => t.title.includes('refreshToken'))).toBe(true);
    expect(enriched.workspaceFiles).toContain('src/auth/refresh_token.ts');
    expect(enriched.graphHits.some((h) => h.label === 'refreshTokenHandler')).toBe(true);

    // Fail-closed outside ALLOWED_ROOTS
    const blocked = await gatherIntakeEnrichment('fix refreshToken bug', {
      board,
      workspaceRoot: dir,
      env: { PIPELINE_ALLOWED_ROOTS: path.join(dir, 'other-only') },
    });
    expect(blocked.workspaceFiles).toEqual([]);
    expect(blocked.graphHits).toEqual([]);
  });

  it('gates empty/underspecified convert_to_task requests instead of creating blank board rows', async () => {
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    const reply = await web.dispatch('turn this conversation into a task', 'owner-2', { threadId: 'conv-empty' });
    expect(boardStore.list()).toHaveLength(0);
    expect(reply.text).toMatch(/clarify|file|module|acceptance/i);
    expect(chatStore.getIntakeDraft('web:conv-empty')).toBeDefined();
    await gateway.stop();
  });

  it('includes structured acceptanceCriteria when agents invoke board_create_task', async () => {
    const parent = board.create('godlion', { description: 'Review auth flow', assignee: { kind: 'team' } });
    board.run(parent.id);

    const res = await runInScope({ initiativeId: parent.id }, () =>
      invokeTool(
        boardCreateTaskTool,
        {
          title: 'Add PKCE state validation',
          description: 'Validate state parameter in src/core/channels/auth.ts.',
          acceptanceCriteria: ['Reject mismatched state with HTTP 403', 'Unit tests in test/auth.test.ts pass'],
          highImpact: true,
          assignee: 'software-engineer',
        },
        { agentName: 'scrum-master' } as unknown as Context
      )
    );
    expect(res).toMatchObject({ status: 'QUEUED', assignedTo: 'software-engineer' });

    launcher.finish(parent.id, { report: { status: 'EXECUTED_SUCCESSFULLY', summary: 'ok', usage: { totalTokens: 0 } } as never });
    await board.settled();

    const child = boardStore.list().find((t) => t.parentTaskId === parent.id)!;
    expect(child.highImpact).toBe(true);
    expect(child.description).toContain('Acceptance Criteria:');
    expect(child.description).toContain('Reject mismatched state with HTTP 403');
  });

  it('keeps casual chat messages in conversation with zero board rows or drafts even if SLM misclassifies them', async () => {
    const casualMessages = [
      "hey what's up",
      "I'm tired today",
      'what do you think about local LLMs?',
      'should we turn this conversation into a task?',
    ];

    // 1. Without a classifier on WebhookAdapter (previously fell through to initiativeAction)
    const webhook = new WebhookAdapter({ allowUnsigned: true });
    const webhookGateway = new ChannelGateway({
      adapters: [webhook],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await webhookGateway.start();

    for (const [idx, text] of casualMessages.entries()) {
      expect(parseIntent({ channel: 'webhook', threadId: `w-${idx}`, userId: 'u', text, kind: 'text', raw: {}, timestamp: 0 }).action.kind).toBe('reply');
      await webhook.handlePayload({ text, threadId: `w-${idx}`, user: 'alice' });
    }
    await vi.waitFor(() => expect(webhook.sentHistory).toHaveLength(casualMessages.length), { timeout: 5000 });
    expect(boardStore.list()).toHaveLength(0);
    for (const idx of casualMessages.keys()) {
      expect(chatStore.getIntakeDraft(`webhook:w-${idx}`)).toBeUndefined();
    }
    await webhookGateway.stop();

    // 2. With a LocalSlmClassifier whose model erroneously emits initiative/convert_to_task on casual chat
    let callCount = 0;
    const misbehavingClassifier = new LocalSlmClassifier({
      baseUrl: 'http://slm.test/v1',
      model: 'test-slm',
      log: () => {},
      fetch: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ intent: callCount++ % 2 === 0 ? 'initiative' : 'convert_to_task', command: null }) } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as any,
    });

    const web = new WebAdapter({ timeoutMs: 10000 });
    const webGateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      intentClassifier: misbehavingClassifier,
      log: () => {},
    });
    await webGateway.start();

    for (const [idx, text] of casualMessages.entries()) {
      const reply = await web.dispatch(text, 'alice', { threadId: `web-casual-${idx}` });
      expect(reply.text.length).toBeGreaterThan(0);
      expect(chatStore.getIntakeDraft(`web:web-casual-${idx}`)).toBeUndefined();
    }
    expect(boardStore.list()).toHaveLength(0);
    await webGateway.stop();
  });

  it('triggers convert_to_task on explicit board/to-do commands like "add this to the board"', async () => {
    const web = new WebAdapter({ timeoutMs: 10000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    await web.dispatch('Optimize SQLite query indexing in src/core/chat/store.ts', 'alice', { threadId: 'conv-explicit-board' });
    const reply = await web.dispatch('add this to the board', 'alice', { threadId: 'conv-explicit-board' });

    const tasks = boardStore.list();
    expect(tasks).toHaveLength(1);
    expect(reply.text).toContain(tasks[0].id);
    await gateway.stop();
  });

  it('keeps casual run follow-ups like "hey, how did that run go?" in chat with prior history and zero board rows', async () => {
    expect(classifyByRules('hey, how did that run go?')).toEqual({ intent: 'chat', via: 'rules' });

    const conv = chatStore.create({ id: 'conv-run-followup', userId: 'alice', title: 'Run check' });
    chatStore.append(conv.id, {
      role: 'user',
      content: 'Run the codebase analysis on src/',
      status: 'complete',
    });
    chatStore.append(conv.id, {
      role: 'assistant',
      content: 'Completed analysis of src/core and produced PRD art-run-1.',
      status: 'complete',
    });

    const spy = vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      const prior = (ctx.history ?? []).map((h) => h.content).join(' | ');
      return `The last run finished cleanly (${prior}).`;
    });

    try {
      const web = new WebAdapter({ timeoutMs: 10000 });
      const gateway = new ChannelGateway({
        adapters: [web],
        board,
        launcher,
        defaultApp: 'godlion',
        log: () => {},
      });
      await gateway.start();

      const reply = await web.dispatch('hey, how did that run go?', 'alice', { threadId: conv.id });
      expect(boardStore.list()).toHaveLength(0);
      expect(chatStore.getIntakeDraft(`web:${conv.id}`)).toBeUndefined();
      expect(reply.text).toContain('art-run-1');
      await gateway.stop();
    } finally {
      spy.mockRestore();
    }
  });

  it('clarifies "tighten that up" with artifact + memory references and promotes on "okay, queue it for godlion"', async () => {
    mnemoryClient.clearAll();
    const artifact = await mnemoryClient.storeArtifact({
      artifactId: 'art-prd-intake',
      title: 'PRD: Codebase Intelligence Integration',
      content: '# PRD: Codebase Intelligence\nMap src/core/channels/ and tighten clarification thresholds.',
      tags: ['prd', 'architecture'],
      agentId: 'product-manager',
    });
    await mnemoryClient.remember({
      content: 'Keep Codebase Intelligence PRD context strictly bounded under 4000 chars for local L4 KV slots.',
      category: 'architectural_decision',
      agentId: 'system-architect',
    });

    try {
      const web = new WebAdapter({ timeoutMs: 10000 });
      const gateway = new ChannelGateway({
        adapters: [web],
        board,
        launcher,
        defaultApp: 'godlion',
        log: () => {},
      });
      await gateway.start();

      const clarifyReply = await web.dispatch('tighten that up', 'alice', { threadId: 'conv-tighten' });
      expect(boardStore.list()).toHaveLength(0);
      expect(clarifyReply.text).toContain(artifact.artifactId);
      expect(clarifyReply.text).toContain('PRD: Codebase Intelligence Integration');

      const draftRow = chatStore.getIntakeDraft('web:conv-tighten');
      expect(draftRow).toBeDefined();
      const savedDraft = JSON.parse(draftRow!.payload);
      expect(savedDraft.referencedArtifacts?.some((a: any) => a.artifactId === artifact.artifactId)).toBe(true);
      expect(savedDraft.memoryRefs?.length).toBeGreaterThanOrEqual(1);

      const confirmReply = await web.dispatch('okay, queue it for godlion', 'alice', { threadId: 'conv-tighten' });
      const tasks = boardStore.list();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].app).toBe('godlion');
      expect(tasks[0].referenceArtifactIds).toContain(artifact.artifactId);
      expect(tasks[0].description).toContain('## Referenced Artifacts');
      expect(confirmReply.text).toContain(tasks[0].id);
      expect(chatStore.getIntakeDraft('web:conv-tighten')).toBeUndefined();

      await gateway.stop();
    } finally {
      mnemoryClient.clearAll();
    }
  });

  it('merges follow-up refinement details into the existing artifact draft without duplicating', async () => {
    mnemoryClient.clearAll();
    const artifact = await mnemoryClient.storeArtifact({
      artifactId: 'art-auth-prd',
      title: 'PRD: Auth Middleware Hardening',
      content: '# PRD: Auth Middleware\nEnforce strict JWT validation.',
      tags: ['auth', 'prd'],
      agentId: 'product-manager',
    });

    try {
      const web = new WebAdapter({ timeoutMs: 10000 });
      const gateway = new ChannelGateway({
        adapters: [web],
        board,
        launcher,
        defaultApp: 'godlion',
        log: () => {},
      });
      await gateway.start();

      await web.dispatch('tighten that up', 'alice', { threadId: 'conv-refine' });
      expect(boardStore.list()).toHaveLength(0);

      const followUp = await web.dispatch(
        'no, just check the auth middleware in src/auth/middleware.ts and return 401 on expired tokens',
        'alice',
        { threadId: 'conv-refine' }
      );
      const tasks = boardStore.list();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].targetDirectory).toBe('src/auth');
      expect(tasks[0].highImpact).toBe(true);
      expect(tasks[0].referenceArtifactIds).toContain(artifact.artifactId);
      expect(followUp.text).toContain(tasks[0].id);
      await gateway.stop();
    } finally {
      mnemoryClient.clearAll();
    }
  });

  it('enforces bounded char budget in assembleIntakeContext from PIPELINE_CHAT_CONTEXT_CHARS and PIPELINE_MAX_READ_CHARS', async () => {
    mnemoryClient.clearAll();
    await mnemoryClient.storeArtifact({
      artifactId: 'art-huge',
      title: 'Huge Analysis Artifact',
      content: 'X'.repeat(5000),
      tags: ['analysis'],
      agentId: 'workspace-analyst',
    });

    try {
      const budget = resolveIntakeContextBudget({
        PIPELINE_CHAT_CONTEXT_CHARS: '2800',
        PIPELINE_MAX_READ_CHARS: '4000',
      });
      expect(budget).toBe(700);

      const packet = await assembleIntakeContext({
        queryText: 'tighten that up',
        history: Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Turn ${i}: ` + 'Y'.repeat(500),
        })),
        workspaceRoot: REPO_ROOT,
        budgetChars: budget,
      });

      expect(packet.budgetChars).toBe(budget);
      expect(packet.summary.length).toBeLessThanOrEqual(budget);
      expect(packet.artifacts[0]?.artifactId).toBe('art-huge');
    } finally {
      mnemoryClient.clearAll();
    }
  });

  it('trips secondary SLM health circuit breaker after 3 failures and skips secondary without stalling', async () => {
    let secondaryCalls = 0;
    let primaryCalls = 0;
    const savedSecModel = process.env.SECONDARY_SLM_MODEL;
    const savedClassify = process.env.CLASSIFY_SLM_PROVIDER;
    process.env.SECONDARY_SLM_MODEL = 'qwen3:8b';
    process.env.CLASSIFY_SLM_PROVIDER = 'secondary';

    try {
      const classifier = new LocalSlmClassifier({
        baseUrl: 'http://primary.test/v1',
        model: 'gemma4:12b',
        breakerMs: 60_000,
        log: () => {},
        fetch: (async (url: string) => {
          if (url.includes('11434')) {
            secondaryCalls++;
            return new Response('overloaded', { status: 503 });
          }
          primaryCalls++;
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"intent":"chat","command":null}' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as any,
      });

      await classifier.classify('Compare two caching strategies for redis');
      await classifier.classify('Evaluate tradeoffs of indexing strategies');
      await classifier.classify('Review queue partitioning patterns');
      // 4th distinct message should bypass unhealthy secondary immediately (secondaryCalls remains 3)
      const fourth = await classifier.classify('Discuss modular architecture options');
      expect(secondaryCalls).toBe(3);
      expect(primaryCalls).toBe(4);
      expect(fourth?.intent).toBe('chat');
    } finally {
      if (savedSecModel === undefined) delete process.env.SECONDARY_SLM_MODEL;
      else process.env.SECONDARY_SLM_MODEL = savedSecModel;
      if (savedClassify === undefined) delete process.env.CLASSIFY_SLM_PROVIDER;
      else process.env.CLASSIFY_SLM_PROVIDER = savedClassify;
    }
  });
});
