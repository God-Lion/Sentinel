/**
 * What the entity's proactive ideation may do on its own.
 *
 * Two switches, both off unless set:
 *   - `PIPELINE_IDLE_WORK=1` lets the entity think up work while nobody is talking (without it, ideation never starts by itself);
 *   - `PIPELINE_IDLE_AUTO_EXECUTE=1` lets that run go on to build what it thought up, as the team's full pipeline.
 *
 * Without the second one ideation only reads: one analyst looks at the workspace and its proposals are filed in the Backlog
 * for a person to place, so no agent writes code on the entity's own initiative.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluatePath } from '../runtime/change_policy.js';

const ON = /^(1|true|on|yes)$/i;

export interface IdeationSettings {
  /** The entity may start ideation by itself (`PIPELINE_IDLE_WORK`). */
  enabled: boolean;
  /** The ideation run may build what it proposes (`PIPELINE_IDLE_AUTO_EXECUTE`). */
  autoExecute: boolean;
}

export function ideationSettings(env: NodeJS.ProcessEnv = process.env): IdeationSettings {
  return { enabled: ON.test(env.PIPELINE_IDLE_WORK ?? ''), autoExecute: ON.test(env.PIPELINE_IDLE_AUTO_EXECUTE ?? '') };
}

/** Below this quality-gate pass rate the entity stops building on its own initiative, even with `PIPELINE_IDLE_AUTO_EXECUTE` on. */
export const AUTO_EXECUTE_MIN_PASS_RATE = 80;

/**
 * Whether an ideation run may build what it proposes: the switch is on and the recent gate pass rate is healthy.
 * Otherwise the run stays read-only (proposals only) until clean runs lift the rate back, or a person resets the baseline.
 */
export function mayAutoExecute(settings: IdeationSettings, passRate: number): boolean {
  return settings.autoExecute && passRate >= AUTO_EXECUTE_MIN_PASS_RATE;
}

import { createHash } from 'node:crypto';
import type { BoardTask } from '../board/types.js';

/** The archetype that runs one analyst with no write tools and discards anything it changed (`READ_ONLY_INQUIRY` in a profile's routing). */
export const READ_ONLY_ARCHETYPE = 'READ_ONLY_INQUIRY';

/** What the read-only analyst is asked: propose, in words, never build. */
export function readOnlyIdeationBrief(profiles: string): string {
  return [
    'Review the current workspace, recent memories, and active goals. Propose 1-2 new high-value tasks that should be done next to improve or advance the project.',
    'You are read-only: do not change anything and do not start the work. A person decides which proposal goes ahead.',
    `For each proposal give: a short title, what to do and where in the workspace, why it matters, and which profile is best suited to it from this list: [${profiles}].`,
  ].join('\n');
}

/** Stable 16-char SHA-256 content hash for ideation proposals (ignores whitespace/case). */
export function ideationFingerprint(summary: string): string {
  const normalized = (summary || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/** The Backlog card that holds a read-only ideation's proposals. */
export function ideationBacklogCard(summary: string, at: Date): { title: string; description: string; status: 'backlog' } {
  const fp = ideationFingerprint(summary);
  return {
    title: `Ideation proposals ${at.toISOString().slice(0, 16).replace('T', ' ')}`,
    description: `Proposed by the entity's read-only ideation. Nothing here has been started: place the proposals you want, and delete the rest.\n<!-- ideation:${fp} -->\n\n${summary.trim()}`,
    status: 'backlog',
  };
}

const IDEATION_TITLE_RE = /^Ideation proposals\b/i;
const IDEATION_STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'proposed', 'entity', 'read', 'only', 'ideation', 'nothing', 'here', 'started', 'place', 'proposals', 'want', 'delete', 'rest']);

function ideationWords(text: string): Set<string> {
  return new Set(
    (text || '')
      .toLowerCase()
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !IDEATION_STOP.has(w))
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface IdeationDedupeResult {
  duplicateOf?: BoardTask;
  staleToArchive: BoardTask[];
}

/**
 * Checks whether a new ideation summary duplicates an open ideation card (by content hash or Jaccard
 * word overlap) and identifies oldest untouched `backlog` ideation stubs exceeding `maxOpenIdeation`.
 */
export function dedupeIdeationCard(
  summary: string,
  existingTasks: readonly BoardTask[],
  options: { similarityThreshold?: number; maxOpenIdeation?: number } = {}
): IdeationDedupeResult {
  const threshold = options.similarityThreshold ?? 0.6;
  const maxOpen = options.maxOpenIdeation ?? 3;
  const fp = ideationFingerprint(summary);
  const newWords = ideationWords(summary);

  const openIdeation = existingTasks.filter(
    (t) =>
      (t.status === 'backlog' || t.status === 'todo' || t.status === 'running') &&
      (t.createdBy === 'agent:ideation' || IDEATION_TITLE_RE.test(t.title))
  );

  for (const card of openIdeation) {
    const desc = card.description ?? '';
    if (desc.includes(`<!-- ideation:${fp} -->`)) {
      return { duplicateOf: card, staleToArchive: [] };
    }
    if (jaccardSimilarity(newWords, ideationWords(desc)) >= threshold) {
      return { duplicateOf: card, staleToArchive: [] };
    }
  }

  // Only untouched backlog ideation cards (never todo/running/highImpact) are eligible for auto-archival
  const backlogStubs = openIdeation
    .filter((t) => t.status === 'backlog' && !(t as { highImpact?: boolean }).highImpact)
    .sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''));

  const overflow = Math.max(0, backlogStubs.length + 1 - maxOpen);
  return { staleToArchive: backlogStubs.slice(0, overflow) };
}

export interface AutomationProposalEvidence {
  lessonIds: string[];
  taskIds: string[];
  files: string[];
}

export interface AutomationProposal {
  title: string;
  trigger: string;
  automation: string;
  acceptanceCheck: string;
  evidence: AutomationProposalEvidence;
}

export interface ValidateProposalOptions {
  /** When set, every cited file must exist under this root and must not be denied by change policy. */
  workspaceRoot?: string;
  allowedLessonIds?: ReadonlySet<string>;
  allowedTaskIds?: ReadonlySet<string>;
}

const cleanText = (v: unknown, max: number): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanList = (v: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(v) ? [...new Set(v.map((item) => cleanText(item, maxLen)).filter(Boolean))].slice(0, maxItems) : [];

/**
 * Validates an automation proposal against the strict contract:
 * - requires title, trigger, automation, acceptanceCheck
 * - requires non-empty evidence (at least one verified lessonId or taskId)
 * - drops proposals that cite missing workspace files or policy-denied paths
 */
export function validateAutomationProposal(
  raw: Record<string, unknown> | undefined,
  options: ValidateProposalOptions = {},
): AutomationProposal | undefined {
  if (!raw || raw.skip === true) return undefined;
  const title = cleanText(raw.title, 100);
  const trigger = cleanText(raw.trigger, 240);
  const automation = cleanText(raw.automation, 400);
  const acceptanceCheck = cleanText(raw.acceptanceCheck, 240);
  if (!title || !trigger || !automation || !acceptanceCheck) return undefined;

  const ev = (raw.evidence && typeof raw.evidence === 'object' ? raw.evidence : {}) as Record<string, unknown>;
  let lessonIds = cleanList(ev.lessonIds, 10, 40);
  let taskIds = cleanList(ev.taskIds, 10, 40);
  const files = cleanList(ev.files, 10, 200);

  if (options.allowedLessonIds) lessonIds = lessonIds.filter((id) => options.allowedLessonIds!.has(id));
  if (options.allowedTaskIds) taskIds = taskIds.filter((id) => options.allowedTaskIds!.has(id));
  if (lessonIds.length === 0 && taskIds.length === 0) return undefined;

  for (const file of files) {
    if (evaluatePath(file).decision === 'DENY') return undefined;
    if (options.workspaceRoot && !existsSync(resolve(options.workspaceRoot, file))) return undefined;
  }

  return { title, trigger, automation, acceptanceCheck, evidence: { lessonIds, taskIds, files } };
}

/** Formats a validated friction-driven automation proposal into a strictly read-only Backlog card. */
export function frictionBacklogCard(
  proposal: AutomationProposal,
  fingerprint: string,
): { title: string; description: string; status: 'backlog' } {
  const evidenceLines = [
    proposal.evidence.lessonIds.length ? `- Lessons: ${proposal.evidence.lessonIds.join(', ')}` : '',
    proposal.evidence.taskIds.length ? `- Tasks: ${proposal.evidence.taskIds.join(', ')}` : '',
    proposal.evidence.files.length ? `- Files: ${proposal.evidence.files.join(', ')}` : '',
  ].filter(Boolean);

  return {
    title: proposal.title,
    status: 'backlog',
    description: [
      'Proposed from recurring operational friction (read-only synthesis; nothing has been started).',
      '',
      `**Trigger:** ${proposal.trigger}`,
      `**Automation:** ${proposal.automation}`,
      `**Acceptance Check:** ${proposal.acceptanceCheck}`,
      '',
      '**Evidence:**',
      ...evidenceLines,
      '',
      `<!-- friction:${fingerprint} -->`,
    ].join('\n'),
  };
}
