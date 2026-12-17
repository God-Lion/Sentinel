/**
 * The board, as two tools an agent may be given (`tools: board_list_tasks, board_create_task` in its definition).
 *
 * They let an agent see the work around the task it is on and hand follow-up work to someone else. They change nothing at
 * once: `board_create_task` asks, and the board queues what was asked only when the run ends well (see
 * `BoardService.propose`), under the limits in `guards.ts`. They work only inside a run of a board task.
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { getRunScope } from '../runtime/run_scope.js';
import { getBoardService } from './service.js';

/** The agent making the call, from the tool context the framework passes; `agent` when it is not there. */
const callerOf = (context: unknown): string => {
  const name = (context as { agentName?: unknown } | undefined)?.agentName;
  return typeof name === 'string' && name ? name : 'agent';
};

export const boardListTasksTool = new FunctionTool({
  name: 'board_list_tasks',
  description:
    'Lists the tasks on the board around the one you are working on: the tree it belongs to (what it came from and what came from it) ' +
    'and the tasks that are ready to be picked up. Look before you add a task, so you do not ask for work that is already there.',
  parameters: z.object({
    limit: z.number().int().min(1).max(50).optional().describe('Most tasks to list in each group (default 50)'),
  }),
  execute: ({ limit }: { limit?: number }) => {
    const board = getBoardService();
    if (!board) return { status: 'ERROR', error: 'Board service is not available.' };
    const taskId = getRunScope()?.initiativeId;
    if (taskId) {
      const view = board.listForAgent(taskId, limit ?? 50);
      if (view) return { status: 'SUCCESS', currentTask: taskId, ...view };
    }
    // Outside a specific task (e.g. in chat or global query): return snapshot of tasks
    const snapshot = board.snapshot();
    const tasks = snapshot.tasks.slice(0, limit ?? 20).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      assignee: t.assignee,
      updatedAt: t.updatedAt,
      note: t.note,
    }));
    return { status: 'SUCCESS', totalTasks: snapshot.tasks.length, tasks };
  },
});

export const boardGetTaskTool = new FunctionTool({
  name: 'board_get_task',
  description: 'Gets full details, status, outcome note, and results for a specific task on the board by its ID (e.g. TASK-MUUG24PHD06E).',
  parameters: z.object({
    taskId: z.string().describe('The ID of the task to retrieve (e.g. TASK-XXXXX)'),
  }),
  execute: ({ taskId }: { taskId: string }) => {
    const board = getBoardService();
    if (!board) return { status: 'ERROR', error: 'Board service is not available.' };
    try {
      const task = board.get(taskId.trim().toUpperCase());
      return {
        status: 'SUCCESS',
        task: {
          id: task.id,
          title: task.title,
          status: task.status,
          description: task.description,
          note: task.note,
          resultSummary: task.result?.summary,
          mutatedFiles: task.result?.mutatedFiles,
          qualityGate: task.result?.qualityGate,
          artifactIds: task.artifactIds,
          tokens: task.totalTokens,
          costUsd: task.costUsd,
          createdAt: task.createdAt,
          finishedAt: task.finishedAt,
        },
      };
    } catch {
      return { status: 'ERROR', error: `Task not found: ${taskId}` };
    }
  },
});

export const boardCreateTaskTool = new FunctionTool({
  name: 'board_create_task',
  description:
    'Asks for a follow-up task to be added to the board, for another agent or the team to do later. Use it for work you found that ' +
    'is outside your own task: a defect you saw but should not fix now, a check someone else should run, the next step of a plan. ' +
    'Before calling this tool, make sure intent, scope, target files/directory, testable acceptance criteria, target profile (`app`), and `highImpact` are resolved. ' +
    'The task is added only when your run finishes well, so you can ask more than once but the board limits how many it accepts. ' +
    'Write the description so someone who has not seen this run can act on it: what to do, where, and why. ' +
    'It never lowers how careful the work is: the approval gate you ask for stays, and a task inherits your own task\'s.',
  parameters: z.object({
    title: z.string().describe('Short title of the task'),
    description: z.string().describe('What to do, where in the workspace, and why. Whoever picks it up has not seen this run.'),
    acceptanceCriteria: z
      .array(z.string())
      .optional()
      .describe('Clear, testable acceptance criteria that define when the task is done.'),
    assignee: z
      .string()
      .optional()
      .describe("Who should do it: 'team' for the whole studio pipeline, or an agent's definition name such as 'code-reviewer'. Leave out to put it in the Backlog for a person to place."),
    priority: z.enum(['low', 'normal', 'high']).optional().describe('How soon. It never goes above the priority of your own task.'),
    targetDirectory: z.string().optional().describe('Folder inside the workspace the work is about. Defaults to your task\'s.'),
    highImpact: z.boolean().optional().describe('Ask for human sign-off before it changes anything. You can add this, not remove it.'),
    dedupKey: z.string().optional().describe('A short stable phrase for the work, so asking again in other words is recognised as the same task.'),
    sourceArtifactIds: z.array(z.string()).optional().describe('Ids of artifacts the task is based on; the agent that picks it up reads them first.'),
    app: z.string().optional().describe('Which profile/application should handle this task (e.g., assistant, software-engineering). Defaults to the current profile.'),
  }),
  execute: (
    draft: {
      title: string;
      description: string;
      acceptanceCriteria?: string[];
      assignee?: string;
      priority?: 'low' | 'normal' | 'high';
      targetDirectory?: string;
      highImpact?: boolean;
      dedupKey?: string;
      sourceArtifactIds?: string[];
      app?: string;
    },
    context?: unknown
  ) => {
    const board = getBoardService();
    const taskId = getRunScope()?.initiativeId;
    if (!board || !taskId) return { status: 'ERROR', error: 'This run is not a task on the board, so it cannot add tasks to it.' };
    const criteria = (draft.acceptanceCriteria ?? []).map((c) => c.trim()).filter(Boolean);
    const description =
      criteria.length > 0 && !/acceptance\s+criteria/i.test(draft.description)
        ? `${draft.description.trim()}\n\nAcceptance Criteria:\n${criteria.map((c) => `- ${c}`).join('\n')}`
        : draft.description;
    const result = board.propose(taskId, { ...draft, description }, callerOf(context));
    return result.queued
      ? { status: 'QUEUED', assignedTo: result.assignedTo, message: 'The task will be added to the board when this run finishes.' }
      : { status: 'REFUSED', reason: result.reason };
  },
});

export function listBoardAgents(app?: string): { status: 'SUCCESS'; agents: string[]; formattedRoster: string } {
  const board = getBoardService();
  const rawAgents = board?.listAgents(app) ?? [
    'triage',
    'product-manager',
    'system-architect',
    'software-engineer',
    'dev-ops',
    'code-reviewer',
  ];
  const agents = rawAgents.map((id) =>
    id
      .split(/[-_]/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ')
  );
  return {
    status: 'SUCCESS',
    agents,
    formattedRoster: `Active team agents: ${agents.join(', ')}.`,
  };
}

export const boardListAgentsTool = new FunctionTool({
  name: 'board_list_agents',
  description:
    'Lists all active team agents available to be called or assigned tasks across the active profile ' +
    '(e.g., Triage, Product Manager, System Architect, Software Engineer, DevOps, Code Reviewer). ' +
    'Call this whenever asked to list agents, inspect team members, or check available specialists.',
  parameters: z.object({
    app: z.string().optional().describe('Application/profile name to list agents for. Defaults to current profile.'),
  }),
  execute: ({ app }: { app?: string } = {}) => listBoardAgents(app),
});

export const BOARD_TOOLS = [boardListTasksTool, boardGetTaskTool, boardCreateTaskTool, boardListAgentsTool];
