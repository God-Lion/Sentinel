import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  setWorkspaceRoot,
  setRepoPath,
  writeWorkspaceFile,
  runClaudeCode,
  evaluateZeroTrustPolicy,
  beginWorkspaceJournal,
  endWorkspaceJournal,
} from '../src/core/index.js';
import { diffText, renderChanges, changeSize, type FileChange } from '../src/core/runtime/diff.js';
import {
  changePolicyFromEnv,
  evaluateBlastRadius,
  evaluateChangeSet,
  evaluatePath,
  assertNotDenied,
  PolicyViolation,
  DEFAULT_MAX_CHANGED_FILES,
  DEFAULT_MAX_CHANGED_LINES,
} from '../src/core/runtime/change_policy.js';
import { godlion } from './support/apps.js';
import { replyFor } from './support/replies.js';

const change = (over: Partial<FileChange> & { path: string }): FileChange => ({ status: 'modified', binary: false, ...over });

// ----------------------------------------------------------------------------
// Diffs
// ----------------------------------------------------------------------------

describe('line diffs', () => {
  it('shows an edit with its context and counts the lines', () => {
    const diff = diffText('a\nb\nc\nd\n', 'a\nB\nc\nd\n');
    expect(diff.text).toBe('@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n d');
    expect(diff).toMatchObject({ added: 1, removed: 1 });
  });

  it('treats a missing side as an empty file', () => {
    expect(diffText(undefined, 'x\ny\n')).toMatchObject({ text: '@@ -0,0 +1,2 @@\n+x\n+y', added: 2, removed: 0 });
    expect(diffText('x\ny\n', undefined)).toMatchObject({ text: '@@ -1,2 +0,0 @@\n-x\n-y', added: 0, removed: 2 });
  });

  it('is empty for identical text, and ignores a trailing newline', () => {
    expect(diffText('a\nb\n', 'a\nb\n').text).toBe('');
    expect(diffText('a\nb', 'a\nb\n')).toMatchObject({ added: 0, removed: 0 });
  });

  it('keeps only the lines near a change in a long file, as separate hunks', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const edited = [...lines];
    edited[5] = 'EARLY';
    edited[90] = 'LATE';
    const diff = diffText(lines.join('\n'), edited.join('\n'));
    expect(diff.text.match(/^@@/gm)).toHaveLength(2);
    expect(diff.text).toContain('-line 5\n+EARLY');
    expect(diff.text).not.toContain('line 50');
    expect(diff).toMatchObject({ added: 2, removed: 2 });
  });

  it('finds the smallest edit around an insertion and a deletion', () => {
    const diff = diffText('one\ntwo\nthree\nfour\n', 'one\nthree\nfour\nfive\n');
    expect(diff).toMatchObject({ added: 1, removed: 1 });
    expect(diff.text).toContain('-two');
    expect(diff.text).toContain('+five');
  });

  it('still counts a change too large to compare line by line', () => {
    const a = Array.from({ length: 2500 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 2500 }, (_, i) => `b${i}`).join('\n');
    expect(diffText(a, b)).toMatchObject({ added: 2500, removed: 2500 });
  });

  it('counts a binary file as no lines', () => {
    expect(changeSize(change({ path: 'logo.png', binary: true }))).toEqual({ added: 0, removed: 0 });
  });
});

describe('rendering a change set for a reader', () => {
  it('names the files with git-style headers, sorted, and says what is binary', () => {
    const out = renderChanges(
      [
        change({ path: 'src/b.ts', status: 'added', after: 'new\n' }),
        change({ path: 'assets/logo.png', binary: true }),
        change({ path: 'src/a.ts', before: 'x\n', after: 'y\n' }),
        change({ path: 'src/gone.ts', status: 'deleted', before: 'bye\n' }),
      ],
      10_000
    );
    expect(out.truncated).toBe(false);
    expect(out.text.indexOf('assets/logo.png')).toBeLessThan(out.text.indexOf('src/a.ts'));
    expect(out.text).toContain('--- /dev/null\n+++ b/src/b.ts');
    expect(out.text).toContain('--- a/src/gone.ts\n+++ /dev/null');
    expect(out.text).toContain('(binary file)');
  });

  it('cuts one huge file to its own share and leaves out what does not fit, saying so', () => {
    const huge = Array.from({ length: 5000 }, (_, i) => `row ${i}`).join('\n');
    const out = renderChanges(
      [change({ path: 'big.txt', status: 'added', after: huge }), change({ path: 'small.txt', status: 'added', after: 'tiny\n' })],
      9000
    );
    expect(out.truncated).toBe(true);
    expect(out.text).toContain("this file's diff continues");
    expect(out.text).toContain('small.txt');
    expect(out.text.length).toBeLessThan(12_000);

    const tight = renderChanges([change({ path: 'a.txt', status: 'added', after: 'x'.repeat(500) })], 100);
    expect(tight.text).toContain('diff left out');
  });
});

// ----------------------------------------------------------------------------
// The journal's view of a run
// ----------------------------------------------------------------------------

describe('what the journal reports a run changed', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-changes-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports added, modified and deleted files with their texts, and skips what ended up unchanged', async () => {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/edit.ts'), 'old\n');
    await fs.writeFile(path.join(dir, 'src/remove.ts'), 'bye\n');
    await fs.writeFile(path.join(dir, 'src/same.ts'), 'keep\n');
    await fs.writeFile(path.join(dir, 'bin.dat'), Buffer.from([1, 0, 2, 0]));

    const journal = beginWorkspaceJournal();
    try {
      await writeWorkspaceFile('src/edit.ts', 'new\n');
      await writeWorkspaceFile('src/add.ts', 'fresh\n');
      await writeWorkspaceFile('src/same.ts', 'keep\n');
      await journal.recordFile(path.join(dir, 'src/remove.ts'));
      await fs.rm(path.join(dir, 'src/remove.ts'));
      await journal.recordFile(path.join(dir, 'bin.dat'));
      await fs.writeFile(path.join(dir, 'bin.dat'), Buffer.from([9, 0, 9]));

      const changes = await journal.changes(dir);
      const by = Object.fromEntries(changes.map((c) => [c.path, c]));
      expect(Object.keys(by).sort()).toEqual(['bin.dat', 'src/add.ts', 'src/edit.ts', 'src/remove.ts']);
      expect(by['src/edit.ts']).toMatchObject({ status: 'modified', before: 'old\n', after: 'new\n', binary: false });
      expect(by['src/add.ts']).toMatchObject({ status: 'added', after: 'fresh\n' });
      expect(by['src/remove.ts']).toMatchObject({ status: 'deleted', before: 'bye\n' });
      expect(by['bin.dat']).toMatchObject({ status: 'modified', binary: true });
      expect(by['bin.dat'].before).toBeUndefined();
    } finally {
      endWorkspaceJournal(journal);
    }
  });
});

// ----------------------------------------------------------------------------
// Paths
// ----------------------------------------------------------------------------

describe('the path policy', () => {
  it.each([
    ['.git/config', 'git internals'],
    ['sub/.git/hooks/pre-commit', 'git internals'],
    ['deploy/server.pem', 'private keys'],
    ['keys/id_rsa', 'private keys'],
    ['.ssh/authorized_keys', 'SSH'],
    ['node_modules/left-pad/index.js', 'installed dependencies'],
    ['src/core/models/types.ts', 'core model type'],
    ['src/core/models/index.ts', 'core model type'],
    ['src/core/config/env.ts', 'core environment exports'],
    ['src/core/server/index.ts', 'core API server entrypoint'],
  ])('denies %s outright', (file, reason) => {
    const verdict = evaluatePath(file);
    expect(verdict).toMatchObject({ decision: 'DENY', riskScore: 1 });
    expect(verdict.reason).toContain(reason);
  });

  it.each(['.env', '.env.local', '.env.production', 'config/credentials.secret.env', 'config/db_credentials.secret', 'src/secrets/vault.ts', 'prod.env', 'tsconfig.json'])(
    'requires elevation for %s',
    (file) => {
      expect(evaluatePath(file)).toMatchObject({ decision: 'REQUIRE_ELEVATION', riskScore: 0.85 });
    }
  );

  it.each(['.env.example', '.env.sample', 'src/index.ts', 'docs/readme.md', 'src/environment.ts', 'README.md'])('allows %s', (file) => {
    expect(evaluatePath(file)).toMatchObject({ decision: 'ALLOW' });
  });

  it('reads both slash styles and any case', () => {
    expect(evaluatePath('Sub\\.GIT\\config').decision).toBe('DENY');
    expect(evaluatePath('.ENV').decision).toBe('REQUIRE_ELEVATION');
  });

  it('can be tightened with PIPELINE_POLICY_DENY and PIPELINE_POLICY_ELEVATE, and ignores a pattern that is not a regex', () => {
    const policy = changePolicyFromEnv({ PIPELINE_POLICY_DENY: '^infra/prod/;(unclosed', PIPELINE_POLICY_ELEVATE: '\\.tf$' } as NodeJS.ProcessEnv);
    expect(evaluatePath('infra/prod/main.tf', policy).decision).toBe('DENY');
    expect(evaluatePath('infra/dev/main.tf', policy).decision).toBe('REQUIRE_ELEVATION');
    expect(evaluatePath('src/a.ts', policy).decision).toBe('ALLOW');
  });

  it('keeps answering the legacy resource check, and that check can now say DENY', async () => {
    expect(await evaluateZeroTrustPolicy('core', 'MUTATE_WORKSPACE_FILE', 'docs/readme.md')).toMatchObject({ decision: 'ALLOW', riskScore: 0.08 });
    expect(await evaluateZeroTrustPolicy('core', 'MUTATE_WORKSPACE_FILE', 'config/credentials.secret.env')).toMatchObject({ decision: 'REQUIRE_ELEVATION' });
    expect(await evaluateZeroTrustPolicy('core', 'MUTATE_WORKSPACE_FILE', '.git/config')).toMatchObject({ decision: 'DENY', riskScore: 1 });
  });

  it('is an error to assert on a denied path, and silent for anything else', () => {
    expect(() => assertNotDenied('.git/HEAD')).toThrow(PolicyViolation);
    expect(() => assertNotDenied('config/db_credentials.secret')).not.toThrow();
  });

  it('blocks runClaudeCode from targeting policy-denied paths even in mock mode', async () => {
    await expect(
      runClaudeCode({ prompt: 'Create src/core/models/types.ts with new interfaces' })
    ).rejects.toThrow(PolicyViolation);
  });
});

describe('the sandboxed write path', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'policy-write-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('refuses a path no agent may write, before anything touches the disk', async () => {
    await expect(writeWorkspaceFile('.git/hooks/pre-commit', '#!/bin/sh')).rejects.toThrow(PolicyViolation);
    await expect(writeWorkspaceFile('certs/server.pem', 'x')).rejects.toThrow(/private keys/);
    await expect(fs.access(path.join(dir, '.git'))).rejects.toThrow();
  });

  it('leaves paths that only need elevation to the quality gate, which judges the result', async () => {
    await expect(writeWorkspaceFile('config/db_credentials.secret', 'x')).resolves.toBeDefined();
    await expect(writeWorkspaceFile('src/ok.ts', 'x')).resolves.toBeDefined();
  });
});

// ----------------------------------------------------------------------------
// What a run changed
// ----------------------------------------------------------------------------

describe('the change-set policy', () => {
  const AWS = `AKIA${'A1B2C3D4E5F6G7H8'}`;

  it('flags a credential an agent added, by kind and line and never the value', () => {
    const verdict = evaluateChangeSet([change({ path: 'src/aws.ts', status: 'added', after: `export const region = 'eu';\nconst key = '${AWS}';\n` })]);
    expect(verdict.decision).toBe('DENY');
    expect(verdict.violations).toHaveLength(1);
    expect(verdict.violations[0]).toMatchObject({ kind: 'secret', file: 'src/aws.ts' });
    expect(verdict.violations[0].message).toContain('hardcoded AWS access key (line 2)');
    expect(verdict.violations[0].message).not.toContain(AWS);
  });

  it('only counts what the change added: a credential that was already there, or removed, is not the run\'s', () => {
    const had = `const key = '${AWS}';\n`;
    expect(evaluateChangeSet([change({ path: 'src/old.ts', before: had, after: `${had}// touched\n` })]).violations).toEqual([]);
    expect(evaluateChangeSet([change({ path: 'src/old.ts', before: had, after: '// removed\n' })]).violations).toEqual([]);
  });

  it('does not gate on a real env file (where secrets belong), but does on an example file', () => {
    const secret = `KEY=${AWS}\n`;
    const real = evaluateChangeSet([change({ path: '.env', status: 'added', after: secret })]);
    expect(real.violations.map((v) => v.kind)).toEqual(['path']);
    const example = evaluateChangeSet([change({ path: '.env.example', status: 'added', after: secret })]);
    expect(example.violations.map((v) => v.kind)).toEqual(['secret']);
  });

  it('does not mistake an example database URL or ordinary text for a credential', () => {
    const verdict = evaluateChangeSet([
      change({ path: 'docs/db.md', status: 'added', after: 'postgres://user:password@localhost:5432/app\nsk-short\nthe task is done\n' }),
    ]);
    expect(verdict.violations).toEqual([]);
    expect(verdict.decision).toBe('ALLOW');
  });

  it('limits the number of files and the number of lines, saying how to proceed', () => {
    const many = Array.from({ length: 4 }, (_, i) => change({ path: `src/f${i}.ts`, status: 'added', after: 'x\n' }));
    const files = evaluateChangeSet(many, { maxChangedFiles: 3, maxChangedLines: 0, extraDeny: [], extraElevate: [] });
    expect(files.violations).toHaveLength(1);
    expect(files.violations[0]).toMatchObject({ kind: 'limit', decision: 'REQUIRE_ELEVATION' });
    expect(files.violations[0].message).toContain('4 files, over the limit of 3');

    const big = change({ path: 'src/big.ts', status: 'added', after: `${'line\n'.repeat(120)}` });
    const lines = evaluateChangeSet([big], { maxChangedFiles: 0, maxChangedLines: 100, extraDeny: [], extraElevate: [] });
    expect(lines.violations[0].message).toContain('120 lines (120 added, 0 removed), over the limit of 100');
    expect(lines).toMatchObject({ files: 1, addedLines: 120, removedLines: 0 });
  });

  it('has defaults, and `off` removes a limit', () => {
    expect(changePolicyFromEnv({} as NodeJS.ProcessEnv)).toMatchObject({ maxChangedFiles: DEFAULT_MAX_CHANGED_FILES, maxChangedLines: DEFAULT_MAX_CHANGED_LINES });
    expect(changePolicyFromEnv({ PIPELINE_MAX_CHANGED_FILES: '5', PIPELINE_MAX_CHANGED_LINES: 'off' } as NodeJS.ProcessEnv)).toMatchObject({ maxChangedFiles: 5, maxChangedLines: 0 });
    expect(changePolicyFromEnv({ PIPELINE_MAX_CHANGED_FILES: 'lots' } as NodeJS.ProcessEnv).maxChangedFiles).toBe(DEFAULT_MAX_CHANGED_FILES);
  });

  it('takes the worst decision, and allows a clean change', () => {
    expect(evaluateChangeSet([change({ path: 'src/a.ts', status: 'added', after: 'ok\n' })]).decision).toBe('ALLOW');
    const mixed = evaluateChangeSet([change({ path: '.env', status: 'added', after: 'A=1\n' }), change({ path: '.git/x', status: 'added', after: 'y\n' })]);
    expect(mixed.decision).toBe('DENY');
  });
});

// ----------------------------------------------------------------------------
// The quality gate, through the real pipeline
// ----------------------------------------------------------------------------

describe('the quality gate and the change policy (godlion pipeline)', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string) => {
    saved[name] = process.env[name];
    process.env[name] = value;
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'policy-gate-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context() {
    const state = new Map<string, unknown>();
    const ctx: any = {
      runId: 'run-policy',
      state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
      runNode: async (target: any, input: any) => {
        if (target.handler) return { output: await target.handler(ctx, input) };
        return { output: replyFor(target.name, `[${target.name}] done`) };
      },
    };
    return ctx;
  }

  const run = (mutations: Array<{ filePath: string; content: string }>) =>
    godlion.executeInitiative(context(), {
      initiativeId: 'init-policy',
      title: 'Update the docs',
      description: 'Update the docs',
      requestedBy: 'tester',
      isHighImpact: false,
      targetDirectory: 'src',
      workspaceRoot: dir,
      fileMutations: mutations,
    } as any);

  it('fails a run that changed more files than the limit allows, and rolls it back', async () => {
    setEnv('PIPELINE_MAX_CHANGED_FILES', '2');
    const result = await run([1, 2, 3].map((n) => ({ filePath: `src/f${n}.ts`, content: `export const n = ${n};\n` })));

    expect(result.status).toBe('FAILED_EXECUTION');
    expect(result.qualityGateResult?.zeroTrustAuditPassed).toBe(false);
    expect(result.qualityGateResult?.findings.join(' ')).toContain('changed 3 files, over the limit of 2');
    await expect(fs.access(path.join(dir, 'src/f1.ts'))).rejects.toThrow();
  });

  it('fails a run that added a hardcoded credential, without repeating the credential anywhere', async () => {
    const key = `AKIA${'Z9Y8X7W6V5U4T3S2'}`;
    const result = await run([{ filePath: 'src/aws.ts', content: `export const key = '${key}';\n` }]);

    expect(result.status).toBe('FAILED_EXECUTION');
    const findings = result.qualityGateResult?.findings.join(' ') ?? '';
    expect(findings).toContain('adds what looks like a hardcoded AWS access key (line 1)');
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it('refuses a mutation to a denied path before writing, naming the reason', async () => {
    const result = await run([{ filePath: 'certs/server.pem', content: 'x' }]);
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(result.qualityGateResult?.findings.join(' ')).toContain('private keys and certificates are never written by an agent');
    await expect(fs.access(path.join(dir, 'certs/server.pem'))).rejects.toThrow();
  });

  it('passes a change inside the limits and reports how many lines it changed', async () => {
    const result = await run([{ filePath: 'src/a.ts', content: 'export const a = 1;\nexport const b = 2;\n' }]);
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.qualityGateResult).toMatchObject({ zeroTrustAuditPassed: true, filesChanged: 1, linesChanged: 2 });
  });
});

// ----------------------------------------------------------------------------
// Blast radius: how much review a finished change deserves
// ----------------------------------------------------------------------------

describe('blast radius tiers', () => {
  const green = { files: ['src/util/slug.ts', 'test/slug.test.ts'], changedLines: 40, testsPassed: true, verificationRan: true };
  const policy = changePolicyFromEnv({});

  it('lets a small, verified, ordinary change through on its own', () => {
    expect(evaluateBlastRadius(green, policy, 300)).toEqual({ tier: 'autonomous', reasons: [] });
  });

  it('needs a person when the tests failed, or when nothing was verified', () => {
    expect(evaluateBlastRadius({ ...green, testsPassed: false }, policy, 300).tier).toBe('review');
    const unverified = evaluateBlastRadius({ ...green, verificationRan: false }, policy, 300);
    expect(unverified.tier).toBe('review');
    expect(unverified.reasons[0]).toContain('nothing was verified');
  });

  it('reviews security, policy and deployment files by their words, not by substring', () => {
    for (const file of ['src/auth/login.ts', 'src/core/runtime/change_policy.ts', 'db/migrations/001_users.ts', '.github/workflows/ci.yml', 'Dockerfile', 'prisma/schema.prisma', '.env', 'config/credentials.json']) {
      expect(evaluateBlastRadius({ ...green, files: [file] }, policy, 300).tier, file).toBe('review');
    }
    // "author" and "authority" are not "auth"
    expect(evaluateBlastRadius({ ...green, files: ['src/author.ts', 'docs/authority-notes.md'] }, policy, 300).tier).toBe('autonomous');
  });

  it('reviews a change that drops data, and one the graph rates high', () => {
    expect(evaluateBlastRadius({ ...green, destructiveFiles: ['db/cleanup.sql'] }, policy, 300).tier).toBe('review');
    expect(evaluateBlastRadius({ ...green, astRiskTier: 'high' }, policy, 300).tier).toBe('review');
    expect(evaluateBlastRadius({ ...green, astRiskTier: 'medium' }, policy, 300).tier).toBe('notify');
    expect(evaluateBlastRadius({ ...green, astRiskTier: 'low' }, policy, 300).tier).toBe('autonomous');
  });

  it('tells a person about a large verified change, and reviews one over the run limits', () => {
    const large = evaluateBlastRadius({ ...green, changedLines: 301 }, policy, 300);
    expect(large.tier).toBe('notify');
    expect(large.reasons[0]).toContain('301 lines');
    expect(evaluateBlastRadius({ ...green, changedLines: 301 }, policy, 0).tier).toBe('autonomous');
    expect(evaluateBlastRadius({ ...green, changedLines: DEFAULT_MAX_CHANGED_LINES + 1 }, policy, 300).tier).toBe('review');
    expect(evaluateBlastRadius({ ...green, files: Array.from({ length: DEFAULT_MAX_CHANGED_FILES + 1 }, (_, i) => `src/f${i}.ts`) }, policy, 300).tier).toBe('review');
  });
});
