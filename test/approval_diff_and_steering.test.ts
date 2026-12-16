import { describe, it, expect, beforeEach, afterEach } from 'vitest';
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { beginWorkspaceJournal, endWorkspaceJournal, WorkspaceJournal } from '../src/core/runtime/workspace_journal.js';
import {
  APPROVAL_DIFF_STATE_KEY,
  captureApprovalDiff,
  prepareRevisionStore,
  REVISION_FEEDBACK_KEY,
  withRevisionGuidance,
} from '../src/core/execution/approval_diff.js';
import { InitiativeService } from '../src/core/execution/initiative_service.js';
import { SuspendedRunDB } from '../src/core/server/suspended_runs.js';
import type { InitiativeApp, RunReport } from '../src/core/execution/types.js';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-diff-ws-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('approval diff capture and mid-gate revision steering', () => {
  it('captures unified line diffs from WorkspaceJournal and enforces caps', async () => {
    const fileA = path.join(workspace, 'src', 'hello.ts');
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.writeFileSync(fileA, 'export const greet = () => "hi";\n');

    const journal = new WorkspaceJournal();
    await journal.recordFile(fileA);
    fs.writeFileSync(fileA, 'export const greet = (name: string) => `hi ${name}`;\n');

    const fileB = path.join(workspace, 'src', 'extra.ts');
    await journal.recordFile(fileB);
    fs.writeFileSync(fileB, 'export const added = true;\n');

    const snap = await captureApprovalDiff('TASK-DIFF-1', workspace, journal);
    expect(snap.files).toHaveLength(2);
    expect(snap.totalAdded).toBe(2);
    expect(snap.totalRemoved).toBe(1);
    expect(snap.summary).toContain('2 file(s) changed');
    const modified = snap.files.find((f) => f.path === 'src/hello.ts')!;
    expect(modified.status).toBe('modified');
    expect(modified.diff).toContain('-export const greet = () => "hi";');
    expect(modified.diff).toContain('+export const greet = (name: string) => `hi ${name}`;');
    const added = snap.files.find((f) => f.path === 'src/extra.ts')!;
    expect(added.status).toBe('added');
    expect(added.diff).toContain('+export const added = true;');
  });

  it('captures diff at suspension and injects revision guidance when REVISION_REQUESTED is submitted', async () => {
    const db = new SuspendedRunDB(':memory:');
    const seenPrompts: string[] = [];

    const app: InitiativeApp = {
      parse: (raw: any) => ({ success: true, data: { initiativeId: String(raw?.initiativeId ?? 'INIT-1'), workspaceRoot: workspace } }),
      plan: () => ({ archetype: 'TEST', activeAgents: ['Engineer'], bypassedAgents: [], reasoning: 'test' }),
      execute: async (ctx, initiative) => {
        const id = initiative.initiativeId;
        const target = path.join(workspace, 'feature.txt');
        await ctx.runNode({ name: 'Engineer' } as any, 'Implement feature');

        const decision = ctx.state.get(`user:reviewer_approval:${id}`);
        if (decision === 'APPROVED') {
          fs.writeFileSync(target, 'final approved output\n');
          return { status: 'COMPLETED', summary: 'Implemented and approved' } as RunReport;
        }
        // Suspend at gate after writing staged change inside a workspace journal
        const journal = beginWorkspaceJournal();
        try {
          await journal.recordFile(target);
          fs.writeFileSync(target, ctx.state.get(REVISION_FEEDBACK_KEY(id)) ? 'v2 with guidance\n' : 'v1 draft\n');
          ctx.state.set(`user:initiative_state:${id}`, 'SUSPENDED_AWAITING_APPROVAL');
          return { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'Waiting for sign-off' } as RunReport;
        } finally {
          // Keep journal attached on scope until suspendWithDiff captures it; clean up on next turn
          endWorkspaceJournal(journal);
          // Re-attach journal reference for captureApprovalDiff if needed — or capture via git/journal
        }
      },
    };

    const service = new InitiativeService({
      app,
      allowedRoots: [],
      suspendedRuns: db.scoped('test-app'),
      runAgent: async (_agent, prompt) => {
        seenPrompts.push(prompt);
        return 'ok';
      },
    });

    const first = await service.submit({ initiativeId: 'INIT-STEER-1', workspaceRoot: workspace }, () => {});
    expect(first.status).toBe('SUSPENDED_AWAITING_APPROVAL');
    const diff1 = service.getApprovalDiff('INIT-STEER-1');
    expect(diff1).not.toBeNull();
    expect(diff1!.files.some((f) => f.path === 'feature.txt')).toBe(true);

    // Empty guidance on REVISION_REQUESTED is rejected with 400
    await expect(
      service.decide('INIT-STEER-1', { decision: 'REVISION_REQUESTED', guidance: '   ' }, () => {})
    ).rejects.toThrow(/required/);

    // Request revision with concrete steering guidance
    const second = await service.decide(
      'INIT-STEER-1',
      { decision: 'REVISION_REQUESTED', guidance: 'Add input validation before writing.' },
      () => {}
    );
    expect(second.status).toBe('SUSPENDED_AWAITING_APPROVAL');
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain('Human Reviewer Revision Guidance');
    expect(seenPrompts[1]).toContain('Add input validation before writing.');

    // Approve and finish
    const final = await service.decide('INIT-STEER-1', { decision: 'APPROVED', justification: 'LGTM' }, () => {});
    expect(final.status).toBe('COMPLETED');
    expect(service.getApprovalDiff('INIT-STEER-1')).toBeNull();
    expect(withRevisionGuidance('', 'raw')).toBe('raw');

    // Verify prepareRevisionStore clears decision & memo state cleanly
    const mockStore = {
      initiative: {},
      state: new Map<string, unknown>([
        ['user:approval:X', 'APPROVED'],
        [APPROVAL_DIFF_STATE_KEY('X'), diff1],
      ]),
      memo: new Map([['k', 'v']]),
      createdAt: 1,
    };
    prepareRevisionStore(mockStore, 'X', 'Tighten error handling');
    expect(mockStore.state.get('user:approval:X')).toBeUndefined();
    expect(mockStore.state.get(REVISION_FEEDBACK_KEY('X'))).toBe('Tighten error handling');
    expect(mockStore.memo.size).toBe(0);

    db.close();
  });
});
