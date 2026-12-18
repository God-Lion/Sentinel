/**
 * Circuit breakers for an agent that keeps trying the same thing. A small local model that cannot fix a type error
 * tends to rewrite `tsconfig.json` again and again, or to run the whole test suite after every edit; each round
 * costs tokens and minutes and changes nothing. These guards cut the loop short and say what to do instead.
 *
 * State is per run (the run scope), so concurrent initiatives never share a count; outside a scope (scripts, tests)
 * one process-wide state is used. A tool refused here returns the message to the agent, which reads it like any
 * other tool result.
 *
 * Settings (all optional; `off` or 0 disables a guard):
 *   PIPELINE_CONFIG_REWRITE_LIMIT   writes of one build/config file per run before further writes are refused (2)
 *   PIPELINE_VERIFY_FAIL_LIMIT      consecutive failing type-check/build runs before more are refused (3)
 *   PIPELINE_FULL_SUITE_LIMIT       whole-test-suite runs per run before only targeted runs are allowed (2)
 */
import * as path from 'path';
import { getRunScope, type RunScope } from './run_scope.js';

interface GuardState {
  configWrites: Map<string, number>;
  /** Consecutive failed type-check/build runs. */
  verifyFailures: number;
  fullSuiteRuns: number;
}

const newState = (): GuardState => ({ configWrites: new Map(), verifyFailures: 0, fullSuiteRuns: 0 });
const scoped = new WeakMap<RunScope, GuardState>();
let unscoped = newState();

function state(): GuardState {
  const scope = getRunScope();
  if (!scope) return unscoped;
  let s = scoped.get(scope);
  if (!s) scoped.set(scope, (s = newState()));
  return s;
}

/** Forgets the process-wide counts (a test seam; a run scope's counts end with the scope). */
export function resetRunGuards(): void {
  unscoped = newState();
}

function limit(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'off') return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

const ESCALATE = 'If the same error survives one careful change, stop and call escalate_to_frontier (or report the blocker) instead of trying more variations.';

// ----------------------------------------------------------------------------
// Build / config files are rewritten, not iterated on
// ----------------------------------------------------------------------------

const CONFIG_FILE = /(^|\/)(tsconfig[\w.-]*\.json|package\.json|(vite|vitest|jest|webpack|rollup|tsup|eslint)\.config\.\w+|\.eslintrc[\w.]*|\.babelrc[\w.]*)$/i;

export function isBuildConfigFile(filePath: string): boolean {
  return CONFIG_FILE.test(filePath.replace(/\\/g, '/'));
}

const TSCONFIG_FILE = /(^|\/)tsconfig[\w.-]*\.json$/i;

/** Strips JSONC comments and trailing commas so tsconfig.json can be parsed before touching disk. */
function stripJsonc(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Validates build config content before writing to disk so a malformed edit or TS5090 `paths` mistake
 * never corrupts `tsconfig.json` and starts a rewrite loop. Returns a refusal message or null when valid.
 */
export function validateConfigWrite(filePath: string, content: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  if (!TSCONFIG_FILE.test(normalized)) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(stripJsonc(content));
  } catch (err) {
    return `Write refused: '${filePath}' is not valid JSON/JSONC (${(err as Error).message}). Fix the syntax before writing, or fix the source file instead of editing ${filePath}.`;
  }
  const compilerOptions = parsed?.compilerOptions;
  if (compilerOptions && typeof compilerOptions === 'object' && compilerOptions.paths && !compilerOptions.baseUrl) {
    for (const [alias, targets] of Object.entries(compilerOptions.paths)) {
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        if (typeof target === 'string' && !/^(\.\/|\.\.\/|\/)/.test(target)) {
          return (
            `Write refused: '${filePath}' would trigger TS5090 — path mapping '${alias}' -> '${target}' is non-relative without 'baseUrl'. ` +
            `Prefix path targets with './' (or set 'baseUrl'), or fix the import in the source file instead of editing ${filePath}.`
          );
        }
      }
    }
  }
  return null;
}

/**
 * Called before a file is written. Returns a refusal when this build/config file has already been written as often as
 * allowed in this run, else null (and counts the write).
 */
export function checkConfigRewrite(filePath: string): string | null {
  const max = limit('PIPELINE_CONFIG_REWRITE_LIMIT', 2);
  if (max === 0 || !isBuildConfigFile(filePath)) return null;
  const key = path.posix.normalize(filePath.replace(/\\/g, '/')).replace(/^\.\//, '').toLowerCase();
  const writes = state().configWrites;
  const count = writes.get(key) ?? 0;
  if (count >= max) {
    return (
      `Write refused: '${filePath}' has already been written ${count} times in this run and the problem is still there, so another rewrite will not fix it. ` +
      `Read the compiler's first error message and change the source file it names, not the configuration. ${ESCALATE}`
    );
  }
  writes.set(key, count + 1);
  return null;
}

// ----------------------------------------------------------------------------
// Verification: failing type-checks and the whole suite
// ----------------------------------------------------------------------------

const splitSegments = (command: string): string[] =>
  command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);

/** A type-check or build (not a test run, not a search that mentions the word): what a configuration loop keeps failing. */
export function isTypecheckOrBuild(command: string): boolean {
  return splitSegments(command).some(
    (segment) =>
      /^((npx|pnpm\s+exec|pnpm\s+dlx|yarn)\s+)?(tsc|vue-tsc)(\s|$)/i.test(segment) ||
      /^(npm|pnpm|yarn)\s+(run\s+)?(typecheck|type-check|build)(\s|$)/i.test(segment)
  );
}

const TEST_FLAG_TARGETS = /^(-t|--(testPathPattern|testNamePattern|grep|filter|related|changed|shard|run|test-name-pattern|test-pattern)(=.*)?)$/i;

/**
 * Whether a `<pm> test` / `<pm> run test` command runs the whole suite: no file, pattern or filter after the script name.
 * Flags like `--bail` do not narrow it down.
 */
export function isFullSuiteCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const [pm, sub, ...rest] = tokens;
  if (!pm || !/^(npm|pnpm|yarn)$/i.test(pm)) return false;
  let args: string[];
  if (sub === 'test' || sub === 't') args = rest;
  else if (sub === 'run' && rest[0] === 'test') args = rest.slice(1);
  else return false;
  return !args.some((a) => (a !== '--' && !a.startsWith('-')) || TEST_FLAG_TARGETS.test(a));
}

/** Matches a full-suite invocation inside a bash command line (`npm test`, `pnpm run test && ...`, bare `vitest run`). */
export function bashRunsFullSuite(command: string): boolean {
  return splitSegments(command).some((segment) => isFullSuiteCommand(segment) || /^(npx\s+|pnpm\s+(exec\s+)?)?(vitest|jest)(\s+run)?(\s+(--?[\w-]+(=\S+)?))*$/i.test(segment));
}

export interface VerificationGate {
  refusal: string | null;
  /** Call with the outcome of the run when it went ahead. */
  record(status: 'SUCCESS' | 'FAILED'): string | null;
}

/**
 * Called before a build/test command runs. `refusal` is set when the command must not run; `record` is called with
 * the outcome and may return a hint to append to the result.
 */
export function gateVerification(command: string): VerificationGate {
  const s = state();
  const failLimit = limit('PIPELINE_VERIFY_FAIL_LIMIT', 3);
  const suiteLimit = limit('PIPELINE_FULL_SUITE_LIMIT', 2);
  const typecheck = isTypecheckOrBuild(command);
  const fullSuite = bashRunsFullSuite(command);

  if (typecheck && failLimit > 0 && s.verifyFailures >= failLimit) {
    return {
      refusal:
        `Run refused: the type-check/build has failed ${s.verifyFailures} times in a row. Running it again without a real change to the code only repeats the failure. ` +
        `Fix the source file the first error points to, or ${ESCALATE.charAt(0).toLowerCase()}${ESCALATE.slice(1)}`,
      record: () => null,
    };
  }
  if (fullSuite && suiteLimit > 0 && s.fullSuiteRuns >= suiteLimit) {
    return {
      refusal:
        `Run refused: the whole test suite has already run ${s.fullSuiteRuns} times in this run and takes a minute or more each time. ` +
        'Run only the test file you changed, for example "pnpm test -- test/<name>.test.ts" or "pnpm exec vitest run test/<name>.test.ts".',
      record: () => null,
    };
  }

  if (fullSuite) s.fullSuiteRuns += 1;
  return {
    refusal: null,
    record(status) {
      if (!typecheck) return null;
      if (status === 'SUCCESS') {
        s.verifyFailures = 0;
        return null;
      }
      s.verifyFailures += 1;
      return s.verifyFailures >= 2
        ? `The type-check/build has now failed ${s.verifyFailures} times in a row. Do not rewrite configuration files; read the first error and change exactly one thing. ${ESCALATE}`
        : null;
    },
  };
}
