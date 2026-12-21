import * as path from 'path';
import { modelNameOf, resolveProvider } from '../models/index.js';
import type { InitiativeApp, RunUsage } from './types.js';
import type { UsageTotals } from '../telemetry/usage_meter.js';
import { costOfUsage, priceTableFromEnv } from '../config/pricing.js';
import type { AgentRunFn } from './agent_runner.js';
import type { ArtifactLookup } from './artifact_references.js';
import type { SuspendedRuns } from '../server/suspended_runs.js';

export interface ServiceOptions {
  app: InitiativeApp;
  runAgent?: AgentRunFn;
  allowedRoots?: string[];
  allowedRootsSetting?: string;
  suspendedTtlMs?: number;
  suspendedRuns?: SuspendedRuns;
  protectedPaths?: string[];
  artifactLookup?: ArtifactLookup;
  profile?: string;
}

export interface ApprovalDecisionInput {
  decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED';
  decidedBy?: string;
  justification?: string;
  guidance?: string;
  costLimit?: { usd: number; flatUsdPerMTok: number };
}

export function describeLlm(): { provider: string; model: string } {
  const provider = resolveProvider();
  return { provider, model: modelNameOf(provider) };
}

export const isSuspendedState = (st: unknown): boolean =>
  st === 'SUSPENDED_AWAITING_APPROVAL' ||
  st === 'SUSPENDED_AWAITING_CO_CEO_DECISION' ||
  st === 'SUSPENDED_AWAITING' ||
  st === 'AWAITING_APPROVAL';

export const resolveAssignedAgentRole = (initiative: unknown): string => {
  const assignee = (initiative as { assignee?: { kind?: string; agentId?: string } } | undefined)?.assignee;
  return assignee?.kind === 'agent' && assignee.agentId ? assignee.agentId : 'team';
};

export const failureUsage = new WeakMap<object, RunUsage>();

export const runUsageOf = (err: unknown): number | undefined =>
  err && typeof err === 'object' ? failureUsage.get(err)?.totalTokens : undefined;

export const runUsageDetailOf = (err: unknown): RunUsage | undefined =>
  err && typeof err === 'object' ? failureUsage.get(err) : undefined;

export interface RunSpendEvent {
  initiativeId: string;
  profile: string;
  status: string;
  usage: RunUsage;
  startedAt: number;
  finishedAt: number;
  unattended: boolean;
}

const spendListeners = new Set<(event: RunSpendEvent) => void>();

export function onRunSpend(listener: (event: RunSpendEvent) => void): () => void {
  spendListeners.add(listener);
  return () => void spendListeners.delete(listener);
}

export function announceSpend(event: RunSpendEvent): void {
  for (const listener of spendListeners) {
    try {
      listener(event);
    } catch {
      // Bookkeeping must never fail a run
    }
  }
}

export function summarizeUsage(usage: UsageTotals, env: NodeJS.ProcessEnv = process.env): RunUsage {
  const cost = costOfUsage(usage.byProvider, priceTableFromEnv(env));
  return {
    totalTokens: usage.totalTokens,
    pricedUsd: cost.pricedUsd,
    unpricedTokens: cost.unpricedTokens,
    byProvider: Object.fromEntries(
      Object.entries(usage.byProvider ?? {}).map(([k, v]) => [k, { totalTokens: v.totalTokens, calls: v.calls }])
    ),
    reconCalls: usage.reconCalls ?? 0,
    reconTokens: usage.reconTokens ?? 0,
    topAgents: Object.entries(usage.byAgent ?? {})
      .map(([agent, v]) => ({ agent, totalTokens: v.totalTokens, calls: v.calls }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 8),
  };
}

export const isWithin = (root: string, candidate: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
