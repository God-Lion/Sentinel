/**
 * Putting backlog ideas away: the suggestions (`triage.ts`), and the person's answer to them. Archiving never deletes, so it is one
 * click and `restore` is one more; a suggestion that is turned down is not made again unless the task is edited.
 */
import { ServiceError } from '../server/initiative_service.js';
import type { BoardStore } from './store.js';
import { triageBacklog, triageBasis, type TriageOptions } from './triage.js';
import { toView } from './views.js';
import type { BoardGoal, BoardTask, TriageFlag } from './types.js';

export interface BacklogGroomingOptions {
  store: BoardStore;
  clock: () => number;
  goals: () => BoardGoal[];
}

export class BacklogGrooming {
  constructor(private readonly options: BacklogGroomingOptions) {}

  private get store(): BoardStore {
    return this.options.store;
  }

  private require(id: string) {
    const task = this.store.get(id);
    if (!task) throw new ServiceError(404, `Unknown task '${id}'`);
    return task;
  }

  /** Stale ideas and repeats in the backlog (of one profile, or all), minus those a person already turned down. Suggestions only. */
  triage(app?: string, options: Partial<TriageOptions> = {}): TriageFlag[] {
    const dismissed = this.store.dismissedTriage();
    const all = this.store.list().map(toView);
    const byId = new Map(all.map((t) => [t.id, t]));
    return triageBacklog(all, this.options.goals(), { now: this.options.clock(), ...options, limit: Number.MAX_SAFE_INTEGER })
      .filter((f) => (app === undefined || f.app === app) && !dismissed.has(`${f.taskId}:${triageBasis(byId.get(f.taskId)!, f.kind)}`))
      .slice(0, options.limit ?? 20);
  }

  /** "Keep it": the suggestion is not made again unless the task is edited. */
  dismiss(id: string): void {
    const task = this.require(id);
    for (const kind of ['stale', 'duplicate'] as const) this.store.dismissTriage(id, triageBasis(task, kind), this.options.clock());
  }

  /** Puts a backlog idea away with the reason. Only a task in the Backlog can be archived. */
  archive(id: string, reason?: string): BoardTask {
    const task = this.require(id);
    if (task.status !== 'backlog') throw new ServiceError(409, `Only a task in the Backlog can be archived (this one is ${task.status})`);
    const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'Archived from the Backlog';
    return toView(this.store.update(id, { status: 'archived', note: why }, this.options.clock())!);
  }

  /** An archived idea goes back to the Backlog; its clock starts over. */
  restore(id: string): BoardTask {
    const task = this.require(id);
    if (task.status !== 'archived') throw new ServiceError(409, `Only an archived task can be restored (this one is ${task.status})`);
    return toView(this.store.update(id, { status: 'backlog', note: null }, this.options.clock())!);
  }
}
