/**
 * Crash-Safe State Store for Arelis Connector Durability.
 *
 * Built on shared SDK durability primitives (`connectors/sdk/durability.ts`).
 */
import {
  InMemoryConnectorStateStore,
  JsonConnectorStateStore,
  createDurableStateValidator,
  createEmptyDurableState,
  sha256Hex,
  type ApprovalTombstone,
  type ApprovalTombstoneStatus,
  type ConnectorDurableState,
  type ConnectorStateStore,
  type PersistedContainmentState as SdkPersistedContainmentState,
} from '../sdk/durability.js';
import type { ArelisApprovalAccepted202, ArelisStagingAttestations } from './schemas.js';

export { sha256Hex };
export type { ApprovalTombstone, ApprovalTombstoneStatus };

export type ArelisContainmentReason =
  | 'MANUAL_CONTAINMENT'
  | 'REMOTE_CONTAINMENT'
  | 'DENIAL_THRESHOLD_EXCEEDED';

export interface PersistedApprovalRecord {
  approval: ArelisApprovalAccepted202;
  toolName: string;
  args: Record<string, unknown>;
  tier: 'tier-2' | 'tier-3';
  reversible: boolean;
  attestations?: ArelisStagingAttestations;
}

export type PersistedContainmentState = SdkPersistedContainmentState<ArelisContainmentReason>;

export type ArelisDurableState = ConnectorDurableState<
  PersistedApprovalRecord,
  ArelisContainmentReason
>;

export type ArelisStateStore = ConnectorStateStore<ArelisDurableState>;

export function createEmptyArelisState(): ArelisDurableState {
  return createEmptyDurableState<PersistedApprovalRecord, ArelisContainmentReason>();
}

const validateArelisState = createDurableStateValidator<
  PersistedApprovalRecord,
  ArelisContainmentReason
>();

export class InMemoryArelisStateStore extends InMemoryConnectorStateStore<ArelisDurableState> {
  constructor() {
    super(createEmptyArelisState);
  }
}

export class JsonArelisStateStore extends JsonConnectorStateStore<ArelisDurableState> {
  constructor(filePath: string) {
    super(filePath, validateArelisState, createEmptyArelisState);
  }
}
