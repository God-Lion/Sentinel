/**
 * Partition-scoped lease naming & crash-safe `WAITING_IO` suspension persistence.
 *
 * Extracted out of `src/core/board/store.ts` to keep `store.ts` under the 800-line limit.
 * Guarantees:
 *   - Suspending a running task for external I/O releases its path lease & worker slot atomically.
 *   - Resuming requires matching `idempotencyKey` (fail-closed) and deduplicates repeat callbacks.
 *   - Expired `WAITING_IO` entries fail cleanly on sweep so no task hangs indefinitely.
 */
import type Database from 'better-sqlite3';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { buildTaskPatchSql } from './store_rows.js';
import type { TaskRecord } from './store_types.js';

export const PARTITION_LEASE_PREFIX = 'autopilot:partition:';
export const DEFAULT_IO_WAIT_TTL_MS = 300_000;

export const partitionLeaseName = (partitionKey: string): string =>
  `${PARTITION_LEASE_PREFIX}${partitionKey}`;

export const defaultPartitionKey = (task: Pick<TaskRecord, 'app'>): string => task.app;

export interface IoWaitRecord {
  taskId: string;
  partitionKey: string;
  idempotencyKey: string;
  reason: string;
  callbackToken?: string;
  suspendedAt: number;
  heartbeatAt: number;
  expiresAt: number;
  resumedAt?: number;
  resumePayload?: Record<string, unknown>;
}

interface IoWaitRow {
  task_id: string;
  partition_key: string;
  idempotency_key: string;
  reason: string;
  callback_token: string | null;
  suspended_at: number;
  heartbeat_at: number;
  expires_at: number;
  resumed_at: number | null;
  resume_payload: string | null;
}

const toIoWaitRecord = (r: IoWaitRow): IoWaitRecord => ({
  taskId: r.task_id,
  partitionKey: r.partition_key,
  idempotencyKey: r.idempotency_key,
  reason: r.reason,
  callbackToken: r.callback_token ?? undefined,
  suspendedAt: r.suspended_at,
  heartbeatAt: r.heartbeat_at,
  expiresAt: r.expires_at,
  resumedAt: r.resumed_at ?? undefined,
  resumePayload: r.resume_payload
    ? (JSON.parse(r.resume_payload) as Record<string, unknown>)
    : undefined,
});

export interface PartitionStoreDeps {
  db(): Database.Database;
  getTask(id: string): TaskRecord | undefined;
  bump(): number;
  releasePathLease(taskId: string): void;
}

export class PartitionStore {
  constructor(private readonly deps: PartitionStoreDeps) {}

  suspendForIo(
    taskId: string,
    params: {
      partitionKey: string;
      idempotencyKey: string;
      reason: string;
      callbackToken?: string;
      ttlMs?: number;
      now: number;
    }
  ): IoWaitRecord {
    const cleanReason = String(sanitizeLogValue(params.reason)).slice(0, 500);
    const expiresAt = params.now + Math.max(1000, params.ttlMs ?? DEFAULT_IO_WAIT_TTL_MS);
    const db = this.deps.db();

    const tx = db.transaction(() => {
      const task = this.deps.getTask(taskId);
      if (!task) throw new Error(`Cannot suspend unknown task '${taskId}' for WAITING_IO`);
      if (task.status !== 'running') {
        throw new Error(
          `Cannot suspend task '${taskId}' for WAITING_IO: expected status 'running', got '${task.status}'`
        );
      }

      db.prepare(
        `INSERT INTO board_io_waits (
           task_id, partition_key, idempotency_key, reason, callback_token,
           suspended_at, heartbeat_at, expires_at, resumed_at, resume_payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT (task_id) DO UPDATE SET
           partition_key = excluded.partition_key,
           idempotency_key = excluded.idempotency_key,
           reason = excluded.reason,
           callback_token = excluded.callback_token,
           suspended_at = excluded.suspended_at,
           heartbeat_at = excluded.heartbeat_at,
           expires_at = excluded.expires_at,
           resumed_at = NULL,
           resume_payload = NULL`
      ).run(
        taskId,
        params.partitionKey,
        params.idempotencyKey,
        cleanReason,
        params.callbackToken ?? null,
        params.now,
        params.now,
        expiresAt
      );

      this.deps.releasePathLease(taskId);
      const { sets, values } = buildTaskPatchSql(
        { status: 'waiting_io', note: cleanReason },
        params.now,
        this.deps.bump()
      );
      db.prepare(`UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id`).run({
        ...values,
        id: taskId,
      });

      const row = db
        .prepare('SELECT * FROM board_io_waits WHERE task_id = ?')
        .get(taskId) as IoWaitRow;
      return toIoWaitRecord(row);
    });

    return tx.immediate();
  }

  heartbeatIoWait(taskId: string, now: number, ttlMs: number = DEFAULT_IO_WAIT_TTL_MS): boolean {
    const expiresAt = now + Math.max(1000, ttlMs);
    const res = this.deps
      .db()
      .prepare(
        'UPDATE board_io_waits SET heartbeat_at = ?, expires_at = ? WHERE task_id = ? AND resumed_at IS NULL'
      )
      .run(now, expiresAt, taskId);
    return res.changes > 0;
  }

  resumeFromIo(
    taskId: string,
    params: { idempotencyKey: string; payload?: Record<string, unknown>; now: number }
  ): {
    resumed: boolean;
    deduplicated?: boolean;
    reason?: string;
    waitedMs?: number;
    partitionKey?: string;
  } {
    const db = this.deps.db();
    const tx = db.transaction(() => {
      const row = db
        .prepare('SELECT * FROM board_io_waits WHERE task_id = ?')
        .get(taskId) as IoWaitRow | undefined;
      if (!row) {
        return { resumed: false, reason: 'No WAITING_IO suspension found for task' };
      }
      if (row.idempotency_key !== params.idempotencyKey) {
        return {
          resumed: false,
          reason: 'idempotencyKey mismatch on WAITING_IO resume (fail-closed)',
        };
      }
      if (row.resumed_at !== null) {
        return {
          resumed: false,
          deduplicated: true,
          waitedMs: Math.max(0, row.resumed_at - row.suspended_at),
          partitionKey: row.partition_key,
        };
      }

      const cleanPayload = JSON.stringify(sanitizeLogValue(params.payload ?? {}));
      db.prepare(
        'UPDATE board_io_waits SET resumed_at = ?, resume_payload = ? WHERE task_id = ?'
      ).run(params.now, cleanPayload, taskId);

      const { sets, values } = buildTaskPatchSql(
        { status: 'todo', note: 'Resumed from WAITING_IO' },
        params.now,
        this.deps.bump()
      );
      db.prepare(
        `UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id AND status = 'waiting_io'`
      ).run({ ...values, id: taskId });

      return {
        resumed: true,
        waitedMs: Math.max(0, params.now - row.suspended_at),
        partitionKey: row.partition_key,
      };
    });

    return tx.immediate();
  }

  sweepExpiredIoWaits(
    now: number
  ): Array<{ taskId: string; partitionKey: string; waitedMs: number }> {
    const db = this.deps.db();
    const tx = db.transaction(() => {
      const expiredRows = db
        .prepare(
          'SELECT task_id, partition_key, suspended_at FROM board_io_waits WHERE resumed_at IS NULL AND expires_at <= ?'
        )
        .all(now) as Array<{ task_id: string; partition_key: string; suspended_at: number }>;

      const expired: Array<{ taskId: string; partitionKey: string; waitedMs: number }> = [];
      for (const row of expiredRows) {
        db.prepare('UPDATE board_io_waits SET resumed_at = ? WHERE task_id = ?').run(
          now,
          row.task_id
        );
        const { sets, values } = buildTaskPatchSql(
          { status: 'failed', note: 'WAITING_IO timed out without response', finishedAt: now },
          now,
          this.deps.bump()
        );
        db.prepare(
          `UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id AND status = 'waiting_io'`
        ).run({ ...values, id: row.task_id });
        expired.push({
          taskId: row.task_id,
          partitionKey: row.partition_key,
          waitedMs: Math.max(0, now - row.suspended_at),
        });
      }
      return expired;
    });

    return tx.immediate();
  }

  getIoWait(taskId: string): IoWaitRecord | undefined {
    const row = this.deps
      .db()
      .prepare('SELECT * FROM board_io_waits WHERE task_id = ?')
      .get(taskId) as IoWaitRow | undefined;
    return row && toIoWaitRecord(row);
  }

  listActiveIoWaits(partitionKey?: string): IoWaitRecord[] {
    const rows = (
      partitionKey !== undefined
        ? this.deps
            .db()
            .prepare(
              'SELECT * FROM board_io_waits WHERE resumed_at IS NULL AND partition_key = ? ORDER BY suspended_at ASC'
            )
            .all(partitionKey)
        : this.deps
            .db()
            .prepare('SELECT * FROM board_io_waits WHERE resumed_at IS NULL ORDER BY suspended_at ASC')
            .all()
    ) as IoWaitRow[];
    return rows.map(toIoWaitRecord);
  }

  waitingIoTaskIds(): string[] {
    const rows = this.deps
      .db()
      .prepare('SELECT task_id FROM board_io_waits WHERE resumed_at IS NULL ORDER BY suspended_at ASC')
      .all() as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id);
  }
}
