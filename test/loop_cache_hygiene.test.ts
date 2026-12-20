import { describe, it, expect } from 'vitest';
import { WorkingSetLedger } from '../src/core/runtime/working_set_ledger.js';
import { getWorkingSetLedger, resetRunGuards } from '../src/core/runtime/run_guards.js';
import { outcomeOf } from '../src/core/board/outcome.js';
import type { TaskRecord } from '../src/core/board/store.js';

describe('Phase 3: Loop & Cache Hygiene', () => {
  describe('WorkingSetLedger', () => {
    it('detects duplicate read ranges already in context and invalidates them on write', () => {
      const ledger = new WorkingSetLedger();
      const first = ledger.recordReadRange('src/core/app.ts', 0, 1000, 'const a = 1;');
      expect(first.alreadyInContext).toBe(false);

      // Identical sub-range with same content hash is flagged as already in context
      const dup = ledger.recordReadRange('src/core/app.ts', 0, 500, 'const a = 1;');
      expect(dup.alreadyInContext).toBe(true);
      expect(dup.notice).toMatch(/Already in context/);

      // Writing the file invalidates cached read ranges
      ledger.recordFileWrite('src/core/app.ts', 'const a = 2;');
      const afterWrite = ledger.recordReadRange('src/core/app.ts', 0, 500, 'const a = 2;');
      expect(afterWrite.alreadyInContext).toBe(false);
    });

    it('detects repeated failed commands and unchanged typecheck errors until a file is edited', () => {
      const ledger = new WorkingSetLedger();
      ledger.recordFailedCommand('pnpm run typecheck', 'src/a.ts(10,5): error TS2322: Type string is not assignable');
      const repeated = ledger.checkFailedCommand('pnpm  run  typecheck');
      expect(repeated.repeated).toBe(true);
      expect(repeated.notice).toMatch(/Unchanged since last error/);

      ledger.recordTypecheckOutcome(false, 'src/a.ts(10,5): error TS2322');
      const tcUnchanged = ledger.checkTypecheckUnchanged();
      expect(tcUnchanged.unchanged).toBe(true);
      expect(tcUnchanged.notice).toMatch(/Unchanged since last typecheck error/);

      // Editing a file changes the file-state hash and clears the unchanged-typecheck block
      ledger.recordFileWrite('src/a.ts', 'export const fixed = true;');
      expect(ledger.checkTypecheckUnchanged().unchanged).toBe(false);
      expect(ledger.checkFailedCommand('pnpm run typecheck').repeated).toBe(false);

      // Passing typecheck clears lastTypecheckError
      ledger.recordTypecheckOutcome(true);
      expect(ledger.snapshot().lastTypecheckError).toBeUndefined();
    });

    it('produces deterministic, prefix-stable summaries without volatile timestamps', () => {
      const l1 = new WorkingSetLedger();
      const l2 = new WorkingSetLedger();

      l1.setWorktreePath('/repo/.worktrees/t1');
      l1.recordReadRange('src/b.ts', 0, 100, 'b');
      l1.recordReadRange('src/a.ts', 0, 100, 'a');
      l1.recordTypecheckOutcome(false, 'TS2322 in src/a.ts');

      // Insert in reverse order on l2
      l2.setWorktreePath('/repo/.worktrees/t1');
      l2.recordReadRange('src/a.ts', 0, 100, 'a');
      l2.recordReadRange('src/b.ts', 0, 100, 'b');
      l2.recordTypecheckOutcome(false, 'TS2322 in src/a.ts');

      expect(l1.formatStableSummary()).toBe(l2.formatStableSummary());
      expect(l1.formatStableSummary()).toContain('in_context_reads: src/a.ts, src/b.ts');
    });

    it('binds a per-run WorkingSetLedger to run_guards and resets cleanly', () => {
      resetRunGuards();
      const ledger = getWorkingSetLedger();
      ledger.setWorktreePath('/tmp/wt-1');
      expect(getWorkingSetLedger().getWorktreePath()).toBe('/tmp/wt-1');
      resetRunGuards();
      expect(getWorkingSetLedger().getWorktreePath()).toBeUndefined();
    });
  });

  describe('Board outcome classification', () => {
    it('distinguishes empty_diff no-op runs from regular failures', () => {
      const task = {
        id: 'TASK-EMPTY-1',
        app: 'software_engineering',
        title: 'Fix bug',
        description: 'Fix the bug',
        status: 'running',
        assignee: { kind: 'profile', id: 'software_engineering' },
        priority: 1,
        highImpact: false,
        autonomous: true,
        targetDirectory: '.',
        workspaceRoot: '/repo',
        budgetUsd: 5,
        verificationCommands: null,
        requireChanges: true,
        readOnly: false,
        referenceArtifactIds: null,
        envProbes: null,
        origin: 'user',
        createdBy: 'owner',
        parentTaskId: null,
        rootTaskId: 'TASK-EMPTY-1',
        depth: 0,
        sourceArtifactIds: [],
        fingerprint: null,
        createdByRunId: null,
        goalId: null,
        note: null,
        result: null,
        artifactIds: [],
        tokensSpent: 0,
        costUsd: 0,
        claimedBy: 'autopilot',
        startedAt: 1000,
        finishedAt: null,
        createdAt: 1000,
        updatedAt: 1000,
        revision: 1,
      } as TaskRecord;

      const outcome = outcomeOf(
        task,
        {
          report: {
            status: 'COMPLETED',
            summary: 'Inspected files',
            mutatedFiles: [],
          } as any,
          events: [],
        },
        1000,
        2000,
        false
      );
      expect(outcome.status).toBe('failed');
      expect(outcome.label).toBe('empty_diff');
      expect(outcome.emptyDiff).toBe(true);
      expect(outcome.transient).toBeUndefined();
    });
  });
});
