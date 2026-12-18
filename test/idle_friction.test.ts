import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BoardTask } from '../src/core/board/types.js';
import type { Lesson, LessonStore } from '../src/core/memory/lessons.js';
import { validateAutomationProposal } from '../src/core/entity/ideation.js';
import {
  createFrictionSynthesisJob,
  detectFrictionSignals,
  frictionFingerprint,
} from '../src/core/runtime/idle_friction.js';
import { IdleStateStore } from '../src/core/runtime/idle_store.js';

const makeLesson = (id: number, files: string[], text: string): Lesson =>
  ({
    id,
    workspace: 'ws-1',
    route: 'engineering',
    files,
    text,
    createdAt: Date.now(),
  }) as unknown as Lesson;

const makeTask = (over: Partial<BoardTask> & { id: string; title: string }): BoardTask =>
  ({
    app: 'default',
    description: '',
    status: 'done',
    assignee: null,
    priority: 1,
    highImpact: false,
    targetDirectory: 'src',
    budgetUsd: 1,
    origin: 'human',
    tokensSpent: 0,
    costUsd: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }) as BoardTask;

describe('detectFrictionSignals', () => {
  it('clusters recurring lessons, failures, and repeat manual tasks while ignoring low-signal noise', () => {
    const lessons = [
      makeLesson(1, ['src/a.ts'], 'Typecheck failed on import'),
      makeLesson(2, ['src/a.ts'], 'Missing extension in import'),
      makeLesson(3, ['src/a.ts'], 'Repeated import error in src/a.ts'),
      makeLesson(4, ['src/oneoff.ts'], 'One-off lesson should be ignored'),
    ];
    const tasks = [
      makeTask({ id: 'TASK-F1', title: 'Fix nightly sync', status: 'failed', note: 'timeout' }),
      makeTask({ id: 'TASK-F2', title: 'Fix nightly sync', status: 'failed', note: 'timeout' }),
      makeTask({ id: 'TASK-R1', title: 'Rotate staging logs', status: 'done', origin: 'human' }),
      makeTask({ id: 'TASK-R2', title: 'Rotate staging logs', status: 'done', origin: 'human' }),
      makeTask({ id: 'TASK-R3', title: 'Rotate staging logs', status: 'done', origin: 'human' }),
      makeTask({ id: 'TASK-NOISE', title: 'Single task', status: 'failed' }),
    ];

    const signals = detectFrictionSignals({ lessons, tasks });
    expect(signals.map((s) => s.kind).sort()).toEqual(['failure', 'lesson', 'repeat_task']);
    expect(signals.find((s) => s.kind === 'lesson')?.evidenceIds).toEqual(['lesson:1', 'lesson:2', 'lesson:3']);
    expect(signals.find((s) => s.kind === 'failure')?.evidenceIds).toEqual(['TASK-F1', 'TASK-F2']);
    expect(signals.find((s) => s.kind === 'repeat_task')?.evidenceIds).toEqual(['TASK-R1', 'TASK-R2', 'TASK-R3']);
  });
});

describe('validateAutomationProposal', () => {
  it('drops proposals with missing fields, hallucinated IDs, missing files, or policy-denied paths', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'friction-prop-'));
    try {
      await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmp, 'src/real.ts'), 'export const x = 1;\n');

      const allowedTaskIds = new Set(['TASK-F1', 'TASK-F2']);

      // Missing files (e.g. hallucinated persistence_manager.ts) -> rejected
      expect(
        validateAutomationProposal(
          {
            title: 'Auto-fix sync',
            trigger: 'On sync failure',
            automation: 'Run config check',
            acceptanceCheck: 'pnpm run typecheck passes',
            evidence: { lessonIds: [], taskIds: ['TASK-F1'], files: ['src/persistence_manager.ts'] },
          },
          { workspaceRoot: tmp, allowedTaskIds }
        )
      ).toBeUndefined();

      // Policy-denied core path -> rejected
      expect(
        validateAutomationProposal(
          {
            title: 'Rewrite models types',
            trigger: 'On TS2305',
            automation: 'Edit types.ts',
            acceptanceCheck: 'tsc passes',
            evidence: { lessonIds: [], taskIds: ['TASK-F1'], files: ['src/core/models/types.ts'] },
          },
          { workspaceRoot: tmp, allowedTaskIds }
        )
      ).toBeUndefined();

      // Hallucinated task IDs -> rejected
      expect(
        validateAutomationProposal(
          {
            title: 'Auto-fix sync',
            trigger: 'On sync failure',
            automation: 'Run config check',
            acceptanceCheck: 'pnpm run typecheck passes',
            evidence: { lessonIds: [], taskIds: ['TASK-FAKE999'], files: ['src/real.ts'] },
          },
          { workspaceRoot: tmp, allowedTaskIds }
        )
      ).toBeUndefined();

      // Valid proposal with real file and allowed evidence -> accepted
      const valid = validateAutomationProposal(
        {
          title: 'Pre-flight sync check',
          trigger: 'Before nightly sync runs',
          automation: 'Validate workspace paths and retry once on transient timeout',
          acceptanceCheck: 'Zero timeout failures across 3 consecutive runs',
          evidence: { lessonIds: [], taskIds: ['TASK-F1', 'TASK-F2'], files: ['src/real.ts'] },
        },
        { workspaceRoot: tmp, allowedTaskIds }
      );
      expect(valid).toBeDefined();
      expect(valid?.evidence.files).toEqual(['src/real.ts']);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('createFrictionSynthesisJob', () => {
  it('does not call the model when no friction clusters exist, and deduplicates filed proposals', async () => {
    const store = new IdleStateStore(':memory:');
    const architect = vi.fn();
    const created: Array<{ title: string; description: string; status: 'backlog' }> = [];
    const emptyLessons = { workspaces: () => [], recent: () => [] } as unknown as LessonStore;

    // 1. No signals -> due() is false, zero model calls
    const idleJob = createFrictionSynthesisJob({
      lessons: () => emptyLessons,
      tasks: () => [],
      createBacklogTask: (card) => created.push(card),
      architect,
      store,
    });
    expect(idleJob.due?.()).toBe(false);
    expect(architect).not.toHaveBeenCalled();

    // 2. Recurring failure cluster -> calls architect once, files backlog card, then deduplicates
    const tasks: BoardTask[] = [
      makeTask({ id: 'TASK-F1', title: 'Sync workspace config', status: 'failed', note: 'ENOENT' }),
      makeTask({ id: 'TASK-F2', title: 'Sync workspace config', status: 'failed', note: 'ENOENT' }),
    ];
    architect.mockResolvedValueOnce(
      JSON.stringify({
        title: 'Automate workspace config validation',
        trigger: 'Before workspace sync starts',
        automation: 'Verify required config files exist and report missing paths early',
        acceptanceCheck: 'Sync pre-flight test passes with missing-file guard',
        evidence: { lessonIds: [], taskIds: ['TASK-F1', 'TASK-F2'], files: [] },
      })
    );

    const job = createFrictionSynthesisJob({
      lessons: () => emptyLessons,
      tasks: () => tasks,
      createBacklogTask: (card) => {
        created.push(card);
        tasks.push(makeTask({ id: 'TASK-PROP1', title: card.title, description: card.description, status: 'backlog', origin: 'agent' }));
      },
      architect,
      store,
    });

    expect(job.due?.()).toBe(true);
    const summary = await job.run({ signal: new AbortController().signal, log: () => {} });
    expect(summary).toContain('filed backlog automation proposal');
    expect(created).toHaveLength(1);
    expect(created[0].status).toBe('backlog');
    expect(created[0].description).toContain(frictionFingerprint('failure', 'sync workspace config', []));

    // Already settled in idle.db and present in board tasks -> no second call
    expect(job.due?.()).toBe(false);
    expect(architect).toHaveBeenCalledTimes(1);
  });
});
