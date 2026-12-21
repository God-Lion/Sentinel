import type { NodeContext } from '@google/adk';
import { compileExpression, compileTemplate, renderTree, type Scope } from './expr.js';
import type { StageDefinition, WorkflowSpec } from './workflow_spec.js';
import type { WorkflowDefinition } from './workflows.js';
import type { OutputSchema } from './structured.js';

// Host contract

/** A run's record of the files it changed, so a failed run can be put back. Paths are workspace-relative. */
export interface JournalHandle {
  readonly size: number;
  /** Files too large to track; they cannot be restored. */
  readonly untracked: readonly string[];
  changedPaths(): Promise<string[]>;
  rollback(): Promise<void>;
}

export interface SessionRecord {
  sessionId: string;
  userId: string;
  taskId: string;
  scopes: string[];
  expiresAt: number;
  revoked: boolean;
  createdAt: number;
}

export interface ArtifactDocument {
  id: string;
  title: string;
  content: string;
  tags: string[];
  agent: string;
  summary: string;
}

/** Everything a stage `action` handler gets. */
export interface StageRun {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  stage: StageDefinition;
  host: WorkflowHost;
  /** The run's scope when the stage started (`request`, `plan`, `stages`, ...). */
  scope: Scope;
  /** The stage's rendered prompt variables. */
  vars: Record<string, unknown>;
  /** The stage's rendered `args`, plus anything the step that started it added (`verify` adds `commands`...). */
  args: Record<string, unknown>;
  /** One turn of the stage's agent. Without an argument it renders the stage's prompt template from `vars`. */
  askAgent(prompt?: string): Promise<unknown>;
}

export type ActionHandler = (run: StageRun) => Promise<unknown> | unknown;

export interface OperationContext {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  scope: Scope;
  host: WorkflowHost;
}

/** A `call` step's operation. */
export type OperationHandler = (args: any, cx?: OperationContext) => Promise<unknown> | unknown;

export interface WorkflowHost {
  workspace: {
    /** Binds the run to the folder its request names. */
    bind(root: string): void;
    root(): string;
    /**
     * A briefing on the bound folder (where it is, what is in it, whether the request's target directory exists),
     * put in front of every agent turn so an agent never has to guess its surroundings.
     */
    brief?(targetDirectory?: string): Promise<string> | string;
    /** The folder to work in when the request names `targetDirectory`: the host may correct a guess the bound folder contradicts. */
    resolveTarget?(targetDirectory: string): Promise<string> | string;
  };
  /** True once the operator has stopped the run. The engine checks it before every step. */
  cancelled?(): boolean;
  journal: {
    begin(): JournalHandle;
    end(journal: JournalHandle): void;
  };
  session: {
    create(session: SessionRecord): Promise<unknown> | unknown;
    revoke(session: { taskId: string; sessionId: string }): Promise<unknown> | unknown;
  };
  telemetry: {
    record(event: { runId: string; tenantId: string; eventType: string; payload: unknown }): Promise<unknown> | unknown;
    archive(record: {
      runId: string;
      tenantId: string;
      workflowName: string;
      taskTree: unknown;
      tokenCount: number;
      durationMs: number;
      actorId: string;
      timestamp: string;
    }): Promise<unknown> | unknown;
  };
  sla: {
    verify(persona: string, metrics: Record<string, number>): unknown;
  };
  verification: {
    enabled(): boolean;
    detect(root: string, subDirectory?: string): Promise<string[]>;
  };
  usage: {
    /** Starts counting; the returned function reports the tokens spent since. */
    begin(): () => number;
  };
  artifacts: {
    store(document: ArtifactDocument): Promise<unknown> | unknown;
  };
  /** Shapes a stage's `schema` can name: what its agent must reply with, and how the reply is checked. */
  schemas?: Record<string, OutputSchema>;
  /** Built-in stage behaviours, by `action` name. */
  actions: Partial<Record<NonNullable<StageDefinition['action']>, ActionHandler>>;
  /** Operations `call` steps may invoke, by name. */
  operations: Record<string, OperationHandler>;
}

/** A definition, or a function that finds it when the run starts (so the registry's current copy is always used). */
export type DefinitionSource = WorkflowDefinition | (() => WorkflowDefinition);

export const resolveDefinition = (source: DefinitionSource): WorkflowDefinition =>
  typeof source === 'function' ? source() : source;

// ============================================================================
// Rollback report
// ============================================================================

/** What a failed run's rollback did, so callers can report it (the error itself only says why it failed). */
export interface RollbackReport {
  /** Workspace-relative paths that were reverted. */
  files: string[];
  /** Set when the rollback itself failed and the workspace may be dirty. */
  failure?: string;
}

const rollbackReports = new WeakMap<object, RollbackReport>();

/** The rollback outcome recorded for an error thrown out of `runWorkflow`, if any. */
export function rollbackReportOf(err: unknown): RollbackReport | undefined {
  return err && typeof err === 'object' ? rollbackReports.get(err) : undefined;
}

const rolledBackJournals = new WeakSet<JournalHandle>();

/** Reverts the run's changes and remembers what was reverted against the error being thrown. */
export async function rollbackAndReport(journal: JournalHandle, err: unknown): Promise<void> {
  if (rolledBackJournals.has(journal)) return;
  rolledBackJournals.add(journal);
  const report: RollbackReport = { files: [] };
  try {
    report.files = await journal.changedPaths();
    await journal.rollback();
  } catch (rollbackErr: any) {
    // The original error is the one worth surfacing; the rollback failure travels alongside it
    report.failure = rollbackErr?.message ?? String(rollbackErr);
  }
  if (err && typeof err === 'object' && !rollbackReports.has(err)) rollbackReports.set(err, report);
}

// Scope & error helpers

export const messageOf = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

export const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];

/** Renders a stage's prompt variables. Unlike `renderTree`, a variable that renders to `undefined` stays (as empty text). */
export function renderVars(vars: Record<string, unknown>, scope: Scope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(vars)) {
    out[name] =
      typeof raw === 'string'
        ? raw.includes('{{')
          ? compileTemplate(raw).value(scope)
          : raw
        : renderTree(raw, scope);
  }
  return out;
}

export const evaluateIn = (source: string, scope: Scope): unknown => compileExpression(source)(scope);

/** Input of a stage node: the stage's `args` at the top level plus the run's scope and prompt variables. */
export interface StageInput {
  [arg: string]: unknown;
  $scope: Scope;
  $vars: Record<string, unknown>;
}

export const INPUT_KEYS = new Set(['$scope', '$vars']);

/** Thrown out of a run the operator stopped. It rolls the run back like any failure, but no stage `fallback` may absorb it. */
export class RunCancelledError extends Error {
  constructor(message = 'The run was stopped by the operator.') {
    super(message);
    this.name = 'RunCancelledError';
  }
}

/** Default maximum number of stage/branch/reroute/repeat hops a single workflow run may take. */
export const DEFAULT_MAX_HOPS = 100;

/** Thrown when a workflow exceeds its configured hop cap (`max_hops`), preventing runaway branching or loops. */
export class HopCapExceededError extends Error {
  constructor(
    public readonly workflowId: string,
    public readonly maxHops: number,
    public readonly hops: number,
    public readonly lastHop?: string
  ) {
    super(
      `Workflow "${workflowId}" exceeded its hop cap (${hops}/${maxHops})${lastHop ? ` at ${lastHop}` : ''}. Stopping to prevent an infinite loop.`
    );
    this.name = 'HopCapExceededError';
  }
}

export function stateKeys(spec: WorkflowSpec, scope: Scope): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [name, template] of Object.entries(spec.state)) {
    try {
      keys[name] = compileTemplate(template).render(scope);
    } catch {
      keys[name] = template;
    }
  }
  return new Proxy(keys, {
    get(target, prop: string | symbol) {
      if (typeof prop !== 'string') return undefined;
      if (prop in target) return target[prop];
      if (prop.includes(':') || prop.includes('{{')) {
        try {
          return compileTemplate(prop).render(scope);
        } catch {
          return prop;
        }
      }
      return `temp:${prop}`;
    },
  });
}
