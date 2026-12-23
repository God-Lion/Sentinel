import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, type BoardLauncher } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { partitionLeaseName } from '../src/core/board/partition_store.js';
import { EventBusBridge, EventStore } from '../src/core/events/index.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeFakeLauncher() {
  const gates = new Map<string, ReturnType<typeof deferred<{ report: { status: string; summary: string }; events: [] }>>>();
  const launcher: BoardLauncher = {
    defaultApp: () => 'godlion',
    validate: () => {},
    assignableAgents: () => ['software-engineer', 'ciso'],
    hasGate: () => true,
    activeRuns: () => gates.size,
    launch: async (_app, initiative) => {
      const id = String(initiative.initiativeId);
      const d = deferred<{ report: { status: string; summary: string }; events: [] }>();
      gates.set(id, d);
      try {
        return await d.promise;
      } finally {
        gates.delete(id);
      }
    },
    isActive: (id) => gates.has(id),
    cancel: () => ({ status: 'CANCELLED' }),
  };
  return { launcher, gates };
}

describe('Autopilot Partition-Scoped Leases & WAITING_IO', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('runs disjoint partitions concurrently with independent leases while competing workers stand by', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-partition-'));
    cleanupDirs.push(dir);
    const dbPath = join(dir, 'board.db');
    let clock = 1_700_000_000_000;

    const store = new BoardStore(dbPath);
    const { launcher, gates } = makeFakeLauncher();
    const board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autopilotEnabled: true, autoDerive: false, maxConcurrentTasks: 2 });

    const engA = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, leaseMs: 10_000, partitions: ['godlion'], log: () => undefined });
    const engB = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, leaseMs: 10_000, partitions: ['godlion'], log: () => undefined });
    const gov = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, leaseMs: 10_000, partitions: ['serafort'], log: () => undefined });

    const tEng = board.create('godlion', { title: 'Eng task', description: 'Code', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: join(dir, 'repo-eng') });
    const tGov = board.create('serafort', { title: 'Gov task', description: 'Review', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: join(dir, 'repo-gov') });

    await engA.tick();
    await engB.tick();
    await gov.tick();

    expect(engA.status().active).toBe(true);
    expect(engB.status().active).toBe(false);
    expect(gov.status().active).toBe(true);
    expect(store.running().map((t) => t.id).sort()).toEqual([tEng.id, tGov.id].sort());
    expect(engA.status().partitions?.godlion).toMatchObject({ active: true, runningTaskIds: [tEng.id] });
    expect(gov.status().partitions?.serafort).toMatchObject({ active: true, runningTaskIds: [tGov.id] });

    // Stopping engA releases only godlion's lease so engB can take over after expiry
    engA.stop();
    await new Promise((r) => setTimeout(r, 15));
    await engB.tick();
    expect(engB.status().active).toBe(true);

    expect(partitionLeaseName('godlion')).toBe('autopilot:partition:godlion');

    gates.get(tEng.id)!.resolve({ report: { status: 'COMPLETED', summary: 'ok' }, events: [] });
    gates.get(tGov.id)!.resolve({ report: { status: 'COMPLETED', summary: 'ok' }, events: [] });
    await board.settled();
    engB.stop();
    gov.stop();
    store.close();
  });

  it('suspends a running task into WAITING_IO, frees its worker slot immediately, resumes idempotently, and emits events', async () => {
    let clock = 1_700_000_000_000;
    const store = new BoardStore(':memory:');
    const eventStore = new EventStore(':memory:', { now: () => clock });
    const eventBridge = new EventBusBridge({ store: eventStore, now: () => clock });
    const { launcher, gates } = makeFakeLauncher();
    const board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autopilotEnabled: true, autoDerive: false, maxConcurrentTasks: 1 });

    const autopilot = new Autopilot({
      board,
      store,
      launcher,
      now: () => clock,
      tickMs: 1e9,
      followUpMs: 1e9,
      eventBridge,
      log: () => undefined,
    });

    const t1 = board.create('godlion', { title: 'Task 1', description: 'Calls external API', status: 'todo', assignee: { kind: 'team' }, priority: 2 });
    const t2 = board.create('godlion', { title: 'Task 2', description: 'Independent local work', status: 'todo', assignee: { kind: 'team' }, priority: 1 });

    await autopilot.tick();
    expect(store.running().map((t) => t.id)).toEqual([t1.id]);

    // Suspend t1 for external I/O -> slot and path lease released immediately
    store.acquirePathLease(t1.id, process.cwd(), 'src/a', 'owner', clock, 60_000);
    autopilot.suspendForIo(t1.id, {
      idempotencyKey: 'io-call-1',
      reason: 'Awaiting external API webhook (Bearer sk-1234567890abcdefghijklmnop)',
      ttlMs: 30_000,
    });
    expect(store.get(t1.id)?.status).toBe('waiting_io');
    expect(store.listPathLeases(clock)).toHaveLength(0);
    expect(autopilot.status().waitingIo).toEqual([t1.id]);
    expect(store.partitions().getIoWait(t1.id)?.reason).not.toContain('sk-1234567890');

    // Resolve t1's underlying fake promise cleanly before launching t2 in slot 1
    gates.get(t1.id)?.resolve({ report: { status: 'COMPLETED', summary: 'parked' }, events: [] });
    await new Promise((r) => setTimeout(r, 10));

    // Next tick starts t2 immediately without waiting for t1's external I/O
    await autopilot.tick();
    expect(store.running().map((t) => t.id)).toEqual([t2.id]);

    // Wrong idempotencyKey fails closed
    const badResume = autopilot.resumeFromIo(t1.id, { idempotencyKey: 'wrong-key' });
    expect(badResume.resumed).toBe(false);
    expect(badResume.reason).toMatch(/mismatch/i);
    expect(store.get(t1.id)?.status).toBe('waiting_io');

    // Heartbeat extends expiry
    clock += 10_000;
    expect(autopilot.heartbeatIoWait(t1.id, 60_000)).toBe(true);
    expect(store.partitions().getIoWait(t1.id)?.expiresAt).toBe(clock + 60_000);

    // Correct resume transitions back to todo; replay is deduplicated
    clock += 5_000;
    const goodResume = autopilot.resumeFromIo(t1.id, { idempotencyKey: 'io-call-1', payload: { ok: true } });
    expect(goodResume).toMatchObject({ resumed: true, waitedMs: 15_000, partitionKey: 'godlion' });
    expect(store.get(t1.id)?.status).toBe('todo');
    const dupResume = autopilot.resumeFromIo(t1.id, { idempotencyKey: 'io-call-1' });
    expect(dupResume).toMatchObject({ resumed: false, deduplicated: true });

    await new Promise((r) => setTimeout(r, 20));
    const eventTypes = eventStore.readAfter(0).map((e) => e.eventType);
    expect(eventTypes).toEqual(expect.arrayContaining(['task.waiting_io', 'task.io_resumed']));

    gates.get(t2.id)?.resolve({ report: { status: 'COMPLETED', summary: 'done' }, events: [] });
    await board.settled();
    autopilot.stop();
    eventStore.close();
    store.close();
  });

  it('expires timed-out WAITING_IO suspensions on tick and emits task.io_expired', async () => {
    let clock = 1_700_000_000_000;
    const store = new BoardStore(':memory:');
    const eventStore = new EventStore(':memory:', { now: () => clock });
    const eventBridge = new EventBusBridge({ store: eventStore, now: () => clock });
    const { launcher, gates } = makeFakeLauncher();
    const board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autopilotEnabled: true, autoDerive: false });

    const autopilot = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, eventBridge, log: () => undefined });
    const t = board.create('godlion', { title: 'Timeout IO', description: 'Hangs', status: 'todo', assignee: { kind: 'team' } });
    await autopilot.tick();
    autopilot.suspendForIo(t.id, { idempotencyKey: 'io-timeout', reason: 'Remote stall', ttlMs: 5_000 });
    gates.get(t.id)?.resolve({ report: { status: 'COMPLETED', summary: 'parked' }, events: [] });
    await new Promise((r) => setTimeout(r, 10));

    clock += 6_000;
    await autopilot.tick();
    expect(store.get(t.id)?.status).toBe('failed');
    expect(store.get(t.id)?.note).toMatch(/WAITING_IO timed out/i);

    await new Promise((r) => setTimeout(r, 20));
    expect(eventStore.readAfter(0).map((e) => e.eventType)).toContain('task.io_expired');

    autopilot.stop();
    eventStore.close();
    store.close();
  });
});
