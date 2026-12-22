import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { delimiter, resolve } from 'node:path';
import {
  bashRunsFullSuite,
  checkConfigRewrite,
  gateBashCommand,
  gateDirList,
  gateFileRead,
  gateVerification,
  getLastRefusal,
  invalidateFileRead,
  isFullSuiteCommand,
  isTypecheckOrBuild,
  recordFileReadCursor,
  resetRunGuards,
  validateConfigWrite,
} from '../src/core/runtime/run_guards.js';
import { buildEngineerPrompt, describeAttempts, recordAttempt } from '../src/core/app/engineering.js';
import { isBenignSearchNoMatch } from '../src/core/runtime/bash.js';
import { resolveAllowedRoots } from '../src/core/server/allowed_roots.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { parseEngineTarget } from '../src/core/improvement/operations.js';
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { makeCallableTool } from '../src/core/runtime/tool_wrap.js';

beforeEach(() => resetRunGuards());
afterEach(() => resetRunGuards());

describe('config rewrite breaker', () => {
  it('allows two writes of tsconfig.json and refuses the third', () => {
    expect(checkConfigRewrite('tsconfig.json')).toBeNull();
    expect(checkConfigRewrite('./tsconfig.json')).toBeNull();
    expect(checkConfigRewrite('tsconfig.json')).toMatch(/already been written 2 times/);
  });

  it('counts each file on its own and ignores source files', () => {
    expect(checkConfigRewrite('tsconfig.json')).toBeNull();
    expect(checkConfigRewrite('tsconfig.json')).toBeNull();
    expect(checkConfigRewrite('package.json')).toBeNull();
    for (let i = 0; i < 5; i++) expect(checkConfigRewrite('src/index.ts')).toBeNull();
  });

  it('keeps separate counts per run scope', () => {
    const a = {};
    const b = {};
    runInScope(a, () => {
      checkConfigRewrite('tsconfig.json');
      checkConfigRewrite('tsconfig.json');
      expect(checkConfigRewrite('tsconfig.json')).not.toBeNull();
    });
    runInScope(b, () => expect(checkConfigRewrite('tsconfig.json')).toBeNull());
  });

  it('rejects malformed tsconfig.json or TS5090 non-relative paths before touching disk', () => {
    expect(validateConfigWrite('tsconfig.json', '{ invalid json')).toMatch(/not valid JSON/);
    expect(
      validateConfigWrite(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { paths: { '@app/*': ['src/app/*'] } } })
      )
    ).toMatch(/TS5090/);
    expect(
      validateConfigWrite(
        'tsconfig.json',
        '{\n  // comment\n  "compilerOptions": { "paths": { "@app/*": ["./src/app/*"], }, }\n}'
      )
    ).toBeNull();
    expect(
      validateConfigWrite(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/app/*'] } } })
      )
    ).toBeNull();
    expect(validateConfigWrite('src/foo.ts', '{ not json')).toBeNull();
  });
});

describe('command classification', () => {
  it('tells the whole suite from a targeted run', () => {
    expect(isFullSuiteCommand('npm test')).toBe(true);
    expect(isFullSuiteCommand('pnpm run test')).toBe(true);
    expect(isFullSuiteCommand('pnpm test -- --bail')).toBe(true);
    expect(isFullSuiteCommand('pnpm test -- test/a.test.ts')).toBe(false);
    expect(isFullSuiteCommand('pnpm test -t parser')).toBe(false);
    expect(isFullSuiteCommand('pnpm run build')).toBe(false);
  });

  it('finds the suite inside a bash line, but not a search that mentions it', () => {
    expect(bashRunsFullSuite('cd src && npm test')).toBe(true);
    expect(bashRunsFullSuite('pnpm exec vitest run')).toBe(true);
    expect(bashRunsFullSuite('pnpm exec vitest run test/a.test.ts')).toBe(false);
    expect(bashRunsFullSuite('grep -rn "npm test" docs')).toBe(false);
  });

  it('recognises type-checks and builds only as commands', () => {
    expect(isTypecheckOrBuild('npx tsc --noEmit')).toBe(true);
    expect(isTypecheckOrBuild('pnpm run typecheck')).toBe(true);
    expect(isTypecheckOrBuild('pnpm build')).toBe(true);
    expect(isTypecheckOrBuild('grep -rn build src')).toBe(false);
    expect(isTypecheckOrBuild('npm test')).toBe(false);
  });
});

describe('verification gate', () => {
  it('refuses a third whole-suite run but not targeted ones', () => {
    expect(gateVerification('npm test').refusal).toBeNull();
    expect(gateVerification('npm test').refusal).toBeNull();
    expect(gateVerification('npm test').refusal).toMatch(/whole test suite/);
    expect(gateVerification('pnpm test -- test/a.test.ts').refusal).toBeNull();
  });

  it('hints after two failed type-checks and refuses after three, until one passes', () => {
    const run = (status: 'SUCCESS' | 'FAILED') => {
      const gate = gateVerification('npx tsc --noEmit');
      return { gate, hint: gate.refusal ? null : gate.record(status) };
    };
    expect(run('FAILED').hint).toBeNull();
    expect(run('FAILED').hint).toMatch(/failed 2 times in a row/);
    expect(run('FAILED').gate.refusal).toBeNull();
    expect(gateVerification('npx tsc --noEmit').refusal).toMatch(/failed 3 times in a row/);
    // the counter only moves on a run that went ahead, so a refusal cannot be "passed" by waiting
    expect(gateVerification('pnpm run typecheck').refusal).not.toBeNull();
  });

  it('resets the streak on success', () => {
    for (let i = 0; i < 2; i++) gateVerification('npx tsc --noEmit').record('FAILED');
    gateVerification('npx tsc --noEmit').record('SUCCESS');
    for (let i = 0; i < 2; i++) expect(gateVerification('npx tsc --noEmit').refusal).toBeNull();
  });

  it('honours the off switch', () => {
    process.env.PIPELINE_FULL_SUITE_LIMIT = 'off';
    try {
      for (let i = 0; i < 5; i++) expect(gateVerification('npm test').refusal).toBeNull();
    } finally {
      delete process.env.PIPELINE_FULL_SUITE_LIMIT;
    }
  });
});

describe('allowed roots', () => {
  it('defaults to the workspace instead of the whole disk', () => {
    expect(resolveAllowedRoots({}, 'GODLION', './workspace')).toEqual([resolve('./workspace')]);
    expect(resolveAllowedRoots({ GODLION_ALLOWED_ROOTS: '  ' }, 'GODLION', './workspace')).toEqual([resolve('./workspace')]);
  });

  it('uses what is set, and only * opens every folder', () => {
    expect(resolveAllowedRoots({ GODLION_ALLOWED_ROOTS: ['a', 'b'].join(delimiter) }, 'GODLION')).toEqual(['a', 'b']);
    expect(resolveAllowedRoots({ GODLION_ALLOWED_ROOTS: '*' }, 'GODLION')).toEqual([]);
  });

  it('lets the profile setting win over the shared PIPELINE_ALLOWED_ROOTS', () => {
    const env = { PIPELINE_ALLOWED_ROOTS: 'shared', GODLION_ALLOWED_ROOTS: 'own' };
    expect(resolveAllowedRoots(env, 'GODLION')).toEqual(['own']);
    expect(resolveAllowedRoots(env, 'SERAFORT')).toEqual(['shared']);
  });
});

describe('autonomic self-reflection', () => {
  it('names a target the improver routes (a bare src/core/ matched none and failed every reflection)', () => {
    expect(() => parseEngineTarget('src/core/')).toThrow();
    expect(parseEngineTarget('src/core/runtime')).toMatchObject({ target: 'src/core/runtime' });
  });
});

describe('refusal circuit breaker', () => {
  it('escalates after 2 consecutive tool refusals and resets on an allowed read or edit', () => {
    expect(gateFileRead('src/a.ts', 0)).toBeNull();
    expect(gateFileRead('src/a.ts', 0)).toBeNull();
    const firstRefusal = gateFileRead('src/a.ts', 0);
    expect(firstRefusal).toMatch(/Read refused:/);
    expect(firstRefusal).not.toMatch(/REFUSAL CIRCUIT BREAKER/);

    const secondRefusal = gateFileRead('src/a.ts', 0);
    expect(secondRefusal).toMatch(/REFUSAL CIRCUIT BREAKER \(2 consecutive tool refusals\)/);

    invalidateFileRead('src/a.ts');
    expect(gateFileRead('src/a.ts', 0)).toBeNull();
    expect(gateBashCommand('git status')).toBeNull();
  });

  it('caps redundant directory listings and invalidates on writes in that directory', () => {
    expect(gateDirList('src/core/gateways')).toBeNull();
    expect(gateDirList('src/core/gateways')).toBeNull();
    expect(gateDirList('src/core/gateways')).toMatch(/Directory list refused:/);

    invalidateFileRead('src/core/gateways/new.ts');
    expect(gateDirList('src/core/gateways')).toBeNull();
  });

  it('treats grep/rg exit 1 with empty stdout/stderr as benign no-match, not failure', () => {
    expect(isBenignSearchNoMatch('grep -rn "ServerEvent" src/core/server/types.ts', 1, '', '')).toBe(true);
    expect(isBenignSearchNoMatch('rg "MissingSymbol" src/', 1, '', '')).toBe(true);
    expect(isBenignSearchNoMatch('grep -rn "x" missing.ts', 2, '', 'No such file')).toBe(false);
    expect(isBenignSearchNoMatch('pnpm run typecheck', 1, '', '')).toBe(false);
  });

  it('surfaces exact nextOffset/line cursor on duplicate read refusals and feeds lastRefusal into next attempt scratchpad', () => {
    recordFileReadCursor('src/big.ts', 60000, 120000, 850, 1700);
    expect(gateFileRead('src/big.ts', 0)).toBeNull();
    expect(gateFileRead('src/big.ts', 0)).toBeNull();

    const refusal = gateFileRead('src/big.ts', 0);
    expect(refusal).toContain('Pass offset=60000');
    expect(refusal).toContain('after line 850 of 1700');
    expect(getLastRefusal()).toBe(refusal);

    // Repeated identical refusal gets deduplicated tag
    const repeat = gateFileRead('src/big.ts', 0);
    expect(repeat).toContain('[Repeated refusal]');

    // Attempt record and next-attempt prompt preserve exact last refusal reason
    const attempts = recordAttempt({ iteration: 1, files: [], findings: ['Empty diff'], summary: 'read file' });
    expect(attempts[0].lastRefusal).toContain('Pass offset=60000');
    expect(describeAttempts(attempts)).toContain('Last tool refusal (do not repeat):');

    const prompt = buildEngineerPrompt({
      initiative: { initiativeId: 'init-1', title: 'Fix big.ts', description: 'Patch logic' } as any,
      attempts,
      iteration: 2,
      feedback: 'No files changed',
    });
    expect(prompt).toContain('Pass offset=60000');
  });

  it('returns cached result payload instead of blind refusal when loop breaker trips', async () => {
    const tool = makeCallableTool(
      new FunctionTool({
        name: 'inspect_symbol',
        description: 'Inspect symbol definition',
        parameters: z.object({ symbol: z.string() }),
        execute: async ({ symbol }) => ({ status: 'OK', symbol, file: 'src/demo.ts' }),
      })
    );

    const first = await tool({ symbol: 'Foo' });
    const second = await tool({ symbol: 'Foo' });
    expect(first.status).toBe('OK');
    expect(second.status).toBe('OK');

    const third = await tool({ symbol: 'Foo' });
    expect(third.status).toBe('CACHED');
    expect(third.cached).toBe(true);
    expect(third.reason).toBe('already_executed');
    expect(third.cachedResult).toEqual({ status: 'OK', symbol: 'Foo', file: 'src/demo.ts' });
  });
});
