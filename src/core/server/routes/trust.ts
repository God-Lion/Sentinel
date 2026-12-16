/**
 * Earned trust over HTTP: the owner's standing permissions, what waits for a decision, and what Seraph proposes.
 *
 *   GET  /api/trust                      permissions (with today's use), what waits for the owner, proposals, the audit trail
 *   POST /api/trust/grants               { profile, keywords?, maxRisk?, dailyBudgetUsd, maxRunsPerDay?, days?, note? } makes a permission
 *   POST /api/trust/grants/:id/revoke    takes one back at once
 *   GET  /api/trust/grants/:id/uses      the runs that went ahead under one
 *   POST /api/trust/device-grants        { patterns, maxActionsPerDay?, days?, note? } lets Seraph work guarded devices (not locks) without asking
 *   POST /api/trust/device-grants/:id/revoke
 *   POST /api/trust/decide               { decision: 'APPROVED' | 'REJECTED', id? } settles the one thing that waits (or the one named)
 *   POST /api/trust/budget               { amountUsd? } adds to today's budget, or { decline: true } leaves it
 *
 * Every route is the owner's: the server lets a caller in only with the app's header and token. Nothing here is reachable from a model.
 */
import { getTrust } from '../../trust/runtime.js';
import { TrustError } from '../../trust/service.js';
import { DeviceError } from '../../trust/devices.js';
import { getHome } from '../../home/runtime.js';
import type { ServerRoute, ServerRouteContext } from './registry.js';

const OFF = { enabled: false, grants: [], deviceGrants: [], home: { connected: false }, pending: { gates: [] }, proposals: [], audit: [] };

/** Runs `fn` against the trust service, answering 404 when the board (and so trust) is off and a `TrustError` with its own status. */
async function withTrust(ctx: ServerRouteContext, fn: (trust: NonNullable<ReturnType<typeof getTrust>>) => unknown | Promise<unknown>, okStatus = 200): Promise<boolean> {
  const trust = getTrust();
  if (!trust) {
    ctx.sendJson(ctx.res, 404, { error: 'Earned trust needs the server-side board, which is off on this server' });
    return true;
  }
  try {
    ctx.sendJson(ctx.res, okStatus, await fn(trust));
  } catch (err) {
    if (err instanceof TrustError || err instanceof DeviceError) ctx.sendJson(ctx.res, err.status, { error: err.message });
    else throw err;
  }
  return true;
}

const body = async (ctx: ServerRouteContext): Promise<Record<string, unknown>> => (await ctx.readJson(ctx.req)) ?? {};

export const routes: ServerRoute[] = [
  {
    name: 'trust-state',
    method: 'GET',
    path: '/api/trust',
    description: 'Standing permissions, what waits for the owner, and proposals',
    handler: (ctx) => {
      const trust = getTrust();
      if (!trust) {
        ctx.sendJson(ctx.res, 200, OFF);
        return true;
      }
      return withTrust(ctx, (t) => ({
        enabled: t.config.enabled,
        limits: { maxDailyUsd: t.config.maxDailyUsd, maxDays: t.config.maxDays, maxExtensionUsd: t.config.maxExtensionUsd },
        grants: t.grants(),
        deviceGrants: t.devices.list(),
        home: { connected: Boolean(getHome()), ...(getHome()?.policyProblem() && { policyProblem: getHome()!.policyProblem() }) },
        pending: t.pending(),
        proposals: t.proposals(),
        audit: t.audit(30),
      }));
    },
  },
  {
    name: 'trust-grant-create',
    method: 'POST',
    path: '/api/trust/grants',
    description: 'Makes a standing permission',
    handler: async (ctx) => withTrust(ctx, async (t) => t.createGrant(await body(ctx), 'ui'), 201),
  },
  {
    name: 'trust-grant-revoke',
    method: 'POST',
    path: '/api/trust/grants/:id/revoke',
    description: 'Takes a standing permission back',
    handler: (ctx) => withTrust(ctx, (t) => t.revokeGrant(ctx.params.id, 'ui')),
  },
  {
    name: 'trust-device-grant-create',
    method: 'POST',
    path: '/api/trust/device-grants',
    description: 'Makes a standing permission for guarded devices in the house',
    handler: async (ctx) => withTrust(ctx, async (t) => t.devices.create(await body(ctx), 'ui'), 201),
  },
  {
    name: 'trust-device-grant-revoke',
    method: 'POST',
    path: '/api/trust/device-grants/:id/revoke',
    description: 'Takes a permission for the house back',
    handler: (ctx) => withTrust(ctx, (t) => t.devices.revoke(ctx.params.id, 'ui')),
  },
  {
    name: 'trust-grant-uses',
    method: 'GET',
    path: '/api/trust/grants/:id/uses',
    description: 'The runs that went ahead under a permission',
    handler: (ctx) => withTrust(ctx, (t) => ({ uses: t.uses(ctx.params.id) })),
  },
  {
    name: 'trust-decide',
    method: 'POST',
    path: '/api/trust/decide',
    description: 'Approves or rejects what waits for the owner',
    handler: async (ctx) =>
      withTrust(ctx, async (t) => {
        const b = await body(ctx);
        if (b.decision !== 'APPROVED' && b.decision !== 'REJECTED') throw new TrustError("decision must be 'APPROVED' or 'REJECTED'");
        const result = t.decideQuick(b.decision, 'ui', typeof b.id === 'string' ? b.id : undefined);
        return result.handled ? result : { handled: false, message: 'Nothing is waiting for a decision.' };
      }),
  },
  {
    name: 'trust-budget',
    method: 'POST',
    path: '/api/trust/budget',
    description: "Adds to today's budget, or leaves it as it is",
    handler: async (ctx) =>
      withTrust(ctx, async (t) => {
        const b = await body(ctx);
        if (b.decline === true) return t.declineBudget('ui');
        const amount = b.amountUsd === undefined ? undefined : Number(b.amountUsd);
        return t.extendBudget(amount, 'ui');
      }),
  },
];
