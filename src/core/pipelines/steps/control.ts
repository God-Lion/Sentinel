import { compileTemplate, isTrue } from '../expr.js';
import { evaluateIn, rollbackAndReport, type SessionRecord } from '../engine_types.js';
import type { StepHandler } from '../step_registry.js';
import type { SessionDefinition, Step } from '../workflow_spec.js';

type IfStep = Extract<Step, { kind: 'if' }>;
type BranchStep = Extract<Step, { kind: 'branch' }>;
type GuardStep = Extract<Step, { kind: 'guard' }>;
type RepeatStep = Extract<Step, { kind: 'repeat' }>;

export const ifStepHandler: StepHandler<IfStep> = {
  kind: 'if',
  parse(_raw, cx) {
    const { step, where, base, allow, expression, parseSteps } = cx;
    allow('then', 'else');
    return {
      ...base,
      kind: 'if',
      cond: expression(step.if, `${where}.if`),
      then: parseSteps(step.then, `${where}.then`),
      otherwise: parseSteps(step.else, `${where}.else`),
    };
  },
  async exec(step, ec) {
    return ec.execSteps(isTrue(step.cond, ec.scope) ? step.then : step.otherwise);
  },
};

export const branchStepHandler: StepHandler<BranchStep> = {
  kind: 'branch',
  parse(_raw, cx) {
    const { step, where, base, allow, parseBranchStep } = cx;
    allow();
    return { ...base, kind: 'branch', ...parseBranchStep(step.branch, `${where}.branch`) };
  },
  async exec(step, ec) {
    const matched = step.cases.find((c) => isTrue(c.when, ec.scope));
    ec.recordHop(matched?.label ? `branch "${matched.label}"` : 'branch');
    return ec.execSteps(matched ? matched.steps : step.defaultSteps);
  },
};

export const guardStepHandler: StepHandler<GuardStep> = {
  kind: 'guard',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, mapOf, onlyKeys, tree, parseSteps } = cx;
    allow();
    const g = mapOf(step.guard, `${where}.guard`);
    onlyKeys(g, ['session', 'on_error', 'steps'], `${where}.guard`);
    let session: SessionDefinition | undefined;
    if (g.session !== undefined) {
      const s = mapOf(g.session, `${where}.guard.session`);
      onlyKeys(s, ['id', 'user', 'task', 'scopes', 'ttl_ms'], `${where}.guard.session`);
      for (const key of ['id', 'user', 'task']) {
        if (typeof s[key] !== 'string') fail(`${where}.guard.session needs "${key}"`);
      }
      if (!Array.isArray(s.scopes) || s.scopes.some((x: unknown) => typeof x !== 'string')) {
        fail(`${where}.guard.session.scopes must be a list of strings`);
      }
      if (!Number.isInteger(s.ttl_ms) || s.ttl_ms < 1) {
        fail(`${where}.guard.session.ttl_ms must be a positive integer`);
      }
      for (const key of ['id', 'user', 'task']) tree(s[key], `${where}.guard.session.${key}`);
      session = { id: s.id, user: s.user, task: s.task, scopes: s.scopes, ttlMs: s.ttl_ms };
    }
    return {
      ...base,
      kind: 'guard',
      session,
      onError: parseSteps(g.on_error, `${where}.guard.on_error`),
      steps: parseSteps(g.steps, `${where}.guard.steps`),
    };
  },
  async exec(step, ec) {
    const { scope, host } = ec;
    let session: SessionRecord | undefined;
    if (step.session) {
      const s = step.session;
      const now = Date.now();
      session = {
        sessionId: String(compileTemplate(s.id).render(scope)),
        userId: String(compileTemplate(s.user).render(scope)),
        taskId: String(compileTemplate(s.task).render(scope)),
        scopes: s.scopes,
        expiresAt: now + s.ttlMs,
        revoked: false,
        createdAt: now,
      };
      await host.session.create(session);
    }
    try {
      return await ec.execSteps(step.steps);
    } catch (err) {
      if (ec.journal) await rollbackAndReport(ec.journal, err);
      try {
        await ec.execSteps(step.onError);
      } catch {
        // The original error is the one worth surfacing
      }
      throw err;
    } finally {
      if (session) await host.session.revoke({ taskId: session.taskId, sessionId: session.sessionId });
    }
  },
};

export const repeatStepHandler: StepHandler<RepeatStep> = {
  kind: 'repeat',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, mapOf, onlyKeys, expression, parseSteps, isUsableName } = cx;
    allow();
    const r = mapOf(step.repeat, `${where}.repeat`);
    onlyKeys(r, ['max', 'until', 'carry', 'as', 'steps'], `${where}.repeat`);
    const carry: Record<string, string> = {};
    for (const [name, expr] of Object.entries(mapOf(r.carry, `${where}.repeat.carry`))) {
      carry[name] = expression(expr, `${where}.repeat.carry.${name}`);
    }
    if (r.as !== undefined && !isUsableName(r.as)) {
      fail(`${where}.repeat.as is not a usable name`);
    }
    return {
      ...base,
      kind: 'repeat',
      max: expression(r.max, `${where}.repeat.max`),
      until: r.until === undefined ? undefined : expression(r.until, `${where}.repeat.until`),
      carry,
      as: r.as,
      steps: parseSteps(r.steps, `${where}.repeat.steps`),
    };
  },
  async exec(step, ec) {
    const { scope } = ec;
    const max = Number(evaluateIn(step.max, scope));
    const carried: Record<string, unknown> = {};
    scope.loop = { iteration: 0 };
    for (let iteration = 1; iteration <= max; iteration++) {
      ec.recordHop(`repeat iteration ${iteration}`);
      scope.loop = { ...carried, iteration };
      if (step.as) scope[step.as] = iteration;
      const outcome = await ec.execSteps(step.steps);
      if (outcome) return outcome;
      if (step.until !== undefined && isTrue(step.until, scope)) break;
      const next: Record<string, unknown> = {};
      for (const [name, expr] of Object.entries(step.carry)) next[name] = evaluateIn(expr, scope);
      Object.assign(carried, next);
    }
    return undefined;
  },
};
