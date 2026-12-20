import { createHash } from 'node:crypto';
/**
 * Sensory Responder Execution Pipeline.
 *
 * Decomposes sensory response generation into ordered, testable stages:
 * Stage 1: Context-Free (Commands, identity queries, pleasantries, agent roster)
 * Stage 2: Data-First (Deterministic live state / snapshot inspection)
 * Stage 3: SLM / Model Dispatch (Local SLM generation with fallback & streaming)
 * Stage 4: Deterministic Fallback (Living persona when model unavailable)
 */
import { performance } from 'node:perf_hooks';
import type { BoardTask } from '../board/types.js';
import type { CognitiveContext } from '../memory/hippocampus.js';
import type { SystemSnapshot } from './system_snapshot.js';
import type { SensoryResponseContext } from './types.js';
import { getEntity } from '../entity/index.js';
import { getBoardService } from '../board/service.js';
import { frontierAvailable } from '../cognition/index.js';
import { handleSlashCommand } from './commands.js';
import {
  IDENTITY_QUERY_REGEX,
  WAKE_WORD_REGEX,
  describeAssistantIdentity,
  asksForAgents,
  activeAgentNames,
  getAssistantProfileContext,
} from './identity.js';
import { isStateLookup, pleasantryReply } from './data_first.js';
import { answerFromSnapshot, detectTopics, snapshotBudget } from './system_snapshot.js';
import { readGitReceipt, renderGitReceipt, type GitExec, type GitReceipt } from './git_receipt.js';
import { recordChatStage, recordChatTier, recordChatOutcome, recordTierDecision, onMetricsReset } from './chat_metrics.js';
import { formatTaskSummary } from './task_format.js';
import { escalateToFrontier, isEscalationDirective } from './escalation.js';
import { dispatchPrompt, voiceUsesPrimary } from './slm_dispatcher.js';
import {
  buildBaseSnapshot,
  buildFocus,
  recalledForQuestion,
  modelPatience,
  primarySystem,
  primarySystemAsSent,
  voiceSecondarySystem,
  voiceFocusBudget,
  promptFingerprint,
  snapshotHeader,
  turnMessage,
  selectReasoningEffort,
  CHAT_DIRECTIVE,
  CHAT_THINKING_DIRECTIVE,
  CHAT_RULES_CORE,
  VOICE_NOTE,
  debugPromptsEnabled,
} from './chat_prompt.js';

export interface ChatTurn {
  trimmed: string;
  startedAt: number;
  vitals: ReturnType<ReturnType<typeof getEntity>['getVitals']>;
  recordedPref: boolean;
  board: ReturnType<typeof getBoardService>;
  taskMatch: RegExpMatchArray | null;
  targetTask: BoardTask | undefined;
  cognitive: CognitiveContext;
  memoryText: string;
  isAskingTaskSummary: boolean;
  isAskingRecentTasks: boolean;
  isAskingStatus: boolean;
  primarySnapshot: SystemSnapshot;
  fromSnapshot: string | undefined;
  snapshotFor: (reader: 'primary' | 'secondary' | 'frontier') => SystemSnapshot;
  escalateToFrontier?: (ctx: SensoryResponseContext, targetTask?: BoardTask, cognitive?: CognitiveContext) => Promise<string>;
}

/** The turns of the conversation a model is shown: the newest few, each cut, as chat messages. */
export function historyMessages(
  history: SensoryResponseContext['history'],
  turns: number,
  maxChars: number
): Array<{ role: string; content: string }> {
  return (history ?? [])
    .filter((m: { role: string; content: string }) => (m.role === 'user' || m.role === 'assistant') && m.content?.trim())
    .slice(-turns)
    .map((m: { role: string; content: string }) => ({
      role: m.role,
      content: m.content.length > maxChars ? `${m.content.slice(0, maxChars)}…` : m.content,
    }));
}

/**
 * Builds a concise 2-3 sentence factual spoken briefing (active task, last outcome, main blocker)
 * with no markdown, slash commands, or raw task IDs.
 */
export function buildVoiceBriefing(
  board?: ReturnType<typeof getBoardService>,
  vitals?: ReturnType<ReturnType<typeof getEntity>['getVitals']>
): string {
  const tasks = board?.snapshot().tasks ?? [];
  const runningTasks = tasks.filter((t) => t.status === 'running');
  const isRoutineFocus = Boolean(vitals?.currentFocus?.taskId?.startsWith('routine-'));
  const runningTitle =
    runningTasks[0]?.title ?? (!board || isRoutineFocus ? vitals?.currentFocus?.title : undefined);

  const sentence1 = runningTitle
    ? `Currently running ${runningTitle}.`
    : 'Nothing is actively running right now.';

  const doneTask = tasks.find((t) => t.status === 'done');
  const todoCount = tasks.filter((t) => t.status === 'todo').length;
  const backlogCount = tasks.filter((t) => t.status === 'backlog').length;
  const sentence2 = doneTask
    ? `The last completed task was ${doneTask.title}.`
    : todoCount > 0
      ? `There ${todoCount === 1 ? 'is 1 task' : `are ${todoCount} tasks`} queued in to-do.`
      : backlogCount > 0
        ? `There ${backlogCount === 1 ? 'is 1 item' : `are ${backlogCount} items`} in the backlog.`
        : 'There are no completed or queued tasks on the board yet.';

  const failedTask = tasks.find((t) => t.status === 'failed');
  const approvalTask = tasks.find((t) => t.status === 'awaiting_approval');
  const sentence3 = failedTask
    ? `The main blocker is a failed task: ${failedTask.title}.`
    : approvalTask
      ? `${approvalTask.title} is waiting for your approval.`
      : 'There are no active blockers—tell me what you want to check or run next.';

  return `${sentence1} ${sentence2} ${sentence3}`;
}

const VOICE_HELP_DUMP_REGEX =
  /(?:(?:^|\n)\s*[•*-]\s*`?\/(?:help|status|slm|task|tasks|clear|board|schedule|run)\b|available commands\s*:|prints registered commands|send\s+`?\/help`?\s+to\s+see)/i;

const VOICE_SLASH_COMMAND_TOKEN_REGEX = /(?:^|\s)`?\/(?:help|status|slm|task|tasks|clear|board|schedule|run)`?\b/gi;

const VOICE_FILLER_CLICHE_REGEX =
  /\b(?:executive partner|ready to jump on a call|jump on a call|i have plenty of data|awaiting your instructions|ready and awaiting|send me a (?:prompt|request) or \/help|use \/status or \/tasks|use \/tasks or \/status)\b/i;

/**
 * Narrow post-generation guard scoped strictly to `ctx.voice` replies:
 * - Replaces raw `/help` command menus with a concise factual voice briefing.
 * - Strips generic "executive partner" / filler clichés while preserving grounded technical sentences.
 */
export function sanitizeVoiceReply(
  content: string,
  board?: ReturnType<typeof getBoardService>,
  vitals?: ReturnType<ReturnType<typeof getEntity>['getVitals']>
): string {
  const trimmed = content.trim();
  if (!trimmed) return buildVoiceBriefing(board, vitals);

  const slashMatches = trimmed.match(VOICE_SLASH_COMMAND_TOKEN_REGEX) ?? [];
  if (VOICE_HELP_DUMP_REGEX.test(trimmed) || slashMatches.length >= 2) {
    return buildVoiceBriefing(board, vitals);
  }

  if (!VOICE_FILLER_CLICHE_REGEX.test(trimmed)) {
    return trimmed;
  }

  const sentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const kept = sentences.filter((s) => !VOICE_FILLER_CLICHE_REGEX.test(s));
  if (kept.length > 0) {
    return kept.join(' ');
  }
  return buildVoiceBriefing(board, vitals);
}

/**
 * A compact, read-only receipt of live board state that chat replies can quote
 * instead of inventing status prose. Every field comes from the board snapshot
 * or entity vitals, never from the model's imagination.
 */
export interface StatusReceipt {
  running: Array<{ id: string; title: string; app: string; startedAt?: string }>;
  awaitingApproval: Array<{ id: string; title: string; app: string }>;
  todoCount: number;
  backlogCount: number;
  finished: Array<{ id: string; title: string; status: string; mutatedFiles: number }>;
  activeRuns: number;
}

/** Builds a deterministic receipt of live board state. Never throws. */
export function buildStatusReceipt(board?: ReturnType<typeof getBoardService>): StatusReceipt {
  const tasks: BoardTask[] = board?.snapshot().tasks ?? [];

  const running = tasks
    .filter((t) => t.status === 'running')
    .map((t) => ({ id: t.id, title: t.title, app: t.app, startedAt: t.startedAt }));

  const awaitingApproval = tasks
    .filter((t) => t.status === 'awaiting_approval')
    .map((t) => ({ id: t.id, title: t.title, app: t.app }));

  const finished = tasks
    .filter((t) => t.status === 'done' || t.status === 'failed')
    .sort((a, b) => Date.parse(b.finishedAt ?? b.updatedAt) - Date.parse(a.finishedAt ?? a.updatedAt))
    .slice(0, 5)
    .map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      mutatedFiles: t.result?.mutatedFiles?.length ?? 0,
    }));

  return {
    running,
    awaitingApproval,
    todoCount: tasks.filter((t) => t.status === 'todo').length,
    backlogCount: tasks.filter((t) => t.status === 'backlog').length,
    finished,
    activeRuns: tasks.filter((t) => t.status === 'running').length,
  };
}

/** Renders a StatusReceipt as a compact text block for injection into chat replies. */
export function renderStatusReceipt(receipt: StatusReceipt): string {
  const lines: string[] = [];

  if (receipt.running.length > 0) {
    lines.push(`*Active runs:* ${receipt.running.map((r) => `\`${r.id}\` "${r.title}" (${r.app})`).join('; ')}`);
  }

  if (receipt.awaitingApproval.length > 0) {
    lines.push(`*Awaiting approval:* ${receipt.awaitingApproval.map((r) => `\`${r.id}\` "${r.title}"`).join('; ')}`);
  }

  lines.push(`*Queue:* ${receipt.todoCount} to-do, ${receipt.backlogCount} backlog`);

  if (receipt.finished.length > 0) {
    lines.push(`*Recent:* ${receipt.finished.map((r) => `\`${r.id}\` "${r.title}" → ${r.status} (${r.mutatedFiles} files)`).join('; ')}`);
  }

  return lines.join('\n');
}

/** The answer to "what are you doing?": the task in focus, if any, and what the snapshot has on it. */
export function statusReply(turn: ChatTurn, voice = false): string {
  const { vitals, board, fromSnapshot } = turn;
  if (voice) return buildVoiceBriefing(board, vitals);
  const runningTasks = board?.snapshot().tasks.filter((t) => t.status === 'running') ?? [];
  const isRoutineFocus = Boolean(vitals.currentFocus?.taskId?.startsWith('routine-'));
  const running =
    runningTasks.length > 0
      ? { taskId: runningTasks[0].id, title: runningTasks[0].title }
      : !board || isRoutineFocus
        ? vitals.currentFocus
        : undefined;
  const detail = fromSnapshot ? `\n\n${fromSnapshot}` : '';
  if (running) {
    const energyInfo = vitals.metabolism.frontierEnabled
      ? ` (frontier energy: ${vitals.metabolism.energyPercent}%)`
      : '';
    const receipt = renderStatusReceipt(buildStatusReceipt(board));
    return `I received your message. I am currently processing "${running.title}"${running.taskId ? ` [${running.taskId}]` : ''}${energyInfo}.\n\n${receipt}${detail}`;
  }
  const receipt = renderStatusReceipt(buildStatusReceipt(board));
  return `I received your message. There are no active tasks or routines processing right now. The pipeline is idle, vigilant, and ready for your requests.\n\n${receipt}${detail}`;
}

/**
 * Matches conversational model claims that work is being initiated/executed right now
 * (e.g., "I'm initiating these steps now", "I have queued/started the sync") without
 * actual tool or board backing.
 */
import { recordModelAttribution, getLastModelAttribution, type ModelAttributionRecord } from './model_attribution.js';
export { recordModelAttribution, getLastModelAttribution, type ModelAttributionRecord };

const UNBACKED_EXECUTION_CLAIM =
  /\b(?:(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:currently\s+)?(?:going\s+to\s+|about\s+to\s+)?(?:initiating|starting|kicking\s+off|launching|executing|running|triggering|dispatching|moving|promoting|filtering|queuing|queueing|picking|getting\s+to\s+work\s+on|analy[sz]ing|triaging)\s+(?:these|those|the|this|a\s+|high[- ]impact\s+|best\s+)?[\w\s-]{0,40}?\b(?:now|right\s+now|immediately|into\s+the\s+(?:active\s+)?queue|to\s+(?:to-?do|backlog|in\s+progress)|proposals?|tasks?|items?|backlog|queue)|(?:i\s+will|i'?ll|we\s+will|we'?ll|let\s+me)\s+(?:analy[sz]e|filter|triage|move|promote|prioritize|queue|enqueue|pick|start|run|execute|get\s+to\s+work\s+on)\s+(?:the\s+|these\s+|those\s+|high[- ]impact\s+|ideation\s+|best\s+)?[\w\s-]{0,50}?\b(?:proposals?|tasks?|items?|backlog|queue|one|now|immediately)|(?:i\s+have|i'?ve|we\s+have|we'?ve)\s+(?:initiated|started|launched|executed|triggered|dispatched|queued|created|moved|promoted|filtered)\s+(?:these|those|the|this|a\s+)?(?:[\w-]+\s+){0,2}(?:steps|tasks?|proposals?|sweep|sync|protocol|workflow|pipeline|run|initiative)|(?:initiating|executing)\s+(?:these|those|the)\s+(?:steps|tasks?)\s+now)\b/i;

const BACKED_ID_REGEX = /\b(?:TASK-[A-Z0-9]{6,}|run:[a-z0-9-]{4,})\b/gi;

const TASK_ID_CLAIM_REGEX = /\bTASK-[A-Z0-9]{6,}\b/gi;
const ACTIVE_RUNS_COUNT_REGEX = /\bActive Runs:\s*(\d+)/i;
const NO_ACTIVITY_CLAIM =
  /\b(?:nothing(?:'s| is)? (?:running|queued|in progress)|no (?:active )?(?:runs?|tasks?)(?: are)? (?:running|active|in progress|queued)|the queue is empty)\b/i;
const RUNNING_CLAIM = /\b(?:running|executing|in progress)\b/i;
const STOP_CLAIM = /\b(?:failed|finished|completed|done|rolled back|rolled_back|cancelled|canceled|stopped)\b/i;

/** The reply text around a task ID, used to judge what the reply claims about that task. */
function claimWindow(content: string, id: string): string {
  const at = content.toUpperCase().indexOf(id);
  if (at === -1) return content;
  return content.slice(Math.max(0, at - 80), at + id.length + 120);
}

/**
 * Deterministic corrections for run/queue claims that the board receipt contradicts: a "nothing is running"
 * reply while runs are active, an "Active Runs: N" that disagrees with the board, or a task ID described as
 * running/finished the other way round. Every note comes from the board snapshot, never from the model.
 */
export function statusContradictions(
  content: string,
  board?: ReturnType<typeof getBoardService>,
  receipt: StatusReceipt = buildStatusReceipt(board)
): string[] {
  const byId = new Map((board?.snapshot().tasks ?? []).map((t) => [t.id.toUpperCase(), t]));
  const notes: string[] = [];

  if (NO_ACTIVITY_CLAIM.test(content) && receipt.activeRuns > 0) {
    notes.push(
      `Correction: ${receipt.activeRuns} run(s) are active right now: ${receipt.running.map((r) => `\`${r.id}\` "${r.title}"`).join('; ')}.`
    );
  }

  const count = content.match(ACTIVE_RUNS_COUNT_REGEX);
  if (count && Number(count[1]) !== receipt.activeRuns) {
    notes.push(`Correction: the board shows ${receipt.activeRuns} active run(s), not ${count[1]}.`);
  }

  const seen = new Set<string>();
  for (const raw of content.match(TASK_ID_CLAIM_REGEX) ?? []) {
    const id = raw.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const task = byId.get(id);
    if (!task) {
      notes.push(`Correction: \`${id}\` is not on the board.`);
      continue;
    }
    const window = claimWindow(content, id);
    if (RUNNING_CLAIM.test(window) && task.status !== 'running') {
      notes.push(`Correction: \`${id}\` is ${task.status}, not running.`);
    } else if (STOP_CLAIM.test(window) && task.status === 'running') {
      notes.push(`Correction: \`${id}\` is still running; the board has no finished result for it.`);
    }
  }
  return notes;
}

/**
 * Prevents conversational SLM replies from falsely claiming that tasks or workflows were
 * started/initiated when no real board task or workflow run ID backs the claim, and appends
 * corrections when the reply's run/queue statements disagree with the board receipt.
 */
export function guardUnbackedExecutionClaim(
  content: string,
  board?: ReturnType<typeof getBoardService>
): string {
  const receipt = buildStatusReceipt(board);
  const notes: string[] = [];

  if (UNBACKED_EXECUTION_CLAIM.test(content)) {
    const snapshot = board?.snapshot();
    const citedIds = content.match(BACKED_ID_REGEX) ?? [];
    const existingIds = new Set((snapshot?.tasks ?? []).map((t) => t.id.toUpperCase()));
    const backed = citedIds.some((id) => existingIds.has(id.toUpperCase()));
    if (!backed) {
      notes.push(
        `Note: No board task or workflow run was actually queued or started by this chat reply (Active Runs: ${receipt.activeRuns}). Say \`run TASK-...\` or \`auto-pick\` to move one to To Do.`
      );
    }
  }

  notes.push(...statusContradictions(content, board, receipt));
  if (notes.length === 0) return content;
  return `${content}\n\n${notes.map((n) => `⚠️ ${n}`).join('\n')}\n\n${renderStatusReceipt(receipt)}`;
}

/** First-person or reported git actions a chat reply cannot have performed: chat runs no git. */
const GIT_ACTION_CLAIM =
  /\b(?:(?:i|we)(?:'ve| have| just| already)?\s+(?:pushed|committed|merged|deployed|force-?pushed)|(?:pushed|committed|merged)\s+(?:it\s+)?(?:to|into)\s+(?:origin|github|the\s+remote))\b/i;
const CLEAN_TREE_CLAIM = /\b(?:working tree (?:is )?clean|clean (?:working )?tree|nothing to commit|no (?:uncommitted|pending) changes)\b/i;
const DIRTY_TREE_CLAIM = /\b(?:(?:uncommitted|pending) (?:changes|files)|dirty (?:tree|working tree))\b/i;
const ON_MAIN_CLAIM = /\b(?:on|checkout(?:ed)?\s+(?:to)?)\s+(?:the\s+)?(?:branch\s+)?(?:main|master)\b/i;

/** Corrections for git claims the repo receipt contradicts or cannot back. Pure: the receipt is passed in. */
export function gitContradictions(content: string, receipt?: GitReceipt): string[] {
  if (!receipt) return [];
  const notes: string[] = [];
  if (GIT_ACTION_CLAIM.test(content)) {
    notes.push(`Note: this chat reply did not run git. Current repo: ${renderGitReceipt(receipt)}.`);
  }
  if (CLEAN_TREE_CLAIM.test(content) && receipt.dirtyFiles > 0) {
    notes.push(`Correction: the working tree is not clean: ${receipt.dirtyFiles} uncommitted file(s).`);
  }
  if (DIRTY_TREE_CLAIM.test(content) && receipt.dirtyFiles === 0) {
    notes.push('Correction: the working tree is clean; there are no uncommitted changes.');
  }
  if (ON_MAIN_CLAIM.test(content)) {
    if (receipt.branch === undefined) {
      notes.push(`Correction: HEAD is detached at \`${receipt.headSha ?? 'unknown'}\`; no branch is checked out.`);
    } else if (receipt.branch !== 'main' && receipt.branch !== 'master') {
      notes.push(`Correction: HEAD is on branch \`${receipt.branch}\`, not \`main\`.`);
    }
  }
  return notes;
}

/** Reads the git receipt only when the reply talks about git, and appends what the repo actually shows. */
export async function groundGitClaims(content: string, options: { root?: string; git?: GitExec } = {}): Promise<string> {
  if (!GIT_ACTION_CLAIM.test(content) && !CLEAN_TREE_CLAIM.test(content) && !DIRTY_TREE_CLAIM.test(content) && !ON_MAIN_CLAIM.test(content)) {
    return content;
  }
  const receipt = await readGitReceipt(options);
  const notes = gitContradictions(content, receipt);
  if (notes.length === 0) return content;
  return `${content}\n\n${notes.map((n) => `⚠️ ${n}`).join('\n')}`;
}

/**
 * What the small model is sent for a spoken question, ordered so its server can keep most of it between questions (see chat_prompt.ts):
 * the system message is the persona, the rules and a short base snapshot, the same for every question until the system changes; the detail
 * that goes with the question, the time and the question itself come last. Short on purpose: the model reads about 80 tokens a second
 * before its first word, and a spoken answer is three sentences.
 */
function voiceSecondaryMessages(
  ctx: SensoryResponseContext,
  turn: ChatTurn,
  persona: string,
  preferenceNote: string
): Array<{ role: string; content: string }> {
  const base = buildBaseSnapshot({ budgetChars: snapshotBudget('voice') });
  const focus = buildFocus({ text: ctx.text, base, targetTask: turn.targetTask, memoryText: recalledForQuestion(turn.memoryText), budgetChars: voiceFocusBudget(ctx.text) });
  return [
    { role: 'system', content: voiceSecondarySystem({ persona, base }) },
    ...historyMessages(ctx.history, 3, 240),
    { role: 'user', content: turnMessage({ question: ctx.text, focus: focus.text, now: new Date(), note: preferenceNote }) },
  ];
}

/** How long a spoken question's model may take to start answering before the next one is tried (`VOICE_FIRST_TOKEN_TIMEOUT_MS`, default 15000; 0 turns it off). */
export function voiceFirstTokenTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VOICE_FIRST_TOKEN_TIMEOUT_MS);
  return env.VOICE_FIRST_TOKEN_TIMEOUT_MS !== undefined && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8000;
}

export function modelPrompts(
  ctx: SensoryResponseContext,
  turn: ChatTurn
): {
  primaryMessages: Array<{ role: string; content: string }>;
  secondaryMessages: Array<{ role: string; content: string }>;
} {
  const persona = getAssistantProfileContext();
  const preferenceNote = turn.recordedPref
    ? "You have just saved the owner's stated preference to your memory notes; say so."
    : '';
  const base = buildBaseSnapshot();
  const focus = buildFocus({
    text: ctx.text,
    base,
    ...(ctx.voice && { budgetChars: voiceFocusBudget(ctx.text) }),
    targetTask: turn.targetTask,
    memoryText: recalledForQuestion(turn.memoryText),
  });
  return {
    primaryMessages: [
      { role: 'system', content: primarySystem({ persona, base }) },
      ...(ctx.voice ? historyMessages(ctx.history, 6, 400) : historyMessages(ctx.history, 12, 900)),
      {
        role: 'user',
        content: turnMessage({
          question: ctx.text,
          focus: focus.text,
          now: new Date(),
          note: [preferenceNote, ctx.voice ? VOICE_NOTE : ''].filter(Boolean).join(' '),
          channel: ctx.channel,
          senderName: ctx.senderName,
        }),
      },
    ],
    secondaryMessages: ctx.voice
      ? voiceSecondaryMessages(ctx, turn, persona, preferenceNote)
      : [
      {
        role: 'system',
        content: [
          persona.split('\n')[0],
          CHAT_RULES_CORE,
          preferenceNote,
          snapshotHeader(ctx.channel, ctx.senderName),
          turn.snapshotFor('secondary').text,
          '=== END SNAPSHOT ===',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
      ...historyMessages(ctx.history, 3, 240),
      { role: 'user', content: ctx.text },
    ],
  };
}

/** Stage 1: Context-free reflex replies */
export async function replyWithoutContext(trimmed: string): Promise<string | undefined> {
  const cmdMatch = trimmed.match(/^\/([a-z0-9_-]+)(?:\s+(.*))?$/i);
  if (cmdMatch) {
    const verb = cmdMatch[1].toLowerCase();
    const argsRaw = (cmdMatch[2] ?? '').trim();
    return await handleSlashCommand(verb, { text: argsRaw });
  }

  if (WAKE_WORD_REGEX.test(trimmed)) return "Yes? I'm listening.";
  if (IDENTITY_QUERY_REGEX.test(trimmed)) return describeAssistantIdentity();

  const pleasantry = pleasantryReply(trimmed);
  if (pleasantry) {
    recordChatStage('reply:data', 0);
    return pleasantry;
  }

  if (asksForAgents(trimmed)) {
    return `Active team agents: ${activeAgentNames().join(', ')}. I can call and coordinate with these specialists for architecture, development, devops, audits, and code review.`;
  }

  return undefined;
}

const DETAIL_FOLLOWUP_REGEX =
  /\b(?:about\s+what|what(?:'s|\s+is|\s+was)\s+.*\s+about|summari[sz]e|explain|give\s+me\s+(?:the\s+)?details?|details?|briefing|describe|tell\s+me\s+more)\b/i;

const PRIOR_STATUS_BLOCK_REGEX =
  /Agent Pipeline Status|Status:\s*\d+\s+active\s+run|I am currently processing\s+"|There are no active tasks or routines processing right now/i;

/** Stage 2: Data-first deterministic answers from snapshot / stores */
export function replyFromData(
  turn: ChatTurn,
  spoken = false,
  history?: SensoryResponseContext['history']
): string | undefined {
  const { trimmed, taskMatch, isAskingTaskSummary, isAskingRecentTasks, recordedPref, isAskingStatus, primarySnapshot, fromSnapshot } = turn;
  if (taskMatch || isAskingTaskSummary || isAskingRecentTasks || recordedPref || !isStateLookup(trimmed, primarySnapshot.topics)) {
    return undefined;
  }
  if (isAskingStatus) {
    // Detail/briefing follow-ups or consecutive turns after a status card must escalate to the model instead of repeating the static card
    if (DETAIL_FOLLOWUP_REGEX.test(trimmed)) return undefined;
    const prevAssistant = [...(history ?? [])].reverse().find((m) => m.role === 'assistant')?.content ?? '';
    if (PRIOR_STATUS_BLOCK_REGEX.test(prevAssistant)) return undefined;
  }
  const direct = isAskingStatus
    ? statusReply(turn)
    : spoken
    ? (answerFromSnapshot(primarySnapshot, { spoken: true }) ?? fromSnapshot)
    : fromSnapshot;
  if (!direct) return undefined;
  recordChatStage('reply:data', performance.now() - turn.startedAt);
  return direct;
}

// -------------------------------------------------------------------------------------------------
// Per-session chat answer cache — avoids re-running the model for identical typed questions while
// the snapshot (system state) has not changed. Keys on (normalized text, snapshot text prefix);
// voice turns are never cached because their context (focus, tasks) changes faster than typed chat.
// -------------------------------------------------------------------------------------------------
const _chatAnswerCache = new Map<string, { answer: string; expiresAt: number }>();
const CHAT_CACHE_MAX = 100;
const CHAT_CACHE_TTL_MS = 5 * 60_000;

function _chatCacheKey(text: string, snapshotText: string, contextId?: string): string {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const snapHash = createHash('sha256').update(snapshotText).digest('hex').slice(0, 16);
  return `${contextId ?? ''}|||${norm}|||${snapHash}`;
}

function _lookupChatCache(key: string): string | undefined {
  const entry = _chatAnswerCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) { _chatAnswerCache.delete(key); return undefined; }
  return entry.answer;
}

function _storeChatCache(key: string, answer: string): void {
  if (_chatAnswerCache.size >= CHAT_CACHE_MAX) {
    const first = _chatAnswerCache.keys().next().value;
    if (first !== undefined) _chatAnswerCache.delete(first);
  }
  _chatAnswerCache.set(key, { answer, expiresAt: Date.now() + CHAT_CACHE_TTL_MS });
}

/** Clears the in-process chat answer cache (useful after a major system state change). */
export function clearChatAnswerCache(): void { _chatAnswerCache.clear(); }

// Register with the metrics-reset hook so the cache is cleared between tests (any beforeEach that calls resetChatMetrics).
onMetricsReset(() => _chatAnswerCache.clear());

const BYPASS_CACHE_REGEX = /\b(?:full|all|complete|factual\s+briefing|more\s+detail|don'?t\s+truncate|untruncated|again|retry)\b/i;

function _chatCacheGet(ctx: SensoryResponseContext, turn: ChatTurn): string | undefined {
  if (Boolean(ctx.voice) || BYPASS_CACHE_REGEX.test(ctx.text)) return undefined;
  const key = _chatCacheKey(ctx.text, turn.primarySnapshot.text);
  const cached = _lookupChatCache(key);
  if (cached === undefined) return undefined;
  if (ctx.onToken) ctx.onToken(cached);
  return cached;
}

function _chatCacheSet(ctx: SensoryResponseContext, turn: ChatTurn, answer: string): void {
  if (!Boolean(ctx.voice)) {
    _storeChatCache(_chatCacheKey(ctx.text, turn.primarySnapshot.text), answer);
  }
}

/** Stage 3: SLM / Model turn dispatch */
export async function replyFromModel(
  ctx: SensoryResponseContext,
  turn: ChatTurn,
  waited: () => number
): Promise<string | undefined> {
  const slmModel = process.env.PRIMARY_SLM_MODEL || process.env.WORKER_SLM_MODEL || process.env.LOCAL_LLM_MODEL;
  if (process.env.VITEST || !slmModel || /^(off|false|0|none)$/i.test(slmModel)) return undefined;

  const cacheHit = _chatCacheGet(ctx, turn);
  if (cacheHit !== undefined) {
    recordChatStage('reply:cache', 0);
    return cacheHit;
  }

  const modelStartedAt = performance.now();
  try {
    const isVoice = Boolean(ctx.voice);
    const { primaryMessages, secondaryMessages } = modelPrompts(ctx, turn);
    if (debugPromptsEnabled()) {
      console.log(
        `[Chat] prompt: ${promptFingerprint([
          { ...primaryMessages[0], content: primarySystemAsSent(primaryMessages[0].content) },
          ...primaryMessages.slice(1),
        ])}`
      );
    }
    const { primary: chatTimeout, fallback: chatFallbackTimeout } = modelPatience(ctx.deadlineAt);
    ctx.onStatus?.('thinking');

    let firstWordAfter: number | undefined;
    const onToken = ctx.onToken
      ? (delta: string) => {
          if (firstWordAfter === undefined) {
            firstWordAfter = waited();
            recordChatStage('ttft', performance.now() - modelStartedAt);
          }
          ctx.onToken?.(delta);
        }
      : undefined;

    // First-word deadline. Voice always has one (its latency contract). Typed chat is OFF by default because a legitimately cold
    // gemma on a CPU can take ~30 s before its first token, and a tight deadline would force every cold turn onto the weaker 1B;
    // an owner whose prefix is kept warm (see the stable-snapshot + classify-on-secondary fixes) can set PIPELINE_CHAT_FIRST_TOKEN_MS
    // to bound a genuinely stuck primary — a stall there falls through to the fast secondary.
    const typedFirstTokenMs = !isVoice && onToken ? Math.max(0, Number(process.env.PIPELINE_CHAT_FIRST_TOKEN_MS) || 0) : 0;
    const firstTokenMs = isVoice ? voiceFirstTokenTimeoutMs() : typedFirstTokenMs;
    const usePrimaryForVoice = isVoice && voiceUsesPrimary();
    const preferSecondary = isVoice && !usePrimaryForVoice;
    const reasoningEffort = selectReasoningEffort(ctx.text, { voice: isVoice });
    const thinking = reasoningEffort !== 'none';
    const rawTemp = Number(process.env.PIPELINE_CHAT_TEMPERATURE);
    const temperature = Number.isFinite(rawTemp) ? Math.min(1.5, Math.max(0, rawTemp)) : 0.55;
    const baseChatMaxTokens = Math.max(100, Number(process.env.PIPELINE_CHAT_MAX_TOKENS) || 1200);
    const voicePrimaryMaxTokens = Math.max(100, Number(process.env.PIPELINE_VOICE_MAX_TOKENS) || 160);
    const maxTokens = isVoice
      ? (usePrimaryForVoice ? voicePrimaryMaxTokens : Math.min(voicePrimaryMaxTokens, 140))
      : (thinking ? Math.max(baseChatMaxTokens, 2048) : baseChatMaxTokens);

    // Keep token 0 of messages[0] byte-stable across turns (CHAT_DIRECTIVE) so SWA KV-cache checkpoints
    // are not invalidated when thinking toggles; append thinking guidance to the tail user turn instead.
    const dispatchMessages = thinking && primaryMessages.length > 1
      ? [
          ...primaryMessages.slice(0, -1),
          {
            ...primaryMessages[primaryMessages.length - 1],
            content: `${CHAT_THINKING_DIRECTIVE}\n\n${primaryMessages[primaryMessages.length - 1].content}`,
          },
        ]
      : primaryMessages;

    const result = await dispatchPrompt(dispatchMessages, {
      ...(onToken && { onToken }),
      directResponse: !thinking,
      directive: CHAT_DIRECTIVE,
      reasoningEffort,
      voice: isVoice,
      preferSecondary,
      secondaryPrompt: secondaryMessages,
      temperature,
      maxTokens,
      ...(ctx.signal && { signal: ctx.signal }),
      timeoutMs: isVoice ? Math.min(chatTimeout, 15_000) : chatTimeout,
      // Spoken: the small model has seconds, not the half minute a typed question may wait, and silence past a first-word deadline is a failure
      secondaryTimeoutMs: isVoice ? Math.min(chatFallbackTimeout, 20_000) : chatFallbackTimeout,
      ...(firstTokenMs > 0 && { firstTokenTimeoutMs: firstTokenMs }),
    });

    const modelElapsedMs = performance.now() - modelStartedAt;
    recordChatStage(result.routedToSecondary ? 'reply:fallback' : 'reply:model', modelElapsedMs);
    recordModelAttribution(
      {
        model: result.model,
        provider: result.routedToSecondary ? 'secondary' : 'primary',
        lane: 'decision',
        latencyMs: modelElapsedMs,
        at: Date.now(),
      },
      (ctx as { threadId?: string }).threadId
    );
    if (!result.content) {
      recordChatOutcome({
        escalated: false,
        success: false,
        durationMs: modelElapsedMs,
      });
      return undefined;
    }
    const tier = isVoice ? 'voice' : 'conversation';
    const ttftMs = firstWordAfter ?? waited();
    recordChatTier(tier, ttftMs);
    recordTierDecision({
      tier,
      provider: result.routedToSecondary ? 'secondary' : 'primary',
      reasonCategory: 'slm',
      ms: ttftMs,
      ts: Date.now(),
    });

    const reply = await acceptModelReply(ctx, turn, result.content.trim(), performance.now() - modelStartedAt);
    _chatCacheSet(ctx, turn, reply);
    return reply;
  } catch (err) {
    recordChatOutcome({
      escalated: false,
      success: false,
      durationMs: performance.now() - modelStartedAt,
    });
    if (ctx.signal?.aborted) throw err;
    return undefined;
  }
}

async function acceptModelReply(
  ctx: SensoryResponseContext,
  turn: ChatTurn,
  content: string,
  modelDurationMs = 0
): Promise<string> {
  const { targetTask, cognitive, taskMatch, primarySnapshot } = turn;
  const escalate = turn.escalateToFrontier ?? escalateToFrontier;
  if (isEscalationDirective(content)) {
    recordChatOutcome({
      escalated: true,
      success: true,
      durationMs: modelDurationMs,
    });
    return await escalate(ctx, targetTask, cognitive);
  }
  if (/board_list_agents/i.test(content)) {
    recordChatOutcome({ escalated: false, success: true, durationMs: modelDurationMs });
    return `Active team agents: ${activeAgentNames().join(', ')}.`;
  }
  if (/board_get_task|mnemory_get_artifact/i.test(content) && targetTask) {
    recordChatOutcome({ escalated: false, success: true, durationMs: modelDurationMs });
    return formatTaskSummary(targetTask, cognitive.semanticArtifacts);
  }

  const isGenericCanned = /awaiting your instructions|ready and awaiting|message received: "/i.test(content);
  if (taskMatch && isGenericCanned) {
    recordChatOutcome({ escalated: true, success: true, durationMs: modelDurationMs });
    return await escalate(ctx, targetTask, cognitive);
  }
  if (isGenericCanned && primarySnapshot.topics.length > 0) {
    recordChatOutcome({ escalated: false, success: true, durationMs: modelDurationMs });
    const direct = answerFromSnapshot(primarySnapshot);
    if (direct) return direct;
  }
  recordChatOutcome({ escalated: false, success: true, durationMs: modelDurationMs });
  const guarded = guardUnbackedExecutionClaim(content, turn.board);
  const grounded = await groundGitClaims(guarded);
  return ctx.voice ? sanitizeVoiceReply(grounded, turn.board, turn.vitals) : grounded;
}

/** Stage 4: Deterministic fallback when model produces no output */
export async function replyWithoutModel(
  ctx: SensoryResponseContext,
  turn: ChatTurn
): Promise<string> {
  const {
    trimmed,
    vitals,
    board,
    taskMatch,
    targetTask,
    cognitive,
    isAskingTaskSummary,
    isAskingRecentTasks,
    isAskingStatus,
    primarySnapshot,
    fromSnapshot,
    recordedPref,
  } = turn;
  const running = vitals.currentFocus;
  const escalate = turn.escalateToFrontier ?? escalateToFrontier;

  if (targetTask && isAskingTaskSummary) {
    if (frontierAvailable()) {
      return await escalate(ctx, targetTask, cognitive);
    }
    return formatTaskSummary(targetTask, cognitive.semanticArtifacts);
  }
  if (taskMatch && !targetTask && board) {
    return `I looked up \`${taskMatch[1].toUpperCase()}\` on the task board, but could not find a task matching that ID. Use /tasks to view active and recent tasks.`;
  }

  if (isAskingRecentTasks && board) {
    const snap = board.snapshot();
    const recent = snap.tasks.slice(0, 5);
    if (recent.length > 0) {
      const lines = recent.map((t) => {
        const statusEmoji =
          t.status === 'done'
            ? '✅'
            : t.status === 'failed'
              ? '❌'
              : t.status === 'running'
                ? '⏳'
                : '📋';
        return `• ${statusEmoji} \`${t.id}\`: **${t.title}** [${t.status.toUpperCase()}]${t.note ? ` — ${t.note}` : ''}`;
      });
      return [
        '📋 *Recent Tasks from the Board:*',
        '',
        ...lines,
        '',
        'Send "summarize <TASK-ID>" to get detailed findings.',
      ].join('\n');
    }
  }

  if (recordedPref) {
    return running
      ? `I have noted that preference in my memory notes. I'm currently working on "${running.title}", but I will weave this into my next planning cycle.`
      : `I've recorded that preference into my memory notes and will respect it for you.`;
  }

  if (isAskingStatus) return statusReply(turn, Boolean(ctx.voice));

  if (primarySnapshot.topics.length > 0 && fromSnapshot) return fromSnapshot;

  if (ctx.voice) {
    return buildVoiceBriefing(board, vitals);
  }

  if (running) {
    const energyInfo = vitals.metabolism.frontierEnabled
      ? ` (frontier energy: ${vitals.metabolism.energyPercent}%)`
      : '';
    return `I received your message. I am currently working on "${running.title}"${energyInfo}. Use /tasks or /status to observe progress.`;
  }

  if (vitals.state === 'HIBERNATING') {
    return `Message received: Frontier model daily budget is reached ($${vitals.metabolism.spentTodayUsd}/$${vitals.metabolism.dailyBudgetUsd}). Ready to assist using local SLMs.`;
  }

  const isGreeting = !trimmed || /^(hi|hello|hey|greetings|good\s+(morning|afternoon|evening))\b/i.test(trimmed);
  if (isGreeting) {
    return `Hello! I am your personal assistant. I'm active and ready to help you research, draft communications, manage your schedule, and coordinate tasks. Send me a request or /help to see what we can do together.`;
  }

  return `Message received: "${trimmed}". I am currently ready and awaiting your instructions. Send me a request or /help to see available commands.`;
}
