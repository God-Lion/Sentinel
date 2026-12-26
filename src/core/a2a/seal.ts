/**
 * Sealing the Context: an HMAC over the trace id, tenant, principal, and constraints, so the dispatcher can tell that
 * the identity a task claims is the one the assistant set. Without it, anything that can build an A2A message (a model
 * asked to write one, a remote peer) could claim to be the owner. The history and variables are not sealed: they change
 * on every hop and carry no authority.
 *
 * The seal binds together:
 *   - `trace_id`          so a context cannot be replayed under a different trace
 *   - `tenant_id`         so a context cannot be replayed across tenants
 *   - `hop_index`         so a context cannot be replayed past the hop budget
 *   - `idempotency_key`   so a mutating delegation cannot be replayed with a different deduplication key
 *   - `principal` (id, roles, attributes) so the caller identity cannot be swapped
 *   - `constraints`       so the classification / approval requirements cannot be downgraded
 *
 * A version marker is included so old-format seals (computed before the tenant and constraints binding existed) fail
 * closed under the new verifier instead of verifying against a truncated canonical form.
 *
 * The secret is per process unless `PIPELINE_A2A_CONTEXT_SECRET` fixes it (several processes, or tasks that outlive a restart).
 */
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { A2AContext, A2ATaskMessage } from './types.js';
import { isProductionMode } from '../security/provenance.js';

export const SEAL_VERSION = 2;

/** Canonical form of the sealed context. Stable key order and sorted arrays/roles make the HMAC deterministic. */
function canonical(context: A2AContext): string {
  const { id, roles, attributes } = context.principal;
  const attrs = Object.keys(attributes)
    .sort()
    .map((k) => [k, attributes[k]]);
  const constraintsHash = createHash('sha256')
    .update(
      JSON.stringify({
        classification: context.constraints.classification,
        forbidden_actions: [...context.constraints.forbidden_actions].sort(),
        require_approval: context.constraints.require_approval,
        requested_tier: context.constraints.requested_tier,
        deadline_at: context.constraints.deadline_at,
      })
    )
    .digest('hex');
  return JSON.stringify({
    v: SEAL_VERSION,
    trace: context.trace_id,
    tenant: context.tenant_id ?? '',
    hop: context.hop_index,
    idem: context.idempotency_key ?? '',
    id,
    roles: [...roles].sort(),
    attrs,
    constraints: constraintsHash,
  });
}

const mac = (context: A2AContext, secret: string): string =>
  createHmac('sha256', secret).update(canonical(context)).digest('hex');

export function sealContext(context: A2AContext, secret: string): A2AContext {
  return { ...context, seal: mac(context, secret) };
}

export function verifySeal(context: A2AContext, secret: string): boolean {
  if (!context.seal) return false;
  const given = Buffer.from(context.seal, 'hex');
  const expected = Buffer.from(mac(context, secret), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Canonical HMAC-SHA256 binding `sender`, `recipient`, `payload`, and `context.seal` together. */
function canonicalEnvelope(
  task: Pick<A2ATaskMessage, 'sender' | 'recipient' | 'payload' | 'context'>
): string {
  const payloadHash = createHash('sha256').update(JSON.stringify(task.payload)).digest('hex');
  return JSON.stringify({
    v: SEAL_VERSION,
    contextSeal: task.context.seal ?? '',
    sender: task.sender,
    recipient: task.recipient,
    payloadHash,
  });
}

export function sealTaskEnvelope(
  task: Pick<A2ATaskMessage, 'sender' | 'recipient' | 'payload' | 'context'>,
  secret: string
): string {
  return createHmac('sha256', secret).update(canonicalEnvelope(task)).digest('hex');
}

export function verifyTaskEnvelope(
  task: Pick<A2ATaskMessage, 'sender' | 'recipient' | 'payload' | 'context'> & { envelope_seal?: string },
  secret: string
): boolean {
  if (!task.envelope_seal) return false;
  const given = Buffer.from(task.envelope_seal, 'hex');
  const expected = Buffer.from(sealTaskEnvelope(task, secret), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The context secret: the configured one, a random per-process one in development, or a hard failure in
 * production, where an ephemeral secret would silently break seal verification across workers and restarts.
 */
export const contextSecretFromEnv = (env: NodeJS.ProcessEnv = process.env): string => {
  const configured = env.PIPELINE_A2A_CONTEXT_SECRET?.trim();
  if (configured) {
    if (isProductionMode(env) && configured.length < 16) {
      throw new Error('PIPELINE_A2A_CONTEXT_SECRET must be at least 16 characters in production mode.');
    }
    return configured;
  }
  if (isProductionMode(env)) {
    throw new Error(
      'PIPELINE_A2A_CONTEXT_SECRET is required in production: a per-process secret breaks A2A seal verification across workers and restarts.'
    );
  }
  return randomBytes(32).toString('hex');
};
