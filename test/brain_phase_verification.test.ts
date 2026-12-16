import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  dispatchPrompt,
  resetSlmDispatcherForTesting,
  getInFlightPrimaryCallsForTesting,
  withPrimarySlmBusy,
  isPrimarySlmBusy,
} from '../src/core/channels/slm_dispatcher.js';
import {
  classifyOperationalDomain,
  classifyByRules,
} from '../src/core/channels/intent_classifier.js';
import { calculateEntropyScore } from '../src/core/config/bascule.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { decideTier, frontierAvailable, frontierProvider } from '../src/core/cognition/index.js';
import { GraphifyClient } from '../src/core/tools/graphify/client.js';

describe('Brain Optimization Phase Verification Tests', () => {
  describe('B1: SLM Dispatcher Concurrency & Semaphore', () => {
    beforeEach(() => {
      resetSlmDispatcherForTesting?.();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      resetSlmDispatcherForTesting?.();
    });

    it('routes second concurrent request directly to secondary SLM while primary is in-flight', async () => {
      // Mock global fetch to simulate primary and secondary endpoints
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
        const urlStr = String(url);
        console.log('FETCH CALLED:', urlStr, init?.method);
        if (urlStr.includes('1234')) {
          // Primary SLM: simulate slow 150ms generation
          await new Promise((r) => setTimeout(r, 100));
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Primary response' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (urlStr.includes('11434')) {
          if (urlStr.endsWith('/models')) {
            return new Response(
              JSON.stringify({ data: [{ id: 'llama_3.2_1b_intruct_tool_calling_v2' }] }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          // Secondary SLM: fast response
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Secondary response' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        console.log('UNMATCHED URL:', urlStr);
        return new Response('Not found', { status: 404 });
      });

      // Launch first turn on primary
      const p1 = dispatchPrompt([{ role: 'user', content: 'Turn 1' }]);
      // Wait 10ms so p1 is in flight
      await new Promise((r) => setTimeout(r, 10));

      // Second turn should detect primary in-flight and route immediately to secondary
      const p2 = dispatchPrompt([{ role: 'user', content: 'Turn 2' }]);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.content).toBe('Primary response');
      expect(r1.routedToSecondary).toBe(false);

      expect(r2.content).toBe('Secondary response');
      expect(r2.routedToSecondary).toBe(true);
    });

    it('tracks in-flight calls per-call and clears only upon true completion or genuine expiration', async () => {
      vi.useFakeTimers();
      try {
        let resolveCall1!: () => void;
        let resolveCall2!: () => void;
        const p1Promise = new Promise<string>((res) => { resolveCall1 = () => res('done1'); });
        const p2Promise = new Promise<string>((res) => { resolveCall2 = () => res('done2'); });

        const execution1 = withPrimarySlmBusy(() => p1Promise);
        expect(getInFlightPrimaryCallsForTesting()).toBe(1);
        expect(isPrimarySlmBusy()).toBe(true);

        // Advance 15 seconds, launch second call
        vi.advanceTimersByTime(15_000);
        const execution2 = withPrimarySlmBusy(() => p2Promise);
        expect(getInFlightPrimaryCallsForTesting()).toBe(2);

        // Advance another 20 seconds (t = 35s from call 1, t = 20s from call 2)
        // Under old bug, call 1 would have zeroed out both calls because t - start > 30s.
        // Under new map tracking, both are still active (< 60s max threshold).
        vi.advanceTimersByTime(20_000);
        expect(getInFlightPrimaryCallsForTesting()).toBe(2);
        expect(isPrimarySlmBusy()).toBe(true);

        // Resolve call 1
        resolveCall1();
        await execution1;
        expect(getInFlightPrimaryCallsForTesting()).toBe(1);
        expect(isPrimarySlmBusy()).toBe(true);

        // Resolve call 2
        resolveCall2();
        await execution2;
        expect(getInFlightPrimaryCallsForTesting()).toBe(0);
        expect(isPrimarySlmBusy()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('B2: Intent Classifier & Operational Domain Routing', () => {
    it('properly classifies operational domains from user text', () => {
      expect(classifyOperationalDomain('audit security permissions on cloud storage').domain).toBe('governance');
      expect(classifyOperationalDomain('compliance review for soc2 standards').domain).toBe('governance');
      expect(classifyOperationalDomain('pipeline optimization and upgrade engine').domain).toBe('improver');
      expect(classifyOperationalDomain('fix bug in database query and write unit tests').domain).toBe('engineering');
    });

    it('classifies status and task conversion via rules', () => {
      expect(classifyByRules('status')?.command).toBe('status');
      expect(classifyByRules('what is currently running right now?')?.command).toBe('status');
      expect(classifyByRules('convert this conversation into a task')?.intent).toBe('convert_to_task');
    });
  });

  describe('B3: Entropy Word Boundary Check', () => {
    it('does not penalize words containing vague substrings as false positives', () => {
      const companyScore = calculateEntropyScore('Our company uses postgresql in src/db.ts');
      const manyScore = calculateEntropyScore('There are many tests in test/math.ts');
      const slowlyScore = calculateEntropyScore('Run integration tests slowly in test/ci.ts');

      // None of these should trigger vagueness spikes (should remain < 0.5)
      expect(companyScore).toBeLessThan(0.5);
      expect(manyScore).toBeLessThan(0.5);
      expect(slowlyScore).toBeLessThan(0.5);
    });

    it('accurately spikes entropy for truly ambiguous and vague prompts', () => {
      const vagueScore = calculateEntropyScore('Maybe investigate why everything is broken somehow, perhaps overhaul all files');
      expect(vagueScore).toBeGreaterThanOrEqual(0.65);
    });
  });

  describe('B4: Preference Ingestion Guard', () => {
    it('ignores questions that happen to contain trigger words', () => {
      expect(sensoryResponder.recordPreferenceIfDetected('Why does the build always fail on windows?')).toBe(false);
      expect(sensoryResponder.recordPreferenceIfDetected('How does the agent always know what to do?')).toBe(false);
      expect(sensoryResponder.recordPreferenceIfDetected('Could you explain why we always run tests first?')).toBe(false);
    });

    it('correctly ingests genuine owner preferences', () => {
      expect(sensoryResponder.recordPreferenceIfDetected('I always use pnpm instead of npm')).toBe(true);
      expect(sensoryResponder.recordPreferenceIfDetected('We always format code with prettier')).toBe(true);
      expect(sensoryResponder.recordPreferenceIfDetected('Remember that production runs on linux')).toBe(true);
    });
  });

  describe('B5: Unified Cognition Cortex Routing & Guardrails', () => {
    const originalEnv = { ...process.env };
    beforeEach(() => {
      process.env = { ...originalEnv };
    });
    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('routes to local tier when frontier models are explicitly disabled', () => {
      process.env.FRONTIER_MODELS_ENABLED = 'false';
      const decision = decideTier({
        archetype: 'SECURITY_AUDIT',
        title: 'Deep zero-trust audit',
        description: 'Audit everything',
      });

      expect(decision.tier).toBe('local');
      expect(decision.reason).toContain('Frontier models disabled by configuration');
      expect(frontierAvailable()).toBe(false);
    });

    it('escalates high structural blast radius and critical risk to frontier', () => {
      delete process.env.FRONTIER_MODELS_ENABLED;
      delete process.env.DISABLE_FRONTIER_MODELS;
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      const decision = decideTier({
        astBlastRadius: 22,
        riskTier: 'high',
      });

      expect(decision.tier).toBe('frontier');
      expect(decision.reason).toContain('High structural blast radius');
      expect(decision.fourTier).toBe('tier4_frontier');
    });

    it('resolves active frontier provider in priority order', () => {
      process.env.GEMINI_API_KEY = 'gemini-key';
      process.env.DEEPSEEK_API_KEY = 'deepseek-key';
      expect(frontierProvider()).toBe('gemini');

      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      expect(frontierProvider()).toBe('deepseek');
    });
  });

  describe('Hermetic Graphify Client File Indexing', () => {
    it('indexes nodes by file for O(1) lookup', () => {
      const client = new GraphifyClient('test/fixtures/nonexistent_primary.json', { baseline: false });
      (client as any).fallbackPath = 'test/fixtures/nonexistent_fallback.json';
      // Inject synthetic test graph
      const testGraph = {
        directed: false,
        multigraph: false,
        graph: {},
        nodes: [
          { id: 'node_1', label: 'AuthService', source_file: 'src/auth/service.ts' },
          { id: 'node_2', label: 'TokenValidator', source_file: 'src/auth/service.ts' },
          { id: 'node_3', label: 'Router', source_file: 'src/server/router.ts' },
        ],
        links: [],
      };
      (client as any).indexGraph(testGraph, 'synthetic-test', Date.now());

      const authNodes = client.getNodesByFile('src/auth/service.ts');
      expect(authNodes).toHaveLength(2);
      expect(authNodes.map((n) => n.id)).toEqual(['node_1', 'node_2']);

      const routerNodes = client.getNodesByFile('src/server/router.ts');
      expect(routerNodes).toHaveLength(1);
      expect(routerNodes[0].id).toBe('node_3');

      expect(client.getNodesByFile('nonexistent.ts')).toHaveLength(0);
    });
  });
});
