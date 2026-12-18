import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  filterActionableDirtyEntries,
  formatAgentPrLabel,
  formatAttributedPrBody,
  formatAttributedPrTitle,
  publishWorktree,
  validatePrPreconditions,
} from '../src/core/execution/pr_lifecycle.js';
import {
  formatAgentBranch,
  formatAgentTag,
  formatAttributedCommitMessage,
  isEphemeralProbeId,
  isProbeBranch,
  isScopedAgentBranch,
  parseAgentTrailers,
} from '../src/core/execution/git_attribution.js';
import { createWorktree, removeWorktree } from '../src/core/runtime/worktree.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

describe('validatePrPreconditions', () => {
  it('blocks non-scoped branches, probe branches, dirty git status, and failing typecheck', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-gate-'));
    try {
      await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }));
      await fs.mkdir(path.join(tmp, 'node_modules'), { recursive: true });

      // 1. Non-scoped branch rejected
      const badBranch = await validatePrPreconditions({ branch: 'main', runRoot: tmp });
      expect(badBranch.ok).toBe(false);

      // 1b. Probe & synthetic branches rejected
      for (const probeBranch of [
        'agent/task-probe-builtin-probe-0.447748',
        'agent/test-synthetic-brain',
        'probe/builtin-probe-123',
      ]) {
        const res = await validatePrPreconditions({ branch: probeBranch, runRoot: tmp });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.reason).toMatch(/probe|synthetic/i);
      }

      // 2. Dirty git status rejected with actionable paths included
      const dirty = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi.fn().mockResolvedValueOnce({ stdout: ' M src/a.ts\n?? scratch.log\n', stderr: '' }),
      });
      expect(dirty.ok).toBe(false);
      if (!dirty.ok) {
        expect(dirty.reason).toContain('M src/a.ts');
        expect(dirty.dirtyEntries).toEqual(['M src/a.ts', '?? scratch.log']);
      }

      // 2b. Benign untracked ephemeral artifacts (linked node_modules, .pipeline/, *.tsbuildinfo) are ignored
      const benignOnly = await validatePrPreconditions({
        branch: 'agent/software-engineering/software-engineer/TASK-1',
        runRoot: tmp,
        dependenciesLinked: true,
        skipTypecheck: true,
        runCmd: vi.fn().mockResolvedValueOnce({
          stdout: '?? node_modules\n?? .pipeline/tmp.log\n?? tsconfig.tsbuildinfo\n',
          stderr: '',
        }),
      });
      expect(benignOnly).toEqual({ ok: true });

      // 3. Failing typecheck rejected
      const badTsc = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi
          .fn()
          .mockResolvedValueOnce({ stdout: '', stderr: '' })
          .mockRejectedValueOnce(new Error('TS2305: Module has no exported member')),
      });
      expect(badTsc.ok).toBe(false);

      // 4. Clean scoped branch + passing typecheck -> ok
      const good = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi
          .fn()
          .mockResolvedValueOnce({ stdout: '', stderr: '' })
          .mockResolvedValueOnce({ stdout: '', stderr: '' }),
      });
      expect(good).toEqual({ ok: true });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('filters actionable dirty status lines accurately', () => {
    expect(
      filterActionableDirtyEntries('?? node_modules\n?? .pipeline/cache.json\n M src/index.ts\n', {
        dependenciesLinked: true,
      })
    ).toEqual(['M src/index.ts']);
  });
});

describe('git attribution & probe guards', () => {
  it('formats attributed branches, probe branches, and milestone tags', () => {
    expect(isEphemeralProbeId('probe-builtin-probe-0.4477')).toBe(true);
    expect(isEphemeralProbeId('TASK-MXSNMNDQ3D3D')).toBe(false);
    expect(isProbeBranch('agent/task-probe-builtin-probe-0.123')).toBe(true);
    expect(isProbeBranch('agent/test-synthetic-brain')).toBe(true);
    expect(isProbeBranch('probe/builtin-probe-1')).toBe(true);
    expect(isScopedAgentBranch('agent/software-engineering/software-engineer/TASK-123')).toBe(true);
    expect(isScopedAgentBranch('agent/task-TASK-123')).toBe(true);
    expect(isScopedAgentBranch('agent/task-probe-builtin-probe-1')).toBe(false);

    expect(formatAgentBranch({ taskId: 'TASK-123', profile: 'software-engineering', agentRole: 'software-engineer' })).toBe(
      'agent/software-engineering/software-engineer/TASK-123'
    );
    expect(formatAgentBranch({ taskId: 'probe-builtin-probe-1', profile: 'godlion', agentRole: 'team' })).toBe(
      'probe/probe-builtin-probe-1'
    );
    expect(formatAgentTag({ taskId: 'TASK-123', agentRole: 'software-engineer', runId: 'run-TASK-123-42' })).toBe(
      'agent/software-engineer/TASK-123/run-task-123-42'
    );
  });

  it('formats and round-trip parses structured commit trailers including multi-agent handoffs', () => {
    const msg = formatAttributedCommitMessage('Implement queue drain', {
      taskId: 'TASK-99',
      runId: 'run-TASK-99-1234',
      profile: 'software-engineering',
      agentRole: 'software-engineer',
      activeAgents: ['software-engineer', 'dev-ops', 'code-reviewer'],
    });
    const parsed = parseAgentTrailers(msg);
    expect(parsed).toEqual({
      agentRole: 'software-engineer',
      agentProfile: 'software-engineering',
      pipelineRun: 'run-TASK-99-1234',
      boardTask: 'TASK-99',
      coAuthoredBy: ['dev-ops <synthetic-brain@users.noreply.github.com>'],
      reviewedBy: ['code-reviewer <synthetic-brain@users.noreply.github.com>'],
    });
  });

  it('skips git/PR side effects for probe runs and pushes attributed commits + milestone tag for real runs', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-attr-repo-'));
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-attr-bare-'));
    try {
      await git(bare, 'init', '--bare', '-q');
      await git(repo, 'init', '-q', '-b', 'main');
      await git(repo, 'config', 'user.email', 't@example.com');
      await git(repo, 'config', 'user.name', 't');
      await git(repo, 'remote', 'add', 'origin', bare);
      await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n.pipeline/\n');
      await fs.writeFile(path.join(repo, 'a.txt'), 'init\n');
      await git(repo, 'add', '-A');
      await git(repo, 'commit', '-q', '-m', 'init');

      // 1. Probe run must never commit or push
      const probeWtPath = path.join(repo, '.pipeline', 'worktrees', 'run-probe-1');
      const probeWt = await createWorktree(repo, probeWtPath, 'probe/probe-1');
      await fs.writeFile(path.join(probeWtPath, 'probe.txt'), 'ephemeral\n');
      const probeCommitted = await publishWorktree({
        id: 'probe-builtin-probe-1',
        title: 'Probe',
        worktree: probeWt,
        runRoot: probeWtPath,
        originalRoot: repo,
        branch: probeWt.branch,
        report: { status: 'EXECUTED_SUCCESSFULLY' } as never,
        emit: () => undefined,
      });
      expect(probeCommitted).toBe(false);
      await removeWorktree(probeWt, { keepBranch: false });

      // 2. Real task run commits with trailers, pushes branch, and pushes milestone tag
      const branch = formatAgentBranch({ taskId: 'TASK-42', profile: 'software-engineering', agentRole: 'software-engineer' });
      const taskWtPath = path.join(repo, '.pipeline', 'worktrees', 'run-TASK-42');
      const taskWt = await createWorktree(repo, taskWtPath, branch);
      await fs.writeFile(path.join(taskWtPath, 'a.txt'), 'updated\n');
      const report: any = { status: 'EXECUTED_SUCCESSFULLY', mutatedFiles: ['a.txt'] };
      const committed = await publishWorktree({
        id: 'TASK-42',
        title: 'Fix queue pickup',
        worktree: taskWt,
        runRoot: taskWtPath,
        originalRoot: repo,
        branch,
        report,
        emit: () => undefined,
        attribution: {
          taskId: 'TASK-42',
          runId: 'run-TASK-42-100',
          profile: 'software-engineering',
          agentRole: 'software-engineer',
          activeAgents: ['software-engineer', 'code-reviewer'],
        },
        pushTag: true,
        skipPrCreate: true,
      });
      expect(committed).toBe(true);
      const commitBody = await git(bare, 'log', branch, '-1', '--format=%B');
      const trailers = parseAgentTrailers(commitBody);
      expect(trailers.agentRole).toBe('software-engineer');
      expect(trailers.agentProfile).toBe('software-engineering');
      expect(trailers.pipelineRun).toBe('run-TASK-42-100');
      expect(trailers.boardTask).toBe('TASK-42');
      expect(trailers.reviewedBy).toContain('code-reviewer <synthetic-brain@users.noreply.github.com>');

      const tags = await git(bare, 'tag', '--list');
      expect(tags).toContain('agent/software-engineer/TASK-42/run-task-42-100');
      await removeWorktree(taskWt, { keepBranch: false });
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(bare, { recursive: true, force: true });
    }
  }, 60_000);

  it('formats PR title, body trailers, and role label with profile + agent attribution', () => {
    expect(
      formatAttributedPrTitle(
        'Fix TypeScript errors for ShadowEvaluator',
        'TASK-MXTBTXQF118B',
        { profile: 'godlion', agentRole: 'software-engineer' },
        'synthetic-brain'
      )
    ).toBe('[godlion/software-engineer] Fix TypeScript errors for ShadowEvaluator');

    expect(
      formatAttributedPrTitle(
        'Fallback title',
        'TASK-1',
        {},
        'synthetic-brain'
      )
    ).toBe('[synthetic-brain] Fallback title');

    expect(formatAgentPrLabel('SoftwareEngineer')).toBe('agent:softwareengineer');
    expect(formatAgentPrLabel('software-engineer')).toBe('agent:software-engineer');
    expect(formatAgentPrLabel(undefined)).toBeUndefined();

    const body = formatAttributedPrBody({
      id: 'TASK-MXTBTXQF118B',
      title: 'Fix TypeScript errors for ShadowEvaluator',
      agentName: 'synthetic-brain',
      attribution: {
        taskId: 'TASK-MXTBTXQF118B',
        runId: 'run-123',
        profile: 'godlion',
        agentRole: 'software-engineer',
      },
      report: { status: 'EXECUTED_SUCCESSFULLY', usage: { totalTokens: 420 } as any, mutatedFiles: ['src/a.ts'] },
      tier: 'review',
      reasons: '',
    });
    expect(body).toContain('Agent: software-engineer');
    expect(body).toContain('Profile: godlion');
    expect(body).toContain('Run-ID: run-123');
    expect(body).toContain('Task-ID: TASK-MXTBTXQF118B');
  });
});
