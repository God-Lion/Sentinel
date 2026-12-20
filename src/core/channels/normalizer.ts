/**
 * Parses intent out of a chat message: is it a slash command (`/status`, `/approve`, `/run`), a natural-language
 * initiative request, or a task for the board?
 *
 * Commands use a simple `/verb` prefix, the same in every channel. Everything else is treated as a natural-language
 * initiative description, submitted through the same path as the UI's initiative form. The normaliser does not call
 * an LLM: it pattern-matches commands and wraps the rest as an initiative body with `requestedBy` set to the sender.
 */
import type {
  ChannelId,
  InboundMessage,
  ParsedIntent,
  ResolvedAction,
} from './types.js';
import type { IntentClassifier, CerebralHemisphere } from './intent_classifier.js';
import { classifyOperationalDomain } from './intent_classifier.js';
import { IDENTITY_QUERY_REGEX, WAKE_WORD_REGEX } from './identity.js';
import {
  CASUAL_CHAT_REGEX,
  PLEASANTRY_REGEX,
  READ_ONLY_FOLLOWUP_REGEX,
  REQUEST_PHRASE_REGEX,
  WORK_VERB_REGEX,
  ACTION_VERB_REGEX,
  hasActionableWorkSignal,
  isExplainOnlyTurn,
} from './patterns.js';

/** Slash commands the gateway recognises. They are case-insensitive and may have arguments after a space. */
const COMMANDS: Record<string, string> = {
  '/status': 'status',
  '/approve': 'approve',
  '/reject': 'reject',
  '/revise': 'revise',
  '/run': 'run',
  '/stop': 'stop',
  '/cancel': 'cancel',
  '/schedule': 'schedule',
  '/tasks': 'tasks',
  '/task': 'task',
  '/help': 'help',
  '/board': 'board',
  '/slm': 'slm',
  '/clear': 'clear',
  '/goal': 'goal',
  '/extend': 'extend',
  '/trust': 'trust',
  '/graphify': 'graphify',
};

export const COMMAND_REGEX = /^\/([a-z0-9_-]+)(?:\s+(.*))?$/;

/** Pattern matching conversational requests to transform ongoing chat into a board task */
export const CONVERT_TO_TASK_REGEX =
  /\b(?:transform|turn|convert|make|create)\s+(?:this\s+)?(?:conversation|discussion|chat|requirement|spec|context|what we (?:just )?talked about|it)\s+(?:in)?to\s+(?:a\s+)?(?:board\s+)?task\b|\bcreate\s+(?:a\s+)?task\s+from\s+(?:this\s+)?(?:conversation|discussion|chat|requirement|spec|context|what we (?:just )?talked about|thread)\b/i;

/** Pattern matching explicit requests to place the current discussion onto the board or to-do list. */
export const ADD_TO_BOARD_REGEX =
  /\b(?:add|put|move|push|queue|turn|save)\s+(?:this|that|it|the\s+(?:conversation|discussion|chat|thread|requirement|spec))\s+(?:on|in|(?:in)?to)\s+(?:the\s+)?(?:task\s+)?(?:board|to-?do(?:\s+list)?|backlog)\b/i;

const HYPOTHETICAL_CONVERT_REGEX =
  /^(?:should\s+we|do\s+you\s+think|why\s+(?:did|would|should)|would\s+it\s+make\s+sense|is\s+it\s+worth|what\s+if\s+we)\b/i;

/** True only when the message explicitly asks to convert the conversation into a board/to-do task. */
export function isExplicitConvertToTask(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || HYPOTHETICAL_CONVERT_REGEX.test(trimmed)) return false;
  return CONVERT_TO_TASK_REGEX.test(trimmed) || ADD_TO_BOARD_REGEX.test(trimmed);
}

const CONVERSATIONAL_QUESTION_LEAD_REGEX =
  /^(?:what|which|who|whom|whose|why|how|when|where|is|are|am|was|were|do\s+you|does|did|have\s+you|has|would\s+you\s+think)\b/i;

function isConversationalFallback(text: string): boolean {
  if (PLEASANTRY_REGEX.test(text) || CASUAL_CHAT_REGEX.test(text) || READ_ONLY_FOLLOWUP_REGEX.test(text) || isExplainOnlyTurn(text)) return true;
  if (IDENTITY_QUERY_REGEX.test(text) || WAKE_WORD_REGEX.test(text)) return true;
  const directWorkQuestion =
    REQUEST_PHRASE_REGEX.test(text) && (WORK_VERB_REGEX.test(text) || ACTION_VERB_REGEX.test(text));
  if ((/\?\s*$/.test(text) || CONVERSATIONAL_QUESTION_LEAD_REGEX.test(text)) && !directWorkQuestion) {
    return true;
  }
  return !text.includes('\n') && !hasActionableWorkSignal(text);
}

/** Pattern matching conversational queries asking what the system is currently doing, processing, or running */
export const STATUS_QUERY_REGEX =
  /(?:what|which tasks?|any tasks?)\s+(?:are\s+you\s+(?:currently\s+)?(?:doing|working\s+on|processing)|is\s+(?:currently\s+)?(?:processing|running|executing)|are\s+(?:currently\s+)?(?:running|processing|in\s+progress)|is\s+running|is\s+active)|(?:what's|whats)\s+(?:currently\s+)?(?:running|processing|executing|happening|active|going\s+on)|(?:what\s+is|what's|whats)\s+(?:your\s+)?(?:current\s+)?(?:status|progress|focus|processing)|(?:what|which)\s+(?:tasks?|acts?|work|items?)\s+(?:have|has|was|were|got)\s+(?:been\s+)?(?:done|completed|finished)(?:\s+(?:last\s+night|yesterday|today))?/i;

const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 4000;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function replyTarget(msg: InboundMessage) {
  return { channel: msg.channel, threadId: msg.threadId, replyTo: msg.replyTo } as const;
}

/** Sources whose text must never trigger control commands (`/stop`, `/approve`, etc.). */
const SUPPRESSED_COMMAND_SOURCES = new Set<string>(['internal_digest', 'quoted_reply', 'external_artifact']);

export function isCommandInterpretationSuppressed(msg: Pick<InboundMessage, 'commandInterpretationSuppressed' | 'commandSource'>): boolean {
  return msg.commandInterpretationSuppressed === true || (msg.commandSource !== undefined && SUPPRESSED_COMMAND_SOURCES.has(msg.commandSource));
}

/**
 * Turns an inbound message into a resolved action the gateway can act on.
 *
 * Slash commands are mapped to `command` actions (unless `commandInterpretationSuppressed` is set). Everything else
 * becomes an `initiative` action, with the full message text as the initiative description. A very short message
 * (fewer than 10 characters that is not a command) is treated as a reply to a running conversation thread, not a new initiative.
 */
export function parseIntent(msg: InboundMessage, defaultApp?: string): ParsedIntent {
  const text = (msg.text ?? '').trim();
  const target = replyTarget(msg);
  const suppressCommands = isCommandInterpretationSuppressed(msg);

  // Slash command extraction with prefix matching (skipped when command interpretation is suppressed)
  const cmdMatch = suppressCommands ? null : text.match(COMMAND_REGEX);
  if (cmdMatch) {
    const verb = cmdMatch[1].toLowerCase();
    const argsRaw = (cmdMatch[2] ?? '').trim();
    const command = COMMANDS['/' + verb] || verb;

    // Explicit manual trigger to transform chat history into task
    if (command === 'task' && argsRaw.toLowerCase() === 'create') {
      return {
        action: { kind: 'convert_to_task', text: argsRaw, isCommand: true },
        replyTarget: target,
        isCommand: true,
      };
    }

    const args: Record<string, unknown> = {};
    if (argsRaw) args.text = argsRaw;
    // /approve, /reject, and /revise take an initiative id as the first argument
    if ((command === 'approve' || command === 'reject' || command === 'revise') && argsRaw) {
      const [id, ...rest] = argsRaw.split(/\s+/);
      args.initiativeId = id;
      if (rest.length > 0) args.justification = rest.join(' ');
    }
    // /run takes a task id or a schedule id
    if ((command === 'run' || command === 'stop' || command === 'cancel') && argsRaw) {
      args.id = argsRaw.split(/\s+/)[0];
    }
    return {
      action: { kind: 'command', command, args, isCommand: true },
      replyTarget: target,
      isCommand: true,
    };
  }

  // Conversational transformation trigger: transform chat into a board task
  if (isExplicitConvertToTask(text)) {
    return { action: { kind: 'convert_to_task', text }, replyTarget: target };
  }

  // Conversational status query trigger: route queries about current processing / status directly to status command
  if (STATUS_QUERY_REGEX.test(text)) {
    return {
      action: { kind: 'command', command: 'status', args: {} },
      replyTarget: target,
    };
  }

  // Web in-process chat messages are interactive conversational discussions routed via SLM dispatcher
  if (msg.channel === 'web') {
    return { action: { kind: 'reply', text }, replyTarget: target };
  }

  // Very short text or casual/non-work text without a command: default to conversational reply
  if (text.length > 0 && (text.length < 10 || isConversationalFallback(text))) {
    return { action: { kind: 'reply', text }, replyTarget: target };
  }

  // Natural-language initiative
  return { action: initiativeAction(msg, text, defaultApp), replyTarget: target };
}

/** Wraps a plain-language request as an initiative: first line is the title, the rest (or all of it) the description. */
function initiativeAction(msg: InboundMessage, text: string, defaultApp?: string): ResolvedAction {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const title = clip(lines[0] ?? 'Chat request', MAX_TITLE_CHARS);
  const description = clip(lines.slice(1).join('\n') || text, MAX_DESCRIPTION_CHARS);

  const thalamic = classifyOperationalDomain(text);
  const chosenApp = (thalamic.domain === 'engineering' && defaultApp) ? defaultApp : (defaultApp ?? thalamic.targetProfile);

  const initiative: Record<string, unknown> = {
    title,
    description,
    requestedBy: `${msg.channel}:${msg.userName ?? msg.userId}`,
    source: msg.channel,
    sourceThreadId: msg.threadId,
    domain: thalamic.domain,
  };

  return { kind: 'initiative', app: chosenApp, initiative };
}

/**
 * `parseIntent` with an optional small local model in front of it for plain-language messages.
 *
 * Slash commands always use the regex. For anything else the classifier decides between a read-only command, an
 * initiative, chat or noise. An initiative keeps the regex's title and the sender's full text: the model only routes,
 * it does not rewrite what was asked. With no classifier, or when it fails, this is exactly `parseIntent`.
 */
export async function resolveIntent(
  msg: InboundMessage,
  defaultApp?: string,
  classifier?: IntentClassifier,
  signal?: AbortSignal,
  voice?: boolean
): Promise<ParsedIntent> {
  const text = (msg.text ?? '').trim();
  const fallback = parseIntent(msg, defaultApp);
  if (!classifier || !text || text.startsWith('/') || fallback.action.kind === 'command' || fallback.action.kind === 'convert_to_task') return fallback;

  if (signal?.aborted) return fallback;
  const result = await classifier.classify(text, { signal, voice });
  if (!result || signal?.aborted) return fallback;

  const target = fallback.replyTarget;
  switch (result.intent) {
    case 'convert_to_task':
      return { action: { kind: 'convert_to_task', text }, replyTarget: target };
    case 'command':
      return result.command
        ? { action: { kind: 'command', command: result.command, args: {} }, replyTarget: target }
        : fallback;
    case 'chat':
      return { action: { kind: 'reply', text }, replyTarget: target };
    case 'ignore':
      return { action: { kind: 'ignore' }, replyTarget: target };
    case 'initiative': {
      const thalamicDomain = result.domain ?? 'engineering';
      const chosenApp =
        thalamicDomain === 'engineering' && defaultApp
          ? defaultApp
          : (result.targetProfile ?? defaultApp);

      return fallback.action.kind === 'initiative'
        ? {
            ...fallback,
            action: {
              ...fallback.action,
              app: chosenApp ?? fallback.action.app,
              initiative: {
                ...fallback.action.initiative,
                domain: thalamicDomain,
              },
            },
          }
        : { action: initiativeAction(msg, text, chosenApp), replyTarget: target };
    }
  }
}

/** The help text shown when someone sends `/help`. */
export function helpText(): string {
  return [
    '🤖 *Agent Pipeline — Registered Commands*',
    '',
    '`/help` — show available commands',
    '`/status` — server vitals, active run IDs, and Autopilot state',
    '`/slm` — query SLM Dispatcher health (Primary & Secondary)',
    '`/task [title]` or `/tasks` — create a task immediately, or `/task create` to transform chat, or list tasks',
    '`/clear` — clear session context',
    '`/board` — board summary',
    '`/run <id>` — run a task or schedule',
    '`/stop <id>` — stop a running initiative',
    '`/approve <id> [reason]` — approve an approval gate',
    '`/reject <id> [reason]` — reject an approval gate (`/approve` alone settles the one that waits)',
    '`/extend [usd]` — add to the budget for today; `/trust` — what waits for you and the standing permissions in force',
    '`/schedule` — list schedules',
    '',
    'Or just type a request in plain language — it becomes an initiative.',
  ].join('\n');
}
