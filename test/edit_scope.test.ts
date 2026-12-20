import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  evaluateEditScope,
  extractTopLevelSymbols,
  type EditScopeManifest,
} from '../src/core/runtime/edit_scope.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { writeWorkspaceFileTool } from '../src/core/runtime/tools.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';

describe('EditScopeManifest (Gap 1)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    resetRunGuards();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edit-scope-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('is permissive when manifest is undefined', () => {
    const v = evaluateEditScope('src/anything/file.ts', undefined);
    expect(v.allowed).toBe(true);
    expect(v.violation).toBeUndefined();
  });

  it('matches exact paths and POSIX globs and respects deniedGlobs precedence', () => {
    const manifest: EditScopeManifest = {
      allowedFiles: ['src/core/foo/**', 'README.md'],
      deniedGlobs: ['src/core/foo/secret*.ts'],
    };

    expect(evaluateEditScope('./src\\core\\foo\\bar.ts', manifest).allowed).toBe(true);
    expect(evaluateEditScope('README.md', manifest).allowed).toBe(true);

    const denied = evaluateEditScope('src/core/foo/secret_keys.ts', manifest);
    expect(denied.allowed).toBe(false);
    expect(denied.violation).toBe('DENIED_GLOB');

    const outside = evaluateEditScope('src/core/other/baz.ts', manifest);
    expect(outside.allowed).toBe(false);
    expect(outside.violation).toBe('OUT_OF_SCOPE_FILE');

    const traversal = evaluateEditScope('../escape.ts', manifest);
    expect(traversal.allowed).toBe(false);
    expect(traversal.violation).toBe('OUT_OF_SCOPE_FILE');
  });

  it('treats empty allowedFiles as fail-closed in enforce mode', () => {
    const v = evaluateEditScope('src/index.ts', { allowedFiles: [] });
    expect(v.allowed).toBe(false);
    expect(v.violation).toBe('OUT_OF_SCOPE_FILE');
  });

  it('allows writes with warning in warn mode', () => {
    const v = evaluateEditScope('src/other.ts', {
      allowedFiles: ['src/allowed.ts'],
      mode: 'warn',
    });
    expect(v.allowed).toBe(true);
    expect(v.mode).toBe('warn');
    expect(v.violation).toBe('OUT_OF_SCOPE_FILE');
  });

  it('enforces allowedSymbols on top-level TS/JS declarations', () => {
    const before = [
      'export function keepMe() {',
      '  return 1;',
      '}',
      '',
      'export function editMe() {',
      '  return 2;',
      '}',
    ].join('\n');

    const okAfter = [
      'export function keepMe() {',
      '  return 1;',
      '}',
      '',
      'export function editMe() {',
      '  return 42;',
      '}',
    ].join('\n');

    const badAfter = [
      'export function keepMe() {',
      '  return 999;',
      '}',
      '',
      'export function editMe() {',
      '  return 42;',
      '}',
      '',
      'export const rogue = true;',
    ].join('\n');

    const manifest: EditScopeManifest = {
      allowedFiles: ['src/mod.ts'],
      allowedSymbols: { 'src/mod.ts': ['editMe'] },
    };

    expect(extractTopLevelSymbols(before).has('keepMe')).toBe(true);
    expect(evaluateEditScope('src/mod.ts', manifest, { existingContent: before, nextContent: okAfter }).allowed).toBe(true);

    const bad = evaluateEditScope('src/mod.ts', manifest, { existingContent: before, nextContent: badAfter });
    expect(bad.allowed).toBe(false);
    expect(bad.violation).toBe('OUT_OF_SCOPE_SYMBOL');
    expect(bad.disallowedSymbols).toEqual(['keepMe', 'rogue']);
  });

  it('blocks out-of-scope writes in writeWorkspaceFileTool without touching disk and trips circuit breaker on repeat', async () => {
    await runInScope(
      {
        workspaceRoot: tmpDir,
        editScope: {
          allowedFiles: ['src/target.ts'],
          mode: 'enforce',
          reason: 'scoped refactor',
        },
      },
      async () => {
        const res1 = await writeWorkspaceFileTool({ filePath: 'src/other.ts', content: 'export const x = 1;' });
        expect(res1.status).toBe('BLOCKED');
        expect(res1.errorCode).toBe('SCOPE_VIOLATION');
        expect(res1.violation).toBe('OUT_OF_SCOPE_FILE');

        // Disk untouched
        await expect(fs.stat(path.join(tmpDir, 'src/other.ts'))).rejects.toThrow();

        // Second violation trips policy circuit breaker hint
        const res2 = await writeWorkspaceFileTool({ filePath: 'src/other.ts', content: 'export const x = 2;' });
        expect(res2.status).toBe('BLOCKED');
        expect(String(res2.error)).toContain('Policy circuit breaker');

        // Allowed file succeeds
        const ok = await writeWorkspaceFileTool({ filePath: 'src/target.ts', content: 'export const ok = true;\n' });
        expect(ok.status).toBe('SUCCESS');
        const written = await fs.readFile(path.join(tmpDir, 'src/target.ts'), 'utf-8');
        expect(written).toBe('export const ok = true;\n');
      }
    );
  });

  it('attaches scopeWarning in warn mode while allowing the write', async () => {
    await runInScope(
      {
        workspaceRoot: tmpDir,
        editScope: {
          allowedFiles: ['src/target.ts'],
          mode: 'warn',
        },
      },
      async () => {
        const res = await writeWorkspaceFileTool({ filePath: 'src/other.ts', content: 'export const x = 1;\n' });
        expect(res.status).toBe('SUCCESS');
        expect(res.scopeWarning).toContain('outside allowedFiles');
      }
    );
  });

  it('does not false-positive on re-exports, multi-line type aliases, or const arrow functions', () => {
    const before = [
      'export type Status =',
      "  | 'pending'",
      "  | 'done';",
      '',
      'export const formatId = (id: string) => id.trim()',
      "export { helper, other as renamed } from './helpers.js';",
      "export type { ExternalType } from './types.js';",
      "export * from './barrel.js';",
      '',
      'export const compute = (',
      '  a: number,',
      '  b: number',
      ') => {',
      '  return a + b;',
      '};',
    ].join('\n');

    const afterOnlyComputeChanged = [
      'export type Status =',
      "  | 'pending'",
      "  | 'done';",
      '',
      'export const formatId = (id: string) => id.trim()',
      "export { helper, other as renamed } from './helpers.js';",
      "export type { ExternalType } from './types.js';",
      "export * from './barrel.js';",
      '',
      'export const compute = (',
      '  a: number,',
      '  b: number',
      ') => {',
      '  return a * b;',
      '};',
    ].join('\n');

    const syms = extractTopLevelSymbols(before);
    expect([...syms.keys()].sort()).toEqual(['Status', 'compute', 'formatId']);

    const manifest: EditScopeManifest = {
      allowedFiles: ['src/arrows.ts'],
      allowedSymbols: { 'src/arrows.ts': ['compute'] },
    };

    const ok = evaluateEditScope('src/arrows.ts', manifest, {
      existingContent: before,
      nextContent: afterOnlyComputeChanged,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.disallowedSymbols).toBeUndefined();

    // Modifying an undeclared type alias is still caught
    const badTypeEdit = afterOnlyComputeChanged.replace("'done';", "'failed';");
    const bad = evaluateEditScope('src/arrows.ts', manifest, {
      existingContent: before,
      nextContent: badTypeEdit,
    });
    expect(bad.allowed).toBe(false);
    expect(bad.disallowedSymbols).toEqual(['Status']);
  });
});
