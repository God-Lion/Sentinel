/**
 * The parts of SERAPH the assistant's tools share: the registry (re-read when it changes), the router, the dispatcher with everything
 * around it (audit log, task ledger, background runner, lifecycle, health, memory, cache), the arbitrator, and one Context per owner
 * request so every delegation in a run joins the same trace and the same known facts.
 *
 * The runtime is made by whoever starts the server (it needs the directory of profiles) and handed to the tools through
 * `useA2ARuntime`, the way the improvement service is. Without one the tools say so and do nothing. `start()` recovers what a restart
 * interrupted and begins releasing idle profiles; `stop()` ends that.
 */
import { statSync } from 'node:fs';
import { Arbitrator } from './arbitration.js';
import { a2aAuditFromEnv, type AuditSink } from './audit.js';
import { BackgroundRunner, type Notifier } from './background.js';
import { SemanticCache } from './cache.js';
import { A2ADispatcher, type DelegationDirectory, type DispatcherOptions } from './dispatcher.js';
import { HealthTracker, degradedProviderFromEnv } from './health.js';
import { LifecycleManager } from './lifecycle.js';
import { ProfileMemory, memoryDbPathFromEnv } from './profile_memory.js';
import { CapabilityRegistry, loadRegistry, registryFile, type LoadRegistryOptions, type RegistryProblem } from './registry.js';
import { SemanticRouter, type RouterOptions } from './router.js';
import { routeScorerFromEnv, type RouteScorer } from './scorer.js';
import { contextSecretFromEnv, sealContext } from './seal.js';
import { TaskLedger, taskLedgerFromEnv } from './task_ledger.js';
import { announceA2ATask } from '../presence/announce.js';
import { createContext, type A2AContext, type A2APrincipal } from './types.js';
import { windowContext } from './windowing.js';

export interface A2ARuntimeOptions {
  directory: DelegationDirectory;
  audit?: AuditSink;
  scorer?: RouteScorer;
  registry?: LoadRegistryOptions;
  /** Where the registry comes from instead of the registry file (an embedding application, tests). */
  registrySource?: () => CapabilityRegistry;
  router?: RouterOptions;
  dispatcher?: Partial<Omit<DispatcherOptions, 'directory' | 'registry' | 'audit'>>;
  /** Who is asking. The assistant serves one owner, whose roles are `PIPELINE_A2A_OWNER_ROLES` (comma-separated, default `owner`). */
  principal?: A2APrincipal;
  /** Tells the owner that a task which went to the background has ended. Absent: nobody is told (the status tool still answers). */
  notify?: Notifier;
  /** Frees a built profile that is idle (`ProfileManager.release`). Absent: idle profiles stay built. */
  releaseProfile?: (profile: string) => boolean;
  ledger?: TaskLedger;
  memory?: ProfileMemory;
  cache?: SemanticCache;
  /** How long a delegation is waited for before it moves to the background. Default `PIPELINE_A2A_FOREGROUND_MS`, else 20 s. */
  foregroundMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface A2ARuntime {
  readonly dispatcher: A2ADispatcher;
  readonly router: SemanticRouter;
  readonly runner: BackgroundRunner;
  readonly arbitrator: Arbitrator;
  readonly lifecycle: LifecycleManager;
  readonly health: HealthTracker;
  readonly ledger: TaskLedger;
  readonly memory: ProfileMemory;
  readonly cache: SemanticCache;
  readonly audit: AuditSink;
  readonly foregroundMs: number;
  registry(): CapabilityRegistry;
  /** What the last read of the registry file found wrong. */
  problems(): RegistryProblem[];
  /** The Context for an owner request, created on first use and kept for the run (`key` is the run's id). */
  contextFor(key: string | undefined): A2AContext;
  /** Replaces the stored Context of a run, so facts the owner gave are kept for the run's later delegations. */
  remember(key: string | undefined, context: A2AContext): void;
  /** Recovers tasks a restart interrupted, and starts releasing idle profiles on a timer. */
  start(): ReturnType<BackgroundRunner['recover']>;
  /** Stops the timer and closes the stores. */
  stop(): void;
}

const MAX_RUN_CONTEXTS = 200;
const SWEEP_EVERY_MS = 60_000;
const DEFAULT_FOREGROUND_MS = 20_000;

/** The owner of this assistant. The operator widens what they may reach by adding roles (a registry entry's `allow_ungated_roles` names them). */
export function ownerPrincipal(env: NodeJS.ProcessEnv = process.env): A2APrincipal {
  const roles = (env.PIPELINE_A2A_OWNER_ROLES ?? 'owner').split(',').map((r) => r.trim()).filter(Boolean);
  return { id: 'owner', roles: roles.length > 0 ? roles : ['owner'], attributes: {} };
}

const numberFrom = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** A number between 0 and 1 from the environment, or undefined (unset, or not such a number). */
const unitFrom = (value: string | undefined): number | undefined => {
  const n = numberFrom(value);
  return n !== undefined && n <= 1 ? n : undefined;
};

/**
 * The cut-offs that decide when the assistant acts on its own judgment, which only the operator's own traffic can tune. Each is
 * recorded in the audit log with the score it was compared to (routing confidence, cache similarity), so they can be read back and
 * moved with evidence:
 *   PIPELINE_A2A_ROUTE_THRESHOLD     confidence needed to route a request without asking the owner (default 0.5)
 *   PIPELINE_A2A_ROUTE_NEAR_TIE      how close to the best a second profile must score to make the choice ambiguous (default 0.8)
 *   PIPELINE_A2A_CACHE_LEXICAL       word-overlap similarity at which a cached result is reused (default 0.85)
 *   PIPELINE_A2A_CACHE_EMBEDDING     embedding similarity at which a cached result is reused (default 0.92)
 */
export function tuningFromEnv(env: NodeJS.ProcessEnv = process.env): { router: RouterOptions; cache: { lexical?: number; embedding?: number } } {
  return {
    router: { threshold: unitFrom(env.PIPELINE_A2A_ROUTE_THRESHOLD), nearTieRatio: unitFrom(env.PIPELINE_A2A_ROUTE_NEAR_TIE) },
    cache: { lexical: unitFrom(env.PIPELINE_A2A_CACHE_LEXICAL), embedding: unitFrom(env.PIPELINE_A2A_CACHE_EMBEDDING) },
  };
}

export function createA2ARuntime(options: A2ARuntimeOptions): A2ARuntime {
  const env = options.env ?? process.env;
  const tuning = tuningFromEnv(env);
  const audit = options.audit ?? a2aAuditFromEnv(env);
  const principal = options.principal ?? ownerPrincipal(env);
  // The Context carries the identity; sealing it is what lets the dispatcher tell the assistant's identity from one a message merely claims
  const secret = contextSecretFromEnv(env);

  // The registry is a file people edit: re-read it when it changes, and keep the last good one if an edit breaks it
  const file = options.registry?.file ?? registryFile(env);
  let loaded = options.registrySource ? { registry: new CapabilityRegistry(), problems: [] as RegistryProblem[], file } : loadRegistry({ ...options.registry, file, env });
  let loadedMtime = mtimeOf(file);
  const registry = (): CapabilityRegistry => {
    if (options.registrySource) return options.registrySource();
    const mtime = mtimeOf(file);
    if (mtime !== loadedMtime) {
      const next = loadRegistry({ ...options.registry, file, env });
      loadedMtime = mtime;
      if (next.registry.list().length > 0 || loaded.registry.list().length === 0) loaded = next;
      else loaded = { ...loaded, problems: next.problems };
    }
    return loaded.registry;
  };

  const scorer = options.scorer ?? routeScorerFromEnv(env);
  const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
  const router = new SemanticRouter(registry, scorer, { audit, ...defined(tuning.router), ...options.router });

  const ledger = options.ledger ?? taskLedgerFromEnv(env);
  ledger.onChange(announceA2ATask);
  const memoryPath = memoryDbPathFromEnv(env);
  const memory = options.memory ?? new ProfileMemory(memoryPath, scorer);
  const cache = options.cache ?? new SemanticCache(memoryPath, scorer, { thresholds: defined(tuning.cache) as never });
  const health = new HealthTracker();
  const lifecycle = new LifecycleManager({
    release: options.releaseProfile,
    idleAfterMs: numberFrom(env.PIPELINE_A2A_IDLE_MS),
    archive: ledger,
    audit,
  });

  const dispatcher = new A2ADispatcher({
    directory: options.directory,
    registry,
    audit,
    contextSecret: secret,
    windowing: (context, instruction) => windowContext(context, instruction, scorer),
    memory,
    cache,
    health,
    degradedProvider: degradedProviderFromEnv(env),
    lifecycle,
    ...options.dispatcher,
  });
  const runner = new BackgroundRunner({ dispatcher, ledger, notify: options.notify, registry, audit });
  const arbitrator = new Arbitrator({ dispatcher, registry, audit });

  const contexts = new Map<string, A2AContext>();
  let timer: NodeJS.Timeout | undefined;
  return {
    dispatcher,
    router,
    runner,
    arbitrator,
    lifecycle,
    health,
    ledger,
    memory,
    cache,
    audit,
    foregroundMs: options.foregroundMs ?? numberFrom(env.PIPELINE_A2A_FOREGROUND_MS) ?? DEFAULT_FOREGROUND_MS,
    registry,
    problems: () => loaded.problems,
    contextFor(key) {
      const existing = key ? contexts.get(key) : undefined;
      if (existing) return existing;
      const context = sealContext(createContext({ principal }), secret);
      if (key) {
        contexts.set(key, context);
        if (contexts.size > MAX_RUN_CONTEXTS) contexts.delete(contexts.keys().next().value as string);
      }
      return context;
    },
    remember(key, context) {
      if (key) contexts.set(key, context);
    },
    start() {
      const recovered = runner.recover();
      timer = setInterval(() => lifecycle.sweep(), SWEEP_EVERY_MS);
      timer.unref();
      return recovered;
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      ledger.close();
      memory.close();
      cache.close();
    },
  };
}

function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}
