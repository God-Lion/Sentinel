/**
 * Master Execution Engine (P3): explainable 6-factor priority engine.
 *
 * Weights (initial proposal, configurable):
 *   strategic importance 30% | urgency/deadline 20% | dependencies 20%
 *   expected impact 15% | available resources 10% | risk reduction 5%
 *
 * Priority is not execution order: hard constraints (incomplete prerequisites, required approvals,
 * failed/blocked work) and resource deferral are reported separately and override the score.
 */
import type { DeadlineSource, PriorityAssessment, PriorityFactor, PriorityFactorKey, PriorityWeights } from './planning_types.js';
import { DEFAULT_PRIORITY_WEIGHTS } from './planning_types.js';

export const PRIORITY_FACTOR_LABELS: Record<PriorityFactorKey, string> = {
  strategicImportance: 'Strategic importance',
  urgency: 'Urgency / deadline',
  dependencies: 'Dependencies',
  expectedImpact: 'Expected impact',
  availableResources: 'Available resources',
  riskReduction: 'Risk reduction',
};

const FACTOR_ORDER: readonly PriorityFactorKey[] = [
  'strategicImportance',
  'urgency',
  'dependencies',
  'expectedImpact',
  'availableResources',
  'riskReduction',
];

/** Clamp a finite number to [min, max]; non-finite values fall back to `fallback`. */
export function clampScore(value: number, min = 0, max = 100, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Merge partial weights with defaults and normalise so the effective percentages sum to 100. */
export function resolvePriorityWeights(raw?: Partial<PriorityWeights> | null): PriorityWeights {
  const merged: PriorityWeights = { ...DEFAULT_PRIORITY_WEIGHTS };
  for (const key of FACTOR_ORDER) {
    const value = raw?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) merged[key] = value;
  }
  const total = FACTOR_ORDER.reduce((sum, key) => sum + merged[key], 0);
  if (total <= 0) return { ...DEFAULT_PRIORITY_WEIGHTS };
  if (total === 100) return merged;
  const normalized = {} as PriorityWeights;
  for (const key of FACTOR_ORDER) normalized[key] = round2((merged[key] / total) * 100);
  return normalized;
}

export interface PriorityGoalContext {
  priority: number;
  highImpact: boolean;
  autoQueue: boolean;
  status: string;
}

export interface PriorityProjectContext {
  priority: number;
  dueAt: number | null;
  status: string;
}

export interface PriorityMilestoneContext {
  dueAt: number | null;
  status: string;
}

export interface PriorityDependentContext {
  id: string;
  priority: number;
  highImpact: boolean;
  deadlineAt: number | null;
}

export interface PriorityFactorInput {
  task: {
    id: string;
    priority: number;
    highImpact: boolean;
    riskReduction: number;
    deadlineAt: number | null;
    effectiveDeadlineAt: number | null;
    deadlineSource: DeadlineSource | null;
    estimatedMinutes: number | null;
    status: string;
    acceptanceCriteria: string | null;
  };
  now: number;
  goal?: PriorityGoalContext | null;
  project?: PriorityProjectContext | null;
  milestone?: PriorityMilestoneContext | null;
  dependents: readonly PriorityDependentContext[];
  /** 0-100 availability from the resource context (P5). */
  resourceScore: number;
  resourceNotes: readonly string[];
  /** True when global resources/deferral mean ready work should wait (LATER, not BLOCKED). */
  resourceDeferred: boolean;
  hardConstraints: readonly string[];
  emergency?: boolean;
}

interface FactorResult {
  score: number;
  rationale: string;
}

function tier(priority: number, low: number, normal: number, high: number): number {
  const p = Math.max(0, Math.min(2, Math.round(priority)));
  return [low, normal, high][p];
}

function strategicFactor(input: PriorityFactorInput): FactorResult {
  const parts: string[] = [];
  const taskP = tier(input.task.priority, 15, 35, 60);
  parts.push(`task priority ${input.task.priority} (+${taskP})`);
  let score = taskP;
  if (input.task.highImpact) {
    score += 25;
    parts.push('high-impact task (+25)');
  }
  if (input.goal && input.goal.status !== 'complete') {
    const goalP = tier(input.goal.priority, 0, 10, 20);
    score += goalP;
    parts.push(`goal priority ${input.goal.priority} (+${goalP})`);
    if (input.goal.highImpact) {
      score += 10;
      parts.push('high-impact goal (+10)');
    }
  }
  if (input.project && input.project.status === 'active') {
    const projectP = tier(input.project.priority, 0, 5, 10);
    score += projectP;
    parts.push(`project priority ${input.project.priority} (+${projectP})`);
  }
  return { score: clampScore(score), rationale: parts.join('; ') };
}

function urgencyFactor(input: PriorityFactorInput): FactorResult {
  const deadline = input.task.effectiveDeadlineAt;
  const inherited = input.task.deadlineSource && input.task.deadlineSource !== 'task' ? ` (inherited from ${input.task.deadlineSource})` : '';
  if (input.emergency) return { score: 100, rationale: `emergency declared, urgency forced to 100${deadline ? '' : '; no deadline recorded'}` };
  if (deadline === null) return { score: 10, rationale: 'no deadline recorded' };
  const remainingMs = deadline - input.now;
  if (remainingMs <= 0) {
    const overdueHours = Math.abs(remainingMs) / 3_600_000;
    return { score: 100, rationale: `deadline passed ${round2(overdueHours)}h ago${inherited}` };
  }
  const hours = remainingMs / 3_600_000;
  let score = 15;
  if (hours <= 24) score = 90;
  else if (hours <= 72) score = 70;
  else if (hours <= 168) score = 50;
  else if (hours <= 720) score = 30;
  return { score, rationale: `deadline in ${round2(hours)}h${inherited}` };
}

function dependenciesFactor(input: PriorityFactorInput): FactorResult {
  const dependents = input.dependents;
  if (dependents.length === 0) return { score: 35, rationale: 'no dependent tasks recorded (does not unblock other work)' };
  const maxPriority = Math.max(...dependents.map((d) => clampScore(d.priority, 0, 2, 0)));
  const highImpactCount = dependents.filter((d) => d.highImpact).length;
  let score = 50 + 10 * Math.min(3, dependents.length) + Math.round(maxPriority * 5);
  if (highImpactCount > 0) score += 10;
  const rationale = `unblocks ${dependents.length} direct dependent task(s); max dependent priority ${Math.round(maxPriority)}; high-impact dependents ${highImpactCount}`;
  return { score: clampScore(score), rationale };
}

function impactFactor(input: PriorityFactorInput): FactorResult {
  const parts: string[] = [];
  let score = tier(input.task.priority, 25, 55, 80);
  parts.push(`task priority ${input.task.priority} (${score})`);
  if (input.task.highImpact) {
    score = Math.max(score, 90);
    parts.push('high-impact raises to 90');
  }
  if (input.goal?.autoQueue) {
    score += 5;
    parts.push('auto-queued goal (+5)');
  }
  if (input.task.acceptanceCriteria) parts.push('acceptance criteria recorded');
  return { score: clampScore(score), rationale: parts.join('; ') };
}

function resourceFactor(input: PriorityFactorInput): FactorResult {
  const score = clampScore(input.resourceScore);
  const base = input.resourceNotes.length > 0 ? input.resourceNotes.join('; ') : `resource availability score ${round2(score)}/100`;
  return { score, rationale: input.resourceDeferred ? `${base}; resource deferral active` : base };
}

function riskFactor(input: PriorityFactorInput): FactorResult {
  const raw = input.task.riskReduction;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return { score: 0, rationale: 'risk reduction not recorded (0/100)' };
  const score = clampScore(raw);
  return { score, rationale: `recorded riskReduction=${round2(score)}/100` };
}

const FACTOR_FUNCTIONS: Record<PriorityFactorKey, (input: PriorityFactorInput) => FactorResult> = {
  strategicImportance: strategicFactor,
  urgency: urgencyFactor,
  dependencies: dependenciesFactor,
  expectedImpact: impactFactor,
  availableResources: resourceFactor,
  riskReduction: riskFactor,
};

/**
 * Score one task and return every factor's contribution plus hard constraints.
 * The final score is the sum of score * weightPct / 100 across the six factors (0-100).
 */
export function assessTaskPriority(input: PriorityFactorInput, weightsInput?: Partial<PriorityWeights> | null): PriorityAssessment {
  const weights = resolvePriorityWeights(weightsInput);
  const factors: PriorityFactor[] = [];
  let total = 0;
  for (const key of FACTOR_ORDER) {
    const result = FACTOR_FUNCTIONS[key](input);
    const score = round2(clampScore(result.score));
    const weightPct = weights[key];
    const weightedPoints = round2((score * weightPct) / 100);
    total += weightedPoints;
    factors.push({ key, label: PRIORITY_FACTOR_LABELS[key], weightPct, score, weightedPoints, rationale: result.rationale });
  }
  const score = round2(clampScore(total));
  const hardConstraints = [...input.hardConstraints];
  const executable = hardConstraints.length === 0 && !input.resourceDeferred;
  const constraintText = hardConstraints.length > 0 ? hardConstraints.join(', ') : 'none';
  const rationale =
    `Weighted score ${score}/100 from ${factors.map((f) => `${f.label} ${f.score}x${f.weightPct}%=${f.weightedPoints}`).join('; ')}. ` +
    `Hard constraints: ${constraintText}.${input.resourceDeferred ? ' Resources deferred.' : ''} Priority is not execution order.`;
  return { taskId: input.task.id, score, factors, hardConstraints, executable, rationale };
}
