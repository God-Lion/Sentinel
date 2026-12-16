import { describe, it, expect } from 'vitest';
import {
  telemetryPipeline,
  sanitizeLogValue,
  createSanitizedLogEntry,
} from '../src/core/telemetry/index.js';

describe('Real-Time Event Streaming & Security Hardening (CWE-532)', () => {
  it('formats Server-Sent Events (SSE) according to standard wire protocol', () => {
    const sse = telemetryPipeline.formatSse('stage_transition', {
      stage: 'REQUIREMENT',
      status: 'IN_PROGRESS',
    });

    expect(sse).toContain('event: stage_transition\n');
    expect(sse).toContain('data: {"stage":"REQUIREMENT","status":"IN_PROGRESS"}\n\n');
  });

  it('broadcasts transition events over Redis Pub/Sub channel', () => {
    const eventsReceived: any[] = [];
    const unsubscribe = telemetryPipeline.redis.subscribe('agent_pipeline_events', (_ch, payload) => {
      eventsReceived.push(payload);
    });

    telemetryPipeline.emitStageTransition({
      stage: 'DESIGN',
      status: 'COMPLETED',
      runId: 'run-99',
      timestamp: new Date().toISOString(),
    });

    expect(eventsReceived.length).toBe(1);
    expect(eventsReceived[0].type).toBe('STAGE_TRANSITION');
    expect(eventsReceived[0].data.stage).toBe('DESIGN');

    unsubscribe();
  });

  it('mitigates CWE-532 by redacting JWTs, Bearer headers, and secrets in diagnostic logs', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const rawPayload = {
      message: `User authenticated with bearer token Bearer secret_token_abc_123 and token ${fakeJwt}`,
      authorization: 'Bearer secret_access_key_xyz',
      apiKey: 'ai-studio-live-secret-key-99',
      clientSecret: 'super-sensitive-secret-999',
      safeProperty: 'public_value',
    };

    const sanitized = sanitizeLogValue(rawPayload) as any;

    expect(sanitized.authorization).toBe('[REDACTED]');
    expect(sanitized.apiKey).toBe('[REDACTED]');
    expect(sanitized.clientSecret).toBe('[REDACTED]');
    expect(sanitized.safeProperty).toBe('public_value');
    expect(sanitized.message).not.toContain(fakeJwt);
    expect(sanitized.message).toContain('eyJ...[REDACTED_JWT]');
    expect(sanitized.message).toContain('Bearer [REDACTED_TOKEN]');
  });

  it('keeps numeric usage metrics while still redacting real token secrets', () => {
    const sanitized = sanitizeLogValue({
      tokenCount: 1480,
      estimatedTokenCost: 1250,
      maxTokens: 4096,
      totalTokenUsage: 9,
      accessToken: 'abc',
      token: 42,
      tokenCountLabel: 'leaked-secret',
    }) as any;

    expect(sanitized.tokenCount).toBe(1480);
    expect(sanitized.estimatedTokenCost).toBe(1250);
    expect(sanitized.totalTokenUsage).toBe(9);
    expect(sanitized.accessToken).toBe('[REDACTED]');
    // A bare `token` key and non-numeric values under metric-like keys stay redacted
    expect(sanitized.token).toBe('[REDACTED]');
    expect(sanitized.tokenCountLabel).toBe('[REDACTED]');
  });

  it('redacts provider API keys that appear in free text', () => {
    const text =
      'DeepSeek failed for sk-abc123456789012345678901 and gemini AIzaSyA1234567890123456789012345678901 ' +
      'gh ghp_abcdefghijklmnopqrstuvwx aws AKIAABCDEFGHIJKLMNOP end';
    const sanitized = sanitizeLogValue({ message: text, nested: [text] }) as any;

    for (const secret of ['sk-abc1234', 'AIzaSyA1234', 'ghp_abcdef', 'AKIAABCDEFGH']) {
      expect(sanitized.message).not.toContain(secret);
      expect(sanitized.nested[0]).not.toContain(secret);
    }
    expect(sanitized.message).toContain('[REDACTED_KEY]');
    expect(sanitized.message).toContain('DeepSeek failed for');
  });

  it('archives audit records without redacting their token count', async () => {
    const before = telemetryPipeline.auditQueue.jobs.length;
    await telemetryPipeline.archiveAuditRecord({
      runId: 'run-metrics-1',
      tenantId: 'tenant-enterprise',
      workflowName: 'MetricsWorkflow',
      taskTree: {},
      tokenCount: 321,
      durationMs: 12,
      actorId: 'system',
      timestamp: new Date().toISOString(),
    });
    expect(telemetryPipeline.auditQueue.jobs[before].tokenCount).toBe(321);
  });

  it('archives SOC 2 audit logs asynchronously to BullMQ queue', async () => {
    await telemetryPipeline.archiveAuditRecord({
      runId: 'run-audit-1',
      tenantId: 'tenant-enterprise',
      workflowName: 'SecurityComplianceGovernanceWorkflow',
      taskTree: { step: 'SoDEvaluation', completed: true },
      tokenCount: 420,
      durationMs: 350,
      actorId: 'ciso-admin-1',
      timestamp: new Date().toISOString(),
    });

    expect(telemetryPipeline.auditQueue.jobs.length).toBeGreaterThan(0);
    const lastJob = telemetryPipeline.auditQueue.jobs[telemetryPipeline.auditQueue.jobs.length - 1];
    expect(lastJob.runId).toBe('run-audit-1');
    expect(lastJob.workflowName).toBe('SecurityComplianceGovernanceWorkflow');
  });
});
