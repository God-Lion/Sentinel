/**
 * Telemetry and Streaming contracts defined in the specification.
 */

export interface NodeTransitionEvent {
  stage: 'REQUIREMENT' | 'DESIGN' | 'COMPONENT' | 'VALIDATION' | 'CRITIC' | 'PREVIEW' | 'PUBLISH';
  status: 'STARTING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  runId: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface GenerativeTokenStreamEvent {
  type: 'TOKEN';
  chunk: string;
  nodeName: string;
  timestamp: string;
}

export interface CriticDefectFlaggingEvent {
  stage: 'CRITIC';
  passed: boolean;
  score: number;
  identifiedDefects: string[];
  remedialPrompt?: string;
  iteration: number;
}

export interface AuditLogArchivalJob {
  runId: string;
  tenantId: string;
  workflowName: string;
  taskTree: Record<string, unknown>;
  tokenCount: number;
  durationMs: number;
  actorId: string;
  timestamp: string;
  /** A2A hop index this record was produced at (0 = first profile in the chain). */
  hopIndex?: number;
  /** SHA-256 of the attenuated constraints + tenant at this hop, so downgrades are detectable. */
  attenuationHash?: string;
  /** SHA-256 of the task payload, so the work being audited cannot be swapped. */
  payloadDigest?: string;
  /** Idempotency key for mutating delegations, so replays are detectable. */
  idempotencyKey?: string;
}
