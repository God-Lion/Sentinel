/**
 * Pure intake readiness assessment, structured field extraction, risk detection,
 * and clarification/task description formatting helpers.
 */
import { getA2ARuntime } from '../a2a/state.js';
import type { Placement } from '../a2a/task_placement.js';
import { calculateEntropyScore } from '../config/bascule.js';
import { extractExplicitPaths } from './intake_enrichment.js';
import type { IntakeDraft, IntakeMissingField } from './intake_store.js';

const CANCEL_REGEX = /^(?:cancel|never\s*mind|forget\s+it|discard|abort|drop\s+it|no\s+thanks|stop\s+draft)\W*$/i;
const CONFIRM_REGEX = /^(?:confirm|yes|yep|yeah|go\s+ahead|proceed|create\s+(?:it|task)|looks\s+good|ship\s+it|do\s+it|sounds\s+good|ok\s+create|approved)\W*$/i;

const HIGH_IMPACT_REGEX =
  /\b(?:auth(?:entication|orization)?|jwt|oauth|pkce|token|session|security|cryptograph\w*|key\s+rotation|access\s+control|zsp|zero-?trust|permissions?|compliance|soc2|hipaa|pci|billing|payment|ledger|migration|drop\s+table|production\s+deploy|delete\s+all)\b/i;

const OUTCOME_DELIVERABLE_REGEX =
  /\b(?:to\s+(?:use|support|return|handle|docker|signed|express|prevent|enable|enforce|pass|validate|authenticate)|migrate\b.*\bto\b|deploy\b.*\bto\b|add\b.*\bto\b|inspect\b.*\b(?:src|modules?|files?)|reconcile\b.*\bagainst\b|break\b.*\binto\b|implement\b.*\b(?:with|for|in)\b|design\b.*\barchitecture\b)\b/i;

const VAGUE_DEFECT_REGEX =
  /\b(?:fix|debug|resolve|repair|solve)\b.*\b(?:bug|issue|error|problem|broken|crash|thing|it)\b/i;

const SHORT_VAGUE_VERB_REGEX =
  /^(?:please\s+)?(?:fix|improve|optimize|clean\s*up|refactor|update|change|check|look\s+at|help\s+with|work\s+on|do\s+something)\b/i;

/** Returns true when a follow-up message explicitly cancels a pending intake draft. */
export function isIntakeCancel(text: string): boolean {
  return CANCEL_REGEX.test(text.trim());
}

/** Returns true when a follow-up message explicitly confirms creating the pending draft. */
export function isIntakeConfirm(text: string): boolean {
  return CONFIRM_REGEX.test(text.trim());
}

/** Detects whether a scoped request touches high-impact domains or a sensitive profile. */
export function detectHighImpact(
  text: string,
  targetApp?: string,
  escalatedToFrontier = false
): { isHighImpact: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (HIGH_IMPACT_REGEX.test(text)) {
    reasons.push('touches security, authentication, access control, compliance, or data integrity');
  }
  if (escalatedToFrontier) {
    reasons.push('triggered frontier cognitive load / blast-radius gating');
  }
  if (targetApp) {
    try {
      const entry = getA2ARuntime()?.registry?.()?.get?.(targetApp);
      if (entry?.access?.sensitive) {
        reasons.push(`target profile "${targetApp}" is marked sensitive in profiles/registry.yaml`);
      }
    } catch {
      // Optional registry lookup
    }
  }
  return { isHighImpact: reasons.length > 0, reasons };
}

/** Extracts target files, directory, acceptance criteria, and constraints from text. */
export function extractStructuredFields(
  text: string,
  options: { multilineOutcome?: boolean } = {}
): {
  targetFiles: string[];
  targetDirectory: string;
  acceptanceCriteria: string[];
  constraints: string[];
} {
  const explicitPaths = extractExplicitPaths(text);
  const backtickPaths = Array.from((text || '').matchAll(/`([\w./-]+\.[a-z0-9]+)`/gi), (m) => m[1]);
  const targetFiles = [...new Set([...explicitPaths, ...backtickPaths])];

  let targetDirectory = 'src';
  const firstPath = targetFiles[0];
  if (firstPath) {
    if (!/\.[a-z0-9]+$/i.test(firstPath)) {
      targetDirectory = firstPath.replace(/\/+$/, '');
    } else if (firstPath.includes('/')) {
      targetDirectory = firstPath.slice(0, firstPath.lastIndexOf('/')) || 'src';
    }
  }

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const clauses = text.split(/[\n;]+/).map((c) => c.trim()).filter(Boolean);
  const acceptanceCriteria: string[] = [];
  const constraints: string[] = [];

  for (const clause of clauses) {
    if (/^(?:acceptance(?:\s+criteria)?|expected(?:\s+result)?|done\s+when)\s*:/i.test(clause)) {
      acceptanceCriteria.push(clause.replace(/^(?:acceptance(?:\s+criteria)?|expected(?:\s+result)?|done\s+when)\s*:\s*/i, '').trim());
    } else if (/\b(?:must\s+return|should\s+return|returns?\s+\d{3}|unit\s+tests?\s+pass|tests?\s+pass)\b/i.test(clause)) {
      acceptanceCriteria.push(clause);
    }
    if (/^(?:constraints?|guardrails?)\s*:/i.test(clause) || /\b(?:without\s+breaking|must\s+not|do\s+not|backward[- ]compatible|only\s+touch|read-only)\b/i.test(clause)) {
      constraints.push(clause.replace(/^(?:constraints?|guardrails?)\s*:\s*/i, '').trim());
    }
  }

  if (options.multilineOutcome !== false && acceptanceCriteria.length === 0 && lines.length > 1) {
    const rest = lines.slice(1).join(' ').trim();
    if (rest.split(/\s+/).length >= 3) acceptanceCriteria.push(rest);
  }

  return { targetFiles, targetDirectory, acceptanceCriteria, constraints };
}

/** Assesses whether a request has enough scope and clarity to create a board task immediately. */
export function assessIntakeReadiness(input: {
  text: string;
  title: string;
  description: string;
  source: 'initiative' | 'convert_to_task';
  placement: Placement;
  synthesized?: boolean;
  targetDirectory?: string;
  multilineOutcome?: boolean;
}): {
  ready: boolean;
  missing: IntakeMissingField[];
  structured: ReturnType<typeof extractStructuredFields>;
} {
  const structured = extractStructuredFields(input.text, { multilineOutcome: input.multilineOutcome });
  const combined = `${input.title} ${input.description} ${input.text}`.trim();
  const words = combined.split(/\s+/).filter(Boolean);
  const entropy = calculateEntropyScore(input.text);

  const hasExplicitFileOrPath =
    structured.targetFiles.length > 0 ||
    Boolean(input.targetDirectory && input.targetDirectory !== 'src') ||
    /`[a-zA-Z0-9_./-]+\.[a-z0-9]+`/.test(combined);
  const hasAcceptanceOrOutcome =
    structured.acceptanceCriteria.length > 0 ||
    OUTCOME_DELIVERABLE_REGEX.test(combined) ||
    (input.synthesized === true && input.description.trim().split(/\s+/).length >= 6);

  const isVagueDefect = VAGUE_DEFECT_REGEX.test(input.text) && !hasExplicitFileOrPath && !hasAcceptanceOrOutcome;
  const isShortVague =
    words.length <= 6 && !hasExplicitFileOrPath && !hasAcceptanceOrOutcome && SHORT_VAGUE_VERB_REGEX.test(input.text.trim());
  const isHighEntropy = entropy >= 0.65 && !hasExplicitFileOrPath && structured.acceptanceCriteria.length === 0;
  const isThinConvert = input.source === 'convert_to_task' && words.length < 4 && !hasExplicitFileOrPath && !hasAcceptanceOrOutcome;

  const missing: IntakeMissingField[] = [];
  if (input.placement.kind === 'ask') {
    missing.push('target_profile');
  }
  if (isVagueDefect || isShortVague || isHighEntropy || isThinConvert) {
    if (!hasExplicitFileOrPath) missing.push('target_files');
    if (!hasAcceptanceOrOutcome) missing.push('acceptance_criteria');
  }

  return { ready: missing.length === 0, missing, structured };
}

/** Builds targeted clarifying questions grounded in workspace/graph enrichment and risk. */
export function buildClarifyingQuestions(
  draft: Pick<IntakeDraft, 'missing' | 'profileQuestion' | 'candidateProfiles' | 'enrichment' | 'isHighImpact' | 'highImpactReasons'>
): string[] {
  const questions: string[] = [];

  if (draft.missing.includes('target_profile')) {
    const base = draft.profileQuestion || 'Which profile should handle this task?';
    const opts = draft.candidateProfiles?.length ? ` (reply with @<profile> or one of: ${draft.candidateProfiles.join(', ')})` : '';
    questions.push(`${base}${opts}`);
  }

  if (draft.missing.includes('target_files')) {
    const hints = [
      ...draft.enrichment.workspaceFiles.slice(0, 3),
      ...draft.enrichment.graphHits.map((g) => (g.file ? `${g.label} (${g.file})` : g.label)).slice(0, 2),
    ];
    const hintText = hints.length > 0 ? ` Relevant candidates found: ${hints.join(', ')}.` : '';
    questions.push(`Which file(s), module, or flow should this target?${hintText}`);
  }

  if (draft.missing.includes('acceptance_criteria')) {
    questions.push('What specific behavior is failing or desired, and what acceptance criteria define "done" (e.g. expected output or tests)?');
  }

  if (draft.isHighImpact && questions.length < 3) {
    questions.push(`This looks high-impact (${draft.highImpactReasons[0] ?? 'sensitive domain'}). Are there any rollout constraints or non-goals to enforce?`);
  }

  return questions.slice(0, 3);
}

/** Formats a concise clarifying reply without writing anything to the board. */
export function formatClarifyingReply(draft: IntakeDraft): { text: string; markdown: string } {
  const lines: string[] = [
    `Before I create a board task for **"${draft.title}"**, please clarify a couple of details:`,
    '',
    ...draft.clarifyingQuestions.map((q, idx) => `${idx + 1}. ${q}`),
  ];

  if (draft.enrichment.relatedTasks.length > 0) {
    lines.push('', 'Related board tasks:');
    for (const t of draft.enrichment.relatedTasks) {
      lines.push(`- \`${t.id}\`: ${t.title} [${t.status}]`);
    }
  }
  if (draft.enrichment.activeRun) {
    lines.push('', `Active run: "${draft.enrichment.activeRun.title}"${draft.enrichment.activeRun.taskId ? ` [${draft.enrichment.activeRun.taskId}]` : ''}`);
  }

  lines.push('', 'Reply with those details to scope and queue the task, say `confirm` to create it as-is, or `cancel` to discard.');
  const markdown = lines.join('\n');
  const text = markdown.replace(/\*\*/g, '');
  return { text, markdown };
}

/** Produces a normalized task description preserving original details plus resolved scope, criteria, and risk. */
export function buildNormalizedDescription(draft: IntakeDraft): string {
  const parts: string[] = [draft.description.trim() || draft.title];
  const lower = parts[0].toLowerCase();

  if ((draft.targetFiles.length > 0 || draft.targetDirectory !== 'src') && !lower.includes('## scope')) {
    const scopeLines = [
      '## Scope & Target',
      `- Target Directory: ${draft.targetDirectory}`,
      ...(draft.targetFiles.length > 0 ? [`- Target Files: ${draft.targetFiles.join(', ')}`] : []),
      ...(draft.targetProfile ? [`- Target Profile: ${draft.targetProfile}`] : []),
    ];
    parts.push(scopeLines.join('\n'));
  }

  if (draft.acceptanceCriteria.length > 0 && !lower.includes('acceptance criteria')) {
    parts.push(['## Acceptance Criteria', ...draft.acceptanceCriteria.map((c) => `- ${c}`)].join('\n'));
  }

  if ((draft.isHighImpact || draft.constraints.length > 0) && !lower.includes('## constraints')) {
    const riskLines = [
      '## Constraints & Risk',
      `- isHighImpact: ${draft.isHighImpact}`,
      ...(draft.highImpactReasons.length > 0 ? [`- Risk Notes: ${draft.highImpactReasons.join('; ')}`] : []),
      ...draft.constraints.map((c) => `- Constraint: ${c}`),
    ];
    parts.push(riskLines.join('\n'));
  }

  if ((draft.enrichment.graphHits.length > 0 || draft.enrichment.workspaceFiles.length > 0) && !lower.includes('## codebase context')) {
    const ctxLines = ['## Codebase Context'];
    if (draft.enrichment.workspaceFiles.length > 0) {
      ctxLines.push(`- Workspace Files: ${draft.enrichment.workspaceFiles.join(', ')}`);
    }
    if (draft.enrichment.graphHits.length > 0) {
      ctxLines.push(`- Graph Symbols: ${draft.enrichment.graphHits.map((g) => (g.file ? `${g.label} (${g.file})` : g.label)).join(', ')}`);
    }
    parts.push(ctxLines.join('\n'));
  }

  return parts.join('\n\n');
}
