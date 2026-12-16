import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import {
  TOOL_NAME,
  buildToolPatch,
  camelCase,
  exportedOperationNames,
  isToolPatch,
  patchFiles,
  registerInHost,
  toolPaths,
  validateToolProposal,
} from '../src/core/improvement/tools.js';

const REPO = path.resolve(__dirname, '..');
const HOST = fs.readFileSync(path.join(REPO, 'src/core/app/host.ts'), 'utf8');

const SOURCE = [
  "import type { OperationHandler } from '../../pipelines/engine.js';",
  '',
  '/** Counts the words in a text. */',
  'export const operations: Record<string, OperationHandler> = {',
  '  count_words: (args: { text?: unknown }) => {',
  "    const words = String(args.text ?? '').trim().split(/\\s+/).filter(Boolean);",
  '    return { words: words.length };',
  '  },',
  '};',
  '',
].join('\n');

const TEST = [
  "import { describe, it, expect } from 'vitest';",
  "import { operations } from '../src/core/app/ops/count_words.js';",
  '',
  "describe('count_words', () => {",
  "  it('counts the words of a text', () => {",
  "    expect(operations.count_words({ text: 'a b  c' }, {} as any)).toEqual({ words: 3 });",
  '  });',
  '});',
  '',
].join('\n');

const check = (over: Partial<Parameters<typeof validateToolProposal>[0]> = {}) =>
  validateToolProposal({ name: 'count_words', source: SOURCE, test: TEST, existingOperations: ['record_attempt', 'recall_lessons'], ...over });
const errorsOf = (over: Partial<Parameters<typeof validateToolProposal>[0]> = {}) => check(over).errors.join(' | ');

describe('naming a tool', () => {
  it('is lower snake case, like the operations that exist', () => {
    for (const ok of ['count_words', 'abc', 'x1_y2']) expect(TOOL_NAME.test(ok)).toBe(true);
    for (const bad of ['Count', 'ab', '1abc', 'count-words', 'count words', 'a'.repeat(41), '../x']) expect(TOOL_NAME.test(bad)).toBe(false);
    expect(camelCase('count_words')).toBe('countWords');
    expect(toolPaths('count_words')).toEqual({ source: 'src/core/app/ops/count_words.ts', test: 'test/count_words.test.ts', host: 'src/core/app/host.ts' });
  });
});

describe('reading the operations a file defines', () => {
  it('finds the top-level names, however they are written, without running anything', () => {
    const names = exportedOperationNames(
      [
        'export const operations: Record<string, OperationHandler> = {',
        '  plain: (args) => ({ nested: { not_a_name: 1 } }),',
        '  async awaited(args) { return { inner: [1, { skip: true }] }; },',
        "  'quoted_name': async () => 1,",
        '  // commented_out: () => 1,',
        '  /* also_commented: () => 1, */',
        '  withString: () => "a, b: c",',
        '};',
      ].join('\n')
    );
    expect(names).toEqual(['plain', 'awaited', 'quoted_name', 'withString']);
    expect(exportedOperationNames('const operations = {}')).toEqual([]);
    expect(exportedOperationNames('export const operations = {}')).toEqual([]);
  });
});

describe('what a tool proposal must satisfy', () => {
  it('accepts a small, well-formed operation with its test', () => {
    expect(check()).toMatchObject({ ok: true, errors: [], operations: ['count_words'] });
    expect(check().warnings.join(' ')).toMatch(/a lint, not a sandbox/);
  });

  it('refuses a bad name, an empty file and an oversized one', () => {
    expect(errorsOf({ name: 'Bad-Name' })).toMatch(/not a tool name/);
    expect(errorsOf({ source: '  ' })).toMatch(/operation file is empty/);
    expect(errorsOf({ test: 'x'.repeat(13_000) })).toMatch(/test file is 13000 characters/);
  });

  it('refuses an operation that redefines one the engine has, or defines one twice', () => {
    expect(errorsOf({ existingOperations: ['count_words'] })).toMatch(/operation "count_words" already exists/);
    expect(errorsOf({ source: SOURCE.replace('\n};\n', '\n  count_words: () => 2,\n};\n') })).toMatch(/defined twice/);
  });

  it('refuses a file that does not export `operations`, or defines none', () => {
    expect(errorsOf({ source: SOURCE.replace('export const operations', 'export const handlers') })).toMatch(/export const operations/);
    expect(errorsOf({ source: 'export const operations = {};\n' })).toMatch(/no operation was found/);
  });

  it('refuses an operation name that is not snake case', () => {
    expect(errorsOf({ source: SOURCE.replace('count_words:', 'countWords:') })).toMatch(/must be lower snake case/);
  });

  it.each([
    ["import { spawn } from 'node:child_process';", /imports "node:child_process"|starts processes/],
    ["import * as fs from 'node:fs';", /imports "node:fs"|file system/],
    ["import { x } from '../../runtime/tools.js';", /imports "..\/..\/runtime\/tools.js"/],
    ['const r = await fetch("http://example.test");', /network requests/],
    ['const f = eval("1+1");', /dynamic code/],
    ['const home = process.env.HOME;', /environment/],
    ['const m = require("fs");', /loads modules dynamically/],
    ['const m = await import("node:fs");', /loads modules dynamically/],
    ['const g = globalThis;', /global scope/],
    ['const c = ({}).constructor("return 1")();', /escape hatches/],
  ])('refuses an operation file that does this: %s', (line, expected) => {
    expect(errorsOf({ source: `${line}\n${SOURCE}` })).toMatch(expected);
  });

  it('holds the test to the same rules, and requires it to test the operation', () => {
    expect(errorsOf({ test: TEST.replace("from '../src/core/app/ops/count_words.js'", "from '../src/core/app/ops/other.js'") })).toMatch(/must import the operation file/);
    expect(errorsOf({ test: `import * as fs from 'node:fs';\n${TEST}` })).toMatch(/test imports "node:fs"/);
    expect(errorsOf({ test: TEST.replace('it(', 'itx(') })).toMatch(/contains no test/);
    expect(errorsOf({ test: TEST.replace('expect(', 'expectx(') })).toMatch(/asserts nothing/);
    expect(errorsOf({ test: `${TEST}\nconst x = process.env.X;\n` })).toMatch(/test file reads the environment/);
    expect(check({ test: TEST.split('count_words').join('other') .replace('../src/core/app/ops/other.js', '../src/core/app/ops/count_words.js') }).warnings.join(' ')).toMatch(/never mentions operation "count_words"/);
  });
});

describe('registering a tool in the host', () => {
  it('adds one import and one entry to the operations map, and nothing else', () => {
    const patched = registerInHost(HOST, 'count_words');
    const before = HOST.split(/\r?\n/);
    const after = patched.split(/\r?\n/);
    expect(after.length).toBe(before.length + 1);
    const added = after.filter((line) => !before.includes(line));
    expect(added).toEqual(["import { operations as countWordsOperations } from './ops/count_words.js';", expect.stringContaining('...countWordsOperations }')]);
    expect(added[1]).toMatch(/operations: overrides\.operations \?\? \{ \.\.\.engineeringOperations.*\.\.\.countWordsOperations \}/);
  });

  it('keeps CRLF line endings, and refuses a tool that is already registered or a host it cannot extend', () => {
    const crlf = HOST.replace(/\r?\n/g, '\r\n');
    const patched = registerInHost(crlf, 'count_words');
    expect(patched.replace(/\r\n/g, '')).not.toContain('\n');
    expect(() => registerInHost(patched, 'count_words')).toThrow(/already registers/);
    expect(() => registerInHost('export const x = 1;\n', 'count_words')).toThrow(/no import block/);
    expect(() => registerInHost("import a from 'a';\nexport const x = 1;\n", 'count_words')).toThrow(/no `operations:/);
  });
});

describe('the patch', () => {
  const patch = buildToolPatch('count_words', SOURCE, TEST, HOST);

  it('touches exactly the host and the two new files', () => {
    expect(patch.files).toEqual(['src/core/app/host.ts', 'src/core/app/ops/count_words.ts', 'test/count_words.test.ts']);
    expect(patchFiles(patch.patch)).toEqual(patch.files);
    expect(isToolPatch('count_words', patch.patch)).toBe(true);
    expect(isToolPatch('other_tool', patch.patch)).toBe(false);
    expect(isToolPatch('count_words', `${patch.patch}diff --git a/src/core/runtime/tools.ts b/src/core/runtime/tools.ts\n`)).toBe(false);
    expect(patch.patch).toContain('new file mode 100644');
    expect(patch.patch.endsWith('\n')).toBe(true);
  });

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const gitAvailable = (() => {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!gitAvailable).each([
    ['LF', HOST.replace(/\r?\n/g, '\n')],
    ['CRLF', HOST.replace(/\r?\n/g, '\r\n')],
  ])('applies cleanly with git, over a %s host.ts', (_name, host) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-patch-'));
    try {
      fs.mkdirSync(path.join(dir, 'src/core/app'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/core/app/host.ts'), host);
      git(dir, 'init', '-q');
      git(dir, 'config', 'core.autocrlf', 'false');
      const file = path.join(dir, 'tool.patch');
      fs.writeFileSync(file, buildToolPatch('count_words', SOURCE, TEST, host).patch);

      git(dir, 'apply', '--check', file);
      git(dir, 'apply', file);

      expect(fs.readFileSync(path.join(dir, 'src/core/app/ops/count_words.ts'), 'utf8')).toBe(SOURCE);
      expect(fs.readFileSync(path.join(dir, 'test/count_words.test.ts'), 'utf8')).toBe(TEST);
      expect(fs.readFileSync(path.join(dir, 'src/core/app/host.ts'), 'utf8')).toBe(registerInHost(host, 'count_words'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
