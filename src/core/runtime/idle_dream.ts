/**
 * The "dreaming" of the quiet hours: while nobody is talking to the system, it tidies what it has learned.
 *
 *   `lesson-synthesis`  (architect)  groups the lessons of a workspace that are about the same thing and has the larger model write
 *                                    the one thing they teach together. The lessons it came from are kept: a lesson is evidence,
 *                                    and a model's summary of it is only a guess until a person has read it.
 *   `ast-refresh`       (scout)      updates a workspace's code graph after a run changed its files, so the agents that read the
 *                                    graph next are not working from a map of code that no longer exists. No model: `graphify
 *                                    update` is a parser.
 *   `memory-compaction` (scout)      merges the near-duplicate memories that different agents stored and caps the raw layer, which
 *                                    otherwise only grows. No model.
 *   `model-warmup`      (scout)      loads the local model back into memory if quiet hours let it go cold, so the next real
 *                                    prompt does not pay that load latency. No model call of its own: `lms load` is a process.
 *
 * Like every idle job each does one small unit, is safe to interrupt and redo, and keeps what it has settled in the idle store.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { LessonStore, Lesson } from '../memory/lessons.js';
import type { RunStat } from '../improvement/store.js';
import type { IdleJob } from './idle_work.js';
import type { IdleStateStore } from './idle_store.js';
import { parseJsonObject, type LocalModelCall } from './idle_jobs.js';
import { getLmsCmd, isLmsCliAvailable, getLoadedLmsModels, findLoadedLmsModel, resolveRequiredLocalModels, pingLocalServer, type LmsModelItem } from '../config/lms.js';

const short = (value: unknown, max: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------------------------------------------------------------------------------------------------------------------------------
// lesson-synthesis
// ---------------------------------------------------------------------------------------------------------------------------------

/** The route of the lessons this job writes; it never reads them back as input. */
export const SYNTHESIS_ROUTE = 'synthesized-directive';
const SYNTHESIS_PREFIX = 'Automatic synthesis of earlier lessons (unverified): ';
const SETTLED = 'synthesis-settled';
/** Fewest lessons that make a pattern rather than an incident. */
const MIN_CLUSTER = 3;
const SHOWN = 8;

const SYNTHESIS_SYSTEM =
  'You read several lessons that software agents learned from runs in the same area of a codebase, and write the one thing they teach together. ' +
  'Reply with one JSON object and nothing else: {"skip": true} when the lessons share no common advice, otherwise ' +
  '{"title": under 80 characters, "directive": 40 to 350 characters of advice to the next agent, "files": file paths the lessons name, if any}. ' +
  'State only what the lessons support. Do not add advice of your own.';

export interface LessonCluster {
  workspace: string;
  /** What groups them: the files they share, else their route. */
  key: string;
  lessons: Lesson[];
}

/** The same grouping `LessonStore.consolidateMemories` uses: by the first two files a lesson names, else by its route. */
export function clusterLessons(lessons: readonly Lesson[]): Map<string, Lesson[]> {
  const clusters = new Map<string, Lesson[]>();
  for (const lesson of lessons) {
    if (lesson.route === SYNTHESIS_ROUTE) continue;
    const key = (lesson.files ?? []).length > 0 ? [...lesson.files!].slice(0, 2).sort().join('|') : lesson.route;
    clusters.set(key, [...(clusters.get(key) ?? []), lesson]);
  }
  return clusters;
}

export interface LessonSynthesisOptions {
  lessons: () => LessonStore;
  architect: LocalModelCall;
  store: IdleStateStore;
  cooldownMs?: number;
}

export function createLessonSynthesisJob(options: LessonSynthesisOptions): IdleJob {
  /** A cluster is settled for as long as its newest lesson is the same: new evidence makes it worth another look. */
  const settledKey = (c: LessonCluster) => `${c.workspace}::${c.key}::${Math.max(...c.lessons.map((l) => l.id))}`;

  const pending = (): LessonCluster[] => {
    const found: LessonCluster[] = [];
    const lessons = options.lessons();
    for (const workspace of lessons.workspaces()) {
      for (const [key, members] of clusterLessons(lessons.recent(workspace, 50))) {
        if (members.length < MIN_CLUSTER) continue;
        const cluster: LessonCluster = { workspace, key, lessons: members };
        if (!options.store.has(SETTLED, settledKey(cluster))) found.push(cluster);
      }
    }
    return found;
  };

  return {
    id: 'lesson-synthesis',
    engine: 'architect',
    cooldownMs: options.cooldownMs ?? 600_000,
    due: () => pending().length > 0,
    async run({ signal, log }) {
      const cluster = pending()[0];
      if (!cluster) return 'no lessons to synthesize';
      const evidence = cluster.lessons
        .slice(0, SHOWN)
        .map((l, i) => `${i + 1}. [${l.outcome}] ${short(l.title, 100)}: ${short(l.text, 300)}`)
        .join('\n');
      const prompt = `Area: ${short(cluster.key, 160)} (${cluster.lessons.length} lessons)\n${evidence}`;
      const answer = parseJsonObject(await options.architect(SYNTHESIS_SYSTEM, prompt, signal));
      // Settled whatever it says: a refusal to generalize is as final as a lesson until another lesson arrives
      const settle = () => options.store.put(SETTLED, settledKey(cluster), true);
      const directive = typeof answer?.directive === 'string' ? short(answer.directive, 350) : '';
      if (!answer || answer.skip === true || directive.length < 40) {
        settle();
        options.store.prune(SETTLED, 2000);
        return `${cluster.lessons.length} lessons about ${short(cluster.key, 60)} share no common advice`;
      }
      const files = [
        ...new Set([
          ...(Array.isArray(answer.files) ? answer.files.filter((f): f is string => typeof f === 'string') : []),
          ...cluster.lessons.flatMap((l) => l.files ?? []),
        ]),
      ].slice(0, 5);
      const stored = options.lessons().record({
        workspace: cluster.workspace,
        outcome: 'recovered',
        route: SYNTHESIS_ROUTE,
        title: `[synthesis] ${short(answer.title, 80) || short(cluster.key, 60)}`,
        text: `${SYNTHESIS_PREFIX}${directive}`,
        files,
        verified: false,
      });
      settle();
      options.store.prune(SETTLED, 2000);
      log(`${cluster.lessons.length} lessons about ${short(cluster.key, 60)}: ${stored ? 'directive kept' : 'directive not kept'}`);
      return stored ? `1 directive written from ${cluster.lessons.length} lessons` : 'directive refused by the lesson store';
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// ast-refresh
// ---------------------------------------------------------------------------------------------------------------------------------

export type RunCommand = (command: string, args: string[], options: { cwd: string; signal: AbortSignal; timeoutMs: number }) => Promise<string>;

/** Where the time of each workspace's last graph refresh is kept; the live refresh (`presence/graph_freshness.ts`) writes it too. */
export const AST_REFRESHED_NS = 'ast-refreshed';
const REFRESHED = AST_REFRESHED_NS;

export const runCommand: RunCommand = (command, args, { cwd, signal, timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { cwd, signal, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve(String(stdout || stderr || '').trim());
    });
  });

export interface AstRefreshOptions {
  /** Recent runs, newest first. */
  runs: () => RunStat[];
  store: IdleStateStore;
  /** Default: the workspace already has a graph (`graphify-out/graph.json`); one that never had one is not started here. */
  hasGraph?: (workspace: string) => boolean;
  exec?: RunCommand;
  /** The graphify executable (`PIPELINE_GRAPHIFY_CMD`, default `graphify`). */
  command?: string;
  timeoutMs?: number;
  now?: () => number;
  cooldownMs?: number;
}

export function createAstRefreshJob(options: AstRefreshOptions): IdleJob {
  const clock = options.now ?? Date.now;
  const hasGraph = options.hasGraph ?? ((ws: string) => existsSync(join(ws, 'graphify-out', 'graph.json')));
  const exec = options.exec ?? runCommand;
  const command = options.command ?? (process.env.PIPELINE_GRAPHIFY_CMD?.trim() || 'graphify');

  /** Workspaces where a run that kept its changes finished after the graph was last refreshed. A rolled-back run changed nothing. */
  const stale = (): string[] => {
    const newest = new Map<string, number>();
    for (const run of options.runs()) {
      if (run.status !== 'EXECUTED_SUCCESSFULLY' || !(run.filesChanged && run.filesChanged > 0) || !run.workspace) continue;
      newest.set(run.workspace, Math.max(newest.get(run.workspace) ?? 0, run.createdAt));
    }
    return [...newest]
      .filter(([ws, at]) => at > (options.store.get<{ at: number }>(REFRESHED, ws)?.at ?? 0) && hasGraph(ws))
      .sort((a, b) => b[1] - a[1])
      .map(([ws]) => ws);
  };

  return {
    id: 'ast-refresh',
    engine: 'scout',
    cooldownMs: options.cooldownMs ?? 300_000,
    due: () => stale().length > 0,
    async run({ signal, log }) {
      const workspace = stale()[0];
      if (!workspace) return 'every code graph is current';
      // Taken before the parse: a run that finishes while it works makes the workspace stale again
      const startedAt = clock();
      const output = await exec(command, ['update', '.'], { cwd: workspace, signal, timeoutMs: options.timeoutMs ?? 300_000 });
      options.store.put(REFRESHED, workspace, { at: startedAt });
      options.store.prune(REFRESHED, 200);
      log(`${workspace}: ${short(output.split('\n').filter(Boolean).pop(), 160) || 'updated'}`);
      return `refreshed the code graph of ${workspace}`;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// memory-compaction
// ---------------------------------------------------------------------------------------------------------------------------------

export interface MemoryCompactionOptions {
  memory: {
    rawCount(): number;
    compact(options: { signal?: AbortSignal; maxRaw?: number; olderThanMs?: number }): { merged: number; evicted: number; rawBefore: number; rawAfter: number };
  };
  /** The raw layer is left alone below this many entries. Default 150. */
  minRaw?: number;
  maxRaw?: number;
  cooldownMs?: number;
}

export function createMemoryCompactionJob(options: MemoryCompactionOptions): IdleJob {
  const minRaw = options.minRaw ?? 150;
  return {
    id: 'memory-compaction',
    engine: 'scout',
    cooldownMs: options.cooldownMs ?? 1_800_000,
    due: () => options.memory.rawCount() >= minRaw,
    async run({ signal }) {
      const result = options.memory.compact({ signal, maxRaw: options.maxRaw });
      return `${result.merged} duplicate memories merged, ${result.evicted} evicted (${result.rawBefore} raw before, ${result.rawAfter} after)`;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// model-warmup
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ModelWarmupOptions {
  /** The local server's OpenAI-compatible base URL. Default: PRIMARY_SLM_BASE_URL || WORKER_SLM_BASE_URL || LOCAL_LLM_BASE_URL. */
  baseUrl?: string;
  /** Model identifiers that must stay loaded. Default: resolveRequiredLocalModels(). */
  models?: string[];
  /** Default: LOCAL_LLM_CONTEXT_LENGTH or 32768 (matches ensureLmsReady). */
  contextLength?: number;
  /** Is the server reachable right now. Default: pingLocalServer. */
  ping?: (baseUrl: string) => Promise<boolean>;
  /** Is the `lms` CLI usable in this environment. Default: isLmsCliAvailable. */
  cliAvailable?: () => boolean;
  /** What `lms` currently has in memory. Default: getLoadedLmsModels. */
  loadedModels?: () => LmsModelItem[];
  exec?: RunCommand;
  command?: string;
  /** A cold model load is slow. Default 120000. */
  timeoutMs?: number;
  cooldownMs?: number;
}

/** Ollama is not `lms`-managed; ensureLmsReady makes the same exception. */
const isOllamaUrl = (baseUrl: string): boolean => /:11434(\/|$)/i.test(baseUrl);
const isColibriUrl = (baseUrl: string): boolean =>
  /:8000(\/|$)/i.test(baseUrl) || (process.env?.CLASSIFY_SLM_PROVIDER || '').toLowerCase() === 'colibri';

export function createModelWarmupJob(options: ModelWarmupOptions = {}): IdleJob {
  const baseUrl = options.baseUrl || process.env.PRIMARY_SLM_BASE_URL || process.env.WORKER_SLM_BASE_URL || process.env.LOCAL_LLM_BASE_URL || 'http://localhost:1234/v1';
  const models = options.models ?? resolveRequiredLocalModels();
  const contextLength = options.contextLength ?? Number(process.env.LOCAL_LLM_CONTEXT_LENGTH || 32768);
  const ping = options.ping ?? pingLocalServer;
  const cliAvailable = options.cliAvailable ?? isLmsCliAvailable;
  const loadedModels = options.loadedModels ?? getLoadedLmsModels;
  const exec = options.exec ?? runCommand;
  const command = options.command ?? getLmsCmd();

  const missing = (): string[] => {
    const loaded = loadedModels();
    return models.filter((m) => !findLoadedLmsModel(m, loaded));
  };

  /** Cheap and bounded (a status read, not a load), same as ast-refresh's in-memory check: no model call either way. */
  const due = async (): Promise<boolean> => {
    if (isOllamaUrl(baseUrl) || isColibriUrl(baseUrl) || !cliAvailable() || models.length === 0) return false;
    if (!(await ping(baseUrl))) return false;
    return missing().length > 0;
  };

  return {
    id: 'model-warmup',
    engine: 'scout',
    cooldownMs: options.cooldownMs ?? 120_000,
    due,
    async run({ signal, log }) {
      const toLoad = missing();
      if (toLoad.length === 0) return 'every local model is already loaded';
      for (const model of toLoad) {
        await exec(command, ['load', model, '-c', String(contextLength), '-y'], { cwd: process.cwd(), signal, timeoutMs: options.timeoutMs ?? 120_000 });
        log(`loaded "${model}" into memory`);
      }
      return `preloaded ${toLoad.length} local model(s): ${toLoad.join(', ')}`;
    },
  };
}
