import type { BoardLauncher, BoardService } from '../board/service.js';
import type { Scheduler } from '../scheduler/scheduler.js';

export type GatewayReply = (text: string, markdown?: string) => Promise<void>;

export interface GatewayCommandDeps {
  board?: BoardService;
  launcher?: BoardLauncher;
  scheduler?: Scheduler;
  defaultApp?: string;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export async function runScheduleCommand(deps: GatewayCommandDeps, reply: GatewayReply): Promise<void> {
  if (!deps.scheduler) {
    await reply('Scheduler is not enabled on this server.');
    return;
  }
  const list = deps.scheduler.list();
  if (list.length === 0) {
    await reply('No schedules configured.');
    return;
  }
  const lines = list.map((s) => `• \`${s.id}\`: ${s.name} (${s.when}) - ${s.enabled ? 'Enabled' : 'Disabled'}`);
  await reply(lines.join('\n'), ['⏰ *Schedules:*', '', ...lines].join('\n'));
}

export async function runExecuteCommand(
  deps: GatewayCommandDeps,
  args: Record<string, unknown>,
  reply: GatewayReply
): Promise<void> {
  const id = String(args.id ?? '').trim();
  if (!id) {
    await reply('Usage: /run <task-or-schedule-id>');
    return;
  }
  if (deps.board) {
    try {
      const task = deps.board.get(id);
      if (task) {
        deps.board.run(id);
        await reply(`🚀 Launched task "${task.title}" (${id}). Follow progress or send /status.`);
        return;
      }
    } catch (err: any) {
      deps.log('error', `Run task ${id} failed: ${err?.message ?? err}`);
    }
  }
  if (deps.scheduler) {
    try {
      await deps.scheduler.runNow(id);
      await reply(`🚀 Fired schedule "${id}" on demand.`);
    } catch (err: any) {
      await reply(`Could not run schedule "${id}": ${err?.message ?? err}`);
    }
    return;
  }
  await reply(`Could not find task or schedule with id "${id}".`);
}

export async function runStopCommand(
  deps: GatewayCommandDeps,
  args: Record<string, unknown>,
  reply: GatewayReply
): Promise<void> {
  const id = String(args.id ?? '').trim();
  if (!id) {
    await reply('Usage: /stop <id>');
    return;
  }
  try {
    if (deps.board) {
      deps.board.cancel(id);
      await reply(`⏹️ Cancelled task "${id}".`);
      return;
    }
    if (deps.launcher) {
      deps.launcher.cancel(id);
      await reply(`⏹️ Cancelled run "${id}".`);
      return;
    }
  } catch (err: any) {
    await reply(`Could not cancel "${id}": ${err?.message ?? err}`);
  }
}

export async function runGoalCommand(
  deps: GatewayCommandDeps,
  args: Record<string, unknown>,
  reply: GatewayReply
): Promise<void> {
  const text = String(args.text ?? '').trim();
  if (!text) {
    await reply('Usage: /goal <goal title or outcome>');
    return;
  }
  if (deps.board && typeof (deps.board as any).createGoal === 'function') {
    const goal = (deps.board as any).createGoal(deps.defaultApp ?? 'assistant', {
      title: text,
      description: text,
      successCriteria: [text],
    });
    const replyText = `🎯 Created business goal "${goal.title}" [${goal.id}] on the board.`;
    const md = `🎯 *Business Goal Queued on Board*\n*Goal*: ${goal.title}\n*ID*: \`${goal.id}\`\n\nThe autonomous engine will decompose and drive milestones toward this goal.`;
    await reply(replyText, md);
    return;
  }
  await reply('Goal store is not enabled on this server.');
}
