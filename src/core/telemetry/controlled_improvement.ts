/**
 * Milestone 5 — Controlled Self-Improvement (evidence-driven, benchmark-gated, approval-only).
 *
 * Bridges recurring execution failures (M1) and hardware optimization advice (M3) into
 * structured, testable improvement proposal drafts that can be benchmarked against a baseline
 * before presenting for owner approval.
 *
 * Safety invariants:
 *   - Protected governance/security/policy paths are ALWAYS blocked.
 *   - Every draft has literal `autoApply: false` and `requiresApproval: true`.
 *   - Baseline comparison rejects regressions automatically instead of recommending promotion.
 */
import { createHash } from 'node:crypto';
import type { OptimizationRecommendation } from './optimization_advisor.js';
import type { HardwarePerformanceProfile } from './performance_model.js';
import type { RunTrace } from './trace_store.js';

export const DEFAULT_OPTIMIZATION_TARGET_HINTS: Record<string, string> = {
  vram_headroom_offload: 'src/core/models/vram_policy.ts',
  scheduler_lane_contention: 'src/core/models/slm_lanes.ts',
  voice_llm_overlap_serialization: 'src/core/channels/slm_dispatcher.ts',
  prefix_cache_stabilization: 'src/core/channels/chat_prompt.ts',
};

export interface DraftPersistenceStore {
  listProposals(query?: { profile?: string; status?: 'pending'; limit?: number }): Array<{ rationale: string }>;
  addProposal(input: {
    level: 1 | 2 | 3 | 4;
    profile: string;
    target: string;
    baseHash: string;
    baseOwn: boolean;
    newContent: string;
    rationale: string;
    evidence?: unknown;
    status: 'pending';
    large: boolean;
    changedLines: number;
    findings: string[];
  }): { id: number };
}

/**
 * Persists eligible (non-protected, non-duplicate) M5 drafts into `ImprovementStore` as
 * `pending` proposals with `autoApply: false` and `requiresApproval: true`.
 */
export function persistImprovementDraftsToStore(
  drafts: readonly ImprovementProposalDraft[],
  store: DraftPersistenceStore,
  profile = 'assistant'
): { created: number; skippedProtected: number; skippedDuplicate: number; proposalIds: number[] } {
  const existing = store.listProposals({ profile, status: 'pending', limit: 200 });
  const existingTags = new Set<string>();
  for (const p of existing) {
    const m = /^\[draft:([^\]]+)\]/.exec(p.rationale);
    if (m) existingTags.add(m[1]);
  }
  let created = 0;
  let skippedProtected = 0;
  let skippedDuplicate = 0;
  const proposalIds: number[] = [];

  for (const draft of drafts) {
    if (draft.protectedBlocked) {
      skippedProtected += 1;
      continue;
    }
    if (existingTags.has(draft.id)) {
      skippedDuplicate += 1;
      continue;
    }
    const target = draft.targetHint ?? `advisory/${draft.id}`;
    const newContent = `${draft.proposedAction}\n\nVerification plan:\n${draft.verificationPlan}`;
    const row = store.addProposal({
      level: 1,
      profile,
      target,
      baseHash: createHash('sha256').update(target).digest('hex'),
      baseOwn: false,
      newContent,
      rationale: `[draft:${draft.id}] ${draft.title} — ${draft.evidence}`,
      evidence: { draft, autoApply: false, requiresApproval: true },
      status: 'pending',
      large: false,
      changedLines: newContent.split('\n').length,
      findings: draft.baselineAvailable ? [] : ['baseline_unavailable'],
    });
    existingTags.add(draft.id);
    proposalIds.push(row.id);
    created += 1;
  }

  return { created, skippedProtected, skippedDuplicate, proposalIds };
}

export const PROTECTED_IMPROVEMENT_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:governance|security|trust|authz|guard|seal)(?:\/|$|\.)/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)profiles\/registry\.yaml$/i,
  /policy\.ts$/i,
];

export interface RecurringFailurePattern {
  spanName: string;
  count: number;
  traceIds: string[];
  likelyCause: string;
}

export interface ImprovementProposalDraft {
  id: string;
  source: 'recurring_failure' | 'optimization_advisor';
  title: string;
  targetHint?: string;
  evidence: string;
  proposedAction: string;
  verificationPlan: string;
  risk: 'low' | 'medium' | 'high';
  baselineAvailable: boolean;
  protectedBlocked: boolean;
  /** Controlled self-improvement never applies changes silently. */
  autoApply: false;
  /** Existing trust grants and owner approval remain authoritative. */
  requiresApproval: true;
}

export interface BenchmarkMetrics {
  sampleCount: number;
  p50Ms: number;
  p95Ms: number;
  failureRatePct: number;
  contentionRatePct?: number;
}

export interface BaselineComparison {
  verdict: 'promote_for_approval' | 'reject_regression' | 'inconclusive';
  p50DeltaPct: number;
  p95DeltaPct: number;
  failureRateDeltaPct: number;
  reasons: string[];
  autoApply: false;
  requiresApproval: true;
}

/** Returns true when a target file/path falls under protected governance or security rules. */
export function isProtectedTarget(targetPath: string | undefined): boolean {
  if (!targetPath) return false;
  const normalized = targetPath.replace(/\\/g, '/').trim();
  return PROTECTED_IMPROVEMENT_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Detects recurring failed non-run spans across persisted `RunTrace` records.
 */
export function detectRecurringFailures(traces: RunTrace[], minOccurrences = 2): RecurringFailurePattern[] {
  const counts = new Map<string, { count: number; traceIds: Set<string> }>();
  for (const trace of traces) {
    const failedNames = new Set<string>();
    for (const span of trace.spans) {
      if (span.kind !== 'run' && span.status === 'failed') {
        failedNames.add(span.name);
      }
    }
    for (const name of failedNames) {
      const entry = counts.get(name) ?? { count: 0, traceIds: new Set<string>() };
      entry.count += 1;
      entry.traceIds.add(trace.traceId);
      counts.set(name, entry);
    }
  }

  return [...counts.entries()]
    .filter(([, v]) => v.count >= minOccurrences)
    .map(([spanName, v]) => ({
      spanName,
      count: v.count,
      traceIds: [...v.traceIds],
      likelyCause: spanName.startsWith('tool:')
        ? `Repeated tool failure in ${spanName}; inspect input arguments, permissions, or timeout handling.`
        : `Repeated stage/agent failure in ${spanName}; inspect upstream contract or validation gate.`,
    }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Generates approval-gated `ImprovementProposalDraft` entries from recurring failures and
 * optimization recommendations. Protected targets are explicitly flagged `protectedBlocked: true`.
 */
export function buildImprovementDrafts(opts: {
  traces: RunTrace[];
  recommendations?: OptimizationRecommendation[];
  profile?: HardwarePerformanceProfile;
  minFailureOccurrences?: number;
  targetHints?: Record<string, string>;
}): {
  recurringFailures: RecurringFailurePattern[];
  drafts: ImprovementProposalDraft[];
  blockedCount: number;
} {
  const recurringFailures = detectRecurringFailures(opts.traces, opts.minFailureOccurrences ?? 2);
  const baselineAvailable = (opts.profile?.sampleCount ?? opts.traces.length) >= 5;
  const drafts: ImprovementProposalDraft[] = [];

  for (const pattern of recurringFailures) {
    const targetHint = opts.targetHints?.[pattern.spanName];
    const protectedBlocked = isProtectedTarget(targetHint);
    drafts.push({
      id: `fix:${pattern.spanName}`,
      source: 'recurring_failure',
      title: `Investigate recurring failure in ${pattern.spanName}`,
      ...(targetHint && { targetHint }),
      evidence: `Failed in ${pattern.count} trace(s): ${pattern.traceIds.slice(0, 5).map((id) => id.slice(0, 8)).join(', ')}. ${pattern.likelyCause}`,
      proposedAction: protectedBlocked
        ? `Blocked from automated proposal generation: target '${targetHint}' is a protected governance/security file.`
        : `Draft a minimal fix in an isolated worktree targeting ${pattern.spanName} and reproduce the failure with a focused unit test.`,
      verificationPlan: protectedBlocked
        ? 'Manual owner review required; automated edits are prohibited.'
        : `Run targeted vitest reproduction + full typecheck and compare failure rate against baseline.`,
      risk: protectedBlocked ? 'high' : 'medium',
      baselineAvailable,
      protectedBlocked,
      autoApply: false,
      requiresApproval: true,
    });
  }

  for (const rec of opts.recommendations ?? []) {
    if (rec.id === 'insufficient_telemetry') continue;
    const targetHint = opts.targetHints?.[rec.id];
    const protectedBlocked = isProtectedTarget(targetHint);
    drafts.push({
      id: `opt:${rec.id}`,
      source: 'optimization_advisor',
      title: rec.title,
      ...(targetHint && { targetHint }),
      evidence: rec.evidence,
      proposedAction: protectedBlocked
        ? `Blocked from automated proposal generation: target '${targetHint}' is a protected governance/security file.`
        : rec.recommendedExperiment,
      verificationPlan: protectedBlocked
        ? 'Manual owner review required; automated edits are prohibited.'
        : `Run isolated benchmark/shadow replay and compare p50/p95 latency and failure rate with compareAgainstBaseline().`,
      risk: protectedBlocked ? 'high' : rec.risk,
      baselineAvailable: rec.baselineAvailable,
      protectedBlocked,
      autoApply: false,
      requiresApproval: true,
    });
  }

  return {
    recurringFailures,
    drafts,
    blockedCount: drafts.filter((d) => d.protectedBlocked).length,
  };
}

const pctDelta = (baseline: number, candidate: number): number => {
  if (baseline <= 0) return candidate <= 0 ? 0 : 100;
  return Math.round(((candidate - baseline) / baseline) * 1000) / 10;
};

/**
 * Compares candidate benchmark metrics against a recorded baseline.
 * Never approves automatically — only returns whether the candidate merits owner approval.
 */
export function compareAgainstBaseline(
  baseline: BenchmarkMetrics,
  candidate: BenchmarkMetrics
): BaselineComparison {
  const p50DeltaPct = pctDelta(baseline.p50Ms, candidate.p50Ms);
  const p95DeltaPct = pctDelta(baseline.p95Ms, candidate.p95Ms);
  const failureRateDeltaPct = Math.round((candidate.failureRatePct - baseline.failureRatePct) * 10) / 10;
  const reasons: string[] = [];

  if (baseline.sampleCount < 3 || candidate.sampleCount < 3) {
    reasons.push(`Insufficient samples (baseline n=${baseline.sampleCount}, candidate n=${candidate.sampleCount}; need >=3 each).`);
    return {
      verdict: 'inconclusive',
      p50DeltaPct,
      p95DeltaPct,
      failureRateDeltaPct,
      reasons,
      autoApply: false,
      requiresApproval: true,
    };
  }

  if (failureRateDeltaPct > 0.5) {
    reasons.push(`Failure rate regressed by +${failureRateDeltaPct}% (${baseline.failureRatePct}% -> ${candidate.failureRatePct}%).`);
    return {
      verdict: 'reject_regression',
      p50DeltaPct,
      p95DeltaPct,
      failureRateDeltaPct,
      reasons,
      autoApply: false,
      requiresApproval: true,
    };
  }

  if (p95DeltaPct > 10) {
    reasons.push(`p95 latency regressed by +${p95DeltaPct}% (${baseline.p95Ms}ms -> ${candidate.p95Ms}ms).`);
    return {
      verdict: 'reject_regression',
      p50DeltaPct,
      p95DeltaPct,
      failureRateDeltaPct,
      reasons,
      autoApply: false,
      requiresApproval: true,
    };
  }

  const improved = p95DeltaPct <= -5 || p50DeltaPct <= -5 || failureRateDeltaPct <= -1;
  if (improved) {
    reasons.push(`Improved vs baseline (p50 ${p50DeltaPct}%, p95 ${p95DeltaPct}%, failure rate ${failureRateDeltaPct}%). Ready for owner approval.`);
    return {
      verdict: 'promote_for_approval',
      p50DeltaPct,
      p95DeltaPct,
      failureRateDeltaPct,
      reasons,
      autoApply: false,
      requiresApproval: true,
    };
  }

  reasons.push(`No material change vs baseline (p50 ${p50DeltaPct}%, p95 ${p95DeltaPct}%, failure rate ${failureRateDeltaPct}%).`);
  return {
    verdict: 'inconclusive',
    p50DeltaPct,
    p95DeltaPct,
    failureRateDeltaPct,
    reasons,
    autoApply: false,
    requiresApproval: true,
  };
}
