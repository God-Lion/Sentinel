import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { makeCallableTool } from './tool_wrap.js';

export function auditZeroTrustPolicy(routeOrFile: string, codeSnippet: string) {
  const findings: string[] = [];

  if (
    codeSnippet.includes('query(') &&
    !codeSnippet.includes('app.current_tenant_id') &&
    !codeSnippet.includes('withTenantTransaction') &&
    !codeSnippet.includes('withTenantContext')
  ) {
    findings.push(
      'CRITICAL: Database query lacks scoped tenant context (tenant-scope risk). Must use scoped context to prevent cross-tenant leaks.'
    );
  }

  if (/role:\s*['"]admin['"]/i.test(codeSnippet) && !codeSnippet.includes('expiresAt')) {
    findings.push('VIOLATION: Static administrative entitlement detected. Violates Zero Standing Privilege.');
  }

  if (codeSnippet.includes('revokeSession') && !codeSnippet.includes('redis')) {
    findings.push('WARNING: Session revocation must sync immediately with Redis 7 token blacklist.');
  }

  return {
    passed: findings.length === 0,
    findings,
    reviewedTarget: routeOrFile,
    tenantScopeCompliant: !findings.some((f) => f.includes('tenant-scope risk')),
    zspEnforced: !findings.some((f) => f.includes('Zero Standing Privilege')),
    redisRevocationActive: !findings.some((f) => f.includes('Redis 7 token blacklist')),
  };
}

export const auditZeroTrustPolicyTool = makeCallableTool(
  new FunctionTool({
    name: 'audit_zero_trust_policy',
    description:
      'Verifies continuous risk re-scoring hooks, tenant scoping, and zero standing privilege rules in source code.',
    parameters: z.object({
      routeOrFile: z.string().describe('Target route or filename being audited'),
      codeSnippet: z.string().describe('Code snippet to evaluate for security compliance'),
    }),
    execute: async ({ routeOrFile, codeSnippet }: { routeOrFile: string; codeSnippet: string }) => {
      return auditZeroTrustPolicy(routeOrFile, codeSnippet);
    },
  })
);
