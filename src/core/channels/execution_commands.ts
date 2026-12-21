/**
 * Deterministic execution & backlog commands, thread-scoped task tracking, and semantic task deduplication.
 *
 * Prevents three failure modes in chat/voice:
 *  1. "execute it" / "run what's in the backlog" falling into free-form chat and hallucinating a start.
 *  2. Losing track of the task just created in the current thread when the user says "execute it".
 *  3. Spawning duplicate board tasks for repeated requests like "analyse your own codebase".
 */
import type { BoardService } from '../board/service.js';
import type { BoardTask } from '../board/types.js';
import { runGraphifyRefresh } from './graphify_action.js';

export type ExecutionRequest =
  | { kind: 'run_task'; taskId: string }
  | { kind: 'run_backlog'; pickFirst: boolean }
  | { kind: 'auto_pick' }
  | { kind: 'execute_latest' }
  | { kind: 'disambiguate_do_it' }
  | { kind: 'run_graphify' }
  | { kind: 'create_and_run'; title: string; description: string };

const HYPOTHETICAL_OR_QUESTION_PREFIX =
  /^(?:what|why|how|when|where|who|which|did|does|do\s+you|have\s+you|has|is|are|was|were|should\s+we|would\s+it|could\s+it|what\s+if)\b/i;

/**
 * Strips leading voice-STT fillers, greetings, wake words, and polite request prefixes
 * so informal/spoken commands normalize cleanly before deterministic command matching.
 */
export function stripSpokenLead(text: string): string {
  let s = (text || '').trim();
  const leadPattern =
    /^(?:(?:hey|hi|hello|yo|ok(?:ay)?|alright|well|so|um+|uh+|uhh+|erm+|like|yeah|yep|sure|seraph|assistant|please|just|actually|now)\b[\s,.:;-]*|(?:can|could|would|will)\s+you(?:\s+please)?\b[\s,.:;-]*|go\s+ahead(?:\s+and)?\b[\s,.:;-]*)+/i;
  s = s.replace(leadPattern, '').trim();
  return s;
}

const RUN_TASK_ID_REGEX =
  /^(?:execute|run|start|launch|kick\s*off|retry|resume|work\s+on)\s+(?:task\s+)?(TASK-[A-Z0-9]{3,})\b/i;

const RUN_BACKLOG_REGEX =
  /^(?:execute|run|start|launch|kick\s*off|process|work\s+on)\s+(?:(?:what(?:'s|\s+is)\s+in|everything\s+in|all\s+in|the\s+item\s+in|the\s+task\s+in|the\s+top|the\s+first|the\s+next|top|first|next)?\s*(?:the\s+)?backlog(?:\s+(?:item|task|items|tasks))?)(?:\s+(?:now|please|right\s+now))*\W*$/i;

const AUTO_PICK_REGEX =
  /^(?:auto[- ]?pick(?:\s+(?:one|a\s+task|from\s+(?:the\s+)?backlog))?|(?:pick|start|run|execute|launch|do)\s+(?:the\s+)?(?:best|top|highest[- ](?:impact|priority)|next|first)\s+(?:one|task|item|proposal|ideation(?:\s+proposal)?|backlog\s+(?:item|task))(?:\s+(?:from\s+(?:the\s+)?backlog\s*)?(?:and\s+(?:run|execute|start|launch|work\s+on|keep\s+working(?:\s+autonomously)?|do\s+it|move\s+it\s+to\s+to-?do).*)?)?|pick\s+one(?:\s+from\s+(?:the\s+)?backlog)?\s+and\s+(?:run|execute|start|launch|keep\s+working).*|keep\s+working\s+autonomously(?:\s+on\s+(?:the\s+)?(?:best|next)\s+(?:one|task|proposal))?)\W*$/i;

const PICK_FIRST_BACKLOG_REGEX = /\b(?:top|first|next)\b/i;

const EXECUTE_LATEST_REGEX =
  /^(?:started?,?\s+i\s+mean\s+)?(?:executed?|run|started?|launch(?:ed)?|kick\s*off|start\s+working\s+on|delegate)(?:\s+(?:it|that|this|the\s+task|that\s+task|the\s+last\s+task))?(?:\s+(?:now|immediately|right\s+now|please))?\W*$/i;

const AFFIRMATIVE_DO_IT_REGEX =
  /^(?:do\s+it|proceed|kick\s+it\s+off|get\s+started(?:\s+on\s+(?:it|that|this))?)(?:\s+(?:now|please|right\s+now))?\W*$/i;

const RUN_GRAPHIFY_REGEX =
  /\b(?:(?:run|refresh|rebuild|build|update|extract|generate|re-?index)\s+(?:the\s+|your\s+|our\s+)?(?:graph[\s-]?ify(?:\s+(?:code\s+)?graph)?|code\s+graph)|graph[\s-]?ify\s+(?:yourself|this\s+(?:repo|codebase|workspace)|the\s+(?:repo|codebase|workspace)|your\s+(?:own\s+)?(?:code|codebase|repo)))\b/i;

const CREATE_AND_RUN_PREFIX_REGEX =
  /^(?:create|make|queue|add|open)\s+and\s+(?:run|start|execute|launch)\s+(?:a\s+|an\s+)?(?:board\s+)?(?:task|ticket)\s*(?:to|for|:)?\s+(.+)$/i;

const CREATE_THEN_RUN_REGEX =
  /^(?:create|make|queue|add|open)\s+(?:a\s+|an\s+)?(?:board\s+)?(?:task|ticket)\s*(?:to|for|:)\s+(.+?)(?:,?\s+and\s+(?:run|start|execute|launch|kick\s*off)\s+(?:it|that|this|the\s+task)(?:\s+(?:now|immediately|right\s+now|please))?)\W*$/i;

const ASSISTANT_EXECUTION_HINT_REGEX = /\b(?:TASK-[A-Z0-9]{3,}|auto[- ]?pick|run\s+TASK-[A-Z0-9]{3,})\b/i;

function clipTaskTitle(body: string): string {
  const flat = body.replace(/\s+/g, ' ').replace(/[.?!,\s]+$/, '').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

export interface ParseExecutionContext {
  hasRecentTask?: boolean;
  lastAssistant?: string;
  /** True when the board has active runs or claimable (todo/backlog) tasks so bare "Do it." disambiguates instead of drifting. */
  hasBoardActivity?: boolean;
}

/** Parses explicit natural-language & voice-transcribed execution commands deterministically. */
export function parseExecutionRequest(text: string, ctx?: ParseExecutionContext): ExecutionRequest | undefined {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return undefined;
  if (HYPOTHETICAL_OR_QUESTION_PREFIX.test(trimmed)) return undefined;

  const normalized = stripSpokenLead(trimmed);
  if (!normalized) return undefined;
  if (HYPOTHETICAL_OR_QUESTION_PREFIX.test(normalized)) return undefined;

  const idMatch = RUN_TASK_ID_REGEX.exec(normalized);
  if (idMatch) return { kind: 'run_task', taskId: idMatch[1].toUpperCase() };

  const createAndRunPrefix = CREATE_AND_RUN_PREFIX_REGEX.exec(normalized);
  if (createAndRunPrefix) {
    const body = clipTaskTitle(createAndRunPrefix[1]);
    if (body.length >= 4) {
      return { kind: 'create_and_run', title: body, description: trimmed };
    }
  }

  const createThenRun = CREATE_THEN_RUN_REGEX.exec(normalized);
  if (createThenRun) {
    const body = clipTaskTitle(createThenRun[1]);
    if (body.length >= 4) {
      return { kind: 'create_and_run', title: body, description: trimmed };
    }
  }

  if (RUN_GRAPHIFY_REGEX.test(normalized)) {
    return { kind: 'run_graphify' };
  }

  if (RUN_BACKLOG_REGEX.test(normalized)) {
    return { kind: 'run_backlog', pickFirst: PICK_FIRST_BACKLOG_REGEX.test(normalized) };
  }

  if (AUTO_PICK_REGEX.test(normalized)) {
    return { kind: 'auto_pick' };
  }

  if (EXECUTE_LATEST_REGEX.test(normalized)) {
    return { kind: 'execute_latest' };
  }

  if (AFFIRMATIVE_DO_IT_REGEX.test(normalized)) {
    const hasHint = Boolean(ctx?.hasRecentTask || (ctx?.lastAssistant && ASSISTANT_EXECUTION_HINT_REGEX.test(ctx.lastAssistant)));
    if (hasHint) return { kind: 'execute_latest' };
    if (ctx?.hasBoardActivity) return { kind: 'disambiguate_do_it' };
  }

  return undefined;
}

// ---- Thread-scoped recent task tracking ----

const RECENT_TASK_TTL_MS = 30 * 60 * 1000;
const recentTasks = new Map<string, { taskId: string; title: string; at: number }>();

/** Remembers the most recently created or reused board task for a chat thread/session. */
export function rememberThreadTask(threadKey: string, taskId: string, title: string, now = Date.now()): void {
  recentTasks.set(threadKey, { taskId, title, at: now });
}

/** Returns the most recently created/reused task in this thread if still within TTL. */
export function getRecentThreadTask(threadKey: string, now = Date.now()): { taskId: string; title: string } | undefined {
  const entry = recentTasks.get(threadKey);
  if (!entry) return undefined;
  if (now - entry.at > RECENT_TASK_TTL_MS) {
    recentTasks.delete(threadKey);
    return undefined;
  }
  return { taskId: entry.taskId, title: entry.title };
}

export function clearThreadTasks(): void {
  recentTasks.clear();
}

// ---- Semantic / fingerprint task deduplication ----

const POLITE_LEAD = /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:help\s+me\s+)?/i;
const STOP_WORDS = new Set(['the', 'a', 'an', 'your', 'our', 'my', 'own', 'this', 'that', 'please', 'for', 'of', 'to', 'in', 'on']);

/** Normalizes a task title into a stable comparison fingerprint (handling UK/US spelling & polite prefixes). */
export function taskFingerprint(title: string): string {
  const cleaned = (title || '')
    .toLowerCase()
    .replace(POLITE_LEAD, '')
    .replace(/\banalyse\b/g, 'analyze')
    .replace(/\bsummarise\b/g, 'summarize')
    .replace(/\boptimise\b/g, 'optimize')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  return cleaned.join(' ');
}

const OPEN_STATUSES = new Set(['backlog', 'todo', 'running', 'awaiting_approval']);
const DEFAULT_DONE_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * Finds an existing open task (or very recently completed task within cooldown) matching the same
 * semantic fingerprint so repeated chat/voice requests reuse it instead of spawning duplicates.
 */
export function findDuplicateBoardTask(
  board: Pick<BoardService, 'snapshot'>,
  title: string,
  targetApp?: string,
  options: { now?: number; doneCooldownMs?: number } = {}
): { task: BoardTask; reason: 'open' | 'recent_done' } | undefined {
  const fp = taskFingerprint(title);
  if (!fp || fp.length < 6) return undefined;

  const now = options.now ?? Date.now();
  const cooldownMs = options.doneCooldownMs ?? DEFAULT_DONE_COOLDOWN_MS;
  const tasks = board.snapshot().tasks;

  // 1. Prefer an open task with matching fingerprint
  const open = tasks.find((t) => {
    if (!OPEN_STATUSES.has(t.status)) return false;
    if (targetApp && t.app !== targetApp) return false;
    return taskFingerprint(t.title) === fp;
  });
  if (open) return { task: open, reason: 'open' };

  // 2. Otherwise check recently completed tasks within cooldown window
  if (cooldownMs > 0) {
    const recentDone = tasks.find((t) => {
      if (t.status !== 'done') return false;
      if (targetApp && t.app !== targetApp) return false;
      const finishedMs = t.finishedAt ? Date.parse(t.finishedAt) : 0;
      return finishedMs > 0 && now - finishedMs <= cooldownMs && taskFingerprint(t.title) === fp;
    });
    if (recentDone) return { task: recentDone, reason: 'recent_done' };
  }

  return undefined;
}

// ---- Truthful execution launcher ----

const CLAIMABLE_STATUSES = new Set(['backlog', 'todo']);

function formatBacklogList(tasks: BoardTask[]): { text: string; markdown: string } {
  const lines = tasks.slice(0, 8).map((t) => `- ${t.id} (${t.app}): ${t.title}`);
  const mdLines = tasks.slice(0, 8).map((t) => `- \`${t.id}\` (${t.app}): **${t.title}**`);
  const text = `There are ${tasks.length} backlog tasks:\n${lines.join('\n')}\nReply "run <TASK-ID>" or "run top backlog item" to start one.`;
  const markdown = `📋 **Backlog (${tasks.length})**\n${mdLines.join('\n')}\n\nReply **run \`<TASK-ID>\`** or **run top backlog item** to start one.`;
  return { text, markdown };
}

function tryLaunchTask(
  board: Pick<BoardService, 'run'>,
  task: BoardTask
): { ok: true; initiativeId: string; text: string; markdown: string } | { ok: false; text: string } {
  try {
    const { initiativeId } = board.run(task.id, 'human');
    const text = `Started "${task.title}" (${task.id}, run ${initiativeId}, profile: ${task.app}).`;
    const markdown = `🚀 **Started** \`${task.id}\` — **${task.title}**\n- **Run ID:** \`${initiativeId}\`\n- **Profile:** \`${task.app}\``;
    return { ok: true, initiativeId, text, markdown };
  } catch (err: any) {
    return { ok: false, text: `Could not start ${task.id} ("${task.title}"): ${err?.message ?? err}` };
  }
}

export interface ExecuteRequestOptions {
  req: ExecutionRequest;
  board?: Pick<BoardService, 'get' | 'snapshot' | 'run'> & Partial<Pick<BoardService, 'create'>>;
  defaultApp?: string;
  createdBy?: string;
  threadKey: string;
  reply: (text: string, markdown?: string) => Promise<void>;
  now?: number;
  lastAssistant?: string;
}

async function handleDisambiguateDoIt(
  running: BoardTask[],
  claimable: BoardTask[],
  reply: (text: string, markdown?: string) => Promise<void>
): Promise<{ launched: false }> {
  const runningNote = running.length > 0
    ? ` Active run${running.length === 1 ? '' : 's'}: ${running.map((r) => `\`${r.id}\` ("${r.title}")`).join('; ')}.`
    : '';
  if (claimable.length === 1) {
    const target = claimable[0];
    await reply(`Do you want me to run \`${target.id}\` ("${target.title}")? Reply \`run ${target.id}\` to start it.${runningNote}`);
    return { launched: false };
  }
  if (claimable.length > 1) {
    const view = formatBacklogList(claimable);
    await reply(`${view.text}${runningNote}`, `${view.markdown}${runningNote ? `\n\n${runningNote.trim()}` : ''}`);
    return { launched: false };
  }
  if (running.length > 0) {
    await reply(`\`${running[0].id}\` ("${running[0].title}") is already running and no other tasks are queued. Reply \`/task <title>\` to queue a new task or \`/status\` for details.`);
    return { launched: false };
  }
  await reply('No pending task is attached to this turn. Reply `/task <title>` to queue a new task, or `/tasks` to inspect the board.');
  return { launched: false };
}

async function handleCreateAndRun(
  req: Extract<ExecutionRequest, { kind: 'create_and_run' }>,
  board: NonNullable<ExecuteRequestOptions['board']>,
  options: ExecuteRequestOptions
): Promise<{ launched: boolean; taskId?: string; initiativeId?: string }> {
  const { threadKey, reply } = options;
  const targetApp = options.defaultApp || 'godlion';
  const dup = findDuplicateBoardTask(board, req.title, targetApp, { now: options.now });
  if (dup) {
    rememberThreadTask(threadKey, dup.task.id, dup.task.title, options.now);
    if (CLAIMABLE_STATUSES.has(dup.task.status)) {
      const res = tryLaunchTask(board, dup.task);
      await reply(
        res.ok ? `Reused existing task "${dup.task.title}" (${dup.task.id}) and started run ${res.initiativeId}.` : res.text,
        res.ok ? res.markdown : undefined
      );
      return res.ok ? { launched: true, taskId: dup.task.id, initiativeId: res.initiativeId } : { launched: false, taskId: dup.task.id };
    }
    await replyWithReusedTask(board, dup.task, false, reply);
    return { launched: false, taskId: dup.task.id };
  }
  if (!board.create) {
    await reply('This board handle cannot create new tasks directly.');
    return { launched: false };
  }
  const created = board.create(targetApp, {
    title: req.title,
    description: req.description,
    status: 'todo',
    createdBy: options.createdBy || 'human',
  });
  rememberThreadTask(threadKey, created.id, created.title, options.now);
  const res = tryLaunchTask(board, created);
  if (res.ok) {
    await reply(
      `Created and started "${created.title}" (${created.id}, run ${res.initiativeId}, profile: ${created.app}).`,
      `🚀 **Created & Started** \`${created.id}\` — **${created.title}**\n- **Run ID:** \`${res.initiativeId}\`\n- **Profile:** \`${created.app}\``
    );
    return { launched: true, taskId: created.id, initiativeId: res.initiativeId };
  }
  await reply(`Created "${created.title}" (${created.id}), but ${res.text.charAt(0).toLowerCase()}${res.text.slice(1)}`);
  return { launched: false, taskId: created.id };
}

function scoreAutoPickTask(t: BoardTask): number {
  const hay = `${t.title} ${t.description ?? ''}`.toLowerCase();
  let s = t.status === 'todo' ? 100 : 0;
  if (/\b(?:tsconfig|typescript|tsc\b|build\s+error|blocker|typecheck)\b/.test(hay)) s += 30;
  else if (/\b(?:fix|bug|error|broken|crash|test|guard)\b/.test(hay)) s += 20;
  else if (/\b(?:ideation|propos)\b/.test(hay)) s += 10;
  return s;
}

async function launchAndReply(
  board: Pick<BoardService, 'run'>,
  target: BoardTask,
  options: Pick<ExecuteRequestOptions, 'threadKey' | 'reply' | 'now'>
): Promise<{ launched: boolean; taskId: string; initiativeId?: string }> {
  rememberThreadTask(options.threadKey, target.id, target.title, options.now);
  const res = tryLaunchTask(board, target);
  await options.reply(res.text, res.ok ? res.markdown : undefined);
  return res.ok ? { launched: true, taskId: target.id, initiativeId: res.initiativeId } : { launched: false, taskId: target.id };
}

async function handleAutoPick(
  board: NonNullable<ExecuteRequestOptions['board']>,
  running: BoardTask[],
  candidates: BoardTask[],
  options: ExecuteRequestOptions
): Promise<{ launched: boolean; taskId?: string; initiativeId?: string }> {
  if (candidates.length === 0) {
    if (running.length > 0) {
      await options.reply(`Active run${running.length === 1 ? '' : 's'}: ${running.map((r) => `\`${r.id}\` ("${r.title}")`).join('; ')}. There are no additional To Do or backlog tasks ready to pick right now.`);
    } else {
      await options.reply('Nothing was queued — there are no To Do or backlog tasks ready to pick right now.');
    }
    return { launched: false };
  }
  const [target] = [...candidates].sort((a, b) => scoreAutoPickTask(b) - scoreAutoPickTask(a));
  return launchAndReply(board, target, options);
}

async function handleRunBacklog(
  board: NonNullable<ExecuteRequestOptions['board']>,
  backlog: BoardTask[],
  todo: BoardTask[],
  pickFirst: boolean,
  options: ExecuteRequestOptions
): Promise<{ launched: boolean; taskId?: string; initiativeId?: string }> {
  if (backlog.length === 0) {
    if (todo.length === 1) {
      await options.reply(`The backlog is empty, but there is 1 task in To Do: ${todo[0].id} ("${todo[0].title}"). Say "run ${todo[0].id}" to start it.`);
    } else {
      await options.reply('There are no tasks in the backlog right now.');
    }
    return { launched: false };
  }
  if (backlog.length === 1 || pickFirst) {
    return launchAndReply(board, backlog[0], options);
  }
  const view = formatBacklogList(backlog);
  await options.reply(view.text, view.markdown);
  return { launched: false };
}

async function handleExecuteLatest(
  board: NonNullable<ExecuteRequestOptions['board']>,
  running: BoardTask[],
  claimable: BoardTask[],
  options: ExecuteRequestOptions
): Promise<{ launched: boolean; taskId?: string; initiativeId?: string }> {
  const recent = getRecentThreadTask(options.threadKey, options.now);
  const assistantMentionedId = !recent && options.lastAssistant
    ? /\b(TASK-[A-Z0-9]{3,})\b/.exec(options.lastAssistant)?.[1]?.toUpperCase()
    : undefined;
  const candidateTaskId = recent?.taskId ?? assistantMentionedId;
  if (candidateTaskId) {
    try {
      const task = board.get(candidateTaskId);
      if (CLAIMABLE_STATUSES.has(task.status)) return launchAndReply(board, task, options);
      await options.reply(`Task ${task.id} ("${task.title}") is currently ${task.status} and cannot be started again.`);
      return { launched: false, taskId: task.id };
    } catch {
      // Task no longer exists; fall through to board lookup
    }
  }

  if (claimable.length === 1) return launchAndReply(board, claimable[0], options);
  if (claimable.length > 1) {
    const view = formatBacklogList(claimable);
    await options.reply(view.text, view.markdown);
    return { launched: false };
  }
  if (running.length > 0) {
    await options.reply(`Active run${running.length === 1 ? '' : 's'}: ${running.map((r) => `\`${r.id}\` ("${r.title}")`).join('; ')}. There are no additional queued or backlog tasks ready to execute right now.`);
  } else {
    await options.reply('There are no queued or backlog tasks ready to execute right now.');
  }
  return { launched: false };
}

/**
 * Executes an explicit user execution/backlog command truthfully: never claims work started
 * unless `board.run()` actually returns an `initiativeId`.
 */
export async function handleExecutionRequest(options: ExecuteRequestOptions): Promise<{ launched: boolean; taskId?: string; initiativeId?: string }> {
  const { req, board, reply } = options;
  if (req.kind === 'run_graphify') {
    const res = await runGraphifyRefresh();
    await reply(res.text, res.markdown);
    return { launched: res.ok };
  }
  if (!board) {
    await reply('The task board is not enabled on this server, so there is nothing to execute.');
    return { launched: false };
  }

  if (req.kind === 'create_and_run') return handleCreateAndRun(req, board, options);

  if (req.kind === 'run_task') {
    let task: BoardTask;
    try {
      task = board.get(req.taskId);
    } catch {
      await reply(`Could not find task ${req.taskId} on the board.`);
      return { launched: false };
    }
    const res = tryLaunchTask(board, task);
    await reply(res.text, res.ok ? res.markdown : undefined);
    return res.ok ? { launched: true, taskId: task.id, initiativeId: res.initiativeId } : { launched: false, taskId: task.id };
  }

  const allTasks = board.snapshot().tasks;
  const running = allTasks.filter((t) => t.status === 'running');
  const backlog = allTasks.filter((t) => t.status === 'backlog');
  const todo = allTasks.filter((t) => t.status === 'todo');

  if (req.kind === 'disambiguate_do_it') return handleDisambiguateDoIt(running, [...todo, ...backlog], reply);
  if (req.kind === 'auto_pick') return handleAutoPick(board, running, [...todo, ...backlog], options);
  if (req.kind === 'run_backlog') return handleRunBacklog(board, backlog, todo, req.pickFirst, options);
  return handleExecuteLatest(board, running, [...todo, ...backlog], options);
}

/** Handles reusing an existing duplicate board task (optionally launching it immediately). */
export async function replyWithReusedTask(
  board: Pick<BoardService, 'run'>,
  task: BoardTask,
  executeNow: boolean,
  reply: (text: string, markdown?: string) => Promise<void>
): Promise<void> {
  const canStart = CLAIMABLE_STATUSES.has(task.status);
  if (executeNow && canStart) {
    const res = tryLaunchTask(board, task);
    await reply(res.ok ? `Reused existing task "${task.title}" (${task.id}) and started run ${res.initiativeId}.` : res.text, res.ok ? res.markdown : undefined);
    return;
  }
  const hint = canStart ? ' Say "execute it" to start it now.' : '';
  await reply(
    `Reusing existing task "${task.title}" (${task.id}, status: ${task.status}) instead of creating a duplicate.${hint}`,
    `♻️ **Existing Task Reused:** \`${task.id}\` — **${task.title}** (\`${task.status}\`).${hint}`
  );
}

/** Launches a newly created board task immediately and reports the real run ID (or exact error). */
export async function replyWithImmediateLaunch(
  board: Pick<BoardService, 'run'>,
  task: BoardTask,
  reply: (text: string, markdown?: string) => Promise<void>
): Promise<void> {
  const res = tryLaunchTask(board, task);
  if (res.ok) {
    await reply(
      `Created and started "${task.title}" (${task.id}, run ${res.initiativeId}, profile: ${task.app}).`,
      `🚀 **Created & Started** \`${task.id}\` — **${task.title}**\n- **Run ID:** \`${res.initiativeId}\`\n- **Profile:** \`${task.app}\``
    );
    return;
  }
  await reply(`Created "${task.title}" (${task.id}), but ${res.text.charAt(0).toLowerCase()}${res.text.slice(1)}`);
}
