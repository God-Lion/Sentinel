/**
 * Stage-level checkpointing for long multi-agent workflows.
 *
 * Persists each completed stage's deliverable inside `ctx.state` (which `SuspendedRunDB` saves on disk)
 * so an interrupted or mid-run failed initiative can resume from the last completed stage instead of
 * re-paying for stages that already succeeded. Remediation `repeat` iterations always execute fresh.
 */
import { createHash } from 'node:crypto';
import type { NodeContext } from '@google/adk';
import type { Scope } from './expr.js';

export const RUN_STORE_KIND_KEY = 'system:run_store_kind';
export const CHECKPOINT_STATE_KEY = (runId: string) => `system:checkpoint:${runId}`;
export const CHECKPOINT_SCHEMA_VERSION = 1;

export interface StageCheckpointEntry {
  output: unknown;
  durationMs: number;
  completedAt: number;
}

export interface StageCheckpoint {
  version?: number;
  workflowId: string;
  completedStages: Record<string, StageCheckpointEntry>;
  updatedAt: number;
  /** SHA-256 integrity digest over `{ workflowId, completedStages }` so truncated/corrupt checkpoints are rejected safely. */
  checksum?: string;
}

export function computeCheckpointChecksum(workflowId: string, completedStages: Record<string, StageCheckpointEntry>): string {
  return createHash('sha256').update(JSON.stringify({ workflowId, completedStages })).digest('hex');
}

/** True when a stage runs in the top-level recorded flow (never inside a remediation `repeat` retry or `force` pass). */
export function canReuseStageCheckpoint(scope: Scope, force: boolean, record: boolean): boolean {
  if (!record || force) return false;
  const iteration = (scope.loop as { iteration?: number } | undefined)?.iteration ?? 0;
  return iteration === 0;
}

/** Reads the saved checkpoint for `runId` if it matches `workflowId` and passes integrity verification. */
export function readCheckpoint(ctx: NodeContext, runId: string, workflowId: string): StageCheckpoint | undefined {
  if (!runId) return undefined;
  const raw = ctx.state.get(CHECKPOINT_STATE_KEY(runId)) as StageCheckpoint | undefined;
  if (!raw || raw.workflowId !== workflowId || typeof raw.completedStages !== 'object' || raw.completedStages === null) {
    return undefined;
  }
  if (typeof raw.checksum !== 'string' || raw.checksum.length === 0) {
    return undefined;
  }
  const expected = computeCheckpointChecksum(raw.workflowId, raw.completedStages);
  if (raw.checksum !== expected) return undefined;
  return raw;
}

/** Records a completed stage's output atomically into `ctx.state` with an integrity checksum and notifies persistence. */
export async function saveStageCheckpoint(
  ctx: NodeContext,
  runId: string,
  workflowId: string,
  stageId: string,
  output: unknown,
  durationMs: number,
  onSave?: () => void
): Promise<void> {
  if (!runId) return;
  const existing = readCheckpoint(ctx, runId, workflowId);
  const completedStages: Record<string, StageCheckpointEntry> = {
    ...(existing?.completedStages ?? {}),
    [stageId]: { output, durationMs, completedAt: Date.now() },
  };
  const next: StageCheckpoint = {
    version: CHECKPOINT_SCHEMA_VERSION,
    workflowId,
    completedStages,
    updatedAt: Date.now(),
    checksum: computeCheckpointChecksum(workflowId, completedStages),
  };
  await ctx.state.set(CHECKPOINT_STATE_KEY(runId), next);
  onSave?.();
}

/** Clears any saved stage checkpoint for `runId` (used before human-steered revision passes). */
export function clearStageCheckpoint(state: Map<string, unknown>, runId: string): void {
  if (!runId) return;
  state.delete(CHECKPOINT_STATE_KEY(runId));
}
