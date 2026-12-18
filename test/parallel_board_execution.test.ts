import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, type BoardLauncher } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { canRunConcurrently } from '../src/core/board/concurrency.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('controlled parallel board execution', () => {
  const stores: BoardStore[] = [];
  const tempDirs: string[] = [];

  const open = () => {
    const s = new BoardStore(':memory:');
    stores.push(s);
    return s;
  };
  const mkDir = (withGit: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-board-'));
    if (withGit) fs.mkdirSync(path.join(dir, '.git'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('enforces maxConcurrentTasks in BoardStore.claim and workspace git-isolation rules', () => {
    const store = open();
    const gitRepo = mkDir(true);
    const plainDir = mkDir(false);

    const svc = new BoardService({
      store,
      launcher: {
        defaultApp: () => 'godlion',
        validate: () => {},
        assignableAgents: () => ['software-engineer'],
        hasGate: () => true,
        activeRuns: () => 0,
        launch: async () => ({ report: { status: 'COMPLETED', summary: 'ok' }, events: [] }),
        isActive: () => false,
        cancel: () => ({ status: 'CANCELLED' }),
      },
    });

    const t1 = svc.create('godlion', { title: 'One', description: 'One', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: gitRepo, targetDirectory: 'src/module-a' });
    const t2 = svc.create('godlion', { title: 'Two', description: 'Two', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: gitRepo, targetDirectory: 'src/module-b' });
    const t3 = svc.create('godlion', { title: 'Three', description: 'Three', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: plainDir });
    const t4 = svc.create('godlion', { title: 'Four', description: 'Four', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: plainDir });

    expect(() => svc.saveSettings({ maxConcurrentTasks: 0 })).toThrow(/1 to 8/);
    expect(() => svc.saveSettings({ maxConcurrentTasks: 9 })).toThrow(/1 to 8/);

    // Default limit 1 blocks second claim
    expect(store.claim(t1.id, 'owner-1', 100, undefined, 1)).toBe(true);
    expect(store.claim(t2.id, 'owner-1', 100, undefined, 1)).toBe(false);

    // Same git repo allows concurrent run because each run receives an ephemeral worktree
    expect(canRunConcurrently(store.running(), store.get(t2.id)!, 2, gitRepo).ok).toBe(true);
    expect(store.claim(t2.id, 'owner-1', 100, undefined, 2)).toBe(true);
    expect(store.running()).toHaveLength(2);

    // Non-git folder blocks two concurrent tasks targeting the same directory
    store.update(t1.id, { status: 'done' }, 200);
    store.update(t2.id, { status: 'done' }, 200);
    expect(store.claim(t3.id, 'owner-1', 300, undefined, 2)).toBe(true);
    const nonGitCheck = canRunConcurrently(store.running(), store.get(t4.id)!, 2, plainDir);
    expect(nonGitCheck.ok).toBe(false);
    if (!nonGitCheck.ok) expect(nonGitCheck.reason).toMatch(/not a git repo/);
  });

  it('launches up to maxConcurrentTasks simultaneously under Autopilot across git workspaces', async () => {
    const store = open();
    const gitRepo = mkDir(true);
    const gates = new Map<string, ReturnType<typeof deferred<{ report: { status: string; summary: string }; events: [] }>>>();
    let activeCount = 0;
    let peakActive = 0;

    const launcher: BoardLauncher = {
      defaultApp: () => 'godlion',
      validate: () => {},
      assignableAgents: () => ['software-engineer'],
      hasGate: () => true,
      activeRuns: () => activeCount,
      launch: async (_app, initiative) => {
        const id = String(initiative.initiativeId);
        activeCount++;
        peakActive = Math.max(peakActive, activeCount);
        const d = deferred<{ report: { status: string; summary: string }; events: [] }>();
        gates.set(id, d);
        try {
          return await d.promise;
        } finally {
          activeCount--;
        }
      },
      isActive: (id) => gates.has(id),
      cancel: () => ({ status: 'CANCELLED' }),
    };

    const service = new BoardService({ store, launcher });
    const autopilot = new Autopilot({ board: service, store, launcher });

    const a = service.create('godlion', { title: 'Task A', description: 'A', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: gitRepo, targetDirectory: 'src/alpha', priority: 2 });
    const b = service.create('godlion', { title: 'Task B', description: 'B', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: gitRepo, targetDirectory: 'src/beta', priority: 2 });
    const c = service.create('godlion', { title: 'Task C', description: 'C', status: 'todo', assignee: { kind: 'team' }, workspaceRoot: gitRepo, targetDirectory: 'src/gamma', priority: 1 });

    service.saveSettings({ autopilotEnabled: true, maxConcurrentTasks: 2 });
    await autopilot.tick();

    // Wait a microtask so both launches enter launcher.launch
    await Promise.resolve();
    expect(store.running().map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    expect(service.get(c.id).status).toBe('todo');
    expect(peakActive).toBe(2);
    expect(autopilot.status().activeTasks).toHaveLength(2);

    gates.get(a.id)!.resolve({ report: { status: 'COMPLETED', summary: 'done A' }, events: [] });
    gates.get(b.id)!.resolve({ report: { status: 'COMPLETED', summary: 'done B' }, events: [] });
    await service.settled();

    expect(service.get(a.id).status).toBe('done');
    expect(service.get(b.id).status).toBe('done');
    expect(autopilot.status().activeTasks).toEqual([]);
  });

  it('enforces board_path_leases with ancestor/descendant checks, full-repo `.` barrier, expiry, and heartbeat', () => {
    const store = open();
    const gitRepo = mkDir(true);

    // Acquire lease on src/core
    const r1 = store.acquirePathLease('TASK-1', gitRepo, 'src\\core\\', 'srv-1', 1000, 5000);
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.lease.scopePath).toBe('src/core');

    // Descendant path conflicts
    const rDesc = store.acquirePathLease('TASK-2', gitRepo, './src/core/board', 'srv-1', 1000, 5000);
    expect(rDesc.ok).toBe(false);

    // Ancestor / full-repo barrier `.` conflicts
    const rRoot = store.acquirePathLease('TASK-3', gitRepo, '.', 'srv-1', 1000, 5000);
    expect(rRoot.ok).toBe(false);

    // Disjoint path succeeds
    const rDisjoint = store.acquirePathLease('TASK-4', gitRepo, 'src/ui', 'srv-1', 1000, 5000);
    expect(rDisjoint.ok).toBe(true);

    // Heartbeat extends expiry
    expect(store.heartbeatPathLease('TASK-1', 'srv-1', 4000, 5000)).toBe(true);
    expect(store.acquirePathLease('TASK-2', gitRepo, 'src/core/board', 'srv-1', 6500, 5000).ok).toBe(false);

    // Once expired, another task can acquire the overlapping scope
    const rAfterExpiry = store.acquirePathLease('TASK-2', gitRepo, 'src/core/board', 'srv-1', 9500, 5000);
    expect(rAfterExpiry.ok).toBe(true);
    store.releasePathLease('TASK-2', 'srv-1');
    store.releasePathLease('TASK-4', 'srv-1');
    expect(store.listPathLeases(9500)).toEqual([]);
  });
});
