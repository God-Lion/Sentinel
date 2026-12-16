import { describe, it, expect } from 'vitest';
import {
  validateZspJitCredentials,
  serializeZspClaim,
  signZspClaim,
  createZspJitClaim,
  isZspSessionExpired,
  revokeZspSession,
  MAX_ALLOWED_ZSP_TTL_MS,
  type JitCredentialClaim,
  type ZspSessionRecord,
} from '../src/core/tools/zsp_validator.js';
import {
  redactCwe532Secrets,
  sanitizeAuditTrailRecord,
  redactTelemetryPayloadBeforeDatabase,
  redactCwe532ForDatabase,
} from '../src/profiles/shared/log_sanitizer.js';
import {
  validateWorkspacePath,
  WorkspaceSandboxViolation,
} from '../src/core/tools/pathSecurity.js';

describe('Security & Sandboxing Hardening', () => {
  describe('Zero Standing Privilege (ZSP) JIT Validator', () => {
    it('validates active session matching user, task, and requested scope', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-jit-001';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-101',
        scopes: ['WRITE_CONFIG', 'AUDIT_LOG'],
        expiresAt: Date.now() + 60_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-101',
        requiredScope: 'WRITE_CONFIG',
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(true);
      expect(result.remainingTtlSeconds).toBeGreaterThan(0);
    });

    it('validates cryptographically signed ZSP claims with HMAC-SHA256 attestation', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-signed-002';
      const signingSecret = 'tenant-signing-key-entropy-42';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'lead-dev-01',
        taskId: 'task-deploy-50',
        scopes: ['DEPLOY_INFRA'],
        expiresAt: Date.now() + 120_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'lead-dev-01',
        taskId: 'task-deploy-50',
        requiredScope: 'DEPLOY_INFRA',
        credentialTtlMs: 120_000,
        signingSecret,
      };
      claim.signature = signZspClaim(serializeZspClaim(claim), signingSecret);

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(true);
      expect(result.remainingTtlSeconds).toBeGreaterThan(0);
    });

    it('creates and signs claims using createZspJitClaim helper', async () => {
      const signingSecret = 'secret-token-key-2026';
      const claim = createZspJitClaim({
        sessionId: 'session-helper-01',
        userId: 'user-42',
        taskId: 'task-99',
        requiredScope: 'EXECUTE',
        signingSecret,
      });

      expect(claim.sessionId).toBe('session-helper-01');
      expect(claim.signature).toBeDefined();
      expect(claim.credentialTtlMs).toBe(MAX_ALLOWED_ZSP_TTL_MS);

      const sessionStore = new Map<string, ZspSessionRecord>();
      sessionStore.set('session-helper-01', {
        sessionId: 'session-helper-01',
        userId: 'user-42',
        taskId: 'task-99',
        scopes: ['EXECUTE'],
        expiresAt: Date.now() + 60_000,
        revoked: false,
      });

      const validResult = await validateZspJitCredentials(claim, sessionStore);
      expect(validResult.valid).toBe(true);
    });

    it('checks session expiration with isZspSessionExpired', () => {
      const now = Date.now();
      const activeSession: ZspSessionRecord = {
        sessionId: 's-1',
        userId: 'u-1',
        taskId: 't-1',
        scopes: ['*'],
        expiresAt: now + 5000,
        revoked: false,
      };
      const expiredSession: ZspSessionRecord = {
        sessionId: 's-2',
        userId: 'u-2',
        taskId: 't-2',
        scopes: ['*'],
        expiresAt: now - 5000,
        revoked: false,
      };

      expect(isZspSessionExpired(activeSession, now)).toBe(false);
      expect(isZspSessionExpired(expiredSession, now)).toBe(true);
    });

    it('revokes session using revokeZspSession helper', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      sessionStore.set('s-revoke', {
        sessionId: 's-revoke',
        userId: 'u-1',
        taskId: 't-1',
        scopes: ['*'],
        expiresAt: Date.now() + 10000,
        revoked: false,
      });

      await revokeZspSession('s-revoke', sessionStore);
      expect(sessionStore.get('s-revoke')?.revoked).toBe(true);
    });

    it('rejects cryptographically tampered ZSP claims', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-tampered-003';
      const signingSecret = 'tenant-signing-key-entropy-42';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'lead-dev-01',
        taskId: 'task-deploy-50',
        scopes: ['DEPLOY_INFRA'],
        expiresAt: Date.now() + 120_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'lead-dev-01',
        taskId: 'task-deploy-50',
        requiredScope: 'DEPLOY_INFRA',
        signature: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        signingSecret,
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('tampering detected');
    });

    it('rejects requested TTL that exceeds max allowed policy (300,000ms)', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-ttl-violation';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-101',
        scopes: ['WRITE_CONFIG'],
        expiresAt: Date.now() + 400_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-101',
        requiredScope: 'WRITE_CONFIG',
        credentialTtlMs: 360_000, // 360s > 300s
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('violates policy');
    });

    it('rejects and marks session revoked when credential has expired', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-jit-expired';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-102',
        scopes: ['WRITE_CONFIG'],
        expiresAt: Date.now() - 5000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-102',
        requiredScope: 'WRITE_CONFIG',
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('expired');
      expect(result.revocationEnforced).toBe(true);
      expect(sessionStore.get(sessionId)?.revoked).toBe(true);
    });

    it('rejects claim when required scope is not authorized', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-jit-scope-mismatch';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-103',
        scopes: ['READ_METRICS'],
        expiresAt: Date.now() + 60_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-103',
        requiredScope: 'DROP_DATABASE',
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('not authorized in session');
    });

    it('rejects claim on context mismatch (userId or taskId mismatch)', async () => {
      const sessionStore = new Map<string, ZspSessionRecord>();
      const sessionId = 'zsp-jit-context-mismatch';
      sessionStore.set(sessionId, {
        sessionId,
        userId: 'sec-eng-01',
        taskId: 'task-sec-104',
        scopes: ['WRITE_CONFIG'],
        expiresAt: Date.now() + 60_000,
        revoked: false,
      });

      const claim: JitCredentialClaim = {
        sessionId,
        userId: 'attacker-02',
        taskId: 'task-sec-104',
        requiredScope: 'WRITE_CONFIG',
      };

      const result = await validateZspJitCredentials(claim, sessionStore);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('Contextual claim mismatch');
    });
  });

  describe('CWE-532 Telemetry Redaction', () => {
    it('redacts JWTs, Bearer tokens, and cloud API keys from string payloads', () => {
      const rawText =
        'Authorization: Bearer mySecretToken123456789. Also OpenAI key sk-1234567890abcdef1234 and AWS key AKIA1234567890ABCDEF.';
      const sanitized = redactCwe532Secrets(rawText);

      expect(sanitized).toContain('Bearer [REDACTED_TOKEN]');
      expect(sanitized).toContain('sk-[REDACTED_KEY]');
      expect(sanitized).toContain('AKIA[REDACTED_KEY]');
      expect(sanitized).not.toContain('mySecretToken123456789');
      expect(sanitized).not.toContain('1234567890abcdef1234');
    });

    it('redacts database connection URIs containing passwords and Basic auth headers', () => {
      const rawText =
        'Database connected: postgres://admin:super_secret_pw_99@prod-db.internal:5432/core and Basic dXNlcjpzZWNyZXQxMjM=';
      const sanitized = redactCwe532Secrets(rawText);

      expect(sanitized).toContain('postgres://admin:[REDACTED_PASSWORD]@prod-db.internal:5432/core');
      expect(sanitized).toContain('Basic [REDACTED_BASIC_AUTH]');
      expect(sanitized).not.toContain('super_secret_pw_99');
      expect(sanitized).not.toContain('dXNlcjpzZWNyZXQxMjM=');
    });

    it('handles circular references without throwing call stack errors', () => {
      const circularObj: any = { name: 'circular-event', token: 'secret-token-123' };
      circularObj.self = circularObj;

      const sanitized = redactCwe532Secrets(circularObj);
      expect(sanitized.name).toBe('circular-event');
      expect(sanitized.token).toBe('[REDACTED]');
      expect(sanitized.self).toBe('[CIRCULAR]');
    });

    it('recursively redacts credentials while preserving numeric metrics', () => {
      const telemetryEvent = {
        runId: 'run-audit-100',
        tokenCount: 450,
        estimatedTokenCost: 0.05,
        totalTokens: 1200,
        authorization: 'Bearer super_secret_access_token_123',
        deepNested: {
          apiKey: 'AIzaSyA1234567890123456789012345678901',
          githubToken: 'ghp_123456789012345678901234567890123456',
          sourceUrl: 'https://github.com/repo?auth=ghp_987654321098765432109876543210987654',
          metrics: {
            userTokenCount: 150,
            completionTokens: 300,
          },
        },
      };

      const sanitized = sanitizeAuditTrailRecord(telemetryEvent);

      // Credentials redacted (both sensitive key name and free-text secret values)
      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized.deepNested.apiKey).toBe('[REDACTED]');
      expect(sanitized.deepNested.githubToken).toBe('[REDACTED]');
      expect(sanitized.deepNested.sourceUrl).toContain('gh_[REDACTED_KEY]');

      // Numeric metrics preserved
      expect(sanitized.tokenCount).toBe(450);
      expect(sanitized.estimatedTokenCost).toBe(0.05);
      expect(sanitized.totalTokens).toBe(1200);
      expect(sanitized.deepNested.metrics.userTokenCount).toBe(150);
      expect(sanitized.deepNested.metrics.completionTokens).toBe(300);
    });

    it('redacts database telemetry payloads via dedicated redactTelemetryPayloadBeforeDatabase', () => {
      const payload = {
        connection: 'mysql://dbuser:pass1234@cluster.db:3306/db',
        clientSecret: 'secret_live_99999',
        webhookSecret: 'whsec_9999999',
        authToken: 'token_val_12345',
        metric: 99,
      };

      const sanitized = redactTelemetryPayloadBeforeDatabase(payload);
      expect(sanitized.connection).toContain('[REDACTED_PASSWORD]');
      expect(sanitized.clientSecret).toBe('[REDACTED]');
      expect(sanitized.webhookSecret).toBe('[REDACTED]');
      expect(sanitized.authToken).toBe('[REDACTED]');
      expect(sanitized.metric).toBe(99);

      // Verify alias
      const aliasSanitized = redactCwe532ForDatabase(payload);
      expect(aliasSanitized).toEqual(sanitized);
    });
  });

  describe('Path Security Sandboxing', () => {
    it('blocks NTFS alternate data streams and colon injection', () => {
      expect(() => {
        validateWorkspacePath('.', 'file.txt::$DATA');
      }).toThrow(WorkspaceSandboxViolation);
    });
  });
});
