/**
 * Types and interfaces for Peer Delegation & Threaded Multi-Agent Routines.
 *
 * Supports peer-to-peer task handoffs, shared threaded conversations,
 * loop prevention, and event-driven routine orchestration.
 */

export type ConversationMessageKind =
  | 'request'
  | 'response'
  | 'finding'
  | 'escalation'
  | 'handshake';

export interface ConversationMessage {
  id: string;
  threadId: string;
  sender: string;
  recipient?: string;
  kind: ConversationMessageKind;
  content: string;
  payload?: Record<string, unknown>;
  timestamp: number;
}

export type ThreadStatus = 'active' | 'waiting' | 'resolved' | 'escalated';

export interface AgentConversation {
  threadId: string;
  title: string;
  participants: string[];
  messages: ConversationMessage[];
  context: Record<string, unknown>;
  parentTaskId?: string;
  status: ThreadStatus;
  createdAt: number;
  updatedAt: number;
}

export type DelegationStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'rejected';

export interface DelegationRequest {
  delegationId: string;
  threadId?: string;
  fromAgent: string;
  toAgent: string;
  task: string;
  input: Record<string, unknown>;
  depth: number;
  timeoutMs?: number;
  requireGate?: boolean;
  status: DelegationStatus;
  createdAt: number;
}

export interface DelegationResult {
  delegationId: string;
  success: boolean;
  fromAgent: string;
  toAgent: string;
  output?: unknown;
  error?: string;
  durationMs: number;
}

export interface RoutineStep {
  id: string;
  agent: string;
  action: string;
  promptTemplate: string;
  outputKey?: string;
}

export interface ThreadedRoutine {
  id: string;
  name: string;
  description: string;
  participants: string[];
  steps: RoutineStep[];
  maxTurns?: number;
}

export interface RoutineExecutionResult {
  routineId: string;
  threadId: string;
  success: boolean;
  finalContext: Record<string, unknown>;
  turnsExecuted: number;
  durationMs: number;
  error?: string;
}

export interface DelegationOptions {
  maxDepth?: number;
  defaultTimeoutMs?: number;
  agentExecutor?: (targetAgent: string, prompt: string, input: Record<string, unknown>) => Promise<unknown>;
  /** Optional map of lowercase agent name -> department id for strict intra-department peer routing. */
  agentDepartments?: Readonly<Record<string, string>>;
  /** Optional resolver returning the department id owning an agent name. */
  departmentOf?: (agentName: string) => string | undefined;
  /** When true, fails closed if either sender or recipient department cannot be resolved. */
  enforceDepartments?: boolean;
}
