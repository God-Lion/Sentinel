/**
 * Grounded answers for three chat failure modes:
 *  1. Task-completion & details follow-ups ("what was that task about?", "read me the details") ->
 *     reads real status/summary/artifacts from `board.db` (explicitly reporting "still running" when active).
 *  2. Repo authorship & git-tree identity ("who built this repo?", "who is on the git tree?") ->
 *     reads `git log --format=%an`, `package.json`, and `SERAPH` / profile metadata instead of LLM boilerplate.
 *  3. Recurring reply-style preferences ("end every reply with ...") ->
 *     persists `replyFooter` in `preferences.db` (with reset/clear support) instead of hollow promises.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BoardService } from '../board/service.js';
import type { BoardTask } from '../board/types.js';
import { getGlobalPreferenceStore } from '../preferences/store.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { exportSessionBundle, type SessionBundleResult } from '../utils/session_export.js';
import { getRecentThreadTask, rememberThreadTask } from './execution_commands.js';
import { ASSISTANT_NAME } from './identity.js';
import { dispatchPrompt } from './slm_dispatcher.js';
import { getSlmScheduler } from '../models/slm_lanes.js';
import { getLastModelAttribution, recordModelAttribution } from './model_attribution.js';
import { SECONDARY_SLM_MODEL } from '../config/env.js';

const execFileAsync = promisify(execFile);

export type GitRunnerFn = (root: string, args: string[]) => Promise<string>;

const defaultGit: GitRunnerFn = async (root, args) =>
  (await execFileAsync('git', args, { cwd: root, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })).stdout;

// ---- 1. Task outcome & details follow-up detection ----

const EXPLICIT_TASK_DETAIL_REGEX =
  /\b(?:what\s+(?:was|is|did)|summari[sz]e|details?\s+(?:of|on|for|about)|read\s+(?:me\s+)?(?:the\s+)?details?|tell\s+me\s+(?:what|about)|output\s+of|result\s+of)\b.*\b(TASK-[A-Z0-9]{3,})\b/i;

const LAST_TASK_OUTCOME_REGEX =
  /\b(?:summari[sz]e\s+(?:what\s+)?(?:the\s+|that\s+)?(?:last|latest|recent|completed|running|current|active|ideation)?\s*(?:task|run|job)|what\s+(?:was|is)\s+(?:the\s+|that\s+)?(?:last|latest|recent|completed|running|current|active|ideation)?\s*(?:task|run|job|ideation)\s+about|what\s+(?:is|was)\s+(?:currently\s+)?(?:running|processing|executing)\s+(?:about|for|on)|explain\s+(?:the\s+|that\s+)?(?:running|current|active|ideation)\s*(?:task|run|job)|what\s+did\s+(?:the\s+|that\s+)?(?:last|latest|recent)\s+(?:completed\s+)?task\s+(?:do|produce|find|output|say)|last\s+completed\s+task)\b/i;

const DETAILS_FOLLOWUP_REGEX =
  /^(?:(?:no|yes|yeah|yep|ok(?:ay)?|well|so|please)[,!.\s]+)*(?:read\s+me\s+the\s+details|give\s+me\s+the\s+details|show\s+(?:me\s+)?the\s+details|(?:that'?s\s+what\s+i\s+want[.!\s]+)?(?:so\s+)?tell\s+me\s+what\s+(?:(?:it|that)(?:'s|\s+is|\s+was)?\s+|(?:was|is)\s+)?about|what(?:'s|\s+is|\s+was)\s+(?:it|that|this|the\s+running\s+task)\s+about|about\s+what)\W*$/i;

export function isTaskOutcomeQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return EXPLICIT_TASK_DETAIL_REGEX.test(trimmed) || LAST_TASK_OUTCOME_REGEX.test(trimmed) || DETAILS_FOLLOWUP_REGEX.test(trimmed);
}

const BACKLOG_BRIEFING_REGEX =
  /\b(?:(?:full|complete|factual|detailed)\s+(?:backlog|proposal|task)\s*(?:briefing|summary|list|overview|report)?|(?:read|list|show|give\s+me|summari[sz]e)\s+(?:all\s+|the\s+|me\s+(?:all\s+|the\s+)?)?(?:backlog(?:\s+(?:items?|tasks?|proposals?))?|proposals?\s+(?:in\s+the\s+)?backlog)|what(?:'s|\s+is|\s+are)\s+(?:all\s+)?in\s+(?:the\s+)?backlog)\b/i;

/** Whether the user is explicitly asking for a grounded backlog/proposals briefing (never truncated with ellipsis). */
export function isBacklogBriefingQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return BACKLOG_BRIEFING_REGEX.test(trimmed);
}

type BacklogBucket = 'TypeScript / Config Blockers' | 'Code / Type Fixes' | 'Ideation Proposals' | 'Other Backlog Items';

function classifyBacklogBucket(task: BoardTask): BacklogBucket {
  const haystack = `${task.title} ${task.description ?? ''}`.toLowerCase();
  if (/\b(?:tsconfig|typescript|tsc\b|build\s+error|config(?:uration)?|compiler|typecheck|vite\.config|package\.json)\b/.test(haystack)) {
    return 'TypeScript / Config Blockers';
  }
  if (/\b(?:ideation|propos(?:al|ed)|read-only ideation|roadmap|brainstorm|explore|suggest)\b/.test(haystack)) {
    return 'Ideation Proposals';
  }
  if (/\b(?:fix|bug|error|type\s+error|refactor|test|guard|broken|crash|leak|race|lint|warning|strict)\b/.test(haystack)) {
    return 'Code / Type Fixes';
  }
  return 'Other Backlog Items';
}

function cleanTaskDescription(task: BoardTask): string {
  return (task.description || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^Proposed by the entity's read-only ideation(?:\s+routine)?[:.\s-]*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Returns a factual, grouped, plain-English briefing of backlog (and queued To Do) tasks directly from `board.db`. */
export function readBacklogBrief(options: {
  text: string;
  board?: Pick<BoardService, 'get' | 'snapshot'>;
  threadKey?: string;
}): { text: string; markdown: string } {
  const { text, board } = options;
  if (!board) {
    return { text: 'The task board is not enabled on this server.', markdown: 'The task board is not enabled on this server.' };
  }
  const tasks = board.snapshot().tasks;
  const backlog = tasks.filter((t) => t.status === 'backlog');
  const todo = tasks.filter((t) => t.status === 'todo');
  const running = tasks.filter((t) => t.status === 'running');
  const fullRequested = /\b(?:full|all|complete|factual|detailed|every|untruncated|read\s+all)\b/i.test(text);

  if (backlog.length === 0 && todo.length === 0) {
    const msg = `The backlog and To Do queue are empty (Active runs: ${running.length}).`;
    return { text: msg, markdown: msg };
  }

  const formatEntry = (t: BoardTask, idx: number): string => {
    const desc = cleanTaskDescription(t);
    const hasDistinctDesc = desc.length > 0 && desc.toLowerCase() !== t.title.trim().toLowerCase();
    const descPart = hasDistinctDesc
      ? ` — ${fullRequested ? desc : desc.length > 220 ? `${desc.slice(0, 220)}… (say "full backlog" for complete text)` : desc}`
      : '';
    return `${idx + 1}. \`${t.id}\` [${t.app}] **${t.title}**${descPart}`;
  };

  const mdLines: string[] = [
    `**Board Backlog Briefing** (${backlog.length} backlog, ${todo.length} to do, ${running.length} running)`,
  ];
  if (todo.length > 0) {
    mdLines.push('', `**To Do (${todo.length}):**`, ...todo.map(formatEntry));
  }
  if (backlog.length > 0) {
    const bucketOrder: BacklogBucket[] = [
      'TypeScript / Config Blockers',
      'Code / Type Fixes',
      'Ideation Proposals',
      'Other Backlog Items',
    ];
    const grouped = new Map<BacklogBucket, BoardTask[]>();
    for (const item of backlog) {
      const bucket = classifyBacklogBucket(item);
      const list = grouped.get(bucket) ?? [];
      list.push(item);
      grouped.set(bucket, list);
    }
    mdLines.push('', `**Backlog (${backlog.length}):**`);
    for (const bucket of bucketOrder) {
      const items = grouped.get(bucket);
      if (!items?.length) continue;
      mdLines.push('', `*${bucket} (${items.length}):*`, ...items.map(formatEntry));
    }
  }
  const recommended = todo[0] ?? backlog[0];
  if (recommended) {
    if (options.threadKey) {
      rememberThreadTask(options.threadKey, recommended.id, recommended.title);
    }
    mdLines.push('', `**Recommended next action:** Nothing was queued. Say \`run ${recommended.id}\`, \`do it\`, or \`auto-pick\` to start one.`);
  }
  const markdown = mdLines.join('\n');
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, '').replace(/\*/g, ''), markdown };
}

const BACKLOG_SUMMARY_SYSTEM =
  'You are preparing a crisp, plain-English briefing of the task board backlog for the owner. ' +
  'Group the items into clear buckets (e.g. TypeScript / Config Blockers, Code / Type Fixes, Ideation Proposals). ' +
  'For each item, cite its exact TASK-... ID, explain in plain English what it is, why it matters, and end with 1-2 recommended next actions. ' +
  'Use ONLY the task data given — never invent IDs, files, or claims that anything was started or queued.';

/**
 * Produces a plain-English grouped backlog briefing using the secondary SLM (`qwen3:8b`, read-only)
 * when available, falling back cleanly to the deterministic `readBacklogBrief` formatter.
 */
export async function summarizeBacklogBrief(options: {
  text: string;
  board?: Pick<BoardService, 'get' | 'snapshot'>;
  threadKey?: string;
}): Promise<{ text: string; markdown: string }> {
  const deterministic = readBacklogBrief(options);
  const { text, board, threadKey } = options;
  const wantsSummary = /\b(?:summari[sz]e|briefing|plain|explain|group|overview)\b/i.test(text);
  const secModel = (process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL || '').trim();
  const hasSecondary = Boolean(secModel && !/^(off|false|0|none)$/i.test(secModel));
  if (!board || !wantsSummary || !hasSecondary || process.env.VITEST) {
    return deterministic;
  }

  const tasks = board.snapshot().tasks;
  const backlog = tasks.filter((t) => t.status === 'backlog');
  const todo = tasks.filter((t) => t.status === 'todo');
  if (backlog.length === 0 && todo.length === 0) return deterministic;

  const rawItems = [...todo, ...backlog]
    .slice(0, 20)
    .map((t) => `[${t.status.toUpperCase()}] ${t.id} (${t.app}) — ${t.title}\n${cleanTaskDescription(t).slice(0, 500)}`)
    .join('\n\n');

  const startedAt = Date.now();
  try {
    const res = await dispatchPrompt(
      `Owner request: ${text}\n\nBoard items (${todo.length} to do, ${backlog.length} backlog):\n\n${rawItems}`,
      {
        lane: 'decision',
        preferSecondary: true,
        systemPrompt: BACKLOG_SUMMARY_SYSTEM,
        directResponse: true,
        temperature: 0.25,
        maxTokens: 700,
        timeoutMs: 12_000,
      }
    );
    const latencyMs = Date.now() - startedAt;
    recordModelAttribution(
      {
        model: res.model,
        provider: res.routedToSecondary ? 'secondary' : 'primary',
        lane: 'decision',
        latencyMs,
        at: Date.now(),
      },
      threadKey
    );
    const body = res.content.trim();
    if (body) {
      const footer = `\n\n_Briefing generated via \`${res.model}\` (${res.routedToSecondary ? 'secondary' : 'primary'}, ${latencyMs} ms). Say \`run TASK-...\` or \`auto-pick\` to start one._`;
      const markdown = `${body}${footer}`;
      return { text: markdown.replace(/\*\*/g, '').replace(/`/g, '').replace(/_/g, ''), markdown };
    }
  } catch {
    // Fall back cleanly to deterministic briefing
  }
  return deterministic;
}

// ---- 4. Direct verifiable model attribution queries ----

const MODEL_ATTRIBUTION_QUERY_REGEX =
  /\b(?:which\s+model\s+(?:answered|responded|are\s+you\s+using|is\s+answering)|what\s+model\s+(?:answered|responded|are\s+you\s+using)|are\s+you\s+using\s+(?:the\s+)?(?:secondary|primary|small|local)(?:\s+(?:model|slm|one))?|prove\s+(?:you(?:'re|\s+are)\s+using\s+)?(?:the\s+)?(?:secondary|primary)(?:\s+(?:model|slm|one))?)\b/i;

export function isModelAttributionQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return MODEL_ATTRIBUTION_QUERY_REGEX.test(trimmed);
}

const MODEL_PROOF_REQUEST_REGEX =
  /\b(?:prove\s+it|make\s+an?\s+action\s+to\s+prove|test\s+(?:the\s+)?(?:secondary|primary)|ping\s+(?:the\s+)?(?:secondary|primary)|verify\s+(?:the\s+)?(?:secondary|primary))\b/i;

export function readModelAttributionBrief(threadKey?: string): { text: string; markdown: string } {
  const last = getLastModelAttribution(threadKey);
  const telemetry = getSlmScheduler().modelTelemetry();
  const p = telemetry.models.primary;
  const s = telemetry.models.secondary;
  const lastLine = last
    ? `- **Last model turn:** \`${last.model}\` (**${last.provider}**, lane \`${last.lane}\`, ${Math.round(last.latencyMs)} ms)`
    : '- **Last model turn:** No model turn recorded yet in this session (only fast local reflexes have run).';
  const mdLines = [
    '**Live Local SLM Attribution**',
    lastLine,
    `- **Primary (P):** \`${p.model}\` — ${p.state} (inflight ${p.inflight}/${p.slots}${p.loadedInVram ? ', VRAM warm' : ''})`,
    `- **Secondary (S):** \`${s.model}\` — ${s.state} (inflight ${s.inflight}/${s.slots}${s.loadedInVram ? ', VRAM warm' : ''})`,
  ];
  const markdown = mdLines.join('\n');
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
}

/**
 * Answers model attribution questions directly from telemetry, and when the owner asks to "prove it",
 * runs a live read-only ping on the requested local SLM and reports the real engine + latency.
 */
export async function answerModelAttribution(
  text: string,
  threadKey?: string
): Promise<{ text: string; markdown: string }> {
  const wantsProof = MODEL_PROOF_REQUEST_REGEX.test(text);
  const secModel = (process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL || '').trim();
  const hasSecondary = Boolean(secModel && !/^(off|false|0|none)$/i.test(secModel));

  if (!wantsProof || process.env.VITEST) {
    return readModelAttributionBrief(threadKey);
  }

  const preferSecondary = !/\bprimary\b/i.test(text) && hasSecondary;
  const startedAt = Date.now();
  let proofLine: string;
  try {
    const res = await dispatchPrompt('Reply with a single short sentence confirming you are online.', {
      lane: 'decision',
      preferSecondary,
      directResponse: true,
      temperature: 0,
      maxTokens: 40,
      timeoutMs: 6_000,
    });
    const latencyMs = Date.now() - startedAt;
    const provider = res.routedToSecondary ? 'secondary' : 'primary';
    recordModelAttribution(
      { model: res.model, provider, lane: 'decision', latencyMs, at: Date.now() },
      threadKey
    );
    const snippet = res.content.replace(/\s+/g, ' ').trim().slice(0, 120);
    proofLine = `- **Live probe:** \`${res.model}\` (**${provider}**, ${latencyMs} ms) replied: "${snippet}"`;
  } catch (err: any) {
    proofLine = `- **Live probe failed:** ${err?.message ?? String(err)}`;
  }

  const base = readModelAttributionBrief(threadKey);
  const markdown = `${base.markdown}\n${proofLine}`;
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
}

function formatSingleTaskBrief(task: BoardTask): { text: string; markdown: string } {
  if (task.status === 'running' || task.status === 'awaiting_approval') {
    const state = task.status === 'running' ? 'still running (no final output yet)' : 'waiting for your approval';
    const desc = cleanTaskDescription(task);
    const hasDistinctDesc = desc.length > 0 && desc.toLowerCase() !== task.title.trim().toLowerCase();
    const note = (task.note || '').replace(/\s+/g, ' ').trim();
    const latestSteps = (task.result?.steps ?? []).slice(-3);
    const artifacts = task.artifactIds ?? [];
    const mdLines = [
      `⏳ **Task \`${task.id}\` is ${state}**`,
      `- **Title:** ${task.title}`,
      `- **Profile:** \`${task.app}\``,
      ...(task.targetDirectory ? [`- **Target:** \`${task.targetDirectory}\``] : []),
      ...(hasDistinctDesc ? [`- **About:** ${desc.slice(0, 600)}`] : []),
      ...(note ? [`- **Latest note:** ${note.slice(0, 300)}`] : []),
      ...(latestSteps.length
        ? [
            `- **Recent steps:** ${latestSteps.map((s) => `${s.name} [${s.status}]${s.outputSummary ? `: ${s.outputSummary.slice(0, 120)}` : ''}`).join(' → ')}`,
          ]
        : []),
      ...(artifacts.length ? [`- **Artifacts:** ${artifacts.slice(0, 5).map((id) => `\`${id}\``).join(', ')}`] : []),
    ];
    const markdown = mdLines.join('\n');
    return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
  }
  const summary = (task.result?.summary || task.note || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  const files = task.result?.mutatedFiles ?? [];
  const artifacts = task.artifactIds ?? [];
  const mdLines = [
    `**Task \`${task.id}\` (${task.status}, \`${task.app}\`)**`,
    `- **Title:** ${task.title}`,
    `- **Output:** ${summary || 'No summary text was recorded for this task.'}`,
    ...(files.length ? [`- **Mutated Files:** ${files.slice(0, 6).map((f) => `\`${f}\``).join(', ')}`] : []),
    ...(artifacts.length ? [`- **Artifacts:** ${artifacts.slice(0, 5).map((id) => `\`${id}\``).join(', ')}`] : []),
  ];
  const markdown = mdLines.join('\n');
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
}

/** Reads truthful status and actual output/artifacts for a referenced, active, or last-completed board task. */
export function readTaskOutcomeBrief(options: {
  text: string;
  board?: Pick<BoardService, 'get' | 'snapshot'>;
  threadKey?: string;
}): { text: string; markdown: string } {
  const { text, board, threadKey } = options;
  if (!board) {
    return { text: 'The task board is not enabled on this server.', markdown: 'The task board is not enabled on this server.' };
  }

  const explicitId = EXPLICIT_TASK_DETAIL_REGEX.exec(text)?.[1]?.toUpperCase();
  if (explicitId) {
    try {
      return formatSingleTaskBrief(board.get(explicitId));
    } catch {
      return { text: `Could not find task ${explicitId} on the board.`, markdown: `Could not find task \`${explicitId}\` on the board.` };
    }
  }

  const tasks = board.snapshot().tasks;
  const running = tasks.filter((t) => t.status === 'running' || t.status === 'awaiting_approval');
  const completed = tasks
    .filter((t) => t.status === 'done' || t.status === 'failed')
    .sort((a, b) => (Date.parse(b.finishedAt ?? b.updatedAt) || 0) - (Date.parse(a.finishedAt ?? a.updatedAt) || 0));

  // If the thread recently created/ran a task, prefer it first
  const recent = threadKey ? getRecentThreadTask(threadKey) : undefined;
  if (recent) {
    try {
      const task = board.get(recent.taskId);
      if (task.status === 'running' || task.status === 'awaiting_approval') {
        const activeBrief = formatSingleTaskBrief(task);
        if (completed[0]) {
          const prev = formatSingleTaskBrief(completed[0]);
          return {
            text: `${activeBrief.text}\n\nLast completed task:\n${prev.text}`,
            markdown: `${activeBrief.markdown}\n\n**Last completed task:**\n${prev.markdown}`,
          };
        }
        return activeBrief;
      }
      return formatSingleTaskBrief(task);
    } catch {
      // Fall through to board-wide lookup
    }
  }

  if (running.length > 0 && !/\bcompleted\b/i.test(text)) {
    const activeBrief = formatSingleTaskBrief(running[0]);
    if (completed[0]) {
      const prev = formatSingleTaskBrief(completed[0]);
      return {
        text: `${activeBrief.text}\n\nLast completed task:\n${prev.text}`,
        markdown: `${activeBrief.markdown}\n\n**Last completed task:**\n${prev.markdown}`,
      };
    }
    return activeBrief;
  }

  if (completed[0]) return formatSingleTaskBrief(completed[0]);
  if (running[0]) return formatSingleTaskBrief(running[0]);
  return { text: 'No running or completed tasks are recorded on the board yet.', markdown: 'No running or completed tasks are recorded on the board yet.' };
}

// ---- 2. Repo authorship & git-tree grounding ----

const AUTHORSHIP_QUERY_REGEX =
  /\b(?:who\s+(?:built|created|made|wrote|owns?|maintains?)\s+(?:you|this\s+(?:repo(?:sitory)?|codebase|project|system|app)|seraph|godlion)|who\s+(?:is|are)\s+on\s+(?:the\s+)?git\s+(?:tree|log|history)|git\s+(?:authors?|contributors?)|repo(?:sitory)?\s+(?:owner|author|maintainer))\b/i;

export function isAuthorshipQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return AUTHORSHIP_QUERY_REGEX.test(trimmed);
}

/** Grounds authorship and contributor questions in real `git log`, `package.json`, and workspace metadata. */
export async function readRepoAuthorshipBrief(options: { root?: string; git?: GitRunnerFn } = {}): Promise<{ text: string; markdown: string }> {
  const root = options.root ?? getWorkspaceRoot();
  const git = options.git ?? defaultGit;

  let pkgName = 'sentinel';
  let pkgAuthor = '';
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string; author?: string | { name?: string } };
    if (pkg.name) pkgName = pkg.name;
    pkgAuthor = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name ?? '';
  } catch {
    // Optional package.json
  }

  const authorCounts = new Map<string, number>();
  let remoteUrl = '';
  try {
    const rawAuthors = await git(root, ['log', '-n', '50', '--format=%an']);
    for (const name of rawAuthors.split('\n').map((s) => s.trim()).filter(Boolean)) {
      authorCounts.set(name, (authorCounts.get(name) ?? 0) + 1);
    }
    remoteUrl = (await git(root, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
  } catch {
    // Non-git folder
  }

  const sortedAuthors = [...authorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const authorLine = sortedAuthors.length
    ? sortedAuthors.map(([name, count]) => `${name} (${count} commit${count === 1 ? '' : 's'})`).join(', ')
    : pkgAuthor || 'no git commit authors found in this checkout';

  const mdLines = [
    `**Repository & Authorship (${ASSISTANT_NAME} / \`${pkgName}\`)**`,
    `- **Git contributors (last 50 commits):** ${authorLine}`,
    ...(pkgAuthor ? [`- **package.json author:** ${pkgAuthor}`] : []),
    ...(remoteUrl ? [`- **Origin remote:** \`${remoteUrl}\``] : []),
    `- **Runtime setup:** Local \`${pkgName}\` workspace (profiles include \`assistant\`, \`godlion\`, and \`serafort\`).`,
  ];
  const markdown = mdLines.join('\n');
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
}

// ---- 3. Real reply-footer preference persistence ----

export type ReplyFooterCommand = { kind: 'set'; footer: string } | { kind: 'clear' };

const SET_FOOTER_REGEX =
  /^(?:please\s+)?(?:always\s+)?(?:end|finish|close)\s+(?:every|each|all|your)\s+(?:repl(?:y|ies)|turn|turns|response|responses|message|messages)\s+with\s+["'“]?(.+?)["'”]?\s*$/i;

const CLEAR_FOOTER_REGEX =
  /^(?:please\s+)?(?:stop\s+ending\s+(?:every|each|all|your)\s+(?:repl(?:y|ies)|turn|turns|response|responses|message|messages)|(?:clear|reset|remove|disable)\s+(?:the\s+)?reply\s+footer)\b/i;

export function parseReplyFooterCommand(text: string): ReplyFooterCommand | undefined {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return undefined;
  if (CLEAR_FOOTER_REGEX.test(trimmed)) return { kind: 'clear' };
  const match = SET_FOOTER_REGEX.exec(trimmed);
  if (match && match[1].trim().length >= 2) {
    return { kind: 'set', footer: match[1].trim().slice(0, 240) };
  }
  return undefined;
}

/** Persists or clears the owner's `replyFooter` preference in SQLite `PreferenceStore` (or reports honestly if disabled). */
export function handleReplyFooterCommand(cmd: ReplyFooterCommand): { text: string; markdown: string } {
  const store = getGlobalPreferenceStore();
  if (!store) {
    const msg = 'Preference storage (`preferences.db`) is not active on this server, so I cannot persist a recurring reply footer.';
    return { text: msg, markdown: msg };
  }
  if (cmd.kind === 'clear') {
    store.delete('replyFooter');
    const msg = 'Cleared the recurring reply footer preference.';
    return { text: msg, markdown: msg };
  }
  store.set('replyFooter', cmd.footer);
  const md = `Saved recurring reply footer in \`preferences.db\`: **${cmd.footer}**\n\nSay **clear reply footer** anytime to turn it off.`;
  return { text: md.replace(/\*\*/g, '').replace(/`/g, ''), markdown: md };
}

/** Appends the persisted `replyFooter` preference to outgoing replies when configured. */
export function applyReplyFooter(text: string): string {
  const footer = getGlobalPreferenceStore()?.all().replyFooter?.trim();
  if (!footer || !text.trim() || text.includes(footer)) return text;
  return `${text.trimEnd()}\n\n${footer}`;
}

// ---- 4. Real Colab / local session-bundle export ----

const SESSION_EXPORT_VERB_REGEX =
  /\b(?:export|bundle|package|zip|tar|archive|dump|back\s*up|backup|snapshot|download|save)\b/i;

const SESSION_EXPORT_TARGET_REGEX =
  /\b(?:session(?:\s+(?:state|bundle|export|snapshot|data))?|colab\s+(?:session|state|bundle|memories|data|run)|(?:my\s+|your\s+|all\s+)?(?:memor(?:y|ies)|artifacts?|to-?dos?|run\s+state|board(?:\.db)?|chat(?:\.db)?|lessons?|preferences?|databases?)(?:\s*,?\s*(?:and\s+)?(?:memor(?:y|ies)|artifacts?|to-?dos?|run\s+state|logs?|board|chat|lessons?|preferences?|state|databases?))+|(?:memor(?:y|ies)|state|databases?)\s+(?:from\s+colab|for\s+(?:the\s+)?next\s+session))\b/i;

export function isSessionExportRequest(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return SESSION_EXPORT_VERB_REGEX.test(trimmed) && SESSION_EXPORT_TARGET_REGEX.test(trimmed);
}

/** Runs the real session-bundle exporter and returns the actual archive path, download link, and CLI command. */
export async function handleSessionExportRequest(options: {
  root?: string;
  exporter?: (opts: { rootDir?: string }) => Promise<SessionBundleResult>;
} = {}): Promise<{ text: string; markdown: string }> {
  const root = options.root ?? getWorkspaceRoot();
  const runExport = options.exporter ?? exportSessionBundle;
  try {
    const result = await runExport({ rootDir: root });
    const kb = (result.bytes / 1024).toFixed(1);
    const dbNames = result.manifest.databases.map((d) => `\`${d.name}\``).join(', ') || '_none found_';
    const logCount = result.manifest.logs.length;
    const gitLine = result.manifest.git.available
      ? `\`${result.manifest.git.branch}@${result.manifest.git.shortHead}\` (${result.manifest.git.dirtyFilesCount} dirty)`
      : 'not a git repository';
    const downloadPath = `/api/session/exports/${encodeURIComponent(result.bundleId)}`;
    const mdLines = [
      `**Session Bundle Exported (\`${result.bundleId}\`)**`,
      `- **Archive Path:** \`${result.filePath}\` (${kb} KB, SHA-256: \`${result.sha256.slice(0, 16)}...\`)`,
      `- **Download API:** \`GET ${downloadPath}\` (or \`GET /api/session/export\` for a fresh archive)`,
      `- **Databases Included:** ${dbNames}`,
      `- **Sanitized Logs:** ${logCount} file${logCount === 1 ? '' : 's'} (secrets redacted; \`.env\` and \`db/api-token\` excluded)`,
      `- **Git State:** ${gitLine}`,
      `- **CLI Command:** \`bash scripts/export_session_bundle.sh\` (or \`pnpm session:export\`)`,
    ];
    const markdown = mdLines.join('\n');
    return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
  } catch (err: any) {
    const msg = `Session bundle export failed: ${err?.message ?? String(err)}. You can run \`bash scripts/export_session_bundle.sh\` or \`GET /api/session/export\` directly.`;
    return { text: msg.replace(/`/g, ''), markdown: msg };
  }
}

/** Combined dispatcher called from `handleGroundedReadQuery`. */
export async function tryHandleGroundedAnswer(options: {
  trimmedText: string;
  board?: Pick<BoardService, 'get' | 'snapshot'>;
  threadKey?: string;
  root?: string;
  onRouteChat: () => void;
  reply: (text: string, markdown?: string) => Promise<void>;
}): Promise<boolean> {
  const { trimmedText, board, threadKey, root, onRouteChat, reply } = options;

  const footerCmd = parseReplyFooterCommand(trimmedText);
  if (footerCmd) {
    onRouteChat();
    const res = handleReplyFooterCommand(footerCmd);
    await reply(res.text, res.markdown);
    return true;
  }

  if (isSessionExportRequest(trimmedText)) {
    onRouteChat();
    const res = await handleSessionExportRequest({ root });
    await reply(res.text, res.markdown);
    return true;
  }

  if (isAuthorshipQuery(trimmedText)) {
    onRouteChat();
    const res = await readRepoAuthorshipBrief({ root });
    await reply(res.text, res.markdown);
    return true;
  }

  if (isModelAttributionQuery(trimmedText)) {
    onRouteChat();
    const res = await answerModelAttribution(trimmedText, threadKey);
    await reply(res.text, res.markdown);
    return true;
  }

  if (isTaskOutcomeQuery(trimmedText)) {
    onRouteChat();
    const res = readTaskOutcomeBrief({ text: trimmedText, board, threadKey });
    await reply(res.text, res.markdown);
    return true;
  }

  if (isBacklogBriefingQuery(trimmedText)) {
    onRouteChat();
    const res = await summarizeBacklogBrief({ text: trimmedText, board, threadKey });
    await reply(res.text, res.markdown);
    return true;
  }

  return false;
}
