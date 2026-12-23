/**
 * Crash-Safe State Store for Serafort Connector Durability.
 *
 * Built on shared SDK durability primitives (`connectors/sdk/durability.ts`).
 * Persists:
 * - In-flight `202` approval suspensions (survives restarts / tunnel drops)
 * - Terminal approval tombstones (`DENIED | EXPIRED | CONTAINED | CONSUMED`)
 * - Containment lock bound to `sha256(gated.token)` so restarts cannot hammer 401/403
 */
import {
  InMemoryConnectorStateStore,
  JsonConnectorStateStore,
  createDurableStateValidator,
  createEmptyDurableState,
  type ApprovalTombstone,
  type ApprovalTombstoneStatus,
  type ConnectorDurableState,
  type ConnectorStateStore,
  type PersistedContainmentState as SdkPersistedContainmentState,
} from '../sdk/durability.js';
import type { ApprovalAccepted202, BlastRadiusRef, ContainmentEvent } from './schemas.js';

export type { ApprovalTombstone, ApprovalTombstoneStatus };

export type SerafortContainmentReason = ContainmentEvent['reason'] | 'REMOTE_CONTAINMENT';

export interface PersistedApprovalRecord {
  approval: ApprovalAccepted202;
  toolName: string;
  args: Record<string, unknown>;
  tier: 'tier-2' | 'tier-3';
  reversible: boolean;
  blastRadiusRef?: BlastRadiusRef;
}

export type PersistedContainmentState = SdkPersistedContainmentState<SerafortContainmentReason>;

export type SerafortDurableState = ConnectorDurableState<
  PersistedApprovalRecord,
  SerafortContainmentReason
>;

export type SerafortStateStore = ConnectorStateStore<SerafortDurableState>;

export function createEmptySerafortState(): SerafortDurableState {
  return createEmptyDurableState<PersistedApprovalRecord, SerafortContainmentReason>();
}

const validateSerafortState = createDurableStateValidator<
  PersistedApprovalRecord,
  SerafortContainmentReason
>();

export class InMemorySerafortStateStore extends InMemoryConnectorStateStore<SerafortDurableState> {
  constructor() {
    super(createEmptySerafortState);
  }
}

export class JsonSerafortStateStore extends JsonConnectorStateStore<SerafortDurableState> {
  constructor(filePath: string) {
    super(filePath, validateSerafortState, createEmptySerafortState);
  }
}
