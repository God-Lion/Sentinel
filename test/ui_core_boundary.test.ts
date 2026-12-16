import { describe, it, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * The browser bundle and the backend share one repository, not one runtime. The rules that keep it that way:
 *
 *   src/ui      reaches the backend only through its HTTP API. From src/core it may take TYPES (`import type`, erased at build time) and
 *               nothing else: a runtime import drags backend code, and the Node modules behind it, into the browser bundle.
 *   src/profiles/shared  is the code both sides run: pure, no Node built-ins, and it imports neither src/core nor src/ui.
 *   src/core    never imports src/ui.
 *
 * A runtime value the UI needs from the backend's side (a formatter, a sanitizer, a constant) belongs in src/profiles/shared.
 */
const SRC = resolve(import.meta.dirname, '..', 'src');
const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

interface Import {
  file: string;
  line: number;
  specifier: string;
  /** Erased when compiled: `import type ...`, `export type ...`, or only inline `type` specifiers. */
  typeOnly: boolean;
}

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === 'graphify-out') return [];
    const full = join(dir, e.name);
    return e.isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts') ? [full] : [];
  });

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

function importsOf(file: string): Import[] {
  const text = stripComments(readFileSync(file, 'utf8'));
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  const out: Import[] = [];
  const push = (index: number, specifier: string, typeOnly: boolean) => out.push({ file, line: lineAt(index), specifier, typeOnly });

  // import x from 'y' / import { a, type B } from 'y' / export * from 'y' / export type { T } from 'y'
  for (const m of text.matchAll(/\b(import|export)\s+(type\s+)?([^;'"`]*?)\s*\bfrom\s*['"]([^'"]+)['"]/g)) {
    const clause = m[3].trim();
    const names = clause.startsWith('{') ? clause.replace(/[{}]/g, '').split(',').map((s) => s.trim()).filter(Boolean) : [];
    const inlineTypesOnly = names.length > 0 && names.every((n) => n.startsWith('type '));
    push(m.index ?? 0, m[4], Boolean(m[2]) || inlineTypesOnly);
  }
  // import 'y'  (runs for its effects, so never type-only)
  for (const m of text.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) push(m.index ?? 0, m[1], false);
  // import('y') and require('y')
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) push(m.index ?? 0, m[1], false);
  return out;
}

/** Which top-level folder of src an import lands in, or undefined for a package or Node built-in. */
function areaOf(imp: Import): 'core' | 'ui' | 'shared' | 'other' | undefined {
  if (!imp.specifier.startsWith('.')) return undefined;
  const [target, next] = relative(SRC, resolve(dirname(imp.file), imp.specifier)).split(sep);
  if (target === 'profiles' && next === 'shared') return 'shared';
  return target === 'core' || target === 'ui' ? target : 'other';
}

const where = (imp: Import) => `${relative(resolve(SRC, '..'), imp.file).split(sep).join('/')}:${imp.line} imports '${imp.specifier}'`;
const filesIn = (area: string) => walk(join(SRC, area));
const importsIn = (area: string) => filesIn(area).flatMap(importsOf);

describe('src/ui and src/core stay on their own side of the API', () => {
  it('lets the UI take only types from src/core', () => {
    const offenders = importsIn('ui').filter((i) => areaOf(i) === 'core' && !i.typeOnly).map(where);
    expect(offenders, 'move what the UI needs at runtime into src/profiles/shared, or call it through the API').toEqual([]);
  });

  it('keeps Node built-ins out of the UI', () => {
    const offenders = importsIn('ui').filter((i) => NODE_BUILTINS.has(i.specifier)).map(where);
    expect(offenders).toEqual([]);
  });

  it('never lets the backend import the UI', () => {
    const offenders = importsIn('core').filter((i) => areaOf(i) === 'ui').map(where);
    expect(offenders).toEqual([]);
  });

  it('keeps src/profiles/shared free of Node built-ins and of both sides', () => {
    const offenders = importsIn('profiles/shared').filter((i) => NODE_BUILTINS.has(i.specifier) || areaOf(i) === 'core' || areaOf(i) === 'ui' || areaOf(i) === 'other').map(where);
    expect(offenders).toEqual([]);
  });

  it('does not use process or Buffer in shared code, which the browser lacks', () => {
    const offenders = filesIn('profiles/shared').filter((f) => /\b(process\.|Buffer\b|__dirname|require\()/.test(stripComments(readFileSync(f, 'utf8')))).map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('notices a runtime import, so the check cannot rot silently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boundary-probe-'));
    const probe = join(dir, 'probe.ts');
    const sample = [
      "import { a } from '../core/x.js';",
      "import type { B } from '../core/y.js';",
      "import { type C, type D } from '../core/z.js';",
      "import { type E, f } from '../core/w.js';",
      "export * from '../core/v.js';",
      "import '../core/u.js';",
      "const m = await import('../core/t.js');",
    ].join('\n');
    try {
      writeFileSync(probe, sample);
      const found = importsOf(probe).map((i) => [i.specifier.split('/').pop(), i.typeOnly]);
      expect(Object.fromEntries(found)).toEqual({ 'x.js': false, 'y.js': true, 'z.js': true, 'w.js': false, 'v.js': false, 'u.js': false, 't.js': false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
