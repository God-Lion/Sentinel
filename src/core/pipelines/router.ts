/**
 * Generic intent router: turns a request into a routing plan by evaluating the `routing:` section of a
 * workflow definition (named features, first-match rules, archetypes that switch stages on or off).
 * Nothing here knows what the stages are for; a definition without `routing:` has no plan and runs
 * every stage.
 */
import { compileExpression, isTrue, UnknownVariableError, type Scope } from './expr.js';
import type { WorkflowDefinition } from './workflows.js';
import type { RoutingDefinition } from './workflow_spec.js';

/** What the router decided for one request. Flags named by the definition (`requires`, `approval_flag`) are added. */
export interface RoutePlan {
  archetype: string;
  reasoning: string;
  /** Stage id -> does the plan run it. Every stage of the workflow has an entry. */
  stages: Record<string, boolean>;
  /** Does this run need the human approval gate. */
  approval: boolean;
  /** Labels of the stages the plan runs, in stage order. */
  activeAgents: string[];
  /** Labels of the stages the plan leaves out, in stage order. */
  bypassedAgents: string[];
  [flag: string]: unknown;
}

const planFeatures = new WeakMap<RoutePlan, Record<string, unknown>>();

/** Routing feature values (for example `isBackendOnly`) computed while resolving a plan. */
export function routingFeatureValues(plan: RoutePlan): Record<string, unknown> {
  return planFeatures.get(plan) ?? {};
}

function routingOf(definition: WorkflowDefinition): RoutingDefinition {
  const routing = definition.spec.routing;
  if (!routing) throw new Error(`Workflow "${definition.id}" has no "routing" section`);
  return routing;
}

/** Runs an evaluation and names the workflow and the piece of routing that failed. */
function within<T>(definition: WorkflowDefinition, what: string, run: () => T): T {
  try {
    return run();
  } catch (err: any) {
    if (err instanceof UnknownVariableError) {
      throw new Error(`Workflow "${definition.id}" routing ${what}: ${err.message}`);
    }
    throw err;
  }
}

function evaluateIn(definition: WorkflowDefinition, what: string, source: string, scope: Scope): unknown {
  return within(definition, what, () => compileExpression(source)(scope));
}

/** Evaluates the routing features in order (each may use the earlier ones) into the scope. */
function computeFeatures(definition: WorkflowDefinition, scope: Scope, upTo?: string): void {
  for (const feature of routingOf(definition).features) {
    scope[feature.name] = evaluateIn(definition, `feature "${feature.name}"`, feature.expr, scope);
    if (feature.name === upTo) return;
  }
}

/** Value of one routing feature for a request, for callers that want a single classification. */
export function evaluateRoutingFeature(definition: WorkflowDefinition, feature: string, request: unknown): unknown {
  const routing = routingOf(definition);
  if (!routing.features.some((f) => f.name === feature)) {
    throw new Error(`Workflow "${definition.id}" has no routing feature "${feature}"`);
  }
  const scope: Scope = { request, patterns: routing.patterns };
  computeFeatures(definition, scope, feature);
  return scope[feature];
}

function buildPlan(definition: WorkflowDefinition, archetypeId: string, reasoning: string, scope: Scope): RoutePlan {
  const routing = routingOf(definition);
  const archetype = routing.archetypes.get(archetypeId);
  if (!archetype) {
    throw new Error(`Workflow "${definition.id}" has no archetype "${archetypeId}" (have: ${[...routing.archetypes.keys()].join(', ')})`);
  }

  const stages: Record<string, boolean> = {};
  const activeAgents: string[] = [];
  const bypassedAgents: string[] = [];
  const flags: Record<string, boolean> = {};
  for (const stage of definition.stages.values()) {
    const rule = archetype.stages[stage.id];
    const on =
      rule === undefined
        ? false
        : typeof rule === 'boolean'
          ? rule
          : Boolean(evaluateIn(definition, `archetype "${archetypeId}" stage "${stage.id}"`, rule, scope));
    stages[stage.id] = on;
    (on ? activeAgents : bypassedAgents).push(stage.label);
    if (stage.requires) flags[stage.requires] = on;
  }

  const approval = archetype.approval ? Boolean(evaluateIn(definition, `archetype "${archetypeId}" approval`, archetype.approval, scope)) : false;
  if (routing.approvalFlag) flags[routing.approvalFlag] = approval;

  return { archetype: archetypeId, reasoning, stages, approval, activeAgents, bypassedAgents, ...flags };
}

/**
 * Picks the archetype for a request and builds its plan: an explicit override wins, otherwise the first
 * rule whose `when` holds, otherwise the default.
 */
export function resolveRoute(definition: WorkflowDefinition, request: unknown): RoutePlan {
  const routing = routingOf(definition);
  const scope: Scope = { request, patterns: routing.patterns };

  // Archetypes read the features (for example `hasVerification`), so they are known whichever way the archetype is chosen
  computeFeatures(definition, scope);
  const features = Object.fromEntries(routing.features.map((feature) => [feature.name, scope[feature.name]]));
  const finish = (plan: RoutePlan): RoutePlan => {
    planFeatures.set(plan, features);
    return plan;
  };

  const forced = routing.override ? evaluateIn(definition, 'override', routing.override, scope) : undefined;
  if (typeof forced === 'string' && forced && forced !== routing.auto) {
    const named = routing.archetypes.get(forced);
    if (!named) {
      throw new Error(`Workflow "${definition.id}" has no archetype "${forced}" (have: ${[...routing.archetypes.keys()].join(', ')})`);
    }
    return finish(buildPlan(definition, forced, named.reason ?? `Explicitly configured archetype: ${forced}`, scope));
  }

  for (const rule of routing.rules) {
    if (within(definition, `rule for "${rule.archetype}"`, () => isTrue(rule.when, scope))) {
      return finish(buildPlan(definition, rule.archetype, rule.reason, scope));
    }
  }
  return finish(buildPlan(definition, routing.default.archetype, routing.default.reason, scope));
}

// Re-export model tier routing and frontier resolution from the models subsystem
export * from '../models/router.js';
export type { ModelTier, RoutingDecision } from '../models/types.js';
