import type { BoardLauncher, BoardService } from '../board/service.js';
import { getEntity } from '../entity/index.js';
import { placeTask } from '../a2a/task_placement.js';
import { routerProfile } from '../board/router_profile.js';
import { CONVERT_TO_TASK_REGEX } from './normalizer.js';
import { sensoryResponder } from './sensory_responder.js';
import { formatTaskList } from './task_list.js';
import { intakeKeyOf } from './intake_store.js';
import { rememberThreadTask } from './execution_commands.js';
import { guestOf } from './trust_chat.js';
import type { InboundMessage } from './types.js';

export type SlashReply = (text: string, markdown?: string) => Promise<void>;

export interface StatusCommandDeps {
  readonly board?: BoardService;
  readonly launcher?: BoardLauncher;
}

export interface TaskCommandDeps {
  readonly board?: BoardService;
  readonly defaultApp?: string;
  readonly clock: () => number;
  handleConvertToTask(msg: InboundMessage, reply: SlashReply): Promise<void>;
}

/**
 * Where a task made from chat belongs. When this gateway serves the personal assistant, Seraph's router picks the specialist profile
 * (or the owner names one with `@profile`); two equally good fits are put to the owner, and nothing is created until they choose.
 */
export async function placeTaskFromChat(
  defaultApp: string | undefined,
  text: string,
  reply: SlashReply
): Promise<{ app: string; text: string; routed: boolean } | undefined> {
  const fallback = { app: defaultApp ?? 'assistant', text: text.trim(), routed: false };
  if (fallback.app !== routerProfile()) return fallback;
  const placement = await placeTask(text);
  if (placement.kind === 'placed') return { app: placement.app, text: placement.text, routed: true };
  if (placement.kind === 'ask') {
    await reply(`${placement.question}\nTell me with /task @<profile> <title>. Profiles: ${placement.candidates.join(', ')}.`);
    return undefined;
  }
  return fallback;
}

export async function runStatusSlashCommand(
  deps: StatusCommandDeps,
  args: Record<string, unknown>,
  reply: SlashReply
): Promise<void> {
  const entity = getEntity();
  const vitals = entity.getVitals();
  const activeRuns = Math.max(deps.launcher?.activeRuns() ?? 0, vitals.currentFocus ? 1 : 0);
  const snapshot = deps.board?.snapshot();
  const counts = { backlog: 0, todo: 0, running: 0, awaiting_approval: 0, done: 0, failed: 0 };
  if (snapshot) {
    for (const t of snapshot.tasks) {
      if (t.status in counts) (counts as any)[t.status]++;
    }
  }
  const backlogItems = snapshot?.tasks.filter((t) => t.status === 'backlog').slice(0, 3) ?? [];
  const backlogPreview = backlogItems.length
    ? `\nBacklog: ${backlogItems.map((t) => `${t.id} ("${t.title}")`).join(', ')}`
    : '';
  const sensoryStatus = await sensoryResponder.handleCommand('status', args);
  const text = `Status: ${activeRuns} active run(s). Board: ${counts.todo} to-do, ${counts.backlog} backlog, ${counts.running} running, ${counts.done} done.${backlogPreview}\n\n${sensoryStatus}`;
  const md = [
    '📊 *Agent Pipeline Status*',
    '',
    `• *Active Runs*: ${activeRuns}`,
    snapshot
      ? `• *Board*: ${counts.running} running, ${counts.todo} to do, ${counts.backlog} backlog, ${counts.done} done, ${counts.failed} failed`
      : '',
    ...(backlogItems.length
      ? [`• *Backlog items*: ${backlogItems.map((t) => `\`${t.id}\` (${t.title})`).join(', ')}`]
      : []),
    '',
    sensoryStatus,
  ]
    .filter(Boolean)
    .join('\n');
  await reply(text, md);
}

export async function runTaskSlashCommand(
  deps: TaskCommandDeps,
  msg: InboundMessage,
  command: string,
  args: Record<string, unknown>,
  reply: SlashReply
): Promise<void> {
  if (!deps.board) {
    await reply('Task board is not enabled on this server.');
    return;
  }
  const textArg = String(args.text ?? '').trim();
  if (command === 'task' && textArg) {
    if (textArg.toLowerCase() === 'create' || CONVERT_TO_TASK_REGEX.test(textArg)) {
      await deps.handleConvertToTask(msg, reply);
      return;
    }
    const placed = await placeTaskFromChat(deps.defaultApp, textArg, reply);
    if (!placed) return;
    const targetApp = placed.app;
    const guest = guestOf(msg);
    const task = deps.board.create(
      targetApp,
      {
        title: placed.text,
        description: `Manual task created via slash command: /task ${placed.text}`,
        targetDirectory: 'src',
        assignee: { kind: 'team' },
        status: 'todo',
        origin: 'human',
        createdBy: `chat:${msg.userName ?? msg.userId ?? 'operator'}`,
      },
      ...(guest ? [guest] : [])
    );
    const assigneeName = task.assignee?.kind === 'agent' ? task.assignee.agentId : 'team';
    rememberThreadTask(intakeKeyOf(msg), task.id, task.title, deps.clock());
    const replyText = `✅ Created Task \`${task.id}\` on the Board (To Do: Assigned to ${assigneeName})${placed.routed ? ` · profile: ${targetApp}` : ''}`;
    const md = [
      '📋 **Task Created on Board**',
      `- **ID:** \`${task.id}\``,
      `- **Title:** ${task.title}`,
      `- **Assignee:** ${assigneeName}`,
      `- **Status:** To Do`,
    ].join('\n');
    await reply(replyText, md);
    return;
  }

  const listing = formatTaskList(deps.board.snapshot().tasks);
  await reply(listing, `📋 *Tasks*\n\n${listing}`);
}
