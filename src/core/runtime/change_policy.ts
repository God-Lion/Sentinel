/**
 * What a run may change on its own: the policy that decides how much autonomy is safe.
 *
 * It replaces a substring check that could only ever answer ALLOW or REQUIRE_ELEVATION. Three kinds of rule:
 *
 *   paths    some files are never an agent's to write (`.git`, private keys, `node_modules`: DENY), some are only with a
 *            human's elevation (env files, anything named credentials or secret: REQUIRE_ELEVATION);
 *   limits   a run that changes more files or more lines than the limits is not one to wave through unreviewed;
 *   content  an agent must not add a hardcoded credential, whatever the file is called.
 *
 * Path and content rules work on one file. Limits and content need what the run actually changed, so they are judged
 * from the journal's change set (`evaluateChangeSet`) when the quality gate runs, after the work and before it counts.
 *
 * Settings (all optional):
 *   PIPELINE_MAX_CHANGED_FILES   files a run may change (default 50; `off` or 0 for no limit)
 *   PIPELINE_MAX_CHANGED_LINES   lines it may add plus remove (default 3000; `off` or 0 for no limit)
 *   PIPELINE_POLICY_DENY         extra regular expressions, separated by `;`, for paths that are never writable
 *   PIPELINE_POLICY_ELEVATE      the same, for paths that need elevation
 */
import { SECRET_VALUE_PATTERNS } from '../telemetry/log_sanitizer.js';
import { envInt } from '../config/env_defaults.js';
import { changeSize, type FileChange } from './diff.js';

export type PolicyDecision = 'ALLOW' | 'REQUIRE_ELEVATION' | 'DENY';

export interface ChangePolicy {
  /** 0 means no limit. */
  maxChangedFiles: number;
  /** Lines added plus lines removed. 0 means no limit. */
  maxChangedLines: number;
  extraDeny: RegExp[];
  extraElevate: RegExp[];
}

export const DEFAULT_MAX_CHANGED_FILES = 50;
export const DEFAULT_MAX_CHANGED_LINES = 3000;

const NO_LIMIT = /^(off|0|false|no|none|unlimited)$/i;

function limitFrom(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (!value) return fallback;
  if (NO_LIMIT.test(value)) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function patternsFrom(raw: string | undefined): RegExp[] {
  return (raw ?? '')
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((source) => {
      try {
        return [new RegExp(source, 'i')];
      } catch {
        // A pattern that is not a regular expression is ignored rather than allowed to disable the whole policy
        return [];
      }
    });
}

export function changePolicyFromEnv(env: NodeJS.ProcessEnv = process.env): ChangePolicy {
  return {
    maxChangedFiles: limitFrom(env.PIPELINE_MAX_CHANGED_FILES, DEFAULT_MAX_CHANGED_FILES),
    maxChangedLines: limitFrom(env.PIPELINE_MAX_CHANGED_LINES, DEFAULT_MAX_CHANGED_LINES),
    extraDeny: patternsFrom(env.PIPELINE_POLICY_DENY),
    extraElevate: patternsFrom(env.PIPELINE_POLICY_ELEVATE),
  };
}

/** The policy in force: the settings, read each time so a change to them applies to the next run. */
export const getChangePolicy = (): ChangePolicy => changePolicyFromEnv();

// ----------------------------------------------------------------------------
// Paths
// ----------------------------------------------------------------------------

const DENY_PATHS: Array<{ test: RegExp; reason: string; readAllowed?: boolean }> = [
  { test: /(^|\/)\.git(\/|$)/, reason: 'git internals are never changed by an agent' },
  { test: /(^|\/)\.ssh(\/|$)/, reason: 'SSH configuration and keys are never changed by an agent' },
  { test: /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)$|\.(pem|key|p12|pfx|jks|keystore)$/, reason: 'private keys and certificates are never written by an agent' },
  { test: /(^|\/)node_modules(\/|$)/, reason: 'installed dependencies are not edited by hand', readAllowed: true },
  { test: /(^|\/)src\/core\/models\/(types|index)\.ts$/, reason: 'core model type and barrel definitions are protected from agent shadowing — place new feature types in a feature-scoped file (e.g. src/core/<feature>/types.ts) instead and do not retry via bash or run_claude_code', readAllowed: true },
  { test: /(^|\/)src\/core\/config\/env\.ts$/, reason: 'core environment exports are protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/server\/index\.ts$/, reason: 'the core API server entrypoint is protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/security(\/|$)/, reason: 'security primitives and provenance guards are protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/trust(\/|$)/, reason: 'trust and standing permission engine files are protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/runtime\/(change_policy|bash|protected_paths|pregate_guard)\.ts$/, reason: 'runtime safety policies and execution guards are protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/server\/api_auth\.ts$/, reason: 'API authentication logic is protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/a2a\/(authz|guard|seal|dispatcher)\.ts$/, reason: 'A2A security and isolation boundaries are protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/home\/policy\.ts$/, reason: 'home actuation policy logic is protected from agent modification', readAllowed: true },
  { test: /(^|\/)src\/core\/telemetry\/controlled_improvement\.ts$/, reason: 'controlled self-improvement guardrails are protected from agent modification', readAllowed: true },
  { test: /(^|\/)profiles\/registry\.yaml$/, reason: 'the agent profile registry is protected from agent modification', readAllowed: true },
  { test: /(^|\/)actuation\.ya?ml$/, reason: 'the policy for what Seraph may do to the house is the owner\'s to change', readAllowed: true },
];

/** `.env` and `.env.<anything>` except the committed examples; `*.env` too. */
const ENV_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$|defaults$)[^/]*)?$|\.env$/;

const ELEVATE_PATHS: Array<{ test: RegExp; reason: string }> = [
  { test: ENV_FILE, reason: 'environment files hold credentials and need a human to change them' },
  { test: /credentials|secret/, reason: 'files named for credentials or secrets need a human to change them' },
  { test: /(^|\/)tsconfig\.json$/, reason: 'TypeScript compiler configuration changes require human elevation' },
];

const READ_DENY_PATHS: Array<{ test: RegExp; reason: string }> = [
  { test: ENV_FILE, reason: 'environment files may contain secrets and cannot be read by agent workspace tools' },
  { test: /(^|\/)db\/api-token$/, reason: 'API authentication token files cannot be read by agent workspace tools' },
  { test: /(^|\/)\.ssh(\/|$)/, reason: 'SSH keys and config cannot be read by agent workspace tools' },
  { test: /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)$|\.(pem|key|p12|pfx|jks|keystore)$/, reason: 'private keys and keystores cannot be read by agent workspace tools' },
  { test: /(^|\/)credentials\.json$/, reason: 'credential files cannot be read by agent workspace tools' },
];

/** Throws `PolicyViolation` if a workspace read tool attempts to read a secret/credential file. */
export function assertReadAllowed(relativePath: string): void {
  const target = normalize(relativePath);
  for (const rule of READ_DENY_PATHS) {
    if (rule.test.test(target)) {
      throw new PolicyViolation(relativePath, rule.reason);
    }
  }
}

export interface PathVerdict {
  decision: PolicyDecision;
  /** 0 to 1, for callers that report a score. */
  riskScore: number;
  reason?: string;
  /** True when the file is write-protected source code that may still be inspected by read-only tools/commands. */
  readAllowed?: boolean;
}

const normalize = (relativePath: string): string => relativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

/** Whether one file may be changed. `relativePath` is relative to the workspace root. */
export function evaluatePath(relativePath: string, policy: ChangePolicy = getChangePolicy()): PathVerdict {
  const target = normalize(relativePath);

  for (const rule of DENY_PATHS) {
    if (rule.test.test(target)) {
      return { decision: 'DENY', riskScore: 1, reason: rule.reason, readAllowed: rule.readAllowed };
    }
  }
  if (policy.extraDeny.some((p) => p.test(target))) return { decision: 'DENY', riskScore: 1, reason: 'the path is denied by PIPELINE_POLICY_DENY' };

  for (const rule of ELEVATE_PATHS) if (rule.test.test(target)) return { decision: 'REQUIRE_ELEVATION', riskScore: 0.85, reason: rule.reason };
  if (policy.extraElevate.some((p) => p.test(target))) return { decision: 'REQUIRE_ELEVATION', riskScore: 0.85, reason: 'the path needs elevation under PIPELINE_POLICY_ELEVATE' };

  return { decision: 'ALLOW', riskScore: 0.08 };
}

export class PolicyViolation extends Error {
  public readonly code = 'POLICY_VIOLATION' as const;
  constructor(target: string, reason: string) {
    super(`'${target}' may not be changed: ${reason}.`);
    this.name = 'PolicyViolation';
    Object.setPrototypeOf(this, PolicyViolation.prototype);
  }
}

/** Throws for a path no agent may ever write (DENY). Paths that only need elevation are left to the quality gate. */
export function assertNotDenied(relativePath: string, policy?: ChangePolicy): void {
  const verdict = evaluatePath(relativePath, policy);
  if (verdict.decision === 'DENY') throw new PolicyViolation(relativePath, verdict.reason ?? 'denied by policy');
}

// ----------------------------------------------------------------------------
// What the run changed
// ----------------------------------------------------------------------------

/** High-precision credential shapes only: a false alarm here fails a run, so the loose database-URL pattern is left out. */
const SECRET_KINDS: Array<{ kind: string; regex: RegExp }> = [
  ...['api key', 'Google API key', 'GitHub token', 'AWS access key', 'Slack token'].map((kind, i) => ({
    kind,
    regex: new RegExp(SECRET_VALUE_PATTERNS[i].regex.source),
  })),
  { kind: 'private key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/ },
];

/** Real environment files may hold secrets (that is what they are for, and the path rule already covers them). */
const REAL_ENV_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$|defaults$)[^/]*)?$/i;

export interface PolicyViolationRecord {
  kind: 'path' | 'limit' | 'secret';
  decision: 'REQUIRE_ELEVATION' | 'DENY';
  file?: string;
  message: string;
}

export interface ChangeSetVerdict {
  /** The worst decision among the violations. */
  decision: PolicyDecision;
  violations: PolicyViolationRecord[];
  files: number;
  addedLines: number;
  removedLines: number;
}

/** Lines the change added, respecting multiplicity so duplicate added secret lines are not missed. */
function addedLines(change: FileChange): Array<{ line: string; number: number }> {
  if (change.binary || change.after === undefined) return [];
  const counts = new Map<string, number>();
  for (const line of (change.before ?? '').split('\n')) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const added: Array<{ line: string; number: number }> = [];
  const afterLines = change.after.split('\n');
  for (let i = 0; i < afterLines.length; i++) {
    const line = afterLines[i];
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) {
      counts.set(line, remaining - 1);
    } else {
      added.push({ line, number: i + 1 });
    }
  }
  return added;
}

/** How many added credentials one file's verdict names (`PIPELINE_SECRETS_PER_FILE`); the rest are only counted. */
const SECRETS_REPORTED_PER_FILE = envInt('PIPELINE_SECRETS_PER_FILE', 3);

/** Judges everything a run changed: each path, the size of the whole change, and what was added. */
export function evaluateChangeSet(changes: readonly FileChange[], policy: ChangePolicy = getChangePolicy()): ChangeSetVerdict {
  const violations: PolicyViolationRecord[] = [];
  let added = 0;
  let removed = 0;

  for (const change of changes) {
    const path = evaluatePath(change.path, policy);
    if (path.decision !== 'ALLOW') {
      violations.push({ kind: 'path', decision: path.decision, file: change.path, message: `${change.path}: ${path.reason}` });
    }

    const size = changeSize(change);
    added += size.added;
    removed += size.removed;

    if (REAL_ENV_FILE.test(normalize(change.path))) continue;
    let found = 0;
    for (const { line, number } of addedLines(change)) {
      const hit = SECRET_KINDS.find(({ regex }) => regex.test(line));
      if (!hit) continue;
      violations.push({
        kind: 'secret',
        decision: 'DENY',
        file: change.path,
        // Names the kind and the line, never the value
        message: `${change.path} adds what looks like a hardcoded ${hit.kind} (line ${number}); credentials belong in an environment file`,
      });
      if (++found >= SECRETS_REPORTED_PER_FILE) break;
    }
  }

  if (policy.maxChangedFiles > 0 && changes.length > policy.maxChangedFiles) {
    violations.push({
      kind: 'limit',
      decision: 'REQUIRE_ELEVATION',
      message: `The run changed ${changes.length} files, over the limit of ${policy.maxChangedFiles}. Split the work into smaller initiatives.`,
    });
  }
  if (policy.maxChangedLines > 0 && added + removed > policy.maxChangedLines) {
    violations.push({
      kind: 'limit',
      decision: 'REQUIRE_ELEVATION',
      message: `The run changed ${added + removed} lines (${added} added, ${removed} removed), over the limit of ${policy.maxChangedLines}. Split the work into smaller initiatives.`,
    });
  }

  const decision: PolicyDecision = violations.some((v) => v.decision === 'DENY') ? 'DENY' : violations.length > 0 ? 'REQUIRE_ELEVATION' : 'ALLOW';
  return { decision, violations, files: changes.length, addedLines: added, removedLines: removed };
}

// ----------------------------------------------------------------------------
// Blast radius: how much review a finished change deserves
// ----------------------------------------------------------------------------

/**
 * `autonomous`  small, verified, touches nothing sensitive: nobody needs to look before it is merged.
 * `notify`      verified and not sensitive, but large or wide: merge-ready, a person is told.
 * `review`      unverified, failing, sensitive or destructive: a person decides.
 * This only classifies. Nothing here merges; the pull request is still opened for a person (see `TaskResult.pullRequest`).
 */
export type AutonomyTier = 'autonomous' | 'notify' | 'review';

/** Lines a change may add plus remove and still be `autonomous` (`PIPELINE_AUTONOMOUS_MAX_LINES`; `off` or 0 for no size limit). */
export const DEFAULT_AUTONOMOUS_MAX_LINES = 300;

/**
 * Words that mark a file as security- or policy-sensitive. Matched against the words of each path segment (split at `/ . _ -`),
 * not as a substring: `src/auth/login.ts` and `change_policy.ts` match, `author.ts` does not.
 */
const SENSITIVE_WORDS = new Set([
  'auth', 'authn', 'authz', 'oauth', 'security', 'policy', 'policies', 'permission', 'permissions', 'rbac', 'acl', 'iam',
  'crypto', 'secret', 'secrets', 'credential', 'credentials', 'kernel', 'migration', 'migrations',
]);
/** Files that change what runs in production or CI, or the shape of the database. */
const SENSITIVE_FILES = [/(^|\/)\.github\/workflows\//, /(^|\/)dockerfile(\.[^/]*)?$/, /(^|\/)schema\.prisma$/, /(^|\/)docker-compose[^/]*\.ya?ml$/];

export interface BlastRadiusInput {
  /** Changed files, relative to the workspace root. */
  files: readonly string[];
  /** Lines added plus removed. */
  changedLines: number;
  /** The build and tests the run executed passed (false when they failed). */
  testsPassed: boolean;
  /** A build or test command actually ran: a run that executed nothing proved nothing. */
  verificationRan: boolean;
  /** Files whose diff drops a table, column or database. */
  destructiveFiles?: readonly string[];
  /** The graph's risk tier for the changed files, when it could be computed. */
  astRiskTier?: 'low' | 'medium' | 'high' | 'critical';
}

export interface BlastRadiusVerdict {
  tier: AutonomyTier;
  /** Why it is not `autonomous` (empty when it is). */
  reasons: string[];
}

const wordsOf = (relativePath: string): string[] => normalize(relativePath).split(/[/._-]+/).filter(Boolean);

/** Which tier a finished change belongs to. Pure: the facts in, the tier and the reasons out. */
export function evaluateBlastRadius(input: BlastRadiusInput, policy: ChangePolicy = getChangePolicy(), maxAutonomousLines = autonomousMaxLinesFromEnv()): BlastRadiusVerdict {
  const review: string[] = [];
  const notify: string[] = [];

  if (!input.testsPassed) review.push('the build or tests failed');
  else if (!input.verificationRan) review.push('no build or test command ran, so nothing was verified');

  for (const file of input.files) {
    const path = evaluatePath(file, policy);
    if (path.decision !== 'ALLOW') review.push(`${file}: ${path.reason}`);
    else if (wordsOf(file).some((w) => SENSITIVE_WORDS.has(w)) || SENSITIVE_FILES.some((p) => p.test(normalize(file)))) {
      review.push(`${file} is security, policy or deployment sensitive`);
    }
  }
  for (const file of input.destructiveFiles ?? []) review.push(`${file} drops a table, column or database`);
  if (input.astRiskTier === 'critical' || input.astRiskTier === 'high') review.push(`the dependency graph rates the change ${input.astRiskTier} risk`);
  else if (input.astRiskTier === 'medium') notify.push('the dependency graph rates the change medium risk');

  if (policy.maxChangedFiles > 0 && input.files.length > policy.maxChangedFiles) review.push(`${input.files.length} files changed, over the limit of ${policy.maxChangedFiles}`);
  if (policy.maxChangedLines > 0 && input.changedLines > policy.maxChangedLines) review.push(`${input.changedLines} lines changed, over the limit of ${policy.maxChangedLines}`);
  else if (maxAutonomousLines > 0 && input.changedLines > maxAutonomousLines) notify.push(`${input.changedLines} lines changed, over the autonomous limit of ${maxAutonomousLines}`);

  if (review.length > 0) return { tier: 'review', reasons: [...new Set(review)] };
  if (notify.length > 0) return { tier: 'notify', reasons: notify };
  return { tier: 'autonomous', reasons: [] };
}

export function autonomousMaxLinesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return limitFrom(env.PIPELINE_AUTONOMOUS_MAX_LINES, DEFAULT_AUTONOMOUS_MAX_LINES);
}

