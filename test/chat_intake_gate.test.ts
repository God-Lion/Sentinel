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
  gatherIntakeEnrichment,
  parseIntent,
  type IntentClassifier,
} from '../src/core/channels/index.js';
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
    const adapter = new WebhookAdapter();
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
    const adapter = new WebhookAdapter();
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

    const adapter = new WebhookAdapter();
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
    const webhook = new WebhookAdapter();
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
});
