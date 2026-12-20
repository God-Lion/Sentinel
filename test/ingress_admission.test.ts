import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamsAdapter } from '../src/core/channels/adapters/teams.js';
import { SlackAdapter } from '../src/core/channels/adapters/slack.js';
import { authenticateWebhookRequest } from '../src/core/channels/webhook_request_auth.js';
import {
  admitInboundTurn,
  resolveProfileSensitivity,
  sanitizeInboundText,
  validateWebhookPayloadSize,
} from '../src/core/channels/ingress_admission.js';
import { AsyncHandoffBus } from '../src/core/chat/handoff_bus.js';
import type { InboundMessage } from '../src/core/channels/types.js';

describe('Phase 1 — Security & Ingress Hardening', () => {
  const originalUnsigned = process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;

  afterEach(() => {
    if (originalUnsigned === undefined) delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
    else process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED = originalUnsigned;
  });

  describe('Teams & Slack fail-closed webhook signature verification', () => {
    it('rejects unsigned Teams webhook requests when no signingSecret is configured', () => {
      delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
      const adapter = new TeamsAdapter({ signingSecret: '' });
      const res = authenticateWebhookRequest(adapter, 'teams', { text: 'hello' }, {});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.status).toBe(401);
    });

    it('rejects Teams webhook requests with an invalid HMAC signature', () => {
      const adapter = new TeamsAdapter({ signingSecret: 'teams-super-secret' });
      const rawBody = JSON.stringify({ id: 'ev-1', text: 'approve' });
      const res = authenticateWebhookRequest(
        adapter,
        'teams',
        JSON.parse(rawBody),
        { authorization: 'HMAC invalid-sig' },
        rawBody
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.status).toBe(401);
    });

    it('accepts Teams webhook requests with a valid Authorization: HMAC <base64> signature', () => {
      const secret = 'teams-super-secret';
      const adapter = new TeamsAdapter({ signingSecret: secret });
      const rawBody = JSON.stringify({ id: 'ev-2', text: 'status' });
      const digest = createHmac('sha256', secret).update(rawBody).digest('base64');
      const res = authenticateWebhookRequest(
        adapter,
        'teams',
        JSON.parse(rawBody),
        { authorization: `HMAC ${digest}`, 'idempotency-key': 'idem-teams-1' },
        rawBody
      );
      expect(res).toEqual({ ok: true });
    });

    it('accepts Teams webhook requests signed with a base64-encoded Teams secret', () => {
      const secretB64 = Buffer.from('binary-teams-key-bytes').toString('base64');
      const adapter = new TeamsAdapter({ signingSecret: secretB64 });
      const rawBody = JSON.stringify({ id: 'ev-3', text: 'hi' });
      const digest = createHmac('sha256', Buffer.from(secretB64, 'base64')).update(rawBody).digest('base64');
      expect(adapter.verifyRequest(rawBody, { authorization: `HMAC ${digest}` })).toBe(true);
    });

    it('deduplicates repeated Teams deliveries by idempotency-key or payload id', async () => {
      const adapter = new TeamsAdapter({ signingSecret: 'sec' });
      const received: InboundMessage[] = [];
      adapter.onMessage = (msg) => received.push(msg);

      const first = await adapter.handlePayload({ id: 'msg-42', text: 'hello' }, { 'idempotency-key': 'dup-key-1' });
      const second = await adapter.handlePayload({ id: 'msg-42', text: 'hello' }, { 'idempotency-key': 'dup-key-1' });

      expect(first).toEqual({ ok: true, status: 200 });
      expect(second).toEqual({ ok: true, status: 200, deduplicated: true });
      expect(received).toHaveLength(1);
      expect(received[0].idempotencyKey).toBe('dup-key-1');
    });

    it('rejects oversized webhook payloads with 413 before signature checks', () => {
      const adapter = new SlackAdapter({ signingSecret: 'slack-secret' });
      const hugeBody = 'x'.repeat(600 * 1024);
      const res = authenticateWebhookRequest(adapter, 'slack', { text: hugeBody }, {}, hugeBody);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.status).toBe(413);
    });

    it('enforces custom maxPayloadBytes via validateWebhookPayloadSize', () => {
      const res = validateWebhookPayloadSize('1234567890', null, {
        maxTextChars: 100,
        maxPayloadBytes: 5,
        maxAttachments: 2,
        maxAttachmentBytes: 100,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.status).toBe(413);
    });
  });

  describe('Canonical ingress admission, sanitization & profile sensitivity', () => {
    it('binds frozen AdmissionVerdict, turnId, idempotencyKey, and sensitive profiles (godlion / serafort)', () => {
      const msg: InboundMessage = {
        channel: 'slack',
        threadId: 'C123',
        userId: 'U99',
        userName: 'Alice\u0000Bob',
        text: 'Check status\u0007\nline 2',
        kind: 'text',
        raw: {},
        timestamp: 1_700_000_000_000,
      };
      const verdict = admitInboundTurn(msg, { profile: 'godlion', idempotencyKey: 'idem-99' });

      expect(verdict.admitted).toBe(true);
      expect(Object.isFrozen(verdict)).toBe(true);
      expect(verdict.profileSensitivity).toBe('sensitive');
      expect(verdict.idempotencyKey).toBe('idem-99');
      expect(verdict.trustTier).toBe('T2_AUTHENTICATED_USER');
      expect(verdict.sanitized).toBe(true);
      expect(msg.text).toBe('Check status\nline 2');
      expect(msg.userName).toBe('AliceBob');
      expect(msg.admission).toBe(verdict);
      expect(resolveProfileSensitivity('serafort')).toBe('sensitive');
      expect(resolveProfileSensitivity('assistant')).toBe('standard');
    });

    it('suppresses command interpretation on untrusted / external_artifact sources', () => {
      const msg: InboundMessage = {
        channel: 'webhook',
        threadId: 't1',
        userId: 'u1',
        text: '/approve INIT-1',
        kind: 'command',
        commandSource: 'external_artifact',
        raw: {},
        timestamp: Date.now(),
      };
      const verdict = admitInboundTurn(msg);
      expect(verdict.admitted).toBe(true);
      expect(verdict.trustTier).toBe('T0_UNTRUSTED_CONTENT');
      expect(verdict.commandInterpretationSuppressed).toBe(true);
      expect(msg.commandInterpretationSuppressed).toBe(true);
    });

    it('rejects messages exceeding maxTextChars or maxAttachments or unsafe attachment URLs', () => {
      const bigMsg: InboundMessage = {
        channel: 'slack',
        threadId: 't1',
        userId: 'u1',
        text: 'a'.repeat(50),
        kind: 'text',
        raw: {},
        timestamp: Date.now(),
      };
      const bigRes = admitInboundTurn(bigMsg, { limits: { maxTextChars: 20 } });
      expect(bigRes.admitted).toBe(false);
      expect(bigRes.status).toBe(413);

      const badUrlMsg: InboundMessage = {
        channel: 'slack',
        threadId: 't1',
        userId: 'u1',
        text: 'see file',
        kind: 'file',
        attachments: [{ mimeType: 'text/plain', url: 'file:///etc/passwd', sizeBytes: 100 }],
        raw: {},
        timestamp: Date.now(),
      };
      const urlRes = admitInboundTurn(badUrlMsg);
      expect(urlRes.admitted).toBe(false);
      expect(urlRes.status).toBe(400);

      expect(sanitizeInboundText('ok\u0000\u001btext').text).toBe('oktext');
    });

    it('AsyncHandoffBus does not silently elevate webhook/slack channels to T3_LOCAL_OPERATOR', () => {
      const bus = new AsyncHandoffBus();
      const webhookReceipt = bus.enqueueJob({
        title: 'Run sync',
        conversationId: 'conv-1',
        channel: 'webhook',
        profile: 'serafort',
      });
      const slackReceipt = bus.enqueueJob({
        title: 'Check PR',
        conversationId: 'conv-2',
        channel: 'slack',
        profile: 'godlion',
      });
      expect(webhookReceipt.binding.trustTier).toBe('T1_AUTOMATED_JOB');
      expect(webhookReceipt.binding.profileSensitivity).toBe('sensitive');
      expect(slackReceipt.binding.trustTier).toBe('T2_AUTHENTICATED_USER');
      expect(slackReceipt.binding.profileSensitivity).toBe('sensitive');
    });
  });
});
