/**
 * Shadow Replay A/B Evaluation for self-improvement proposals.
 * Replays recent historical runs of a profile against the baseline vs. proposed
 * artifact so reviewers see an empirical delta before promoting a proposal.
 */
import type { Proposal, RunStat } from './store.js';

export interface ShadowCase {
  runId: number;
  initiativeId: string;
  title: string;
  archetype: string;
  baselineStatus: string;
  gatePassed?: boolean;
  attempts?: number;
  error?: string;
  totalTokens?: number;
}

export interface ShadowCaseResult {
  runId: number;
  initiativeId: string;
  title: string;
  baselineScore: number;
  candidateScore: number;
  delta: number;
  verdict: 'better' | 'same' | 'worse';
  notes: string;
}

export interface ShadowReplayReport {
  proposalId: number;
  target: string;
  level: number;
  profile: string;
  evaluatedAt: number;
  sampleSize: number;
  mode: 'llm' | 'heuristic';
  baselineAvgScore: number;
  candidateAvgScore: number;
  overallDelta: number;
  recommendation: 'promote' | 'neutral' | 'hold';
  summary: string;
  cases: ShadowCaseResult[];
}

export type ShadowEvaluator = (
  testCase: ShadowCase,
  context: { baselineContent: string; candidateContent: string; proposal: Proposal },
) => Promise<{ baselineScore: number; candidateScore: number; notes?: string }>;

const MAX_CACHED_REPORTS = 200;
const reportCache = new Map<number, ShadowReplayReport>();

const clampScore = (n: number): number => Math.max(0, Math.min(100, Math.round(n * 100) / 100));

const round2 = (n: number): number => Math.round(n * 100) / 100;

function targetAgentName(proposal: Proposal): string | undefined {
  const m = /^agents\/([a-z0-9_-]+)\.md$/i.exec(proposal.target.trim());
  return m?.[1]?.toLowerCase();
}

function casePriority(run: RunStat, agentName?: string): number {
  let score = 0;
  if (run.status === 'FAILED_EXECUTION' || run.gatePassed === false) score += 4;
  if ((run.attempts ?? 1) > 1) score += 2;
  if (agentName && run.activeAgents.some((a) => a.toLowerCase().includes(agentName))) score += 2;
  if (run.error) score += 1;
  return score;
}

/** Selects up to `limit` representative historical runs, prioritizing failed/retried cases. */
export function selectShadowCases(runs: readonly RunStat[], proposal: Proposal, limit = 10): ShadowCase[] {
  const capped = Math.max(1, Math.min(limit, 25));
  const agent = targetAgentName(proposal);
  const matching = runs.filter((r) => r.profile === proposal.profile);
  const pool = matching.length > 0 ? matching : runs;

  const ranked = [...pool].sort((a, b) => {
    const diff = casePriority(b, agent) - casePriority(a, agent);
    return diff !== 0 ? diff : b.createdAt - a.createdAt;
  });

  return ranked.slice(0, capped).map((r) => ({
    runId: r.id,
    initiativeId: r.initiativeId,
    title: r.title || r.initiativeId,
    archetype: r.archetype,
    baselineStatus: r.status,
    gatePassed: r.gatePassed,
    attempts: r.attempts,
    error: r.error,
    totalTokens: r.totalTokens,
  }));
}

function baselineOutcomeScore(testCase: ShadowCase): number {
  if (testCase.baselineStatus === 'FAILED_EXECUTION' || testCase.gatePassed === false) return 38;
  if ((testCase.attempts ?? 1) > 1) return 64;
  return 82;
}

function countGuardrailSignals(text: string): number {
  const patterns = [
    /\b(verify|verification|test|typecheck|assert|check)\b/i,
    /\b(never|do not|must not|avoid|refuse)\b/i,
    /\b(error|fail|edge case|rollback|retry|fallback)\b/i,
    /\b(scope|minimal|focused|exact|schema|json)\b/i,
  ];
  return patterns.filter((re) => re.test(text)).length;
}

function errorKeywordMatches(errorText: string | undefined, content: string): number {
  if (!errorText) return 0;
  const words = errorText
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 4 && w !== 'error' && w !== 'failed');
  const unique = [...new Set(words)].slice(0, 6);
  const lower = content.toLowerCase();
  return unique.filter((w) => lower.includes(w)).length;
}

/** Deterministic offline shadow evaluator comparing structural & regression coverage of baseline vs candidate. */
export function evaluatePromptHeuristically(
  testCase: ShadowCase,
  baselineContent: string,
  candidateContent: string,
): { baselineScore: number; candidateScore: number; notes: string } {
  const baseOutcome = baselineOutcomeScore(testCase);
  const baseSignals = countGuardrailSignals(baselineContent);
  const candSignals = countGuardrailSignals(candidateContent);
  const signalDelta = (candSignals - baseSignals) * 3.5;

  const baseErrMatch = errorKeywordMatches(testCase.error, baselineContent);
  const candErrMatch = errorKeywordMatches(testCase.error, candidateContent);
  const errorDelta = (candErrMatch - baseErrMatch) * 6;

  const trimmedCand = candidateContent.trim();
  const structurePenalty = trimmedCand.length < 20 ? -25 : trimmedCand.length > 35_000 ? -8 : 0;
  const lengthRatio = baselineContent.length > 0 ? trimmedCand.length / baselineContent.length : 1;
  const bloatPenalty = lengthRatio > 3.5 ? -6 : 0;

  const baselineScore = clampScore(baseOutcome);
  const candidateScore = clampScore(baseOutcome + signalDelta + errorDelta + structurePenalty + bloatPenalty);

  const notesParts: string[] = [];
  if (signalDelta !== 0) notesParts.push(`guardrail signals ${candSignals} vs ${baseSignals}`);
  if (errorDelta !== 0) notesParts.push(`failure keyword coverage ${candErrMatch} vs ${baseErrMatch}`);
  if (structurePenalty < 0 || bloatPenalty < 0) notesParts.push('length/structure penalty applied');
  if (notesParts.length === 0) notesParts.push('parity with baseline');

  return {
    baselineScore,
    candidateScore,
    notes: notesParts.join('; '),
  };
}

/** Runs A/B shadow replay for a proposal against recent historical runs of its profile. */
export async function runShadowReplay(input: {
  proposal: Proposal;
  baselineContent: string;
  runs: readonly RunStat[];
  limit?: number;
  evaluator?: ShadowEvaluator;
}): Promise<ShadowReplayReport> {
  const { proposal, baselineContent, runs, evaluator } = input;
  const cases = selectShadowCases(runs, proposal, input.limit ?? 10);

  if (cases.length === 0) {
    const emptyReport: ShadowReplayReport = {
      proposalId: proposal.id,
      target: proposal.target,
      level: proposal.level,
      profile: proposal.profile,
      evaluatedAt: Date.now(),
      sampleSize: 0,
      mode: evaluator ? 'llm' : 'heuristic',
      baselineAvgScore: 0,
      candidateAvgScore: 0,
      overallDelta: 0,
      recommendation: 'neutral',
      summary: 'No historical runs recorded yet for this profile to shadow-replay.',
      cases: [],
    };
    return cacheShadowReport(emptyReport);
  }

  const results: ShadowCaseResult[] = [];
  for (const testCase of cases) {
    const outcome = evaluator
      ? await evaluator(testCase, { baselineContent, candidateContent: proposal.newContent, proposal })
      : evaluatePromptHeuristically(testCase, baselineContent, proposal.newContent);
    const baselineScore = clampScore(outcome.baselineScore);
    const candidateScore = clampScore(outcome.candidateScore);
    const delta = round2(candidateScore - baselineScore);
    const verdict: ShadowCaseResult['verdict'] = delta >= 1 ? 'better' : delta <= -1 ? 'worse' : 'same';
    results.push({
      runId: testCase.runId,
      initiativeId: testCase.initiativeId,
      title: testCase.title,
      baselineScore,
      candidateScore,
      delta,
      verdict,
      notes: outcome.notes ?? '',
    });
  }

  const baselineAvgScore = round2(results.reduce((s, r) => s + r.baselineScore, 0) / results.length);
  const candidateAvgScore = round2(results.reduce((s, r) => s + r.candidateScore, 0) / results.length);
  const overallDelta = round2(candidateAvgScore - baselineAvgScore);
  const recommendation: ShadowReplayReport['recommendation'] =
    overallDelta >= 3 ? 'promote' : overallDelta <= -3 ? 'hold' : 'neutral';

  const better = results.filter((r) => r.verdict === 'better').length;
  const worse = results.filter((r) => r.verdict === 'worse').length;
  const report: ShadowReplayReport = {
    proposalId: proposal.id,
    target: proposal.target,
    level: proposal.level,
    profile: proposal.profile,
    evaluatedAt: Date.now(),
    sampleSize: results.length,
    mode: evaluator ? 'llm' : 'heuristic',
    baselineAvgScore,
    candidateAvgScore,
    overallDelta,
    recommendation,
    summary: `Replayed ${results.length} run(s): ${better} better, ${results.length - better - worse} same, ${worse} worse (delta ${overallDelta >= 0 ? '+' : ''}${overallDelta}).`,
    cases: results,
  };
  return cacheShadowReport(report);
}

export function getCachedShadowReport(proposalId: number, target: string, level: number, profile: string): ShadowReplayReport | undefined {
  return reportCache.get(proposalId);
}

export function cacheShadowReport(report: ShadowReplayReport): ShadowReplayReport {
  if (reportCache.size >= MAX_CACHED_REPORTS && !reportCache.has(report.proposalId)) {
    const oldest = reportCache.keys().next().value;
    if (oldest !== undefined) reportCache.delete(oldest);
  }
  reportCache.set(report.proposalId, report);
  return report;
}
