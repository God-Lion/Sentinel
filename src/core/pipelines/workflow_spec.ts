/**
 * The grammar of a workflow definition (`<id>/pipeline.yaml`): what a stage, a flow step, a
 * routing rule and a result look like once parsed and checked. Nothing here runs a workflow; the neutral
 * engine (`engine.ts`) does. Everything a definition names (stages, state keys, results, archetypes)
 * must resolve, and every expression must compile, so a typo stops startup instead of a run.
 */
import { checkTree, compileExpression } from './expr.js';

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

function parseStep(raw: unknown, where: string, cx: FlowContext): Step {
  const { fail } = cx;
  if (!isMap(raw)) fail(`${where} must be a mapping`);
  const step = raw as Raw;
  const kinds = STEP_KINDS.filter((k) => k in step);
  if (kinds.length !== 1) fail(`${where} must have exactly one of: ${STEP_KINDS.join(', ')} (found: ${kinds.join(', ') || 'none'})`);
  const kind = kinds[0];
  const when = step.when === undefined ? undefined : expression(step.when, `${where}.when`, fail);
  const base = { when };
  const allow = (...keys: string[]) => onlyKeys(step, [kind, 'when', ...keys], where, fail);

  switch (kind) {
    case 'stage': {
      allow('record', 'into');
      if (step.into !== undefined && (typeof step.into !== 'string' || !NAME.test(step.into) || RESERVED.has(step.into))) fail(`${where}.into is not a usable name`);
      return { ...base, kind, stage: stageRef(step.stage, where, cx), record: step.record !== false, into: step.into };
    }
    case 'parallel': {
      allow('record');
      if (!Array.isArray(step.parallel) || step.parallel.length === 0) fail(`${where}.parallel must be a non-empty list of stage ids`);
      return { ...base, kind, stages: step.parallel.map((s: unknown) => stageRef(s, `${where}.parallel`, cx)), record: step.record !== false };
    }
    case 'let': {
      allow();
      const values = mapOf(step.let, `${where}.let`, fail);
      for (const name of Object.keys(values)) {
        if (!NAME.test(name) || RESERVED.has(name)) fail(`${where}.let name "${name}" is not allowed`);
        tree(values[name], `${where}.let.${name}`, fail);
      }
      return { ...base, kind, values };
    }
    case 'set': {
      allow();
      const values = mapOf(step.set, `${where}.set`, fail);
      for (const name of Object.keys(values)) {
        stateRef(name, `${where}.set`, cx);
        tree(values[name], `${where}.set.${name}`, fail);
      }
      return { ...base, kind, values };
    }
    case 'if': {
      allow('then', 'else');
      return {
        ...base,
        kind,
        cond: expression(step.if, `${where}.if`, fail),
        then: parseSteps(step.then, `${where}.then`, cx),
        otherwise: parseSteps(step.else, `${where}.else`, cx),
      };
    }
    case 'branch': {
      allow();
      return { ...base, kind, ...parseBranchStep(step.branch, `${where}.branch`, cx) };
    }
    case 'finish': {
      allow();
      if (typeof step.finish !== 'string' || !cx.resultNames.has(step.finish)) {
        fail(`${where}.finish names result "${String(step.finish)}", which is not defined under "results" (have: ${[...cx.resultNames].join(', ')})`);
      }
      return { ...base, kind, result: step.finish };
    }
    case 'approval': {
      allow();
      return { ...base, kind, approval: parseApproval(step.approval, `${where}.approval`, cx) };
    }
    case 'guard': {
      allow();
      const g = mapOf(step.guard, `${where}.guard`, fail);
      onlyKeys(g, ['session', 'on_error', 'steps'], `${where}.guard`, fail);
      let session: SessionDefinition | undefined;
      if (g.session !== undefined) {
        const s = mapOf(g.session, `${where}.guard.session`, fail);
        onlyKeys(s, ['id', 'user', 'task', 'scopes', 'ttl_ms'], `${where}.guard.session`, fail);
        for (const key of ['id', 'user', 'task']) if (typeof s[key] !== 'string') fail(`${where}.guard.session needs "${key}"`);
        if (!Array.isArray(s.scopes) || s.scopes.some((x: unknown) => typeof x !== 'string')) fail(`${where}.guard.session.scopes must be a list of strings`);
        if (!Number.isInteger(s.ttl_ms) || s.ttl_ms < 1) fail(`${where}.guard.session.ttl_ms must be a positive integer`);
        for (const key of ['id', 'user', 'task']) tree(s[key], `${where}.guard.session.${key}`, fail);
        session = { id: s.id, user: s.user, task: s.task, scopes: s.scopes, ttlMs: s.ttl_ms };
      }
      return { ...base, kind, session, onError: parseSteps(g.on_error, `${where}.guard.on_error`, cx), steps: parseSteps(g.steps, `${where}.guard.steps`, cx) };
    }
    case 'repeat': {
      allow();
      const r = mapOf(step.repeat, `${where}.repeat`, fail);
      onlyKeys(r, ['max', 'until', 'carry', 'as', 'steps'], `${where}.repeat`, fail);
      const carry: Record<string, string> = {};
      for (const [name, expr] of Object.entries(mapOf(r.carry, `${where}.repeat.carry`, fail))) {
        carry[name] = expression(expr, `${where}.repeat.carry.${name}`, fail);
      }
      if (r.as !== undefined && (typeof r.as !== 'string' || !NAME.test(r.as) || RESERVED.has(r.as))) fail(`${where}.repeat.as is not a usable name`);
      return {
        ...base,
        kind,
        max: expression(r.max, `${where}.repeat.max`, fail),
        until: r.until === undefined ? undefined : expression(r.until, `${where}.repeat.until`, fail),
        carry,
        as: r.as,
        steps: parseSteps(r.steps, `${where}.repeat.steps`, cx),
      };
    }
    case 'verify': {
      allow();
      const v = mapOf(step.verify, `${where}.verify`, fail);
      onlyKeys(v, ['stage', 'blocked', 'commands', 'sub_directory'], `${where}.verify`, fail);
      return {
        ...base,
        kind,
        stage: stageRef(v.stage, `${where}.verify`, cx),
        blocked: expression(v.blocked, `${where}.verify.blocked`, fail),
        commands: expression(v.commands, `${where}.verify.commands`, fail),
        subDirectory: v.sub_directory === undefined ? undefined : expression(v.sub_directory, `${where}.verify.sub_directory`, fail),
      };
    }
    case 'track_changes': {
      allow();
      const t = mapOf(step.track_changes ?? {}, `${where}.track_changes`, fail);
      onlyKeys(t, ['from'], `${where}.track_changes`, fail);
      return { ...base, kind, from: t.from === undefined ? undefined : expression(t.from, `${where}.track_changes.from`, fail) };
    }
    case 'rollback': {
      allow();
      const r = mapOf(step.rollback ?? {}, `${where}.rollback`, fail);
      onlyKeys(r, ['states', 'code_agent_note_when'], `${where}.rollback`, fail);
      const states = mapOf(r.states, `${where}.rollback.states`, fail);
      onlyKeys(states, ['rolled_back', 'failed'], `${where}.rollback.states`, fail);
      return {
        ...base,
        kind,
        states: { rolledBack: states.rolled_back ?? 'ROLLED_BACK', failed: states.failed ?? 'FAILED' },
        codeAgentNote: r.code_agent_note_when === undefined ? undefined : expression(r.code_agent_note_when, `${where}.rollback.code_agent_note_when`, fail),
      };
    }
    case 'discard_changes': {
      allow();
      const d = mapOf(step.discard_changes ?? {}, `${where}.discard_changes`, fail);
      onlyKeys(d, ['event'], `${where}.discard_changes`, fail);
      return { ...base, kind, event: event(d.event, `${where}.discard_changes.event`, fail) };
    }
    case 'sla': {
      allow();
      const s = mapOf(step.sla, `${where}.sla`, fail);
      onlyKeys(s, ['persona', 'metrics'], `${where}.sla`, fail);
      if (typeof s.persona !== 'string' || !s.persona) fail(`${where}.sla needs a "persona"`);
      const metrics: Record<string, string> = {};
      for (const [name, expr] of Object.entries(mapOf(s.metrics, `${where}.sla.metrics`, fail))) {
        metrics[name] = expression(expr, `${where}.sla.metrics.${name}`, fail);
      }
      return { ...base, kind, persona: s.persona, metrics };
    }
    case 'reroute': {
      allow();
      const r = mapOf(step.reroute ?? {}, `${where}.reroute`, fail);
      onlyKeys(r, ['event'], `${where}.reroute`, fail);
      return { ...base, kind, event: event(r.event, `${where}.reroute.event`, fail) };
    }
    case 'call': {
      allow('with', 'into', 'for_each');
      if (typeof step.call !== 'string' || !step.call) fail(`${where}.call must name an operation`);
      const args = mapOf(step.with, `${where}.with`, fail);
      tree(args, `${where}.with`, fail);
      if (step.into !== undefined && (typeof step.into !== 'string' || !NAME.test(step.into) || RESERVED.has(step.into))) fail(`${where}.into is not a usable name`);
      return {
        ...base,
        kind,
        op: step.call,
        args,
        into: step.into,
        forEach: step.for_each === undefined ? undefined : expression(step.for_each, `${where}.for_each`, fail),
      };
    }
  }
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

function parseRouting(raw: unknown, stageIds: Set<string>, fail: Fail): RoutingDefinition {
  const r = mapOf(raw, 'routing', fail);
  onlyKeys(r, ['event', 'override', 'auto', 'patterns', 'features', 'rules', 'default', 'archetypes', 'approval_flag', 'escalations'], 'routing', fail);
  if (r.approval_flag !== undefined && (typeof r.approval_flag !== 'string' || !NAME.test(r.approval_flag))) fail('routing.approval_flag must be a flag name');

  const patterns = mapOf(r.patterns, 'routing.patterns', fail);
  for (const [name, source] of Object.entries(patterns)) {
    if (typeof source !== 'string') fail(`routing.patterns.${name} must be a regular expression string`);
    try {
      new RegExp(source, 'i');
    } catch (err: any) {
      fail(`routing.patterns.${name} is not a valid regular expression: ${err.message}`);
    }
  }

  const features: RoutingDefinition['features'] = [];
  for (const [name, expr] of Object.entries(mapOf(r.features, 'routing.features', fail))) {
    if (!NAME.test(name) || RESERVED.has(name)) fail(`routing.features name "${name}" is not allowed`);
    features.push({ name, expr: expression(expr, `routing.features.${name}`, fail) });
  }

  const archetypes = new Map<string, ArchetypeDefinition>();
  const archetypesRaw = mapOf(r.archetypes, 'routing.archetypes', fail);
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
      // like a stage, the gate may be a plain true/false as well as an expression
      approval: m.approval === undefined ? undefined : typeof m.approval === 'boolean' ? String(m.approval) : expression(m.approval, `routing.archetypes.${id}.approval`, fail),
    });
  }
  const known = (id: unknown, where: string): string => {
    if (typeof id !== 'string' || !archetypes.has(id)) fail(`${where} names archetype "${String(id)}", which is not defined under routing.archetypes`);
    return id as string;
  };

  const rules: RoutingDefinition['rules'] = [];
  if (r.rules !== undefined && !Array.isArray(r.rules)) fail('routing.rules must be a list');
  ((r.rules ?? []) as unknown[]).forEach((rule, i) => {
    const m = mapOf(rule, `routing.rules[${i}]`, fail);
    onlyKeys(m, ['archetype', 'when', 'reason'], `routing.rules[${i}]`, fail);
    if (typeof m.reason !== 'string') fail(`routing.rules[${i}] needs a "reason"`);
    rules.push({ archetype: known(m.archetype, `routing.rules[${i}]`), when: expression(m.when, `routing.rules[${i}].when`, fail), reason: m.reason });
  });

  const def = mapOf(r.default, 'routing.default', fail);
  onlyKeys(def, ['archetype', 'reason'], 'routing.default', fail);
  if (typeof def.reason !== 'string') fail('routing.default needs a "reason"');

  const escalations: EscalationDefinition[] = [];
  if (r.escalations !== undefined && !Array.isArray(r.escalations)) fail('routing.escalations must be a list');
  ((r.escalations ?? []) as unknown[]).forEach((entry, i) => {
    const where = `routing.escalations[${i}]`;
    const m = mapOf(entry, where, fail);
    onlyKeys(m, ['when', 'stages', 'approval', 'reason'], where, fail);
    if (m.reason === undefined) fail(`${where} needs a "reason"`);
    if (m.stages !== undefined && (!Array.isArray(m.stages) || m.stages.some((id: unknown) => typeof id !== 'string' || !stageIds.has(id)))) {
      fail(`${where}.stages must list defined stage ids (stages: ${[...stageIds].join(', ')})`);
    }
    if (m.approval !== undefined && typeof m.approval !== 'boolean') fail(`${where}.approval must be true or false`);
    if ((m.stages?.length ?? 0) === 0 && m.approval !== true) fail(`${where} must switch on at least one stage or set approval: true`);
    escalations.push({
      when: expression(m.when, `${where}.when`, fail),
      stages: m.stages ?? [],
      approval: m.approval === true,
      reason: tree(m.reason, `${where}.reason`, fail),
    });
  });

  return {
    event: event(r.event, 'routing.event', fail),
    override: r.override === undefined ? undefined : expression(r.override, 'routing.override', fail),
    auto: r.auto ?? 'AUTO',
    patterns: patterns as Record<string, string>,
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

  let audit: AuditDefinition | undefined;
  if (doc.audit !== undefined) {
    const a = mapOf(doc.audit, 'audit', fail);
    onlyKeys(a, ['tenant', 'workflow', 'actor', 'run_id'], 'audit', fail);
    for (const key of ['tenant', 'workflow', 'actor']) if (typeof a[key] !== 'string' || !a[key]) fail(`audit needs "${key}"`);
    audit = { tenant: a.tenant, workflow: a.workflow, actor: a.actor, runId: a.run_id === undefined ? undefined : (tree(a.run_id, 'audit.run_id', fail) as string) };
  }

  const stateRaw = mapOf(doc.state, 'state', fail);
  const state: Record<string, string> = {};
  for (const [name, template] of Object.entries(stateRaw)) {
    if (!NAME.test(name)) fail(`state name "${name}" is not allowed`);
    if (typeof template !== 'string') fail(`state.${name} must be a key template string`);
    tree(template, `state.${name}`, fail);
    state[name] = template as string;
  }

  const resultsRaw = mapOf(doc.results, 'results', fail);
  const results = new Map<string, ResultDefinition>();
  for (const [name, def] of Object.entries<any>(resultsRaw)) {
    if (!NAME.test(name)) fail(`result name "${name}" is not allowed`);
    const m = mapOf(def, `results.${name}`, fail);
    onlyKeys(m, ['audit', 'value'], `results.${name}`, fail);
    if (m.audit !== undefined && typeof m.audit !== 'boolean') fail(`results.${name}.audit must be true or false`);
    if (m.value === undefined) fail(`results.${name} needs a "value"`);
    results.set(name, { audit: m.audit === true, value: tree(m.value, `results.${name}.value`, fail) });
  }

  const routing = doc.routing === undefined ? undefined : parseRouting(doc.routing, stageIds, fail);

  const stateNames = new Set(Object.keys(state));
  const flow =
    doc.flow === undefined
      ? undefined
      : parseSteps(doc.flow, 'flow', {
          stageIds,
          stateNames,
          resultNames: new Set(results.keys()),
          fail,
        });

  for (const name of stateNames) {
    if (!(name in state)) {
      if (name.includes(':') || name.includes('{{')) {
        state[name] = name;
      } else {
        state[name] = `temp:${name}`;
      }
    }
  }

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
