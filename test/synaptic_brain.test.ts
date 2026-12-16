import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import {
  computeSynapticThreshold,
  calculateEntropyScore,
  evaluateCognitiveLoad,
  resolveSynapticModel,
  type CognitiveLoadMetrics,
} from '../src/core/config/bascule.js';
import {
  calculateBlastRadius,
  checkCrossSynapticProtection,
} from '../src/core/tools/graphify/synapses.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import { buildEngineerPrompt } from '../src/core/app/engineering.js';
import {
  classifyOperationalDomain,
  parseClassification,
} from '../src/core/channels/intent_classifier.js';
import { parseIntent, resolveIntent } from '../src/core/channels/normalizer.js';
import type { InboundMessage } from '../src/core/channels/types.js';
import type { Initiative } from '../src/core/app/schemas.js';

describe('Synthetic Brain Architecture & Autonomic Synapses', () => {
  describe('Pillar 1 & 2: Neuromodulation & Frontier Model Bascule', () => {
    // These routing rules only apply when a frontier provider is available (`areFrontierModelsEnabled`), which depends on a key
    // being set. The suite used to rely on whatever the developer's .env held; it says what it needs.
    const saved = {
      key: process.env.GEMINI_API_KEY,
      provider: process.env.LLM_PROVIDER,
      off: process.env.FRONTIER_MODELS_ENABLED,
      disable: process.env.DISABLE_FRONTIER_MODELS,
    };
    beforeEach(() => {
      process.env.GEMINI_API_KEY = 'test-key-not-used';
      delete process.env.LLM_PROVIDER;
      delete process.env.FRONTIER_MODELS_ENABLED;
      delete process.env.DISABLE_FRONTIER_MODELS;
    });
    afterEach(() => {
      for (const [name, value] of [['GEMINI_API_KEY', saved.key], ['LLM_PROVIDER', saved.provider], ['FRONTIER_MODELS_ENABLED', saved.off], ['DISABLE_FRONTIER_MODELS', saved.disable]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it('selects reflex tier for low entropy (<0.3) and narrow AST blast radius (<=2)', () => {
      const metrics: CognitiveLoadMetrics = {
        entropyScore: 0.2,
        astBlastRadius: 1,
        historicalFailureRate: 0.1,
        riskTier: 'low',
      };
      const decision = computeSynapticThreshold(metrics);
      expect(decision.targetTier).toBe('reflex');
      expect(decision.reason).toContain('reflex parameters');
    });

    it('escalates to frontier model when AST blast radius exceeds 15 nodes', () => {
      const metrics: CognitiveLoadMetrics = {
        entropyScore: 0.4,
        astBlastRadius: 18,
        historicalFailureRate: 0.1,
        riskTier: 'high',
      };
      const decision = computeSynapticThreshold(metrics);
      expect(decision.targetTier).toBe('frontier');
      expect(decision.reason).toContain('High structural blast radius');
    });

    it('escalates to frontier model when risk tier is critical', () => {
      const metrics: CognitiveLoadMetrics = {
        entropyScore: 0.25,
        astBlastRadius: 3,
        historicalFailureRate: 0.05,
        riskTier: 'critical',
      };
      const decision = computeSynapticThreshold(metrics);
      expect(decision.targetTier).toBe('frontier');
      expect(decision.reason).toContain('High structural blast radius');
    });

    it('escalates to frontier model when episodic failure rate exceeds 40%', () => {
      const metrics: CognitiveLoadMetrics = {
        entropyScore: 0.4,
        astBlastRadius: 4,
        historicalFailureRate: 0.55,
        riskTier: 'medium',
      };
      const decision = computeSynapticThreshold(metrics);
      expect(decision.targetTier).toBe('frontier');
      expect(decision.reason).toContain('High failure density in episodic memory');
    });

    it('defaults to standard tier for moderate complexity tasks', () => {
      const metrics: CognitiveLoadMetrics = {
        entropyScore: 0.45,
        astBlastRadius: 5,
        historicalFailureRate: 0.2,
        riskTier: 'medium',
      };
      const decision = computeSynapticThreshold(metrics);
      expect(decision.targetTier).toBe('standard');
      expect(decision.reason).toBe('Standard pipeline tier');
    });

    it('calculates low entropy score for concise deterministic queries', () => {
      expect(calculateEntropyScore('status')).toBeLessThan(0.3);
      expect(calculateEntropyScore('tasks')).toBeLessThan(0.3);
      expect(calculateEntropyScore('fix typo in function calculateTotal in src/math.ts')).toBeLessThan(0.4);
    });

    it('calculates high entropy score for vague ambiguous instructions', () => {
      const score = calculateEntropyScore(
        'Maybe investigate why everything is broken somehow, perhaps overhaul and rearchitect various systems simultaneously'
      );
      expect(score).toBeGreaterThanOrEqual(0.65);
    });

    it('resolves appropriate LLM instances according to synaptic tier', () => {
      const reflexModel = resolveSynapticModel('reflex');
      expect(reflexModel).toBeDefined();

      const standardModel = resolveSynapticModel('standard');
      expect(standardModel).toBeDefined();

      const frontierModel = resolveSynapticModel('frontier');
      expect(frontierModel).toBeDefined();
    });
  });

  describe('Pillar 3: Spatial & Structural Navigation: Graphify AST Synapses', () => {
    let fixtureDir: string;

    beforeAll(() => {
      fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-synapse-'));
      const graphOutDir = path.join(fixtureDir, 'graphify-out');
      fs.mkdirSync(graphOutDir, { recursive: true });
      const testGraph = {
        nodes: [
          {
            id: 'src_core_pipelines_agents_ts',
            label: 'agents.ts',
            source_file: 'src/core/pipelines/agents.ts',
            community: 1,
          },
          {
            id: 'src_core_server_context_ts',
            label: 'context.ts',
            source_file: 'src/core/server/context.ts',
            community: 1,
          },
          {
            id: 'downstream_consumer',
            label: 'InitiativeService',
            source_file: 'src/core/server/initiative_service.ts',
            community: 1,
          },
        ],
        links: [
          {
            source: 'src_core_pipelines_agents_ts',
            target: 'downstream_consumer',
          },
          {
            source: 'src_core_server_context_ts',
            target: 'downstream_consumer',
          },
        ],
      };
      fs.writeFileSync(path.join(graphOutDir, 'graph.json'), JSON.stringify(testGraph));
    });

    afterAll(() => {
      try {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      } catch {
        // cleanup best-effort
      }
    });

    it('calculates blast radius and detects affected nodes and contracts', async () => {
      const assessment = await calculateBlastRadius(['src/core/pipelines/agents.ts'], { root: fixtureDir });
      expect(assessment.targetSymbols).toContain('src/core/pipelines/agents.ts');
      expect(assessment.affectedNodeCount).toBeGreaterThan(0);
      expect(Array.isArray(assessment.verificationCheckpoints)).toBe(true);
    });

    it('flags connected edge nodes as verification checkpoints for shared junctions', async () => {
      const assessment = await checkCrossSynapticProtection(['src/core/server/context.ts'], { root: fixtureDir });
      expect(assessment.targetSymbols).toContain('src/core/server/context.ts');
      // context.ts matches critical junction pattern
      expect(assessment.isSharedNode).toBe(true);
    });

    it('injects cross-synaptic protection checkpoints into engineer prompt', () => {
      const initiative: Initiative = {
        initiativeId: 'init-synapse-1',
        title: 'Update core context contracts',
        description: 'Modify context.ts and central types',
        requestedBy: 'operator',
      };

      const prompt = buildEngineerPrompt({
        initiative,
        synapticAssessment: {
          targetSymbols: ['src/core/server/context.ts'],
          affectedNodeCount: 16,
          affectedNodes: [{ id: 'node_context', label: 'Context', file: 'src/core/server/context.ts' }],
          affectedFiles: ['src/core/server/context.ts'],
          isSharedNode: true,
          sharedNodes: ['Context'],
          verificationCheckpoints: [
            {
              symbol: 'InitiativeService',
              file: 'src/core/server/initiative_service.ts',
              reason: 'Connected downstream consumer of Context',
            },
          ],
          interfaceContracts: [],
          riskTier: 'critical',
        },
      });

      expect(prompt).toContain('Cross-Synaptic Protection & AST Blast Radius');
      expect(prompt).toContain('Altered target intersects shared architectural junctions');
      expect(prompt).toContain('InitiativeService in src/core/server/initiative_service.ts');
    });
  });

  describe('Pillar 4: Episodic Memory Consolidation & Active Recall Injection', () => {
    let store: LessonStore;

    beforeEach(() => {
      store = new LessonStore(':memory:');
    });

    afterEach(() => {
      store.close();
    });

    it('boosts relevance in recallForAstNodes for lessons matching active AST symbols', () => {
      const ws = '/test/workspace';
      store.record({
        workspace: ws,
        outcome: 'failed',
        route: 'engineering',
        title: 'Zod v4 schema mismatch in handoffs',
        text: 'Schema validation failed on input payload due to handoffs schema parser.',
        files: ['src/core/app/schemas.ts', 'src/core/app/handoffs.ts'],
      });

      store.record({
        workspace: ws,
        outcome: 'failed',
        route: 'engineering',
        title: 'Unrelated database timeout',
        text: 'Connection timed out when connecting to postgres database pool.',
        files: ['src/db/pool.ts'],
      });

      const recalled = store.recallForAstNodes(ws, ['schemas.ts', 'handoffs.ts'], 'validation');
      expect(recalled.length).toBeGreaterThan(0);
      expect(recalled[0].title).toContain('Zod v4 schema mismatch in handoffs');
    });

    it('synthesizes high-level workspace directives and prunes redundant short-term records during consolidation', () => {
      const ws = '/test/workspace';
      // Record multiple failures in the same files
      store.record({
        workspace: ws,
        outcome: 'failed',
        route: 'engineering',
        title: 'Type error in routes',
        text: 'Missing property status in entity routes handler.',
        files: ['src/core/server/routes/entity.ts'],
      });

      store.record({
        workspace: ws,
        outcome: 'recovered',
        route: 'engineering',
        title: 'Route status field fix',
        text: 'Added status property to entity payload.',
        files: ['src/core/server/routes/entity.ts'],
      });

      expect(store.count(ws)).toBe(2);

      const consolidation = store.consolidateMemories(ws);
      expect(consolidation.consolidatedCount).toBe(1);
      expect(consolidation.directives[0].title).toContain('Directive: Pattern synthesis');
      expect(consolidation.directives[0].directive).toContain('Consolidated architectural guideline');

      // The consolidated directive is now recorded
      const directives = store.recent(ws, 10).filter((l) => l.route === 'consolidated-directive');
      expect(directives.length).toBe(1);
    });
  });

  describe('Pillar 5: Specialized Hemispheres & Thalamic Profile Switching', () => {
    it('classifies code refactoring and fixes into the Engineering hemisphere', () => {
      const classification = classifyOperationalDomain('Refactor JWT authentication and fix token expiry');
      expect(classification.domain).toBe('engineering');
      expect(classification.targetProfile).toBe('engineering');
    });

    it('classifies SOC2 and compliance into the Corporate Governance hemisphere', () => {
      const classification = classifyOperationalDomain('Conduct SOC2 audit and review security policy compliance');
      expect(classification.domain).toBe('governance');
      expect(classification.targetProfile).toBe('corporate-governance');
    });

    it('classifies self-repair and engine optimization into the Improver hemisphere', () => {
      const classification = classifyOperationalDomain('Trigger auto-heal self-repair on broken engine pipeline');
      expect(classification.domain).toBe('improver');
      expect(classification.targetProfile).toBe('improver');
    });

    it('routes natural language initiatives to the appropriate hemisphere profile', () => {
      const msg: InboundMessage = {
        channel: 'slack',
        threadId: 't1',
        userId: 'u1',
        text: 'Conduct SOC2 audit and review security policy compliance',
        kind: 'text',
        raw: {},
        timestamp: Date.now(),
      };

      const parsed = parseIntent(msg);
      expect(parsed.action.kind).toBe('initiative');
      if (parsed.action.kind === 'initiative') {
        expect(parsed.action.app).toBe('corporate-governance');
        expect(parsed.action.initiative.domain).toBe('governance');
      }
    });

    it('parses classification with thalamic domain and targetProfile', () => {
      const modelOutput = JSON.stringify({
        intent: 'initiative',
        command: null,
      });

      const parsed = parseClassification(`Some prose\n${modelOutput}\nCheck compliance audit`);
      expect(parsed?.intent).toBe('initiative');
      expect(parsed?.domain).toBe('governance');
      expect(parsed?.targetProfile).toBe('corporate-governance');
    });
  });
});
