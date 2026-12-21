/**
 * Grounded Repo Changelog Reader & Read-First Memory/History Synthesis.
 *
 * Replaces generic model boilerplate ("modular domains like cognition, memory, and execution")
 * and board-vitals hijacking with real facts from `git log`, `improvement.db`, `lessons.db`,
 * Mnemory memories/artifacts, and recent board outcomes — without creating duplicate tasks.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { BoardService } from '../board/service.js';
import { getImprovementStore } from '../improvement/store.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { getLatestCodebaseDelta } from '../presence/codebase_watch.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { summarizeBacklogBrief, tryHandleGroundedAnswer } from './grounded_answers.js';

const execFileAsync = promisify(execFile);

export type GitExec = (root: string, args: string[]) => Promise<string>;

const defaultGit: GitExec = async (root, args) =>
  (await execFileAsync('git', args, { cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

/** Matches questions asking about recent code/repo updates, commits, or the last update. */
const CODEBASE_UPDATE_REGEX =
  /\b(?:what(?:'s|\s+is|\s+was|\s+are|\s+were|\s+have\s+been)?|any|do\s+you\s+have|tell\s+me\s+about|show\s+me|give\s+me)\b.*\b(?:updates?|changes?|changelog|commits?|pushes?|release\s+notes?)\b.*\b(?:code(?:base)?|repo(?:sitory)?|git|branch|yourself|your\s+code|last\s+update|recently)\b|\b(?:what(?:'s|\s+is|\s+was)\s+(?:in\s+|about\s+)?(?:your\s+|the\s+)?(?:new|last|latest|recent)\s+(?:code\s+)?update(?:\s+you\s+(?:got|received))?|(?:receiv(?:ed|ing)|got)\s+(?:a\s+new\s+|an\s+|the\s+)?update\b|what\s+(?:was|is)\s+(?:the\s+|that\s+)?(?:new\s+|latest\s+|last\s+)?update\s+about\b|what\s+(?:changed|did\s+i\s+(?:just\s+)?push)\s+(?:in\s+(?:the\s+|your\s+)?(?:code(?:base)?|repo))?|update\s+from\s+your\s+code(?:base)?)\b/i;

/** Matches short continuation replies pointing back at the codebase ("On your codebase.", "Your code."). */
const CODEBASE_CONTINUATION_REGEX =
  /^(?:on\s+|in\s+|about\s+|from\s+)?(?:your\s+|the\s+|my\s+)?(?:code(?:base)?|repo(?:sitory)?|git(?:\s+history)?)(?:\s+(?:updates?|changes?))?[.!\s]*$/i;

/** Matches requests asking Seraph to inspect or synthesize memory/history/lessons into daily-help or roadmap ideas. */
const MEMORY_SYNTHESIS_REGEX =
  /\b(?:analy[sz]e|review|check|read|use|synthesi[sz]e|pull|look\s+(?:at|through))\b.*\b(?:history|memor(?:y|ies)|lessons?|notes?)\b.*\b(?:ideas?|help|daily|roadmap|suggestions?|recommend\w*|improv\w*|plan|brainstorm)\b|\b(?:recommend\w*|suggest\w*|ideas?)\b.*\b(?:history|memor(?:y|ies)|lessons?)\b|\b(?:what(?:'s|\s+is|\s+are)\s+in\s+(?:your|my|our)\s+(?:persistent\s+)?memor(?:y|ies)|show\s+(?:me\s+)?(?:your|my)\s+memor(?:y|ies)|what\s+(?:lessons?|memor(?:y|ies))\s+(?:do\s+you\s+have|are\s+saved))\b|\b(?:daily[- ]help\s+ideas?|ideas?\s+(?:to\s+help\s+me|from\s+(?:my|our)\s+(?:history|memory)))\b/i;

/** Matches questions asking about the Graphify code/knowledge graph, chart, seed, or stats. */
const GRAPHIFY_QUERY_REGEX =
  /\b(?:graphify(?:\s+(?:seed|chart|graph|stats?|report|index|nodes?|edges?|communit(?:y|ies)|status))?|graphify-out|graph\.json|(?:code|knowledge)\s+graph\s+(?:stats?|status|chart|seed|nodes?|edges?))\b/i;

/** Matches explicit diff/compare or commit-explanation questions (including voice STT "call meet message"). */
const COMMIT_COMPARE_EXPLAIN_REGEX =
  /\b(?:what\s+(?:changed|was\s+updated|got\s+updated)\s+since\b|git\s+(?:diff|show)\b|diff\s+(?:since|from|against|stat)\b|compare\s+(?:the\s+)?(?:commits?|changes?|updates?|branches?)\b|explain\s+(?:the\s+|that\s+)?(?:latest\s+|last\s+)?commit\b|just\s+(?:the\s+)?(?:commit|call\s+meet)\s+message\b|(?:commit|call\s+meet)\s+message\b.*\bexplain\b|go\s+deeper\b.*\b(?:code(?:base)?|commit|update|change)\b|show\s+(?:me\s+)?(?:the\s+)?(?:latest\s+|last\s+)?commit(?:\s+(?:diff|stat|message|details?))?\b)/i;

/** Matches follow-up "go deeper / explain through / What was?" turns right after a codebase-update reply. */
const COMMIT_EXPLAIN_FOLLOWUP_REGEX =
  /\b(?:go\s+deeper|explain\s+(?:through|that|this|it)|walk\s+me\s+through|tell\s+me\s+(?:more|what\s+was\s+about\s+that)|just\s+(?:the\s+)?(?:commit|call\s+meet)\s+message)\b|^(?:so\s+|and\s+|wait[,\s]+)?(?:what\s+(?:was|is)(?:\s+(?:it|that|in\s+it|changed))?|which\s+files?(?:\s+changed)?|what\s+did\s+(?:it|that)\s+change)\W*$/i;

/** Matches concise backlog listing queries, including common voice ASR slips ("Watson's in the backlog?"). */
const BACKLOG_READ_REGEX =
  /\b(?:what(?:'s|s|\s+is|\s+are)|watson'?s|show(?:\s+me)?|list|read(?:\s+me)?)\b.*\b(?:in\s+)?(?:the\s+|my\s+)?backlog\b/i;

export function isBacklogReadQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return BACKLOG_READ_REGEX.test(trimmed) && !/\b(?:run|execute|start|move|delete|archive|add|put|create)\b/i.test(trimmed);
}

export function formatBacklogReadBrief(board?: Pick<BoardService, 'snapshot'>): { text: string; markdown: string } {
  const backlog = (board?.snapshot().tasks ?? []).filter((t) => t.status === 'backlog');
  if (backlog.length === 0) {
    return { text: 'The backlog is currently empty (0 items).', markdown: 'The backlog is currently empty (`0` items).' };
  }
  const mdLines = [
    `**Backlog (${backlog.length} ${backlog.length === 1 ? 'item' : 'items'})**`,
    ...backlog.slice(0, 8).map((t) => {
      const snippet = t.description.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
      return `- \`${t.id}\`: **${t.title}**${snippet ? ` — ${snippet}${t.description.length > 140 ? '…' : ''}` : ''}`;
    }),
  ];
  const markdown = mdLines.join('\n');
  return { text: markdown.replace(/\*\*/g, '').replace(/`/g, ''), markdown };
}

export function isGraphifyQuery(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return GRAPHIFY_QUERY_REGEX.test(trimmed);
}

export function isCommitCompareOrExplainQuery(text: string, lastAssistantMessage?: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  if (COMMIT_COMPARE_EXPLAIN_REGEX.test(trimmed)) return true;
  if (lastAssistantMessage && COMMIT_EXPLAIN_FOLLOWUP_REGEX.test(trimmed)) {
    return /\b(?:Recent Codebase Updates|Latest commit files|branch\s+[a-z0-9/_-]+|[0-9a-f]{7}\s*\()/i.test(lastAssistantMessage);
  }
  return false;
}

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

export interface GraphifyStatsBrief {
  exists: boolean;
  graphPath: string;
  nodes: number;
  edges: number;
  hyperedges: number;
  communities: number;
  builtAtCommit?: string;
  headCommit?: string;
  commitsBehind?: number;
  updatedAt?: string;
  topHubs: string[];
  text: string;
  markdown: string;
}

function extractTopHubs(raw: Record<string, unknown>, reportPath: string): string[] {
  const links = (Array.isArray(raw.links) ? raw.links : Array.isArray(raw.edges) ? raw.edges : []) as Array<{ source?: unknown; target?: unknown }>;
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : []) as Array<{ id?: unknown; label?: unknown; name?: unknown }>;
  if (links.length > 0 && nodes.length > 0) {
    const degree = new Map<string, number>();
    for (const l of links) {
      if (typeof l.source === 'string') degree.set(l.source, (degree.get(l.source) ?? 0) + 1);
      if (typeof l.target === 'string') degree.set(l.target, (degree.get(l.target) ?? 0) + 1);
    }
    const labelById = new Map<string, string>();
    for (const n of nodes) {
      if (typeof n.id === 'string') {
        const lbl = typeof n.label === 'string' ? n.label : typeof n.name === 'string' ? n.name : n.id;
        labelById.set(n.id, lbl);
      }
    }
    return [...degree.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, deg]) => `${labelById.get(id) ?? id} (${deg})`);
  }
  if (existsSync(reportPath)) {
    const lines = readFileSync(reportPath, 'utf8').split(/\r?\n/);
    const idx = lines.findIndex((l) => /^##\s+Community Hubs/i.test(l));
    if (idx >= 0) {
      return lines
        .slice(idx + 1, idx + 8)
        .filter((l) => l.startsWith('- '))
        .map((l) => l.slice(2).trim())
        .slice(0, 5);
    }
  }
  return [];
}

async function readGraphFreshness(
  root: string,
  git: GitExec,
  builtAtCommit: string | undefined,
  updatedAt: string
): Promise<{ headCommit?: string; commitsBehind?: number; freshness: string }> {
  let headCommit: string | undefined;
  let commitsBehind: number | undefined;
  try {
    headCommit = (await git(root, ['rev-parse', '--short', 'HEAD'])).trim() || undefined;
    if (builtAtCommit) {
      const n = Number((await git(root, ['rev-list', '--count', `${builtAtCommit}..HEAD`])).trim());
      if (Number.isFinite(n)) commitsBehind = n;
    }
  } catch {
    // Non-git or shallow clone
  }
  const freshness =
    builtAtCommit && headCommit
      ? commitsBehind === 0
        ? `up to date at \`${headCommit}\``
        : `built at \`${builtAtCommit.slice(0, 8)}\`, ${commitsBehind ?? '?'} commit(s) behind \`${headCommit}\``
      : `last modified ${updatedAt.slice(0, 10)}`;
  return { headCommit, commitsBehind, freshness };
}

function emptyGraphifyBrief(graphPath: string, exists: boolean, markdown: string): GraphifyStatsBrief {
  return {
    exists,
    graphPath,
    nodes: 0,
    edges: 0,
    hyperedges: 0,
    communities: 0,
    topHubs: [],
    text: markdown.replace(/\*\*/g, '').replace(/`/g, ''),
    markdown,
  };
}

/** Reads real `graphify-out/graph.json` stats (nodes, edges, communities, freshness) or reports honestly if missing. */
export async function readGraphifyStatsBrief(options: { root?: string; git?: GitExec } = {}): Promise<GraphifyStatsBrief> {
  const root = options.root ?? getWorkspaceRoot();
  const git = options.git ?? defaultGit;
  const graphPath = path.join(root, 'graphify-out', 'graph.json');
  const reportPath = path.join(root, 'graphify-out', 'GRAPH_REPORT.md');

  if (!existsSync(graphPath)) {
    const md = [
      '**Graphify Code Graph (`graphify-out/graph.json`)**',
      '- **Status:** Not generated yet in this workspace.',
      '- **Generate / Refresh:** Run `pnpm graphify:extract` locally or `pnpm colab:update -- --refresh-graph` on Colab.',
    ].join('\n');
    return emptyGraphifyBrief(graphPath, false, md);
  }

  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(readFileSync(graphPath, 'utf8')) as Record<string, unknown>;
  } catch (err: any) {
    return emptyGraphifyBrief(graphPath, true, `\`graphify-out/graph.json\` exists but could not be parsed: ${err?.message ?? String(err)}.`);
  }

  const nodesArr = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const edgesArr = Array.isArray(parsed.links) ? parsed.links : Array.isArray(parsed.edges) ? parsed.edges : [];
  const hyperedgesArr = Array.isArray(parsed.hyperedges) ? parsed.hyperedges : [];
  const communitySet = new Set<unknown>();
  for (const n of nodesArr as Array<{ community?: unknown }>) {
    if (n && n.community !== undefined && n.community !== null) communitySet.add(n.community);
  }
  const builtAtCommit = typeof parsed.built_at_commit === 'string' && parsed.built_at_commit.trim() ? parsed.built_at_commit.trim() : undefined;
  const updatedAt = statSync(graphPath).mtime.toISOString();
  const { headCommit, commitsBehind, freshness } = await readGraphFreshness(root, git, builtAtCommit, updatedAt);
  const topHubs = extractTopHubs(parsed, reportPath);

  const mdLines = [
    '**Graphify Code Graph (`graphify-out/graph.json`)**',
    `- **Scale:** ${nodesArr.length.toLocaleString()} nodes · ${edgesArr.length.toLocaleString()} edges${communitySet.size ? ` · ${communitySet.size} communities` : ''}${hyperedgesArr.length ? ` · ${hyperedgesArr.length} hyperedges` : ''}`,
    `- **Freshness:** ${freshness}`,
    ...(topHubs.length ? [`- **Top Hub Nodes:** ${topHubs.map((h) => `\`${h}\``).join(', ')}`] : []),
    ...(commitsBehind && commitsBehind > 0 ? ['- **Refresh:** `pnpm graphify:extract` or `pnpm colab:update -- --refresh-graph`'] : []),
  ];
  const markdown = mdLines.join('\n');
  return {
    exists: true,
    graphPath,
    nodes: nodesArr.length,
    edges: edgesArr.length,
    hyperedges: hyperedgesArr.length,
    communities: communitySet.size,
    builtAtCommit,
    headCommit,
    commitsBehind,
    updatedAt,
    topHubs,
    text: markdown.replace(/\*\*/g, '').replace(/`/g, ''),
    markdown,
  };
}

export interface CommitCompareBrief {
  mode: 'range' | 'commit';
  ref: string;
  branch: string;
  subject: string;
  body: string;
  statLines: string[];
  text: string;
  markdown: string;
}

const REF_SINCE_REGEX = /\bsince\s+([0-9a-f]{7,40}|HEAD~\d+|origin\/[A-Za-z0-9._/-]+|v?\d+\.\d+(?:\.\d+)?)\b/i;
const EXPLICIT_COMMIT_SHA_REGEX = /\bcommit\s+([0-9a-f]{7,40})\b/i;

/** Grounds "what changed since X" and "go deeper / explain the commit message" in real `git show --stat` / `git log --stat`. */
export async function readCommitCompareBrief(options: {
  text: string;
  root?: string;
  git?: GitExec;
  spoken?: boolean;
} = { text: '' }): Promise<CommitCompareBrief> {
  const root = options.root ?? getWorkspaceRoot();
  const git = options.git ?? defaultGit;
  let branch = 'unknown';

  try {
    branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'HEAD';
  } catch {
    const md = `No git repository history was readable in \`${root}\`.`;
    return { mode: 'commit', ref: 'HEAD', branch, subject: '', body: '', statLines: [], text: md.replace(/`/g, ''), markdown: md };
  }

  const sinceRef = REF_SINCE_REGEX.exec(options.text)?.[1];
  if (sinceRef) {
    try {
      const logStat = await git(root, ['log', `${sinceRef}..HEAD`, '--stat', '--no-color', '-n', '8']);
      const lines = logStat.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
      const summaryLines = lines.slice(0, 18);
      const md = summaryLines.length
        ? [`**Changes Since \`${sinceRef}\` on \`${branch}\`**`, '```text', ...summaryLines, '```'].join('\n')
        : `No new commits on \`${branch}\` since \`${sinceRef}\`.`;
      return {
        mode: 'range',
        ref: `${sinceRef}..HEAD`,
        branch,
        subject: `Changes since ${sinceRef}`,
        body: '',
        statLines: summaryLines,
        text: md.replace(/```text\n?/g, '').replace(/```/g, '').replace(/\*\*/g, '').replace(/`/g, ''),
        markdown: md,
      };
    } catch {
      // Fall through to latest commit show if ref does not exist
    }
  }

  const targetRef = EXPLICIT_COMMIT_SHA_REGEX.exec(options.text)?.[1] ?? 'HEAD';
  try {
    const metaRaw = await git(root, ['show', '-s', '--format=%h%x1f%an%x1f%cr%x1f%s%x1f%b', targetRef]);
    const [sha = targetRef, author = '', relDate = '', subject = '', body = ''] = metaRaw.trim().split('\x1f');
    const statRaw = await git(root, ['show', '--stat', '--format=', '--no-color', targetRef]);
    const statLines = statRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 12);
    const cleanBody = body.trim().slice(0, 500);
    const mdLines = [
      `**Commit \`${sha}\` on \`${branch}\`** (${relDate}${author ? `, by ${author}` : ''})`,
      `- **Message:** ${subject || '(no subject)'}`,
      ...(cleanBody ? [`- **Details:** ${cleanBody.replace(/\s+/g, ' ')}`] : []),
      ...(statLines.length ? ['- **Diff Stat:**', ...statLines.map((l) => `  - \`${l}\``)] : []),
    ];
    const markdown = mdLines.join('\n');
    const text = options.spoken
      ? `Commit ${sha} on ${branch}: ${subject}. ${statLines[statLines.length - 1] ?? ''}`.trim()
      : markdown.replace(/\*\*/g, '').replace(/`/g, '');
    return { mode: 'commit', ref: sha, branch, subject, body: cleanBody, statLines, text, markdown };
  } catch {
    const md = `Could not read git commit \`${targetRef}\` in \`${root}\`.`;
    return { mode: 'commit', ref: targetRef, branch, subject: '', body: '', statLines: [], text: md.replace(/`/g, ''), markdown: md };
  }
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
  if (isGraphifyQuery(trimmedText)) {
    onRouteChat();
    const graphBrief = await readGraphifyStatsBrief();
    await reply(graphBrief.text, graphBrief.markdown);
    return true;
  }
  if (isCommitCompareOrExplainQuery(trimmedText, lastAssistant)) {
    onRouteChat();
    const compareBrief = await readCommitCompareBrief({ text: trimmedText, spoken: isVoice });
    await reply(compareBrief.text, compareBrief.markdown);
    return true;
  }
  if (isCodebaseUpdateQuery(trimmedText) || isCodebaseContinuation(trimmedText, lastAssistant)) {
    onRouteChat();
    const brief = await readCodebaseUpdateBrief({ spoken: isVoice });
    await reply(brief.text, brief.markdown);
    return true;
  }
  if (isBacklogReadQuery(trimmedText)) {
    onRouteChat();
    const brief = await summarizeBacklogBrief({ text: trimmedText, board, threadKey });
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

async function collectMemorySignals(query: string, root: string, board?: Pick<BoardService, 'snapshot'>) {
  const memories: string[] = [];
  const lessons: string[] = [];
  const recentTasks: MemorySynthesisBrief['recentTasks'] = [];
  const artifacts: MemorySynthesisBrief['artifacts'] = [];
  let lastFailedRun: string | undefined;

  try {
    const recalled = await mnemoryClient.recall({ query, limit: 4 });
    for (const m of recalled.memories.slice(0, 4)) {
      const clean = m.content.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (clean) memories.push(clean);
    }
  } catch { /* Optional Mnemory recall */ }

  try {
    const store = getLessonStore();
    let list = store.recent(root, 4);
    if (list.length === 0) {
      for (const ws of store.workspaces()) {
        list = [...list, ...store.recent(ws, 4)].slice(0, 4);
        if (list.length >= 4) break;
      }
    }
    for (const l of list) lessons.push(`${l.title}: ${l.text.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  } catch { /* Optional lessons */ }

  try {
    const failed = getImprovementStore().recentRunsAll(10).find((r) => /fail|rollback|rolled_back|error/i.test(r.status));
    if (failed) {
      lastFailedRun = `${failed.profile} — ${(failed.title ?? failed.initiativeId).replace(/\s+/g, ' ').trim().slice(0, 100)} (${failed.status})`;
    }
  } catch { /* Optional improvement store */ }

  try {
    for (const a of (await mnemoryClient.listArtifacts()).slice(0, 3)) {
      artifacts.push({ id: a.artifactId, title: a.title || a.artifactId });
    }
  } catch { /* Optional artifacts */ }

  try {
    for (const t of (board?.snapshot().tasks ?? []).slice(0, 5)) {
      recentTasks.push({ id: t.id, title: t.title, status: t.status });
    }
  } catch { /* Optional board */ }

  return { memories, lessons, recentTasks, artifacts, lastFailedRun };
}

function deriveSynthesisIdeas(signals: {
  memories: string[];
  lessons: string[];
  recentTasks: MemorySynthesisBrief['recentTasks'];
  artifacts: MemorySynthesisBrief['artifacts'];
}): string[] {
  const ideas: string[] = [];
  const open = signals.recentTasks.filter((t) => t.status === 'backlog' || t.status === 'todo');
  if (open.length > 0) {
    ideas.push(`Clear your queued work first: ${open.slice(0, 2).map((t) => `${t.id} (${t.title})`).join(', ')} — say "execute it" or "run what's in the backlog".`);
  }
  if (signals.lessons.length > 0) {
    ideas.push(`Turn recent operational lessons into automated checks (${signals.lessons[0].split(':')[0]}).`);
  }
  if (signals.memories.length > 0) {
    ideas.push(`Build a daily morning briefing anchored on your stored context (${signals.memories[0].slice(0, 70)}…).`);
  }
  if (signals.artifacts.length > 0) {
    ideas.push(`Follow up on recent artifact "${signals.artifacts[0].title}" (${signals.artifacts[0].id}) instead of starting from scratch.`);
  }
  if (ideas.length === 0) {
    ideas.push('Set up a daily morning digest of open board items, recent git commits, and overnight alerts (via `project-management`).');
  }
  return ideas;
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
  const { memories, lessons, recentTasks, artifacts, lastFailedRun } = await collectMemorySignals(options.query, root, options.board);
  const ideas = deriveSynthesisIdeas({ memories, lessons, recentTasks, artifacts });

  const mdLines = [
    '**Grounded Memory & History Synthesis**',
    '',
    memories.length ? '**Memories (`memory.db`):**' : '**Memories (`memory.db`):** (none saved yet)',
    ...memories.map((m) => `- ${m}`),
    ...(lessons.length ? ['', '**Recent Lessons (`lessons.db`):**', ...lessons.map((l) => `- ${l}`)] : []),
    ...(lastFailedRun ? ['', `**Last Failed / Rolled-Back Run (\`improvement.db\`):** ${lastFailedRun}`] : []),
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
