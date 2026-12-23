/**
 * Event Log Integrity Verification, Replay Diagnostics & Dual-Write Shadow Reconciliation.
 *
 * Allows verifying:
 *   - Strict global `seq` continuity and SHA-256 hash chain (`verifyIntegrity`)
 *   - Zero drift between live projection views and genesis replay (`verifyProjectionParity`)
 *   - Shadow dual-write parity against legacy `audit.db` and `board.db` before cutover
 */
import type { BoardStore, TaskRecord } from '../board/store.js';
import type { AuditRow, AuditStore } from '../telemetry/audit_store.js';
import type { BridgePublishResult, EventBusBridge } from './event_bus_bridge.js';
import type { EventStore } from './event_store.js';
import type { ProjectionEngine, TaskProjectionState } from './projection_engine.js';
import {
  EVENT_GENESIS_HASH,
  canonicalJson,
  computeEventHash,
  type SentinelEventRecord,
} from './types.js';

export interface IntegrityReport {
  ok: boolean;
  checked: number;
  lastSeq: number;
  brokenAtSeq?: number;
  reason?: string;
}

export interface ProjectionParityReport {
  ok: boolean;
  checkedAggregates: number;
  driftedAggregates: string[];
}

export interface ShadowParityReport {
  ok: boolean;
  sourceCount: number;
  eventCount: number;
  missingIds: string[];
  extraIds: string[];
  mismatchedIds: string[];
}

/** Verifies contiguous `seq` numbering and end-to-end SHA-256 hash chaining using bounded batches. */
export function verifyIntegrity(store: EventStore, batchSize = 500): IntegrityReport {
  let cursor = 0;
  let expectedSeq = 1;
  let expectedPrevHash = EVENT_GENESIS_HASH;
  let checked = 0;

  while (true) {
    const batch = store.readAfter(cursor, batchSize);
    if (batch.length === 0) break;

    for (const record of batch) {
      if (record.seq !== expectedSeq) {
        return {
          ok: false,
          checked,
          lastSeq: cursor,
          brokenAtSeq: record.seq,
          reason: `Sequence gap: expected seq ${expectedSeq}, found ${record.seq}`,
        };
      }
      if (record.prevHash !== expectedPrevHash) {
        return {
          ok: false,
          checked,
          lastSeq: cursor,
          brokenAtSeq: record.seq,
          reason: `prevHash mismatch at seq ${record.seq}`,
        };
      }
      const recomputed = computeEventHash({
        seq: record.seq,
        eventId: record.eventId,
        payloadJson: record.payloadJson,
        prevHash: record.prevHash,
      });
      if (recomputed !== record.hash) {
        return {
          ok: false,
          checked,
          lastSeq: cursor,
          brokenAtSeq: record.seq,
          reason: `hash mismatch at seq ${record.seq}`,
        };
      }
      expectedPrevHash = record.hash;
      expectedSeq += 1;
      cursor = record.seq;
      checked += 1;
    }
  }

  return { ok: true, checked, lastSeq: cursor };
}

export function replayCorrelation(store: EventStore, correlationId: string): SentinelEventRecord[] {
  return store.readByCorrelation(correlationId);
}

export function replayFromSeq(
  store: EventStore,
  fromSeq: number,
  limit = 500
): SentinelEventRecord[] {
  const after = Math.max(0, Math.floor(fromSeq) - 1);
  return store.readAfter(after, limit);
}

/**
 * Rebuilds every aggregate referenced in `projectionName` straight from genesis in `store`
 * and checks byte-for-byte canonical JSON parity against the live in-memory projection state.
 */
export function verifyProjectionParity(
  store: EventStore,
  engine: ProjectionEngine,
  projectionName: string,
  batchSize = 500
): ProjectionParityReport {
  const projection = engine.getRegistration(projectionName);
  if (!projection) {
    throw new Error(`Projection "${projectionName}" is not registered.`);
  }
  const types = new Set(projection.aggregateTypes);
  const rebuilt = new Map<string, unknown>();

  let cursor = 0;
  while (true) {
    const batch = store.readAfter(cursor, batchSize);
    if (batch.length === 0) break;
    for (const event of batch) {
      cursor = event.seq;
      if (!types.has(event.aggregateType)) continue;
      const key = event.aggregateId;
      const current = rebuilt.has(key) ? rebuilt.get(key) : projection.initialState(key);
      const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
      rebuilt.set(key, projection.apply(current, event, payload));
    }
  }

  const live = engine.listStates(projectionName);
  const allIds = new Set<string>([...rebuilt.keys(), ...live.keys()]);
  const driftedAggregates: string[] = [];
  for (const id of Array.from(allIds).sort()) {
    const expectedJson = rebuilt.has(id) ? canonicalJson(rebuilt.get(id)) : '<missing>';
    const actualJson = live.has(id) ? canonicalJson(live.get(id)) : '<missing>';
    if (expectedJson !== actualJson) {
      driftedAggregates.push(id);
    }
  }

  return {
    ok: driftedAggregates.length === 0,
    checkedAggregates: allIds.size,
    driftedAggregates,
  };
}

// ============================================================================
// Dual-Write Shadow Mirroring & Cutover Parity Verification
// ============================================================================

export type ShadowBoardEventType =
  | 'task.created'
  | 'task.status_changed'
  | 'task.updated'
  | 'task.removed';

/**
 * Fail-safe shadow writer mirroring legacy `audit.db` and `board.db` mutations
 * into `EventBusBridge` without ever interrupting primary writes.
 */
export class ShadowEventWriter {
  constructor(
    private readonly bridge: EventBusBridge,
    private readonly onError?: (source: 'audit' | 'board', err: unknown) => void
  ) {}

  async mirrorAuditRow(row: AuditRow): Promise<BridgePublishResult | undefined> {
    try {
      return await this.bridge.publish({
        idempotencyKey: `audit:${row.id}:${row.hash}`,
        aggregateType: 'pipeline_run',
        aggregateId: row.runId,
        eventType: 'audit.recorded',
        correlationId: row.runId,
        payload: {
          auditId: row.id,
          tenantId: row.tenantId,
          workflowName: row.workflowName,
          actorId: row.actorId,
          tokenCount: row.tokenCount,
          durationMs: row.durationMs,
          timestamp: row.timestamp,
          auditHash: row.hash,
          taskTree: row.taskTree,
        },
      });
    } catch (err) {
      this.onError?.('audit', err);
      return undefined;
    }
  }

  async mirrorBoardTask(
    task: TaskRecord,
    eventType: ShadowBoardEventType
  ): Promise<BridgePublishResult | undefined> {
    try {
      return await this.bridge.publish({
        idempotencyKey: `board:${task.id}:rev:${task.revision}:${eventType}`,
        aggregateType: 'task',
        aggregateId: task.id,
        eventType,
        correlationId: task.rootTaskId,
        payload: {
          id: task.id,
          app: task.app,
          title: task.title,
          status: task.status,
          tokensSpent: task.tokensSpent,
          costUsd: task.costUsd,
          revision: task.revision,
        },
      });
    } catch (err) {
      this.onError?.('board', err);
      return undefined;
    }
  }
}

/** Verifies shadow-mode parity between legacy `AuditStore` (`audit.db`) and `EventStore`. */
export function reconcileShadowAudit(
  eventStore: EventStore,
  auditStore: AuditStore,
  limit = 1000
): ShadowParityReport {
  const sourceRows = auditStore.recent({ limit });
  const sourceMap = new Map<string, string>();
  for (const row of sourceRows) {
    sourceMap.set(String(row.id), row.hash);
  }

  const eventMap = new Map<string, string>();
  let cursor = 0;
  while (true) {
    const batch = eventStore.readAfter(cursor, 500);
    if (batch.length === 0) break;
    for (const event of batch) {
      cursor = event.seq;
      if (event.eventType !== 'audit.recorded') continue;
      const payload = JSON.parse(event.payloadJson) as { auditId?: number; auditHash?: string };
      if (typeof payload.auditId === 'number' && typeof payload.auditHash === 'string') {
        eventMap.set(String(payload.auditId), payload.auditHash);
      }
    }
  }

  const missingIds: string[] = [];
  const mismatchedIds: string[] = [];
  for (const [id, hash] of sourceMap.entries()) {
    if (!eventMap.has(id)) missingIds.push(id);
    else if (eventMap.get(id) !== hash) mismatchedIds.push(id);
  }
  const extraIds = Array.from(eventMap.keys()).filter((id) => !sourceMap.has(id));

  return {
    ok: missingIds.length === 0 && extraIds.length === 0 && mismatchedIds.length === 0,
    sourceCount: sourceMap.size,
    eventCount: eventMap.size,
    missingIds: missingIds.sort(),
    extraIds: extraIds.sort(),
    mismatchedIds: mismatchedIds.sort(),
  };
}

/** Verifies shadow-mode parity between legacy `BoardStore` (`board.db`) and projected `task_board` state. */
export function reconcileShadowBoard(
  _eventStore: EventStore,
  boardStore: BoardStore,
  engine: ProjectionEngine
): ShadowParityReport {
  engine.catchUp('task_board');
  const sourceTasks = boardStore.list();
  const sourceMap = new Map<string, TaskRecord>();
  for (const task of sourceTasks) {
    sourceMap.set(task.id, task);
  }

  const projectedAll = engine.listStates<TaskProjectionState>('task_board');
  const projectedActive = new Map<string, TaskProjectionState>();
  for (const [id, state] of projectedAll.entries()) {
    if (!state.removed) projectedActive.set(id, state);
  }

  const missingIds: string[] = [];
  const mismatchedIds: string[] = [];
  for (const [id, task] of sourceMap.entries()) {
    const proj = projectedActive.get(id);
    if (!proj) {
      missingIds.push(id);
      continue;
    }
    const costMatch = Math.abs(proj.costUsd - task.costUsd) < 1e-9;
    if (
      proj.app !== task.app ||
      proj.title !== task.title ||
      proj.status !== task.status ||
      !costMatch
    ) {
      mismatchedIds.push(id);
    }
  }
  const extraIds = Array.from(projectedActive.keys()).filter((id) => !sourceMap.has(id));

  return {
    ok: missingIds.length === 0 && extraIds.length === 0 && mismatchedIds.length === 0,
    sourceCount: sourceMap.size,
    eventCount: projectedActive.size,
    missingIds: missingIds.sort(),
    extraIds: extraIds.sort(),
    mismatchedIds: mismatchedIds.sort(),
  };
}
