/**
 * Who may ask which profile for what: a pure check of the requesting principal against a registry entry's `access`, made before
 * anything is sent.
 *
 *   roles       the principal must hold one of `required_roles` (RBAC)
 *   attributes  the principal must carry each of `required_attributes` (ABAC)
 *   ungated     a `sensitive` profile with no human checkpoint of its own is reachable only by a role in `allow_ungated_roles`
 *
 * The principal is the one in the Context, which only the assistant sets (and seals, see `seal.ts`); no agent can supply its own.
 * The result also says what the request must carry from here on: the profile's classification, and an approval for sensitive work.
 */
import type { RegistryEntry } from './registry.js';
import type { A2APrincipal, DataClassification } from './types.js';

export type AccessDecision =
  | { allowed: true; classification: DataClassification; requireApproval: boolean }
  | { allowed: false; reason: string; rule: 'roles' | 'attributes' | 'ungated' };

const RANK: Record<DataClassification, number> = { public: 0, internal: 1, confidential: 2 };

/** The stricter of two classifications. */
export const maxClassification = (a: DataClassification, b: DataClassification): DataClassification => (RANK[a] >= RANK[b] ? a : b);

const matches = (actual: unknown, wanted: string | number | boolean | Array<string | number | boolean>): boolean =>
  Array.isArray(wanted) ? wanted.some((w) => w === actual) : wanted === actual;

export interface AccessRequest {
  principal: A2APrincipal;
  entry: RegistryEntry;
  /** The classification the request already carries. */
  classification: DataClassification;
  /** Whether the profile has a human checkpoint of its own. */
  profileHasGate: boolean;
}

export function evaluateAccess({ principal, entry, classification, profileHasGate }: AccessRequest): AccessDecision {
  const { access } = entry;

  if (access.required_roles.length > 0 && !access.required_roles.some((role) => principal.roles.includes(role))) {
    return { allowed: false, rule: 'roles', reason: `${entry.id} may only be asked by someone with the role ${access.required_roles.map((r) => `"${r}"`).join(' or ')}.` };
  }

  for (const [key, wanted] of Object.entries(access.required_attributes)) {
    if (!matches(principal.attributes[key], wanted)) {
      return { allowed: false, rule: 'attributes', reason: `${entry.id} requires ${key} to be ${Array.isArray(wanted) ? `one of ${wanted.join(', ')}` : String(wanted)}.` };
    }
  }

  if (access.sensitive && !profileHasGate && !access.allow_ungated_roles.some((role) => principal.roles.includes(role))) {
    return {
      allowed: false,
      rule: 'ungated',
      reason: `${entry.id} handles sensitive work and has no human checkpoint of its own, and no role of yours is allowed to reach it without one.`,
    };
  }

  return { allowed: true, classification: maxClassification(classification, access.classification), requireApproval: access.sensitive };
}
