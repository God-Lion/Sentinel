import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import {
  ThreadManager,
  DelegationManager,
  setSharedDelegationManager,
  RoutineExecutor,
  createPeerDelegateTool,
  createPeerAskTool,
  createPeerShareFindingTool,
  type ThreadedRoutine,
} from '../src/core/delegation/index.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';

describe('Phase 4: Peer Delegation & Threaded Multi-Agent Routines', () => {
  describe('ThreadManager', () => {
    it('creates and retrieves a multi-agent conversation thread', () => {
      const manager = new ThreadManager();
      const thread = manager.createThread({
        title: 'Security Vulnerability Triage',
        participants: ['ciso', 'lead-architect'],
        initialContext: { cve: 'CVE-2026-9999', severity: 'HIGH' },
      });

      expect(thread.threadId).toMatch(/^th_/);
      expect(thread.title).toBe('Security Vulnerability Triage');
      expect(thread.participants).toEqual(['ciso', 'lead-architect']);
      expect(thread.status).toBe('active');
      expect(thread.context.cve).toBe('CVE-2026-9999');

      const retrieved = manager.getThread(thread.threadId);
      expect(retrieved).toBeDefined();
      expect(retrieved?.threadId).toBe(thread.threadId);
    });

    it('posts messages and auto-registers new participants', () => {
      const manager = new ThreadManager();
      const thread = manager.createThread({
        participants: ['ciso'],
      });

      const msg1 = manager.postMessage(thread.threadId, {
        sender: 'ciso',
        kind: 'request',
        content: 'Please evaluate potential zero-day impact.',
      });

      expect(msg1.id).toMatch(/^msg_/);
      expect(msg1.sender).toBe('ciso');
      expect(msg1.kind).toBe('request');
      expect(msg1.content).toContain('zero-day');

      // Now a new agent posts a message
      const msg2 = manager.postMessage(thread.threadId, {
        sender: 'compliance-auditor',
        kind: 'finding',
        content: 'No PCI-DSS data is exposed.',
        payload: { compliant: true },
      });

      expect(msg2.sender).toBe('compliance-auditor');
      // Participant was added
      expect(thread.participants).toContain('compliance-auditor');
      expect(thread.messages).toHaveLength(2);
    });

    it('updates and merges shared thread context', () => {
      const manager = new ThreadManager();
      const thread = manager.createThread({
        participants: ['analyst'],
        initialContext: { initialScore: 10 },
      });

      manager.updateContext(thread.threadId, { riskLevel: 'LOW', revisedScore: 5 });
      expect(thread.context).toEqual({
        initialScore: 10,
        riskLevel: 'LOW',
        revisedScore: 5,
      });
    });

    it('lists threads with status and participant filters', () => {
      const manager = new ThreadManager();
      const t1 = manager.createThread({
        title: 'Thread 1',
        participants: ['agent-alpha', 'agent-beta'],
      });
      const t2 = manager.createThread({
        title: 'Thread 2',
        participants: ['agent-gamma'],
      });

      manager.resolveThread(t2.threadId);

      const activeThreads = manager.listThreads({ status: 'active' });
      expect(activeThreads).toHaveLength(1);
      expect(activeThreads[0].threadId).toBe(t1.threadId);

      const betaThreads = manager.listThreads({ participant: 'AGENT-BETA' });
      expect(betaThreads).toHaveLength(1);
      expect(betaThreads[0].threadId).toBe(t1.threadId);

      const gammaThreads = manager.listThreads({ participant: 'agent-gamma' });
      expect(gammaThreads).toHaveLength(1);
      expect(gammaThreads[0].threadId).toBe(t2.threadId);
    });

    it('resolves a thread and disallows posting thereafter', () => {
      const manager = new ThreadManager();
      const thread = manager.createThread({ participants: ['agent-1'] });

      manager.resolveThread(thread.threadId, 'Task completed successfully');
      expect(thread.status).toBe('resolved');
      expect(thread.messages.at(-1)?.content).toContain('Thread resolved: Task completed successfully');

      expect(() => {
        manager.postMessage(thread.threadId, {
          sender: 'agent-1',
          kind: 'request',
          content: 'Late message',
        });
      }).toThrow(/Cannot post message to resolved thread/);
    });

    it('escalates a thread to human reviewer', () => {
      const manager = new ThreadManager();
      const thread = manager.createThread({ participants: ['agent-1'] });

      manager.escalateToHuman(thread.threadId, 'Requires budget authorization');
      expect(thread.status).toBe('escalated');
      expect(thread.messages.at(-1)?.kind).toBe('escalation');
      expect(thread.messages.at(-1)?.content).toContain('Requires budget authorization');
    });
  });

  describe('DelegationManager: Zero-Trust Safety & Protocol', () => {
    it('successfully delegates a sub-task between agents', async () => {
      const threadManager = new ThreadManager();
      const thread = threadManager.createThread({ participants: ['lead', 'researcher'] });

      const delegationManager = new DelegationManager(
        {
          agentExecutor: async (agent, task, input) => ({
            processedBy: agent,
            taskEcho: task,
            receivedInput: input,
          }),
        },
        threadManager
      );

      const result = await delegationManager.delegateTask({
        fromAgent: 'lead',
        toAgent: 'researcher',
        task: 'Scrape product specs',
        input: { url: 'https://example.com/spec' },
        threadId: thread.threadId,
      });

      expect(result.success).toBe(true);
      expect(result.fromAgent).toBe('lead');
      expect(result.toAgent).toBe('researcher');
      expect((result.output as any).processedBy).toBe('researcher');
      expect((result.output as any).taskEcho).toBe('Scrape product specs');

      // Verify thread messages
      expect(thread.messages).toHaveLength(2);
      expect(thread.messages[0].kind).toBe('request');
      expect(thread.messages[1].kind).toBe('response');
    });

    it('prohibits self-delegation', async () => {
      const delegationManager = new DelegationManager();
      const result = await delegationManager.delegateTask({
        fromAgent: 'analyst',
        toAgent: 'analyst',
        task: 'Self reflection',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Self-delegation prohibited');
    });

    it('detects circular delegation chains and aborts', async () => {
      const delegationManager = new DelegationManager();

      // Simulate chain: agentA -> agentB -> agentC -> agentA
      const result = await delegationManager.delegateTask({
        fromAgent: 'agentC',
        toAgent: 'agentA',
        task: 'Cycle back',
        callStack: ['agentA', 'agentB', 'agentC'],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Circular delegation detected');
      expect(result.error).toContain('agenta -> agentb -> agentc');
    });

    it('enforces maximum recursion depth limit', async () => {
      const delegationManager = new DelegationManager({ maxDepth: 2 });

      const result = await delegationManager.delegateTask({
        fromAgent: 'agentC',
        toAgent: 'agentD',
        task: 'Deep cascade',
        depth: 3, // exceeds maxDepth of 2
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('recursion depth limit exceeded');
    });

    it('handles delegation timeout', async () => {
      const delegationManager = new DelegationManager({
        defaultTimeoutMs: 50,
        agentExecutor: async () => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return 'done';
        },
      });

      const result = await delegationManager.delegateTask({
        fromAgent: 'lead',
        toAgent: 'slow-worker',
        task: 'Slow query',
        timeoutMs: 50,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
    });
  });

  describe('ADK FunctionTools Bridge', () => {
    it('creates and executes peer_delegate tool', async () => {
      const threadManager = new ThreadManager();
      const thread = threadManager.createThread({ participants: ['planner'] });
      const delegationManager = new DelegationManager(
        {
          agentExecutor: async (agent, task, input) => ({
            executedBy: agent,
            task,
            input,
            status: 'SUCCESS',
          }),
        },
        threadManager
      );

      const tool = createPeerDelegateTool('planner', delegationManager, thread.threadId);
      expect(tool.name).toBe('peer_delegate');

      const toolResult = (await tool.execute({
        toAgent: 'coder',
        task: 'Write unit tests',
        input: { module: 'auth' },
      })) as any;

      expect(toolResult.success).toBe(true);
      expect(toolResult.delegatedTo).toBe('coder');
      expect(toolResult.result.executedBy).toBe('coder');

      // Test delegation failure through tool (e.g. self-delegation)
      const failResult = (await tool.execute({
        toAgent: 'planner',
        task: 'Infinite loop',
      })) as any;

      expect(failResult.success).toBe(false);
      expect(failResult.error).toContain('Self-delegation prohibited');
    });

    it('creates and executes peer_ask tool', async () => {
      const threadManager = new ThreadManager();
      const thread = threadManager.createThread({ participants: ['agent-1', 'agent-2'] });

      const tool = createPeerAskTool('agent-1', threadManager, thread.threadId);
      expect(tool.name).toBe('peer_ask');

      const toolResult = (await tool.execute({
        question: 'What is the staging endpoint?',
        toAgent: 'agent-2',
      })) as any;

      expect(toolResult.success).toBe(true);
      expect(toolResult.recipient).toBe('agent-2');
      expect(thread.messages.at(-1)?.content).toBe('What is the staging endpoint?');
    });

    it('creates and executes peer_share_finding tool and updates context', async () => {
      const threadManager = new ThreadManager();
      const thread = threadManager.createThread({ participants: ['scanner'] });

      const tool = createPeerShareFindingTool('scanner', threadManager, thread.threadId);
      expect(tool.name).toBe('peer_share_finding');

      const toolResult = (await tool.execute({
        summary: 'Found 0 high-severity vulnerabilities',
        data: { highCount: 0, scannedPackages: 42 },
      })) as any;

      expect(toolResult.success).toBe(true);
      expect(toolResult.summary).toBe('Found 0 high-severity vulnerabilities');
      expect(thread.context.scannedPackages).toBe(42);
      expect(thread.context.highCount).toBe(0);
    });
  });

  describe('RoutineExecutor: Multi-Agent Threaded Routines', () => {
    it('executes a multi-agent routine with context template substitution', async () => {
      const threadManager = new ThreadManager();
      const delegationManager = new DelegationManager(
        {
          agentExecutor: async (agent, task) => {
            if (agent === 'data-collector') {
              return { rawRows: 1500, region: 'US-East' };
            }
            if (agent === 'data-sanitizer') {
              return { cleanedRows: 1490, dropped: 10 };
            }
            return { echo: task };
          },
        },
        threadManager
      );

      const routineExecutor = new RoutineExecutor(threadManager, delegationManager);

      const testRoutine: ThreadedRoutine = {
        id: 'data_pipeline_routine',
        name: 'ETL Pipeline Routine',
        description: 'Collects, cleans, and validates data across specialist agents',
        participants: ['data-collector', 'data-sanitizer'],
        steps: [
          {
            id: 'step_1',
            agent: 'data-collector',
            action: 'collect',
            promptTemplate: 'Collect data for target customer {{ customerId }}',
            outputKey: 'collectionResult',
          },
          {
            id: 'step_2',
            agent: 'data-sanitizer',
            action: 'sanitize',
            promptTemplate: 'Sanitize results: {{ collectionResult }}',
            outputKey: 'sanitizedResult',
          },
        ],
      };

      const result = await routineExecutor.executeRoutine(testRoutine, {
        customerId: 'CUST-8832',
      });

      expect(result.success).toBe(true);
      expect(result.routineId).toBe('data_pipeline_routine');
      expect(result.turnsExecuted).toBe(2);
      expect(result.finalContext.customerId).toBe('CUST-8832');
      expect((result.finalContext.collectionResult as any).rawRows).toBe(1500);
      expect((result.finalContext.sanitizedResult as any).cleanedRows).toBe(1490);

      // Verify thread status
      const thread = threadManager.getThread(result.threadId);
      expect(thread?.status).toBe('resolved');
    });

    it('gracefully handles routine failure and updates thread', async () => {
      const threadManager = new ThreadManager();
      const delegationManager = new DelegationManager(
        {
          agentExecutor: async () => {
            throw new Error('Database unreachable');
          },
        },
        threadManager
      );

      const routineExecutor = new RoutineExecutor(threadManager, delegationManager);

      const failingRoutine: ThreadedRoutine = {
        id: 'failing_routine',
        name: 'Faulty Routine',
        description: 'Will fail on step 1',
        participants: ['worker'],
        steps: [
          {
            id: 'step_fail',
            agent: 'worker',
            action: 'query',
            promptTemplate: 'Execute DB query',
          },
        ],
      };

      const result = await routineExecutor.executeRoutine(failingRoutine);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Database unreachable');
      const thread = threadManager.getThread(result.threadId);
      expect(thread?.messages.at(-1)?.kind).toBe('escalation');
    });
  });

  describe('Server HTTP REST Endpoints', () => {
    let server: http.Server;
    let baseUrl: string;

    beforeAll(async () => {
      setSharedDelegationManager(
        new DelegationManager({
          agentExecutor: async (agent, task, input) => ({
            executedBy: agent,
            task,
            input,
            status: 'SUCCESS',
          }),
        })
      );

      const mockService = new InitiativeService({
        workspaceRoot: process.cwd(),
      });

      server = createServer(mockService, {
        catalog: () => ({ agents: [], stages: [], gates: [] }),
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      setSharedDelegationManager(undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('requires x-pipeline-client header for delegation API', async () => {
      const res = await fetch(`${baseUrl}/api/delegation/threads`);
      expect(res.status).toBe(403);
    });

    it('creates, inspects, and lists threads via REST API', async () => {
      // 1. Create thread
      const createRes = await fetch(`${baseUrl}/api/delegation/threads`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          title: 'Cross-Agent Security Review',
          participants: ['secops', 'devops'],
          initialContext: { repo: 'agent-pipeline' },
        }),
      });

      expect(createRes.status).toBe(201);
      const thread = (await createRes.json()) as any;
      expect(thread.threadId).toBeDefined();
      expect(thread.participants).toEqual(['secops', 'devops']);

      // 2. Fetch thread detail
      const getRes = await fetch(`${baseUrl}/api/delegation/threads/${thread.threadId}`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(getRes.status).toBe(200);
      const fetched = (await getRes.json()) as any;
      expect(fetched.title).toBe('Cross-Agent Security Review');

      // 3. Post a message
      const postMsgRes = await fetch(`${baseUrl}/api/delegation/threads/${thread.threadId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          sender: 'secops',
          recipient: 'devops',
          kind: 'request',
          content: 'Can we enforce read-only container rootfs?',
        }),
      });

      expect(postMsgRes.status).toBe(201);
      const postedMsg = (await postMsgRes.json()) as any;
      expect(postedMsg.id).toBeDefined();
      expect(postedMsg.content).toContain('read-only container');

      // 4. List threads
      const listRes = await fetch(`${baseUrl}/api/delegation/threads?status=active`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as any;
      expect(listData.threads.length).toBeGreaterThanOrEqual(1);

      // 5. Escalate thread
      const escalateRes = await fetch(`${baseUrl}/api/delegation/threads/${thread.threadId}/escalate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ reason: 'Production infrastructure modification' }),
      });
      expect(escalateRes.status).toBe(200);
      const escalated = (await escalateRes.json()) as any;
      expect(escalated.status).toBe('escalated');

      // 6. Resolve thread
      const resolveRes = await fetch(`${baseUrl}/api/delegation/threads/${thread.threadId}/resolve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ summary: 'Signed off by Co-CEO' }),
      });
      expect(resolveRes.status).toBe(200);
      const resolved = (await resolveRes.json()) as any;
      expect(resolved.status).toBe('resolved');
    });

    it('delegates tasks via POST /api/delegation/delegate', async () => {
      const res = await fetch(`${baseUrl}/api/delegation/delegate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          fromAgent: 'orchestrator',
          toAgent: 'qa-specialist',
          task: 'Execute regression suite',
          input: { suite: 'e2e' },
        }),
      });

      expect(res.status).toBe(200);
      const result = (await res.json()) as any;
      expect(result.success).toBe(true);
      expect(result.toAgent).toBe('qa-specialist');
    });

    it('rejects circular/self delegation with 400', async () => {
      const res = await fetch(`${baseUrl}/api/delegation/delegate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          fromAgent: 'same-agent',
          toAgent: 'same-agent',
          task: 'Circular self delegation',
        }),
      });

      expect(res.status).toBe(400);
      const result = (await res.json()) as any;
      expect(result.success).toBe(false);
      expect(result.error).toContain('Self-delegation prohibited');
    });

    it('executes a routine via POST /api/delegation/routines/execute', async () => {
      const routine: ThreadedRoutine = {
        id: 'api_test_routine',
        name: 'API Routine Test',
        description: 'Test routine over HTTP',
        participants: ['worker-1'],
        steps: [
          {
            id: 's1',
            agent: 'worker-1',
            action: 'ping',
            promptTemplate: 'Ping status for {{ target }}',
            outputKey: 'pingOutput',
          },
        ],
      };

      const res = await fetch(`${baseUrl}/api/delegation/routines/execute`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          routine,
          initialContext: { target: 'database' },
        }),
      });

      expect(res.status).toBe(200);
      const result = (await res.json()) as any;
      expect(result.success).toBe(true);
      expect(result.finalContext.target).toBe('database');
      expect(result.finalContext.pingOutput).toBeDefined();
    });
  });
});
