/**
 * Explicit ingress source trust tiers and fail-closed capability ceilings.
 *
 * Every ingress path (loopback UI, authenticated JWT/channel, scheduled/autopilot job,
 * webhook, or external untrusted content) maps to an ordered TrustTier rank with a
 * deterministic capability ceiling enforced before tool or host actuation.
 */
import type { RunScope } from '../runtime/run_scope.js';
import { isProductionMode } from './provenance.js';

export type TrustTier =
  | 'T3_LOCAL_OPERATOR'
  | 'T2_AUTHENTICATED_USER'
  | 'T1_AUTOMATED_JOB'
  | 'T0_UNTRUSTED_CONTENT';

export type IngressSource =
  | 'loopback_ui'
  | 'local_token'
  | 'jwt'
  | 'channel_owner'
  | 'scheduler'
  | 'autopilot'
  | 'webhook'
  | 'external_artifact';

export type CapabilityName =
  | 'canWriteRepo'
  | 'canRunBash'
  | 'canActuate'
  | 'canCrossRepoMutate';

export interface CapabilityCeiling {
  canWriteRepo: boolean;
  canRunBash: boolean;
  canActuate: boolean;
  canCrossRepoMutate: boolean;
  requiresConfirmationForDestructive: boolean;
}

export const TRUST_RANK: Record<TrustTier, number> = {
  T0_UNTRUSTED_CONTENT: 0,
  T1_AUTOMATED_JOB: 1,
  T2_AUTHENTICATED_USER: 2,
  T3_LOCAL_OPERATOR: 3,
};

export const CAPABILITY_CEILINGS: Record<TrustTier, CapabilityCeiling> = {
  T3_LOCAL_OPERATOR: {
    canWriteRepo: true,
    canRunBash: true,
    canActuate: true,
    canCrossRepoMutate: true,
    requiresConfirmationForDestructive: false,
  },
  T2_AUTHENTICATED_USER: {
    canWriteRepo: true,
    canRunBash: true,
    canActuate: true,
    canCrossRepoMutate: false,
    requiresConfirmationForDestructive: true,
  },
  T1_AUTOMATED_JOB: {
    canWriteRepo: true,
    canRunBash: true,
    canActuate: false,
    canCrossRepoMutate: false,
    requiresConfirmationForDestructive: true,
  },
  T0_UNTRUSTED_CONTENT: {
    canWriteRepo: false,
    canRunBash: false,
    canActuate: false,
    canCrossRepoMutate: false,
    requiresConfirmationForDestructive: true,
  },
};

export function resolveTrustTier(source: IngressSource, options: { tainted?: boolean } = {}): TrustTier {
  if (options.tainted) return 'T0_UNTRUSTED_CONTENT';
  switch (source) {
    case 'loopback_ui':
    case 'local_token':
      return 'T3_LOCAL_OPERATOR';
    case 'jwt':
    case 'channel_owner':
      return 'T2_AUTHENTICATED_USER';
    case 'scheduler':
    case 'autopilot':
    case 'webhook':
      return 'T1_AUTOMATED_JOB';
    case 'external_artifact':
    default:
      return 'T0_UNTRUSTED_CONTENT';
  }
}

export function effectiveTrustTier(scope: RunScope | undefined): TrustTier | undefined {
  if (scope?.untrusted) {
    return 'T0_UNTRUSTED_CONTENT';
  }
  if (!scope?.trustTier) {
    return scope && isProductionMode() ? 'T0_UNTRUSTED_CONTENT' : undefined;
  }
  return scope.trustTier;
}

export function ceilingForTier(tier: TrustTier): CapabilityCeiling {
  return CAPABILITY_CEILINGS[tier];
}

/**
 * Checks whether the current `RunScope` is permitted to exercise `capability`.
 * When `scope.trustTier` is unset (legacy callers/tests), returns allowed so existing flows stay compatible.
 */
export function checkCapability(
  capability: CapabilityName,
  scope: RunScope | undefined
): { allowed: true } | { allowed: false; tier: TrustTier; reason: string } {
  const tier = effectiveTrustTier(scope);
  if (!tier) return { allowed: true };
  const ceiling = CAPABILITY_CEILINGS[tier];
  if (ceiling[capability]) return { allowed: true };
  return {
    allowed: false,
    tier,
    reason: `Capability '${capability}' denied by trust tier ${tier}${scope?.untrusted ? ` (tainted by ${scope.untrusted})` : ''}`,
  };
}
