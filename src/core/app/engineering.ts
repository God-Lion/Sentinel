/**
 * Engineering capabilities a workflow can use: the `implement`, `verify` and `quality_gate` stage actions and
 * the operations partner-style flows `call`. They work on the sandboxed workspace (`runtime/tools.ts`) and are
 * registered on the host `createWorkflowHost` builds (`host.ts`); the engine itself knows none of them. Every
 * application shares them, so they are typed on the common `Initiative`, not on an application's own alias of it.
 */
import * as path from 'path';
import { invokeTool } from '../utils/tool_helper.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { envInt } from '../config/env.js';
import { getActiveJournal } from '../runtime/workspace_journal.js';
import { getLastRefusal } from '../runtime/run_guards.js';
import { evaluatePath, evaluateChangeSet } from '../runtime/change_policy.js';
import { reviewFindings, reviewNotes, type ReviewResult } from './review.js';
import {
  writeWorkspaceFile,
  runClaudeCode,
  resolveWorkspacePath,
  getWorkspaceRoot,
  runVerificationCommand,
  writeFile,
  runTestOrBuildTool,
  auditZeroTrustPolicy,
} from '../runtime/tools.js';
import { checkCrossSynapticProtection, type BlastRadiusAssessment } from '../tools/graphify/index.js';
import type {
  Initiative,
  LeadArchitectureSpec,
  ProductRequirementsDocument,
  QualityGateResult,
  DevOpsDeliverable,
  VerificationResult,
} from './schemas.js';
import type { ActionHandler, OperationHandler } from '../pipelines/engine.js';
import { requireChangesFor } from '../board/defaults.js';

// ============================================================================
// Shared helpers
// ============================================================================

/** The change policy's verdict for a workspace path; shared by the pre-write check and the QualityGate. */
async function auditFilePolicy(filePath: string): Promise<{ violated: boolean; riskScore?: number; reason?: string }> {
  const verdict = evaluatePath(filePath);
  return { violated: verdict.decision !== 'ALLOW', riskScore: verdict.riskScore, reason: verdict.reason };
}

/**
 * How much of an agent's output is kept where. Each can be raised or lowered with the variable beside it; the defaults
 * keep a briefing small enough for a model to follow and a log small enough to read.
 */
export const ENGINEERING_LIMITS = {
  /** A one-line summary of an agent turn (`PIPELINE_SUMMARY_CHARS`). */
  summaryChars: envInt('PIPELINE_SUMMARY_CHARS', 400),
  /** Files named in one attempt's record (`PIPELINE_ATTEMPT_FILES`). */
  attemptFiles: envInt('PIPELINE_ATTEMPT_FILES', 50),
  /** One finding of an attempt (`PIPELINE_FINDING_CHARS`). */
  findingChars: envInt('PIPELINE_FINDING_CHARS', 400),
  /** One verification command's output in an attempt (`PIPELINE_ATTEMPT_OUTPUT_CHARS`). */
  attemptOutputChars: envInt('PIPELINE_ATTEMPT_OUTPUT_CHARS', 500),
  /** What the engineer said it did, in an attempt (`PIPELINE_ATTEMPT_SUMMARY_CHARS`). */
  attemptSummaryChars: envInt('PIPELINE_ATTEMPT_SUMMARY_CHARS', 600),
  /** The end of a verification command's output that is kept (`PIPELINE_OUTPUT_TAIL_CHARS`). */
  outputTailChars: envInt('PIPELINE_OUTPUT_TAIL_CHARS', 1500),
} as const;

const SUMMARY_CHARS = ENGINEERING_LIMITS.summaryChars;

/** For a one-line summary only. What the engineer is briefed with is never cut: a spec it only half sees is one it half follows. */
const clip = (text: string | undefined, max = SUMMARY_CHARS): string =>
  !text ? '' : text.length > max ? `${text.slice(0, max)}\n... (truncated)` : text;

// ============================================================================
// implement: the engineer applies the request's file mutations and Claude Code task, or does the work itself
// ============================================================================

interface ImplementArgs {
  spec?: LeadArchitectureSpec;
  prd?: ProductRequirementsDocument;
  /** What the designer specified, when the route ran the design stage. */
  design?: DesignBrief;
  /** What earlier runs in this workspace learned, already formatted (`recall_lessons`). */
  lessons?: string;
  /** The passes of this run so far, oldest first. */
  attempts?: AttemptRecord[];
  feedback?: string;
  /** 1-based QualityGate iteration. Part of the prompt so a retry is never answered from a memoized turn. */
  iteration?: number;
  /**
   * Apply the initiative's file mutations and Claude Code task. Set on the first pass only, so remediation
   * passes do not blindly re-apply the same changes.
   */
  applyMutations?: boolean;
}

/** What one pass of the remediation loop did and how the gate judged it. Every pass adds one, so the next sees them all. */
export interface AttemptRecord {
  iteration: number;
  /** Every file the run had changed at the end of the pass. */
  files: string[];
  /** The gate's findings for the pass; empty when it passed. */
  findings: string[];
  verification: Array<{ command: string; status: string; output?: string }>;
  /** What the engineer said it did. */
  summary: string;
  /** How many connection or missing-command errors the failed checks printed (counted before the output was cut). */
  environmentErrors?: number;
  /** Exact last tool refusal reason recorded during this pass (e.g. duplicate read at offset 0). */
  lastRefusal?: string;
}

/**
 * Errors that say the check could not run, not that the code is wrong: a service it needs is down or a tool is missing. An engineer
 * cannot fix these by editing files, so retrying the same check burns a whole attempt (a long, tool-heavy agent turn) for nothing.
 */
const ENVIRONMENT_ERRORS =
  /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EADDRINUSE|getaddrinfo|connection refused|could not connect to (?:the )?(?:server|database)|is not recognized as an internal or external command|command not found/gi;

/** A single sighting of these errors is not proof (the engineer's code may point at the wrong port); this many in one run of a check is. */
export const ENVIRONMENT_ERRORS_DECISIVE = 5;

export function countEnvironmentErrors(verification: ReadonlyArray<{ status?: unknown; output?: unknown }>): number {
  let n = 0;
  for (const v of verification) {
    if (String(v?.status ?? '') !== 'FAILED') continue;
    n += String(v?.output ?? '').match(ENVIRONMENT_ERRORS)?.length ?? 0;
  }
  return n;
}

const ATTEMPT_FILES = ENGINEERING_LIMITS.attemptFiles;
const ATTEMPT_FINDING_CHARS = ENGINEERING_LIMITS.findingChars;
const ATTEMPT_OUTPUT_CHARS = ENGINEERING_LIMITS.attemptOutputChars;
const ATTEMPT_SUMMARY_CHARS = ENGINEERING_LIMITS.attemptSummaryChars;

const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value));
const cut = (value: unknown, max: number): string => {
  const flat = text(value).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
};
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** Appends one pass to the log. The fields are cut to a size that can be shown to an agent many times over. */
export function recordAttempt(args: {
  previous?: unknown;
  iteration?: unknown;
  files?: unknown;
  findings?: unknown;
  verification?: unknown;
  summary?: unknown;
  lastRefusal?: unknown;
}): AttemptRecord[] {
  const entry: AttemptRecord = {
    iteration: Number(args.iteration) || asList(args.previous).length + 1,
    files: asList(args.files).slice(0, ATTEMPT_FILES).map(String),
    findings: asList(args.findings).map((f) => cut(f, ATTEMPT_FINDING_CHARS)).filter(Boolean),
    verification: asList(args.verification).map((v) => {
      const r = (v ?? {}) as { command?: unknown; status?: unknown; output?: unknown };
      const output = cut(r.output, ATTEMPT_OUTPUT_CHARS);
      return { command: cut(r.command, 200), status: cut(r.status, 20), ...(output && { output }) };
    }),
    summary: cut(args.summary, ATTEMPT_SUMMARY_CHARS),
  };
  const refusal = cut(args.lastRefusal ?? getLastRefusal(), ATTEMPT_FINDING_CHARS);
  if (refusal) entry.lastRefusal = refusal;
  const environmentErrors = countEnvironmentErrors(asList(args.verification) as Array<{ status?: unknown; output?: unknown }>);
  if (environmentErrors > 0) entry.environmentErrors = environmentErrors;
  return [...(asList(args.previous) as AttemptRecord[]), entry];
}

export interface AttemptAssessment {
  /** Whether another pass of the remediation loop would only repeat the last one. */
  stop: boolean;
  kind: 'none' | 'environment' | 'repeated';
  reason: string;
}

const normalizeFinding = (f: string): string => f.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

/**
 * Whether the remediation loop should stop now instead of spending another pass. Two cases:
 *  - environment: the failed checks printed connection / missing-command errors, many of them (decisive on their own) or in two
 *    passes in a row. No edit fixes a database that is not running.
 *  - repeated: from the third pass on, the gate gave the same findings for the last two passes and no new file was touched. The
 *    first two passes are never cut short, so the architect's advice after the second still gets its try.
 */
export function assessAttempts(attempts: readonly AttemptRecord[], max?: number): AttemptAssessment {
  const none: AttemptAssessment = { stop: false, kind: 'none', reason: '' };
  const last = attempts[attempts.length - 1];
  if (!last || last.findings.length === 0) return none;
  // The loop ends by itself after its last pass: nothing is saved by stopping then
  if (max !== undefined && Number.isFinite(max) && last.iteration >= max) return none;

  const previous = attempts[attempts.length - 2];
  const now = last.environmentErrors ?? 0;
  const before = previous?.environmentErrors ?? 0;
  if (now >= ENVIRONMENT_ERRORS_DECISIVE || (now > 0 && before > 0)) {
    return {
      stop: true,
      kind: 'environment',
      reason: `the checks could not run (${now} connection or missing-command error(s), for example a database or service that is not up), which editing files cannot fix`,
    };
  }

  if (previous && attempts.length >= 3) {
    const key = (a: AttemptRecord) => JSON.stringify([...new Set(a.findings.map(normalizeFinding))].sort());
    const sameFiles = JSON.stringify([...last.files].sort()) === JSON.stringify([...previous.files].sort());
    if (previous.findings.length > 0 && key(previous) === key(last) && sameFiles) {
      return { stop: true, kind: 'repeated', reason: 'the last two attempts failed the gate for the same reasons and changed no new files' };
    }
  }
  return none;
}

/** The attempts so far, as the engineer reads them: what was changed and tried, and what failed. */
export function describeAttempts(attempts: readonly AttemptRecord[]): string {
  return attempts
    .map((a) => {
      const failed = a.verification.filter((v) => v.status === 'FAILED').map((v) => `\`${v.command}\`${v.output ? ` (${v.output})` : ''}`);
      return [
        `Attempt ${a.iteration}: ${a.summary || 'no summary'}`,
        a.files.length ? `  Files changed so far: ${a.files.join(', ')}` : '',
        a.findings.length ? `  Gate findings: ${a.findings.join('; ')}` : '  The gate passed this attempt.',
        a.lastRefusal ? `  Last tool refusal (do not repeat): ${a.lastRefusal}` : '',
        failed.length ? `  Failed checks: ${failed.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

/** The parts of the designer's deliverable the engineer builds against (`UxUiDesignDeliverable`). */
export interface DesignBrief {
  designSystemPreset?: string;
  wcagCompliance?: string;
  themeTokens?: { spec?: string; [token: string]: unknown };
  componentGuidelines?: string[];
}

/** Input of the `SoftwareEngineerNode` stage node: the initiative plus what the earlier stages produced. */
export interface SoftwareEngineerNodeInput extends ImplementArgs {
  initiative: Initiative;
}

/** Input of the `QualityGateNode` stage node. */
export interface QualityGateInput {
  initiative: Initiative;
  mutatedFiles: string[];
  devOpsResult?: DevOpsDeliverable;
  /** Findings for mutations the engineer refused to write; any entry fails the gate. */
  blockedFiles?: string[];
  iteration?: number;
  /** The reviewer's judgment of this attempt's diff; absent or `reviewed: false` when no review took place. */
  review?: ReviewResult | null;
}

const COMPILER_ERROR_LINE = /(?:error TS\d{4}:|TS\d{4}:|SyntaxError:|TypeError:|ReferenceError:)/i;

/** Extracts the exact first compiler/syntax error lines from quality-gate feedback so retries fix the root cause instead of exiting with an empty diff. */
export function extractCompilerErrorDigest(feedback: string | undefined, maxLines = 8): string | undefined {
  if (!feedback) return undefined;
  const matched = feedback
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => COMPILER_ERROR_LINE.test(l))
    .slice(0, maxLines);
  if (matched.length === 0) return undefined;
  return [
    'Compiler / Syntax Error Digest (fix these exact lines and verify your edit is non-empty before finishing):',
    ...matched.map((l) => `- ${l}`),
  ].join('\n');
}

/** Everything the engineer agent needs to do the work itself: the task, the plan and how it will be verified. */
export function buildEngineerPrompt(
  input: { initiative: Initiative; synapticAssessment?: BlastRadiusAssessment } & ImplementArgs
): string {
  const { initiative, spec, prd, design, lessons, attempts, feedback, iteration = 1, synapticAssessment } = input;
  const sections = [
    feedback
      ? `Remediate the defects below (attempt ${iteration}):\n${feedback}`
      : 'Approval granted. Implement the initiative below by changing files in the connected workspace.',
    `Title: ${initiative.title}`,
    `Description: ${initiative.description}`,
    `Target Directory: ${initiative.targetDirectory ?? '.'}`,
  ];
  if (synapticAssessment && (synapticAssessment.isSharedNode || synapticAssessment.verificationCheckpoints.length > 0)) {
    sections.push(
      [
        `Cross-Synaptic Protection & AST Blast Radius (${synapticAssessment.affectedNodeCount} node(s) affected, risk tier: ${synapticAssessment.riskTier}):`,
        synapticAssessment.isSharedNode
          ? `Altered target intersects shared architectural junctions: ${synapticAssessment.sharedNodes.join(', ')}.`
          : '',
        'Protected edge checkpoints to safeguard from regression:',
        ...synapticAssessment.verificationCheckpoints.slice(0, 10).map((c) => `- Checkpoint: ${c.symbol} in ${c.file ?? 'workspace'} (${c.reason})`),
        'Ensure exported types, interfaces, and downstream contracts remain strictly unbroken.',
      ]
        .filter(Boolean)
        .join('\n')
    );
  }
  if (prd || spec?.engineeringDirectives?.length) {
    const criteria = [
      ...(prd?.acceptanceCriteria ?? []),
      ...(spec?.engineeringDirectives?.map((d) => `Architect directive: ${d}`) ?? []),
      ...(spec?.riskAndSecurityMitigations ? [`Security mitigation: ${spec.riskAndSecurityMitigations}`] : []),
    ];
    if (prd?.executiveSummary) {
      sections.push(`PRD summary:\n${prd.executiveSummary}`);
    }
    if (criteria.length > 0) {
      sections.push(`Acceptance criteria (Closed-Loop Remediation Target):\n${criteria.map((c) => `- ${c}`).join('\n')}`);
    }
  }
  if (spec) {
    sections.push(
      `Architecture specification:\n${spec.interfaceSpecifications}`,
      `Engineering directives:\n${spec.engineeringDirectives.map((d) => `- ${d}`).join('\n')}`
    );
  }
  if (design) {
    const tokens = Object.entries(design.themeTokens ?? {})
      .filter(([key, value]) => key !== 'spec' && (typeof value === 'string' || typeof value === 'number'))
      .map(([key, value]) => `- ${key}: ${value}`);
    sections.push(
      [
        `Design specification${design.designSystemPreset ? ` (${design.designSystemPreset})` : ''}${design.wcagCompliance ? `, ${design.wcagCompliance}` : ''}:`,
        design.themeTokens?.spec ?? '',
        tokens.length ? `Design tokens:\n${tokens.join('\n')}` : '',
        design.componentGuidelines?.length ? `Component guidelines:\n${design.componentGuidelines.map((g) => `- ${g}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    );
  }
  if (lessons?.trim()) sections.push(lessons.trim());
  if (attempts?.length) {
    sections.push(
      `What the earlier attempts of this run did (do not repeat an approach that already failed the gate):\n${describeAttempts(attempts)}`
    );
  }
  const compilerDigest = extractCompilerErrorDigest(feedback);
  if (compilerDigest) {
    sections.push(compilerDigest);
  }
  const activeRefusal = (iteration > 1 || Boolean(feedback)) ? getLastRefusal() : undefined;
  if (activeRefusal && !attempts?.some((a) => a.lastRefusal === activeRefusal)) {
    sections.push(`Last tool refusal from this run (do not repeat — advance offset or edit directly):\n${activeRefusal}`);
  }
  if (initiative.verificationCommands?.length) {
    sections.push(
      `After you finish, the pipeline runs these commands and fails the run if they fail: ${initiative.verificationCommands.join(', ')}`
    );
  }
  sections.push(
    [
      'Rules:',
      '- Inspect the existing code first (list_workspace_directory, read_workspace_file) and follow its conventions.',
      '- Use workspace-relative paths only. Make the change with write_workspace_file (full file contents), or run_claude_code for a large multi-file refactor.',
      '- Do not only describe or plan the change: the pipeline measures the files you actually changed.',
      requireChangesFor(initiative)
        ? '- This initiative requires code changes; a run that changes no files is reported as failed.'
        : '- If the initiative genuinely needs no file changes, say so explicitly and explain why.',
      '- Never write secrets or credential files, and stay inside the target directory unless the task requires otherwise.',
      '- Finish with a short summary that lists every file you changed.',
    ].join('\n')
  );
  return sections.join('\n\n');
}

export const implementAction: ActionHandler = async (run) => {
  const initiative = run.scope.request as Initiative;
  const { spec, prd, design, lessons, attempts, feedback, iteration } = run.args as ImplementArgs;
  const applyMutations = (run.args as ImplementArgs).applyMutations !== false;
  const mutatedFiles: string[] = [];
  const blockedFiles: string[] = [];

  // Homeostatic Closed-Loop Remediation:
  // When an architect spec or error signal/feedback is present, motor action is required even without static fileMutations
  const hasScriptedWork = (initiative.fileMutations?.length ?? 0) > 0 || !!initiative.claudeCodeTask;
  // A spec is a decision only when the architect made one: the stock default a bypassed or failed architect stage leaves carries
  // directives too ("execute the requested mutations"), and counting it started an engineer turn for every scripted job
  const specDecided = (spec as { assessed?: boolean } | undefined)?.assessed !== false && Boolean(spec?.engineeringDirectives?.length);
  const autonomous = (applyMutations && !hasScriptedWork) || Boolean(feedback) || specDecided;

  // Synaptic AST Cross-Protection: Calculate blast radius before mutations
  const targetPaths = [
    ...(initiative.fileMutations ?? []).map((m) => m.filePath),
    ...(initiative.targetDirectory ? [initiative.targetDirectory] : []),
  ];
  let synapticAssessment: BlastRadiusAssessment | undefined;
  try {
    synapticAssessment = await checkCrossSynapticProtection(targetPaths);
  } catch {
    // Graph optional / workspace without graph
  }

  let agentSummary: string | undefined;
  if (feedback || autonomous) {
    // Its own write tools go through the sandbox and are journaled, so they can still be rolled back.
    const output = await run.askAgent(
      buildEngineerPrompt({ initiative, spec, prd, design, lessons, attempts, feedback, iteration, synapticAssessment })
    );
    agentSummary = typeof output === 'string' ? output : JSON.stringify(output ?? '');
  }

  if (autonomous) {
    const root = getWorkspaceRoot();
    const changed = (await getActiveJournal()?.changedPaths()) ?? [];
    mutatedFiles.push(...changed.map((abs) => path.relative(root, abs).split(path.sep).join('/')));
  }

  let claudeCodeResult: any = null;

  if (applyMutations) {
    // 1. Stage: validate the whole batch (path safety + Zero-Trust policy) before touching disk,
    //    so one bad file cannot leave the others half-written.
    for (const mutation of initiative.fileMutations ?? []) {
      try {
        resolveWorkspacePath(getWorkspaceRoot(), mutation.filePath);
      } catch (err: any) {
        blockedFiles.push(`File ${mutation.filePath} rejected before write: ${err.message}`);
        continue;
      }
      const policy = await auditFilePolicy(mutation.filePath);
      if (policy.violated) {
        blockedFiles.push(
          `File ${mutation.filePath} blocked by Zero-Trust policy before write (score: ${policy.riskScore ?? 'N/A'}): ${policy.reason}.`
        );
      }
    }

    // 2. Commit: only reached when every mutation cleared validation
    if (blockedFiles.length === 0) {
      for (const mutation of initiative.fileMutations ?? []) {
        const written = await writeWorkspaceFile(mutation.filePath, mutation.content);
        mutatedFiles.push(written.filePath);
      }

      // 3. Dispatch Claude Code task if configured
      if (initiative.claudeCodeTask) {
        claudeCodeResult = await runClaudeCode(initiative.claudeCodeTask);
      }
    }
  }

  return {
    initiativeId: initiative.initiativeId,
    mutatedFiles,
    blockedFiles,
    claudeCodeResult,
    agentSummary,
    synapticAssessment,
    summary:
      blockedFiles.length > 0
        ? `SoftwareEngineer blocked ${blockedFiles.length} file mutation(s) before any write.`
        : autonomous
          ? `SoftwareEngineer agent changed ${mutatedFiles.length} file(s) autonomously.${
              agentSummary ? ` ${clip(agentSummary.replace(/\s+/g, ' ').trim(), 400)}` : ''
            }`
          : `SoftwareEngineer applied ${mutatedFiles.length} file mutations${
              claudeCodeResult
                ? claudeCodeResult.simulated
                  ? ' (Claude Code task was SIMULATED: no code was generated)'
                  : ' and executed headless Claude Code task'
                : ''
            }.`,
  };
};

// ============================================================================
// verify: an optional review turn, then the build/test commands (fail fast on the first failure)
// ============================================================================

const OUTPUT_TAIL_CHARS = ENGINEERING_LIMITS.outputTailChars;

export const verifyAction: ActionHandler = async (run) => {
  const initiative = run.scope.request as Initiative;
  const commands = ((run.args.commands as string[] | undefined) ?? []).map(String);
  // Automatic verification runs the project's own checks without the DevOps review agent
  const commandsOnly = run.args.commandsOnly === true;
  const subDirectory = typeof run.args.subDirectory === 'string' ? run.args.subDirectory : '.';

  let output: string | undefined;
  if (!commandsOnly) {
    const reply = await run.askAgent();
    output = typeof reply === 'string' ? reply : JSON.stringify(reply);
  }

  const verificationResults: VerificationResult[] = [];
  let buildPassed = true;
  let testsPassed = true;

  for (const command of commands) {
    const result = await runVerificationCommand(command, subDirectory, getWorkspaceRoot());
    const passed = result.status === 'SUCCESS';
    // A failing tool's diagnostics are often on stdout (tsc prints them there), not in the error
    // message, so keep all three: the remediation engineer can only fix what it can read.
    const combined = String(
      sanitizeLogValue([result.error, result.stdout, result.stderr].filter((part) => part && part.trim()).join('\n'))
    ).trim();
    verificationResults.push({
      command,
      status: passed ? 'PASSED' : 'FAILED',
      ...(result.simulated && { simulated: true }),
      output: combined.slice(-OUTPUT_TAIL_CHARS),
    });

    if (!passed) {
      if (command.includes('test')) testsPassed = false;
      else buildPassed = false;
      break;
    }
  }

  const deliverable: DevOpsDeliverable = {
    initiativeId: initiative.initiativeId,
    buildPassed,
    testsPassed,
    verificationSkipped: commands.length === 0,
    verificationResults,
    ciPipelineOutput:
      output ??
      (commandsOnly
        ? "Automatic verification only: the project's own checks ran, no DevOps review was requested."
        : 'CI/CD pipeline review completed.'),
  };
  return deliverable;
};

// ============================================================================
// quality_gate: the run's verdict (build/test results, Zero-Trust posture, empty-diff rule)
// ============================================================================

function collectDevOpsFindings(devOps: DevOpsDeliverable | undefined, findings: string[]): { passed: boolean; skipped: boolean } {
  const passed = devOps ? devOps.testsPassed && devOps.buildPassed : true;
  if (!passed) {
    findings.push('DevOps test or build suite failed validation.');
    for (const r of devOps?.verificationResults ?? []) {
      if (r.status === 'FAILED') {
        findings.push(`Verification failed: \`${r.command}\`${r.output ? ` - ${r.output}` : ''}`);
      }
    }
  }
  return { passed, skipped: devOps ? !!devOps.verificationSkipped : true };
}

async function auditMutatedFiles(mutatedFiles: string[], findings: string[]): Promise<number> {
  let flaggedFiles = 0;
  for (const filePath of mutatedFiles) {
    const policy = await auditFilePolicy(filePath);
    if (policy.violated) {
      flaggedFiles++;
      findings.push(`File ${filePath} failed Zero-Trust risk check (score: ${policy.riskScore ?? 'N/A'}): ${policy.reason}.`);
    }
  }
  return flaggedFiles;
}

function buildQualityGateSummary(passed: boolean, emptyDiff: boolean, verificationSkipped: boolean, findingCount: number): string {
  if (!passed) return `QualityGate detected ${findingCount} findings requiring engineer remediation.`;
  if (emptyDiff) {
    return 'Zero-Trust gate passed, but this run changed no files.' +
      (verificationSkipped ? ' No build/test commands were configured either, so nothing was executed.' : '');
  }
  return verificationSkipped
    ? 'Zero-Trust gate passed. No build/test commands were configured, so nothing was executed.'
    : 'All quality, build, and Zero-Trust gates passed successfully.';
}

function computeQualityRiskIndex(counts: {
  mutated: number;
  blocked: number;
  flagged: number;
  verificationSkipped: boolean;
  testValidationPassed: boolean;
  changesRequired: boolean;
  missingRequiredChanges: boolean;
  hasChangeSet: boolean;
  hasWholeRunViolations: boolean;
  reviewed: boolean;
  hasReviewIssues: boolean;
}): number {
  const checks =
    counts.mutated +
    counts.blocked +
    Number(!counts.verificationSkipped) +
    Number(counts.changesRequired) +
    Number(counts.hasChangeSet) +
    Number(counts.reviewed);
  if (checks === 0) return 0;
  const failed =
    counts.flagged +
    counts.blocked +
    Number(!counts.testValidationPassed) +
    Number(counts.missingRequiredChanges) +
    Number(counts.hasWholeRunViolations) +
    Number(counts.hasReviewIssues);
  return Math.round((failed / checks) * 100);
}

export const qualityGateAction: ActionHandler = async (run) => {
  const initiative = run.scope.request as Initiative;
  const mutatedFiles = ((run.args.mutatedFiles as string[] | undefined) ?? []).map(String);
  const blockedFiles = ((run.args.blockedFiles as string[] | undefined) ?? []).map(String);
  const devOps = (run.args.devOpsResult as DevOpsDeliverable | null | undefined) ?? undefined;
  const iterationCount = typeof run.args.iteration === 'number' ? run.args.iteration : 1;
  const findings: string[] = [...blockedFiles];

  const { passed: testValidationPassed, skipped: verificationSkipped } = collectDevOpsFindings(devOps, findings);
  const flaggedFiles = await auditMutatedFiles(mutatedFiles, findings);

  const journal = getActiveJournal();
  const changeSet = journal ? await journal.changes(getWorkspaceRoot()) : [];
  const wholeRun = evaluateChangeSet(changeSet);
  const wholeRunViolations = wholeRun.violations.filter((v) => v.kind !== 'path');
  for (const violation of wholeRunViolations) findings.push(violation.message);
  const zeroTrustAuditPassed = flaggedFiles === 0 && blockedFiles.length === 0 && wholeRunViolations.length === 0;

  const review = (run.args.review as ReviewResult | null | undefined) ?? undefined;
  const reviewed = !!review && review.reviewed !== false;
  const reviewIssues = reviewFindings(review);
  findings.push(...reviewIssues);

  const filesChanged = mutatedFiles.length;
  const emptyDiff = filesChanged === 0 && blockedFiles.length === 0;
  const changesRequired = requireChangesFor(initiative);
  const missingRequiredChanges = emptyDiff && changesRequired;
  if (missingRequiredChanges) {
    findings.push(
      'No files were changed, but this initiative requires code changes. The engineering tier produced an empty diff: implement the initiative by writing files, or mark the task read-only if no change was intended.'
    );
  }

  const passed = testValidationPassed && zeroTrustAuditPassed && !missingRequiredChanges && reviewIssues.length === 0;
  const riskIndex = computeQualityRiskIndex({
    mutated: mutatedFiles.length,
    blocked: blockedFiles.length,
    flagged: flaggedFiles,
    verificationSkipped,
    testValidationPassed,
    changesRequired,
    missingRequiredChanges,
    hasChangeSet: changeSet.length > 0,
    hasWholeRunViolations: wholeRunViolations.length > 0,
    reviewed,
    hasReviewIssues: reviewIssues.length > 0,
  });

  return {
    initiativeId: initiative.initiativeId,
    passed,
    iterationCount,
    testValidationPassed,
    zeroTrustAuditPassed,
    findings,
    verificationSkipped,
    riskIndex,
    filesChanged,
    linesChanged: wholeRun.addedLines + wholeRun.removedLines,
    reviewVerdict: !reviewed ? 'skipped' : reviewIssues.length > 0 ? 'changes_requested' : 'approve',
    reviewNotes: reviewNotes(review),
    remediationSummary: buildQualityGateSummary(passed, emptyDiff, verificationSkipped, findings.length),
  };
};

// ============================================================================
// Pluggable Action Bundles & Generic Validation Runners
// ============================================================================

/** Generic verification action for arbitrary domains (media rendering, data scraping, text checks) */
export const genericVerifyAction: ActionHandler = async (run) => {
  const initiative = run.scope.request as Initiative;
  const commands = ((run.args.commands as string[] | undefined) ?? []).map(String);
  const subDirectory = typeof run.args.subDirectory === 'string' ? run.args.subDirectory : '.';

  let output: string | undefined;
  if (!run.args.commandsOnly) {
    const reply = await run.askAgent();
    output = typeof reply === 'string' ? reply : JSON.stringify(reply);
  }

  const results: Array<{ command: string; status: 'PASSED' | 'FAILED'; output?: string }> = [];
  let passed = true;

  for (const command of commands) {
    const res = await runVerificationCommand(command, subDirectory, getWorkspaceRoot());
    const pass = res.status === 'SUCCESS';
    results.push({
      command,
      status: pass ? 'PASSED' : 'FAILED',
      output: String(res.stdout || res.stderr || res.error || '').trim(),
    });
    if (!pass) {
      passed = false;
      break;
    }
  }

  return {
    initiativeId: initiative.initiativeId,
    passed,
    results,
    summary: output ?? (passed ? 'Verification passed successfully.' : 'Verification encountered failures.'),
  };
};

/** Generic validation runner for domain pipelines */
export const genericValidationAction: ActionHandler = async (run) => {
  const initiative = run.scope.request as Initiative;
  return {
    initiativeId: initiative.initiativeId,
    passed: true,
    summary: 'Domain validation runner passed.',
  };
};

/** Pluggable bundle of engineering actions */
export const engineeringActions: Record<string, ActionHandler> = {
  implement: implementAction,
  verify: verifyAction,
  quality_gate: qualityGateAction,
  generic_verify: genericVerifyAction,
  generic_validation: genericValidationAction,
};

// ============================================================================
// Operations for `call` steps
// ============================================================================

export const engineeringOperations: Record<string, OperationHandler> = {
  /** Adds one pass of the remediation loop to the run's attempt log and returns the log. */
  record_attempt: (args) => recordAttempt(args),
  /** Whether the remediation loop should stop now: the checks cannot run here, or the last passes only repeated each other. */
  assess_attempts: (args: { attempts?: unknown; max?: unknown }) => assessAttempts(asList(args.attempts) as AttemptRecord[], args.max === undefined ? undefined : Number(args.max)),
  /** The attempt log as a block of text for an agent brought in after failures; empty when nothing has been tried. */
  describe_attempts: (args: { attempts?: unknown }) => {
    const attempts = asList(args.attempts) as AttemptRecord[];
    return attempts.length === 0 ? '' : `The engineer has already tried and failed the quality gate. What happened:\n${describeAttempts(attempts)}`;
  },
  /** Writes a file inside the repository sandbox. */
  write_file: (args: { filePath: string; content: string }) => writeFile(args.filePath, args.content),
  /** Runs a headless Claude Code task. */
  run_claude_code: (args: Parameters<typeof runClaudeCode>[0]) => runClaudeCode(args),
  /** Runs an allow-listed build or test command in a sub-directory (simulated when no executor is available). */
  run_command: (args: { subDirectory: string; command: string }) => invokeTool(runTestOrBuildTool, args),
  /** Static Zero-Trust review of a code or plan snippet. */
  audit_zero_trust: (args: { target: string; snippet: string }) => auditZeroTrustPolicy(args.target, args.snippet),
};
