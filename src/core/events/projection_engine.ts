/**
 * Deterministic Projection Engine & Periodic Aggregate Snapshots.
 *
 * Consumes committed events (`seq > checkpoint`) from `EventStore` to maintain
 * materialized views, write periodic snapshots to `event_snapshots`, and rebuild
 * any aggregate from its latest snapshot + tail events only.
 */
import type { EventStore } from './event_store.js';
import type { SentinelAggregateType, SentinelEventRecord } from './types.js';

export interface AggregateProjection<TState> {
  readonly name: string;
  readonly aggregateTypes: readonly SentinelAggregateType[];
  readonly snapshotEvery?: number;
  initialState(aggregateId: string): TState;
  apply(state: TState, event: SentinelEventRecord, payload: Record<string, unknown>): TState;
}

export interface CatchUpReport {
  processed: number;
  lastSeq: number;
  snapshotsWritten: number;
}

export interface RebuildResult<TState> {
  state: TState;
  fromSnapshotVersion: number;
  replayedEvents: number;
}

interface RegisteredProjection {
  projection: AggregateProjection<any>;
  types: ReadonlySet<SentinelAggregateType>;
  snapshotEvery: number;
  states: Map<string, any>;
}

const DEFAULT_SNAPSHOT_EVERY = 100;

export class ProjectionEngine {
  private readonly registry = new Map<string, RegisteredProjection>();
  private readonly now: () => number;

  constructor(
    private readonly store: EventStore,
    options: { now?: () => number } = {}
  ) {
    this.now = options.now ?? Date.now;
  }

  register<TState>(projection: AggregateProjection<TState>): void {
    this.registry.set(projection.name, {
      projection,
      types: new Set(projection.aggregateTypes),
      snapshotEvery: Math.max(1, projection.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY),
      states: new Map(),
    });
  }

  getRegistration(name: string): AggregateProjection<any> | undefined {
    return this.registry.get(name)?.projection;
  }

  /** Catches up one named projection or all registered projections from their persisted checkpoints. */
  catchUp(projectionName?: string, batchSize = 500): Record<string, CatchUpReport> {
    const targets = projectionName
      ? [this.requireEntry(projectionName)]
      : Array.from(this.registry.values());

    const reports: Record<string, CatchUpReport> = {};
    for (const entry of targets) {
      reports[entry.projection.name] = this.catchUpOne(entry, batchSize);
    }
    return reports;
  }

  private catchUpOne(entry: RegisteredProjection, batchSize: number): CatchUpReport {
    const name = entry.projection.name;
    let cursor = this.store.getCheckpoint(name);
    let processed = 0;
    let snapshotsWritten = 0;

    while (true) {
      const batch = this.store.readAfter(cursor, batchSize);
      if (batch.length === 0) break;

      for (const event of batch) {
        cursor = event.seq;
        if (!entry.types.has(event.aggregateType)) continue;

        const key = event.aggregateId;
        const current = entry.states.has(key)
          ? entry.states.get(key)
          : entry.projection.initialState(key);
        const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
        const next = entry.projection.apply(current, event, payload);
        entry.states.set(key, next);
        processed += 1;

        if (event.version % entry.snapshotEvery === 0) {
          this.store.saveSnapshot({
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            lastSeq: event.seq,
            version: event.version,
            stateJson: JSON.stringify(next),
            createdAtMs: this.now(),
          });
          snapshotsWritten += 1;
        }
      }

      this.store.setCheckpoint(name, cursor, this.now());
    }

    return { processed, lastSeq: cursor, snapshotsWritten };
  }

  getState<TState>(projectionName: string, aggregateId: string): TState | undefined {
    const entry = this.requireEntry(projectionName);
    return entry.states.get(aggregateId) as TState | undefined;
  }

  listStates<TState>(projectionName: string): Map<string, TState> {
    const entry = this.requireEntry(projectionName);
    return new Map(entry.states as Map<string, TState>);
  }

  /**
   * Rebuilds a single aggregate starting from its latest persisted snapshot (if any)
   * and replaying only tail events with `version > snapshot.version`.
   */
  rebuildAggregate<TState>(
    projectionName: string,
    aggregateType: SentinelAggregateType,
    aggregateId: string
  ): RebuildResult<TState> {
    const entry = this.requireEntry(projectionName);
    const snapshot = this.store.getLatestSnapshot(aggregateType, aggregateId);
    let state: TState = snapshot
      ? (JSON.parse(snapshot.stateJson) as TState)
      : (entry.projection.initialState(aggregateId) as TState);
    const fromSnapshotVersion = snapshot?.version ?? 0;

    const tail = this.store.readAggregate(aggregateType, aggregateId, fromSnapshotVersion);
    for (const event of tail) {
      const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
      state = entry.projection.apply(state, event, payload) as TState;
    }

    return {
      state,
      fromSnapshotVersion,
      replayedEvents: tail.length,
    };
  }

  private requireEntry(name: string): RegisteredProjection {
    const entry = this.registry.get(name);
    if (!entry) {
      throw new Error(`Projection "${name}" is not registered.`);
    }
    return entry;
  }
}

// ============================================================================
// Built-in Reference Projections
// ============================================================================

export interface TaskProjectionState {
  id: string;
  app: string;
  title: string;
  status: string;
  tokensSpent: number;
  costUsd: number;
  revision: number;
  removed: boolean;
  lastSeq: number;
}

export function createTaskProjection(snapshotEvery = 100): AggregateProjection<TaskProjectionState> {
  return {
    name: 'task_board',
    aggregateTypes: ['task'],
    snapshotEvery,
    initialState: (aggregateId) => ({
      id: aggregateId,
      app: '',
      title: '',
      status: 'unknown',
      tokensSpent: 0,
      costUsd: 0,
      revision: 0,
      removed: false,
      lastSeq: 0,
    }),
    apply: (state, event, payload) => {
      if (event.eventType === 'task.removed') {
        return {
          ...state,
          removed: true,
          revision: typeof payload.revision === 'number' ? payload.revision : state.revision,
          lastSeq: event.seq,
        };
      }
      if (
        event.eventType === 'task.created' ||
        event.eventType === 'task.status_changed' ||
        event.eventType === 'task.updated'
      ) {
        return {
          ...state,
          app: typeof payload.app === 'string' ? payload.app : state.app,
          title: typeof payload.title === 'string' ? payload.title : state.title,
          status: typeof payload.status === 'string' ? payload.status : state.status,
          tokensSpent:
            typeof payload.tokensSpent === 'number' ? payload.tokensSpent : state.tokensSpent,
          costUsd: typeof payload.costUsd === 'number' ? payload.costUsd : state.costUsd,
          revision: typeof payload.revision === 'number' ? payload.revision : state.revision,
          removed: false,
          lastSeq: event.seq,
        };
      }
      if (event.eventType === 'task.spend_added') {
        return {
          ...state,
          tokensSpent:
            state.tokensSpent + (typeof payload.tokens === 'number' ? payload.tokens : 0),
          costUsd: state.costUsd + (typeof payload.costUsd === 'number' ? payload.costUsd : 0),
          lastSeq: event.seq,
        };
      }
      return { ...state, lastSeq: event.seq };
    },
  };
}

export interface ApprovalProjectionState {
  approvalId: string;
  status: 'unknown' | 'pending' | 'approved' | 'denied' | 'expired' | 'contained';
  reason?: string;
  lastSeq: number;
}

export function createApprovalProjection(
  snapshotEvery = 100
): AggregateProjection<ApprovalProjectionState> {
  return {
    name: 'approval_gates',
    aggregateTypes: ['approval_gate'],
    snapshotEvery,
    initialState: (aggregateId) => ({
      approvalId: aggregateId,
      status: 'unknown',
      lastSeq: 0,
    }),
    apply: (state, event, payload) => {
      const statusMap: Record<string, ApprovalProjectionState['status']> = {
        'approval.requested': 'pending',
        'approval.decided':
          payload.decision === 'approved'
            ? 'approved'
            : payload.decision === 'denied'
            ? 'denied'
            : state.status,
        'approval.expired': 'expired',
        'approval.contained': 'contained',
      };
      return {
        ...state,
        status: statusMap[event.eventType] ?? state.status,
        reason: typeof payload.reason === 'string' ? payload.reason : state.reason,
        lastSeq: event.seq,
      };
    },
  };
}

export interface AuditProjectionState {
  runId: string;
  recordCount: number;
  lastAuditId: number;
  lastAuditHash: string;
  totalTokens: number;
  lastSeq: number;
}

export function createAuditProjection(snapshotEvery = 100): AggregateProjection<AuditProjectionState> {
  return {
    name: 'audit_summary',
    aggregateTypes: ['pipeline_run'],
    snapshotEvery,
    initialState: (aggregateId) => ({
      runId: aggregateId,
      recordCount: 0,
      lastAuditId: 0,
      lastAuditHash: '',
      totalTokens: 0,
      lastSeq: 0,
    }),
    apply: (state, event, payload) => {
      if (event.eventType !== 'audit.recorded') return { ...state, lastSeq: event.seq };
      return {
        ...state,
        recordCount: state.recordCount + 1,
        lastAuditId: typeof payload.auditId === 'number' ? payload.auditId : state.lastAuditId,
        lastAuditHash:
          typeof payload.auditHash === 'string' ? payload.auditHash : state.lastAuditHash,
        totalTokens:
          state.totalTokens + (typeof payload.tokenCount === 'number' ? payload.tokenCount : 0),
        lastSeq: event.seq,
      };
    },
  };
}
