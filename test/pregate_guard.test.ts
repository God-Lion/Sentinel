import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkUndeclaredImports,
  checkWriteSyntax,
  type ReproBundle,
} from '../src/core/runtime/pregate_guard.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { writeWorkspaceFileTool } from '../src/core/runtime/tools.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';
import { diagnoseRun } from '../src/cli/commands/runs_diagnose.js';

describe('Pre-gate snapshot rollback & repro_bundle (Gap 2)', () => {
  let tmpDir: string;
  let bundleDir: string;

  beforeEach(async () => {
    resetRunGuards();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pregate-guard-'));
    bundleDir = path.join(tmpDir, '.repro_bundles');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects undeclared external imports (e.g. ts-morph) when package.json is present', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'tmp-pkg', dependencies: { zod: '^3.0.0' } }),
      'utf-8'
    );
    const targetFile = path.join(tmpDir, 'src/analyze.ts');
    await fs.mkdir(path.dirname(targetFile), { recursive: true });

    const diags = await checkUndeclaredImports(
      'src/analyze.ts',
      targetFile,
      [
        "import * as fs from 'node:fs';",
        "import { z } from 'zod';",
        "import { Project } from 'ts-morph';",
        "import { helper } from './helper.js';",
      ].join('\n')
    );

    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      severity: 'error',
      code: 'UNDECLARED_IMPORT',
      line: 3,
    });
    expect(diags[0]!.message).toContain('ts-morph');
  });

  it('catches syntax errors in TS, JSON, and YAML while passing valid files', async () => {
    expect(await checkWriteSyntax('src/ok.ts', 'export const x: number = 42;\n')).toEqual([]);
    expect((await checkWriteSyntax('src/broken.ts', 'export function foo( {\n')).length).toBeGreaterThan(0);

    expect(await checkWriteSyntax('data.json', '{"ok": true}')).toEqual([]);
    expect((await checkWriteSyntax('bad.json', '{"ok": ')).length).toBeGreaterThan(0);

    expect((await checkWriteSyntax('cfg.yaml', 'name: test\ncount: 2\n'))).toEqual([]);
    expect((await checkWriteSyntax('bad.yaml', 'name: [unterminated\n')).length).toBeGreaterThan(0);
  });

  it('restores pre-edit snapshot on broken TS write and emits a secret-scrubbed repro_bundle', async () => {
    const targetFile = path.join(tmpDir, 'src/client.ts');
    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    const original = 'export const clientVersion = 1;\n';
    await fs.writeFile(targetFile, original, 'utf-8');

    await runInScope(
      {
        workspaceRoot: tmpDir,
        initiativeId: 'init-42',
        preGateRollback: { bundleDir, runId: 'run-99' },
      },
      async () => {
        const res = await writeWorkspaceFileTool({
          filePath: 'src/client.ts',
          content: 'export function broken( { const tok = "ghp_123456789012345678901234567890123456";',
        });

        expect(res.status).toBe('ROLLED_BACK');
        expect(res.errorCode).toBe('PREGATE_ROLLBACK');
        expect(res.restored).toBe(true);
        expect(res.reason).toBe('SYNTAX_ERROR');
        expect(typeof res.reproBundleRef).toBe('string');

        // Disk was immediately restored to the pre-edit content
        expect(await fs.readFile(targetFile, 'utf-8')).toBe(original);

        // Repro bundle exists, has hashes & diagnostics, and does NOT leak raw source/secrets
        const rawBundle = await fs.readFile(res.reproBundleRef, 'utf-8');
        expect(rawBundle).not.toContain('ghp_123456789012345678901234567890123456');
        const parsed = JSON.parse(rawBundle) as ReproBundle;
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.runId).toBe('run-99');
        expect(parsed.initiativeId).toBe('init-42');
        expect(parsed.restored).toBe(true);
        expect(parsed.preEditSha256).toBeTruthy();
        expect(parsed.failedWriteSha256).toBeTruthy();
        expect(parsed.diagnostics.length).toBeGreaterThan(0);

        // runs_diagnose surfaces PREGATE_ROLLBACK finding
        const diag = diagnoseRun({
          runId: 'run-99',
          pipelineLogText: String(res.error),
        });
        expect(diag.metrics.preGateRollbackCount).toBe(1);
        expect(diag.findings.some((f) => f.code === 'PREGATE_ROLLBACK')).toBe(true);
      }
    );
  });

  it('removes newly created file on custom validator failure and scrubs secrets in diagnostic messages', async () => {
    await runInScope(
      {
        workspaceRoot: tmpDir,
        preGateRollback: {
          bundleDir,
          validator: async () => [
            {
              severity: 'error',
              code: 'TSC_2322',
              message: 'Type mismatch near sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
              line: 3,
            },
          ],
        },
      },
      async () => {
        const res = await writeWorkspaceFileTool({
          filePath: 'src/new_file.ts',
          content: 'export const ok = 1;\n',
        });

        expect(res.status).toBe('ROLLED_BACK');
        expect(res.reason).toBe('VALIDATOR_FAILED');
        expect(res.restored).toBe(true);

        // Newly created file was unlinked on rollback
        await expect(fs.stat(path.join(tmpDir, 'src/new_file.ts'))).rejects.toThrow();

        const rawBundle = await fs.readFile(res.reproBundleRef, 'utf-8');
        expect(rawBundle).not.toContain('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890');
      }
    );
  });

  it('scrubs HR/finance PII in repro_bundle diagnostics and unlinks newly created broken JSON/YAML files', async () => {
    await runInScope(
      {
        workspaceRoot: tmpDir,
        preGateRollback: {
          bundleDir,
          validator: async () => [
            {
              severity: 'error',
              code: 'PII_TEST',
              message: 'Failed on SSN 123-45-6789 IBAN DE89370400440532013000 salary=195000',
            },
          ],
        },
      },
      async () => {
        const res = await writeWorkspaceFileTool({
          filePath: 'data/report.json',
          content: '{"ok": true}',
        });
        expect(res.status).toBe('ROLLED_BACK');
        await expect(fs.stat(path.join(tmpDir, 'data/report.json'))).rejects.toThrow();

        const rawBundle = await fs.readFile(res.reproBundleRef, 'utf-8');
        expect(rawBundle).not.toContain('123-45-6789');
        expect(rawBundle).not.toContain('DE89370400440532013000');
        expect(rawBundle).not.toContain('195000');
        expect(rawBundle).toContain('[REDACTED_SSN]');
        expect(rawBundle).toContain('[REDACTED_IBAN]');

        // Broken YAML new file is also unlinked on parse failure
        const yamlRes = await writeWorkspaceFileTool({
          filePath: 'data/broken.yaml',
          content: 'items: [unterminated\n',
        });
        expect(yamlRes.status).toBe('ROLLED_BACK');
        expect(yamlRes.reason).toBe('SYNTAX_ERROR');
        await expect(fs.stat(path.join(tmpDir, 'data/broken.yaml'))).rejects.toThrow();
      }
    );
  });
});
