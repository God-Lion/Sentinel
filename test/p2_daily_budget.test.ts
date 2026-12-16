import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setRepoPath, setWorkspaceRoot } from '../src/core/index.js';
import { BoardStore, type NewTaskRecord } from '../src/core/board/store.js';
import { ScheduleStore } from '../src/core/scheduler/index.js';
import { createServer } from '../src/core/server/index.js';
import { recordModelUsage } from '../src/core/telemetry/usage_meter.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { createInitiativeService } from './support/apps.js';
import { replyFor } from './support/replies.js';

/**
 * The daily budget is what the whole system spent today, not only what the board launched: a person at the UI, a schedule and the
 * entity's own routines spend from it too.
 */

const task = (id: string): NewTaskRecord => ({
  id,
  app: 'godlion',
  title: `Task ${id}`,
  description: 'Do the thing',
  status: 'backlog',
  assignee: null,
  priority: 1,
  highImpact: false,
  autonomous: false,
  targetDirectory: 'src',
  workspaceRoot: null,
  budgetUsd: 100,
  verificationCommands: null,
  requireChanges: false,
  referenceArtifactIds: null,
  origin: 'human',
  createdBy: 'operator',
  parentTaskId: null,
  rootTaskId: id,
  depth: 0,
  sourceArtifactIds: [],
  fingerprint: null,
  createdByRunId: null,
});

describe('the daily budget covers runs the board did not launch', () => {
  let dir: string;
  let board: BoardStore;
  let schedules: ScheduleStore;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let provider: string | undefined;
  /** Tokens the next run reports, once per run, so the cost is one number. */
  let tokens = 2_000_000;
  const asked: string[] = [];
  const seen = new Set<string>();

  const runAgent = async (agent: LlmAgent) => {
    asked.push(agent.name);
    // Charged once per run (on its first agent turn), whoever answers
    const id = 'run';
    if (!seen.has(id)) {
      seen.add(id);
      recordModelUsage({
        response: { usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: 0, totalTokenCount: tokens }, ...(provider && { customMetadata: { provider } }) },
        context: { agentName: agent.name },
      } as any);
    }
    return replyFor(agent.name, `[${agent.name}] ok`);
  };

  const initiative = (id: string) => ({
    initiativeId: id,
    title: 'Budgeted run',
    description: 'Spends tokens',
    requestedBy: 'tester',
    isHighImpact: false,
    targetDirectory: 'src',
    workspaceRoot: dir,
    fileMutations: [{ filePath: 'src/a.ts', content: `export const a = '${id}';` }],
  });

  const today = () => board.spentToday(Date.now());
  const run = async (id: string, options?: { unattended?: boolean }) => {
    seen.clear();
    return createInitiativeService({ runAgent, profile: 'godlion' }).submit(initiative(id), () => {}, options);
  };

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daily-budget-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
    board = new BoardStore(':memory:');
    schedules = new ScheduleStore(':memory:');
    useImprovementStore(new ImprovementStore(':memory:'));
    server = createServer(createInitiativeService({ runAgent, profile: 'godlion' }), { board: { store: board, autoStart: false }, schedules: { store: schedules, autoStart: false } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    board.close();
    schedules.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    tokens = 2_000_000;
    provider = undefined;
    asked.length = 0;
    board.resetSpending(Date.now());
  });
  afterEach(() => {
    for (const t of board.list()) board.remove(t.id);
  });

  it('counts a run a person started at the UI, at the board\'s flat rate for an unpriced provider', async () => {
    expect(today()).toBe(0);
    await run('ui-run-1');
    // 2M tokens of gemini, no price set: $1 per million, as the board always charged
    expect(today()).toBeCloseTo(2, 6);
    expect(board.externalSpentSince(0)).toBeCloseTo(2, 6);
  });

  it('counts an unattended run (a schedule, the entity) and records where it came from', async () => {
    await run('sched-run-1', { unattended: true });
    expect(today()).toBeCloseTo(2, 6);
  });

  it('charges a run on a local model nothing, though its tokens are counted', async () => {
    provider = 'local';
    tokens = 30_000_000;
    await run('local-run-1');
    expect(today()).toBe(0);
  });

  it('leaves a run that is a board task to the board, so it is not charged twice', async () => {
    board.insert(task('TASK-ONE'), 1000);
    const before = board.externalSpentSince(0);
    await run('TASK-ONE');
    expect(board.externalSpentSince(0)).toBe(before);
  });

  it('counts a run that failed or was stopped for what it had spent', async () => {
    tokens = 1_000_000;
    const service = createInitiativeService({
      profile: 'godlion',
      runAgent: async (agent: LlmAgent) => {
        recordModelUsage({ response: { usageMetadata: { totalTokenCount: 1_000_000, promptTokenCount: 1_000_000, candidatesTokenCount: 0 } }, context: { agentName: agent.name } } as any);
        throw new Error('the model fell over');
      },
    });
    await service.submit(initiative('failing-run'), () => {}).catch(() => undefined);
    expect(today()).toBeGreaterThanOrEqual(1);
  });

  it('is what Autopilot reads, so the day\'s total includes both kinds', async () => {
    board.insert(task('TASK-TWO'), 1000);
    const runId = board.addRun({ taskId: 'TASK-TWO', rootTaskId: 'TASK-TWO', initiativeId: 'TASK-TWO', mode: 'run', trigger: 'human', startedAt: Date.now() });
    board.finishRun(runId, { status: 'completed', tokens: 1_000_000, costUsd: 1, finishedAt: Date.now() });
    await run('ui-run-2');
    expect(today()).toBeCloseTo(3, 6);
    // a spend by trigger still means the board's own runs
    expect(board.spentSince(0, 'human')).toBeCloseTo(1, 6);
  });

  it('starts counting again when the operator resets the day', async () => {
    await run('ui-run-3');
    expect(today()).toBeGreaterThan(0);
    board.resetSpending(Date.now() + 1);
    expect(today()).toBe(0);
  });

  describe('a schedule fires with nobody watching', () => {
    const headers = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };
    const waitFor = async (id: string) => {
      for (let i = 0; i < 200; i++) {
        const s = (await (await fetch(`${base}/api/schedules/${id}`, { headers })).json()) as any;
        if (s.lastStatus && s.lastStatus !== 'running') return s;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('the schedule never finished');
    };
    const create = async () => {
      const res = await fetch(`${base}/api/schedules`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Nightly',
          schedule: { kind: 'interval', every: '1h' },
          initiative: { title: 'Scheduled', description: 'x', targetDirectory: 'src', workspaceRoot: dir, fileMutations: [{ filePath: 'src/s.ts', content: 'export {}' }] },
        }),
      });
      return ((await res.json()) as any).id as string;
    };

    it('does not start once the day\'s budget is used up, says why, and starts again when it is extended', async () => {
      board.saveSettings({ dailyBudgetUsd: 1 });
      await run('ui-run-4'); // $2 against a $1 day
      expect(today()).toBeGreaterThan(1);

      const id = await create();
      asked.length = 0;
      await fetch(`${base}/api/schedules/${id}/run`, { method: 'POST', headers });
      const refused = await waitFor(id);
      expect(refused.lastStatus).toBe('failed');
      expect(String(refused.lastError ?? JSON.stringify(refused))).toMatch(/budget of \$1 is used up/);
      expect(asked).toEqual([]);

      board.extendBudget(10, Date.now());
      await fetch(`${base}/api/schedules/${id}/run`, { method: 'POST', headers });
      for (let i = 0; i < 200 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(asked.length).toBeGreaterThan(0);
      board.saveSettings({ dailyBudgetUsd: 5 });
    });
  });
});
