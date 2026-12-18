/**
 * Grounded Repo Changelog Reader & Read-First Memory/History Synthesis.
 *
 * Replaces generic model boilerplate ("modular domains like cognition, memory, and execution")
 * and board-vitals hijacking with real facts from `git log`, `improvement.db`, `lessons.db`,
 * Mnemory memories/artifacts, and recent board outcomes — without creating duplicate tasks.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BoardService } from '../board/service.js';
import { getImprovementStore } from '../improvement/store.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { getLatestCodebaseDelta } from '../presence/codebase_watch.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { tryHandleGroundedAnswer } from './grounded_answers.js';

const execFileAsync = promisify(execFile);

export type GitExec = (root: string, args: string[]) => Promise<string>;

const defaultGit: GitExec = async (root, args) =>
  (await execFileAsync('git', args, { cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

/** Matches questions asking about recent code/repo updates, commits, or the last update. */
const CODEBASE_UPDATE_REGEX =
  /\b(?:what(?:'s|\s+is|\s+was|\s+are|\s+were|\s+have\s+been)?|any|do\s+you\s+have|tell\s+me\s+about|show\s+me|give\s+me)\b.*\b(?:updates?|changes?|changelog|commits?|pushes?|release\s+notes?)\b.*\b(?:code(?:base)?|repo(?:sitory)?|git|branch|yourself|your\s+code|last\s+update|recently)\b|\b(?:what(?:'s|\s+was)\s+(?:in\s+|about\s+)?(?:your\s+|the\s+)?(?:last|latest|recent)\s+(?:code\s+)?update|what\s+(?:changed|did\s+i\s+(?:just\s+)?push)\s+(?:in\s+(?:the\s+|your\s+)?(?:code(?:base)?|repo))?|update\s+from\s+your\s+code(?:base)?)\b/i;

/** Matches short continuation replies pointing back at the codebase ("On your codebase.", "Your code."). */
const CODEBASE_CONTINUATION_REGEX =
  /^(?:on\s+|in\s+|about\s+|from\s+)?(?:your\s+|the\s+|my\s+)?(?:code(?:base)?|repo(?:sitory)?|git(?:\s+history)?)(?:\s+(?:updates?|changes?))?[.!\s]*$/i;

/** Matches requests asking Seraph to synthesize memory/history/lessons into daily-help or roadmap ideas. */
const MEMORY_SYNTHESIS_REGEX =
  /\b(?:analy[sz]e|review|check|read|use|synthesi[sz]e|pull|look\s+(?:at|through))\b.*\b(?:history|memor(?:y|ies)|lessons?|notes?)\b.*\b(?:ideas?|help|daily|roadmap|suggestions?|recommend\w*|improv\w*|plan|brainstorm)\b|\b(?:daily[- ]help\s+ideas?|ideas?\s+(?:to\s+help\s+me|from\s+(?:my|our)\s+(?:history|memory)))\b/i;

export function isCodebaseUpdateQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return CODEBASE_UPDATE_REGEX.test(trimmed);
}

export function isCodebaseContinuation(text: string, lastAssistantMessage?: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || !CODEBASE_CONTINUATION_REGEX.test(trimmed)) return false;
  if (!lastAssistantMessage) return false;
  return /\?\s*$/.test(lastAssistantMessage.trim()) || /\b(?:update|clarify|which|what)\b/i.test(lastAssistantMessage);
}

export function isMemorySynthesisQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return MEMORY_SYNTHESIS_REGEX.test(trimmed);
}

export interface CommitSummary {
  sha: string;
  date: string;
  subject: string;
}

export interface CodebaseUpdateBrief {
  branch: string;
  commits: CommitSummary[];
  latestFiles: string[];
  recentRuns: Array<{ id: string; profile: string; title: string; status: string; filesChanged?: number }>;
  recentLessons: Array<{ title: string; text: string }>;
  text: string;
  markdown: string;
}

export interface CodebaseUpdateOptions {
  root?: string;
  commitLimit?: number;
  git?: GitExec;
  spoken?: boolean;
}

/** Reads real git history, improvement run stats, and recent lessons to ground "what changed?" answers. */
export async function readCodebaseUpdateBrief(options: CodebaseUpdateOptions = {}): Promise<CodebaseUpdateBrief> {
  const root = options.root ?? getWorkspaceRoot();
  const git = options.git ?? defaultGit;
  const limit = options.commitLimit ?? 5;

  let branch = 'unknown';
  const commits: CommitSummary[] = [];
  let latestFiles: string[] = [];

  try {
    branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'HEAD';
    const rawLog = await git(root, ['log', `-n`, String(limit), '--pretty=format:%h|%cr|%s']);
    for (const line of rawLog.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const [sha, date, ...rest] = line.split('|');
      if (sha && rest.length) commits.push({ sha, date: date || '', subject: rest.join('|') });
    }
    const rawFiles = await git(root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', 'HEAD']);
    latestFiles = rawFiles.split('\n').map((f) => f.trim()).filter(Boolean).slice(0, 8);
  } catch {
    // Non-git workspace or git unavailable; fall back to cached delta & stores
  }

  const cachedDelta = getLatestCodebaseDelta(root);
  if (latestFiles.length === 0 && cachedDelta?.changedFiles.length) {
    latestFiles = cachedDelta.changedFiles.slice(0, 8);
  }

  const recentRuns: CodebaseUpdateBrief['recentRuns'] = [];
  try {
    for (const r of getImprovementStore().recentRunsAll(4)) {
      recentRuns.push({
        id: r.initiativeId,
        profile: r.profile,
        title: r.title ?? r.initiativeId,
        status: r.status,
        filesChanged: r.filesChanged,
      });
    }
  } catch {
    // Optional improvement store
  }

  const recentLessons: CodebaseUpdateBrief['recentLessons'] = [];
  try {
    for (const l of getLessonStore().recent(root, 3)) {
      recentLessons.push({ title: l.title, text: l.text.slice(0, 140) });
    }
  } catch {
    // Optional lesson store
  }

  return formatCodebaseUpdateBrief({ branch, commits, latestFiles, recentRuns, recentLessons, cachedDelta, root, spoken: options.spoken });
}

function formatCodebaseUpdateBrief(input: {
  branch: string;
  commits: CommitSummary[];
  latestFiles: string[];
  recentRuns: CodebaseUpdateBrief['recentRuns'];
  recentLessons: CodebaseUpdateBrief['recentLessons'];
  cachedDelta: ReturnType<typeof getLatestCodebaseDelta>;
  root: string;
  spoken?: boolean;
}): CodebaseUpdateBrief {
  const { branch, commits, latestFiles, recentRuns, recentLessons, cachedDelta, root, spoken } = input;
  const mdLines: string[] = [];
  if (commits.length > 0) {
    mdLines.push(`**Recent Codebase Updates (\`${branch}\`)**`);
    for (const c of commits) mdLines.push(`- \`${c.sha}\` (${c.date}): ${c.subject}`);
    if (latestFiles.length > 0) {
      mdLines.push(`- **Latest commit files:** ${latestFiles.slice(0, 6).map((f) => `\`${f}\``).join(', ')}`);
    }
  } else if (cachedDelta) {
    mdLines.push(`**Recent Codebase Update (\`${cachedDelta.branch}\`)**`);
    mdLines.push(`- \`${cachedDelta.baseSha.slice(0, 7)}..${cachedDelta.headSha.slice(0, 7)}\`: ${cachedDelta.commits} commit(s), ${cachedDelta.files} file(s) (${cachedDelta.changedFiles.slice(0, 5).join(', ')})`);
  } else {
    mdLines.push(`No git commit history was readable in \`${root}\`.`);
  }

  if (recentRuns.length > 0) {
    mdLines.push('', '**Recent Pipeline Runs:**');
    for (const r of recentRuns.slice(0, 3)) mdLines.push(`- \`${r.id}\` (${r.profile}, ${r.status}): ${r.title}`);
  }
  if (recentLessons.length > 0) {
    mdLines.push('', '**Recent Lessons Learned:**');
    for (const l of recentLessons.slice(0, 2)) mdLines.push(`- **${l.title}**: ${l.text}`);
  }

  const markdown = mdLines.join('\n');
  const text =
    spoken && commits.length > 0
      ? `On branch ${branch}, the latest updates are ${commits.slice(0, 2).map((c) => `${c.sha}: ${c.subject}`).join('; ')}.`
      : markdown.replace(/\*\*/g, '').replace(/`/g, '');

  return { branch, commits, latestFiles, recentRuns, recentLessons, text, markdown };
}

/** Gateway helper: handles codebase-update queries, short codebase continuations, and memory-synthesis asks directly. */
export async function handleGroundedReadQuery(options: {
  trimmedText: string;
  isVoice: boolean;
  lastAssistant?: string;
  threadKey?: string;
  board?: Pick<BoardService, 'get' | 'snapshot'>;
  onRouteChat: () => void;
  reply: (text: string, markdown?: string) => Promise<void>;
}): Promise<boolean> {
  const { trimmedText, isVoice, lastAssistant, threadKey, board, onRouteChat, reply } = options;
  if (!trimmedText || trimmedText.startsWith('/')) return false;
  if (await tryHandleGroundedAnswer({ trimmedText, board, threadKey, onRouteChat, reply })) {
    return true;
  }
  if (isCodebaseUpdateQuery(trimmedText) || isCodebaseContinuation(trimmedText, lastAssistant)) {
    onRouteChat();
    const brief = await readCodebaseUpdateBrief({ spoken: isVoice });
    await reply(brief.text, brief.markdown);
    return true;
  }
  if (isMemorySynthesisQuery(trimmedText)) {
    onRouteChat();
    const synthesis = await buildMemorySynthesisBrief({ query: trimmedText, board });
    await reply(synthesis.text, synthesis.markdown);
    return true;
  }
  return false;
}

export interface MemorySynthesisBrief {
  memories: string[];
  lessons: string[];
  recentTasks: Array<{ id: string; title: string; status: string }>;
  artifacts: Array<{ id: string; title: string }>;
  ideas: string[];
  text: string;
  markdown: string;
}

/**
 * Read-first synthesis of Mnemory memories, lessons, artifacts, and recent board tasks into concrete
 * daily-help / roadmap ideas — without automatically creating duplicate `godlion` board tasks.
 */
export async function buildMemorySynthesisBrief(options: {
  query: string;
  root?: string;
  board?: Pick<BoardService, 'snapshot'>;
}): Promise<MemorySynthesisBrief> {
  const root = options.root ?? getWorkspaceRoot();
  const memories: string[] = [];
  const lessons: string[] = [];
  const recentTasks: MemorySynthesisBrief['recentTasks'] = [];
  const artifacts: MemorySynthesisBrief['artifacts'] = [];

  try {
    const recalled = await mnemoryClient.recall({ query: options.query, limit: 4 });
    for (const m of recalled.memories.slice(0, 4)) {
      const clean = m.content.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (clean) memories.push(clean);
    }
  } catch {
    // Optional Mnemory recall
  }

  try {
    for (const l of getLessonStore().recent(root, 4)) {
      lessons.push(`${l.title}: ${l.text.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
    }
  } catch {
    // Optional lessons
  }

  try {
    const listed = await mnemoryClient.listArtifacts();
    for (const a of listed.slice(0, 3)) {
      artifacts.push({ id: a.artifactId, title: a.title || a.artifactId });
    }
  } catch {
    // Optional artifacts
  }

  try {
    const tasks = options.board?.snapshot().tasks ?? [];
    for (const t of tasks.slice(0, 5)) {
      recentTasks.push({ id: t.id, title: t.title, status: t.status });
    }
  } catch {
    // Optional board
  }

  const ideas: string[] = [];
  if (recentTasks.some((t) => t.status === 'backlog' || t.status === 'todo')) {
    const open = recentTasks.filter((t) => t.status === 'backlog' || t.status === 'todo');
    ideas.push(`Clear your queued work first: ${open.slice(0, 2).map((t) => `${t.id} (${t.title})`).join(', ')} — say "execute it" or "run what's in the backlog".`);
  }
  if (lessons.length > 0) {
    ideas.push(`Turn recent operational lessons into automated checks (${lessons[0].split(':')[0]}).`);
  }
  if (memories.length > 0) {
    ideas.push(`Build a daily morning briefing anchored on your stored context (${memories[0].slice(0, 70)}…).`);
  }
  if (artifacts.length > 0) {
    ideas.push(`Follow up on recent artifact "${artifacts[0].title}" (${artifacts[0].id}) instead of starting from scratch.`);
  }
  if (ideas.length === 0) {
    ideas.push('Set up a daily morning digest of open board items, recent git commits, and overnight alerts (via `project-management`).');
  }

  const mdLines = [
    '**Grounded Memory & History Synthesis**',
    ...(memories.length ? ['', '**Memories:**', ...memories.map((m) => `- ${m}`)] : []),
    ...(lessons.length ? ['', '**Recent Lessons:**', ...lessons.map((l) => `- ${l}`)] : []),
    ...(recentTasks.length ? ['', '**Recent Board Tasks:**', ...recentTasks.map((t) => `- \`${t.id}\` (${t.status}): ${t.title}`)] : []),
    ...(artifacts.length ? ['', '**Recent Artifacts:**', ...artifacts.map((a) => `- \`${a.id}\`: ${a.title}`)] : []),
    '',
    '**Concrete Daily-Help Ideas:**',
    ...ideas.map((idea, i) => `${i + 1}. ${idea}`),
    '',
    'No board task was created yet. Reply with which idea you want queued (e.g. `@project-management` or `/task ...`).',
  ];

  const markdown = mdLines.join('\n');
  const text = markdown.replace(/\*\*/g, '').replace(/`/g, '');
  return { memories, lessons, recentTasks, artifacts, ideas, text, markdown };
}
