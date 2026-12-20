import { describe, it, expect } from 'vitest';
import {
  PAYLOAD_BOUNDS,
  PayloadBoundsError,
  ProvenanceAdmissionError,
  admitStateWrite,
  assertPayloadWithinBounds,
  assertProductionSecurityBoundaries,
  assertReferenceArtifactBounds,
  assertStateWriteAdmitted,
  isProductionMode,
} from '../src/core/security/provenance.js';
import { apiAuthFromEnv } from '../src/core/server/api_auth.js';
import { allowUnsignedWebhooks } from '../src/core/security/webhook_auth.js';
import { contextSecretFromEnv } from '../src/core/a2a/seal.js';
import { approvalSigningSecretFromEnv } from '../src/core/security/executiveStateEngine.js';
import { ChatError, ChatStore } from '../src/core/chat/store.js';
import { AsyncHandoffBus } from '../src/core/chat/handoff_bus.js';

const VALID_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  PIPELINE_API_AUTH: 'on',
  PIPELINE_API_TOKEN: 'prod-api-token-0123456789abcdef',
  PIPELINE_A2A_CONTEXT_SECRET: 'a2a-secret-0123456789abcdef',
  PIPELINE_APPROVAL_SIGNING_SECRET: 'approval-secret-0123456789abcdef',
};

describe('Phase 1: Security & Boundaries', () => {
  describe('fail-closed production boundary checks', () => {
    it('detects production mode via NODE_ENV or PIPELINE_ENV', () => {
      expect(isProductionMode({ NODE_ENV: 'production' })).toBe(true);
      expect(isProductionMode({ PIPELINE_ENV: 'production' })).toBe(true);
      expect(isProductionMode({ NODE_ENV: 'development' })).toBe(false);
    });

    it('passes when all production security boundaries are satisfied', () => {
      expect(() => assertProductionSecurityBoundaries(VALID_PROD_ENV)).not.toThrow();
    });

    it('fails closed when PIPELINE_API_AUTH=off in production', () => {
      const env = { ...VALID_PROD_ENV, PIPELINE_API_AUTH: 'off' };
      expect(() => assertProductionSecurityBoundaries(env)).toThrow(/PIPELINE_API_AUTH/);
      expect(() => apiAuthFromEnv(env)).toThrow(/PIPELINE_API_AUTH/);
    });

    it('fails closed when PIPELINE_WEBHOOK_ALLOW_UNSIGNED=1 in production', () => {
      const env = { ...VALID_PROD_ENV, PIPELINE_WEBHOOK_ALLOW_UNSIGNED: '1' };
      expect(() => assertProductionSecurityBoundaries(env)).toThrow(/PIPELINE_WEBHOOK_ALLOW_UNSIGNED/);
      expect(allowUnsignedWebhooks(env)).toBe(false);
    });

    it('fails closed when A2A or approval signing secrets are missing or too short in production', () => {
      expect(() => assertProductionSecurityBoundaries({ ...VALID_PROD_ENV, PIPELINE_A2A_CONTEXT_SECRET: '' })).toThrow(
        /PIPELINE_A2A_CONTEXT_SECRET/
      );
      expect(() =>
        assertProductionSecurityBoundaries({ ...VALID_PROD_ENV, PIPELINE_APPROVAL_SIGNING_SECRET: 'short' })
      ).toThrow(/PIPELINE_APPROVAL_SIGNING_SECRET/);
      expect(() => contextSecretFromEnv({ PIPELINE_ENV: 'production', PIPELINE_A2A_CONTEXT_SECRET: 'tiny' })).toThrow(
        /at least 16/
      );
      expect(() =>
        approvalSigningSecretFromEnv({ PIPELINE_ENV: 'production', PIPELINE_APPROVAL_SIGNING_SECRET: 'tiny' })
      ).toThrow(/at least 16/);
    });

    it('blocks PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY=1 in production', () => {
      const env = { ...VALID_PROD_ENV, PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY: '1' };
      expect(() => assertProductionSecurityBoundaries(env)).toThrow(/PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY/);
    });
  });

  describe('typed provenance & write-scope admission gate', () => {
    it('blocks unverified or non-owner origins on protected scopes', () => {
      for (const scope of ['policy', 'approval', 'session_config', 'self_improvement'] as const) {
        expect(admitStateWrite(scope, { origin: 'inter_session', verified: true }).admitted).toBe(false);
        expect(admitStateWrite(scope, { origin: 'autopilot', verified: true }).admitted).toBe(false);
        expect(admitStateWrite(scope, { origin: 'idle_work', verified: true }).admitted).toBe(false);
        expect(admitStateWrite(scope, { origin: 'external_user', verified: false }).admitted).toBe(false);
        expect(() => assertStateWriteAdmitted(scope, { origin: 'autopilot', verified: true })).toThrow(
          ProvenanceAdmissionError
        );
      }
    });

    it('admits verified external_user and internal_system writes on protected scopes', () => {
      expect(admitStateWrite('policy', { origin: 'external_user', verified: true }).admitted).toBe(true);
      expect(admitStateWrite('approval', { origin: 'internal_system', verified: true }).admitted).toBe(true);
      expect(admitStateWrite('self_improvement', { origin: 'external_user', verified: true }).admitted).toBe(true);
    });
  });

  describe('payload bounds & ChatStore / AsyncHandoffBus provenance', () => {
    it('enforces payload size and artifact count bounds', () => {
      const big = { blob: 'x'.repeat(PAYLOAD_BOUNDS.maxCardBytes + 10) };
      expect(() => assertPayloadWithinBounds('card', big, PAYLOAD_BOUNDS.maxCardBytes)).toThrow(PayloadBoundsError);

      const tooManyIds = Array.from({ length: PAYLOAD_BOUNDS.maxReferenceArtifacts + 1 }, (_, i) => `art-${i}`);
      expect(() => assertReferenceArtifactBounds(tooManyIds)).toThrow(PayloadBoundsError);
    });

    it('persists provenance and rejects oversized cards/references in ChatStore', () => {
      const store = new ChatStore(':memory:');
      const conv = store.create({ title: 'Provenance test' });
      const msg = store.append(conv.id, {
        role: 'user',
        content: 'hello',
        provenance: { origin: 'external_user', verified: true, actor: 'owner' },
      });
      expect(msg.provenance?.origin).toBe('external_user');
      expect(msg.provenance?.verified).toBe(true);

      const pending = store.append(conv.id, { role: 'assistant', content: '', status: 'pending' });
      const settled = store.settle(pending.id, {
        content: 'done',
        provenance: { origin: 'internal_system', verified: true, actor: 'seraph' },
      });
      expect(settled?.provenance?.origin).toBe('internal_system');

      let caught: unknown;
      try {
        store.append(conv.id, {
          role: 'assistant',
          content: 'oversized',
          card: { data: 'a'.repeat(PAYLOAD_BOUNDS.maxCardBytes + 100) },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ChatError);
      expect((caught as ChatError).status).toBe(413);
      store.close();
    });

    it('tags AsyncHandoffBus bindings, frames, and persisted chat messages with provenance', () => {
      const store = new ChatStore(':memory:');
      const conv = store.create({ title: 'Handoff provenance' });
      const bus = new AsyncHandoffBus({ chatStore: () => store });
      const receipt = bus.enqueueJob({
        title: 'Run checks',
        conversationId: conv.id,
        userId: 'owner-1',
        principalSubject: 'sub-owner-1',
        provenance: { origin: 'external_user', verified: true },
      });
      expect(receipt.binding.provenance.origin).toBe('external_user');
      expect(receipt.binding.provenance.verified).toBe(true);

      const frames: unknown[] = [];
      bus.subscribe(conv.id, {
        clientId: 'c1',
        userId: 'owner-1',
        principalSubject: 'sub-owner-1',
        send: (f) => frames.push(f),
      });

      bus.notifyCompleted(receipt.jobId, 'All checks green');
      expect(frames.length).toBe(1);
      expect((frames[0] as any).provenance?.origin).toBe('internal_system');
      const saved = store.allMessages(conv.id);
      expect(saved.length).toBe(1);
      expect(saved[0].provenance?.origin).toBe('internal_system');
      expect(saved[0].provenance?.actor).toBe(`handoff:${receipt.jobId}`);
      store.close();
    });
  });
});
