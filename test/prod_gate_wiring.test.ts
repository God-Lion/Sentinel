import { describe, it, expect, afterEach } from 'vitest';
import { improvementRoutes } from '../src/core/server/api/improvements.js';
import { runWithTenant } from '../src/core/tenancy/tenant_context.js';
import { flushSessionStateOnDrain } from '../src/core/app/server.js';

describe('Prod-Gate Wiring Regression Tests', () => {
  const originalPipelineEnv = process.env.PIPELINE_ENV;

  afterEach(() => {
    if (originalPipelineEnv === undefined) delete process.env.PIPELINE_ENV;
    else process.env.PIPELINE_ENV = originalPipelineEnv;
  });

  function makeMockReq(pathname: string, body: Record<string, unknown>) {
    let statusCode = 0;
    let payload: any;
    const rq: any = {
      req: { method: 'POST' },
      res: {},
      url: new URL(`http://localhost${pathname}`),
      route: `POST ${pathname}`,
      readJson: async () => body,
      sendJson: (_res: any, status: number, data: any) => {
        statusCode = status;
        payload = data;
      },
      sendJsonUnredacted: (_res: any, status: number, data: any) => {
        statusCode = status;
        payload = data;
      },
    };
    const deps: any = {
      logWriter: undefined,
      needImprovements: () => ({
        approve: (id: number) => ({ id, profile: 'p', target: 'agents/a.md', status: 'approved' }),
        applyProposal: async (id: number) => ({ id, profile: 'p', target: 'agents/a.md', status: 'applied' }),
      }),
    };
    return { rq, deps, result: () => ({ statusCode, payload }) };
  }

  it('rejects skipQualityGate=true in production mode with 403', async () => {
    process.env.PIPELINE_ENV = 'production';
    const { rq, deps, result } = makeMockReq('/api/improvements/1/apply', { skipQualityGate: true });
    await runWithTenant({ tenantId: 't1', userId: 'owner', principal: { kind: 'token' } }, () =>
      improvementRoutes(rq, deps)
    );
    expect(result().statusCode).toBe(403);
    expect(result().payload.error).toMatch(/skipQualityGate/i);
  });

  it('rejects spoofed { verified: true } body in production mode when no server principal is present', async () => {
    process.env.PIPELINE_ENV = 'production';
    const { rq, deps, result } = makeMockReq('/api/improvements/1/apply', {
      origin: 'external_user',
      verified: true,
    });
    await runWithTenant({ tenantId: 't1' }, () => improvementRoutes(rq, deps));
    expect(result().statusCode).toBe(403);
    expect(result().payload.error).toMatch(/Unverified/i);
  });

  it('admits approve/apply in production mode when server-verified principal is present', async () => {
    process.env.PIPELINE_ENV = 'production';
    const { rq, deps, result } = makeMockReq('/api/improvements/1/approve', { decidedBy: 'owner' });
    await runWithTenant({ tenantId: 't1', userId: 'owner', principal: { kind: 'jwt', subject: 'owner' } }, () =>
      improvementRoutes(rq, deps)
    );
    expect(result().statusCode).toBe(200);
    expect(result().payload.proposal.status).toBe('approved');
  });

  it('flushSessionStateOnDrain completes cleanly and respects an aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(flushSessionStateOnDrain(ac.signal)).resolves.toBeUndefined();
  });
});
