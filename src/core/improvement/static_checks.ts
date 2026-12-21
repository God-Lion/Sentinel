/**
 * Shared static safety checks for Level 3/4 self-improvement proposals (tools, routes, engine upgrades).
 *
 * These checks are a lint, not a sandbox: they refuse dangerous APIs, dynamic code execution,
 * raw process/filesystem/network access, and language escape hatches before a human or gate reviews the patch.
 */

export interface ForbiddenPattern {
  test: RegExp;
  reason: string;
}

/** Phrases that must not appear in proposed source or test code. */
export const FORBIDDEN_PROPOSAL_PATTERNS: ReadonlyArray<ForbiddenPattern> = [
  { test: /\bchild_process\b|\bspawn\s*\(|\bexecFile?\s*\(|\bexecSync\s*\(/, reason: 'starts processes' },
  {
    test: /\bfrom\s+['"](?:node:)?(?:fs|fs\/promises|net|http|https|http2|dgram|dns|tls|worker_threads|vm|cluster|os)['"]/,
    reason: 'imports a module that reaches the file system, the network or the machine',
  },
  { test: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/, reason: 'makes network requests' },
  { test: /\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bsetTimeout\s*\(\s*['"`]/, reason: 'runs dynamic code' },
  { test: /\bprocess\s*\.|\bglobalThis\b|\bglobal\s*\./, reason: 'reads the environment or the global scope' },
  { test: /\brequire\s*\(|\bimport\s*\(/, reason: 'loads modules dynamically' },
  {
    test: /\.\s*constructor\s*\(|__proto__|\bReflect\s*\.\s*(?:construct|apply)\b/,
    reason: "reaches for the language's escape hatches",
  },
];

/** Node built-in modules that must never be imported by generated proposals. */
export const FORBIDDEN_IMPORT_MODULES = new Set([
  'child_process',
  'node:child_process',
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
  'tls',
  'node:tls',
  'worker_threads',
  'node:worker_threads',
  'vm',
  'node:vm',
  'cluster',
  'node:cluster',
  'os',
  'node:os',
  'inspector',
  'node:inspector',
  'v8',
  'node:v8',
]);

/** Module specifiers a file imports (static, dynamic and required). */
export function importsOf(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) {
    found.add(match[1]);
  }
  return [...found];
}

/** Collects human-readable errors for any forbidden patterns or forbidden module imports in `text`. */
export function checkProposalSafety(text: string, label: string): string[] {
  const errors: string[] = [];
  for (const rule of FORBIDDEN_PROPOSAL_PATTERNS) {
    if (rule.test.test(text)) {
      errors.push(`the ${label} ${rule.reason}`);
    }
  }
  for (const spec of importsOf(text)) {
    if (FORBIDDEN_IMPORT_MODULES.has(spec)) {
      const msg = `the ${label} imports forbidden module "${spec}"`;
      if (!errors.includes(msg)) errors.push(msg);
    }
  }
  return errors;
}
