/**
 * Context & codebase enrichment for the chat intake gate.
 *
 * Gathers live board tasks, active runs, real `graphify-out/graph.json` symbol hits, and matching
 * workspace files within `ALLOWED_ROOTS` before scoping or creating a board task.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BoardService } from '../board/service.js';
import { getEntity } from '../entity/index.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { resolveAllowedRoots } from '../server/allowed_roots.js';
import { graphifyClientFor } from '../tools/graphify/client.js';
import type { IntakeEnrichment } from './intake_store.js';

const STOPWORDS = new Set([
  'about', 'after', 'again', 'also', 'always', 'another', 'around', 'before', 'being', 'between',
  'board', 'broken', 'build', 'change', 'check', 'could', 'create', 'current', 'currently', 'debug',
  'details', 'does', 'doing', 'everything', 'files', 'fix', 'from', 'have', 'help', 'here', 'improve',
  'into', 'issue', 'just', 'like', 'look', 'make', 'maybe', 'more', 'need', 'needs', 'only', 'open',
  'other', 'please', 'problem', 'refactor', 'request', 'resolve', 'should', 'some', 'something',
  'task', 'tasks', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'thing', 'this',
  'those', 'through', 'today', 'turn', 'update', 'want', 'what', 'when', 'where', 'which', 'while',
  'will', 'with', 'work', 'working', 'would', 'your',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'graphify-out', '.pipeline']);
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_ENTRIES = 250;

/** Extracts unique lowercase search keywords (>= 4 chars) from request text, splitting camelCase and delimiters. */
export function extractIntakeKeywords(text: string): string[] {
  const splitCamel = (text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const tokens = splitCamel.toLowerCase().match(/[a-z0-9_/-]{3,}/g) ?? [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    for (const part of raw.split(/[/_-]+/)) {
      if (part.length < 4 || STOPWORDS.has(part)) continue;
      seen.add(part);
      if (seen.size >= 8) return [...seen];
    }
  }
  return [...seen];
}

/** Extracts explicit relative file or directory paths mentioned in text. */
export function extractExplicitPaths(text: string): string[] {
  const matches =
    (text || '').match(/(?:^|[\s`"'(])((?:src|test|profiles|scripts|docs|config|app|packages)\/[\w./-]+|[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|yaml|yml|json|md|sql|py))/gi) ??
    [];
  const seen = new Set<string>();
  for (const m of matches) {
    const p = m.replace(/^[\s`"'(]+/, '').replace(/[`"',);:]+$/, '').replace(/\\/g, '/');
    if (p && !p.startsWith('http')) {
      seen.add(p);
      if (seen.size >= 8) break;
    }
  }
  return [...seen];
}

function isWithinAllowedRoots(targetRoot: string, allowedRoots: readonly string[]): boolean {
  if (allowedRoots.length === 0) return true;
  const resolvedTarget = path.resolve(targetRoot);
  return allowedRoots.some((root) => {
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

export function findRelatedTasks(
  board: Pick<BoardService, 'snapshot'> | undefined,
  keywords: readonly string[]
): IntakeEnrichment['relatedTasks'] {
  if (!board || keywords.length === 0) return [];
  try {
    const tasks = board.snapshot().tasks;
    const scored: Array<{ task: (typeof tasks)[number]; hits: number }> = [];
    for (const task of tasks) {
      if (task.status === 'archived') continue;
      const hay = `${task.title} ${task.description ?? ''} ${task.targetDirectory ?? ''}`.toLowerCase();
      const hits = keywords.filter((kw) => hay.includes(kw)).length;
      if (hits > 0) scored.push({ task, hits });
    }
    scored.sort((a, b) => b.hits - a.hits);
    return scored.slice(0, 3).map(({ task }) => ({ id: task.id, title: task.title, status: task.status }));
  } catch {
    return [];
  }
}

export function findActiveRun(): IntakeEnrichment['activeRun'] {
  try {
    const focus = getEntity().getVitals().currentFocus;
    if (!focus) return undefined;
    return { ...(focus.taskId && { taskId: focus.taskId }), title: focus.title ?? focus.taskId ?? 'Active run' };
  } catch {
    return undefined;
  }
}

async function queryRealGraph(root: string, keywords: readonly string[]): Promise<IntakeEnrichment['graphHits']> {
  if (keywords.length === 0) return [];
  try {
    const client = graphifyClientFor(root);
    if (!client.hasRealGraph) return [];
    const res = await client.queryGraph(keywords.slice(0, 4).join(' '), { limit: 4 });
    return res.matchedNodes.slice(0, 4).map((node) => ({
      label: node.label,
      ...(node.source_file && { file: node.source_file.replace(/\\/g, '/') }),
      ...(node.file_type && { kind: node.file_type }),
    }));
  } catch {
    return [];
  }
}

async function existsUnderRoot(root: string, relPath: string): Promise<boolean> {
  const resolved = path.resolve(root, relPath);
  const rel = path.relative(path.resolve(root), resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    await fs.access(resolved);
    return true;
  } catch {
    return false;
  }
}

async function scanWorkspaceFiles(
  root: string,
  keywords: readonly string[],
  explicitPaths: readonly string[]
): Promise<string[]> {
  const foundSet = new Set<string>();
  for (const exp of explicitPaths) {
    if (await existsUnderRoot(root, exp)) {
      foundSet.add(exp);
      if (foundSet.size >= 5) return [...foundSet];
    }
  }
  if (keywords.length === 0) return [...foundSet];

  const kwRegex = new RegExp(keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_SCAN_ENTRIES && foundSet.size < 5) {
    const next = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= MAX_SCAN_ENTRIES || foundSet.size >= 5) break;
      visited++;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth < MAX_SCAN_DEPTH) queue.push({ dir: full, depth: next.depth + 1 });
        continue;
      }
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (kwRegex.test(rel)) {
        foundSet.add(rel);
      }
    }
  }
  return [...foundSet].slice(0, 5);
}

/**
 * Pulls live board tasks, active run state, real Graphify symbol hits, and matching workspace files
 * within `ALLOWED_ROOTS` so intake scoping is grounded in the actual repo and pipeline state.
 */
export async function gatherIntakeEnrichment(
  queryText: string,
  options: { board?: Pick<BoardService, 'snapshot'>; workspaceRoot?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<IntakeEnrichment> {
  const keywords = extractIntakeKeywords(queryText);
  const explicitPaths = extractExplicitPaths(queryText);
  const relatedTasks = findRelatedTasks(options.board, keywords);
  const activeRun = findActiveRun();

  const candidateRoot = options.workspaceRoot ?? getWorkspaceRoot();
  const allowedRoots = resolveAllowedRoots(options.env ?? process.env, 'PIPELINE', candidateRoot);
  if (!isWithinAllowedRoots(candidateRoot, allowedRoots)) {
    return { relatedTasks, ...(activeRun && { activeRun }), graphHits: [], workspaceFiles: [] };
  }

  const [graphHits, workspaceFiles] = await Promise.all([
    queryRealGraph(candidateRoot, keywords),
    scanWorkspaceFiles(candidateRoot, keywords, explicitPaths),
  ]);

  return {
    relatedTasks,
    ...(activeRun && { activeRun }),
    graphHits,
    workspaceFiles,
  };
}
