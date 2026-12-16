/**
 * Execution & Runtime Types for Multi-Agent Initiatives and LLM Turns.
 */
import type { LlmAgent, NodeContext } from '@google/adk';

export interface ToolOutcome {
  ok: boolean;
  ms: number;
  detail: string;
}

export interface AgentRunHooks {
  onToolCall?: (tool: string, args: string) => void;
  onToolResult?: (tool: string, outcome: ToolOutcome) => void;
  onFallback?: (from: string, to: string, reason: string) => void;
  signal?: AbortSignal;
}

export type AgentRunFn = (agent: LlmAgent, prompt: string, hooks?: AgentRunHooks) => Promise<string>;

import type { LocalStreamBudgets } from '../models/types.js';

export interface InitiativeLike {
  initiativeId: string;
  workspaceRoot?: string;
  referenceArtifactIds?: string[];
}

export interface RunUsage {
  totalTokens: number;
  pricedUsd?: number;
  unpricedTokens?: number;
  byProvider?: Record<string, { totalTokens: number; calls: number }>;
  topAgents?: Array<{ agent: string; totalTokens: number; calls: number }>;
  reconCalls?: number;
  reconTokens?: number;
}

export interface RunReport {
  status: string;
  state?: string;
  mutatedFiles?: string[];
  summary?: string;
  usage?: RunUsage;
  pullRequest?: { branch: string; url?: string; note?: string; tier?: 'autonomous' | 'notify' | 'review'; tierReasons?: string[] };
  devOpsDeliverable?: {
    verificationResults?: Array<{ command: string; status: string; simulated?: boolean }>;
  };
}

export interface RunPlanSummary {
  archetype: string;
  activeAgents: string[];
  bypassedAgents: string[];
  reasoning: string;
}

export interface InitiativeApp<I extends InitiativeLike = InitiativeLike, R extends RunReport = RunReport> {
  parse(raw: unknown): { success: true; data: I } | { success: false; error: { issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> } };
  plan(initiative: I): RunPlanSummary;
  execute(ctx: NodeContext, initiative: I): Promise<R>;
  assignableAgents?(): string[];
  agentRoster?(): Array<{ name: string; description: string }>;
  planner?: LlmAgent;
  goalPlanner?: LlmAgent;
  humanApproval?: 'required' | 'none';
}

export type ServerEvent =
  | { type: 'log'; level: 'info' | 'warn' | 'error' | 'security'; component: string; message: string }
  | {
      type: 'node';
      name: string;
      kind: 'node' | 'agent';
      status: 'started' | 'completed' | 'failed';
      cached?: boolean;
      summary?: string;
      output?: string;
      prompt?: string;
    }
  | {
      type: 'tool';
      agent: string;
      tool: string;
      args: string;
      fullArgs?: string;
    }
  | {
      type: 'tool_result';
      agent: string;
      tool: string;
      ok: boolean;
      ms: number;
      detail: string;
      fullDetail?: string;
    }
  | {
      type: 'thought';
      state: 'AWAKE' | 'ALERT' | 'DREAMING' | 'MEDITATING' | 'EVOLVING';
      text: string;
      tone?: 'contemplative' | 'alert' | 'deliberate' | 'healing' | 'observing';
    };

export interface RunStore {
  initiative: unknown;
  state: Map<string, unknown>;
  memo: Map<string, string>;
  createdAt: number;
}

export interface ServerContextOptions {
  runId: string;
  store: RunStore;
  emit: (event: ServerEvent) => void;
  runAgent: AgentRunFn;
  verbose?: boolean;
  onCheckpoint?: () => void;
}
