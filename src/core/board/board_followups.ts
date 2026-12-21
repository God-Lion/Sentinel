import type { RunReport } from '../execution/types.js';
import type { BoardLauncher } from './contracts.js';
import { checkCreate, DraftError, sanitizeDraft, type DraftRecord } from './guards.js';
import { buildPlannerInput, type PlannerArtifact } from './planner.js';
import { isZeroDiffFailure } from './defaults.js';
import { messageOf, newTaskId } from './helpers.js';
import type { BoardStore } from './store.js';
import type { TaskRecord } from './store_types.js';

export interface DeriveFollowUpsDeps {
  store: BoardStore;
  launcher: BoardLauncher;
  planningIds: Set<string>;
  artifactDocs: (id: string) => Promise<Array<PlannerArtifact & { savedAt: number }>>;
  recallMemory?: (query: string, workspaceRoot?: string) => Promise<string | undefined>;
  clock: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
  notifyQueueChanged: () => void;
}

/**
 * After a run finishes, asks the planner to read the outcome, findings, and artifacts
 * and queue bounded follow-up tasks into To Do.
 */
export async function deriveBoardFollowUps(
  deps: DeriveFollowUpsDeps,
  id: string,
  runId: number,
  startedAt: number,
  outcome: 'completed' | 'failed',
  report: RunReport | undefined
): Promise<void> {
  const settings = deps.store.settings();
  const plan = deps.launcher.planFollowUps;
  const parent = deps.store.get(id);
  if (!settings.autoDerive || !plan || !parent || !report) return;
  if (isZeroDiffFailure(report)) return;

  const limits = (askedThisRun: number, duplicate?: TaskRecord) =>
    checkCreate({
      settings,
      parent,
      askedThisRun,
      treeSpentUsd: deps.store.spentByTree(parent.rootTaskId),
      openAgentTasks: deps.store.openAgentTasks(parent.app),
      duplicate,
    });

  const blocked = limits(deps.store.countCreatedByRun(runId));
  if (blocked) {
    deps.log('info', `no follow-up work was planned for '${parent.title}' (${id}): ${blocked}`);
    return;
  }

  deps.planningIds.add(id);
  try {
    let artifacts: PlannerArtifact[] = [];
    try {
      artifacts = (await deps.artifactDocs(id)).filter((a) => a.savedAt >= startedAt - 1000);
    } catch {
      // The planner still has the report
    }
    let memory = '';
    try {
      memory = (await deps.recallMemory?.(`${parent.title} ${parent.description}`.slice(0, 600), parent.workspaceRoot ?? undefined)) ?? '';
    } catch {
      // The planner still has the report
    }
    const prompt = buildPlannerInput({
      task: parent,
      outcome,
      report: report as Record<string, any>,
      artifacts,
      memory,
      tree: deps.store.tree(parent.rootTaskId),
      ready: deps.store.nextTodo(parent.app),
      maxTasks: Math.max(0, settings.maxTasksPerRun - deps.store.countCreatedByRun(runId)),
    });
    const planned = await plan.call(deps.launcher, parent.app, prompt, parent.workspaceRoot ?? undefined);
    if (!planned) return;

    const now = deps.clock();
    const costUsd = (planned.totalTokens / 1_000_000) * settings.usdPerMillionTokens;
    const trigger = deps.store.runsOf(id).find((r) => r.id === runId)?.trigger ?? 'human';
    const plannerRun = deps.store.addRun({ taskId: id, rootTaskId: parent.rootTaskId, initiativeId: null, mode: 'planner', trigger, startedAt: now });
    deps.store.finishRun(plannerRun, { status: 'completed', tokens: planned.totalTokens, costUsd, finishedAt: now, detail: planned.plan.reasoning });
    deps.store.addSpend(id, planned.totalTokens, costUsd, now);

    let created = 0;
    for (const proposed of planned.plan.tasks) {
      let record: DraftRecord;
      try {
        record = sanitizeDraft(
          {
            title: proposed.title,
            description: `${proposed.description}\n\nWhy: ${proposed.rationale}`,
            assignee: proposed.assignee || undefined,
            priority: proposed.priority,
            targetDirectory: proposed.targetDirectory || undefined,
            highImpact: proposed.highImpact,
            dedupKey: proposed.dedupKey || undefined,
            sourceArtifactIds: proposed.sourceArtifactIds,
          },
          {
            app: parent.app,
            parent,
            assignable: deps.launcher.assignableAgents(parent.app),
            origin: 'artifact-derivation',
            createdBy: 'planner',
            createdByRunId: runId,
          }
        );
      } catch (err) {
        if (err instanceof DraftError) {
          deps.log('warn', `the planner proposed a task for '${parent.title}' (${id}) that could not be used: ${err.message}`);
          continue;
        }
        throw err;
      }
      const reason = limits(deps.store.countCreatedByRun(runId), deps.store.findDuplicate(parent.app, record.fingerprint!, parent.rootTaskId));
      if (reason) {
        deps.log('info', `a follow-up task for '${parent.title}' (${id}) was not added: ${reason}`);
        continue;
      }
      deps.store.insert({ ...record, id: newTaskId() }, deps.clock());
      created++;
    }
    deps.log('info', `the planner read '${parent.title}' (${id}) and added ${created} follow-up task(s): ${planned.plan.reasoning}`);
  } catch (err) {
    deps.log('warn', `could not plan follow-up work for '${parent.title}' (${id}): ${messageOf(err)}`);
  } finally {
    deps.planningIds.delete(id);
    deps.notifyQueueChanged();
  }
}
