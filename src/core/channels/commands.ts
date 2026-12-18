/**
 * Slash command handlers for Sensory Responder.
 */
import { getEntity } from '../entity/index.js';
import { getBoardService } from '../board/service.js';
import { checkSlmHealth } from './slm_dispatcher.js';
import { formatTaskList } from './task_list.js';

export async function handleSlashCommand(command: string, args: Record<string, unknown> = {}): Promise<string> {
  const cmd = command.toLowerCase().replace(/^\//, '');
  switch (cmd) {
    case 'help': {
      return [
        '🤖 *Agent Pipeline — Registered Commands*',
        '',
        '• `/help` — Prints registered commands (/help, /status, /slm, /task, /clear)',
        '• `/status` — Returns current server vitals, active run IDs, and Autopilot state',
        '• `/slm` — Queries SLM Dispatcher health (Primary: LM Studio, Secondary: Ollama)',
        '• `/task [title]` — Explicit manual trigger to create a task, `/task create` to transform chat, or `/task` to list active tasks',
        '• `/clear` — Clear current conversation context',
        '• `/run <id>` — Launch a board task or schedule',
        '• `/stop <id>` — Cancel a running initiative or task',
        '• `/approve <id> [reason]` — Approve a task awaiting human sign-off',
        '• `/reject <id> [reason]` — Reject a task at an approval gate',
        '• `/extend [usd]` — Add to the budget for today; `/trust` — What waits for you, and the standing permissions in force',
        '',
        'Or enter any natural-language request to initiate an autonomous task.',
      ].join('\n');
    }

    case 'status': {
      const entity = getEntity();
      const vitals = entity.getVitals();
      const frontierActive = vitals.metabolism.frontierEnabled;
      const energyDesc = frontierActive
        ? `${vitals.metabolism.energyPercent}% ($${vitals.metabolism.spentTodayUsd} / $${vitals.metabolism.dailyBudgetUsd})`
        : 'Unmetered (Local SLMs Active — Frontier Disabled)';

      const board = getBoardService();
      const snapshot = board?.snapshot();
      const runningTasks = snapshot?.tasks.filter((t) => t.status === 'running') ?? [];
      const isRoutineFocus = Boolean(vitals.currentFocus?.taskId?.startsWith('routine-'));
      // Never show a stale board-task focus when the live board reports 0 running tasks
      const liveFocus =
        runningTasks.length > 0
          ? { taskId: runningTasks[0].id, title: runningTasks[0].title }
          : !board || isRoutineFocus
            ? vitals.currentFocus
            : undefined;

      const focusDesc = liveFocus ? `"${liveFocus.title}" (${liveFocus.taskId})` : 'Idle / Vigilant';
      const activeRunIds =
        runningTasks.length > 0
          ? runningTasks.map((t) => t.id).join(', ')
          : liveFocus?.taskId
            ? liveFocus.taskId
            : 'None';

      const stateReason =
        runningTasks.length === 0 && !liveFocus && /^Executing active task\b/i.test(vitals.stateReason)
          ? 'Idle / Vigilant — no active runs'
          : vitals.stateReason;

      const settings = typeof board?.settings === 'function' ? board.settings() : undefined;
      const autopilotActive = settings ? settings.autopilotEnabled !== false : true;
      const autopilotDesc = autopilotActive ? 'Active' : 'Standby / Paused';

      return [
        '📊 *System Vitals & Pipeline Status*',
        '',
        `• *Consciousness State*: ${vitals.state} (${stateReason})`,
        `• *Frontier Energy*: ${energyDesc}`,
        `• *Current Focus*: ${focusDesc}`,
        `• *Active Run IDs*: ${activeRunIds}`,
        `• *Autopilot State*: ${autopilotDesc}`,
      ].join('\n');
    }

    case 'slm': {
      return await checkSlmHealth();
    }

    case 'task':
    case 'tasks':
    case 'board': {
      const board = getBoardService();
      if (!board) {
        return '📋 Task board is not enabled or available.';
      }
      const textArg = String(args.text ?? '').trim();
      if (cmd === 'task' && textArg && textArg.toLowerCase() !== 'create') {
        try {
          const task = board.create('default', {
            title: textArg,
            description: `Manual task created via slash command: /task ${textArg}`,
            origin: 'human',
            requestedBy: 'chat',
            status: 'todo',
          });
          const assigneeName = task.assignee?.kind === 'agent' ? task.assignee.agentId : 'team';
          return `✅ Created Task \`${task.id}\` on the Board (To Do: Assigned to ${assigneeName})`;
        } catch (err: any) {
          return `Failed to create task on board: ${err?.message ?? err}`;
        }
      }

      return `📋 *Tasks*\n\n${formatTaskList(board.snapshot().tasks)}`;
    }

    case 'clear': {
      return '🧹 Conversation context and session buffers cleared.';
    }

    default:
      return `Unknown command "/${cmd}". Send /help for available commands.`;
  }
}
