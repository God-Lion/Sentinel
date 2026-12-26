/** Proposed changes to agents, for a person to approve. */
import { NEXT, type ApiHandler } from './types.js';
import { admitStateWrite, isProductionMode, normalizeProvenance, type WriteProvenance } from '../../security/provenance.js';
import { getRequestTenant } from '../../tenancy/tenant_context.js';

function admitImprovementMutation(
  action: string,
  body: Record<string, unknown>,
  decidedBy?: string
): { ok: true; provenance?: WriteProvenance } | { ok: false; error: string } {
  if (action !== 'apply' && action !== 'approve') return { ok: true };
  if (action === 'apply' && body.skipQualityGate === true && isProductionMode()) {
    return { ok: false, error: 'skipQualityGate is forbidden in production mode.' };
  }
  const tenantCtx = getRequestTenant();
  const verified = Boolean(tenantCtx?.principal) || !isProductionMode();
  const requestedOrigin =
    typeof body.origin === 'string' && body.origin !== 'internal_system'
      ? (body.origin as any)
      : 'external_user';
  const provenance = normalizeProvenance(
    {
      origin: requestedOrigin,
      verified,
      actor: tenantCtx?.userId ?? decidedBy ?? 'operator',
      principalSubject: tenantCtx?.userId,
      tenantId: tenantCtx?.tenantId,
    },
    'external_user'
  );
  const admission = admitStateWrite('self_improvement', provenance);
  if (!admission.admitted) return { ok: false, error: admission.reason ?? 'Protected self-improvement mutation refused.' };
  return { ok: true, provenance };
}

export const improvementRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, sendJsonUnredacted, readJson } = rq;
  const { logWriter, needImprovements } = deps;

  if (route === 'GET /api/improvements') {
    const improvements = needImprovements();
    const status = url.searchParams.get('status') || undefined;
    const level = Number(url.searchParams.get('level')) || undefined;
    const proposals = improvements.list({ profile: url.searchParams.get('profile') || undefined, status: status as any, level: level as any });
    return sendJsonUnredacted(res, 200, { proposals: proposals.map(({ newContent: _content, ...summary }) => summary) });
  }
  const improvementMatch = url.pathname.match(/^\/api\/improvements\/(\d+)(?:\/(approve|apply|reject|rollback|applied|patch))?$/);
  if (!improvementMatch) return NEXT;

  const improvements = needImprovements();
  const id = Number(improvementMatch[1]);
  const action = improvementMatch[2];
  if (!action) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    return sendJsonUnredacted(res, 200, { proposal: improvements.get(id), ...improvements.diff(id), effect: improvements.effect(id) ?? null });
  }
  if (action === 'patch') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const { name, patch } = improvements.patch(id);
    res.writeHead(200, { 'content-type': 'text/x-diff; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
    return void res.end(patch);
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
  const body = (await readJson(req)) ?? {};
  const decidedBy = typeof body.decidedBy === 'string' && body.decidedBy.trim() ? body.decidedBy.trim() : undefined;
  const note = typeof body.note === 'string' ? body.note : undefined;
  const gate = admitImprovementMutation(action, body, decidedBy);
  if (!gate.ok) return sendJson(res, 403, { error: gate.error });
  const proposal =
    action === 'apply'
      ? await improvements.applyProposal(id, { decidedBy, note, autoRestart: body.autoRestart === true, skipQualityGate: body.skipQualityGate === true, provenance: gate.provenance })
      : action === 'approve'
        ? improvements.approve(id, decidedBy, note)
        : action === 'reject'
          ? improvements.reject(id, decidedBy, note)
          : action === 'applied'
            ? improvements.markApplied(id, decidedBy, note)
            : improvements.rollback(id, decidedBy, note);
  logWriter?.write({ level: 'security', component: 'Improvement', message: `${action} proposal ${id} (${proposal.profile} ${proposal.target}) by ${decidedBy ?? 'operator'}${note ? `: ${note}` : ''}` });
  return sendJsonUnredacted(res, 200, { proposal });
};
