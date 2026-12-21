import { ServiceError } from '../server/initiative_service.js';
import { asRecord, titleFrom } from './helpers.js';
import { MAX_DESCRIPTION_CHARS, MAX_TITLE_CHARS, NO_DECISION_NOTE } from './limits.js';
import type { BoardStore } from './store.js';
import type { NewTaskRecord } from './store_types.js';
import type { TaskResult, TaskStatus } from './types.js';

export interface ImportTasksDeps {
  store: BoardStore;
  isActive: (id: string) => boolean;
  clock: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
  notifyQueueChanged: () => void;
}

const VALID_IMPORT_STATUSES = new Set(['backlog', 'running', 'awaiting_approval', 'done', 'failed']);

function stringArrayOrNull(raw: unknown): string[] | null {
  return Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string') : null;
}

function normalizeImportedRecord(
  app: string,
  id: string,
  old: Record<string, unknown>,
  isActive: (id: string) => boolean
): NewTaskRecord {
  let status = (VALID_IMPORT_STATUSES.has(String(old.status)) ? old.status : 'backlog') as TaskStatus;
  let note = typeof old.note === 'string' ? old.note : null;
  if (status === 'running') {
    status = 'backlog';
    note = 'Was running when the board moved to the server. Run it again when you are ready.';
  } else if (status === 'awaiting_approval' && !isActive(id)) {
    status = 'failed';
    note = NO_DECISION_NOTE;
  }
  const highImpact = old.highImpact === true;
  const description = String(old.description);
  const title = typeof old.title === 'string' && old.title.trim() ? old.title.trim().slice(0, MAX_TITLE_CHARS) : titleFrom(description);
  const startedMs = Date.parse(String(old.startedAt));
  return {
    id,
    app,
    title,
    description: description.slice(0, MAX_DESCRIPTION_CHARS),
    status,
    assignee: null,
    priority: 1,
    highImpact,
    autonomous: old.autonomous === true && !highImpact,
    targetDirectory: typeof old.targetDirectory === 'string' ? old.targetDirectory : 'src',
    workspaceRoot: null,
    budgetUsd: typeof old.budgetUsd === 'number' && old.budgetUsd >= 0 ? old.budgetUsd : 25000,
    verificationCommands: stringArrayOrNull(old.verificationCommands),
    requireChanges: old.requireChanges === true,
    readOnly: old.readOnly === true,
    referenceArtifactIds: stringArrayOrNull(old.referenceArtifactIds),
    origin: 'import',
    createdBy: 'operator',
    parentTaskId: null,
    rootTaskId: id,
    depth: 0,
    sourceArtifactIds: [],
    fingerprint: null,
    createdByRunId: null,
    note,
    result: (asRecord(old.result) as unknown as TaskResult | undefined) ?? null,
    artifactIds: stringArrayOrNull(old.artifactIds) ?? [],
    startedAt: Number.isFinite(startedMs) ? startedMs : null,
  };
}

/** Imports a batch of exported tasks idempotently (skipping already-existing or invalid IDs). */
export function importBoardTasks(
  deps: ImportTasksDeps,
  app: string,
  raw: unknown
): { imported: number; skipped: number } {
  if (!Array.isArray(raw)) throw new ServiceError(400, 'tasks must be an array');
  const now = deps.clock();
  let imported = 0;
  let skipped = 0;

  for (const item of raw.slice(0, 1000)) {
    const old = asRecord(item);
    const id = typeof old?.id === 'string' ? old.id : '';
    if (!old || !/^TASK-[A-Z0-9]+$/.test(id) || typeof old.description !== 'string' || deps.store.get(id)) {
      skipped++;
      continue;
    }
    const created = Date.parse(String(old.createdAt));
    const record = normalizeImportedRecord(app, id, old, deps.isActive);
    deps.store.insert(record, now, Number.isFinite(created) ? created : now);
    imported++;
  }

  if (imported > 0) {
    deps.log('info', `imported ${imported} task(s) from the browser's board`);
    deps.notifyQueueChanged();
  }
  return { imported, skipped };
}
