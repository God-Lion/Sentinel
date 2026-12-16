#!/usr/bin/env node
/**
 * Complexity budget: keeps functions and files from growing back into the shapes they were split out of.
 *
 * A function may not have a cyclomatic complexity above `--max-cc` (default 25), and a file may not be longer than `--max-lines`
 * (default 800). Code that was already over when the budget was set is written down in `scripts/complexity_baseline.json`: that
 * code may stay as it is but may not get worse, and nothing new may go over. So the check passes today, and fails the day a
 * change adds a branchy function or fattens an old one.
 *
 *   node scripts/complexity_budget.mjs              check (what CI runs; exit 1 on a violation)
 *   node scripts/complexity_budget.mjs --update     tighten the baseline: drop what is now within budget, lower what got better
 *   node scripts/complexity_budget.mjs --accept     also record what got worse or is new (a decision to make on purpose, in review)
 *   node scripts/complexity_budget.mjs --report     list the biggest offenders, whatever the baseline says
 *
 * Complexity here is 1 + the number of branch points in a function's own body: if, ?:, loops, catch, each `case`, and the logical
 * operators && || ??. A function nested in another counts for itself, not for the one around it.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';

export const DEFAULT_LIMITS = { maxCc: 25, maxLines: 800 };

const FUNCTION_NODES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'ClassPrivateMethod']);
const BRANCH_NODES = new Set(['IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'CatchClause']);
const LOGICAL = new Set(['&&', '||', '??']);
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra']);

/** What a function is called where it is written: its own name, or what it was assigned to, or `<anon>`. */
function nameOf(node, parent) {
  if (node.id?.name) return node.id.name;
  if (node.key) return node.key.name ?? String(node.key.value ?? '?');
  if (parent?.type === 'VariableDeclarator' && parent.id?.name) return parent.id.name;
  if ((parent?.type === 'ObjectProperty' || parent?.type === 'ClassProperty') && parent.key) return parent.key.name ?? String(parent.key.value ?? '?');
  if (parent?.type === 'AssignmentExpression' && parent.left?.property?.name) return parent.left.property.name;
  return '<anon>';
}

/** `Class.method` for a member of a class, `outer > inner` for a function written inside another. */
function chainOf(scope) {
  return scope.reduce((chain, part, i) => (i === 0 ? part.name : `${chain}${scope[i - 1].isClass ? '.' : ' > '}${part.name}`), '');
}

/**
 * The functions of one source file, each with its complexity and where it is: `chain` names it by what it sits in
 * (`BoardService.update`, `createServer > <anon>`), which survives edits above it better than a line number does.
 */
export function analyzeSource(code, file = 'file.ts') {
  const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx', 'decorators-legacy'] });
  const functions = [];
  const seen = new Map();

  function visit(node, parent, current, scope) {
    if (!node || typeof node.type !== 'string') return;
    let nextScope = scope;
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') nextScope = [...scope, { name: node.id?.name ?? '<class>', isClass: true }];
    if (FUNCTION_NODES.has(node.type)) {
      nextScope = [...scope, { name: nameOf(node, parent), isClass: false }];
      const chainBase = chainOf(nextScope);
      const count = (seen.get(`${file}::${chainBase}`) ?? 0) + 1;
      seen.set(`${file}::${chainBase}`, count);
      const record = { file, chain: count === 1 ? chainBase : `${chainBase}#${count}`, line: node.loc.start.line, lines: node.loc.end.line - node.loc.start.line + 1, cc: 1 };
      functions.push(record);
      current = record;
    } else if (current) {
      if (BRANCH_NODES.has(node.type)) current.cc++;
      else if (node.type === 'SwitchCase' && node.test) current.cc++;
      else if (node.type === 'LogicalExpression' && LOGICAL.has(node.operator)) current.cc++;
    }
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) for (const child of value) visit(child, node, current, nextScope);
      else if (value && typeof value.type === 'string') visit(value, node, current, nextScope);
    }
  }
  visit(ast.program, null, null, []);
  return { functions, lines: code.split('\n').length };
}

/** Every source file under `dir`, tests and type declarations left out. */
export function sourceFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) found.push(path);
  }
  return found;
}

/** Measures every file under `root` (paths relative to `cwd`, with forward slashes, so a baseline is the same on every machine). */
export function measure(root, cwd = process.cwd()) {
  const functions = [];
  const files = [];
  for (const path of sourceFiles(join(cwd, root))) {
    const rel = relative(cwd, path).split(sep).join('/');
    const { functions: fns, lines } = analyzeSource(readFileSync(path, 'utf8'), rel);
    functions.push(...fns);
    files.push({ file: rel, lines });
  }
  return { functions, files };
}

const functionKey = (f) => `${f.file}::${f.chain}`;

/**
 * Sets what was measured against the limits and the baseline.
 * - `violations`: over the limit and either new or worse than the baseline allows. These fail the check.
 * - `tightenable`: baselined, and now lower or within the limit, or gone. `--update` takes these off the baseline.
 * - `overBudget`: everything over the limit, baselined or not (for the report).
 */
export function compare(measured, baseline, limits = DEFAULT_LIMITS) {
  const violations = [];
  const tightenable = [];
  const overBudget = [];
  const seenFunctions = new Set();
  const seenFiles = new Set();

  for (const f of measured.functions) {
    const key = functionKey(f);
    seenFunctions.add(key);
    const allowed = baseline.functions?.[key];
    if (f.cc > limits.maxCc) {
      overBudget.push({ kind: 'function', key, value: f.cc, line: f.line });
      if (allowed === undefined) violations.push({ kind: 'function', key, value: f.cc, limit: limits.maxCc, line: f.line, why: 'new function over the limit' });
      else if (f.cc > allowed) violations.push({ kind: 'function', key, value: f.cc, limit: allowed, line: f.line, why: `worse than its baseline (${allowed})` });
      else if (f.cc < allowed) tightenable.push({ kind: 'function', key, value: f.cc, was: allowed });
    } else if (allowed !== undefined) {
      tightenable.push({ kind: 'function', key, value: f.cc, was: allowed });
    }
  }
  for (const f of measured.files) {
    seenFiles.add(f.file);
    const allowed = baseline.files?.[f.file];
    if (f.lines > limits.maxLines) {
      overBudget.push({ kind: 'file', key: f.file, value: f.lines });
      if (allowed === undefined) violations.push({ kind: 'file', key: f.file, value: f.lines, limit: limits.maxLines, why: 'new file over the limit' });
      else if (f.lines > allowed) violations.push({ kind: 'file', key: f.file, value: f.lines, limit: allowed, why: `longer than its baseline (${allowed})` });
      else if (f.lines < allowed) tightenable.push({ kind: 'file', key: f.file, value: f.lines, was: allowed });
    } else if (allowed !== undefined) {
      tightenable.push({ kind: 'file', key: f.file, value: f.lines, was: allowed });
    }
  }
  for (const key of Object.keys(baseline.functions ?? {})) if (!seenFunctions.has(key)) tightenable.push({ kind: 'function', key, value: 0, was: baseline.functions[key], gone: true });
  for (const key of Object.keys(baseline.files ?? {})) if (!seenFiles.has(key)) tightenable.push({ kind: 'file', key, value: 0, was: baseline.files[key], gone: true });

  return { violations, tightenable, overBudget };
}

/**
 * The baseline after `--update`: what is still over the limit, at its current value. A function that got worse or is new stays
 * out unless `accept` says it is a decision (the check would fail on it, so the file never silently loosens).
 */
export function nextBaseline(measured, baseline, limits = DEFAULT_LIMITS, accept = false) {
  const next = { version: 1, limits, functions: {}, files: {} };
  for (const f of measured.functions) {
    if (f.cc <= limits.maxCc) continue;
    const key = functionKey(f);
    const allowed = baseline.functions?.[key];
    if (allowed !== undefined) next.functions[key] = Math.min(allowed, f.cc) === f.cc || accept ? f.cc : allowed;
    else if (accept) next.functions[key] = f.cc;
  }
  for (const f of measured.files) {
    if (f.lines <= limits.maxLines) continue;
    const allowed = baseline.files?.[f.file];
    if (allowed !== undefined) next.files[f.file] = Math.min(allowed, f.lines) === f.lines || accept ? f.lines : allowed;
    else if (accept) next.files[f.file] = f.lines;
  }
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return { ...next, functions: sorted(next.functions), files: sorted(next.files) };
}

function readBaseline(path) {
  if (!existsSync(path)) return { version: 1, functions: {}, files: {} };
  return JSON.parse(readFileSync(path, 'utf8'));
}

function main(argv) {
  const flag = (name, fallback) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  const has = (name) => argv.includes(`--${name}`);
  const limits = { maxCc: Number(flag('max-cc', DEFAULT_LIMITS.maxCc)), maxLines: Number(flag('max-lines', DEFAULT_LIMITS.maxLines)) };
  const root = flag('root', 'src/core');
  const baselinePath = join(process.cwd(), flag('baseline', 'scripts/complexity_baseline.json'));
  const baseline = readBaseline(baselinePath);

  const measured = measure(root);
  const result = compare(measured, baseline, limits);

  if (has('report')) {
    const worst = [...result.overBudget].sort((a, b) => b.value - a.value).slice(0, 40);
    for (const o of worst) console.log(`${String(o.value).padStart(5)}  ${o.kind === 'file' ? 'file    ' : 'function'}  ${o.key}${o.line ? `:${o.line}` : ''}`);
    console.log(`\n${result.overBudget.length} over budget (max complexity ${limits.maxCc}, max lines ${limits.maxLines}) across ${measured.functions.length} functions in ${measured.files.length} files.`);
    return 0;
  }

  if (has('update') || has('accept')) {
    const next = nextBaseline(measured, baseline, limits, has('accept'));
    writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    console.log(`Baseline written: ${Object.keys(next.functions).length} functions and ${Object.keys(next.files).length} files over budget.`);
    const refused = result.violations.filter((v) => !has('accept'));
    if (refused.length) {
      console.log(`\n${refused.length} change(s) NOT recorded because they make things worse (use --accept to decide otherwise):`);
      for (const v of refused) console.log(`  ${v.key}: ${v.value} (${v.why})`);
      return 1;
    }
    return 0;
  }

  if (result.violations.length) {
    console.error(`Complexity budget exceeded (max complexity ${limits.maxCc}, max lines ${limits.maxLines}):\n`);
    for (const v of result.violations) {
      console.error(`  ${v.kind === 'file' ? 'file    ' : 'function'}  ${v.key}${v.line ? `:${v.line}` : ''}  ->  ${v.value}  (${v.why})`);
    }
    console.error('\nSplit the code up. If this really is the right shape, record it on purpose with `pnpm complexity --accept` and say why in review.');
    return 1;
  }
  console.log(`Complexity budget ok: ${result.overBudget.length} old offender(s) held at their baseline, none new or worse.`);
  if (result.tightenable.length) console.log(`${result.tightenable.length} baseline entr${result.tightenable.length === 1 ? 'y has' : 'ies have'} improved: run \`pnpm complexity --update\` to lock the gain in.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}