import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAndMergeInWorktree } from '../src/core/improvement/worktree_gate.js';

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 });

const tempDirs: string[] = [];

async function initTempRepo(): Promise<{ repoRoot: string; baseHead: string }> {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'sentinel-wt-gate-'));
  tempDirs.push(repoRoot);
  await git(repoRoot, 'init');
  await git(repoRoot, 'config', 'user.name', 'Test User');
  await git(repoRoot, 'config', 'user.email', 'test@example.com');
  await git(repoRoot, 'config', 'core.autocrlf', 'false');
  mkdirSync(path.join(repoRoot, 'src', 'core'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'src', 'core', 'hello.ts'), 'export const value = 1;\n', 'utf8');
  await git(repoRoot, 'add', '-A');
  await git(repoRoot, 'commit', '-m', 'initial commit');
  const baseHead = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  return { repoRoot, baseHead };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('validateAndMergeInWorktree', () => {
  it('verifies inside a disposable worktree, fast-forward merges, and cleans up', async () => {
    const { repoRoot, baseHead } = await initTempRepo();
    let seenInWorktree = '';

    const result = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 42,
      writes: [{ path: 'src/core/hello.ts', content: 'export const value = 2;\n' }],
      commitMessage: 'proposal #42: update value',
      verifyCommand: async (wtPath) => {
        seenInWorktree = readFileSync(path.join(wtPath, 'src', 'core', 'hello.ts'), 'utf8');
        // Main checkout must remain untouched during validation
        expect(readFileSync(path.join(repoRoot, 'src', 'core', 'hello.ts'), 'utf8')).toBe('export const value = 1;\n');
        return { ok: true };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.merged).toBe(true);
    expect(result.worktreeRemoved).toBe(true);
    expect(result.errors).toEqual([]);
    expect(seenInWorktree).toBe('export const value = 2;\n');
    expect(result.baseCommit).toBe(baseHead);
    expect(result.headAfter).toBe(result.candidateCommit);
    expect(result.headAfter).not.toBe(baseHead);
    expect(readFileSync(path.join(repoRoot, 'src', 'core', 'hello.ts'), 'utf8')).toBe('export const value = 2;\n');

    const branches = (await git(repoRoot, 'branch', '--list', result.branch)).stdout.trim();
    expect(branches).toBe('');
  });

  it('leaves main checkout untouched and cleans up when verification fails', async () => {
    const { repoRoot, baseHead } = await initTempRepo();

    const result = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 'fail-1',
      writes: [{ path: 'src/core/new_file.ts', content: 'export const broken = true;\n' }],
      commitMessage: 'proposal fail-1',
      verifyCommand: async () => ({ ok: false, detail: 'simulated test failure' }),
    });

    expect(result.ok).toBe(false);
    expect(result.merged).toBe(false);
    expect(result.worktreeRemoved).toBe(true);
    expect(result.errors.join(' ')).toContain('simulated test failure');
    expect((await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim()).toBe(baseHead);
    expect(existsSync(path.join(repoRoot, 'src', 'core', 'new_file.ts'))).toBe(false);
  });

  it('refuses non-fast-forward merge when main HEAD moves during verification', async () => {
    const { repoRoot, baseHead } = await initTempRepo();

    const result = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 'diverge-1',
      writes: [{ path: 'src/core/hello.ts', content: 'export const value = 99;\n' }],
      commitMessage: 'proposal diverge-1',
      verifyCommand: async () => {
        writeFileSync(path.join(repoRoot, 'other.txt'), 'concurrent main change\n', 'utf8');
        await git(repoRoot, 'add', 'other.txt');
        await git(repoRoot, 'commit', '-m', 'concurrent commit');
        return { ok: true };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.merged).toBe(false);
    expect(result.worktreeRemoved).toBe(true);
    expect(result.errors.join(' ')).toMatch(/non-fast-forward/i);
    expect(result.baseCommit).toBe(baseHead);
    expect(readFileSync(path.join(repoRoot, 'src', 'core', 'hello.ts'), 'utf8')).toBe('export const value = 1;\n');
  });

  it('fails closed on dirty main checkout, traversal, improver self-edit, and denied paths', async () => {
    const { repoRoot } = await initTempRepo();

    const traversal = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 't1',
      writes: [{ path: '../outside.ts', content: 'bad' }],
      commitMessage: 'bad',
    });
    expect(traversal.ok).toBe(false);
    expect(traversal.errors.join(' ')).toMatch(/unsafe target path/i);

    const improver = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 't2',
      writes: [{ path: 'src/core/improvement/profiles/improver/profile.yaml', content: 'bad' }],
      commitMessage: 'bad',
    });
    expect(improver.ok).toBe(false);
    expect(improver.errors.join(' ')).toMatch(/improver profile/i);

    const denied = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 't3',
      writes: [{ path: '.git/config', content: 'bad' }],
      commitMessage: 'bad',
    });
    expect(denied.ok).toBe(false);
    expect(denied.errors.join(' ')).toMatch(/Policy denied/i);

    writeFileSync(path.join(repoRoot, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirty = await validateAndMergeInWorktree({
      repoRoot,
      proposalId: 't4',
      writes: [{ path: 'src/core/hello.ts', content: 'export const value = 3;\n' }],
      commitMessage: 'dirty',
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.errors.join(' ')).toMatch(/uncommitted changes/i);
  });
});
