/**
 * Sealing the Context: an HMAC over the trace id and the principal, so the dispatcher can tell that the identity a task claims is the
 * one the assistant set. Without it, anything that can build an A2A message (a model asked to write one, a remote peer) could claim
 * to be the owner. The history and variables are not sealed: they change on every hop and carry no authority.
 *
 * The secret is per process unless `PIPELINE_A2A_CONTEXT_SECRET` fixes it (several processes, or tasks that outlive a restart).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { A2AContext } from './types.js';

/** A canonical form of the principal: key order and role order do not change it. */
function canonical(context: A2AContext): string {
  const { id, roles, attributes } = context.principal;
  const attrs = Object.keys(attributes)
    .sort()
    .map((k) => [k, attributes[k]]);
  return JSON.stringify({ trace: context.trace_id, id, roles: [...roles].sort(), attrs });
}

const mac = (context: A2AContext, secret: string): string => createHmac('sha256', secret).update(canonical(context)).digest('hex');

export function sealContext(context: A2AContext, secret: string): A2AContext {
  return { ...context, seal: mac(context, secret) };
}

export function verifySeal(context: A2AContext, secret: string): boolean {
  if (!context.seal) return false;
  const given = Buffer.from(context.seal, 'hex');
  const expected = Buffer.from(mac(context, secret), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const contextSecretFromEnv = (env: NodeJS.ProcessEnv = process.env): string => env.PIPELINE_A2A_CONTEXT_SECRET?.trim() || randomBytes(32).toString('hex');
