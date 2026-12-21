/**
 * Typed StepRegistry — O(1) map-dispatched pluggable step parser & executor.
 *
 * Replaces the monolithic switch statements in `workflow_spec.ts::parseStep` and
 * `engine.ts::execStep` so both built-in and brick-contributed step kinds (`media`,
 * `mcp`, `ext:*`) register cleanly with zero core engine edits.
 */
import type { NodeContext } from '@google/adk';
import type { Scope } from './expr.js';
import type { RoutePlan } from './router.js';
import type {
  ApprovalDefinition,
  BranchCase,
  EventDefinition,
  StageDefinition,
  Step,
  WorkflowSpec,
} from './workflow_spec.js';
import type { WorkflowDefinition } from './workflows.js';
import type { JournalHandle, WorkflowHost } from './engine_types.js';
import type { createApprovalGateNode } from './engine_helpers.js';

export interface StepFinished {
  done: true;
  value: unknown;
}

export interface StepParseContext {
  where: string;
  step: Record<string, any>;
  base: { when?: string };
  stageIds: Set<string>;
  stateNames: Set<string>;
  resultNames: Set<string>;
  fail: (message: string) => never;
  allow: (...keys: string[]) => void;
  expression: (raw: unknown, where: string) => string;
  tree: (raw: unknown, where: string) => unknown;
  mapOf: (raw: unknown, where: string) => Record<string, any>;
  onlyKeys: (raw: Record<string, any>, allowed: string[], where: string) => void;
  event: (raw: unknown, where: string) => EventDefinition | undefined;
  stageRef: (raw: unknown, where: string) => string;
  stateRef: (raw: unknown, where: string) => string;
  parseSteps: (raw: unknown, where: string) => Step[];
  parseBranchStep: (raw: unknown, where: string) => { cases: BranchCase[]; defaultSteps: Step[] };
  parseApproval: (raw: unknown, where: string) => ApprovalDefinition;
  isUsableName: (raw: unknown) => boolean;
}

export interface StepExecContext {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  spec: WorkflowSpec;
  host: WorkflowHost;
  plan?: RoutePlan;
  journal?: JournalHandle;
  scope: Scope;
  stageMs: Record<string, number>;
  gates: Map<ApprovalDefinition, ReturnType<typeof createApprovalGateNode>>;
  execSteps(steps: Step[]): Promise<StepFinished | undefined>;
  runStage(stageId: string, record: boolean, extra?: Record<string, unknown>, force?: boolean): Promise<unknown>;
  finish(name: string): Promise<StepFinished>;
  emit(event: EventDefinition): Promise<void>;
  recordHop(label: string): void;
  reroute(event?: EventDefinition): Promise<void>;
  requireJournal(step: Step): JournalHandle;
  stageActive(stage: StageDefinition): boolean;
}

export interface StepHandler<TSpec extends Step = Step, TResult = StepFinished | undefined> {
  readonly kind: string;
  parse(raw: unknown, ctx: StepParseContext): TSpec;
  exec(step: TSpec, ctx: StepExecContext): Promise<TResult>;
  validate?: (step: TSpec) => string[];
}

export class StepRegistry {
  private readonly handlers = new Map<string, StepHandler<any, any>>();

  /** Registers a step handler. Rejects duplicate kinds at boot and returns an unregister callback. */
  register(handler: StepHandler<any, any>): () => void {
    if (this.handlers.has(handler.kind)) {
      throw new Error(`Step handler kind "${handler.kind}" is already registered`);
    }
    this.handlers.set(handler.kind, handler);
    return () => {
      if (this.handlers.get(handler.kind) === handler) {
        this.handlers.delete(handler.kind);
      }
    };
  }

  unregister(kind: string): void {
    this.handlers.delete(kind);
  }

  /** O(1) lookup of a step handler by kind. */
  get(kind: string): StepHandler<any, any> | undefined {
    return this.handlers.get(kind);
  }

  has(kind: string): boolean {
    return this.handlers.has(kind);
  }

  listKinds(): string[] {
    return [...this.handlers.keys()];
  }
}

export const defaultStepRegistry = new StepRegistry();
