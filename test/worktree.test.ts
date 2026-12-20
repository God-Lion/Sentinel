import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { commitStaged, createWorktree, hasStagedChanges, reapOrphanedWorktrees, removeWorktree, resolveSandboxBase, stageChanges } from '../src/core/runtime/worktree.js';
import { buildGitPushArgs, resolveGitHubToken } from '../src/core/execution/pr_lifecycle.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());
const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

describe('the ephemeral worktree', () => {
  let repo: string;
  let wt: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-repo-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 't');
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n.pipeline/\n');
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');
    await fs.mkdir(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    await fs.writeFile(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
    wt = path.join(repo, '.pipeline', 'worktrees', 'run-1');
  });
  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('links node_modules so the run can build, and leaves the link out of what it stages', async () => {
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    expect(tree.dependenciesLinked).toBe(true);
    expect(await fs.readFile(path.join(wt, 'node_modules', 'dep', 'index.js'), 'utf8')).toContain('module.exports');

    await fs.writeFile(path.join(wt, 'a.txt'), 'two\n');
    await stageChanges(tree);
    expect((await git(wt, 'diff', '--cached', '--name-only')).split('\n')).toEqual(['a.txt']);
    await removeWorktree(tree, { keepBranch: false });
  });

  it('removes the worktree and its branch without touching the main checkout\'s node_modules', async () => {
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    expect(await removeWorktree(tree, { keepBranch: false })).toEqual([]);
    expect(await exists(wt)).toBe(false);
    expect(await git(repo, 'branch', '--list', 'agent/*')).toBe('');
    expect(await fs.readFile(path.join(repo, 'node_modules', 'dep', 'index.js'), 'utf8')).toContain('module.exports');
  });

  it('keeps the branch when a commit was made on it, because that may be the only copy of the work', async () => {
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    await fs.writeFile(path.join(wt, 'a.txt'), 'two\n');
    await stageChanges(tree);
    await git(wt, 'commit', '-q', '-m', 'work');
    await removeWorktree(tree, { keepBranch: true });
    expect(await exists(wt)).toBe(false);
    expect(await git(repo, 'branch', '--list', 'agent/*')).toContain('agent/task-1');
  });

  it('lets a retry of the same id start clean after a run that left everything behind', async () => {
    await createWorktree(repo, wt, 'agent/task-1');
    // No cleanup: the process died. The retry gets the same folder and branch name.
    const again = await createWorktree(repo, wt, 'agent/task-1');
    expect(await exists(path.join(wt, 'a.txt'))).toBe(true);
    expect(await removeWorktree(again, { keepBranch: false })).toEqual([]);
    expect(await git(repo, 'branch', '--list', 'agent/*')).toBe('');
  });

  it('bases a run on the sandbox integration branch when it exists, and never fetches to find it', async () => {
    expect(await resolveSandboxBase(repo)).toBeUndefined();

    await git(repo, 'branch', 'dev/agents/sandbox/integration');
    expect(await resolveSandboxBase(repo)).toBe('dev/agents/sandbox/integration');
    await git(repo, 'update-ref', '-d', 'refs/heads/dev/agents/sandbox/integration');

    const sha = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'update-ref', 'refs/remotes/origin/dev/agents/sandbox/integration', sha);
    expect(await resolveSandboxBase(repo)).toBe('origin/dev/agents/sandbox/integration');
  });

  it('starts the worktree from the sandbox base, so the run sees what already landed there', async () => {
    await git(repo, 'checkout', '-q', '-b', 'dev/agents/sandbox/integration');
    await fs.writeFile(path.join(repo, 'landed.txt'), 'landed\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'sandbox work');
    await git(repo, 'checkout', '-q', 'main');

    const tree = await createWorktree(repo, wt, 'dev/agents/sandbox/TASK-1', { baseRef: 'dev/agents/sandbox/integration' });
    expect(await fs.readFile(path.join(wt, 'landed.txt'), 'utf8')).toContain('landed');
    await removeWorktree(tree, { keepBranch: false });
  });

  it('does not commit the link in a repository that does not ignore node_modules', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '.pipeline/\n');
    await git(repo, 'commit', '-q', '-am', 'stop ignoring node_modules');
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    await fs.writeFile(path.join(wt, 'a.txt'), 'two\n');
    await stageChanges(tree);
    expect((await git(wt, 'diff', '--cached', '--name-only')).split('\n')).toEqual(['a.txt']);
    await removeWorktree(tree, { keepBranch: false });
  });

  it('sees no staged change when only the linked node_modules is untracked, and commits as synthetic-brain even without git config', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '.pipeline/\n');
    await git(repo, 'commit', '-q', '-am', 'stop ignoring node_modules');
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    await stageChanges(tree);
    expect(await hasStagedChanges(tree)).toBe(false);

    await git(repo, 'config', '--unset', 'user.name');
    await git(repo, 'config', '--unset', 'user.email');
    const saved = { ...process.env };
    const emptyConfig = path.join(repo, '.empty-gitconfig');
    await fs.writeFile(emptyConfig, '');
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' });
    delete process.env.PIPELINE_GIT_AUTHOR_NAME;
    delete process.env.PIPELINE_GIT_AUTHOR_EMAIL;
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_AUTHOR_EMAIL;
    try {
      await fs.writeFile(path.join(wt, 'a.txt'), 'two\n');
      await stageChanges(tree);
      expect(await hasStagedChanges(tree)).toBe(true);
      await commitStaged(tree, 'work');
      expect(await git(wt, 'log', '-1', '--format=%an')).toBe('synthetic-brain');
      expect(await git(wt, 'log', '-1', '--format=%ae')).toBe('synthetic-brain@users.noreply.github.com');
    } finally {
      process.env = saved;
    }
    await removeWorktree(tree, { keepBranch: false });
  });

  it('uses synthetic-brain commit identity instead of the repo owner git config', async () => {
    await git(repo, 'config', 'user.name', 'God-Lion');
    await git(repo, 'config', 'user.email', 'owner@example.com');
    const saved = { ...process.env };
    delete process.env.PIPELINE_GIT_AUTHOR_NAME;
    delete process.env.PIPELINE_GIT_AUTHOR_EMAIL;
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_AUTHOR_EMAIL;
    const tree = await createWorktree(repo, wt, 'agent/task-2');
    try {
      await fs.writeFile(path.join(wt, 'a.txt'), 'bot change\n');
      await stageChanges(tree);
      await commitStaged(tree, 'bot work');
      expect(await git(wt, 'log', '-1', '--format=%an')).toBe('synthetic-brain');
      expect(await git(wt, 'log', '-1', '--format=%cn')).toBe('synthetic-brain');
    } finally {
      process.env = saved;
    }
    await removeWorktree(tree, { keepBranch: false });
  });

  it('works without a node_modules to link', async () => {
    await fs.rm(path.join(repo, 'node_modules'), { recursive: true, force: true });
    const tree = await createWorktree(repo, wt, 'agent/task-1');
    expect(tree.dependenciesLinked).toBe(false);
    await removeWorktree(tree, { keepBranch: false });
  });

  it('pushes a synthetic-brain worktree commit to a remote and builds token-authenticated push args', async () => {
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-remote-'));
    try {
      await git(bare, 'init', '--bare', '-q');
      await git(repo, 'remote', 'add', 'origin', bare);
      await git(repo, 'config', 'push.autoSetupRemote', 'true');

      const tree = await createWorktree(repo, wt, 'agent/test-push');
      await fs.writeFile(path.join(wt, 'a.txt'), 'remote push test\n');
      await stageChanges(tree);
      await commitStaged(tree, 'test: push as synthetic-brain');
      await git(wt, 'push');

      expect(await git(bare, 'log', 'agent/test-push', '-1', '--format=%an <%ae>')).toBe(
        'synthetic-brain <synthetic-brain@users.noreply.github.com>'
      );
      await removeWorktree(tree, { keepBranch: true });
    } finally {
      await fs.rm(bare, { recursive: true, force: true });
    }

    expect(resolveGitHubToken({ PIPELINE_GH_TOKEN: 'tok_pipe', GH_TOKEN: 'tok_gh' })).toBe('tok_pipe');
    expect(resolveGitHubToken({ GH_TOKEN: 'tok_gh' })).toBe('tok_gh');
    const authArgs = buildGitPushArgs('agent/task-1', 'tok_pipe');
    expect(authArgs[0]).toBe('-c');
    expect(authArgs[1]).toContain('http.https://github.com/.extraheader=AUTHORIZATION: basic ');
    expect(authArgs.slice(2)).toEqual(['push', '-u', 'origin', 'agent/task-1']);
  });

  it('reaps orphaned worktrees and empty branches while preserving active tasks and branches with commits', async () => {
    const wtOrphan = path.join(repo, '.pipeline', 'worktrees', 'run-ORPHAN-1');
    const wtCommitted = path.join(repo, '.pipeline', 'worktrees', 'run-COMMIT-1');
    const wtActive = path.join(repo, '.pipeline', 'worktrees', 'run-ACTIVE-1');

    await createWorktree(repo, wtOrphan, 'agent/task-ORPHAN-1');
    const committedTree = await createWorktree(repo, wtCommitted, 'agent/task-COMMIT-1');
    await fs.writeFile(path.join(wtCommitted, 'saved.txt'), 'keep me\n');
    await stageChanges(committedTree);
    await commitStaged(committedTree, 'preserve committed work');
    const activeTree = await createWorktree(repo, wtActive, 'agent/task-ACTIVE-1');

    const reaped = await reapOrphanedWorktrees(repo, { activeTaskIds: new Set(['ACTIVE-1']) });

    expect(reaped.removedWorktrees.sort()).toEqual(['run-COMMIT-1', 'run-ORPHAN-1']);
    expect(reaped.removedBranches).toEqual(['agent/task-ORPHAN-1']);
    expect(reaped.keptBranchesWithCommits).toEqual(['agent/task-COMMIT-1']);
    expect(await exists(wtOrphan)).toBe(false);
    expect(await exists(wtCommitted)).toBe(false);
    expect(await exists(wtActive)).toBe(true);
    // Main checkout node_modules must remain intact
    expect(await exists(path.join(repo, 'node_modules', 'dep', 'index.js'))).toBe(true);

    await removeWorktree(activeTree, { keepBranch: false });
  });

  it('reaps sandbox run branches but never the sandbox integration branch', async () => {
    await git(repo, 'branch', 'dev/agents/sandbox/integration');
    await git(repo, 'branch', 'dev/agents/sandbox/TASK-ORPHAN-2');

    const reaped = await reapOrphanedWorktrees(repo);
    expect(reaped.removedBranches).toContain('dev/agents/sandbox/TASK-ORPHAN-2');
    expect(reaped.removedBranches).not.toContain('dev/agents/sandbox/integration');
    expect(await git(repo, 'branch', '--list', 'dev/agents/sandbox/integration')).toContain('integration');
  });

  it('reaps ephemeral probe branches even when they have commits while preserving attributed task branches with commits', async () => {
    const wtProbe = path.join(repo, '.pipeline', 'worktrees', 'run-probe-1');
    const wtAttr = path.join(repo, '.pipeline', 'worktrees', 'run-TASK-77');
    const probeTree = await createWorktree(repo, wtProbe, 'agent/task-probe-builtin-probe-0.99');
    await fs.writeFile(path.join(wtProbe, 'probe.md'), 'ephemeral\n');
    await stageChanges(probeTree);
    await commitStaged(probeTree, 'probe commit');

    const attrTree = await createWorktree(repo, wtAttr, 'agent/software-engineering/software-engineer/TASK-77');
    await fs.writeFile(path.join(wtAttr, 'real.txt'), 'real work\n');
    await stageChanges(attrTree);
    await commitStaged(attrTree, 'real commit');

    const reaped = await reapOrphanedWorktrees(repo);
    expect(reaped.removedBranches).toContain('agent/task-probe-builtin-probe-0.99');
    expect(reaped.keptBranchesWithCommits).toContain('agent/software-engineering/software-engineer/TASK-77');
  });
});
