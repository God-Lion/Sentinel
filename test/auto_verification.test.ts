import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, setVerificationExecutor, detectVerificationCommands, runVerificationCommand, autoVerifyEnabled, autoVerifyTestsEnabled, verificationTimeoutMs } from '../src/core/index.js';
import { replyFor } from './support/replies.js';
import { godlion, resolveExecutionPlan } from './support/apps.js';
import { createInitiativeService } from './support/apps.js';
import { describeOutcome } from '../src/core/server/index.js';
import { createWorkflowHost } from '../src/core/app/host.js';
import { runInScope } from '../src/core/runtime/run_scope.js';

const { getAgent } = godlion;
const softwareEngineerAgent = getAgent('software-engineer');
const devOpsAgent = getAgent('dev-ops');

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-verify-'));
  setWorkspaceRoot(dir);
  setRepoPath(dir);
});
afterEach(async () => {
  setVerificationExecutor(null);
  await fs.rm(dir, { recursive: true, force: true });
});

const pkg = (scripts: Record<string, string>) => fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
const exists = (p: string) => fs.access(p).then(() => true, () => false);

describe('detectVerificationCommands', () => {
  it('prefers the project type-check, then its build, and finds nothing otherwise', async () => {
    await pkg({ build: 'tsc', typecheck: 'tsc --noEmit', test: 'vitest run' });
    expect(await detectVerificationCommands(dir)).toEqual(['npm run typecheck']);

    await pkg({ build: 'tsc', test: 'vitest run' });
    expect(await detectVerificationCommands(dir)).toEqual(['npm run build']);

    await pkg({ test: 'vitest run', start: 'node .' });
    expect(await detectVerificationCommands(dir)).toEqual([]);
  });

  it('never picks the full test suite on its own', async () => {
    await pkg({ test: 'vitest run', lint: 'eslint .' });
    expect(await detectVerificationCommands(dir)).toEqual([]);
  });

  it('uses the package manager the lockfile names', async () => {
    await pkg({ typecheck: 'tsc --noEmit' });
    await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), '');
    expect(await detectVerificationCommands(dir)).toEqual(['pnpm run typecheck']);

    await fs.rm(path.join(dir, 'pnpm-lock.yaml'));
    await fs.writeFile(path.join(dir, 'yarn.lock'), '');
    expect(await detectVerificationCommands(dir)).toEqual(['yarn run typecheck']);
  });

  it('looks in the sub-directory, and falls back to the workspace root lockfile', async () => {
    await fs.mkdir(path.join(dir, 'app'));
    await fs.writeFile(path.join(dir, 'app', 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), '');
    expect(await detectVerificationCommands(dir, 'app')).toEqual(['pnpm run build']);
  });

  it('returns nothing for a missing or broken package.json, or a path outside the workspace', async () => {
    expect(await detectVerificationCommands(dir)).toEqual([]);
    await fs.writeFile(path.join(dir, 'package.json'), '{ not json');
    expect(await detectVerificationCommands(dir)).toEqual([]);
    await pkg({ typecheck: 'tsc' });
    expect(await detectVerificationCommands(dir, '../elsewhere')).toEqual([]);
  });

  it('can be switched off with AUTO_VERIFY', () => {
    expect(autoVerifyEnabled({} as any)).toBe(true);
    for (const off of ['0', 'false', 'OFF', 'no']) expect(autoVerifyEnabled({ AUTO_VERIFY: off } as any), off).toBe(false);
    expect(autoVerifyEnabled({ AUTO_VERIFY: '1' } as any)).toBe(true);
  });
});

describe('a run that changes code is verified even when no command was configured', () => {
  const initiative = (extra: Record<string, unknown> = {}) =>
    ({
      initiativeId: 'init-av-1',
      title: 'Fix typo in README',
      description: 'Quick fix',
      requestedBy: 'tester',
      isHighImpact: false,
      targetDirectory: 'src',
      workspaceRoot: dir,
      fileMutations: [{ filePath: 'src/a.ts', content: 'export const a = 1;' }],
      ...extra,
    }) as any;

  const model = () => {
    const called: string[] = [];
    return { called, runAgent: async (a: LlmAgent) => (called.push(a.name), `[${a.name}] ok`) };
  };
  const commands: string[] = [];
  const executor = (fail: (cmd: string) => boolean) => async (cmd: string, args: string[]) => {
    const line = `${cmd} ${args.join(' ')}`;
    commands.push(line);
    if (fail(line)) throw Object.assign(new Error('Command failed'), { stdout: '', stderr: "src/a.ts(1,1): error TS2308: duplicate export 'X'" });
    return { stdout: 'ok', stderr: '' };
  };
  beforeEach(() => {
    commands.length = 0;
  });

  it('runs the project type-check, without the DevOps review agent, and passes when it passes', async () => {
    await pkg({ typecheck: 'tsc --noEmit' });
    setVerificationExecutor(executor(() => false));
    const m = model();

    const report = await createInitiativeService({ runAgent: m.runAgent }).submit(initiative(), () => {});

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(commands).toEqual(['npm run typecheck']);
    expect(report.devOpsDeliverable?.verificationSkipped).toBe(false);
    expect(report.devOpsDeliverable?.verificationResults?.map((r) => [r.command, r.status])).toEqual([['npm run typecheck', 'PASSED']]);
    expect(m.called).not.toContain('SerafortDevOpsAgent');
  });

  it('does not report success when the change breaks the build: it retries, then rolls back', async () => {
    await pkg({ typecheck: 'tsc --noEmit' });
    setVerificationExecutor(executor(() => true));
    const m = model();

    const report = await createInitiativeService({ runAgent: m.runAgent }).submit(initiative(), () => {});

    expect(report.status).toBe('FAILED_EXECUTION');
    expect(report.state).toBe('ROLLED_BACK');
    expect(report.qualityGateResult?.findings.join(' ')).toContain('TS2308');
    // The engineer was asked to remediate with the compiler output
    expect(m.called.filter((n) => n === 'SoftwareEngineerAgent').length).toBeGreaterThan(0);
    expect(commands.length).toBeGreaterThan(1);
    expect(await exists(path.join(dir, 'src/a.ts'))).toBe(false);
  });

  it('respects commands the user configured instead of guessing', async () => {
    await pkg({ typecheck: 'tsc --noEmit' });
    setVerificationExecutor(executor(() => false));

    await createInitiativeService({ runAgent: model().runAgent }).submit(initiative({ verificationCommands: ['npm run lint'] }), () => {});
    expect(commands).toEqual(['npm run lint']);
  });

  it('runs nothing when the run changed no files, or the project has no type-check or build', async () => {
    await pkg({ typecheck: 'tsc --noEmit' });
    setVerificationExecutor(executor(() => false));
    await createInitiativeService({ runAgent: model().runAgent }).submit(
      { ...initiative({ initiativeId: 'init-av-2' }), fileMutations: undefined, title: 'what is in this repo' },
      () => {}
    );
    expect(commands).toEqual([]);

    await pkg({ test: 'vitest run' });
    const report = await createInitiativeService({ runAgent: model().runAgent }).submit(initiative({ initiativeId: 'init-av-3' }), () => {});
    expect(commands).toEqual([]);
    expect(report.devOpsDeliverable?.verificationSkipped).toBe(true);
  });
});

describe('routing and agent set-up from the failed 22:12 run', () => {
  const plan = (title: string, description = title) =>
    resolveExecutionPlan({ initiativeId: 'x', title, description, requestedBy: 'u', isHighImpact: false, targetDirectory: 'src' } as any);

  it('does not send a task that merely mentions approval through every tier of the pipeline', () => {
    const p = plan('# Codebase Improvement & Testing Prompt', 'Write Vitest tests for the human reviewer veto gate and harden the approval flow.');
    expect(p.archetype).not.toBe('STRATEGIC_Devlopement');
    // godlion has no approval gate, so its plan carries no flag for one
    expect(p.approval).toBe(false);
  });

  it('routes a task that names the server-run pipeline to the strategic path', () => {
    expect(plan('Charter', 'A server-run initiative that runs through the real pipeline').archetype).toBe('STRATEGIC_Devlopement');
  });

  it('gives the engineer a real test runner and DevOps a way to list before reading', () => {
    const engineer = ((softwareEngineerAgent as any).tools as Array<{ name: string }>).map((t) => t.name);
    expect(engineer).toContain('run_test_or_build');
    const devops = ((devOpsAgent as any).tools as Array<{ name: string }>).map((t) => t.name);
    expect(devops).toContain('list_workspace_directory');
    expect(devops.some((n) => /write|run_/.test(n))).toBe(false);
  });
});

describe('the "run finished" log line', () => {
  const base = { initiativeId: 'i', status: 'EXECUTED_SUCCESSFULLY', state: 'COMPLETED', mutatedFiles: [] as string[], summary: 'done' } as any;

  it('stays one bounded line however long the summary is', () => {
    const line = describeOutcome({ ...base, summary: `### Title\n\n\`\`\`ts\n${'x'.repeat(2000)}\n\`\`\`` });
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThan(420);
    expect(line.endsWith('...')).toBe(true);
  });

  it('says what changed and whether anything verified it', () => {
    const changed = { ...base, mutatedFiles: ['a.ts', 'b.ts'] };
    expect(describeOutcome(changed)).toContain('2 file(s) changed; NOT VERIFIED: no build or test command ran');

    const verified = {
      ...changed,
      devOpsDeliverable: { verificationResults: [{ command: 'pnpm run typecheck', status: 'PASSED' }] },
    };
    expect(describeOutcome(verified)).toContain('verification: pnpm run typecheck PASSED');
    expect(describeOutcome(verified)).not.toContain('NOT VERIFIED');
  });

  it('reads cleanly for a run that changed nothing', () => {
    expect(describeOutcome(base)).toBe('run finished: EXECUTED_SUCCESSFULLY (COMPLETED); done');
  });
});

describe('opting in to the project test script (AUTO_VERIFY_TESTS)', () => {
  const on = { AUTO_VERIFY_TESTS: '1' } as NodeJS.ProcessEnv;

  it('is off unless asked for', () => {
    expect(autoVerifyTestsEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(autoVerifyTestsEnabled({ AUTO_VERIFY_TESTS: '0' } as NodeJS.ProcessEnv)).toBe(false);
    for (const value of ['1', 'true', 'ON', 'yes']) expect(autoVerifyTestsEnabled({ AUTO_VERIFY_TESTS: value } as NodeJS.ProcessEnv)).toBe(true);
  });

  describe('in a run nobody is watching', () => {
    const none = {} as NodeJS.ProcessEnv;

    it('is on unless it is switched off', () => {
      expect(autoVerifyTestsEnabled(none, true)).toBe(true);
      expect(autoVerifyTestsEnabled({ AUTO_VERIFY_TESTS: '0' } as NodeJS.ProcessEnv, true)).toBe(false);
      expect(autoVerifyTestsEnabled({ AUTO_VERIFY_TESTS: 'off' } as NodeJS.ProcessEnv, true)).toBe(false);
      expect(autoVerifyTestsEnabled(none, false)).toBe(false);
    });

    it('adds the test script to the check', async () => {
      await pkg({ typecheck: 'tsc --noEmit', test: 'vitest run' });
      expect(await detectVerificationCommands(dir, '.', none, true)).toEqual(['npm run typecheck', 'npm run test']);
      expect(await detectVerificationCommands(dir, '.', { AUTO_VERIFY_TESTS: '0' } as NodeJS.ProcessEnv, true)).toEqual(['npm run typecheck']);
    });

    it('is read from the run the host verifies for', async () => {
      await pkg({ typecheck: 'tsc --noEmit', test: 'vitest run' });
      const saved = process.env.AUTO_VERIFY_TESTS;
      delete process.env.AUTO_VERIFY_TESTS;
      try {
        const host = createWorkflowHost();
        expect(await host.verification.detect(dir, '.')).toEqual(['npm run typecheck']);
        expect(await runInScope({ unattended: true }, () => host.verification.detect(dir, '.'))).toEqual(['npm run typecheck', 'npm run test']);
      } finally {
        if (saved !== undefined) process.env.AUTO_VERIFY_TESTS = saved;
      }
    });
  });

  it('runs the test script after the static check, so the cheap check guards the expensive one', async () => {
    await pkg({ typecheck: 'tsc --noEmit', build: 'tsc', test: 'vitest run' });
    expect(await detectVerificationCommands(dir, '.', on)).toEqual(['npm run typecheck', 'npm run test']);
    expect(await detectVerificationCommands(dir, '.', {} as NodeJS.ProcessEnv)).toEqual(['npm run typecheck']);
  });

  it('runs the tests alone when the project has no static check', async () => {
    await pkg({ test: 'vitest run', start: 'node .' });
    expect(await detectVerificationCommands(dir, '.', on)).toEqual(['npm run test']);
  });

  it('ignores the placeholder test script a new project starts with', async () => {
    await pkg({ test: 'echo "Error: no test specified" && exit 1' });
    expect(await detectVerificationCommands(dir, '.', on)).toEqual([]);
  });

  it('stops at the first failure, so a failing type-check never reaches the test suite', async () => {
    await pkg({ typecheck: 'tsc --noEmit', test: 'vitest run' });
    const saved = process.env.AUTO_VERIFY_TESTS;
    process.env.AUTO_VERIFY_TESTS = '1';
    try {
      const executed: string[] = [];
      setVerificationExecutor(async (cmd, args) => {
        executed.push([cmd, ...args].join(' '));
        throw Object.assign(new Error('Command failed'), { stdout: 'error TS2322', stderr: '' });
      });
      const state = new Map<string, unknown>();
      const ctx: any = {
        runId: 'run-av',
        state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
        runNode: async (target: any, input: any) =>
          target.handler ? { output: await target.handler(ctx, input) } : { output: replyFor(target.name, `[${target.name}] done`) },
      };
      const result = await godlion.executeInitiative(ctx, {
        initiativeId: 'init-av',
        title: 'Update the docs',
        description: 'Update the docs',
        requestedBy: 'tester',
        isHighImpact: false,
        workspaceRoot: dir,
        fileMutations: [{ filePath: 'src/a.ts', content: 'export const a = 1;' }],
      } as any);

      expect(result.status).toBe('FAILED_EXECUTION');
      expect(executed.length).toBeGreaterThan(0);
      expect(executed.every((c) => c === 'npm run typecheck')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.AUTO_VERIFY_TESTS;
      else process.env.AUTO_VERIFY_TESTS = saved;
    }
  });
});

describe('how long a verification command may run', () => {
  it('is 90 seconds, or VERIFY_TIMEOUT_MS when that is a positive number', () => {
    expect(verificationTimeoutMs({} as NodeJS.ProcessEnv)).toBe(90_000);
    expect(verificationTimeoutMs({ VERIFY_TIMEOUT_MS: '300000' } as NodeJS.ProcessEnv)).toBe(300_000);
    expect(verificationTimeoutMs({ VERIFY_TIMEOUT_MS: 'soon' } as NodeJS.ProcessEnv)).toBe(90_000);
    expect(verificationTimeoutMs({ VERIFY_TIMEOUT_MS: '-5' } as NodeJS.ProcessEnv)).toBe(90_000);
  });

  it('says so when a command was stopped by the limit, so a slow suite is not read as failing tests', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'verify-timeout-'));
    setWorkspaceRoot(dir);
    setVerificationExecutor(async () => {
      throw Object.assign(new Error('Command failed: npm test'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' });
    });
    try {
      const result = await runVerificationCommand('npm test', '.', dir, 90_000);
      expect(result).toMatchObject({ status: 'FAILED', timedOut: true });
      expect(result.error).toMatch(/Timed out after 90s.*not a test failure/);
    } finally {
      setVerificationExecutor(null);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
