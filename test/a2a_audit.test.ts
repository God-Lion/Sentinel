import { describe, it, expect } from 'vitest';
import { A2AAuditLog, a2aAuditFromEnv, newTaskId, newTraceId } from '../src/core/a2a/index.js';

describe('SERAPH A2A audit log', () => {
  it('returns one trace in the order it happened, apart from other traces', () => {
    let now = 1000;
    const log = new A2AAuditLog(':memory:', () => now++);
    const t1 = newTraceId();
    const t2 = newTraceId();
    const task = newTaskId(t1);

    log.record({ trace_id: t1, kind: 'request_received', actor: 'assistant', reason: 'owner asked for a report' });
    log.record({ trace_id: t2, kind: 'request_received', actor: 'assistant' });
    log.record({ trace_id: t1, kind: 'routing_decision', actor: 'assistant', target: 'research-and-writing', reason: 'report drafting', detail: { confidence: 0.91 } });
    log.record({ trace_id: t1, kind: 'handoff', actor: 'assistant', target: 'research-and-writing', task_id: task });

    const trace = log.trace(t1);
    expect(trace.map((r) => r.kind)).toEqual(['request_received', 'routing_decision', 'handoff']);
    expect(trace[1]).toMatchObject({ target: 'research-and-writing', detail: { confidence: 0.91 }, at: 1002 });
    expect(trace[2].task_id).toBe(task);
    expect(log.trace(t2)).toHaveLength(1);
    log.close();
  });

  it('lists the newest records first and filters them', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'handoff', actor: 'assistant', target: 'accounting' });
    log.record({ trace_id: trace, kind: 'guard_block', actor: 'assistant', target: 'accounting', reason: 'missing role' });
    log.record({ trace_id: trace, kind: 'handoff', actor: 'assistant', target: 'architecture' });

    expect(log.recent().map((r) => r.target)).toEqual(['architecture', 'accounting', 'accounting']);
    expect(log.recent({ kind: 'guard_block' })).toHaveLength(1);
    expect(log.recent({ target: 'accounting', limit: 1 })).toHaveLength(1);
    expect(log.recentTraces(0)).toEqual([trace]);
  });

  it('is append-only: the store offers no way to change or remove a record', () => {
    const log = new A2AAuditLog() as unknown as Record<string, unknown>;
    for (const name of ['update', 'delete', 'remove', 'clear', 'truncate']) expect(log[name]).toBeUndefined();
  });

  it('bounds an oversized detail and reason', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'error', actor: 'assistant', reason: 'r'.repeat(2000), detail: { blob: 'x'.repeat(10_000) } });
    const [record] = log.trace(trace);
    expect(record.reason).toHaveLength(500);
    expect(record.detail).toMatchObject({ truncated: true });
  });

  it('never throws from record, and reports the failure', () => {
    const errors: unknown[] = [];
    const log = new A2AAuditLog(':memory:', Date.now, (err) => errors.push(err));
    log.close();
    // A closed connection reopens, so break the insert with a value SQLite cannot bind
    log.record({ trace_id: newTraceId(), kind: 'error', actor: 'assistant', task_id: Symbol('x') as unknown as string });
    expect(errors).toHaveLength(1);
  });

  it('keeps the log in the process when PIPELINE_A2A_AUDIT_DB=off', () => {
    const log = a2aAuditFromEnv({ PIPELINE_A2A_AUDIT_DB: 'off' });
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'request_received', actor: 'assistant' });
    expect(log.trace(trace)).toHaveLength(1);
  });
});
