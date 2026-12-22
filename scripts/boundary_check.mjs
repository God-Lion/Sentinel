#!/usr/bin/env node
/**
 * Architectural DAG Boundary Gate for the Microkernel + Lego Brick architecture.
 *
 * Enforces one-way layer boundaries across `src/` using `@babel/parser`:
 *   - `kernel` core (`src/core/kernel/*.ts`, excluding `bricks/`): may not import higher layers (`channels`, `board`, `server`, `ui`, `voice`, `app`, `acp`, `storage`, `workers`, `memory`)
 *   - `storage` & `workers` & `acp`: may not import `channels`, `server`, `ui`, `app`, `board`
 *   - `ui` (`src/ui/**`): value imports from `src/core/` or `src/server/` are forbidden (`import type` only)
 *   - `security` (new zero-trust modules `dpop.ts`, `capabilities.ts`, `egress_proxy.ts`): may not import `channels`, `server`, `ui`, `app`, `board`
 *
 *   node scripts/boundary_check.mjs              check (CI gate; exit 1 on any new violation)
 *   node scripts/boundary_check.mjs --update     record current legacy violations into scripts/boundary_baseline.json
 *   node scripts/boundary_check.mjs --report     print all violations
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';

const BASELINE_FILE = 'scripts/boundary_baseline.json';

const FORBIDDEN_HIGHER_FOR_KERNEL = new Set([
  'channels',
  'board',
  'server',
  'ui',
  'voice',
  'app',
  'acp',
  'storage',
  'workers',
  'memory',
  'tools',
]);

const FORBIDDEN_HIGHER_FOR_FOUNDATION = new Set([
  'channels',
  'server',
  'ui',
  'app',
  'board',
  'voice',
]);

export function collectSourceFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function toPosix(p) {
  return p.split(sep).join('/');
}

function resolveRelativeTarget(fromFileRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const dir = dirname(fromFileRel);
  const joined = toPosix(join(dir, specifier)).replace(/\.js$/, '.ts');
  return joined;
}

function extractImportsFromAst(ast) {
  const imports = [];
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration' && node.source?.value) {
      const isTypeOnly =
        node.importKind === 'type' ||
        (node.specifiers.length > 0 && node.specifiers.every((s) => s.importKind === 'type'));
      imports.push({ specifier: node.source.value, isTypeOnly, line: node.loc?.start.line ?? 0 });
    } else if (
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      node.source?.value
    ) {
      const isTypeOnly = node.exportKind === 'type';
      imports.push({ specifier: node.source.value, isTypeOnly, line: node.loc?.start.line ?? 0 });
    }
  }
  return imports;
}

function checkRule(fromRel, toRel, isTypeOnly) {
  if (!toRel) return null;

  // Rule 1: UI may never value-import from src/core or src/server
  if (fromRel.startsWith('src/ui/') && !isTypeOnly && (toRel.startsWith('src/core/') || toRel.startsWith('src/server/'))) {
    return 'ui-no-core-value-import';
  }

  // Rule 2: Kernel core (excluding bricks/) may never import higher layers
  if (fromRel.startsWith('src/core/kernel/') && !fromRel.startsWith('src/core/kernel/bricks/')) {
    const m = toRel.match(/^src\/(?:core\/([^/]+)|([^/]+))\//);
    const targetDomain = m?.[1] ?? m?.[2];
    if (targetDomain && FORBIDDEN_HIGHER_FOR_KERNEL.has(targetDomain)) {
      return `kernel-no-higher-layer:${targetDomain}`;
    }
  }

  // Rule 3: Foundation layers (storage, workers, acp, zero-trust security modules) may not import surfaces
  const isFoundation =
    fromRel.startsWith('src/core/storage/') ||
    fromRel.startsWith('src/core/workers/') ||
    fromRel.startsWith('src/core/acp/') ||
    /^src\/core\/security\/(?:dpop|capabilities|egress_proxy)\.ts$/.test(fromRel);

  if (isFoundation && !isTypeOnly) {
    const m = toRel.match(/^src\/(?:core\/([^/]+)|([^/]+))\//);
    const targetDomain = m?.[1] ?? m?.[2];
    if (targetDomain && FORBIDDEN_HIGHER_FOR_FOUNDATION.has(targetDomain)) {
      return `foundation-no-surface:${targetDomain}`;
    }
  }

  // Rule 4: Plugins, plugin-sdk, and external connectors may never import src/core/* directly
  if (
    (fromRel.startsWith('packages/plugin-sdk/') || fromRel.startsWith('plugins/') || fromRel.startsWith('connectors/')) &&
    toRel.startsWith('src/core/')
  ) {
    return fromRel.startsWith('connectors/') ? 'connector-no-core-import' : 'plugin-no-core-import';
  }

  return null;
}

const RAW_FETCH_GUARDED_PREFIXES = [
  'src/core/channels/adapters/',
  'src/core/skills/',
  'src/core/models/',
  'src/core/daemon/',
  'src/core/kernel/bricks/',
];

const GLOBAL_FETCH_RECEIVERS = new Set(['globalThis', 'window', 'self']);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'tokens' || key === 'comments') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, visit);
    } else if (child && typeof child.type === 'string') {
      walkAst(child, visit);
    }
  }
}

export function findDirectFetchCalls(codeOrAst) {
  const ast =
    typeof codeOrAst === 'string'
      ? parse(codeOrAst, { sourceType: 'module', plugins: ['typescript', 'jsx', 'decorators-legacy'] })
      : codeOrAst;
  const hits = [];
  walkAst(ast.program ?? ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (callee?.type === 'Identifier' && callee.name === 'fetch') {
      hits.push(node.loc?.start.line ?? 0);
      return;
    }
    if (
      callee?.type === 'MemberExpression' &&
      !callee.computed &&
      callee.object?.type === 'Identifier' &&
      GLOBAL_FETCH_RECEIVERS.has(callee.object.name) &&
      callee.property?.type === 'Identifier' &&
      callee.property.name === 'fetch'
    ) {
      hits.push(node.loc?.start.line ?? 0);
    }
  });
  return hits;
}

export function scanBoundaries(cwd = process.cwd()) {
  const scanRoots = [
    resolve(cwd, 'src'),
    resolve(cwd, 'packages/plugin-sdk'),
    resolve(cwd, 'plugins'),
    resolve(cwd, 'connectors'),
  ];
  const violations = [];
  for (const root of scanRoots) {
    for (const fullPath of collectSourceFiles(root)) {
      const rel = toPosix(relative(cwd, fullPath));
      const code = readFileSync(fullPath, 'utf8');
      let ast;
      try {
        ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx', 'decorators-legacy'] });
      } catch {
        continue;
      }
      if (RAW_FETCH_GUARDED_PREFIXES.some((p) => rel.startsWith(p))) {
        for (const line of findDirectFetchCalls(ast)) {
          violations.push({
            key: `${rel} -> globalThis.fetch [no-raw-fetch-in-brick]`,
            from: rel,
            to: 'globalThis.fetch',
            rule: 'no-raw-fetch-in-brick',
            line,
          });
        }
      }
      const imports = extractImportsFromAst(ast);
      for (const imp of imports) {
        const targetRel = resolveRelativeTarget(rel, imp.specifier);
        const rule = checkRule(rel, targetRel, imp.isTypeOnly);
        if (rule) {
          violations.push({
            key: `${rel} -> ${targetRel} [${rule}]`,
            from: rel,
            to: targetRel,
            rule,
            line: imp.line,
          });
        }
      }
    }
  }
  return violations.sort((a, b) => a.key.localeCompare(b.key));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const cwd = process.cwd();
  const baselinePath = resolve(cwd, BASELINE_FILE);
  const violations = scanBoundaries(cwd);

  if (args.has('--report')) {
    console.log(`Boundary scan: ${violations.length} violation(s).`);
    for (const v of violations) console.log(`  ${v.from}:${v.line} -> ${v.to} (${v.rule})`);
    return;
  }

  if (args.has('--update')) {
    const data = { violations: violations.map((v) => v.key) };
    writeFileSync(baselinePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log(`Boundary baseline updated: ${violations.length} entry(ies) recorded.`);
    return;
  }

  const baseline = existsSync(baselinePath)
    ? new Set(JSON.parse(readFileSync(baselinePath, 'utf8')).violations ?? [])
    : new Set();

  const newViolations = violations.filter((v) => !baseline.has(v.key));
  if (newViolations.length > 0) {
    console.error(`Boundary check failed: ${newViolations.length} new architectural violation(s):`);
    for (const v of newViolations) {
      console.error(`  ${v.from}:${v.line} -> ${v.to} (${v.rule})`);
    }
    process.exit(1);
  }
  console.log(`Boundary check ok: 0 new violations (${violations.length} baselined).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
