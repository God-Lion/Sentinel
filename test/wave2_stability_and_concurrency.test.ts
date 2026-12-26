import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessWatchdog } from '../src/core/daemon/watchdog.js';
import { EventPoller } from '../src/core/daemon/event_poller.js';
import { acquireSqlLeaseFenced, LEASE_TABLE_SQL, redisLease, sqlLease } from '../src/core/utils/lease.js';
import { BoardStore } from '../src/core/board/store.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { A2AAuditLog } from '../src/core/a2a/audit.js';
import { SuspendedRunDB, deserializeRunStore, serializeRunStore } from '../src/core/server/suspended_runs.js';
import { CHECKPOINT_STATE_KEY, readCheckpoint } from '../src/core/pipelines/checkpoint.js';
import { RunJournal } from '../src/core/server/run_journal.js';
import { openDatabase } from '../src/core/utils/sqlite_file.js';
import { checkEnvExampleDrift, checkRuntimeDbRegistryDrift } from '../src/core/utils/db_registry.js';
import { WebAuthnStepUpGate } from '../src/core/security/capabilities.js';
import { DevicePairingService } from '../src/core/security/pairing.js';

describe('Wave 2 Stability, Recovery & Concurrency (P1)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('S1: ProcessWatchdog triggers onFatalExit(1) when exitOnUncaught is true', async () => {
    const exitSpy = vi.fn();
    const wd = new ProcessWatchdog({ exitOnUncaught: true, onFatalExit: exitSpy, autoRecover: false });
    wd.start();
    try {
      const handler = (wd as any).boundUncaughtHandler as (err: Error) => void;
      handler(new Error('fatal boom'));
      await new Promise((r) => setTimeout(r, 30));
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      wd.stop();
    }
  });

  it('S2: SQLite and Redis fenced leases increment monotonic epochs across takeovers', async () => {
    const db = new Database(':memory:');
    db.exec(LEASE_TABLE_SQL);
    const l1 = acquireSqlLeaseFenced(db, 'autopilot', 'owner-a', 1000, 100);
    expect(l1).toMatchObject({ acquired: true, epoch: 1 });
    const renew = acquireSqlLeaseFenced(db, 'autopilot', 'owner-a', 1000, 500);
    expect(renew).toMatchObject({ acquired: true, epoch: 1 });
    const blocked = acquireSqlLeaseFenced(db, 'autopilot', 'owner-b', 1000, 600);
    expect(blocked.acquired).toBe(false);
    const takeover = acquireSqlLeaseFenced(db, 'autopilot', 'owner-b', 1000, 2000);
    expect(takeover).toMatchObject({ acquired: true, epoch: 2 });
    db.close();

    // Fake Redis supporting ACQUIRE_FENCED_SCRIPT
    const kv = new Map<string, string>();
    const rl = redisLease(() => ({
      set: async () => 'OK',
      get: async (k) => kv.get(k) ?? null,
      pexpire: async () => 1,
      quit: async () => 'OK',
      eval: async (_script, _n, key, epochKey, owner) => {
        const cur = kv.get(key);
        if (!cur) {
          kv.set(key, owner);
          const nextEpoch = Number(kv.get(epochKey) ?? '0') + 1;
          kv.set(epochKey, String(nextEpoch));
          return [1, nextEpoch, owner];
        }
        if (cur === owner) return [1, Number(kv.get(epochKey) ?? '1'), owner];
        return [0, Number(kv.get(epochKey) ?? '1'), cur];
      },
    }));
    expect(await rl.acquireFenced!('sched', 'a', 1000, 0)).toMatchObject({ acquired: true, epoch: 1 });
    expect(await rl.acquireFenced!('sched', 'a', 1000, 10)).toMatchObject({ acquired: true, epoch: 1 });
    expect(await rl.acquireFenced!('sched', 'b', 1000, 20)).toMatchObject({ acquired: false, epoch: 1 });
    kv.delete(Object.keys(Object.fromEntries(kv)).find((k) => k.endsWith(':sched'))!);
    expect(await rl.acquireFenced!('sched', 'b', 1000, 30)).toMatchObject({ acquired: true, epoch: 2 });
    void sqlLease;
  });

  it('S3/S4: BoardStore atomic revision, bounded SQLite memory pragmas, new indexes, and zero DB registry drift', () => {
    const tmp = makeTmp('w2-sql-');
    const dbFile = join(tmp, 'test.db');
    const conn = openDatabase(dbFile);
    try {
      const cacheSize = conn.pragma('cache_size', { simple: true }) as number;
      expect(Math.abs(cacheSize)).toBeLessThanOrEqual(16_384);
      const mmapSize = conn.pragma('mmap_size', { simple: true }) as number;
      expect(mmapSize).toBeLessThanOrEqual(33_554_432);
    } finally {
      conn.close();
    }

    const board = new BoardStore(':memory:');
    try {
      const revBefore = board.revision;
      expect(() =>
        board.insert(
          {
            id: 't-bad',
            app: 'assistant',
            title: 'no assignee',
            description: '',
            status: 'todo',
            assignee: null,
            priority: 1,
            highImpact: false,
            autonomous: false,
            targetDirectory: '.',
            workspaceRoot: null,
            budgetUsd: 1,
            verificationCommands: null,
            requireChanges: false,
            readOnly: false,
            referenceArtifactIds: null,
            origin: 'human',
            createdBy: 'test',
            parentTaskId: null,
            rootTaskId: 't-bad',
            depth: 0,
            sourceArtifactIds: [],
            fingerprint: null,
            createdByRunId: null,
          },
          Date.now()
        )
      ).toThrow();
      expect(board.revision).toBe(revBefore);
      const idx = (board as any).db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
      const names = new Set(idx.map((i) => i.name));
      for (const expected of [
        'board_tasks_by_app_created',
        'board_tasks_by_app_status',
        'board_tasks_by_fp_only',
        'board_tasks_by_finished',
        'board_tasks_by_created_run',
        'board_goals_by_app_status',
      ]) {
        expect(names.has(expected), `missing index ${expected}`).toBe(true);
      }
    } finally {
      board.close();
    }

    const audit = new AuditStore(':memory:');
    try {
      audit.append({
        runId: 'r1',
        tenantId: 't1',
        workflowName: 'wf',
        taskTree: { ok: true },
        tokenCount: 1,
        durationMs: 1,
        actorId: 'a1',
        timestamp: new Date().toISOString(),
      });
      const idx = (audit as any).db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
      expect(idx.some((i) => i.name === 'audit_by_timestamp')).toBe(true);
    } finally {
      audit.close();
    }

    const suspended = new SuspendedRunDB(':memory:');
    try {
      void suspended.namespaceOf('none');
      const idx = (suspended as any).db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
      expect(idx.some((i) => i.name === 'suspended_runs_by_initiative')).toBe(true);
    } finally {
      suspended.close();
    }

    expect(checkEnvExampleDrift().hasDrift).toBe(false);
    expect(checkRuntimeDbRegistryDrift().hasDrift).toBe(false);
  });

  it('S5: EventPoller times out hung polls, clears isPolling, and enforces backoff on failures', async () => {
    let calls = 0;
    const poller = new EventPoller(
      [
        {
          id: 'hang',
          name: 'Hung source',
          intervalMs: 1000,
          enabled: true,
          timeoutMs: 60,
          runPoll: () => new Promise(() => {}),
        },
        {
          id: 'flaky',
          name: 'Flaky source',
          intervalMs: 5000,
          enabled: true,
          runPoll: async () => {
            calls++;
            throw new Error('upstream 503');
          },
        },
      ],
      { timeoutMs: 60, maxBackoffMs: 10_000 }
    );

    const r1 = (await poller.triggerPoll('hang')).hang;
    expect(r1.errors?.[0]).toMatch(/timed out/i);
    expect(poller.getStatus().hang.isPolling).toBe(false);

    await poller.triggerPoll('flaky');
    expect(calls).toBe(1);
    const skipped = await (poller as any).executePoll((poller as any).sources.get('flaky'), false);
    expect(skipped.errors?.[0]).toMatch(/backing off/i);
    expect(calls).toBe(1);
    await poller.triggerPoll('flaky'); // forced manual poll bypasses backoff
    expect(calls).toBe(2);
  });

  it('S6: RunRecord.subscribe cleans up heartbeat on finish without write-after-end', () => {
    const journal = new RunJournal({ maxRuns: 2 });
    const run = journal.open('init-sse');
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writeHead: vi.fn(),
      write: vi.fn(),
      end: vi.fn(function (this: any) {
        this.writableEnded = true;
        this.emit('finish');
      }),
    });
    run.subscribe(res as any, 0);
    expect(run.attached).toBe(1);
    run.finish('result', { ok: true });
    expect(run.attached).toBe(0);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('S7: prunes expired challenges and bounds A2AAuditLog rows', () => {
    const stepUp = new WebAuthnStepUpGate();
    stepUp.issueChallenge('git_push', 10, 100);
    stepUp.issueChallenge('git_push', 60_000, 1000);
    expect((stepUp as any).challenges.size).toBe(1);

    let now = 100;
    const pairing = new DevicePairingService({ now: () => now });
    pairing.createChallenge({ ttlSec: 60 });
    now = 120_000;
    pairing.createChallenge({ ttlSec: 60 });
    expect((pairing as any).challenges.size).toBe(1);

    const a2a = new A2AAuditLog(':memory:', () => Date.now(), undefined, 3);
    for (let i = 0; i < 6; i++) {
      a2a.record({ trace_id: `tr_${i}`, kind: 'handoff', actor: 'a', target: 'b' });
    }
    const deleted = a2a.prune();
    expect(deleted).toBe(3);
    expect(a2a.recent({ limit: 10 }).length).toBe(3);
    const idx = (a2a as any).db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
    for (const expected of ['a2a_audit_by_kind', 'a2a_audit_by_actor', 'a2a_audit_by_target']) {
      expect(idx.some((i) => i.name === expected)).toBe(true);
    }
    a2a.close();
  });

  it('S8: requires checksum on suspended runs and stage checkpoints', () => {
    const raw = JSON.parse(
      serializeRunStore({ initiative: { id: 'x' }, state: new Map(), memo: new Map(), createdAt: 1 })
    );
    delete raw.checksum;
    expect(() => deserializeRunStore(JSON.stringify(raw))).toThrow(/missing checksum/i);

    const state = new Map<string, unknown>([
      [CHECKPOINT_STATE_KEY('r1'), { workflowId: 'wf', completedStages: {}, updatedAt: 1 }],
    ]);
    expect(readCheckpoint({ state } as any, 'r1', 'wf')).toBeUndefined();
  });
});
