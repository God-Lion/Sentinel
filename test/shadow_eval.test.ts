import { describe, it, expect } from 'vitest';
import {
  selectShadowCases,
  evaluatePromptHeuristically,
  runShadowReplay,
  getCachedShadowReport,
} from '../src/core/improvement/shadow_eval.js';
import type { Proposal, RunStat } from '../src/core/improvement/store.js';

const baseProposal: Proposal = {
  id: 42,
  createdAt: 1_700_000_000_000,
  level: 1,
  profile: 'software_engineering',
  target: 'agents/engineer.md',
  baseHash: 'abc',
  baseOwn: true,
  newContent: [
    '# Engineer',
    'Always verify changes with typecheck and tests.',
    'Never ignore error handling, edge case validation, or rollback on failure.',
    'Avoid schema mismatches and check exact diff scope.',
  ].join('\n'),
  rationale: 'Add explicit verification and error edge-case guardrails.',
  status: 'pending',
  large: false,
  changedLines: 3,
  findings: [],
};

const sampleRuns: RunStat[] = [
  {
    id: 1,
    createdAt: 1000,
    initiativeId: 'init-1',
    profile: 'software_engineering',
    workspace: '/repo',
    title: 'Fix auth middleware',
    archetype: 'bugfix',
    activeAgents: ['planner', 'engineer'],
    status: 'FAILED_EXECUTION',
    gatePassed: false,
    attempts: 3,
    durationMs: 4200,
    totalTokens: 12000,
    error: 'Typecheck failed on schema validation mismatch',
  },
  {
    id: 2,
    createdAt: 2000,
    initiativeId: 'init-2',
    profile: 'software_engineering',
    workspace: '/repo',
    title: 'Add health check',
    archetype: 'feature',
    activeAgents: ['engineer'],
    status: 'EXECUTED_SUCCESSFULLY',
    gatePassed: true,
    attempts: 1,
    durationMs: 2100,
    totalTokens: 5000,
  },
  {
    id: 3,
    createdAt: 3000,
    initiativeId: 'init-other',
    profile: 'assistant',
    workspace: '/repo',
    title: 'Other profile run',
    archetype: 'chat',
    activeAgents: ['concierge'],
    status: 'EXECUTED_SUCCESSFULLY',
    durationMs: 500,
  },
];

describe('shadow_eval', () => {
  it('selectShadowCases filters by profile and prioritizes failed/retried runs', () => {
    const cases = selectShadowCases(sampleRuns, baseProposal, 5);
    expect(cases.map((c) => c.initiativeId)).toEqual(['init-1', 'init-2']);
  });

  it('evaluatePromptHeuristically scores guardrail and failure coverage higher than bare baseline', () => {
    const failedCase = selectShadowCases(sampleRuns, baseProposal, 5)[0]!;
    const result = evaluatePromptHeuristically(failedCase, '# Engineer\nWrite code.', baseProposal.newContent);
    expect(result.candidateScore).toBeGreaterThan(result.baselineScore);
    expect(result.notes).toContain('guardrail signals');
  });

  it('runShadowReplay aggregates A/B verdict, caches report, and supports custom LLM evaluator', async () => {
    const report = await runShadowReplay({
      proposal: baseProposal,
      baselineContent: '# Engineer\nWrite code.',
      runs: sampleRuns,
      evaluator: async () => ({ baselineScore: 55, candidateScore: 78, notes: 'llm-judged improvement' }),
    });
    expect(report.mode).toBe('llm');
    expect(report.sampleSize).toBe(2);
    expect(report.overallDelta).toBe(23);
    expect(report.recommendation).toBe('promote');
    expect(getCachedShadowReport(42)).toEqual(report);
  });

  it('returns neutral report when no historical runs exist', async () => {
    const emptyProp: Proposal = { ...baseProposal, id: 99, profile: 'brand_new_profile' };
    const report = await runShadowReplay({
      proposal: emptyProp,
      baselineContent: '# Engineer',
      runs: [sampleRuns[0]!],
    });
    // Falls back to available runs pool only if profile matches; wait: selectShadowCases falls back to pool!
    // Truly empty runs yields 0 cases:
    const trulyEmpty = await runShadowReplay({
      proposal: emptyProp,
      baselineContent: '# Engineer',
      runs: [],
    });
    expect(trulyEmpty.sampleSize).toBe(0);
    expect(trulyEmpty.recommendation).toBe('neutral');
    expect(report.proposalId).toBe(99);
  });
});
