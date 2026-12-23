import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  LEASE_TABLE_SQL,
  StaleEpochError,
  acquireSqlLeaseFenced,
  assertSqlLeaseEpoch,
} from '../src/core/utils/lease.js';
import { BoardStore } from '../src/core/board/store.js';
import { WebhookAdapter } from '../src/core/channels/adapters/webhook.js';
import { repairToolCallArgs } from '../src/core/utils/tool_call_repair.js';

describe('Wave 2: Monotonic run_epoch fencing', () => {
  it('increments epoch on ownership takeover and rejects stale worker writes', () => {
    const db = new Database(':memory:');
    db.exec(LEASE_TABLE_SQL);

    const w1 = acquireSqlLeaseFenced(db, 'autopilot', 'worker-1', 1000, 100);
    expect(w1.acquired).toBe(true);
    expect(w1.epoch).toBe(1);

    // Same-owner renewal keeps epoch unchanged
    const w1Renew = acquireSqlLeaseFenced(db, 'autopilot', 'worker-1', 1000, 500);
    expect(w1Renew.acquired).toBe(true);
    expect(w1Renew.epoch).toBe(1);

    // Takeover after expiry increments epoch to 2
    const w2 = acquireSqlLeaseFenced(db, 'autopilot', 'worker-2', 1000, 2000);
    expect(w2.acquired).toBe(true);
    expect(w2.epoch).toBe(2);

    // Stale worker-1 (epoch 1) is fenced out
    expect(() => assertSqlLeaseEpoch(db, 'autopilot', w1.epoch)).toThrow(StaleEpochError);
    // Active worker-2 (epoch 2) passes
    expect(() => assertSqlLeaseEpoch(db, 'autopilot', w2.epoch)).not.toThrow();
    db.close();
  });

  it('BoardStore.finishRun rejects stale epoch writes', () => {
    const store = new BoardStore(':memory:');
    const l1 = store.leases().acquireFenced!('autopilot', 'w1', 1000, 100) as { acquired: boolean; epoch: number };
    const runId = store.addRun({
      taskId: 'TASK-1',
      rootTaskId: 'TASK-1',
      initiativeId: 'init-1',
      mode: 'agent',
      trigger: 'autopilot',
      startedAt: 100,
    });

    // Worker 2 takes over after expiry
    store.leases().acquireFenced!('autopilot', 'w2', 1000, 5000);

    expect(() =>
      store.finishRun(runId, {
        status: 'completed',
        tokens: 10,
        costUsd: 0.01,
        finishedAt: 5100,
        leaseName: 'autopilot',
        expectedEpoch: l1.epoch,
      })
    ).toThrow(StaleEpochError);
    store.close();
  });
});

describe('Wave 2: Webhook idempotency keys', () => {
  it('deduplicates inbound webhook retries carrying Idempotency-Key and sends Idempotency-Key outbound', async () => {
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    const received: string[] = [];
    const adapter = new WebhookAdapter({
      callbackUrl: 'https://example.test/hook',
      fetch: fetchSpy as unknown as typeof fetch,
      now: () => 1_000_000,
      secret: 'wave2-webhook-secret',
    });
    adapter.onMessage = (msg) => received.push(msg.text);

    const reqHeaders = { 'idempotency-key': 'req-123', 'x-webhook-secret': 'wave2-webhook-secret' };
    const first = await adapter.handlePayload({ text: 'deploy' }, reqHeaders);
    const replay = await adapter.handlePayload({ text: 'deploy' }, reqHeaders);
    expect(first).toEqual({ ok: true, status: 200 });
    expect(replay).toEqual({ ok: true, status: 200, deduplicated: true });
    expect(received).toEqual(['deploy']);

    await adapter.send('thread-1', { text: 'done', replyTo: 'm1' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('Wave 2: Schema-first JSON tool-call repair lane', () => {
  const schema = {
    type: 'object',
    properties: {
      filePath: { type: 'string' },
      maxLines: { type: 'integer' },
      dryRun: { type: 'boolean' },
    },
    required: ['filePath'],
  };

  it('repairs fenced/truncated JSON, snake_case key aliases, and scalar coercions', () => {
    const raw = '```json\n{"file_path": "src/index.ts", "max_lines": "42", "dry_run": "true"\n```';
    const res = repairToolCallArgs(raw, schema);
    expect(res.ok).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.args).toEqual({ filePath: 'src/index.ts', maxLines: 42, dryRun: true });
  });

  it('reports missing required parameters instead of silently passing {}', () => {
    const res = repairToolCallArgs('{"maxLines": 10}', schema);
    expect(res.ok).toBe(false);
    expect(res.errors).toContain("Missing required parameter 'filePath'");
  });
});
