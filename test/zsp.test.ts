import { describe, it, expect } from 'vitest';
import {
  createSession,
  getSession,
  revokeSession,
  revokeCredentials,
  evaluateZeroTrustPolicyTool,
} from '../src/core/index.js';

describe('Serafort Zero Standing Privilege (ZSP) Continuous Verification', () => {
  it('grants JIT access when session is valid and scope matches', async () => {
    const sessionId = 'zsp-valid-001';
    await createSession({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-auth-layer-10',
      scopes: ['MUTATE_WORKSPACE_FILE', 'RUN_CLAUDE_CODE'],
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });

    const result = await evaluateZeroTrustPolicyTool({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-auth-layer-10',
      requestedAction: 'MUTATE_WORKSPACE_FILE',
    });

    expect(result.allowed).toBe(true);
    expect(result.credentialTtlSeconds).toBe(300);
    expect(result.revokeOnCompletion).toBe(true);
  });

  it('rejects requested action not included in session scope', async () => {
    const sessionId = 'zsp-scope-test-002';
    await createSession({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-read-only-20',
      scopes: ['READ_WORKSPACE_FILE'],
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });

    const result = await evaluateZeroTrustPolicyTool({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-read-only-20',
      requestedAction: 'DELETE_DATABASE_RECORD',
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('not in session scope');
  });

  it('rejects expired sessions', async () => {
    const sessionId = 'zsp-expired-003';
    await createSession({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-expired-30',
      scopes: ['MUTATE_WORKSPACE_FILE'],
      expiresAt: Date.now() - 1000, // Expired in past
      revoked: false,
    });

    const result = await evaluateZeroTrustPolicyTool({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-expired-30',
      requestedAction: 'MUTATE_WORKSPACE_FILE',
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Session expired');
  });

  it('rejects already revoked sessions', async () => {
    const sessionId = 'zsp-revoked-004';
    await createSession({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-revoked-40',
      scopes: ['MUTATE_WORKSPACE_FILE'],
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });

    await revokeSession(sessionId);

    const result = await evaluateZeroTrustPolicyTool({
      sessionId,
      userId: 'eng-lead-01',
      taskId: 'task-revoked-40',
      requestedAction: 'MUTATE_WORKSPACE_FILE',
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Session revoked or missing');
  });

  it('revokes credentials cleanly on task completion (success and failure simulation)', async () => {
    const sessionId = 'zsp-cleanup-005';
    const taskId = 'task-critical-migration';

    await createSession({
      sessionId,
      userId: 'secops-admin',
      taskId,
      scopes: ['EXECUTE_TASK'],
      expiresAt: Date.now() + 300_000,
      revoked: false,
    });

    // Verify session starts valid
    const preCheck = await getSession(sessionId);
    expect(preCheck?.revoked).toBe(false);

    // Simulate task completion with finally block revocation
    try {
      // Simulate task execution
    } finally {
      await revokeCredentials({ taskId, sessionId });
    }

    const postCheck = await getSession(sessionId);
    expect(postCheck?.revoked).toBe(true);

    // Attempting access after revocation fails
    const evalResult = await evaluateZeroTrustPolicyTool({
      sessionId,
      userId: 'secops-admin',
      taskId,
      requestedAction: 'EXECUTE_TASK',
    });
    expect(evalResult.allowed).toBe(false);
  });
});
