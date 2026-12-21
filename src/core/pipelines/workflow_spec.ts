/**
 * The grammar of a workflow definition (`<id>/pipeline.yaml`): what a stage, a flow step, a
 * routing rule and a result look like once parsed and checked. Nothing here runs a workflow; the neutral
 * engine (`engine.ts`) does. Everything a definition names (stages, state keys, results, archetypes)
 * must resolve, and every expression must compile, so a typo stops startup instead of a run.
 */
import { checkTree, compileExpression } from './expr.js';
import { defaultStepRegistry, type StepParseContext } from './step_registry.js';
import { ensureBuiltinStepsRegistered } from './steps/index.js';

export const STAGE_ACTIONS = [
  'implement',
  'verify',
  'quality_gate',
  'generic_verify',
  'generic_validation',
] as const;
export type StageAction = (typeof STAGE_ACTIONS)[number];

export interface StageDefinition {
  id: string;
  /** Agent definition name (a `*.md` file in the agents directory). Absent only for stages that are pure code (`quality_gate`). */
  agent?: string;
  /** Prompt template body, when the stage has a `prompt` file. */
  template?: string;
  /**
   * Name of a boolean flag the routing plan exposes for this stage (for example `requiresApproval`), so consumers of the
   * plan can ask "does this stage run?" by name. Optional: `plan.stages[id]` always answers it.
   */
  requires?: string;
  /** How the stage is listed in the routing plan's active/bypassed rosters. */
  label: string;
  /** Name of the ADK node the engine creates for the stage. */
  node: string;
  /** Built-in behaviour the engine runs in place of a plain "render the prompt, ask the agent" turn. */
  action?: StageAction;
  /** Prompt variables, rendered against the run when the stage starts. */
  vars: Record<string, unknown>;
  /** Extra inputs for the stage's node (for example `applyMutations`), rendered the same way. */
  args: Record<string, unknown>;
  /**
   * Name of a schema the host provides (`WorkflowHost.schemas`). The agent is told to reply with JSON of that shape, the
   * reply is checked (and sent back once when it fails), and `reply` in `output` is then the parsed object, not text.
   */
  schema?: string;
  /** The stage's deliverable, built from the agent's reply. Absent: the reply itself. */
  output?: unknown;
  /** The deliverable when the routing plan leaves the stage out. */
  bypass?: unknown;
  /** The deliverable when the agent fails; sees `error`. Absent: the failure propagates. */
  fallback?: unknown;
  /**
   * The deliverable when the agent answered but its reply never passed the `schema`; sees `error`. Absent: the failure
   * propagates. Unlike `fallback` it does not cover a model that failed, so an outage still stops the run.
   */
  invalid?: unknown;
  /** A document stored in the artifact store after the stage succeeds (best effort). */
  artifact?: unknown;
}

export interface EventDefinition {
  type: string;
  payload?: unknown;
}

export interface ApprovalDefinition {
  /** Node that runs the gate; absent for an inline check that reads the decision from state. */
  node?: string;
  /** What the human is called in messages (e.g. "Reviewer" or "Approver"). */
  name: string;
  /** What the gate needs before it can decide ("executive brief"). */
  label: string;
  requireBrief: boolean;
  state: { decision: string; brief?: string; status?: string; id?: string };
  approve: unknown[];
  reject: unknown[];
  unknown: 'fail' | 'pause';
  statuses: { suspended: string; approved: string; rejected: string };
  events: { suspended?: EventDefinition; approved?: EventDefinition; rejected?: EventDefinition };
  onSuspended: Step[];
  onRejected: Step[];
}

export interface SessionDefinition {
  id: string;
  user: string;
  task: string;
  scopes: string[];
  ttlMs: number;
}

export interface BranchCase {
  when: string;
  label?: string;
  steps: Step[];
}

export type Step = { when?: string } & (
  | { kind: 'stage'; stage: string; record: boolean; into?: string }
  | { kind: 'parallel'; stages: string[]; record: boolean }
  | { kind: 'let'; values: Record<string, unknown> }
  | { kind: 'set'; values: Record<string, unknown> }
  | { kind: 'if'; cond: string; then: Step[]; otherwise: Step[] }
  | { kind: 'branch'; cases: BranchCase[]; defaultSteps: Step[] }
  | { kind: 'finish'; result: string }
  | { kind: 'approval'; approval: ApprovalDefinition }
  | { kind: 'guard'; session?: SessionDefinition; onError: Step[]; steps: Step[] }
  | { kind: 'repeat'; max: string; until?: string; carry: Record<string, string>; as?: string; steps: Step[] }
  | { kind: 'verify'; stage: string; blocked: string; commands: string; subDirectory?: string }
  | { kind: 'track_changes'; from?: string }
  | { kind: 'rollback'; states: { rolledBack: string; failed: string }; codeAgentNote?: string }
  | { kind: 'discard_changes'; event?: EventDefinition }
  | { kind: 'sla'; persona: string; metrics: Record<string, string> }
  | { kind: 'call'; op: string; args: Record<string, unknown>; into?: string; forEach?: string }
  | { kind: 'reroute'; event?: EventDefinition }
  | { kind: 'media' | 'mcp' | `ext:${string}`; [key: string]: unknown }
);

export interface ArchetypeDefinition {
  id: string;
  /** Why the router picked it when the caller named it explicitly. */
  reason?: string;
  /** Stage id -> `true` or an expression (over the routing features) deciding whether the stage runs. */
  stages: Record<string, boolean | string>;
  /** Expression: does this archetype need the human approval gate? */
  approval?: string;
}

/**
 * A condition under which the plan grows. Escalations only ever add: a stage is switched on or the approval gate is
 * required, never the reverse, so whatever judgment feeds them (an agent's triage, an executive's verdict, repeated
 * failures) can make a run more careful but cannot make it less so.
 */
export interface EscalationDefinition {
  /** Expression over the run's scope, evaluated each time a `reroute` step runs until it holds once. */
  when: string;
  /** Stages the plan switches on. */
  stages: string[];
  /** Require the approval gate. */
  approval: boolean;
  /** Why, as a template; it is shown with the plan and to the human who is asked to approve. */
  reason: unknown;
}

export interface RoutingDefinition {
  event?: EventDefinition;
  /** Expression naming an archetype the caller forces; `auto` (or nothing) means classify. */
  override?: string;
  auto: string;
  patterns: Record<string, string>;
  /** Named expressions, evaluated in order; later ones may use earlier ones. */
  features: Array<{ name: string; expr: string }>;
  /** First matching rule wins. */
  rules: Array<{ archetype: string; when: string; reason: string }>;
  default: { archetype: string; reason: string };
  archetypes: Map<string, ArchetypeDefinition>;
  /** Name of the boolean flag the plan exposes for "this run needs the approval gate" (for example `requiresApproval`). */
  approvalFlag?: string;
  /** What a `reroute` step may add to the plan once the run has learned something. */
  escalations: EscalationDefinition[];
}

export interface ResultDefinition {
  /** Archive an audit record with the run's tokens and duration when the run ends with this result. */
  audit: boolean;
  value: unknown;
}

export interface AuditDefinition {
  tenant: string;
  workflow: string;
  actor: string;
  /** Template for the audit run id when the host context provides none. */
  runId?: string;
}

export interface WorkflowSpec {
  description?: string;
  /** Request field that identifies a run (for example `initiativeId`). */
  requestId?: string;
  /** Expression for the folder the run is bound to, when the request names one. */
  workspaceRoot?: string;
  journal: boolean;
  audit?: AuditDefinition;
  maxRemediationIterations: number;
  /** Maximum number of stage/branch/reroute/repeat hops allowed in a single run (0 = unlimited). */
  maxHops?: number;
  /** State key templates, by name. */
  state: Record<string, string>;
  routing?: RoutingDefinition;
  flow?: Step[];
  results: Map<string, ResultDefinition>;
}

// ============================================================================
// Parsing helpers
// ============================================================================

type Raw = Record<string, any>;
type Fail = (message: string) => never;

const isMap = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const STAGE_ID = /^[a-z][a-z0-9_]*$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const RESERVED = new Set([
  'request', 'plan', 'stages', 'run', 'loop', 'remediation', 'patterns', 'item', 'reply', 'error', 'vars', 'args',
  'output', 'keys', 'state', 'changes', 'rollback', 'discarded', 'added',
]);

const TOP_LEVEL_KEYS = new Set([
  'version', 'description', 'request', 'workspace', 'journal', 'audit', 'remediation', 'max_hops', 'state', 'stages', 'routing', 'flow', 'results',
]);
const STAGE_KEYS = new Set(['agent', 'prompt', 'requires', 'label', 'node', 'action', 'vars', 'args', 'schema', 'output', 'bypass', 'fallback', 'invalid', 'artifact']);

function expression(raw: unknown, where: string, fail: Fail): string {
  if (typeof raw !== 'string' || !raw.trim()) fail(`${where} must be a non-empty expression`);
  try {
    compileExpression(raw as string);
  } catch (err: any) {
    fail(`${where}: ${err.message}`);
  }
  return raw as string;
}

function tree(raw: unknown, where: string, fail: Fail): unknown {
  try {
    checkTree(raw);
  } catch (err: any) {
    fail(`${where}: ${err.message}`);
  }
  return raw;
}

function mapOf(raw: unknown, where: string, fail: Fail): Raw {
  if (raw === undefined) return {};
  if (!isMap(raw)) fail(`${where} must be a mapping`);
  return raw as Raw;
}

function onlyKeys(raw: Raw, allowed: string[], where: string, fail: Fail): void {
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) fail(`${where} has unknown key "${key}"`);
}

function event(raw: unknown, where: string, fail: Fail): EventDefinition | undefined {
  if (raw === undefined) return undefined;
  const m = mapOf(raw, where, fail);
  onlyKeys(m, ['type', 'payload'], where, fail);
  if (typeof m.type !== 'string' || !m.type) fail(`${where} needs a "type"`);
  return { type: m.type, payload: m.payload === undefined ? undefined : tree(m.payload, `${where}.payload`, fail) };
}

// ============================================================================
// Steps
// ============================================================================

interface FlowContext {
  stageIds: Set<string>;
  stateNames: Set<string>;
  resultNames: Set<string>;
  fail: Fail;
}

const STEP_KINDS = [
  'stage', 'parallel', 'let', 'set', 'if', 'branch', 'finish', 'approval', 'guard', 'repeat', 'verify', 'track_changes', 'rollback',
  'discard_changes', 'sla', 'call', 'reroute',
] as const;

function parseBranchStep(raw: unknown, where: string, cx: FlowContext): { cases: BranchCase[]; defaultSteps: Step[] } {
  const { fail } = cx;
  const b = mapOf(raw, where, fail);
  onlyKeys(b, ['cases', 'default'], where, fail);
  if (!Array.isArray(b.cases) || b.cases.length === 0) fail(`${where}.cases must be a non-empty list`);
  const cases: BranchCase[] = b.cases.map((entry: unknown, i: number) => {
    const cWhere = `${where}.cases[${i}]`;
    const c = mapOf(entry, cWhere, fail);
    onlyKeys(c, ['when', 'label', 'steps'], cWhere, fail);
    if (c.label !== undefined && (typeof c.label !== 'string' || !c.label.trim())) fail(`${cWhere}.label must be a non-empty string`);
    return {
      when: expression(c.when, `${cWhere}.when`, fail),
      ...(c.label !== undefined ? { label: c.label } : {}),
      steps: parseSteps(c.steps, `${cWhere}.steps`, cx),
    };
  });
  return { cases, defaultSteps: parseSteps(b.default, `${where}.default`, cx) };
}

function parseSteps(raw: unknown, where: string, cx: FlowContext): Step[] {
  const { fail } = cx;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail(`${where} must be a list of steps`);
  return (raw as unknown[]).map((entry, i) => parseStep(entry, `${where}[${i}]`, cx));
}

function stageRef(raw: unknown, where: string, cx: FlowContext): string {
  if (typeof raw !== 'string' || !cx.stageIds.has(raw)) {
    cx.fail(`${where} names stage "${String(raw)}", which is not defined (stages: ${[...cx.stageIds].join(', ')})`);
  }
  return raw as string;
}

function stateRef(raw: unknown, where: string, cx: FlowContext): string {
  if (typeof raw !== 'string') {
    cx.fail(`${where} names state key "${String(raw)}", which must be a string`);
  }
  const str = raw as string;
  if (!cx.stateNames.has(str)) {
    if (str.includes(':') || str.includes('{{')) {
      cx.stateNames.add(str);
      return str;
    }
    cx.fail(`${where} names state key "${String(raw)}", which is not defined under "state" (have: ${[...cx.stateNames].join(', ')})`);
  }
  return str;
}

function isUsableName(raw: unknown): boolean {
  return typeof raw === 'string' && NAME.test(raw) && !RESERVED.has(raw);
}

function parseStep(raw: unknown, where: string, cx: FlowContext): Step {
  ensureBuiltinStepsRegistered();
  const { fail } = cx;
  if (!isMap(raw)) fail(`${where} must be a mapping`);
  const step = raw as Raw;
  const registeredKinds = defaultStepRegistry.listKinds();
  const kinds = registeredKinds.filter((k) => k in step);
  if (kinds.length !== 1) {
    fail(`${where} must have exactly one of: ${registeredKinds.join(', ')} (found: ${kinds.join(', ') || 'none'})`);
  }
  const kind = kinds[0];
  const handler = defaultStepRegistry.get(kind);
  if (!handler) return fail(`${where} has unregistered step kind "${kind}"`);

  const when = step.when === undefined ? undefined : expression(step.when, `${where}.when`, fail);
  const base = { when };
  const parseCtx: StepParseContext = {
    where,
    step,
    base,
    stageIds: cx.stageIds,
    stateNames: cx.stateNames,
    resultNames: cx.resultNames,
    fail,
    allow: (...keys: string[]) => onlyKeys(step, [kind, 'when', ...keys], where, fail),
    expression: (v, w) => expression(v, w, fail),
    tree: (v, w) => tree(v, w, fail),
    mapOf: (v, w) => mapOf(v, w, fail),
    onlyKeys: (r, allowed, w) => onlyKeys(r, allowed, w, fail),
    event: (v, w) => event(v, w, fail),
    stageRef: (v, w) => stageRef(v, w, cx),
    stateRef: (v, w) => stateRef(v, w, cx),
    parseSteps: (v, w) => parseSteps(v, w, cx),
    parseBranchStep: (v, w) => parseBranchStep(v, w, cx),
    parseApproval: (v, w) => parseApproval(v, w, cx),
    isUsableName,
  };

  const parsed = handler.parse(step, parseCtx);
  if (handler.validate) {
    const errs = handler.validate(parsed);
    if (errs.length > 0) fail(`${where}: ${errs.join('; ')}`);
  }
  return parsed;
}

function parseApproval(raw: unknown, where: string, cx: FlowContext): ApprovalDefinition {
  const { fail } = cx;
  const a = mapOf(raw, where, fail);
  onlyKeys(a, ['node', 'name', 'label', 'require_brief', 'state', 'approve', 'reject', 'unknown', 'statuses', 'events', 'on_suspended', 'on_rejected'], where, fail);
  const state = mapOf(a.state, `${where}.state`, fail);
  onlyKeys(state, ['decision', 'brief', 'status', 'id'], `${where}.state`, fail);
  const refs: ApprovalDefinition['state'] = { decision: stateRef(state.decision, `${where}.state.decision`, cx) };
  for (const key of ['brief', 'status', 'id'] as const) if (state[key] !== undefined) refs[key] = stateRef(state[key], `${where}.state.${key}`, cx);
  if (a.unknown !== undefined && a.unknown !== 'fail' && a.unknown !== 'pause') fail(`${where}.unknown must be "fail" or "pause"`);
  const statuses = mapOf(a.statuses, `${where}.statuses`, fail);
  onlyKeys(statuses, ['suspended', 'approved', 'rejected'], `${where}.statuses`, fail);
  const events = mapOf(a.events, `${where}.events`, fail);
  onlyKeys(events, ['suspended', 'approved', 'rejected'], `${where}.events`, fail);
  if (a.node !== undefined && (typeof a.node !== 'string' || !a.node)) fail(`${where}.node must be a node name`);
  return {
    node: a.node,
    name: a.name ?? 'approval',
    label: a.label ?? 'brief',
    requireBrief: a.require_brief ?? Boolean(refs.brief),
    state: refs,
    approve: a.approve ?? ['APPROVED'],
    reject: a.reject ?? ['REJECTED'],
    unknown: a.unknown ?? 'fail',
    statuses: {
      suspended: statuses.suspended ?? 'SUSPENDED',
      approved: statuses.approved ?? 'APPROVED',
      rejected: statuses.rejected ?? 'REJECTED',
    },
    events: {
      suspended: event(events.suspended, `${where}.events.suspended`, fail),
      approved: event(events.approved, `${where}.events.approved`, fail),
      rejected: event(events.rejected, `${where}.events.rejected`, fail),
    },
    onSuspended: parseSteps(a.on_suspended, `${where}.on_suspended`, cx),
    onRejected: parseSteps(a.on_rejected, `${where}.on_rejected`, cx),
  };
}

// ============================================================================
// Routing
// ============================================================================

function parseRoutingPatterns(raw: unknown, fail: Fail): Record<string, string> {
  const patterns = mapOf(raw, 'routing.patterns', fail);
  for (const [name, source] of Object.entries(patterns)) {
    if (typeof source !== 'string') fail(`routing.patterns.${name} must be a regular expression string`);
    try {
      new RegExp(source, 'i');
    } catch (err: any) {
      fail(`routing.patterns.${name} is not a valid regular expression: ${err.message}`);
    }
  }
  return patterns as Record<string, string>;
}

function parseRoutingFeatures(raw: unknown, fail: Fail): RoutingDefinition['features'] {
  const features: RoutingDefinition['features'] = [];
  for (const [name, expr] of Object.entries(mapOf(raw, 'routing.features', fail))) {
    if (!NAME.test(name) || RESERVED.has(name)) fail(`routing.features name "${name}" is not allowed`);
    features.push({ name, expr: expression(expr, `routing.features.${name}`, fail) });
  }
  return features;
}

function parseRoutingArchetypes(raw: unknown, stageIds: Set<string>, fail: Fail): Map<string, ArchetypeDefinition> {
  const archetypes = new Map<string, ArchetypeDefinition>();
  const archetypesRaw = mapOf(raw, 'routing.archetypes', fail);
  if (Object.keys(archetypesRaw).length === 0) fail('routing.archetypes must define at least one archetype');
  for (const [id, a] of Object.entries<any>(archetypesRaw)) {
    const m = mapOf(a, `routing.archetypes.${id}`, fail);
    onlyKeys(m, ['reason', 'stages', 'approval'], `routing.archetypes.${id}`, fail);
    const stages: Record<string, boolean | string> = {};
    for (const [stageId, on] of Object.entries(mapOf(m.stages, `routing.archetypes.${id}.stages`, fail))) {
      if (!stageIds.has(stageId)) fail(`routing.archetypes.${id}.stages names stage "${stageId}", which is not defined`);
      stages[stageId] = typeof on === 'boolean' ? on : expression(on, `routing.archetypes.${id}.stages.${stageId}`, fail);
    }
    archetypes.set(id, {
      id,
      reason: m.reason,
      stages,
      approval: m.approval === undefined ? undefined : typeof m.approval === 'boolean' ? String(m.approval) : expression(m.approval, `routing.archetypes.${id}.approval`, fail),
    });
  }
  return archetypes;
}

function parseRoutingRules(raw: unknown, known: (id: unknown, where: string) => string, fail: Fail): RoutingDefinition['rules'] {
  if (raw !== undefined && !Array.isArray(raw)) fail('routing.rules must be a list');
  return ((raw ?? []) as unknown[]).map((rule, i) => {
    const m = mapOf(rule, `routing.rules[${i}]`, fail);
    onlyKeys(m, ['archetype', 'when', 'reason'], `routing.rules[${i}]`, fail);
    if (typeof m.reason !== 'string') fail(`routing.rules[${i}] needs a "reason"`);
    return { archetype: known(m.archetype, `routing.rules[${i}]`), when: expression(m.when, `routing.rules[${i}].when`, fail), reason: m.reason };
  });
}

function parseRoutingEscalations(raw: unknown, stageIds: Set<string>, fail: Fail): EscalationDefinition[] {
  if (raw !== undefined && !Array.isArray(raw)) fail('routing.escalations must be a list');
  return ((raw ?? []) as unknown[]).map((entry, i) => {
    const where = `routing.escalations[${i}]`;
    const m = mapOf(entry, where, fail);
    onlyKeys(m, ['when', 'stages', 'approval', 'reason'], where, fail);
    if (m.reason === undefined) fail(`${where} needs a "reason"`);
    if (m.stages !== undefined && (!Array.isArray(m.stages) || m.stages.some((id: unknown) => typeof id !== 'string' || !stageIds.has(id)))) {
      fail(`${where}.stages must list defined stage ids (stages: ${[...stageIds].join(', ')})`);
    }
    if (m.approval !== undefined && typeof m.approval !== 'boolean') fail(`${where}.approval must be true or false`);
    if ((m.stages?.length ?? 0) === 0 && m.approval !== true) fail(`${where} must switch on at least one stage or set approval: true`);
    return {
      when: expression(m.when, `${where}.when`, fail),
      stages: m.stages ?? [],
      approval: m.approval === true,
      reason: tree(m.reason, `${where}.reason`, fail),
    };
  });
}

function parseRouting(raw: unknown, stageIds: Set<string>, fail: Fail): RoutingDefinition {
  const r = mapOf(raw, 'routing', fail);
  onlyKeys(r, ['event', 'override', 'auto', 'patterns', 'features', 'rules', 'default', 'archetypes', 'approval_flag', 'escalations'], 'routing', fail);
  if (r.approval_flag !== undefined && (typeof r.approval_flag !== 'string' || !NAME.test(r.approval_flag))) fail('routing.approval_flag must be a flag name');

  const patterns = parseRoutingPatterns(r.patterns, fail);
  const features = parseRoutingFeatures(r.features, fail);
  const archetypes = parseRoutingArchetypes(r.archetypes, stageIds, fail);
  const known = (id: unknown, where: string): string => {
    if (typeof id !== 'string' || !archetypes.has(id)) fail(`${where} names archetype "${String(id)}", which is not defined under routing.archetypes`);
    return id as string;
  };
  const rules = parseRoutingRules(r.rules, known, fail);
  const def = mapOf(r.default, 'routing.default', fail);
  onlyKeys(def, ['archetype', 'reason'], 'routing.default', fail);
  if (typeof def.reason !== 'string') fail('routing.default needs a "reason"');
  const escalations = parseRoutingEscalations(r.escalations, stageIds, fail);

  return {
    event: event(r.event, 'routing.event', fail),
    override: r.override === undefined ? undefined : expression(r.override, 'routing.override', fail),
    auto: r.auto ?? 'AUTO',
    patterns,
    features,
    rules,
    default: { archetype: known(def.archetype, 'routing.default'), reason: def.reason },
    archetypes,
    approvalFlag: r.approval_flag,
    escalations,
  };
}

// ============================================================================
// Whole definition
// ============================================================================

function parseAuditSpec(raw: unknown, fail: Fail): AuditDefinition | undefined {
  if (raw === undefined) return undefined;
  const a = mapOf(raw, 'audit', fail);
  onlyKeys(a, ['tenant', 'workflow', 'actor', 'run_id'], 'audit', fail);
  for (const key of ['tenant', 'workflow', 'actor']) if (typeof a[key] !== 'string' || !a[key]) fail(`audit needs "${key}"`);
  return { tenant: a.tenant, workflow: a.workflow, actor: a.actor, runId: a.run_id === undefined ? undefined : (tree(a.run_id, 'audit.run_id', fail) as string) };
}

function parseStateSpec(raw: unknown, fail: Fail): Record<string, string> {
  const state: Record<string, string> = {};
  for (const [name, template] of Object.entries(mapOf(raw, 'state', fail))) {
    if (!NAME.test(name)) fail(`state name "${name}" is not allowed`);
    if (typeof template !== 'string') fail(`state.${name} must be a key template string`);
    tree(template, `state.${name}`, fail);
    state[name] = template as string;
  }
  return state;
}

function parseResultsSpec(raw: unknown, fail: Fail): Map<string, ResultDefinition> {
  const results = new Map<string, ResultDefinition>();
  for (const [name, def] of Object.entries<any>(mapOf(raw, 'results', fail))) {
    if (!NAME.test(name)) fail(`result name "${name}" is not allowed`);
    const m = mapOf(def, `results.${name}`, fail);
    onlyKeys(m, ['audit', 'value'], `results.${name}`, fail);
    if (m.audit !== undefined && typeof m.audit !== 'boolean') fail(`results.${name}.audit must be true or false`);
    if (m.value === undefined) fail(`results.${name} needs a "value"`);
    results.set(name, { audit: m.audit === true, value: tree(m.value, `results.${name}.value`, fail) });
  }
  return results;
}

function fillImplicitStateTemplates(state: Record<string, string>, stateNames: Set<string>): void {
  for (const name of stateNames) {
    if (!(name in state)) {
      state[name] = name.includes(':') || name.includes('{{') ? name : `temp:${name}`;
    }
  }
}

/** Parses everything in a definition except the stages, which the loader binds to agents and prompts. */
export function parseWorkflowSpec(doc: Raw, stageIds: Set<string>, maxRemediationIterations: number, fail: Fail): WorkflowSpec {
  const request = mapOf(doc.request, 'request', fail);
  onlyKeys(request, ['id'], 'request', fail);
  const workspace = mapOf(doc.workspace, 'workspace', fail);
  onlyKeys(workspace, ['root'], 'workspace', fail);
  if (doc.journal !== undefined && typeof doc.journal !== 'boolean') fail('"journal" must be true or false');
  let maxHops: number | undefined;
  if (doc.max_hops !== undefined) {
    if (!Number.isInteger(doc.max_hops) || doc.max_hops < 0) fail('"max_hops" must be a non-negative integer');
    maxHops = doc.max_hops;
  }

  const audit = parseAuditSpec(doc.audit, fail);
  const state = parseStateSpec(doc.state, fail);
  const results = parseResultsSpec(doc.results, fail);
  const routing = doc.routing === undefined ? undefined : parseRouting(doc.routing, stageIds, fail);

  const stateNames = new Set(Object.keys(state));
  const flow =
    doc.flow === undefined
      ? undefined
      : parseSteps(doc.flow, 'flow', { stageIds, stateNames, resultNames: new Set(results.keys()), fail });
  fillImplicitStateTemplates(state, stateNames);

  if (audit === undefined && [...results.values()].some((r) => r.audit)) fail('a result asks for an audit record but the definition has no "audit" section');
  if (workspace.root !== undefined) expression(workspace.root, 'workspace.root', fail);

  return {
    description: doc.description,
    requestId: request.id,
    workspaceRoot: workspace.root,
    journal: doc.journal === true,
    audit,
    maxRemediationIterations,
    ...(maxHops !== undefined ? { maxHops } : {}),
    state,
    routing,
    flow,
    results,
  };
}

/** Parses the per-stage keys the engine needs. `agent` and `prompt` are bound by the loader. */
export function parseStageSpec(id: string, raw: Raw, fail: Fail): Omit<StageDefinition, 'agent' | 'template'> {
  if (!STAGE_ID.test(id)) fail(`stage id "${id}" must be lower snake_case`);
  if (!isMap(raw)) fail(`stage "${id}" must be a mapping`);
  for (const key of Object.keys(raw)) if (!STAGE_KEYS.has(key)) fail(`stage "${id}" has unknown key "${key}"`);

  if (raw.action !== undefined && !(STAGE_ACTIONS as readonly string[]).includes(raw.action)) {
    fail(`stage "${id}" has unknown action "${raw.action}" (have: ${STAGE_ACTIONS.join(', ')})`);
  }
  for (const key of ['label', 'node', 'requires', 'schema'] as const) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !raw[key])) fail(`stage "${id}" has an invalid "${key}"`);
  }
  const vars = mapOf(raw.vars, `stage "${id}" vars`, fail);
  const args = mapOf(raw.args, `stage "${id}" args`, fail);
  for (const [key, section] of [['vars', vars], ['args', args], ['output', raw.output], ['bypass', raw.bypass], ['fallback', raw.fallback], ['invalid', raw.invalid], ['artifact', raw.artifact]] as const) {
    tree(section, `stage "${id}" ${key}`, fail);
  }

  const pascal = id.split('_').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return {
    id,
    requires: raw.requires,
    label: raw.label ?? pascal,
    node: raw.node ?? `${pascal}Node`,
    action: raw.action,
    schema: raw.schema,
    vars,
    args,
    output: raw.output,
    bypass: raw.bypass,
    fallback: raw.fallback,
    invalid: raw.invalid,
    artifact: raw.artifact,
  };
}

export { TOP_LEVEL_KEYS };
