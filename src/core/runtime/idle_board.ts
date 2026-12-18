/**
 * Board grooming for the quiet hours: a brief for every idea waiting in the backlog, so the operator returns to something
 * they can decide on instead of a bare title.
 *
 * The architect (the larger local model) reads a backlog task and writes down what it would involve: a one-line summary, the
 * steps, the files it is likely to touch, how risky it looks and why, and what a person would have to settle first. The brief is
 * kept beside the board, never in it: the task's title, description, priority and assignee are the operator's, a small model's
 * reading must not rewrite them, and nothing here moves a task to To Do or starts it. Deciding stays with the person.
 *
 * Only what the task says is used. The brief is marked as automatic and unverified, and a task the operator flagged as high
 * impact is never rated lower than high, whatever the model says.
 */
import { createHash } from 'node:crypto';
import type { BoardTask, BriefRisk, TaskBrief, TaskBriefListing } from '../board/types.js';
import type { IdleJob } from './idle_work.js';
import { IdleStateStore } from './idle_store.js';
import { parseJsonObject, type LocalModelCall } from './idle_jobs.js';
import { yieldForThermals } from '../config/hardware.js';

const RISKS: readonly BriefRisk[] = ['low', 'medium', 'high'];

export type { BriefRisk, TaskBrief, TaskBriefListing };

export const BRIEFS = 'board-brief';
const ATTEMPTS = 'board-brief-attempts';
/** Tries a task gets when the model's answer cannot be used, before it is left alone until it changes. */
const MAX_ATTEMPTS = 2;
const MAX_DESCRIPTION_SHOWN = 2500;

export const basisOf = (task: Pick<BoardTask, 'title' | 'description'>): string =>
  createHash('sha256').update(`${task.title}\n${task.description}`).digest('hex').slice(0, 16);

const short = (value: unknown, max: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const list = (value: unknown, items: number, max: number): string[] =>
  Array.isArray(value) ? value.map((v) => short(v, max)).filter(Boolean).slice(0, items) : [];

export const GROOMING_SYSTEM =
  'You prepare a decision brief for a software task that nobody has started, so a person can decide quickly. ' +
  'Reply with one JSON object and nothing else: ' +
  '{"summary": one sentence on what the task is, ' +
  '"risk": "low", "medium" or "high", "riskReason": one sentence, ' +
  '"steps": up to 6 short steps, "likelyFiles": file paths the task text names or clearly implies, ' +
  '"openQuestions": what a person would have to settle before work starts}. ' +
  'Use only what the task says. Do not invent file names, systems or requirements it does not mention. ' +
  'Rate risk high when the task touches authentication, payments, data deletion, migrations, security settings or production.';

export const groomingPrompt = (task: BoardTask): string =>
  [
    `Title: ${task.title}`,
    `Priority: ${['low', 'normal', 'high'][task.priority] ?? 'normal'}`,
    task.highImpact ? 'The operator flagged this task as high impact.' : '',
    task.targetDirectory ? `Target directory: ${task.targetDirectory}` : '',
    `Description:\n${task.description.slice(0, MAX_DESCRIPTION_SHOWN)}`,
  ]
    .filter(Boolean)
    .join('\n');

/** A brief from a model's answer, or undefined when the answer has no usable summary and risk. */
export function briefFrom(task: BoardTask, answer: Record<string, unknown> | undefined, now: number): TaskBrief | undefined {
  const summary = short(answer?.summary, 300);
  const rated = String(answer?.risk ?? '').toLowerCase() as BriefRisk;
  if (!summary || !RISKS.includes(rated)) return undefined;
  // The operator's own flag outranks the model's reading
  const risk: BriefRisk = task.highImpact ? 'high' : rated;
  return {
    taskId: task.id,
    title: task.title,
    basis: basisOf(task),
    risk,
    riskReason: short(answer?.riskReason, 300) || (task.highImpact ? 'The operator flagged this task as high impact.' : ''),
    summary,
    steps: list(answer?.steps, 6, 200),
    likelyFiles: list(answer?.likelyFiles, 8, 200),
    openQuestions: list(answer?.openQuestions, 5, 200),
    preparedAt: now,
    origin: 'automatic',
  };
}

export interface BoardGroomingOptions {
  /** The tasks waiting in the backlog, newest first or in any order. */
  backlog: () => BoardTask[];
  architect: LocalModelCall;
  /** Optional fast secondary model for read-only backlog grooming (falls back to `architect` on error or unusable JSON). */
  scout?: LocalModelCall;
  /** Force routing grooming to `scout` (true) or `architect` (false); unset follows `GROOMING_SLM_PROVIDER` (default: auto -> scout when provided). */
  preferSecondary?: boolean;
  store: IdleStateStore;
  /** Tasks written up per run. Default 2: a unit small enough to be thrown away. */
  batch?: number;
  cooldownMs?: number;
  now?: () => number;
}

/** Whether read-only board grooming should offload to the secondary SLM (with fallback to primary). */
export function groomingPrefersSecondary(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.GROOMING_SLM_PROVIDER || 'auto').trim().toLowerCase();
  if (v === 'primary' || v === 'lmstudio' || v === 'colibri') return false;
  if (v === 'secondary' || v === 'ollama') return true;
  const sec = (env.SECONDARY_SLM_MODEL || '').trim();
  return Boolean(sec && !/^(off|false|0|none)$/i.test(sec));
}

export function createBoardGroomingJob(options: BoardGroomingOptions): IdleJob {
  const { store } = options;
  const clock = options.now ?? Date.now;
  const useScout = Boolean(options.scout) && (options.preferSecondary ?? groomingPrefersSecondary());
  const attemptKey = (task: BoardTask) => `${task.id}:${basisOf(task)}`;

  /** Backlog tasks with no brief for what they say now, and not given up on. */
  const pending = (): BoardTask[] =>
    options
      .backlog()
      .filter((t) => t.status === 'backlog' && store.get<TaskBrief>(BRIEFS, t.id)?.basis !== basisOf(t) && (store.get<number>(ATTEMPTS, attemptKey(t)) ?? 0) < MAX_ATTEMPTS);

  return {
    id: 'board-grooming',
    engine: useScout ? 'scout' : 'architect',
    cooldownMs: options.cooldownMs ?? 120_000,
    due: () => pending().length > 0,
    async run({ signal, log }) {
      let written = 0;
      let unusable = 0;
      for (const task of pending().slice(0, options.batch ?? 2)) {
        if (signal.aborted) break;
        const prompt = groomingPrompt(task);
        let brief: TaskBrief | undefined;
        let usedEngine: 'secondary' | 'primary' = useScout ? 'secondary' : 'primary';

        if (useScout && options.scout) {
          try {
            brief = briefFrom(task, parseJsonObject(await options.scout(GROOMING_SYSTEM, prompt, signal)), clock());
          } catch (err) {
            if (signal.aborted) break;
            log(`${task.id}: secondary grooming failed (${(err as Error)?.message || err}); falling back to primary`);
          }
          if (!brief && !signal.aborted) {
            usedEngine = 'primary';
            brief = briefFrom(task, parseJsonObject(await options.architect(GROOMING_SYSTEM, prompt, signal)), clock());
          }
        } else {
          brief = briefFrom(task, parseJsonObject(await options.architect(GROOMING_SYSTEM, prompt, signal)), clock());
        }

        if (!brief) {
          // An answer that cannot be used is not retried for ever: twice, then the task is left until its text changes
          store.put(ATTEMPTS, attemptKey(task), (store.get<number>(ATTEMPTS, attemptKey(task)) ?? 0) + 1);
          unusable++;
          continue;
        }
        store.put(BRIEFS, task.id, brief);
        written++;
        log(`${task.id}: brief written via ${usedEngine}, risk ${brief.risk}`);
        await yieldForThermals(signal);
      }
      store.prune(BRIEFS, 500);
      store.prune(ATTEMPTS, 500);
      return `${written} brief(s) written${unusable ? `, ${unusable} answer(s) unusable` : ''}`;
    },
  };
}

/** The briefs, newest first, for the API. A brief for a task that changed since is marked stale instead of dropped. */
export function listBriefs(store: IdleStateStore, tasks: BoardTask[], limit = 50): TaskBriefListing[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return store.list<TaskBrief>(BRIEFS, limit).map(({ value }) => {
    const task = byId.get(value.taskId);
    return { ...value, stale: task ? basisOf(task) !== value.basis : true, status: task?.status ?? 'gone' };
  });
}
