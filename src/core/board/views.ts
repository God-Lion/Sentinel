/** How a task is shown: to the API, and as the initiative that runs it. */
import type { RunUsage } from '../server/app.js';
import type { TaskRecord } from './store.js';
import type { BoardTask } from './types.js';
import { OPERATOR_ORIGINS } from './limits.js';
import { iso } from './helpers.js';
import { requireChangesFor } from './defaults.js';

/** A task as the API shows it. */
export function toView(record: TaskRecord): BoardTask {
  return {
    id: record.id,
    app: record.app,
    title: record.title,
    description: record.description,
    status: record.status,
    assignee: record.assignee,
    priority: record.priority,
    highImpact: record.highImpact,
    ...(record.autonomous && !record.highImpact && { autonomous: true }),
    ...((record as any).governanceMode ? { governanceMode: (record as any).governanceMode } : { governanceMode: record.autonomous && !record.highImpact ? 'autonomous' : 'dual' }),
    ...((record as any).approverRole && { approverRole: (record as any).approverRole }),
    ...((record as any).approvalLabel && { approvalLabel: (record as any).approvalLabel }),
    targetDirectory: record.targetDirectory,
    ...(record.workspaceRoot && { workspaceRoot: record.workspaceRoot }),
    budgetUsd: record.budgetUsd,
    ...(record.verificationCommands?.length && { verificationCommands: record.verificationCommands }),
    ...(requireChangesFor(record) && { requireChanges: true }),
    ...(record.readOnly && { readOnly: true }),
    ...(record.referenceArtifactIds?.length && { referenceArtifactIds: record.referenceArtifactIds }),
    ...(record.envProbes?.length && { envProbes: record.envProbes }),
    origin: record.origin,
    createdBy: record.createdBy,
    parentTaskId: record.parentTaskId,
    rootTaskId: record.rootTaskId,
    depth: record.depth,
    sourceArtifactIds: record.sourceArtifactIds,
    ...(record.goalId && { goalId: record.goalId }),
    ...(record.projectId && { projectId: record.projectId }),
    ...(record.milestoneId && { milestoneId: record.milestoneId }),
    deadlineAt: iso(record.deadlineAt ?? null) ?? null,
    estimatedMinutes: record.estimatedMinutes ?? null,
    acceptanceCriteria: record.acceptanceCriteria ?? null,
    riskReduction: record.riskReduction ?? 0,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    startedAt: iso(record.startedAt),
    finishedAt: iso(record.finishedAt),
    ...(record.note && { note: record.note }),
    ...(record.result && { result: record.result }),
    artifactIds: record.artifactIds,
    totalTokens: record.tokensSpent,
    costUsd: record.costUsd,
  };
}

/** The initiative a task runs as. The id is the task's, so a run and its artifacts can always be traced back to the card. */
export function toInitiative(task: TaskRecord): Record<string, unknown> {
  const operator = OPERATOR_ORIGINS.includes(task.origin);
  return {
    initiativeId: task.id,
    title: task.title,
    description: task.description,
    requestedBy: operator ? 'Studio Orchestrator Operator' : task.createdBy,
    isHighImpact: task.highImpact,
    // Sign-off wins, and only a person's own waiver counts
    ...(operator && (task.autonomous || (task as any).governanceMode === 'autonomous') && !task.highImpact && { autonomousDelegation: true }),
    allocatedBudgetUsd: task.budgetUsd,
    targetDirectory: task.targetDirectory,
    ...(task.workspaceRoot && { workspaceRoot: task.workspaceRoot }),
    ...(task.verificationCommands?.length && { verificationCommands: task.verificationCommands }),
    ...(requireChangesFor(task) && { requireChanges: true }),
    ...(task.readOnly && { readOnly: true }),
    ...(task.referenceArtifactIds?.length && { referenceArtifactIds: task.referenceArtifactIds }),
    // The team's pipeline is what runs without an assignee; only one agent on its own changes how the run is made
    ...(task.assignee?.kind === 'agent' && { assignee: task.assignee }),
  };
}

/**
 * What a run cost: the tokens of providers with a price at that price (a local model costs nothing), the rest at the board's flat
 * rate. A usage with no price information (a run from before prices, a test double) is all at the flat rate, as it always was.
 */
export function runCostUsd(usage: RunUsage | undefined, flatUsdPerMTok: number): number {
  if (!usage) return 0;
  if (usage.pricedUsd === undefined) return (usage.totalTokens / 1_000_000) * flatUsdPerMTok;
  return usage.pricedUsd + ((usage.unpricedTokens ?? 0) / 1_000_000) * flatUsdPerMTok;
}
