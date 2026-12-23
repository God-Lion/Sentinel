/**
 * Departmental isolation (strict intra-department A2A routing) and
 * dual-identity capability tier gates (Observer Tier 0/1 vs Operator Tier 2/3).
 *
 * Fail-closed defaults:
 *   - Non-control-plane senders may only invoke recipients in their own department.
 *   - Observer identities may only exercise `tier-0` and `tier-1`.
 *   - Operator identities are still bounded by `access.max_tier` and human gates.
 */
import type { RegistryEntry } from './registry.js';
import type {
  A2AActorIdentity,
  A2ACapabilityTier,
  A2AConstraints,
  A2APrincipal,
} from './types.js';

export const CONTROL_PLANE_SENDERS: ReadonlySet<string> = new Set([
  'assistant',
  'sentinel-core',
  'orchestrator',
]);

const TIER_RANK: Record<A2ACapabilityTier, number> = {
  'tier-0': 0,
  'tier-1': 1,
  'tier-2': 2,
  'tier-3': 3,
};

const OPERATOR_ROLES: ReadonlySet<string> = new Set(['operator', 'owner', 'admin']);

export function resolveDepartment(
  profileId: string,
  entry?: Pick<RegistryEntry, 'id' | 'department'>
): string {
  return entry?.department ?? profileId;
}

export type DepartmentRoutingDecision =
  | { allowed: true; via: 'control_plane' | 'intra_department'; department: string }
  | { allowed: false; rule: 'cross_department'; reason: string };

export interface DepartmentRoutingRequest {
  sender: string;
  senderEntry?: RegistryEntry;
  recipientEntry: RegistryEntry;
  controlPlaneSenders?: ReadonlySet<string>;
}

/**
 * Enforces strict intra-department A2A routing.
 * Control-plane orchestrators may route across departments; direct peer/profile calls
 * may only stay inside the same department.
 */
export function evaluateDepartmentRouting({
  sender,
  senderEntry,
  recipientEntry,
  controlPlaneSenders = CONTROL_PLANE_SENDERS,
}: DepartmentRoutingRequest): DepartmentRoutingDecision {
  const recipientDept = resolveDepartment(recipientEntry.id, recipientEntry);
  if (controlPlaneSenders.has(sender)) {
    return { allowed: true, via: 'control_plane', department: recipientDept };
  }
  if (sender === recipientEntry.id) {
    return { allowed: true, via: 'intra_department', department: recipientDept };
  }
  if (senderEntry && resolveDepartment(sender, senderEntry) === recipientDept) {
    return { allowed: true, via: 'intra_department', department: recipientDept };
  }
  return {
    allowed: false,
    rule: 'cross_department',
    reason: `Cross-department A2A denied: "${sender}" cannot directly invoke "${recipientEntry.id}" (department "${recipientDept}"); route via central orchestrator.`,
  };
}

/** Infers whether a principal acts as `observer` (Tier 0/1) or `operator` (Tier 2/3). Fails closed to `observer`. */
export function inferActorIdentity(principal: A2APrincipal): A2AActorIdentity {
  const explicit = principal.attributes.actor_identity;
  if (explicit === 'observer' || explicit === 'operator') {
    return explicit;
  }
  if (principal.roles.some((role) => OPERATOR_ROLES.has(role))) {
    return 'operator';
  }
  return 'observer';
}

/** Infers the requested capability tier from constraints, registry access policy, or sensitivity. */
export function inferRequestedTier(params: {
  constraints?: Pick<A2AConstraints, 'requested_tier' | 'require_approval'>;
  entry: RegistryEntry;
}): A2ACapabilityTier {
  const { constraints, entry } = params;
  if (constraints?.requested_tier) return constraints.requested_tier;
  if (entry.access.required_tier) return entry.access.required_tier;
  if (entry.access.sensitive || constraints?.require_approval) return 'tier-2';
  return 'tier-1';
}

export type TierGateDecision =
  | { allowed: true; identity: A2AActorIdentity; tier: A2ACapabilityTier }
  | { allowed: false; rule: 'tier_gate'; identity: A2AActorIdentity; tier: A2ACapabilityTier; reason: string };

export interface TierGateRequest {
  principal: A2APrincipal;
  constraints?: Pick<A2AConstraints, 'requested_tier' | 'require_approval'>;
  entry: RegistryEntry;
  profileHasGate: boolean;
}

/**
 * Enforces Observer (Tier 0/1) vs Operator (Tier 2/3) capability gates and `access.max_tier`.
 */
export function evaluateTierGate({
  principal,
  constraints,
  entry,
  profileHasGate,
}: TierGateRequest): TierGateDecision {
  const identity = inferActorIdentity(principal);
  const tier = inferRequestedTier({ constraints, entry });

  if (identity === 'observer' && TIER_RANK[tier] >= 2) {
    return {
      allowed: false,
      rule: 'tier_gate',
      identity,
      tier,
      reason: `Tier gate denied: observer identity "${principal.id}" is restricted to tier-0/tier-1 and cannot invoke ${tier} on "${entry.id}".`,
    };
  }

  const maxTier = entry.access.max_tier;
  if (maxTier && TIER_RANK[tier] > TIER_RANK[maxTier]) {
    return {
      allowed: false,
      rule: 'tier_gate',
      identity,
      tier,
      reason: `Tier gate denied: requested ${tier} exceeds max_tier "${maxTier}" allowed for "${entry.id}".`,
    };
  }

  if (
    tier === 'tier-3' &&
    !profileHasGate &&
    !entry.access.allow_ungated_roles.some((role) => principal.roles.includes(role))
  ) {
    return {
      allowed: false,
      rule: 'tier_gate',
      identity,
      tier,
      reason: `Tier gate denied: tier-3 on ungated profile "${entry.id}" requires a human checkpoint or an allowed ungated role.`,
    };
  }

  return { allowed: true, identity, tier };
}
