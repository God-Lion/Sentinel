/**
 * Level 3: a proposal for a new engine operation (a `call:` step a workflow can use), as a patch for a person to review and
 * apply by hand. Nothing here is ever loaded or run by the pipeline.
 *
 * The critic hands over only the operation's source and its test. The patch is built here, so the model never writes diff
 * syntax or touches `host.ts` itself: the patch is always the same three changes and nothing else:
 *   - a new file `src/core/app/ops/<name>.ts`, the operation;
 *   - a new file `test/<name>.test.ts`, its test;
 *   - one import line and one `...<name>Operations` entry in `src/core/app/host.ts`, which registers it.
 * No existing engine file other than `host.ts` can appear in it, and `host.ts` only gains those two lines.
 *
 * The checks on the source are a lint, not a sandbox: they refuse what a reviewer should never have to wonder about
 * (processes, files, the network, dynamic code, the environment), and a person still reads the code before applying it.
 */
import { diffText } from '../runtime/diff.js';

/** Snake case, like the operations that exist (`record_attempt`). Also the file name. */
export const TOOL_NAME = /^[a-z][a-z0-9_]{2,39}$/;

export const MAX_TOOL_FILE_CHARS = 12_000;

/** Where the three parts of a proposal live. */
export const toolPaths = (name: string) => ({ source: `src/core/app/ops/${name}.ts`, test: `test/${name}.test.ts`, host: 'src/core/app/host.ts' });

/** `record_attempt` -> `recordAttempt`: how the registration names what the file exports. */
export const camelCase = (name: string): string => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** What a source file may import: types from the engine, and nothing that reaches outside the process's own memory. */
const SOURCE_IMPORTS = new Set(['zod', 'node:path', 'node:crypto', '../../pipelines/engine.js']);

/** Phrases that must not appear in an operation, with what each would let it do. */
const FORBIDDEN: ReadonlyArray<{ test: RegExp; reason: string }> = [
  { test: /\bchild_process\b|\bspawn\s*\(|\bexecFile?\s*\(|\bexecSync\s*\(/, reason: 'starts processes' },
  { test: /\bfrom\s+['"](?:node:)?(?:fs|fs\/promises|net|http|https|http2|dgram|dns|tls|worker_threads|vm|cluster|os)['"]/, reason: 'imports a module that reaches the file system, the network or the machine' },
  { test: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/, reason: 'makes network requests' },
  { test: /\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bsetTimeout\s*\(\s*['"`]/, reason: 'runs dynamic code' },
  { test: /\bprocess\s*\.|\bglobalThis\b|\bglobal\s*\./, reason: 'reads the environment or the global scope' },
  { test: /\brequire\s*\(|\bimport\s*\(/, reason: 'loads modules dynamically' },
  { test: /\.\s*constructor\s*\(|__proto__|\bReflect\s*\.\s*(?:construct|apply)\b/, reason: 'reaches for the language\'s escape hatches' },
];

/** The names an `operations` object literal defines at its top level, read from the source text (nothing is executed). */
export function exportedOperationNames(source: string): string[] {
  const start = source.search(/export\s+const\s+operations\b/);
  if (start < 0) return [];
  const open = source.indexOf('{', source.indexOf('=', start));
  if (open < 0) return [];
  const names: string[] = [];
  let depth = 0;
  let i = open;
  let atKeyStart = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      // A string: at depth 1 and at the start of an entry it is a quoted key, otherwise it is skipped
      const quote = ch;
      let j = i + 1;
      while (j < source.length && source[j] !== quote) j += source[j] === '\\' ? 2 : 1;
      if (depth === 1 && atKeyStart && /^\s*[:(]/.test(source.slice(j + 1))) names.push(source.slice(i + 1, j));
      i = j;
      atKeyStart = false;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i = source.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      if (depth === 1) atKeyStart = true;
      else atKeyStart = false;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (depth === 1) {
      if (ch === ',') {
        atKeyStart = true;
        continue;
      }
      if (atKeyStart && /[A-Za-z_$]/.test(ch)) {
        const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(i))![0];
        // `name: handler`, `name(args) {...}` and `name: async (...)`; the word `async` before a method name is skipped
        const after = source.slice(i + word.length);
        if (/^\s*[:(]/.test(after)) names.push(word);
        else if (word === 'async') {
          i += word.length - 1;
          continue;
        }
        i += word.length - 1;
        atKeyStart = false;
        continue;
      }
      if (!/\s/.test(ch)) atKeyStart = false;
    }
  }
  return names;
}

/** Module specifiers a file imports (static, dynamic and required). */
function importsOf(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) found.add(match[1]);
  return [...found];
}

export interface ToolCheck {
  name: string;
  /** The operation file. */
  source: string;
  /** Its test file. */
  test: string;
  /** Operations the engine already has; a proposal must not redefine one. */
  existingOperations: readonly string[];
}

export interface ToolValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** The operations the file defines. */
  operations: string[];
}

export function validateToolProposal(check: ToolCheck): ToolValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const done = (operations: string[] = []): ToolValidation => ({ ok: errors.length === 0, errors, warnings, operations });

  if (!TOOL_NAME.test(check.name)) {
    errors.push(`"${check.name}" is not a tool name: lower snake case, 3 to 40 characters, starting with a letter`);
    return done();
  }
  const source = check.source.replace(/\r\n/g, '\n');
  const test = check.test.replace(/\r\n/g, '\n');
  for (const [what, text] of [['operation file', source], ['test file', test]] as const) {
    if (!text.trim()) errors.push(`the ${what} is empty`);
    else if (text.length > MAX_TOOL_FILE_CHARS) errors.push(`the ${what} is ${text.length} characters; at most ${MAX_TOOL_FILE_CHARS} are accepted`);
  }
  if (errors.length > 0) return done();

  // The operation file
  if (!/export\s+const\s+operations\s*(?::[^=]+)?=/.test(source)) errors.push('the operation file must `export const operations` (an object of handlers), which is what the registration spreads into the host');
  const operations = exportedOperationNames(source);
  if (operations.length === 0) errors.push('no operation was found in `operations`; define each as `name: (args, cx) => ...`');
  for (const op of operations) {
    if (!/^[a-z][a-z0-9_]*$/.test(op)) errors.push(`operation "${op}" must be lower snake case, like the ones that exist`);
    if (check.existingOperations.includes(op)) errors.push(`operation "${op}" already exists; a new tool cannot replace one`);
  }
  if (new Set(operations).size !== operations.length) errors.push('an operation is defined twice');
  for (const spec of importsOf(source)) {
    if (!SOURCE_IMPORTS.has(spec)) errors.push(`the operation file imports "${spec}"; it may import only ${[...SOURCE_IMPORTS].join(', ')}`);
  }
  for (const rule of FORBIDDEN) if (rule.test.test(source)) errors.push(`the operation file ${rule.reason}`);

  // Its test
  const moduleSpec = `../src/core/app/ops/${check.name}.js`;
  const allowedTestImports = new Set(['vitest', 'zod', 'node:path', moduleSpec]);
  const testImports = importsOf(test);
  for (const spec of testImports) if (!allowedTestImports.has(spec)) errors.push(`the test imports "${spec}"; it may import only vitest, zod, node:path and ${moduleSpec}`);
  if (!testImports.includes(moduleSpec)) errors.push(`the test must import the operation file from "${moduleSpec}"`);
  if (!/\b(?:it|test)\s*(?:\.\w+)?\s*\(/.test(test)) errors.push('the test file contains no test (`it(...)`)');
  if (!/\bexpect\s*\(/.test(test)) errors.push('the test file asserts nothing (`expect(...)`)');
  for (const rule of FORBIDDEN) if (rule.test.test(test)) errors.push(`the test file ${rule.reason}`);
  // Judged on the test's body: the operation's name is also in the path it imports from
  const testBody = test.replace(/^\s*import\b.*$/gm, '');
  for (const op of operations) if (!new RegExp(`\\b${op}\\b`).test(testBody)) warnings.push(`the test never mentions operation "${op}"`);

  warnings.push('the checks on the source are a lint, not a sandbox: read the code before applying the patch');
  return done(operations);
}

/** The host registration lines for a tool, added to a copy of `host.ts`. Throws when `host.ts` has a shape this cannot extend. */
export function registerInHost(host: string, name: string): string {
  const lf = host.replace(/\r\n/g, '\n');
  const alias = `${camelCase(name)}Operations`;
  if (lf.includes(alias) || lf.includes(`./ops/${name}.js`)) throw new Error(`host.ts already registers "${name}"`);

  const lines = lf.split('\n');
  let lastImport = -1;
  let inImport = false;
  lines.forEach((line, i) => {
    if (/^import\s/.test(line)) {
      inImport = !/;\s*$/.test(line);
      if (!inImport) lastImport = i;
    } else if (inImport && /;\s*$/.test(line)) {
      inImport = false;
      lastImport = i;
    }
  });
  if (lastImport < 0) throw new Error('host.ts has no import block to add the registration to');
  lines.splice(lastImport + 1, 0, `import { operations as ${alias} } from './ops/${name}.js';`);

  const at = lines.findIndex((line) => /operations:\s*overrides\.operations\s*\?\?\s*\{.*\}\s*,?\s*$/.test(line));
  if (at < 0) throw new Error('host.ts has no `operations: overrides.operations ?? { ... }` line to add the tool to');
  lines[at] = lines[at].replace(/\s*\}(\s*,?\s*)$/, `, ...${alias} }$1`);

  const patched = lines.join('\n');
  return host.includes('\r\n') ? patched.replace(/\n/g, '\r\n') : patched;
}

const withFinalNewline = (text: string): string => (text.endsWith('\n') ? text : `${text}\n`);

/** One file's section of a unified diff, ready for `git apply`. */
function fileDiff(path: string, before: string | undefined, after: string): string {
  const { text } = diffText(before, after);
  const header = before === undefined ? [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`] : [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  return [...header, text].join('\n');
}

export interface ToolPatch {
  /** The unified diff, `git apply` ready. */
  patch: string;
  /** The files the patch touches. */
  files: string[];
}

/** Builds the patch for a validated proposal: the two new files and the registration in `host.ts`. */
export function buildToolPatch(name: string, source: string, test: string, hostBase: string): ToolPatch {
  const paths = toolPaths(name);
  const sections = [
    fileDiff(paths.host, hostBase, registerInHost(hostBase, name)),
    fileDiff(paths.source, undefined, withFinalNewline(source.replace(/\r\n/g, '\n'))),
    fileDiff(paths.test, undefined, withFinalNewline(test.replace(/\r\n/g, '\n'))),
  ];
  return { patch: `${sections.join('\n')}\n`, files: [paths.host, paths.source, paths.test] };
}

/** Files a tool patch is allowed to touch: used to check a stored patch before it is shown or handed out. */
export function patchFiles(patch: string): string[] {
  return [...patch.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]);
}

/** True when a patch touches exactly the three files a tool proposal consists of. */
export function isToolPatch(name: string, patch: string): boolean {
  const paths = toolPaths(name);
  const files = patchFiles(patch).sort();
  return JSON.stringify(files) === JSON.stringify([paths.host, paths.source, paths.test].sort());
}
