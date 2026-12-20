import { describe, expect, it } from 'vitest';
import { gitContradictions, groundGitClaims } from '../src/core/channels/reply_pipeline.js';
import { readGitReceipt, renderGitReceipt, type GitExec } from '../src/core/channels/git_receipt.js';

const receipt = { branch: 'main', headSha: 'abc1234', dirtyFiles: 2 };

describe('git receipt grounding', () => {
  it('reads branch, HEAD and dirty files with read-only commands', async () => {
    const calls: string[] = [];
    const git: GitExec = async (_root, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'rev-parse --short HEAD') return 'abc1234\n';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'feature/x\n';
      if (key === 'status --porcelain') return ' M a.ts\n?? b.ts\n';
      throw new Error(key);
    };
    expect(await readGitReceipt({ root: 'r', git })).toEqual({ branch: 'feature/x', headSha: 'abc1234', dirtyFiles: 2 });
    expect(calls).toEqual(['rev-parse --short HEAD', 'rev-parse --abbrev-ref HEAD', 'status --porcelain']);
  });

  it('reports a detached HEAD as no branch, and an unreadable repo as undefined', async () => {
    const detached: GitExec = async (_root, args) => {
      const key = args.join(' ');
      return key === 'rev-parse --abbrev-ref HEAD' ? 'HEAD\n' : key === 'status --porcelain' ? '' : 'abc1234\n';
    };
    expect(await readGitReceipt({ root: 'r', git: detached })).toEqual({ branch: undefined, headSha: 'abc1234', dirtyFiles: 0 });
    expect(
      await readGitReceipt({
        root: 'r',
        git: async () => {
          throw new Error('not a repo');
        },
      })
    ).toBeUndefined();
  });

  it('renders one grounded line', () => {
    expect(renderGitReceipt(receipt)).toBe('Git: branch `main` at `abc1234`, 2 uncommitted file(s)');
    expect(renderGitReceipt({ ...receipt, branch: undefined, dirtyFiles: 0 })).toBe('Git: a detached HEAD at `abc1234`, clean tree');
  });

  it('annotates a push claim because chat runs no git', () => {
    const notes = gitContradictions('I pushed the fix to GitHub.', receipt);
    expect(notes[0]).toContain('this chat reply did not run git');
    expect(notes[0]).toContain('branch `main`');
    expect(notes[0]).toContain('abc1234');
  });

  it('corrects clean and dirty claims against the receipt', () => {
    expect(gitContradictions('The working tree is clean.', receipt)[0]).toContain('not clean');
    expect(gitContradictions('There are uncommitted changes.', { ...receipt, dirtyFiles: 0 })[0]).toContain('working tree is clean');
    expect(gitContradictions('The working tree is clean.', { ...receipt, dirtyFiles: 0 })).toEqual([]);
  });

  it('corrects "on main" when another branch or a detached HEAD is checked out', () => {
    expect(gitContradictions('We are on main.', { ...receipt, branch: 'feature/x' })[0]).toContain('`feature/x`');
    expect(gitContradictions('We are on main.', { ...receipt, branch: undefined })[0]).toContain('detached');
    expect(gitContradictions('We are on main.', receipt)).toEqual([]);
  });

  it('groundGitClaims stays quiet and runs no git when the reply does not talk about git', async () => {
    const git: GitExec = async () => {
      throw new Error('should not be called');
    };
    expect(await groundGitClaims('Hello there.', { root: 'r', git })).toBe('Hello there.');
  });

  it('groundGitClaims appends the correction using the injected git state', async () => {
    const git: GitExec = async (_root, args) => {
      const key = args.join(' ');
      if (key === 'rev-parse --short HEAD') return 'deadbee\n';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'status --porcelain') return ' M x.ts\n';
      throw new Error(key);
    };
    const grounded = await groundGitClaims('I committed and pushed everything.', { root: 'r', git });
    expect(grounded).toContain('did not run git');
    expect(grounded).toContain('deadbee');
    expect(grounded).toContain('1 uncommitted file(s)');
  });
});
