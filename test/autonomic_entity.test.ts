import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  Entity,
  getEntity,
  resetEntityForTesting,
  MonologueStream,
  MetabolismTracker,
  translateEventToThought,
  computeNeuralCoherence,
} from '../src/core/entity/index.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';
import { NoteStore, useNoteStore, getNoteStore } from '../src/core/assistant/notes.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';

describe('Autonomic Living Entity System', () => {
  beforeEach(() => {
    resetEntityForTesting();
    useNoteStore(new NoteStore(':memory:'));
    useImprovementStore(new ImprovementStore(':memory:'));
    useLessonStore(new LessonStore(':memory:'));
  });

  afterEach(() => {
    resetEntityForTesting();
  });

  describe('MonologueStream', () => {
    it('buffers thoughts up to limit and streams to subscribers', () => {
      const stream = new MonologueStream();
      const thoughts: any[] = [];
      const unsubscribe = stream.onThought((t) => thoughts.push(t));

      const t1 = stream.think('I perceived a change on main branch.', {
        state: 'AWAKE',
        tone: 'observing',
      });

      expect(t1.text).toBe('I perceived a change on main branch.');
      expect(t1.state).toBe('AWAKE');
      expect(t1.tone).toBe('observing');
      expect(thoughts).toHaveLength(1);
      expect(thoughts[0].id).toBe(t1.id);

      unsubscribe();
      stream.think('Another thought after unsubscribe.');
      expect(thoughts).toHaveLength(1);
      expect(stream.recent(10)).toHaveLength(2);
    });

    it('sanitizes and truncates thoughts', () => {
      const stream = new MonologueStream();
      const thought = stream.think('  I am deliberating    with extra spaces.  ');
      expect(thought.text).toBe('I am deliberating with extra spaces.');
    });
  });

  describe('MetabolismTracker', () => {
    const origEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...origEnv };
    });

    it('calculates energy percentage and rolling burn rate when frontier models are active', () => {
      process.env.LLM_PROVIDER = 'gemini';
      process.env.GEMINI_API_KEY = 'test-key';

      const mockStore: any = {
        spentToday: vi.fn().mockReturnValue(20),
        dailyLimit: vi.fn().mockReturnValue(100),
      };

      const metabolism = new MetabolismTracker(() => mockStore);
      const now = 1000000;

      metabolism.recordSpend(5000, 0.05, now);
      metabolism.recordSpend(3000, 0.03, now + 1000);

      const vitals = metabolism.getVitals(now + 2000);
      expect(vitals.spentTodayUsd).toBe(20);
      expect(vitals.dailyBudgetUsd).toBe(100);
      expect(vitals.energyPercent).toBe(80); // (100 - 20) / 100 * 100
      expect(vitals.burnRateTokensPerMin).toBeGreaterThan(0);
      expect(vitals.burnRateUsdPerHour).toBeGreaterThan(0);
      expect(vitals.frontierEnabled).toBe(true);
      expect(vitals.tier).toBe('frontier');
      expect(metabolism.isLowEnergy(now + 2000)).toBe(false);
    });

    it('identifies low energy when frontier budget is exhausted', () => {
      process.env.LLM_PROVIDER = 'gemini';
      process.env.GEMINI_API_KEY = 'test-key';

      const mockStore: any = {
        spentToday: vi.fn().mockReturnValue(105),
        dailyLimit: vi.fn().mockReturnValue(100),
      };
      const metabolism = new MetabolismTracker(() => mockStore);
      expect(metabolism.isLowEnergy()).toBe(true);
      expect(metabolism.getVitals().energyPercent).toBe(0);
    });

    it('operates unmetered with zero dollar cost and 100% energy when running local SLMs (frontier disabled)', () => {
      process.env.LLM_PROVIDER = 'local';
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;

      const mockStore: any = {
        spentToday: vi.fn().mockReturnValue(105), // even if store has past spend
        dailyLimit: vi.fn().mockReturnValue(100),
      };
      const metabolism = new MetabolismTracker(() => mockStore);
      const vitals = metabolism.getVitals();
      expect(vitals.frontierEnabled).toBe(false);
      expect(vitals.tier).toBe('slm_local');
      expect(vitals.spentTodayUsd).toBe(0);
      expect(vitals.energyPercent).toBe(100);
      expect(metabolism.isLowEnergy()).toBe(false);
    });
  });

  describe('NeuralCoherence', () => {
    it('computes quality gate pass rate and zero-trust risk', () => {
      const store = new ImprovementStore(':memory:');
      useImprovementStore(store);

      store.recordRun({
        initiativeId: 'init-1',
        profile: 'test',
        workspace: '/ws',
        archetype: 'feature',
        activeAgents: ['software-engineer'],
        status: 'EXECUTED_SUCCESSFULLY',
        gatePassed: true,
        durationMs: 1200,
      });

      store.recordRun({
        initiativeId: 'init-2',
        profile: 'test',
        workspace: '/ws',
        archetype: 'bugfix',
        activeAgents: ['software-engineer'],
        status: 'FAILED_EXECUTION',
        gatePassed: false,
        durationMs: 1500,
      });

      const coherence = computeNeuralCoherence();
      expect(coherence.qualityGatePassRate).toBe(50);
      expect(coherence.healthStatus).toBe('DEGRADED');
      expect(coherence.zeroTrustRiskIndex).toBeGreaterThan(0);
    });
  });

  describe('Voice & Cognitive Translation', () => {
    it('translates agent start and completed events to first person', () => {
      const started = translateEventToThought({
        type: 'node',
        name: 'security-architect',
        kind: 'agent',
        status: 'started',
      });
      expect(started?.text).toContain('I am focusing my cognitive cortex on security-architect');
      expect(started?.state).toBe('AWAKE');
      expect(started?.tone).toBe('deliberate');

      const failed = translateEventToThought({
        type: 'node',
        name: 'software-engineer',
        kind: 'agent',
        status: 'failed',
        summary: 'typecheck error',
      });
      expect(failed?.text).toContain('encountered an obstacle: typecheck error');
      expect(failed?.state).toBe('ALERT');
      expect(failed?.tone).toBe('alert');
    });

    it('translates tool feedback and error logs', () => {
      const toolRes = translateEventToThought({
        type: 'tool_result',
        agent: 'developer',
        tool: 'git_status',
        ok: true,
        ms: 45,
        detail: 'clean',
      });
      expect(toolRes?.text).toContain('git_status completed successfully in 45ms');

      const log = translateEventToThought({
        type: 'log',
        level: 'security',
        component: 'ZeroTrustFilter',
        message: 'Untrusted prompt injection mitigated',
      });
      expect(log?.text).toContain('Zero-Trust immune inspection');
      expect(log?.state).toBe('ALERT');
    });
  });

  describe('Entity Pulse & Autonomic Routines', () => {
    it('manages state and vitals lifecycle', async () => {
      const entity = new Entity();
      const vitals = entity.getVitals();

      expect(vitals.name).toBe('Antigravity Entity');
      expect(vitals.state).toBe('AWAKE');
      expect(vitals.metabolism.energyPercent).toBe(100);

      entity.perceive('github', '3 commits pushed to main');
      const thoughts = entity.monologue.recent(5);
      expect(thoughts.some((t) => t.text.includes('3 commits pushed to main'))).toBe(true);

      entity.heal('Revert corrupt AST diff', 'Syntax error in package.json');
      expect(entity.getVitals().state).toBe('ALERT');
    });

    it('executes dream routine consolidating lessons', async () => {
      const lessons = new LessonStore(':memory:');
      useLessonStore(lessons);
      lessons.record({
        workspace: '/test',
        outcome: 'failed',
        route: 'feature',
        title: 'Broken Imports',
        text: 'Missing .js extension in ESM import',
      });

      const entity = new Entity();
      await entity.dream();

      const vitals = entity.getVitals();
      expect(vitals.routines.dream.status).toBe('completed');
      expect(vitals.routines.dream.summary).toContain('Synthesized');
    });
  });

  describe('SensoryResponder Front-Door', () => {
    it('detects user preferences and records them in NoteStore', async () => {
      const responder = new SensoryResponder();
      const recorded = responder.recordPreferenceIfDetected('I prefer concise bullet points and no verbose fluff.');
      expect(recorded).toBe(true);

      const notes = getNoteStore().list();
      expect(notes.length).toBeGreaterThan(0);
      expect(notes[0].body).toContain('concise bullet points');
    });

    it('generates context-rich first-person replies', async () => {
      const responder = new SensoryResponder();
      const reply = await responder.generateReply({
        channel: 'slack',
        senderName: 'Alice',
        text: 'Hello, what are you doing?',
      });

      expect(reply).toMatch(/I hear you|I received your message|cognitive systems/i);
    });

    it('formats first-person initiative confirmation card', () => {
      const responder = new SensoryResponder();
      const confirmation = responder.formatInitiativeConfirmation('task-99', 'Fix CORS headers');
      expect(confirmation.text).toContain('Fix CORS headers');
      expect(confirmation.text).toContain('task-99');
      expect(confirmation.markdown).toContain('Cognitive Reflex Initialized');
    });
  });
});
