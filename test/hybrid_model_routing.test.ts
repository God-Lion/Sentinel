import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { escalateToFrontierTool, EscalationRequestedError } from '../src/core/tools/escalation.js';
import {
  evaluateModelTier,
  resolveFrontierProvider,
  setCpuLoadForTesting,
  resetCpuMonitorForTesting,
  setExplorationRollForTesting,
  type RoutingDecision,
} from '../src/core/pipelines/router.js';
import { resolveProvider, resolveModel } from '../src/core/config/env.js';
import { HybridModelOrchestrator } from '../src/core/config/model_router.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';

describe('Hybrid Model Routing & Circuit-Breaker', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv, GEMINI_API_KEY: 'test-gemini-key' };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('Tier 1: Metacognitive Escalation Tool', () => {
    it('defines escalate_to_frontier tool with schema and execution', async () => {
      expect(escalateToFrontierTool.name).toBe('escalate_to_frontier');
      expect(escalateToFrontierTool.description).toContain('Call this IMMEDIATELY');

      // Executing the tool throws EscalationRequestedError
      expect(() => {
        (escalateToFrontierTool as any).execute({
          reason: 'Deep DevSecOps synthesis exceeds parameter capacity',
          complexityScore: 8,
        });
      }).toThrowError(EscalationRequestedError);

      try {
        (escalateToFrontierTool as any).execute({
          reason: 'Deep DevSecOps synthesis exceeds parameter capacity',
          complexityScore: 8,
        });
      } catch (err: any) {
        expect(err).toBeInstanceOf(EscalationRequestedError);
        expect(err.name).toBe('EscalationRequestedError');
        expect(err.reason).toBe('Deep DevSecOps synthesis exceeds parameter capacity');
        expect(err.complexityScore).toBe(8);
      }
    });
  });

  describe('Tier 2: Deterministic Pre-Flight Gate', () => {
    it('escalates payload volume exceeding 3500 chars to frontier', () => {
      const longText = 'x'.repeat(3600);
      const decision = evaluateModelTier({
        title: 'Analyze large context',
        description: longText,
      });

      expect(decision.tier).toBe('frontier');
      expect(decision.provider).toBe('gemini');
      expect(decision.reason).toContain('exceeds local SLM KV-cache threshold');
    });

    it('escalates frontier archetypes automatically', () => {
      const archetypes = [
        'SECURITY_AUDIT',
        'STRATEGIC',
        'C4_ARCHITECTURE',
        'REFLECT_PROMPT',
        'ENGINEERING_FEATURE',
      ];

      for (const archetype of archetypes) {
        const decision = evaluateModelTier({
          archetype,
          title: 'Routine check',
          description: 'Standard prompt without special keywords',
        });
        expect(decision.tier).toBe('frontier');
        expect(decision.provider).toBe('gemini');
        expect(decision.reason).toContain(`Task archetype '${archetype}' requires frontier`);
      }
    });

    it('escalates when principal/architect/security keywords are present', () => {
      const decision = evaluateModelTier({
        title: 'Act as a Principal DevSecOps Engineer and Lead Backend Architect performing an audit',
        description: 'Check vulnerability in core-auth AST',
      });

      expect(decision.tier).toBe('frontier');
      expect(decision.provider).toBe('gemini');
      expect(decision.reason).toContain('Role or directives require principal-level architecture');
    });

    it('keeps routine, low-complexity tasks on local SLM', () => {
      const decision = evaluateModelTier({
        archetype: 'ROUTINE_TASK',
        title: 'Fix typo in comment',
        description: 'Change recieve to receive in file',
      });

      expect(decision.tier).toBe('local');
      expect(decision.provider).toBe('local');
      expect(decision.reason).toContain('Routine triage, classification, or read-only inquiry');
    });

    it('dynamically resolves frontier provider based on configured API keys', () => {
      // Both keys present -> defaults to gemini
      process.env.GEMINI_API_KEY = 'gemini-key';
      process.env.DEEPSEEK_API_KEY = 'deepseek-key';
      expect(resolveFrontierProvider()).toBe('gemini');

      // Only DeepSeek key present -> routes to deepseek
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      expect(resolveFrontierProvider()).toBe('deepseek');

      const decision = evaluateModelTier({
        archetype: 'SECURITY_AUDIT',
        title: 'Security check',
        description: 'Audit keys',
      });
      expect(decision.tier).toBe('frontier');
      expect(decision.provider).toBe('deepseek');

      // Neither key present -> defaults to gemini
      delete process.env.DEEPSEEK_API_KEY;
      expect(resolveFrontierProvider()).toBe('gemini');
    });
  });

  describe('Tier 3: Adaptive Fallback Model Wrapper & Orchestrator', () => {
    it('runs directly on frontier provider without watchdog when default is gemini', async () => {
      process.env.LLM_PROVIDER = 'gemini';
      const orchestrator = new HybridModelOrchestrator();
      const mockAgent = {
        run: vi.fn().mockResolvedValue('frontier answer'),
      };

      const result = await orchestrator.executeTurn(mockAgent, 'hello');
      expect(result).toBe('frontier answer');
      expect(mockAgent.run).toHaveBeenCalledWith('hello');
    });

    it('falls back to frontier immediately when local model throws EscalationRequestedError', async () => {
      process.env.LLM_PROVIDER = 'local';
      process.env.GEMINI_MODEL = 'gemini-3.8-flash';
      const orchestrator = new HybridModelOrchestrator();

      const mockAgent: any = {
        model: 'local-model',
        library: {
          resolveFrontierModel: vi.fn((m) => m),
        },
        run: vi.fn()
          .mockRejectedValueOnce(new EscalationRequestedError('Task exceeds 2B capacity', 9))
          .mockResolvedValueOnce('frontier answer after escalation'),
      };

      const result = await orchestrator.executeTurn(mockAgent, 'complex task');
      expect(result).toBe('frontier answer after escalation');
      expect(mockAgent.model).toBe('gemini-3.8-flash');
      expect(mockAgent.library.resolveFrontierModel).toHaveBeenCalledWith('gemini-3.8-flash');
    });

    it('falls back to frontier when local SLM times out', async () => {
      process.env.LLM_PROVIDER = 'local';
      process.env.PRIMARY_SLM_TIMEOUT_MS = '100'; // Tight 100ms timeout for test
      process.env.GEMINI_MODEL = 'gemini-3.8-flash';
      const orchestrator = new HybridModelOrchestrator();

      const mockAgent: any = {
        model: 'local-model',
        library: {
          resolveFrontierModel: vi.fn((m) => m),
        },
        run: vi.fn().mockImplementation((input) => {
          if (mockAgent.model === 'local-model') {
            // Simulate stalling SLM
            return new Promise((resolve) => setTimeout(() => resolve('stalled'), 500));
          }
          return Promise.resolve('frontier fallback response');
        }),
      };

      const result = await orchestrator.executeTurn(mockAgent, 'prompt');
      expect(result).toBe('frontier fallback response');
      expect(mockAgent.model).toBe('gemini-3.8-flash');
    });
  });

  describe('Tier 4: Granular Role Overrides & Normalization', () => {
    it('normalizes role names and resolves per-agent overrides', () => {
      process.env.LLM_PROVIDER = 'local';
      process.env.LLM_PROVIDER_COORDINATOR = 'gemini';
      process.env.LLM_PROVIDER_SYSTEM_ARCHITECT = 'gemini';
      process.env.LLM_PROVIDER_SELF_CRITIC = 'gemini';

      // Normalized matching
      expect(resolveProvider('CoordinatorAgent')).toBe('gemini');
      expect(resolveProvider('coordinator')).toBe('gemini');
      expect(resolveProvider('SystemArchitectAgent')).toBe('gemini');
      expect(resolveProvider('system-architect')).toBe('gemini');
      expect(resolveProvider('SelfCriticAgent')).toBe('gemini');
      expect(resolveProvider('self-critic')).toBe('gemini');

      // Unoverridden role stays local
      expect(resolveProvider('SoftwareEngineerAgent')).toBe('local');
    });

    it('resolves CodeReviewer, LeadArchitect, and CISO overrides correctly', () => {
      process.env.LLM_PROVIDER = 'local';
      process.env.LLM_PROVIDER_CODE_REVIEWER = 'gemini';
      process.env.LLM_PROVIDER_LEAD_ARCHITECT = 'gemini';
      process.env.LLM_PROVIDER_CISO = 'gemini';

      expect(resolveProvider('CodeReviewerAgent')).toBe('gemini');
      expect(resolveProvider('code-reviewer')).toBe('gemini');
      expect(resolveProvider('LeadArchitectAgent')).toBe('gemini');
      expect(resolveProvider('lead-architect')).toBe('gemini');
      expect(resolveProvider('CISO')).toBe('gemini');
      expect(resolveProvider('ciso')).toBe('gemini');
    });

    it('applies LLM_PROVIDER_OVERRIDE for the entire run scope', () => {
      process.env.LLM_PROVIDER = 'local';
      process.env.LLM_PROVIDER_OVERRIDE = 'gemini';

      expect(resolveProvider('SoftwareEngineerAgent')).toBe('gemini');
      expect(resolveProvider()).toBe('gemini');
    });

    it('keeps TaskPlanner on local when LLM_PROVIDER=local and no frontier keys are set', () => {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.LLM_PROVIDER_TASK_PLANNER;
      process.env.LLM_PROVIDER = 'local';

      expect(resolveProvider('TaskPlanner')).toBe('local');

      process.env.LLM_PROVIDER_TASK_PLANNER = 'gemini';
      expect(resolveProvider('TaskPlanner')).toBe('gemini');
    });
  });

  describe('Pre-Flight Heuristic Routing & Zero-Token Decision', () => {
    it('escalates ARCHITECTURE_SPEC and FINANCIAL_AUDIT archetypes to gemini', () => {
      const decisionArch = evaluateModelTier({
        archetype: 'ARCHITECTURE_SPEC',
        title: 'System architecture review',
        description: 'Review interface boundaries',
      });
      expect(decisionArch.tier).toBe('frontier');
      expect(decisionArch.provider).toBe('gemini');

      const decisionFin = evaluateModelTier({
        archetype: 'FINANCIAL_AUDIT',
        title: 'Reconcile ledgers',
        description: 'Verify quarterly balance statements',
      });
      expect(decisionFin.tier).toBe('frontier');
      expect(decisionFin.provider).toBe('gemini');
    });

    it('escalates the read-only codebase inquiry (the entity\'s ideation analyst) to frontier', () => {
      const decision = evaluateModelTier({
        archetype: 'READ_ONLY_INQUIRY',
        title: 'Autonomic Proactive Ideation',
        description: 'Propose the next tasks.',
      });
      expect(decision.tier).toBe('frontier');
      expect(decision.reason).toContain('READ_ONLY_INQUIRY');
    });

    it('escalates all specified heavy keywords to frontier', () => {
      const keywords = [
        'principal devsecops',
        'backend architect',
        'zero-trust',
        'c4 model',
        'ast blast radius',
        'cryptographic',
        'pci-dss',
        'soc2',
      ];

      for (const kw of keywords) {
        const decision = evaluateModelTier({
          title: `Perform ${kw} verification`,
          description: `Validate compliance and controls for ${kw}`,
        });
        expect(decision.tier).toBe('frontier');
        expect(decision.provider).toBe('gemini');
      }
    });

    it('escalates prompt text exceeding the local SLM token ceiling', () => {
      const longText = 'a'.repeat(3200); // ~800 tokens, over the 700-token ceiling
      const decision = evaluateModelTier({
        title: 'Long prompt',
        description: longText,
      });
      expect(decision.tier).toBe('frontier');
      expect(decision.provider).toBe('gemini');
    });
  });

  describe('Tier 2: CPU-load anti-bottleneck gate', () => {
    afterEach(() => {
      resetCpuMonitorForTesting();
    });

    it('leaves a background task on local capacity when CPU load is below threshold', () => {
      setCpuLoadForTesting(0.5);
      const decision = evaluateModelTier({
        title: 'Routine triage',
        description: 'Classify incoming tickets',
        background: true,
      });
      expect(decision.tier).toBe('local');
    });

    it('defers a background task off local capacity when CPU load is at or above threshold', () => {
      setCpuLoadForTesting(0.9);
      const decision = evaluateModelTier({
        title: 'Routine triage',
        description: 'Classify incoming tickets',
        background: true,
      });
      expect(decision.tier).toBe('frontier');
      expect(decision.provider).toBe('gemini');
      expect(decision.reason).toContain('CPU busy');
    });

    it('never gates an interactive (non-background) task on CPU load', () => {
      setCpuLoadForTesting(0.99);
      const decision = evaluateModelTier({
        title: 'Routine triage',
        description: 'Classify incoming tickets',
      });
      expect(decision.tier).toBe('local');
    });

    it('respects ROUTER_CPU_LOAD_THRESHOLD overrides', () => {
      process.env.ROUTER_CPU_LOAD_THRESHOLD = '0.4';
      setCpuLoadForTesting(0.5);
      const decision = evaluateModelTier({
        title: 'Routine triage',
        description: 'Classify incoming tickets',
        background: true,
      });
      expect(decision.tier).toBe('frontier');
    });
  });

  describe('Tier 2: Learning from run history', () => {
    const ARCHETYPE = 'DOMAIN_EXPLORATION';

    beforeEach(() => {
      useImprovementStore(new ImprovementStore());
      // 1 is always >= any configured exploration rate, so these tests exercise the real escalation path
      // deterministically; the dedicated exploration tests below override this explicitly.
      setExplorationRollForTesting(1);
    });

    afterEach(() => {
      setExplorationRollForTesting(null);
    });

    it('escalates to frontier once local has failed enough recent runs of an archetype', () => {
      const store = new ImprovementStore();
      useImprovementStore(store);
      for (let i = 0; i < 5; i++) {
        store.recordRun({
          initiativeId: `init-${i}`,
          profile: 'godlion',
          workspace: '/repo',
          archetype: ARCHETYPE,
          activeAgents: [],
          status: 'FAILED_EXECUTION',
          durationMs: 1000,
          usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 500, calls: 1 } } },
        });
      }
      const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
      expect(decision.tier).toBe('frontier');
      expect(decision.reason).toContain(ARCHETYPE);
    });

    it('stays local when the archetype has mostly succeeded locally', () => {
      const store = new ImprovementStore();
      useImprovementStore(store);
      for (let i = 0; i < 5; i++) {
        store.recordRun({
          initiativeId: `init-${i}`,
          profile: 'godlion',
          workspace: '/repo',
          archetype: ARCHETYPE,
          activeAgents: [],
          status: 'EXECUTED_SUCCESSFULLY',
          durationMs: 1000,
          usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 500, calls: 1 } } },
        });
      }
      const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
      expect(decision.tier).toBe('local');
    });

    it('does not escalate on too few samples even if all of them failed', () => {
      const store = new ImprovementStore();
      useImprovementStore(store);
      for (let i = 0; i < 3; i++) {
        store.recordRun({
          initiativeId: `init-${i}`,
          profile: 'godlion',
          workspace: '/repo',
          archetype: ARCHETYPE,
          activeAgents: [],
          status: 'FAILED_EXECUTION',
          durationMs: 1000,
          usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 500, calls: 1 } } },
        });
      }
      const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
      expect(decision.tier).toBe('local');
    });

    it('a run already in FRONTIER_ARCHETYPES is unaffected by (lack of) local history', () => {
      const decision = evaluateModelTier({ archetype: 'SECURITY_AUDIT', title: 'Audit', description: 'x' });
      expect(decision.tier).toBe('frontier');
      expect(decision.reason).not.toContain('escalating on the evidence');
    });

    it('ROUTER_LEARNING_ENABLED=0 disables the check even with damning history', () => {
      process.env.ROUTER_LEARNING_ENABLED = '0';
      const store = new ImprovementStore();
      useImprovementStore(store);
      for (let i = 0; i < 5; i++) {
        store.recordRun({
          initiativeId: `init-${i}`,
          profile: 'godlion',
          workspace: '/repo',
          archetype: ARCHETYPE,
          activeAgents: [],
          status: 'FAILED_EXECUTION',
          durationMs: 1000,
          usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 500, calls: 1 } } },
        });
      }
      const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
      expect(decision.tier).toBe('local');
    });

    it('excludes a run that escalated to a frontier provider from the local-tier sample', () => {
      const store = new ImprovementStore();
      useImprovementStore(store);
      for (let i = 0; i < 5; i++) {
        store.recordRun({
          initiativeId: `init-${i}`,
          profile: 'godlion',
          workspace: '/repo',
          archetype: ARCHETYPE,
          activeAgents: [],
          status: 'FAILED_EXECUTION',
          durationMs: 1000,
          usage: { pricedUsd: 0, byProvider: { gemini: { totalTokens: 500, calls: 1 } } },
        });
      }
      const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
      expect(decision.tier).toBe('local');
    });

    describe('exploration', () => {
      const seedFailingHistory = () => {
        const store = new ImprovementStore();
        useImprovementStore(store);
        for (let i = 0; i < 5; i++) {
          store.recordRun({
            initiativeId: `init-${i}`,
            profile: 'godlion',
            workspace: '/repo',
            archetype: ARCHETYPE,
            activeAgents: [],
            status: 'FAILED_EXECUTION',
            durationMs: 1000,
            totalTokens: 500,
            usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 500, calls: 1 } } },
          });
        }
      };

      it('stays local on an exploration pass despite damning history', () => {
        seedFailingHistory();
        setExplorationRollForTesting(0);
        const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
        expect(decision.tier).toBe('local');
        expect(decision.reason).toContain('Exploration pass');
      });

      it('still escalates when the roll lands at or above the exploration rate', () => {
        seedFailingHistory();
        setExplorationRollForTesting(0.5); // default rate is 0.1, so 0.5 is never an exploration pass
        const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
        expect(decision.tier).toBe('frontier');
        expect(decision.reason).toContain('escalating on the evidence');
      });

      it('ROUTER_LEARNING_EXPLORATION_RATE=0 never explores, even at a roll of exactly 0', () => {
        process.env.ROUTER_LEARNING_EXPLORATION_RATE = '0';
        seedFailingHistory();
        setExplorationRollForTesting(0);
        const decision = evaluateModelTier({ archetype: ARCHETYPE, title: 'Explore the domain', description: 'x' });
        expect(decision.tier).toBe('frontier');
      });
    });
  });

  describe('Fail-Fast Timeout & Reactive Turn Timeout', () => {
    it('clamps local turn timeout to 20s and allows 180s for frontier', async () => {
      const { turnTimeoutMs } = await import('../src/core/server/agent_runner.js');
      process.env.LLM_PROVIDER = 'local';
      delete process.env.PRIMARY_SLM_TIMEOUT_MS;
      delete process.env.PIPELINE_AGENT_TIMEOUT_MS;

      const localAgent = { name: 'TriageAgent', model: 'local' };
      expect(turnTimeoutMs(localAgent as any)).toBe(20_000);

      process.env.LLM_PROVIDER_SYSTEM_ARCHITECT = 'gemini';
      const frontierAgent = { name: 'SystemArchitectAgent', model: 'gemini' };
      expect(turnTimeoutMs(frontierAgent as any)).toBe(180_000);
    });

    it('judges a turn re-routed to a frontier provider by that provider, not by the role that resolves to local', async () => {
      const { turnTimeoutMs } = await import('../src/core/server/agent_runner.js');
      process.env.LLM_PROVIDER = 'local';
      delete process.env.PRIMARY_SLM_TIMEOUT_MS;
      delete process.env.PIPELINE_AGENT_TIMEOUT_MS;

      // TriageAgent resolves to local, so its own budget is the 20s fast-fail; once the turn fell back to Gemini it gets the frontier budget
      const triage = { name: 'TriageAgent' };
      expect(turnTimeoutMs(triage as any)).toBe(20_000);
      expect(turnTimeoutMs(triage as any, process.env, 'gemini')).toBe(180_000);
      expect(turnTimeoutMs(triage as any, process.env, 'local')).toBe(20_000);
    });
  });

  describe('Chat Gateway Grounding & Agent Listing Tool', () => {
    it('executes board_list_agents tool and grounds queries asking to list agents', async () => {
      const { boardListAgentsTool } = await import('../src/core/board/tools.js');
      const { sensoryResponder } = await import('../src/core/channels/sensory_responder.js');

      expect(boardListAgentsTool.name).toBe('board_list_agents');
      const reply = await sensoryResponder.generateReply({
        channel: 'web',
        senderName: 'User',
        text: 'can you list all agents you can call',
      });

      expect(reply).toContain('Active team agents:');
      expect(reply).toContain('Triage');
      expect(reply).toContain('System Architect');
      expect(reply).toContain('Software Engineer');
      expect(reply).toContain('Code Reviewer');
    });
  });
});
