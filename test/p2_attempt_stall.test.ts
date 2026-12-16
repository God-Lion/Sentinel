import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setRepoPath, setVerificationExecutor, setWorkspaceRoot } from '../src/core/index.js';
import { ENVIRONMENT_ERRORS_DECISIVE, assessAttempts, countEnvironmentErrors, recordAttempt, type AttemptRecord } from '../src/core/app/engineering.js';
import { godlion, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

/**
 * The remediation loop stops when another pass cannot change the outcome: the checks cannot run here (a database that is down), or the
 * last passes only repeated each other. Each pass is a whole engineer turn, so this is most of what a doomed run costs.
 */

const attempt = (over: Partial<AttemptRecord> & { iteration: number }): AttemptRecord => ({ files: ['a.ts'], findings: ['tests failed'], verification: [], summary: '', ...over });

describe('countEnvironmentErrors', () => {
  it('counts connection and missing-command errors of failed checks only', () => {
    const out = 'connect ECONNREFUSED 127.0.0.1:5432 ... ECONNREFUSED ... getaddrinfo ENOTFOUND db';
    expect(countEnvironmentErrors([{ status: 'FAILED', output: out }])).toBe(4);
    expect(countEnvironmentErrors([{ status: 'PASSED', output: out }])).toBe(0);
    expect(countEnvironmentErrors([{ status: 'FAILED', output: '3 tests failed in widget.test.ts' }])).toBe(0);
    expect(countEnvironmentErrors([{ status: 'FAILED', output: "'tsc' is not recognized as an internal or external command" }])).toBe(1);
    expect(countEnvironmentErrors([{ status: 'FAILED', output: 'sh: pnpm: command not found' }])).toBe(1);
  });

  it('is counted on the full output, before the record cuts it', () => {
    const long = `${'x'.repeat(5000)} ${'ECONNREFUSED '.repeat(8)}`;
    const log = recordAttempt({ iteration: 1, findings: ['f'], verification: [{ command: 'npm test', status: 'FAILED', output: long }] });
    expect(log[0].environmentErrors).toBe(8);
    expect((log[0].verification[0].output ?? '').length).toBeLessThan(long.length);
  });
});

describe('assessAttempts', () => {
  it('lets a run carry on after an ordinary failure', () => {
    expect(assessAttempts([attempt({ iteration: 1 })], 3)).toMatchObject({ stop: false });
    expect(assessAttempts([attempt({ iteration: 1 }), attempt({ iteration: 2, findings: ['a different failure'] })], 3)).toMatchObject({ stop: false });
  });

  it('does not stop a pass that passed', () => {
    expect(assessAttempts([attempt({ iteration: 1, findings: [], environmentErrors: 50 })], 3).stop).toBe(false);
  });

  it('stops at once when the failed check is full of connection errors', () => {
    const verdict = assessAttempts([attempt({ iteration: 1, environmentErrors: ENVIRONMENT_ERRORS_DECISIVE })], 3);
    expect(verdict).toMatchObject({ stop: true, kind: 'environment' });
    expect(verdict.reason).toMatch(/could not run/);
  });

  it('stops on a weaker sign only when it is seen in two passes in a row', () => {
    expect(assessAttempts([attempt({ iteration: 1, environmentErrors: 1 })], 3).stop).toBe(false);
    expect(assessAttempts([attempt({ iteration: 1, environmentErrors: 1 }), attempt({ iteration: 2, findings: ['other'] })], 3).stop).toBe(false);
    expect(assessAttempts([attempt({ iteration: 1, environmentErrors: 1 }), attempt({ iteration: 2, environmentErrors: 2, findings: ['other'] })], 4)).toMatchObject({ stop: true, kind: 'environment' });
  });

  it('has nothing to save on the last pass', () => {
    expect(assessAttempts([attempt({ iteration: 3, environmentErrors: 99 })], 3).stop).toBe(false);
  });

  it('stops a repeat only from the third pass, so the architect still gets its try after the second', () => {
    const same = (n: number) => attempt({ iteration: n, findings: [`Verification failed: tests failed (${n} of 9)`] });
    expect(assessAttempts([same(1), same(2)], 5).stop).toBe(false);
    expect(assessAttempts([same(1), same(2), same(3)], 5)).toMatchObject({ stop: true, kind: 'repeated' });
  });

  it('does not call it a repeat when the engineer touched a new file or the findings changed', () => {
    const f = (n: number, files: string[], findings: string[]) => attempt({ iteration: n, files, findings });
    expect(assessAttempts([f(1, ['a'], ['x']), f(2, ['a'], ['x']), f(3, ['a', 'b'], ['x'])], 5).stop).toBe(false);
    expect(assessAttempts([f(1, ['a'], ['x']), f(2, ['a'], ['x']), f(3, ['a'], ['y'])], 5).stop).toBe(false);
  });
});

describe('the remediation loop (godlion pipeline)', () => {
  let dir: string;
  let runs = 0;

  const context = () => {
    const state = new Map<string, unknown>();
    const prompts: Array<{ agent: string; prompt: string }> = [];
    const ctx: any = {
      runId: 'run-stall',
      state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
      runNode: async (target: any, input: any) => {
        if (target.handler) return { output: await target.handler(ctx, input) };
        prompts.push({ agent: target.name, prompt: String(input) });
        return { output: replyFor(target.name, `[${target.name}] done`) };
      },
    };
    return { ctx, called: () => prompts.map((p) => p.agent) };
  };

  const failWith = (stderr: string) =>
    setVerificationExecutor(async () => {
      runs++;
      throw Object.assign(new Error('Command failed: npm test'), { stdout: '', stderr });
    });

  const quickFix = () =>
    ({
      initiativeId: 'init-stall',
      title: 'Fix typo in README',
      description: 'Fix typo in README',
      requestedBy: 'tester',
      isHighImpact: false,
      targetDirectory: 'src',
      workspaceRoot: dir,
      fileMutations: [{ filePath: 'README.md', content: 'fixed' }],
      verificationCommands: ['npm test'],
    }) as any;

  beforeEach(async () => {
    runs = 0;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    setVerificationExecutor(null);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('control: an ordinary failing test still gets every attempt', async () => {
    failWith('3 tests failed in widget.test.ts');
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, quickFix());
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(runs).toBe(3);
    expect(result.summary).not.toContain('Stopped early');
  });

  it('stops after the first attempt when the check cannot reach what it needs, and says why', async () => {
    failWith(Array.from({ length: 8 }, () => 'Error: connect ECONNREFUSED 127.0.0.1:5432').join('\n'));
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, quickFix());
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(runs).toBe(1);
    expect(result.summary).toContain('Stopped early');
    expect(result.summary).toContain('could not run');
    // No point calling the architect to fix a database that is down
    expect(t.called()).not.toContain('SystemArchitectAgent');
  });

  it('stops after the second attempt when the same weaker sign shows twice', async () => {
    failWith('connect ECONNREFUSED 127.0.0.1:5432\n1 test failed');
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, quickFix());
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(runs).toBe(2);
    expect(result.summary).toContain('Stopped early');
  });

  it('applies to the serafort pipeline as well', async () => {
    failWith(Array.from({ length: 6 }, () => 'getaddrinfo ENOTFOUND db.internal').join('\n'));
    const t = context();
    const result = await serafort.executeInitiative(t.ctx, { ...quickFix(), autonomousDelegation: true });
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(runs).toBe(1);
    expect(result.summary).toContain('Stopped early');
  });
});
