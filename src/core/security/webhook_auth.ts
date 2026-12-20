/**
 * What an inbound webhook has to prove before the pipeline acts on it.
 *
 * A webhook route is open to anything that can reach it (the usual reason to expose one is a tunnel), and what it starts is an
 * agent run that can write files and run commands. So a route with no secret configured refuses requests instead of accepting
 * them, and secrets are compared in constant time. `PIPELINE_WEBHOOK_ALLOW_UNSIGNED=1` restores the old behaviour for a
 * throwaway local setup.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isProductionMode } from './provenance.js';

/** Compares two secrets without leaking, through timing, how much of them matched. Both must be non-empty strings. */
export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Whether the operator has chosen to accept webhooks that are not authenticated. Always false in production mode (fail-closed). */
export function allowUnsignedWebhooks(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isProductionMode(env)) return false;
  return /^(1|true|yes|on)$/i.test(env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED?.trim() ?? '');
}

/** Checks a `sha256=<hex>` signature of `rawBody` made with `secret` (GitHub's `X-Hub-Signature-256`). */
export function verifyHmacSha256(secret: string, rawBody: string | Buffer, signatureHeader: string | undefined): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'), 'hex');
  const given = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const UNSIGNED_WEBHOOK_MESSAGE =
  'This webhook has no secret configured, so it refuses requests. Configure a secret for it (or set PIPELINE_WEBHOOK_ALLOW_UNSIGNED=1 for a local experiment).';
