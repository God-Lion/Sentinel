/**
 * Extracted validation and environment-probe helpers for `BoardService` so `service.ts` stays within the complexity budget.
 */
import { ServiceError, type ApprovalDecisionInput } from '../server/initiative_service.js';
import type { Alerts } from './alerts.js';
import { MAX_CONCURRENT_TASKS_LIMIT } from './concurrency.js';
import { parseEnvProbes, runEnvProbes, type EnvProbeResult } from './env_probe.js';
import { asRecord } from './helpers.js';
import { budgetOf, costLimitOf, listOf, openStatusOf, priorityOf, textOf } from './input.js';
import { MAX_DESCRIPTION_CHARS, MAX_TITLE_CHARS, MS_PER_MINUTE } from './limits.js';
import type { BoardStore, TaskPatch, TaskRecord } from './store.js';
import { DEFAULT_BOARD_SETTINGS, type Assignee, type BoardSettings } from './types.js';

export function validateBoardSettingsPatch(raw: unknown): Partial<BoardSettings> {
  const body = asRecord(raw);
  if (!body) throw new ServiceError(400, 'Body must be a JSON object');
  const patch: Partial<BoardSettings> = {};
  for (const key of Object.keys(DEFAULT_BOARD_SETTINGS) as Array<keyof BoardSettings>) {
    if (body[key] === undefined) continue;
    const fallback = DEFAULT_BOARD_SETTINGS[key];
    if (typeof body[key] !== typeof fallback) throw new ServiceError(400, `${key} must be a ${typeof fallback}`);
    if (typeof fallback === 'number') {
      const value = body[key] as number;
      if (!Number.isFinite(value) || value < 0) throw new ServiceError(400, `${key} must be a number of 0 or more`);
      if (key === 'maxConcurrentTasks' && (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENT_TASKS_LIMIT)) {
        throw new ServiceError(400, `maxConcurrentTasks must be a whole number from 1 to ${MAX_CONCURRENT_TASKS_LIMIT}`);
      }
    }
    (patch as Record<string, unknown>)[key] = body[key];
  }
  return patch;
}

function applyTextFields(body: Record<string, unknown>, patch: TaskPatch): void {
  if (body.title !== undefined) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > MAX_TITLE_CHARS) throw new ServiceError(400, `title must be 1-${MAX_TITLE_CHARS} characters`);
    patch.title = title;
  }
  if (body.description !== undefined) {
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (!description || description.length > MAX_DESCRIPTION_CHARS) throw new ServiceError(400, `description must be 1-${MAX_DESCRIPTION_CHARS} characters`);
    patch.description = description;
  }
}

export function buildTaskUpdatePatch(
  body: Record<string, unknown>,
  task: TaskRecord,
  resolveAssignee: (app: string, raw: unknown) => Assignee | null
): TaskPatch {
  const patch: TaskPatch = {};
  applyTextFields(body, patch);
  if (body.priority !== undefined) patch.priority = priorityOf(body.priority);
  if (body.targetDirectory !== undefined) patch.targetDirectory = textOf(body.targetDirectory, 'targetDirectory') ?? task.targetDirectory;
  if (body.workspaceRoot !== undefined) patch.workspaceRoot = textOf(body.workspaceRoot, 'workspaceRoot') ?? null;
  if (body.budgetUsd !== undefined) patch.budgetUsd = budgetOf(body.budgetUsd);
  if (body.referenceArtifactIds !== undefined) patch.referenceArtifactIds = listOf(body.referenceArtifactIds, 'referenceArtifactIds');
  if (body.requireChanges !== undefined) {
    const required = body.requireChanges === true;
    patch.requireChanges = required;
    patch.readOnly = !required;
  }
  if (body.readOnly !== undefined) {
    const readOnly = body.readOnly === true;
    patch.readOnly = readOnly;
    if (readOnly) patch.requireChanges = false;
  }
  if (body.envProbes !== undefined) patch.envProbes = parseEnvProbes(body.envProbes);
  if (body.assignee !== undefined) patch.assignee = resolveAssignee(task.app, body.assignee);

  if (body.highImpact !== undefined) patch.highImpact = body.highImpact === true;
  if (patch.highImpact) patch.autonomous = false;
  else if (body.autonomous !== undefined) patch.autonomous = body.autonomous === true && !(patch.highImpact ?? task.highImpact);

  if (body.status !== undefined) {
    patch.status = openStatusOf(body.status);
    patch.note = null;
  }
  const assignee = patch.assignee !== undefined ? patch.assignee : task.assignee;
  if ((patch.status ?? task.status) === 'todo' && !assignee) {
    if (body.status === 'todo' || patch.assignee === undefined) patch.assignee = { kind: 'team' };
    else patch.status = 'backlog';
  }
  return patch;
}

export function raiseEnvBlockedAlert(alerts: Alerts | undefined, task: Pick<TaskRecord, 'id' | 'title'>, reason: string): void {
  alerts?.raise({
    key: `env-blocked:${task.id}`,
    kind: 'env_blocked',
    severity: 'warning',
    title: `'${task.title}' (${task.id}) is blocked by the environment`,
    detail: reason,
  });
}

export async function runPreFlightEnvProbes(
  store: BoardStore,
  task: TaskRecord,
  alerts: Alerts | undefined,
  clock: () => number,
  log: (level: 'info' | 'warn', message: string) => void
): Promise<EnvProbeResult | null> {
  if (!task.envProbes?.length) return null;
  const result = await runEnvProbes(task.envProbes);
  if (result.ok) {
    alerts?.resolve(`env-blocked:${task.id}`);
    return result;
  }
  const now = clock();
  const note = `Pre-flight environment check failed: ${result.summary}`;
  store.update(task.id, { status: 'blocked_by_env', note, finishedAt: now }, now);
  raiseEnvBlockedAlert(alerts, task, note);
  log('warn', `'${task.title}' (${task.id}) parked in blocked_by_env: ${result.summary}`);
  return result;
}

export function parseApprovalDecision(raw: unknown, usdPerMillionTokens: number): ApprovalDecisionInput {
  const body = asRecord(raw);
  const verdict = body?.decision;
  if (verdict !== 'APPROVED' && verdict !== 'REJECTED' && verdict !== 'REVISION_REQUESTED') {
    throw new ServiceError(400, "decision must be 'APPROVED', 'REJECTED', or 'REVISION_REQUESTED'");
  }
  const guidance = typeof body?.guidance === 'string' ? body.guidance : undefined;
  const justification = typeof body?.justification === 'string' ? body.justification : undefined;
  if (verdict === 'REVISION_REQUESTED' && !(guidance ?? justification ?? '').trim()) {
    throw new ServiceError(400, 'guidance or justification is required when requesting a revision');
  }
  return {
    decision: verdict,
    decidedBy: typeof body?.decidedBy === 'string' ? body.decidedBy : 'Human Reviewer (Verified)',
    ...(justification !== undefined && { justification }),
    ...(guidance !== undefined && { guidance }),
    ...costLimitOf(body?.maxCostUsd, usdPerMillionTokens),
  };
}

export function raiseApprovalWaitingAlert(
  alerts: Alerts | undefined,
  task: Pick<TaskRecord, 'id' | 'title'>,
  note: string,
  reminderMinutes: number
): void {
  alerts?.raise({
    key: `approval:${task.id}`,
    kind: 'approval_waiting',
    severity: 'warning',
    title: `'${task.title}' (${task.id}) is waiting for approval`,
    detail: note,
    ...(reminderMinutes > 0 && { repeatAfterMs: reminderMinutes * MS_PER_MINUTE }),
  });
}
