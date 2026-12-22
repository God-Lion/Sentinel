import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ChannelGateway,
  WebAdapter,
  createAdapters,
  configFromEnv,
  helpText,
  type InboundMessage,
  type OutboundMessage,
} from '../src/core/channels/index.js';
import * as slmDispatcher from '../src/core/channels/slm_dispatcher.js';
import { sensoryResponder, getAssistantProfileContext } from '../src/core/channels/sensory_responder.js';
import { getNoteStore, PREFERENCE_TAG } from '../src/core/assistant/notes.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import { channelsFromEnv } from '../src/core/server.js';
import { getEntity } from '../src/core/entity/index.js';
import { useBoardService, BoardService } from '../src/core/board/service.js';

describe('WebChannelAdapter & ChannelGateway Integration', () => {
  let webAdapter: WebAdapter;
  let gateway: ChannelGateway;
  let mockBoard: any;
  let mockLauncher: any;

  beforeEach(() => {
    vi.restoreAllMocks();

    mockBoard = {
      snapshot: vi.fn(() => ({
        tasks: [
          { id: 'task-101', title: 'Refactor Core Gateway', status: 'todo' },
          { id: 'task-102', title: 'Add SLM Probe Tests', status: 'todo' },
        ],
      })),
      settings: vi.fn(() => ({
        autopilotEnabled: true,
        dailyBudgetUsd: 10,
      })),
      get: vi.fn((id: string) => (id === 'task-101' ? { id: 'task-101', title: 'Refactor Core Gateway' } : undefined)),
      create: vi.fn((app: string, input: any) => ({ id: 'task-200', app, ...input })),
      cancel: vi.fn(),
      run: vi.fn(),
      decide: vi.fn(),
    };

    mockLauncher = {
      activeRuns: vi.fn(() => 1),
      cancel: vi.fn(),
      launch: vi.fn().mockResolvedValue({ status: 'COMPLETED' }),
      defaultApp: () => 'default',
      assignableAgents: vi.fn((app: string) => ['software-engineer', 'lead-architect', 'dev-ops']),
    };

    useBoardService(mockBoard);

    webAdapter = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({
      adapters: [webAdapter],
      board: mockBoard,
      launcher: mockLauncher,
      defaultApp: 'default',
    });
  });

  afterEach(async () => {
    await gateway.stop();
  });

  describe('WebAdapter Core Architecture', () => {
    it('initializes with channel id "web" and connects on start()', async () => {
      expect(webAdapter.id).toBe('web');
      expect(webAdapter.name).toBe('Web In-Process Chat');
      expect(webAdapter.connected).toBe(false);

      await gateway.start();
      expect(webAdapter.connected).toBe(true);
      expect(gateway.webAdapter).toBe(webAdapter);
      expect(gateway.getAdapter('web')).toBe(webAdapter);
    });

    it('correlates async dispatch with outgoing reply via correlation map', async () => {
      await gateway.start();

      const replyPromise = webAdapter.dispatch('Hello agent', 'user-123', { sessionId: 'sess-1' });

      // Check that message was normalized and handled
      const reply = await replyPromise;
      expect(reply).toBeDefined();
      expect(typeof reply.text).toBe('string');
      expect(reply.text.length).toBeGreaterThan(0);
    });

    it('times out cleanly when no response is sent', async () => {
      const slowAdapter = new WebAdapter({ timeoutMs: 50 });
      await slowAdapter.start();

      // Don't attach to gateway so nothing calls send()
      const reply = await slowAdapter.dispatch('Unanswered ping', 'user-timeout');
      expect(reply.text).toContain('Request timed out');
      await slowAdapter.stop();
    });

    it('settles ignored web turns immediately without waiting for timeout or recording assistant history', async () => {
      const slowAdapter = new WebAdapter({ timeoutMs: 5_000 });
      await slowAdapter.start();
      slowAdapter.onMessage = (msg) => {
        expect(slowAdapter.settleIgnored(msg.replyTo, msg.threadId)).toBe(true);
      };

      const start = Date.now();
      const reply = await slowAdapter.dispatch('...', 'user-noise', { messageId: 'msg-ignore-1' });
      expect(Date.now() - start).toBeLessThan(1_000);
      expect(reply.text).toBe('');
      expect(slowAdapter.sentHistory).toHaveLength(0);
      await slowAdapter.stop();
    });
  });

  describe('Sensory Fast Path & Command Parsing (/help, /status, /slm, /task, /clear)', () => {
    it('executes /help immediately without model token expenditure', async () => {
      await gateway.start();
      const dispatchPromptSpy = vi.spyOn(slmDispatcher, 'dispatchPrompt');

      const response = await webAdapter.dispatch('/help', 'alice');

      // Zero LLM token expenditure
      expect(dispatchPromptSpy).not.toHaveBeenCalled();
      expect(response.text).toContain('/help');
      expect(response.text).toContain('/status');
      expect(response.text).toContain('/slm');
      expect(response.text).toContain('/task');
      expect(response.text).toContain('/clear');
    });

    it('executes /status returning server vitals, active run IDs, and Autopilot state without LLM', async () => {
      mockBoard.snapshot.mockReturnValue({
        tasks: [
          { id: 'task-101', title: 'Refactor Core Gateway', status: 'running' },
          { id: 'task-102', title: 'Add SLM Probe Tests', status: 'todo' },
        ],
      });
      await gateway.start();
      const dispatchPromptSpy = vi.spyOn(slmDispatcher, 'dispatchPrompt');

      const response = await webAdapter.dispatch('/status', 'alice');

      // Zero LLM token expenditure
      expect(dispatchPromptSpy).not.toHaveBeenCalled();
      expect(response.text).toContain('Status');
      expect(response.text).toContain('task-101');
      expect(response.text).toContain('Autopilot');
      expect(response.text).toContain('Consciousness State');
    });

    it('executes /slm querying SLM Dispatcher health (Primary: LM Studio, Secondary: Ollama)', async () => {
      await gateway.start();
      const dispatchPromptSpy = vi.spyOn(slmDispatcher, 'dispatchPrompt');
      vi.spyOn(slmDispatcher, 'probePrimarySlm').mockResolvedValue(true);
      vi.spyOn(slmDispatcher, 'probeSecondarySlm').mockResolvedValue(true);

      const response = await webAdapter.dispatch('/slm', 'alice');

      expect(dispatchPromptSpy).not.toHaveBeenCalled();
      expect(response.text).toContain('SLM Dispatcher Health Report');
      expect(response.text).toContain('Primary (LM Studio)');
      expect(response.text).toContain('Secondary (Ollama)');
      expect(response.text).toContain('Online');
    });

    it('executes /task and /clear via fast command handler', async () => {
      await gateway.start();

      const taskResponse = await webAdapter.dispatch('/task', 'alice');
      expect(taskResponse.text).toContain('task-101');
      expect(taskResponse.text).toContain('Refactor Core Gateway');

      const clearResponse = await webAdapter.dispatch('/clear', 'alice');
      expect(clearResponse.text).toContain('cleared');
    });
  });

  describe('Conversational Prompts & Dual-SLM Flow', () => {
    it('routes conversational requests through slm_dispatcher when SLM is configured', async () => {
      await gateway.start();

      const dispatchSpy = vi.spyOn(slmDispatcher, 'dispatchPrompt').mockResolvedValue({
        content: 'I am analyzing the repository architecture across all bounded contexts.',
        model: 'gemma-4-e2b-it-qat',
        provider: 'lmstudio',
        routedToSecondary: false,
      });

      // Enable model mock in env for sensory responder
      const origModel = process.env.PRIMARY_SLM_MODEL;
      const origVitest = process.env.VITEST;
      try {
        process.env.PRIMARY_SLM_MODEL = 'gemma-4-e2b-it-qat';
        delete process.env.VITEST;

        const response = await sensoryResponder.generateReply({
          channel: 'web',
          senderName: 'Engineer',
          text: 'Analyze project architecture',
        });

        expect(dispatchSpy).toHaveBeenCalled();
        expect(response).toContain('analyzing the repository architecture');
      } finally {
        process.env.PRIMARY_SLM_MODEL = origModel;
        process.env.VITEST = origVitest;
      }
    });

    it('falls back to Secondary SLM (Ollama) when Primary SLM is busy', async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation(async (url: any) => {
        const u = String(url);
        if (u.includes('1234')) {
          // Primary LM Studio is down / probe fails
          throw new Error('Connection refused / probe timeout');
        }
        if (u.includes('11434')) {
          // Secondary Ollama
          if (u.includes('/models')) {
            return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (u.includes('/chat/completions')) {
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'Secondary Ollama handled the architectural query.' } }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
        }
        return new Response('Not found', { status: 404 });
      }) as any;

      slmDispatcher.setPrimarySlmBusy(true);

      try {
        const result = await slmDispatcher.dispatchPrompt('Analyze project architecture', {
          directResponse: true,
        });

        expect(result.routedToSecondary).toBe(true);
        expect(result.provider).toBe('ollama');
        expect(result.content).toBe('Secondary Ollama handled the architectural query.');
      } finally {
        slmDispatcher.setPrimarySlmBusy(false);
        globalThis.fetch = origFetch;
      }
    });
  });

  describe('HTTP Route Integration: POST /api/chat', () => {
    it('routes /api/chat requests directly through WebAdapter and returns UI envelope', async () => {
      await gateway.start();

      let statusCode = 0;
      let responseBody: any = null;

      const mockCtx: any = {
        req: {
          method: 'POST',
          url: '/api/chat',
        },
        res: {
          headersSent: false,
          end: vi.fn(),
        },
        services: {
          channels: gateway,
        },
      };

      // Mock readJson and sendJson
      const readJsonSpy = vi.fn().mockResolvedValue({ message: '/help', user: 'browser-user' });
      // We pass our route handler context
      await chatRoute.handler({
        ...mockCtx,
        readJson: readJsonSpy,
        sendJson: (res: any, status: number, body: any) => {
          statusCode = status;
          responseBody = body;
        },
      } as any);

      expect(statusCode).toBe(200);
      expect(responseBody).toBeDefined();
      expect(responseBody.reply).toContain('/help');
      expect(responseBody.reply).toContain('/status');
    });

    it('handles conversational prompt in /api/chat route', async () => {
      await gateway.start();

      let statusCode = 0;
      let responseBody: any = null;

      const mockCtx: any = {
        req: { method: 'POST', url: '/api/chat' },
        res: { headersSent: false, end: vi.fn() },
        services: { channels: gateway },
      };

      await chatRoute.handler({
        ...mockCtx,
        readJson: vi.fn().mockResolvedValue({ message: 'Hello living agent', user: 'collaborator' }),
        sendJson: (res: any, status: number, body: any) => {
          statusCode = status;
          responseBody = body;
        },
      } as any);

      expect(statusCode).toBe(200);
      expect(responseBody).toBeDefined();
      expect(typeof responseBody.reply).toBe('string');
      expect(responseBody.reply.length).toBeGreaterThan(0);
    });
  });

  describe('Gateway Factory & channelsFromEnv() Initialization', () => {
    it('always instantiates WebAdapter in createAdapters() even with empty credentials', () => {
      const config = configFromEnv({});
      expect(config.enabled).toHaveLength(0);

      const adapters = createAdapters(config);
      expect(adapters.some((a) => a.id === 'web')).toBe(true);
      expect(adapters.find((a) => a.id === 'web')).toBeInstanceOf(WebAdapter);
    });

    it('channelsFromEnv() initializes ChannelGateway with WebAdapter unless PIPELINE_CHANNELS="off"', () => {
      const origEnv = process.env.PIPELINE_CHANNELS;
      try {
        delete process.env.PIPELINE_CHANNELS;
        const gw = channelsFromEnv();
        expect(gw).toBeDefined();
        expect(gw?.webAdapter).toBeDefined();
        expect(gw?.webAdapter?.id).toBe('web');

        process.env.PIPELINE_CHANNELS = 'off';
        const disabledGw = channelsFromEnv();
        expect(disabledGw).toBeUndefined();
      } finally {
        if (origEnv !== undefined) {
          process.env.PIPELINE_CHANNELS = origEnv;
        } else {
          delete process.env.PIPELINE_CHANNELS;
        }
      }
    });
  });

  describe('Conversational Task Transformation & Board Injection', () => {
    it('executes full interactive discussion -> command check -> conversational task conversion loop', async () => {
      await gateway.start();
      const threadId = 'sess-pkce-1';

      // 1. Interactive Discussion Turn
      const turn1 = await webAdapter.dispatch(
        'We need to refactor the auth middleware in src/core/channels to support PKCE.',
        'developer',
        { threadId }
      );
      expect(turn1).toBeDefined();
      expect(turn1.text.length).toBeGreaterThan(0);

      // 2. Command check in same stream: /status (sensory fast path without LLM cost)
      const dispatchPromptSpy = vi.spyOn(slmDispatcher, 'dispatchPrompt');
      const statusTurn = await webAdapter.dispatch('/status', 'developer', { threadId });
      expect(dispatchPromptSpy).not.toHaveBeenCalled();
      expect(statusTurn.text).toMatch(/active run/i);

      // 3. Command check: /help
      const helpTurn = await webAdapter.dispatch('/help', 'developer', { threadId });
      expect(helpTurn.text).toContain('/help');
      expect(helpTurn.text).toContain('/task');

      // 4. Transform Trigger: "Transform this conversation to a task"
      const taskCreationTurn = await webAdapter.dispatch(
        'Transform this conversation to a task',
        'developer',
        { threadId }
      );

      // Verify BoardService.create() was invoked
      expect(mockBoard.create).toHaveBeenCalledTimes(1);
      const [appArg, taskInput] = mockBoard.create.mock.calls[0];
      expect(appArg).toBe('default');
      expect(taskInput.title).toMatch(/auth middleware/i);
      expect(taskInput.targetDirectory).toBe('src/core/channels');
      expect(taskInput.status).toBe('todo');
      expect(taskInput.origin).toBe('human');
      expect(taskInput.createdBy).toBe('chat:developer');
      expect(taskInput.description).toContain('Background & Objectives');
      expect(taskInput.description).toContain('Acceptance Criteria');

      // Verify confirmation message returned to user
      expect(taskCreationTurn.text).toContain('✅ Created Task `task-200` on the Board');
      expect(taskCreationTurn.text).toContain('To Do: Assigned to');
    });

    it('transforms conversation history via explicit /task create command', async () => {
      await gateway.start();
      const threadId = 'sess-task-cmd';

      await webAdapter.dispatch('Deploy redis cache container to docker swarm infrastructure', 'devops-lead', { threadId });

      const transformReply = await webAdapter.dispatch('/task create', 'devops-lead', { threadId });

      expect(mockBoard.create).toHaveBeenCalledTimes(1);
      const [, taskInput] = mockBoard.create.mock.calls[0];
      expect(taskInput.title).toMatch(/redis/i);
      expect(taskInput.status).toBe('todo');
      expect(taskInput.assignee).toBeDefined();
      expect(transformReply.text).toContain('✅ Created Task `task-200` on the Board');
    });

    it('handles explicit /task [title] by creating a task immediately', async () => {
      await gateway.start();
      const threadId = 'sess-direct-task';

      const reply = await webAdapter.dispatch('/task Implement PKCE code challenge verification', 'alice', { threadId });

      expect(mockBoard.create).toHaveBeenCalledTimes(1);
      const [appArg, taskInput] = mockBoard.create.mock.calls[0];
      expect(appArg).toBe('default');
      expect(taskInput.title).toBe('Implement PKCE code challenge verification');
      expect(taskInput.status).toBe('todo');
      expect(reply.text).toContain('✅ Created Task `task-200` on the Board');
    });

    it('recognizes natural transformation trigger variations', async () => {
      await gateway.start();

      // Variation A: "turn this discussion into a board task"
      await webAdapter.dispatch('Optimize database queries in src/core/db', 'bob', { threadId: 'thread-var-a' });
      const replyA = await webAdapter.dispatch('turn this discussion into a board task', 'bob', { threadId: 'thread-var-a' });
      expect(mockBoard.create).toHaveBeenCalled();
      expect(replyA.text).toContain('✅ Created Task `task-200` on the Board');

      mockBoard.create.mockClear();

      // Variation B: "create a task from what we just talked about"
      await webAdapter.dispatch('Add rate limiting to express router', 'carol', { threadId: 'thread-var-b' });
      const replyB = await webAdapter.dispatch('create a task from what we just talked about', 'carol', { threadId: 'thread-var-b' });
      expect(mockBoard.create).toHaveBeenCalled();
      expect(replyB.text).toContain('✅ Created Task `task-200` on the Board');
    });

    it('extracts structured attributes when model returns JSON and routes to assignable agent', async () => {
      await gateway.start();
      const threadId = 'sess-model-synthesis';

      await webAdapter.dispatch('Design microservice event bus architecture', 'architect', { threadId });

      // Mock SLM synthesis response. The synthesis only calls a model when one is configured, so the test configures one itself
      // (it used to pass only because the developer's .env happened to set PRIMARY_SLM_MODEL)
      const origFetch = globalThis.fetch;
      const origModel = process.env.PRIMARY_SLM_MODEL;
      process.env.PRIMARY_SLM_MODEL = 'test-slm';
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: 'Design Event Bus Architecture',
                    description: 'Implement distributed event streaming with idempotent handlers.',
                    targetDirectory: 'src/core/bus',
                    assignee: 'lead-architect',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ) as any;

      try {
        const reply = await webAdapter.dispatch('Transform this conversation to a task', 'architect', { threadId });

        expect(mockBoard.create).toHaveBeenCalledTimes(1);
        const [, taskInput] = mockBoard.create.mock.calls[0];
        expect(taskInput.title).toBe('Design Event Bus Architecture');
        expect(taskInput.targetDirectory).toBe('src/core/bus');
        expect(taskInput.assignee).toEqual({ kind: 'agent', agentId: 'lead-architect' });
        expect(reply.text).toContain('✅ Created Task `task-200` on the Board (To Do: Assigned to lead-architect)');
      } finally {
        globalThis.fetch = origFetch;
        if (origModel === undefined) delete process.env.PRIMARY_SLM_MODEL;
        else process.env.PRIMARY_SLM_MODEL = origModel;
      }
    });

    it('retains rolling buffer of turns per session ID up to limit', async () => {
      const sessionId = 'rolling-buffer-test';
      for (let i = 1; i <= 25; i++) {
        webAdapter.recordTurn(sessionId, 'user', `Message ${i}`);
      }
      const history = webAdapter.getSessionHistory(sessionId);
      expect(history.length).toBe(20);
      expect(history[0].content).toBe('Message 6');
      expect(history[history.length - 1].content).toBe('Message 25');

      webAdapter.clearSessionHistory(sessionId);
      expect(webAdapter.getSessionHistory(sessionId)).toHaveLength(0);
    });
  });

  describe('Personal Assistant Profile Integration (src/profiles/assistant)', () => {
    it('loads coordinator persona and instructions from src/profiles/assistant/agents/coordinator.md', () => {
      const coordinatorText = getAssistantProfileContext();
      expect(coordinatorText).toContain('coordinator of a personal assistant');
      expect(coordinatorText).toContain('owner');
      expect(coordinatorText).toContain('researcher');
      expect(coordinatorText).toContain('communications');
    });

    it('records preferences dynamically into note store with PREFERENCE_TAG', () => {
      const noteStore = getNoteStore();
      const uniquePref = `I prefer concise bullet point summaries at ${Date.now()}`;

      const detected = sensoryResponder.recordPreferenceIfDetected(uniquePref);
      expect(detected).toBe(true);

      const prefs = noteStore.list({ tag: PREFERENCE_TAG });
      const match = prefs.find(p => p.body.includes(uniquePref));
      expect(match).toBeDefined();
      expect(match?.tags).toContain(PREFERENCE_TAG);
      expect(match?.tags).toContain('sensory-chat');
    });

    it('generates a deterministic reply introducing itself as the personal assistant', async () => {
      const reply = await sensoryResponder.generateReply({
        channel: 'web',
        text: 'Hello assistant',
        senderName: 'Owner',
      });

      expect(reply).toContain('personal assistant');
      expect(reply).toMatch(/research|draft|schedule|coordinate/i);
    });

    it('defaults targetApp to "assistant" across ChannelGateway when no defaultApp is specified', async () => {
      const testAdapter = new WebAdapter({ timeoutMs: 5000 });
      const defaultGateway = new ChannelGateway({
        adapters: [testAdapter],
        board: mockBoard,
        launcher: mockLauncher,
      });
      await defaultGateway.start();

      expect(defaultGateway.defaultApp).toBe('assistant');

      // Test /task creates task under 'assistant' profile
      await testAdapter.dispatch('/task Review quarterly agenda', 'owner');
      expect(mockBoard.create).toHaveBeenCalledWith('assistant', expect.objectContaining({
        title: 'Review quarterly agenda',
      }));
      await defaultGateway.stop();
    });

    it('synthesizes assistant tasks with appropriate assistant agent roles (researcher, communications, coordinator)', async () => {
      // 1. Research task history
      const researchHistory: slmDispatcher.ConversationTurn[] = [
        { role: 'user', content: 'Can you look up competitor pricing models and research market benchmarks?' }
      ];
      const researchTask = await slmDispatcher.synthesizeTaskFromHistory(researchHistory, 'Turn this into a task');
      expect(researchTask.assignee).toBe('researcher');

      // 2. Communications task history
      const commsHistory: slmDispatcher.ConversationTurn[] = [
        { role: 'user', content: 'Draft an email update to the board and schedule the check-in call for Friday.' }
      ];
      const commsTask = await slmDispatcher.synthesizeTaskFromHistory(commsHistory, 'Turn this into a task');
      expect(commsTask.assignee).toBe('communications');

      // 3. Coordination / general assistant task history
      const coordHistory: slmDispatcher.ConversationTurn[] = [
        { role: 'user', content: 'Help me plan the weekly goals and organize our upcoming initiatives.' }
      ];
      const coordTask = await slmDispatcher.synthesizeTaskFromHistory(coordHistory, 'Turn this into a task');
      expect(coordTask.assignee).toBe('coordinator');
    });

    it('fast-paths conversational status queries (e.g. "what is currently processing?") directly to status command', async () => {
      const { parseIntent } = await import('../src/core/channels/normalizer.js');
      const queries = [
        'what is currently processing?',
        'what is currently processing',
        'what are you doing?',
        "what's currently running?",
        'which task is currently processing?',
        'what is your current status?',
      ];

      for (const q of queries) {
        const intent = parseIntent({
          channel: 'web',
          threadId: 'test-thread',
          userId: 'user-1',
          text: q,
          kind: 'text',
          raw: {},
          timestamp: Date.now(),
        });
        expect(intent.action.kind).toBe('command');
        if (intent.action.kind === 'command') {
          expect(intent.action.command).toBe('status');
        }
      }
    });

    it('unifies getVitals().currentFocus with autonomic routines when Kanban board is idle', () => {
      const entity = getEntity();
      const vitalsBefore = entity.getVitals();

      // Simulate an active autonomic routine (e.g. orient)
      (entity as any).routines.orient.status = 'running';
      try {
        const vitalsDuring = entity.getVitals();
        expect(vitalsDuring.currentFocus).toBeDefined();
        expect(vitalsDuring.currentFocus?.title).toBe('Autonomic Workspace Orientation');
        expect(vitalsDuring.currentFocus?.taskId).toBe('routine-orient');
      } finally {
        (entity as any).routines.orient.status = 'idle';
      }
    });

    it('sensoryResponder fallback template accurately reports active or idle processing instead of welcome greeting', async () => {
      const entity = getEntity();

      // 1. When idle: asking what is processing reports idle status, not the welcome greeting
      const idleReply = await sensoryResponder.generateReply({
        channel: 'web',
        text: 'what is currently processing?',
        senderName: 'Owner',
      });
      expect(idleReply).not.toContain("Hello! I am your personal assistant. I'm active and ready to help you research");
      expect(idleReply).toMatch(/no active tasks or routines processing/i);

      // 2. When active autonomic routine is running: reports what is processing
      (entity as any).routines.orient.status = 'running';
      try {
        const runningReply = await sensoryResponder.generateReply({
          channel: 'web',
          text: 'what is currently processing?',
          senderName: 'Owner',
        });
        expect(runningReply).toContain('Autonomic Workspace Orientation');
        expect(runningReply).toMatch(/currently processing/i);
      } finally {
        (entity as any).routines.orient.status = 'idle';
      }
    });

    it('sensoryResponder accurately summarizes a specific task by TASK- ID', async () => {
      // Mock board service with a task
      const { useBoardService } = await import('../src/core/board/service.js');
      const fakeBoard = {
        get: (id: string) => {
          if (id === 'TASK-MUUG24PHD06E') {
            return {
              id: 'TASK-MUUG24PHD06E',
              title: 'Act as a Principal DevSecOps Engineer and perform a zero-trust audit',
              status: 'done',
              note: 'Security audit completed successfully with remediation plan',
              result: {
                summary: 'Identified 3 vulnerabilities in API authentication and configured security barriers',
                qualityGate: { passed: true, remediationSummary: 'All checks passed' },
                mutatedFiles: ['src/core/auth.ts', 'src/core/session.ts'],
              },
              artifactIds: ['art-sec-01', 'art-sec-02'],
              totalTokens: 12500,
              costUsd: 0.045,
            };
          }
          throw new Error('Not found');
        },
        snapshot: () => ({ tasks: [] }),
      };
      useBoardService(fakeBoard as any);
      // No frontier key: a developer's real one (from .env) would send the question to the live model instead of the deterministic summary
      for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY']) vi.stubEnv(key, '');

      try {
        const reply = await sensoryResponder.generateReply({
          channel: 'web',
          text: 'summarize what task TASK-MUUG24PHD06E have done',
          senderName: 'Owner',
        });

        expect(reply).not.toContain('Message received: "summarize what task TASK-MUUG24PHD06E have done"');
        expect(reply).toContain('TASK-MUUG24PHD06E');
        expect(reply).toContain('Act as a Principal DevSecOps Engineer');
        expect(reply).toContain('DONE');
        expect(reply).toContain('Identified 3 vulnerabilities');
        expect(reply).toContain('src/core/auth.ts');
      } finally {
        vi.unstubAllEnvs();
        useBoardService(undefined);
      }
    });
  });
});

