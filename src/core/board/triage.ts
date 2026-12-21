/**
 * Which backlog ideas a person could put away: the ones nobody has touched for a long time and that serve no goal, and the ones
 * that repeat an older idea.
 *
 * This only suggests. Nothing here changes a task: archiving is the person's click (`BoardService.archive`), and an archived task
 * is kept and can be restored. The rules are plain text and dates rather than a model's judgment, so a flag always has a reason a
 * person can check, and a small model's misreading cannot hide work. Only `backlog` tasks are ever flagged, and never one the
 * operator marked high impact or high priority, one that has follow-up tasks, or one a goal made.
 */
import { createHash } from 'node:crypto';
import type { BoardGoal, BoardTask, TriageFlag } from './types.js';

const DAY_MS = 86_400_000;

export interface TriageOptions {
  now: number;
  /** A backlog task untouched this long may be stale. Default 30 days. */
  staleAfterDays?: number;
  /** Text overlap (0 to 1) from which two tasks of one profile count as the same idea. Default 0.7. */
  duplicateAt?: number;
  /** Flags returned, strongest first. Default 20. */
  limit?: number;
}

const STOP_WORDS = new Set(
  'the and for with that this from into onto are was were will would should could can not but all any new add use using make get set has have had its our your you them they then than when what which who how why where while also about over under more most some such each per via'.split(' ')
);

/** The words a task says, lower-case, without filler. */
export function wordsOf(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

const overlap = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
};

/** What a flag was made from: when the task is edited, a dismissed flag may come back. */
export const triageBasis = (task: Pick<BoardTask, 'title' | 'description'>, kind: TriageFlag['kind']): string =>
  createHash('sha256').update(`${kind}\n${task.title}\n${task.description}`).digest('hex').slice(0, 16);

const touchedAt = (task: BoardTask): number => Date.parse(task.updatedAt) || Date.parse(task.createdAt) || 0;

/** Suggestions for the backlog of `tasks` (every status: follow-ups and goals are looked up in all of them). */
export function triageBacklog(tasks: BoardTask[], goals: BoardGoal[], options: TriageOptions): TriageFlag[] {
  const staleMs = (options.staleAfterDays ?? 30) * DAY_MS;
  const duplicateAt = options.duplicateAt ?? 0.7;
  const limit = options.limit ?? 20;

  const backlog = tasks.filter((t) => t.status === 'backlog' && !t.external);
  const hasChildren = new Set(tasks.map((t) => t.parentTaskId).filter((id): id is string => Boolean(id)));
  const activeGoals = goals.filter((g) => g.status === 'active');
  const goalWords = activeGoals.map((g) => wordsOf(`${g.title} ${g.objective}`));

  const flags = new Map<string, TriageFlag>();
  const protectedFromStale = (t: BoardTask) => t.highImpact || t.priority >= 2 || Boolean(t.goalId) || hasChildren.has(t.id);
  const wordsByTask = new Map(backlog.map((t) => [t.id, wordsOf(`${t.title} ${t.title} ${t.description}`)]));

  // Repeats: the newer one is flagged, the older is the one kept.
  // Inverted token index per app avoids O(B^2) all-pairs comparison on large backlogs.
  const oldestFirst = [...backlog].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  const tokenIndexByApp = new Map<string, Map<string, number[]>>();
  for (let idx = 0; idx < oldestFirst.length; idx++) {
    const task = oldestFirst[idx];
    let appIdx = tokenIndexByApp.get(task.app);
    if (!appIdx) tokenIndexByApp.set(task.app, (appIdx = new Map()));
    const words = wordsByTask.get(task.id)!;

    // Only check earlier tasks in the same app that share at least one token
    if (!flags.has(task.id) && !task.highImpact && !task.goalId && !hasChildren.has(task.id)) {
      const candidateIndices = new Set<number>();
      for (const w of words) {
        const list = appIdx.get(w);
        if (list) for (const prevIdx of list) candidateIndices.add(prevIdx);
      }
      const sortedCandidates = [...candidateIndices].sort((a, b) => a - b);
      for (const prevIdx of sortedCandidates) {
        const kept = oldestFirst[prevIdx];
        const score = overlap(wordsByTask.get(kept.id)!, words);
        if (score < duplicateAt) continue;
        flags.set(task.id, {
          taskId: task.id,
          title: task.title,
          app: task.app,
          kind: 'duplicate',
          reason: `Reads like a repeat of ${kept.id} "${kept.title.slice(0, 80)}" (${Math.round(score * 100)}% of the same words), which is older.`,
          duplicateOf: kept.id,
          score: Math.round(score * 100) / 100,
        });
        break;
      }
    }

    for (const w of words) {
      let list = appIdx.get(w);
      if (!list) appIdx.set(w, (list = []));
      list.push(idx);
    }
  }

  // Forgotten: old, untouched, nothing depends on it, and no active goal is about the same thing
  for (const task of backlog) {
    if (flags.has(task.id) || protectedFromStale(task)) continue;
    const idleMs = options.now - touchedAt(task);
    if (idleMs < staleMs) continue;
    const words = wordsByTask.get(task.id)!;
    const related = goalWords.reduce((best, g) => Math.max(best, overlap(words, g)), 0);
    if (related >= 0.15) continue;
    const days = Math.floor(idleMs / DAY_MS);
    const goalNote = activeGoals.length ? `nothing in common with the ${activeGoals.length} active goal${activeGoals.length === 1 ? '' : 's'}` : 'no active goal to serve';
    flags.set(task.id, {
      taskId: task.id,
      title: task.title,
      app: task.app,
      kind: 'stale',
      reason: `Untouched for ${days} days, ${goalNote}, and no follow-up work depends on it.`,
      // 30 days is the threshold, three times that is as sure as this rule gets
      score: Math.round(Math.min(1, idleMs / (staleMs * 3)) * 100) / 100,
    });
  }

  return [...flags.values()].sort((a, b) => b.score - a.score || a.taskId.localeCompare(b.taskId)).slice(0, limit);
}
