import type { KeyObject } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  POSTGRES_RLS_SCHEMA_SQL,
  PostgresRlsStorageAdapter,
  SqliteStorageAdapter,
  type PgClientLike,
  type PgPoolLike,
} from '../src/core/storage/adapter.js';
import {
  createArtifactDelta,
  LocalWorkerTransport,
  RemoteEd25519WorkerClient,
  RemoteEd25519WorkerDaemon,
} from '../src/core/workers/transport.js';
import { generateDeviceKeyPair } from '../src/core/security/dpop.js';

describe('Sprint 5 (Phase 4): Storage Portability & Mutual-Ed25519 Remote Workers', () => {
  describe('SqliteStorageAdapter', () => {
    it('isolates tenants strictly and supports bounded prefix listing', async () => {
      const store = new SqliteStorageAdapter(':memory:');
      try {
        await store.put('tenant-a', 'board', 'task:1', { title: 'A1' });
        await store.put('tenant-a', 'board', 'task:2', { title: 'A2' });
        await store.put('tenant-b', 'board', 'task:1', { title: 'B1' });

        expect((await store.get<{ title: string }>('tenant-a', 'board', 'task:1'))?.value.title).toBe('A1');
        expect((await store.get<{ title: string }>('tenant-b', 'board', 'task:1'))?.value.title).toBe('B1');
        expect(await store.get('tenant-b', 'board', 'task:2')).toBeNull();

        const listed = await store.list('tenant-a', 'board', { prefix: 'task:', limit: 1 });
        expect(listed).toHaveLength(1);
        expect(await store.delete('tenant-a', 'board', 'task:1')).toBe(true);
        expect(await store.get('tenant-a', 'board', 'task:1')).toBeNull();
      } finally {
        await store.close();
      }
    });
  });

  describe('PostgresRlsStorageAdapter', () => {
    it('wraps queries in BEGIN -> set_config(app.current_tenant_id) -> COMMIT and rolls back on failure', async () => {
      const executed: Array<{ sql: string; params?: unknown[] }> = [];
      let shouldFail = false;

      const fakeClient: PgClientLike = {
        async query<R = Record<string, any>>(sql: string, params?: unknown[]) {
          executed.push({ sql, params });
          if (shouldFail && sql.includes('DELETE')) throw new Error('simulated db error');
          if (sql.startsWith('SELECT value_json')) {
            return { rows: [{ value_json: { ok: true }, updated_at: 12345 } as unknown as R], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        },
        release: () => {},
      };
      const fakePool: PgPoolLike = { connect: async () => fakeClient };

      expect(POSTGRES_RLS_SCHEMA_SQL).toContain('FORCE ROW LEVEL SECURITY');

      const pgStore = new PostgresRlsStorageAdapter(fakePool);
      const rec = await pgStore.get<{ ok: boolean }>('tenant-42', 'sessions', 's1');
      expect(rec?.value).toEqual({ ok: true });
      expect(executed[0].sql).toBe('BEGIN');
      expect(executed[1].sql).toContain("set_config('app.current_tenant_id'");
      expect(executed[1].params).toEqual(['tenant-42']);
      expect(executed[3].sql).toBe('COMMIT');

      // Rollback on failure
      shouldFail = true;
      await expect(pgStore.delete('tenant-42', 'sessions', 's1')).rejects.toThrow(/simulated db error/);
      expect(executed.at(-1)?.sql).toBe('ROLLBACK');
    });
  });

  describe('WorkerTransport: Local & Mutual-Ed25519 Remote Worker Daemon', () => {
    it('executes tasks over LocalWorkerTransport and enforces artifact SHA-256 integrity', async () => {
      const local = new LocalWorkerTransport(async (req) => ({
        output: { echoed: req.payload.msg },
        artifactDeltas: [createArtifactDelta('out.txt', 'hello world')],
      }));

      const ok = await local.dispatch({
        taskId: 't1',
        runId: 'r1',
        kind: 'build',
        payload: { msg: 'hi' },
        artifactDeltas: [createArtifactDelta('in.txt', 'input')],
      });
      expect(ok.ok).toBe(true);
      expect((ok.output as any).echoed).toBe('hi');

      const tampered = await local.dispatch({
        taskId: 't2',
        runId: 'r1',
        kind: 'build',
        payload: {},
        artifactDeltas: [{ path: 'in.txt', sha256: '0'.repeat(64), content: 'tampered' }],
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.error).toContain('SHA-256');
    });

    it('authenticates remote worker calls with mutual Ed25519 + DPoP and rejects unauthenticated callers', async () => {
      const coordinator = await generateDeviceKeyPair();
      const worker = await generateDeviceKeyPair();

      const daemon = new RemoteEd25519WorkerDaemon({
        workerIdentity: worker,
        coordinatorIssuerPublicKey: coordinator.publicKey,
        handler: async (req) => ({
          output: { ran: req.kind, files: req.artifactDeltas?.length ?? 0 },
          artifactDeltas: [createArtifactDelta('result.json', '{"pass":true}')],
        }),
      });
      const baseUrl = await daemon.start(0);

      try {
        // 1. Unauthenticated request fails closed with 401
        const unauth = await fetch(`${baseUrl}/worker/execute`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId: 'x', runId: 'r', kind: 'test', payload: {} }),
        });
        expect(unauth.status).toBe(401);

        // 2. Mutual-Ed25519 authenticated client succeeds and verifies worker signature + artifact delta
        const client = new RemoteEd25519WorkerClient({
          baseUrl,
          coordinatorIdentity: coordinator,
          workerPublicKey: worker.publicKey as KeyObject,
        });
        const res = await client.dispatch({
          taskId: 'task-9',
          runId: 'run-9',
          kind: 'typecheck',
          payload: { target: 'src' },
          artifactDeltas: [createArtifactDelta('src/a.ts', 'export const a = 1;')],
        });
        expect(res.ok).toBe(true);
        expect(res.workerId).toBe(worker.deviceId);
        expect((res.output as any).ran).toBe('typecheck');
        expect(res.artifactDeltas?.[0].path).toBe('result.json');
      } finally {
        await daemon.stop();
      }
    });
  });
});
