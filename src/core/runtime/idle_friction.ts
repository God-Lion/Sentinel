/**
 * Evidence-backed friction synthesis for quiet hours.
 *
 * Normalizes recurring lessons, repeated failures, and repeated manual tasks into compact
 * `FrictionEvidence` clusters before calling any model. Validated proposals are filed strictly
 * into the Backlog (never auto-executed) and deduplicated against existing board tasks and `idle.db`.
 */
import { createHash } from 'node:crypto';
import type { BoardTask } from '../board/types.js';
import type { Lesson, LessonStore } from '../memory/lessons.js';
import { frictionBacklogCard, validateAutomationProposal } from '../entity/ideation.js';
import { clusterLessons } from './idle_dream.js';
import { parseJsonObject, type LocalModelCall } from './idle_jobs.js';
import type { IdleStateStore } from './idle_store.js';
import type { IdleJob } from './idle_work.js';

export type FrictionKind = 'lesson' | 'failure' | 'repeat_task';

export interface FrictionEvidence {
  clusterKey: string;
  kind: FrictionKind;
  count: number;
  evidenceIds: string[];
  files: string[];
  summary: string;
  fingerprint: string;
}

const FRICTION_SETTLED = 'friction-settled';
const DEFAULT_MIN_LESSONS = 3;
const DEFAULT_MIN_FAILURES = 2;
const DEFAULT_MIN_REPEAT_TASKS = 3;

const normalizeTarget = (raw: string): string =>
  raw.toLowerCase().replace(/[^a-z0-9/_.-]+/g, ' ').trim().slice(0, 120);

export function frictionFingerprint(kind: FrictionKind, normalizedTarget: string, files: readonly string[]): string {
  const sorted = [...new Set(files.map((f) => f.replace(/\\/g, '/').trim().toLowerCase()).filter(Boolean))].sort();
  return createHash('sha256').update(`${kind}|${normalizeTarget(normalizedTarget)}|${sorted.join(',')}`).digest('hex').slice(0, 16);
}

export interface DetectFrictionInput {
  lessons?: readonly Lesson[];
  tasks?: readonly BoardTask[];
  minLessons?: number;
  minFailures?: number;
  minRepeatTasks?: number;
}

/** Normalizes recurring lessons, failed tasks, and repeated manual tasks into compact evidence records. */
export function detectFrictionSignals(input: DetectFrictionInput): FrictionEvidence[] {
  const minLessons = input.minLessons ?? DEFAULT_MIN_LESSONS;
  const minFailures = input.minFailures ?? DEFAULT_MIN_FAILURES;
  const minRepeatTasks = input.minRepeatTasks ?? DEFAULT_MIN_REPEAT_TASKS;
  const signals: FrictionEvidence[] = [];

  for (const [key, members] of clusterLessons(input.lessons ?? [])) {
    if (members.length < minLessons) continue;
    const files = [...new Set(members.flatMap((l) => l.files ?? []))].slice(0, 8);
    signals.push({
      clusterKey: `lesson:${key}`,
      kind: 'lesson',
      count: members.length,
      evidenceIds: members.map((l) => `lesson:${l.id}`),
      files,
      summary: members.slice(0, 4).map((l) => l.text).join(' | ').slice(0, 500),
      fingerprint: frictionFingerprint('lesson', key, files),
    });
  }

  const tasks = input.tasks ?? [];
  const failedGroups = new Map<string, BoardTask[]>();
  const repeatGroups = new Map<string, BoardTask[]>();

  for (const t of tasks) {
    const normTitle = normalizeTarget(t.title);
    if (!normTitle) continue;
    if (t.status === 'failed') {
      const target = normalizeTarget(t.targetDirectory && t.targetDirectory !== 'src' ? `${t.targetDirectory}:${normTitle}` : normTitle);
      failedGroups.set(target, [...(failedGroups.get(target) ?? []), t]);
    }
    if (t.status !== 'archived' && t.origin === 'human') {
      repeatGroups.set(normTitle, [...(repeatGroups.get(normTitle) ?? []), t]);
    }
  }

  for (const [target, group] of failedGroups) {
    if (group.length < minFailures) continue;
    signals.push({
      clusterKey: `failure:${target}`,
      kind: 'failure',
      count: group.length,
      evidenceIds: group.map((t) => t.id),
      files: [],
      summary: group.slice(0, 3).map((t) => `${t.id}: ${t.title}${t.note ? ` (${t.note.slice(0, 120)})` : ''}`).join(' | ').slice(0, 500),
      fingerprint: frictionFingerprint('failure', target, []),
    });
  }

  for (const [target, group] of repeatGroups) {
    if (group.length < minRepeatTasks) continue;
    signals.push({
      clusterKey: `repeat_task:${target}`,
      kind: 'repeat_task',
      count: group.length,
      evidenceIds: group.map((t) => t.id),
      files: [],
      summary: `Repeated manual task "${group[0].title}" (${group.length}x)`,
      fingerprint: frictionFingerprint('repeat_task', target, []),
    });
  }

  return signals.sort((a, b) => b.count - a.count);
}

const FRICTION_SYSTEM =
  'You turn a recurring operational friction cluster into one concrete automation proposal for a software team backlog. ' +
  'Reply with one JSON object only: {"skip": true} if no safe automation is justified, otherwise ' +
  '{"title": under 90 chars, "trigger": when it runs, "automation": what it automates, "acceptanceCheck": how to verify it works, ' +
  '"evidence": {"lessonIds": [...], "taskIds": [...], "files": [...]}}. ' +
  'Cite ONLY IDs and file paths given in the evidence below. Never invent files, modules, or task IDs.';

export interface FrictionSynthesisOptions {
  lessons: () => LessonStore;
  tasks: () => BoardTask[];
  createBacklogTask: (card: { title: string; description: string; status: 'backlog' }) => unknown;
  architect: LocalModelCall;
  store: IdleStateStore;
  workspaceRoot?: string;
  cooldownMs?: number;
}

export function createFrictionSynthesisJob(options: FrictionSynthesisOptions): IdleJob {
  const settledKey = (ev: FrictionEvidence) => `${ev.fingerprint}:${ev.count}`;

  const collectSignals = (): { signals: FrictionEvidence[]; tasks: BoardTask[] } => {
    const tasks = options.tasks();
    const lessons: Lesson[] = [];
    const lessonStore = options.lessons();
    for (const ws of lessonStore.workspaces()) lessons.push(...lessonStore.recent(ws, 50));
    return { signals: detectFrictionSignals({ lessons, tasks }), tasks };
  };

  const isAlreadyFiled = (ev: FrictionEvidence, tasks: readonly BoardTask[]): boolean =>
    options.store.has(FRICTION_SETTLED, settledKey(ev)) ||
    tasks.some((t) => t.description.includes(`<!-- friction:${ev.fingerprint} -->`));

  const pending = (): FrictionEvidence[] => {
    const { signals, tasks } = collectSignals();
    return signals.filter((ev) => !isAlreadyFiled(ev, tasks));
  };

  return {
    id: 'friction-synthesis',
    engine: 'architect',
    cooldownMs: options.cooldownMs ?? 60 * 60_000,
    due: () => pending().length > 0,
    run: async ({ signal }) => {
      const target = pending()[0];
      if (!target) return 'no pending friction clusters';

      const allowedLessonIds = new Set(target.evidenceIds.filter((id) => id.startsWith('lesson:')));
      const allowedTaskIds = new Set(target.evidenceIds.filter((id) => !id.startsWith('lesson:')));

      const prompt = [
        `Friction kind: ${target.kind} (${target.count} occurrences)`,
        `Cluster: ${target.clusterKey}`,
        `Evidence IDs: ${target.evidenceIds.join(', ')}`,
        target.files.length ? `Files: ${target.files.join(', ')}` : 'Files: (none)',
        `Summary: ${target.summary}`,
      ].join('\n');

      const raw = await options.architect(FRICTION_SYSTEM, prompt, signal);
      const parsed = parseJsonObject(raw);
      const proposal = validateAutomationProposal(parsed, {
        workspaceRoot: options.workspaceRoot,
        allowedLessonIds,
        allowedTaskIds,
      });

      options.store.put(FRICTION_SETTLED, settledKey(target), {
        fingerprint: target.fingerprint,
        filed: Boolean(proposal),
        at: Date.now(),
      });
      options.store.prune(FRICTION_SETTLED, 2000);

      if (!proposal) return `skipped friction cluster ${target.clusterKey} (unverified or no automation justified)`;

      options.createBacklogTask(frictionBacklogCard(proposal, target.fingerprint));
      return `filed backlog automation proposal "${proposal.title}" for ${target.clusterKey}`;
    },
  };
}
