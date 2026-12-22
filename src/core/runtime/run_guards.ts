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
import { createHash } from 'node:crypto';
import * as path from 'path';
import { getRunScope, type RunScope } from './run_scope.js';
import { WorkingSetLedger } from './working_set_ledger.js';
import {
  formatValidationBreakerWarning,
  formatValidationFailurePrompt,
  type CachedReadDigest,
  type CachedToolOutcome,
  type ReadCursor,
  type ToolLoopEntry,
  type ValidationFailureBreakerResult,
} from './run_guards_types.js';
export type { CachedReadDigest, CachedToolOutcome, ToolLoopEntry, ValidationFailureBreakerResult } from './run_guards_types.js';

interface GuardState {
  configWrites: Map<string, number>;
  /** Consecutive failed type-check/build runs. */
  verifyFailures: number;
  fullSuiteRuns: number;
  /** Normalized bash command -> execution count in this run. */
  commandCounts: Map<string, number>;
  /** `${normalizedPath}::${offset}` -> read count since last write. */
  readCounts: Map<string, number>;
  /** `${normalizedPath}::${offset}` -> compact digest of last read so duplicate reads return a digest + diff pointer instead of re-sending 60KB. */
  readDigests: Map<string, CachedReadDigest>;
  /** Normalized file path -> last truncated read cursor so duplicate-read refusals point to the exact next offset. */
  readCursors: Map<string, ReadCursor>;
  /** Normalized directory path -> list count since last write in that directory. */
  dirListCounts: Map<string, number>;
  /** Broad recursive/discovery shell calls (`ls -R`, `find .`, `grep -r`) in this run. */
  explorationCalls: number;
  /** Policy-denied write attempts per normalized path. */
  deniedWrites: Map<string, number>;
  /** Schema/argument validation failures per tool name in this run. */
  validationFailures: Map<string, number>;
  /** Consecutive schema/argument validation failures across tools in this run. */
  consecutiveValidationFailures: number;
  /** Consecutive tool refusals (exploration limit, duplicate read, repeated command) in this run. */
  consecutiveRefusals: number;
  /** Deduplication set for refusal keys already explained in full during this run. */
  seenRefusalKeys: Set<string>;
  /** Exact last refusal reason recorded in this run (fed into next attempt scratchpad). */
  lastRefusal?: string;
  /** Sliding window of `(toolName, argsHash, outputHash)` for semantic loop detection across all tools. */
  toolLoopWindow: ToolLoopEntry[];
  /** Bounded cache of recent `(toolName, argsHash)` outputs so duplicate calls can return cached data instead of blind refusal. */
  toolResultCache: Map<string, CachedToolOutcome>;
  /** Per-file SHA-256 content hashes written during this run, used for semantic typecheck hash-gating. */
  fileWriteHashes: Map<string, string>;
  /** Hash of `fileWriteHashes` at the time of the most recent failed typecheck/build. */
  lastFailedTypecheckHash?: string;
  /** SHA-256 short digest of the most recent failed typecheck/build output for no-op retry detection. */
  lastFailedTypecheckErrorHash?: string;
  /** Per-run ephemeral working-set ledger (read ranges, failed commands, typecheck error hash, worktree). */
  workingSet: WorkingSetLedger;
}

const newState = (): GuardState => ({
  configWrites: new Map(),
  verifyFailures: 0,
  fullSuiteRuns: 0,
  commandCounts: new Map(),
  readCounts: new Map(),
  readDigests: new Map(),
  readCursors: new Map(),
  dirListCounts: new Map(),
  explorationCalls: 0,
  deniedWrites: new Map(),
  validationFailures: new Map(),
  consecutiveValidationFailures: 0,
  consecutiveRefusals: 0,
  seenRefusalKeys: new Set(),
  lastRefusal: undefined,
  toolLoopWindow: [],
  toolResultCache: new Map(),
  fileWriteHashes: new Map(),
  lastFailedTypecheckHash: undefined,
  lastFailedTypecheckErrorHash: undefined,
  workingSet: new WorkingSetLedger(),
});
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

/** Returns the current run scope's ephemeral working-set ledger (read ranges, failed commands, typecheck error hash, worktree). */
export function getWorkingSetLedger(): WorkingSetLedger {
  return state().workingSet;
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
  /** Call with the outcome of the run when it went ahead. Pass `errorOutput` on failure to fingerprint repeated errors. */
  record(status: 'SUCCESS' | 'FAILED', errorOutput?: string): string | null;
}

export interface VerificationGateOptions {
  /** Explicit workspace content hash (overrides tracked `fileWriteHashes` digest). */
  workspaceHash?: string;
  /**
   * When true (default for live tool execution unless `PIPELINE_VERIFY_HASH_GATE=off`),
   * refuses a repeated typecheck/build if no guarded file hash changed since the last failure.
   */
  requireFileChange?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Records a workspace file write's content hash so hash-gated typecheck retries detect real progress. */
export function recordWorkspaceFileWrite(filePath: string, content: string): string {
  const s = state();
  const key = normalizeGuardPath(filePath);
  const contentHash = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
  s.fileWriteHashes.set(key, contentHash);
  s.workingSet.recordFileWrite(filePath, content);
  return getWorkspaceMutationHash();
}

/**
 * Records an external workspace mutation (e.g., `run_bash` file edits, patch helpers, or worktree resets)
 * so hash-gated typecheck retries recognize legitimate edits made outside `write_workspace_file`.
 */
export function recordWorkspaceMutation(changedFiles: ReadonlyArray<string>, seed?: string): string {
  const s = state();
  const stamp = seed ?? `${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  if (changedFiles.length === 0) {
    s.fileWriteHashes.set('__external_mutation__', createHash('sha256').update(stamp, 'utf8').digest('hex').slice(0, 16));
    return getWorkspaceMutationHash();
  }
  for (const f of changedFiles) {
    const key = normalizeGuardPath(f);
    s.fileWriteHashes.set(key, createHash('sha256').update(`${key}:${stamp}`, 'utf8').digest('hex').slice(0, 16));
  }
  return getWorkspaceMutationHash();
}

/** Deterministic 16-hex digest of all guarded workspace file writes recorded in this run. */
export function getWorkspaceMutationHash(): string {
  const entries = [...state().fileWriteHashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return 'initial';
  const h = createHash('sha256');
  for (const [file, digest] of entries) {
    h.update(`${file}=${digest}\n`);
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * Called before a build/test command runs. `refusal` is set when the command must not run; `record` is called with
 * the outcome and may return a hint to append to the result.
 */
export function gateVerification(command: string, options: VerificationGateOptions = {}): VerificationGate {
  const s = state();
  const env = options.env ?? process.env;
  const failLimit = limit('PIPELINE_VERIFY_FAIL_LIMIT', 3, env);
  const suiteLimit = limit('PIPELINE_FULL_SUITE_LIMIT', 2, env);
  const hashGateEnabled = !/^(off|0|false|no)$/i.test(env.PIPELINE_VERIFY_HASH_GATE?.trim() ?? '');
  const typecheck = isTypecheckOrBuild(command);
  const fullSuite = bashRunsFullSuite(command);
  const currentHash = options.workspaceHash ?? getWorkspaceMutationHash();
  const enforceHashGate = hashGateEnabled && (options.requireFileChange === true || options.workspaceHash !== undefined);

  if (typecheck && enforceHashGate && s.lastFailedTypecheckHash !== undefined && s.lastFailedTypecheckHash === currentHash) {
    return {
      refusal: recordRefusal(
        `Run refused (hash-gated): no guarded workspace file changed since the last failing type-check/build (state hash ${currentHash}). ` +
          `Edit the source file referenced by the compiler error before re-running '${command.slice(0, 80)}'.`,
        env,
        `verify-hash:${currentHash}`
      ),
      record: () => null,
    };
  }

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
    record(status, errorOutput) {
      if (!typecheck) return null;
      if (status === 'SUCCESS') {
        s.verifyFailures = 0;
        s.lastFailedTypecheckHash = undefined;
        s.lastFailedTypecheckErrorHash = undefined;
        s.workingSet.recordTypecheckOutcome(true);
        return null;
      }
      s.verifyFailures += 1;
      const errorHash = errorOutput?.trim()
        ? createHash('sha256').update(errorOutput.trim().slice(-2000), 'utf8').digest('hex').slice(0, 16)
        : undefined;
      const sameError = errorHash !== undefined && s.lastFailedTypecheckErrorHash === errorHash;
      s.lastFailedTypecheckHash = currentHash;
      if (errorHash !== undefined) s.lastFailedTypecheckErrorHash = errorHash;
      s.workingSet.recordTypecheckOutcome(false, errorOutput ?? '');
      if (sameError) {
        return (
          `Identical verification failure repeated (errorHash=${errorHash}, attempt=${s.verifyFailures}). ` +
          `Your last change did not alter the compiler error — stop retrying the same edit. ${ESCALATE}`
        );
      }
      return s.verifyFailures >= 2
        ? `The type-check/build has now failed ${s.verifyFailures} times in a row. Do not rewrite configuration files; read the first error and change exactly one thing. ${ESCALATE}`
        : null;
    },
  };
}

// ----------------------------------------------------------------------------
// Tool-loop deduplication & exploration caps
// ----------------------------------------------------------------------------

const BROAD_EXPLORE_REGEX =
  /(?:^|[;&|]\s*)(?:ls\s+[^\n]*-[a-zA-Z]*R|find\s+(?:\.|\S+)\b|(?:grep|rg)\s+[^\n]*-[a-zA-Z]*[rR]|tree\b)/;

function recordRefusal(baseReason: string, env: NodeJS.ProcessEnv = process.env, dedupeKey?: string): string {
  const s = state();
  s.consecutiveRefusals += 1;
  const alreadySeen = dedupeKey ? s.seenRefusalKeys.has(dedupeKey) : false;
  if (dedupeKey) s.seenRefusalKeys.add(dedupeKey);
  const compactReason = alreadySeen ? `[Repeated refusal] ${baseReason}` : baseReason;
  const breakerLimit = limit('PIPELINE_REFUSAL_CIRCUIT_LIMIT', 2, env);
  const finalMsg =
    breakerLimit > 0 && s.consecutiveRefusals >= breakerLimit
      ? `REFUSAL CIRCUIT BREAKER (${s.consecutiveRefusals} consecutive tool refusals): ${compactReason} ` +
        `STOP retrying tool variations immediately. Summarize your current findings from context, apply your concrete edit, or call escalate_to_frontier / report the blocker.`
      : compactReason;
  s.lastRefusal = finalMsg;
  return finalMsg;
}

/** Returns the exact last tool refusal reason recorded in the current run scope, if any. */
export function getLastRefusal(): string | undefined {
  return state().lastRefusal;
}

/** Records the next byte/line cursor after a truncated `read_workspace_file` call. */
export function recordFileReadCursor(
  filePath: string,
  nextOffset: number,
  totalBytes: number,
  endLine?: number,
  totalLines?: number
): void {
  const normalized = normalizeGuardPath(filePath);
  state().readCursors.set(normalized, { nextOffset, totalBytes, endLine, totalLines });
}

/**
 * Caps identical repeated `run_bash` commands and excessive broad `ls -R` / `find` / `grep -r`
 * loops within a single run. Returns a refusal message or null when allowed.
 */
export function gateBashCommand(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const s = state();
  const normalized = command.trim().replace(/\s+/g, ' ');
  const repeatMax = limit('PIPELINE_BASH_REPEAT_LIMIT', 2, env);
  if (repeatMax > 0) {
    const count = s.commandCounts.get(normalized) ?? 0;
    if (count >= repeatMax) {
      return recordRefusal(
        `Command refused: you already ran "${normalized.slice(0, 120)}" ${count} times in this run. ` +
          `Use the earlier output instead of repeating the same command, or try a targeted read/edit.`,
        env
      );
    }
    s.commandCounts.set(normalized, count + 1);
  }

  const exploreMax = limit('PIPELINE_EXPLORE_LIMIT', 8, env);
  if (exploreMax > 0 && BROAD_EXPLORE_REGEX.test(normalized)) {
    if (s.explorationCalls >= exploreMax) {
      return recordRefusal(
        `Command refused: broad directory/search exploration limit (${exploreMax}) reached for this run. ` +
          `Use read_workspace_file / list_workspace_directory on specific paths, or report the missing file as a blocker.`,
        env
      );
    }
    s.explorationCalls += 1;
  }

  s.consecutiveRefusals = 0;
  return null;
}

const normalizeGuardPath = (filePath: string): string =>
  path.posix.normalize(filePath.replace(/\\/g, '/')).replace(/^\.\//, '').toLowerCase();

export interface FileReadPivot {
  filePath: string;
  requestedOffset: number;
  alreadyReadRanges: Array<{ startOffset: number; endOffset: number; contentHash: string }>;
  nextOffset?: number;
  totalBytes?: number;
  endLine?: number;
  totalLines?: number;
  suggestedTool: 'read_workspace_file' | 'write_workspace_file';
  suggestedNextAction: string;
}

/**
 * Builds a structured pivot payload for a refused duplicate file read so smaller models
 * receive exact already-read byte ranges and the next offset or edit action instead of prose alone.
 */
export function buildFileReadPivot(filePath: string, requestedOffset = 0): FileReadPivot {
  const s = state();
  const normalized = normalizeGuardPath(filePath);
  const cursor = s.readCursors.get(normalized);
  const snapshot = s.workingSet.snapshot();
  const matching = snapshot.readFiles.find((f) => normalizeGuardPath(f.path) === normalized);
  const alreadyReadRanges = matching ? matching.ranges.map((r) => ({ ...r })) : [];

  if (cursor && cursor.nextOffset > requestedOffset) {
    const lineHint = cursor.endLine && cursor.totalLines ? `, after line ${cursor.endLine} of ${cursor.totalLines}` : '';
    return {
      filePath,
      requestedOffset,
      alreadyReadRanges,
      nextOffset: cursor.nextOffset,
      totalBytes: cursor.totalBytes,
      ...(cursor.endLine !== undefined && { endLine: cursor.endLine }),
      ...(cursor.totalLines !== undefined && { totalLines: cursor.totalLines }),
      suggestedTool: 'read_workspace_file',
      suggestedNextAction: `Pass offset=${cursor.nextOffset} (bytes ${cursor.nextOffset}/${cursor.totalBytes}${lineHint}) to read_workspace_file instead of re-reading offset ${requestedOffset}.`,
    };
  }
  return {
    filePath,
    requestedOffset,
    alreadyReadRanges,
    ...(cursor ? { totalBytes: cursor.totalBytes } : {}),
    suggestedTool: 'write_workspace_file',
    suggestedNextAction: `Content for "${filePath}" is already in context. Proceed directly to editing with write_workspace_file (or a targeted patch) instead of re-reading.`,
  };
}

/**
 * Refuses identical `(filePath, offset)` reads repeated more than `PIPELINE_FILE_READ_REPEAT_LIMIT`
 * (default 2) times without an intervening write to that file.
 */
export function gateFileRead(filePath: string, offset = 0, env: NodeJS.ProcessEnv = process.env): string | null {
  const max = limit('PIPELINE_FILE_READ_REPEAT_LIMIT', 2, env);
  if (max === 0) return null;
  const s = state();
  const normalized = normalizeGuardPath(filePath);
  const key = `${normalized}::${Math.max(0, Math.floor(offset))}`;
  const count = s.readCounts.get(key) ?? 0;
  if (count >= max) {
    const pivot = buildFileReadPivot(filePath, offset);
    const rangesSummary =
      pivot.alreadyReadRanges.length > 0
        ? ` Already-read byte ranges: ${pivot.alreadyReadRanges.map((r) => `${r.startOffset}..${r.endOffset}`).join(', ')}.`
        : '';
    return recordRefusal(
      `Read refused: '${filePath}' at offset ${offset} was already read ${count} times in this run with no intervening edits.${rangesSummary} ${pivot.suggestedNextAction}`,
      env,
      `read:${key}`
    );
  }
  s.readCounts.set(key, count + 1);
  s.consecutiveRefusals = 0;
  return null;
}

/**
 * Refuses identical directory listings repeated more than `PIPELINE_DIR_LIST_REPEAT_LIMIT`
 * (default 2) times without an intervening write in that directory.
 */
export function gateDirList(dirPath: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const max = limit('PIPELINE_DIR_LIST_REPEAT_LIMIT', 2, env);
  if (max === 0) return null;
  const s = state();
  const key = normalizeGuardPath(dirPath || '.');
  const count = s.dirListCounts.get(key) ?? 0;
  if (count >= max) {
    return recordRefusal(
      `Directory list refused: '${dirPath}' was already listed ${count} times in this run with no intervening file changes. ` +
        `Use the directory listing already in context or read a specific file directly.`,
      env
    );
  }
  s.dirListCounts.set(key, count + 1);
  s.consecutiveRefusals = 0;
  return null;
}

/** Records a compact cached digest for `(filePath, offset)` so a 2nd identical read steers the model with a digest + diff pointer. */
export function recordFileReadDigest(
  filePath: string,
  offset: number,
  content: string,
  meta: {
    startOffset: number;
    endOffset: number;
    totalBytes: number;
    startLine?: number;
    endLine?: number;
    totalLines?: number;
  }
): CachedReadDigest {
  const normalized = normalizeGuardPath(filePath);
  const key = `${normalized}::${Math.max(0, Math.floor(offset))}`;
  const contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
  const headPreview = content.slice(0, 240);
  const tailPreview = content.length > 400 ? content.slice(-160) : '';
  const digest: CachedReadDigest = {
    filePath,
    offset: Math.max(0, Math.floor(offset)),
    contentHash,
    startOffset: meta.startOffset,
    endOffset: meta.endOffset,
    totalBytes: meta.totalBytes,
    ...(meta.startLine !== undefined && { startLine: meta.startLine }),
    ...(meta.endLine !== undefined && { endLine: meta.endLine }),
    ...(meta.totalLines !== undefined && { totalLines: meta.totalLines }),
    headPreview,
    tailPreview,
    recordedAt: Date.now(),
  };
  state().readDigests.set(key, digest);
  return digest;
}

/** Returns the cached read digest for `(filePath, offset)` if the file has not been modified since that read. */
export function getCachedReadDigest(filePath: string, offset = 0): CachedReadDigest | undefined {
  const normalized = normalizeGuardPath(filePath);
  const key = `${normalized}::${Math.max(0, Math.floor(offset))}`;
  return state().readDigests.get(key);
}

/** Clears cached read counts for a file (and its parent directory listing count) after it is written. */
export function invalidateFileRead(filePath: string): void {
  const normalized = normalizeGuardPath(filePath);
  const prefix = `${normalized}::`;
  const s = state();
  s.consecutiveRefusals = 0;
  s.readCursors.delete(normalized);
  const reads = s.readCounts;
  for (const key of reads.keys()) {
    if (key.startsWith(prefix)) reads.delete(key);
  }
  for (const key of s.readDigests.keys()) {
    if (key.startsWith(prefix)) s.readDigests.delete(key);
  }
  for (const key of s.seenRefusalKeys) {
    if (key.startsWith(`read:${prefix}`)) s.seenRefusalKeys.delete(key);
  }
  const parentDir = path.posix.dirname(normalized);
  s.dirListCounts.delete(parentDir);
  s.dirListCounts.delete('.');
  s.toolLoopWindow.length = 0;
  s.toolResultCache.clear();
}

// ----------------------------------------------------------------------------
// Semantic tool loop-hash breaker (toolName + normalized argsHash + outputHash)
// ----------------------------------------------------------------------------

const MUTATING_TOOL_RE = /(?:write|edit|patch|create|delete|remove|commit|apply|save|update|insert|upsert|mutate)/i;
const NON_CACHEABLE_TOOL_RE = /(?:write|edit|patch|create|delete|remove|commit|apply|save|update|insert|upsert|mutate|bash|shell|exec|command|spawn|rollback|reset|revert|run_)/i;
const READ_ONLY_TOOL_RE = /^(?:read|list|search|grep|find|get|inspect|query|fetch|stat|status|diff|log|show)_/i;

/**
 * Only strictly read-only tools may replay cached outcomes from the loop-breaker cache.
 * Mutating, command-execution, and verification tools always receive an explicit refusal on repeat.
 */
export function isReadOnlyCacheableTool(toolName: string): boolean {
  if (!toolName || NON_CACHEABLE_TOOL_RE.test(toolName)) return false;
  return READ_ONLY_TOOL_RE.test(toolName);
}

function canonicalizeForHash(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return value.trim().replace(/\s+/g, ' ').slice(0, 4000);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => canonicalizeForHash(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (key === 'durationMs' || key === 'ms' || key === 'timestamp' || key === 'at') continue;
    out[key] = canonicalizeForHash((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

/** Deterministic 16-hex SHA-256 digest of a canonicalized tool argument or output value. */
export function hashToolPayload(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(canonicalizeForHash(value)) ?? '';
  } catch {
    serialized = String(value ?? '');
  }
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
}

/** Returns the most recently cached outcome for a read-only `(toolName, args)` in the current run, if any. */
export function getCachedToolOutcome(toolName: string, args: unknown): CachedToolOutcome | null {
  if (!toolName || !isReadOnlyCacheableTool(toolName)) return null;
  const s = state();
  const argsHash = hashToolPayload(args);
  return s.toolResultCache.get(`${toolName}:${argsHash}`) ?? null;
}

/**
 * Checks whether `(toolName, args)` has already produced identical outputs repeatedly inside the
 * current sliding window. Returns a refusal / strategy-pivot message when tripped, else null.
 */
export function checkToolLoopBreaker(
  toolName: string,
  args: unknown,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const validationRefusal = checkToolValidationBreaker(toolName, env);
  if (validationRefusal) return validationRefusal;

  const repeatMax = limit('PIPELINE_TOOL_LOOP_REPEAT_LIMIT', 2, env);
  if (repeatMax === 0 || !toolName) return null;
  const s = state();
  if (s.toolLoopWindow.length === 0) return null;

  const argsHash = hashToolPayload(args);
  const matching = s.toolLoopWindow.filter((e) => e.toolName === toolName && e.argsHash === argsHash);
  if (matching.length >= repeatMax) {
    const distinctOutputs = new Set(matching.map((e) => e.outputHash));
    if (distinctOutputs.size === 1) {
      return recordRefusal(
        `Loop breaker: tool '${toolName}' was already called ${matching.length} times with identical arguments and returned the exact same output (${matching[0].outputHash}). ` +
          `Pivot strategy: use the result already in context, inspect a different target, apply an edit, or escalate.`,
        env,
        `loop:${toolName}:${argsHash}`
      );
    }
  }
  return null;
}

/**
 * Records a completed `(toolName, args, output)` tuple into the sliding loop window.
 * Clears prior read/search loop history when a mutating tool succeeds.
 * Returns a strategy-pivot warning if the same tool produced identical output across repeated calls
 * (even with slightly varied arguments), else null.
 */
export function recordToolOutcomeForLoopGuard(
  toolName: string,
  args: unknown,
  output: unknown,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const windowSize = limit('PIPELINE_TOOL_LOOP_WINDOW', 12, env);
  if (windowSize === 0 || !toolName) return null;
  const s = state();

  const isError =
    output &&
    typeof output === 'object' &&
    (('error' in (output as Record<string, unknown>) && Boolean((output as Record<string, unknown>).error)) ||
      /^(error|failed|failure|blocked|denied|rejected)/i.test(String((output as Record<string, unknown>).status ?? '')));

  if (MUTATING_TOOL_RE.test(toolName) && !isError) {
    s.toolLoopWindow.length = 0;
    s.toolResultCache.clear();
    s.consecutiveRefusals = 0;
    return null;
  }

  const argsHash = hashToolPayload(args);
  const outputHash = hashToolPayload(output);
  s.toolLoopWindow.push({ toolName, argsHash, outputHash });
  while (s.toolLoopWindow.length > windowSize) {
    s.toolLoopWindow.shift();
  }
  const cacheKey = `${toolName}:${argsHash}`;
  if (!isError && isReadOnlyCacheableTool(toolName)) {
    s.toolResultCache.set(cacheKey, { toolName, argsHash, outputHash, output, recordedAt: Date.now() });
    const maxCache = Math.max(windowSize * 2, 24);
    while (s.toolResultCache.size > maxCache) {
      const oldest = s.toolResultCache.keys().next().value;
      if (oldest === undefined) break;
      s.toolResultCache.delete(oldest);
    }
  }

  const noopMax = limit('PIPELINE_TOOL_NOOP_REPEAT_LIMIT', 3, env);
  if (noopMax > 0) {
    const sameOutputCount = s.toolLoopWindow.filter((e) => e.toolName === toolName && e.outputHash === outputHash).length;
    if (sameOutputCount >= noopMax) {
      return (
        `Loop warning: tool '${toolName}' returned identical output (${outputHash}) ${sameOutputCount} times in the last ${s.toolLoopWindow.length} calls. ` +
        `Stop repeating no-op queries and pivot to a different approach or summarize your findings.`
      );
    }
  }
  return null;
}

/** Records a policy-denied write attempt and returns an escalated stop/redirect hint on repeats. */
export function recordDeniedWrite(filePath: string): string | null {
  const key = normalizeGuardPath(filePath);
  const denied = state().deniedWrites;
  const next = (denied.get(key) ?? 0) + 1;
  denied.set(key, next);
  if (next >= 2) {
    return (
      `Policy circuit breaker: '${filePath}' was denied ${next} times. Do NOT attempt to write '${filePath}' again — ` +
      `place your changes in a feature-scoped file or report a policy/elevation blocker.`
    );
  }
  return null;
}

/**
 * Checks whether a tool's schema-validation circuit breaker has already tripped in this run.
 */
export function checkToolValidationBreaker(
  toolName: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const max = limit('PIPELINE_TOOL_VALIDATION_FAIL_LIMIT', 2, env);
  if (max === 0 || !toolName) return null;
  const count = state().validationFailures.get(toolName) ?? 0;
  return count >= max ? formatValidationBreakerWarning(toolName, count) : null;
}

/**
 * Counts a malformed/truncated tool-call validation failure toward the run's loop guard and circuit breaker.
 * Trips after `PIPELINE_TOOL_VALIDATION_FAIL_LIMIT` (default 2) failures so broken local-SLM JSON does not burn turns.
 */
export function recordToolValidationFailure(
  toolName: string,
  errors: string[],
  env: NodeJS.ProcessEnv = process.env
): ValidationFailureBreakerResult {
  const max = limit('PIPELINE_TOOL_VALIDATION_FAIL_LIMIT', 2, env);
  const s = state();
  const next = (s.validationFailures.get(toolName) ?? 0) + 1;
  s.validationFailures.set(toolName, next);
  s.consecutiveValidationFailures += 1;

  const summary = errors.join('; ') || 'Invalid tool arguments';
  const windowSize = limit('PIPELINE_TOOL_LOOP_WINDOW', 12, env);
  if (windowSize > 0) {
    s.toolLoopWindow.push({
      toolName,
      argsHash: hashToolPayload({ validationError: summary }),
      outputHash: hashToolPayload({ status: 'VALIDATION_ERROR', summary }),
    });
    while (s.toolLoopWindow.length > windowSize) s.toolLoopWindow.shift();
  }

  const tripped = max > 0 && (next >= max || s.consecutiveValidationFailures >= max);
  const rawMessage = formatValidationFailurePrompt(toolName, next, max, summary, tripped);
  const message = tripped ? recordRefusal(rawMessage, env, `validation:${toolName}`) : rawMessage;
  return { tripped, count: next, limit: max, failoverRecommended: tripped, message };
}

/** Clears consecutive validation failure counters after a valid tool call succeeds. */
export function resetToolValidationFailures(toolName?: string): void {
  const s = state();
  s.consecutiveValidationFailures = 0;
  if (toolName) s.validationFailures.delete(toolName);
}
