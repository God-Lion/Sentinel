/**
 * What the task planner is shown after a board task's run: an account of the run, built from facts the board already
 * holds, so the planner judges evidence instead of recalling it. Pure (no I/O); the board gathers the facts.
 */
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { TaskRecord } from './store.js';

const DESCRIPTION_CHARS = 3000;
const SUMMARY_CHARS = 4000;
const FINDING_CHARS = 500;
const FINDINGS_SHOWN = 20;
const OUTPUT_CHARS = 600;
const ARTIFACT_CHARS = 3000;
const ARTIFACTS_SHOWN = 8;
const FILES_SHOWN = 40;
const BOARD_ROWS = 25;
const MEMORY_CHARS = 2000;

/** A document the run saved, as the planner sees it. */
export interface PlannerArtifact {
  artifactId: string;
  title: string;
  tags: string[];
  content: string;
}

export interface PlannerFacts {
  task: Pick<TaskRecord, 'id' | 'title' | 'description' | 'assignee' | 'app' | 'depth'>;
  /** `completed`, or `failed` when the quality gate (or a check) failed it. */
  outcome: 'completed' | 'failed';
  /** The run's report. Read defensively: each application's report carries what its workflow built. */
  report: Record<string, any>;
  artifacts: PlannerArtifact[];
  /** Tasks of the same tree, and what is waiting for someone, so the planner does not ask for what is there. */
  tree: Array<Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee' | 'depth'>>;
  ready: Array<Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee'>>;
  /** Most tasks the planner may propose. */
  maxTasks: number;
  /** What the system remembers that bears on this work (lessons from earlier runs, the owner's preferences, recalled memories), already formatted. */
  memory?: string;
}

const clean = (value: unknown, chars: number): string => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
  const safe = String(sanitizeLogValue(text)).trim();
  return safe.length > chars ? `${safe.slice(0, chars)}\n... (cut)` : safe;
};
const oneLine = (value: unknown, chars: number): string => clean(value, chars).replace(/\s+/g, ' ');
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

const whoOf = (assignee: TaskRecord['assignee']): string => (assignee === null ? 'nobody yet' : assignee.kind === 'team' ? 'the studio team' : assignee.agentId);

/** The account of a finished run, in the order a person would want it: what was asked, what happened, what is wrong, what is on the board. */
export function buildPlannerInput(facts: PlannerFacts): string {
  const { task, report } = facts;
  const lines: string[] = [];

  // 1. Executive Summary Extraction
  const executiveSummary =
    report.executiveSummary ||
    report.summary ||
    report.executiveBrief?.summary ||
    report.executiveBrief?.ceoAssessment ||
    report.prd?.executiveSummary ||
    task.description;

  lines.push(
    '# Executive Digest: Task Completed',
    '',
    `Task ${task.id}: ${oneLine(task.title, 200)}`,
    `Done by: ${whoOf(task.assignee)}. Outcome: ${facts.outcome === 'completed' ? 'finished' : 'failed (the quality gate or a check rejected it, and its changes were reverted)'}.`,
    // What was asked is what the planner judges the run against: the summary says what happened, not whether it was the point
    '',
    '## What was asked',
    clean(task.description, DESCRIPTION_CHARS > 800 ? 800 : DESCRIPTION_CHARS) || '(no description)',
    '',
    '## Executive Summary',
    clean(executiveSummary, 1200) || '(no summary)'
  );

  // What the run left in the workspace, so a follow-up is about files that exist
  const changed = asList(report.mutatedFiles).map(String);
  if (changed.length > 0) {
    lines.push('', '## Files changed', ...changed.slice(0, FILES_SHOWN).map((f) => `- ${oneLine(f, 200)}`));
    if (changed.length > FILES_SHOWN) lines.push(`- ... and ${changed.length - FILES_SHOWN} more`);
  }

  // 2. Structured Quality Gate & Audit Findings
  const gate = report.qualityGateResult as Record<string, any> | undefined;
  const gateFindings = gate ? asList(gate.findings) : [];
  const auditFindings = asList(report.auditFindings || report.findings);
  const allFindings = [...new Set([...gateFindings, ...auditFindings])];

  if (gate || allFindings.length > 0) {
    lines.push('', '## Findings & Error Signals', `Quality Gate Passed: ${gate?.passed === true ? 'yes' : 'no'}.`);
    if (allFindings.length > 0) {
      lines.push('Critical Findings:', ...allFindings.slice(0, 15).map((f) => `- ${oneLine(f, 300)}`));
      if (allFindings.length > 15) lines.push(`- ... and ${allFindings.length - 15} more`);
    } else {
      lines.push('Findings: none (clean execution).');
    }

    const reviewNotes = gate ? asList(gate.reviewNotes) : [];
    if (reviewNotes.length > 0) {
      lines.push('Reviewer Notes:', ...reviewNotes.slice(0, 5).map((n) => `- ${oneLine(n, 200)}`));
    }
  }

  // 3. Risk & Security Mitigations
  const riskMitigations =
    report.riskAndSecurityMitigations ||
    report.leadArchitectureSpec?.riskAndSecurityMitigations ||
    report.spec?.riskAndSecurityMitigations ||
    report.cisoDeliverable?.conditions ||
    report.executiveBrief?.escalations;

  if (riskMitigations) {
    lines.push('', '## Risk & Security Mitigations');
    if (Array.isArray(riskMitigations)) {
      lines.push(...riskMitigations.slice(0, 10).map((r) => `- ${oneLine(r, 300)}`));
    } else {
      lines.push(clean(riskMitigations, 800));
    }
  }

  // 4. Failed Checks
  const failedChecks = asList(report.devOpsDeliverable?.verificationResults).filter((r: any) => r?.status === 'FAILED');
  if (failedChecks.length > 0) {
    lines.push('', '## Verification Failures');
    for (const check of failedChecks as Array<{ command?: string; output?: string }>) {
      lines.push(`- \`${oneLine(check.command, 200)}\`${check.output ? `: ${oneLine(check.output, 300)}` : ''}`);
    }
  }

  // 5. Artifact Abstracts (Summaries only, avoiding cognitive overload)
  if (facts.artifacts.length > 0) {
    lines.push('', '## Saved Artifacts');
    for (const artifact of facts.artifacts.slice(0, ARTIFACTS_SHOWN)) {
      const abstract = clean(artifact.content, 250).replace(/\s+/g, ' ');
      lines.push(`- [${artifact.artifactId}] ${oneLine(artifact.title, 120)}: ${abstract}...`);
    }
    if (facts.artifacts.length > ARTIFACTS_SHOWN) lines.push(`- (${facts.artifacts.length - ARTIFACTS_SHOWN} more artifact(s) not shown)`);
  }

  // 6. What the system remembers: earlier failures of the same kind of work, the owner's standing preferences
  const memory = facts.memory?.trim();
  if (memory) lines.push('', '## What the system remembers', clean(memory, MEMORY_CHARS));

  // 7. Current Board Landscape
  lines.push('', '## The board now');
  const board = (rows: Array<Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee'> & { depth?: number }>) =>
    rows.slice(0, BOARD_ROWS).map((t) => `- ${t.id} [${t.status}] ${oneLine(t.title, 120)} (${whoOf(t.assignee)})`);
  lines.push('Tasks of the same line of work:', ...(facts.tree.length > 0 ? board(facts.tree) : ['- (none)']));
  lines.push('Waiting for someone to pick them up:', ...(facts.ready.length > 0 ? board(facts.ready) : ['- (none)']));

  lines.push(
    '',
    '## Executive Planning Directive',
    `Review the executive digest above. Propose at most ${facts.maxTasks} targeted follow-up task(s), or none if the run completed cleanly or open items are already covered.`
  );
  return lines.filter((line, i, all) => !(line === '' && all[i - 1] === '')).join('\n');
}
