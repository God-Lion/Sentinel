/**
 * Zero Standing Privilege (ZSP) session & policy store, split out of tools.ts: in-memory sessions
 * (issued, revoked, looked up), the policy evaluator agents call to check a session or score a resource,
 * and the two tools (`evaluate_policy`, `finops_budget_assessment`) that expose it to an LlmAgent.
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { getRunScope } from './run_scope.js';
import { ZspSession } from './zsp_session.js';
import { PIPELINE_DEFAULT_TENANT_ID, ZSP_CREDENTIAL_TTL_SECONDS } from '../config/env_defaults.js';
import { areFrontierModelsEnabled } from '../models/ring.js';
import { evaluatePath } from './change_policy.js';
import { makeCallableTool } from './tool_wrap.js';

import { getRequestTenant } from '../tenancy/tenant_context.js';

let redisClientPromise: Promise<any> | null = null;

async function getRedisClient(): Promise<any> {
  if (process.env.PIPELINE_LEASE?.trim().toLowerCase() !== 'redis') return null;
  if (!redisClientPromise) {
    redisClientPromise = import('ioredis')
      .then(({ default: Redis }) => {
        const url = process.env.REDIS_URL || 'redis://localhost:6379';
        return new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
      })
      .catch(() => null);
  }
  return redisClientPromise;
}

const zspSessions = new Map<string, ZspSession>();

export async function createSession(session: ZspSession): Promise<void> {
  const now = Date.now();
  const createdAt = session.createdAt ?? (session.expiresAt < now ? session.expiresAt : now);
  const maxTtlMs = ZSP_CREDENTIAL_TTL_SECONDS * 1000;
  const requestedTtl = session.expiresAt - createdAt;
  if (requestedTtl > maxTtlMs) {
    throw new Error(
      `ZSP Policy Violation: Requested credential TTL (${requestedTtl}ms) exceeds policy maximum of ${maxTtlMs}ms (${ZSP_CREDENTIAL_TTL_SECONDS}s).`
    );
  }
  zspSessions.set(session.sessionId, { ...session, createdAt });
  const redis = await getRedisClient();
  if (redis) {
    await redis.set(`zsp:session:${session.sessionId}`, JSON.stringify(session), 'PX', requestedTtl).catch(() => {});
  }
}

export async function getSession(sessionId: string): Promise<ZspSession | undefined> {
  let session = zspSessions.get(sessionId);
  const redis = await getRedisClient();
  if (redis) {
    const isRevoked = await redis.get(`zsp:revoked:${sessionId}`).catch(() => null);
    if (isRevoked) {
      if (session) session.revoked = true;
      else return { sessionId, userId: '', taskId: '', scopes: [], expiresAt: 0, revoked: true };
    }
    if (!session) {
      const remote = await redis.get(`zsp:session:${sessionId}`).catch(() => null);
      if (remote) {
        try {
          session = JSON.parse(remote);
          if (session) zspSessions.set(sessionId, session);
        } catch {}
      }
    }
  }
  return session;
}

export async function revokeSession(sessionId: string): Promise<void> {
  const session = zspSessions.get(sessionId);
  if (session) {
    session.revoked = true;
  }
  const redis = await getRedisClient();
  if (redis) {
    await redis.set(`zsp:revoked:${sessionId}`, '1', 'EX', ZSP_CREDENTIAL_TTL_SECONDS).catch(() => {});
  }
}

export async function revokeCredentials(params: {
  taskId?: string;
  userId?: string;
  sessionId?: string;
}): Promise<{ revokedCount: number }> {
  let count = 0;
  const revokedIds: string[] = [];
  if (params.sessionId) {
    const session = zspSessions.get(params.sessionId);
    if (session && !session.revoked) {
      session.revoked = true;
      revokedIds.push(session.sessionId);
      count++;
    }
  }

  for (const session of zspSessions.values()) {
    if (
      !session.revoked &&
      ((params.taskId && session.taskId === params.taskId) ||
        (params.userId && session.userId === params.userId))
    ) {
      session.revoked = true;
      revokedIds.push(session.sessionId);
      count++;
    }
  }

  const redis = await getRedisClient();
  if (redis && revokedIds.length > 0) {
    for (const id of revokedIds) {
      await redis.set(`zsp:revoked:${id}`, '1', 'EX', ZSP_CREDENTIAL_TTL_SECONDS).catch(() => {});
    }
  }

  const tenantId = getRunScope()?.tenantId ?? getRequestTenant()?.tenantId ?? PIPELINE_DEFAULT_TENANT_ID;

  await telemetryPipeline.recordEvent({
    runId: getRunScope()?.initiativeId ?? `zsp-revoke-${globalThis.crypto.randomUUID()}`,
    tenantId,
    eventType: 'ZSP_CREDENTIALS_REVOKED',
    payload: {
      params,
      revokedCount: count,
      timestamp: new Date().toISOString(),
    },
  });

  return { revokedCount: count };
}

export async function evaluateZeroTrustPolicy(
  ctxOrTenant: any,
  action?: string,
  resource?: string
) {
  // Overload 1: Context-driven ZSP Evaluation
  if (ctxOrTenant && typeof ctxOrTenant === 'object' && ctxOrTenant.sessionId) {
    const { userId, taskId, requestedAction, sessionId } = ctxOrTenant;
    const session = await getSession(sessionId);

    if (!session || session.revoked) {
      return { allowed: false, reason: 'Session revoked or missing' };
    }

    if (!session.scopes.includes(requestedAction)) {
      return { allowed: false, reason: 'Action not in session scope' };
    }

    if (session.expiresAt < Date.now()) {
      return { allowed: false, reason: 'Session expired' };
    }

    return {
      allowed: true,
      credentialTtlSeconds: ZSP_CREDENTIAL_TTL_SECONDS,
      revokeOnCompletion: true,
      sessionId,
      userId,
      taskId,
    };
  }

  // Overload 2: Legacy resource risk scoring
  const tenantId = typeof ctxOrTenant === 'string' ? ctxOrTenant : 'core';
  const effectiveAction = action || 'EVALUATE_ACTION';
  const effectiveResource = resource || '';

  // The change policy decides (DENY for paths no agent may write, REQUIRE_ELEVATION for sensitive ones, else ALLOW)
  const verdict = evaluatePath(effectiveResource);

  return {
    tenantId,
    action: effectiveAction,
    resource: effectiveResource,
    riskScore: verdict.riskScore,
    decision: verdict.decision,
    ...(verdict.reason && { reason: verdict.reason }),
    standingPrivilegeRevocationScheduled: true,
    continuousEvaluationActive: true,
    timestamp: new Date().toISOString(),
  };
}

export const evaluateZeroTrustPolicyTool = makeCallableTool(
  new FunctionTool({
    name: 'evaluate_policy',
    description: 'Evaluates real-time session risk against continuous verification and Zero Standing Privilege (ZSP) rules.',
    parameters: z.object({
      userId: z.string().optional(),
      taskId: z.string().optional(),
      requestedAction: z.string().optional(),
      sessionId: z.string().optional(),
      tenantId: z.string().optional(),
      action: z.string().optional(),
      resource: z.string().optional(),
    }),
    execute: async (params: any) => {
      if (params.sessionId) {
        return await evaluateZeroTrustPolicy(params);
      }
      return await evaluateZeroTrustPolicy(params.tenantId, params.action, params.resource);
    },
  })
);

export const finOpsBudgetAssessmentTool = makeCallableTool(
  new FunctionTool({
    name: 'finops_budget_assessment',
    description: 'Evaluates compute and token expenditure impact for enterprise initiatives.',
    parameters: z.object({
      initiativeId: z.string(),
      estimatedTokens: z.number().default(15000),
      maxBudgetUsd: z.number().default(100),
    }),
    execute: async ({ initiativeId, estimatedTokens, maxBudgetUsd }: { initiativeId: string; estimatedTokens: number; maxBudgetUsd: number }) => {
      const isFrontier = areFrontierModelsEnabled();
      const projectedCostUsd = isFrontier ? Number(((estimatedTokens / 1_000_000) * 12.5).toFixed(4)) : 0;
      const withinBudget = isFrontier ? projectedCostUsd <= maxBudgetUsd : true;

      return {
        initiativeId,
        estimatedTokens,
        projectedCostUsd,
        maxBudgetUsd,
        withinBudget,
        status: withinBudget ? 'APPROVED_BY_BUDGET' : 'OVER_BUDGET_REQUIRING_OVERRIDE',
        modelTier: isFrontier ? 'frontier' : 'slm_local',
      };
    },
  })
);
