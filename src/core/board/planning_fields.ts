/**
 * Master Execution Engine: parsing and validation for the new task planning fields
 * (project/milestone links, deadline, recorded estimate, acceptance criteria, risk reduction).
 * Kept separate from `service_ops.ts` so the update path stays inside the complexity budget.
 */
import { ServiceError } from '../server/initiative_service.js';
import { asRecord } from './helpers.js';
import { priorityOf, textOf } from './input.js';
import type { BoardStore, TaskPatch, TaskRecord } from './store.js';

const MAX_ACCEPTANCE_CHARS = 4000;
const MAX_ESTIMATED_MINUTES = 100_000;

export interface PlanningTaskFields {
  projectId: string | null;
  milestoneId: string | null;
  deadlineAt: number | null;
  estimatedMinutes: number | null;
  acceptanceCriteria: string | null;
  riskReduction: number;
}

/** ISO date string or epoch milliseconds; null/'' clears it. */
export function parseDateInput(raw: unknown, field: string): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  throw new ServiceError(400, `${field} must be an ISO date string or epoch milliseconds, or null`);
}

function parseEstimatedMinutes(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > MAX_ESTIMATED_MINUTES) {
    throw new ServiceError(400, `estimatedMinutes must be a number above 0 and at most ${MAX_ESTIMATED_MINUTES}, or null`);
  }
  return Math.round(raw * 100) / 100;
}

function parseAcceptanceCriteria(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') throw new ServiceError(400, 'acceptanceCriteria must be a string or null');
  if (raw.length > MAX_ACCEPTANCE_CHARS) throw new ServiceError(400, `acceptanceCriteria is longer than ${MAX_ACCEPTANCE_CHARS} characters`);
  return raw.trim() || null;
}

function parseRiskReduction(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100) {
    throw new ServiceError(400, 'riskReduction must be a number from 0 to 100');
  }
  return Math.round(raw * 100) / 100;
}

function idOrNull(raw: unknown, field: string): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !raw.trim()) throw new ServiceError(400, `${field} must be a task plan id string or null`);
  return raw.trim();
}

/** Validates project/milestone links against the board hierarchy; derives project from milestone when only that is given. */
export function resolveTaskLinks(
  store: BoardStore,
  projectIdInput: string | null,
  milestoneIdInput: string | null
): { projectId: string | null; milestoneId: string | null } {
  const planning = store.planning();
  let projectId = projectIdInput;
  const milestoneId = milestoneIdInput;
  if (milestoneId !== null) {
    const milestone = planning.getMilestone(milestoneId);
    if (!milestone) throw new ServiceError(400, `Unknown milestone '${milestoneId}'`);
    if (projectId !== null && milestone.projectId !== projectId) {
      throw new ServiceError(400, `Milestone '${milestoneId}' belongs to project '${milestone.projectId}', not '${projectId}'`);
    }
    if (projectId === null) projectId = milestone.projectId;
  }
  if (projectId !== null && !planning.getProject(projectId)) throw new ServiceError(400, `Unknown project '${projectId}'`);
  return { projectId, milestoneId };
}

/** Planning fields for a newly created task. Omitted fields default to unset. */
export function planningFieldsForCreate(store: BoardStore, raw: unknown): PlanningTaskFields {
  const body = asRecord(raw) ?? {};
  const links = resolveTaskLinks(store, idOrNull(body.projectId, 'projectId'), idOrNull(body.milestoneId, 'milestoneId'));
  return {
    ...links,
    deadlineAt: parseDateInput(body.deadlineAt, 'deadlineAt'),
    estimatedMinutes: parseEstimatedMinutes(body.estimatedMinutes),
    acceptanceCriteria: parseAcceptanceCriteria(body.acceptanceCriteria),
    riskReduction: parseRiskReduction(body.riskReduction),
  };
}

/** Applies planning-field changes from an update body to a task patch. Only keys present in the body are touched. */
export function applyPlanningTaskPatch(store: BoardStore, raw: unknown, patch: TaskPatch, task: TaskRecord): void {
  const body = asRecord(raw);
  if (!body) return;
  const touchesLinks = body.projectId !== undefined || body.milestoneId !== undefined;
  if (touchesLinks) {
    const projectInput = body.projectId !== undefined ? idOrNull(body.projectId, 'projectId') : task.projectId;
    const milestoneInput = body.milestoneId !== undefined ? idOrNull(body.milestoneId, 'milestoneId') : task.milestoneId;
    // Clearing the project also unlinks its milestone unless a new milestone was named explicitly
    const effectiveMilestone = body.projectId === null && body.milestoneId === undefined ? null : milestoneInput;
    const links = resolveTaskLinks(store, projectInput, effectiveMilestone);
    patch.projectId = links.projectId;
    patch.milestoneId = links.milestoneId;
  }
  if (body.deadlineAt !== undefined) patch.deadlineAt = parseDateInput(body.deadlineAt, 'deadlineAt');
  if (body.estimatedMinutes !== undefined) patch.estimatedMinutes = parseEstimatedMinutes(body.estimatedMinutes);
  if (body.acceptanceCriteria !== undefined) patch.acceptanceCriteria = parseAcceptanceCriteria(body.acceptanceCriteria);
  if (body.riskReduction !== undefined) patch.riskReduction = parseRiskReduction(body.riskReduction);
}

/** Kept for API paths that receive planning fields in a non-task body (priority helper re-exported for symmetry). */
export function planningPriorityOf(raw: unknown): number {
  return priorityOf(raw);
}

export function planningTextOf(raw: unknown, field: string): string | undefined {
  return textOf(raw, field);
}
