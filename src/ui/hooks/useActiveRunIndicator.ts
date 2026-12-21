import { useEffect } from 'react';
import { useAgentPipelineStore } from './useAgentPipelineStore.js';
import { useTaskBoardStore, type BoardTask } from './useTaskBoardStore.js';
import { useNow } from './useNow.js';
import { resolveActiveAgent, type ActiveAgentInfo } from '../data/activeAgent.js';
import { getActiveProfile } from '../services/apiClient.js';

export interface PersistedActiveRun {
  taskId: string;
  taskTitle: string;
  agentName: string;
  agentNames: string[];
  model?: string;
  stageName: string;
  nextStageName?: string;
  step: number;
  totalSteps: number;
  startedAt: number;
  updatedAt: number;
}

export interface ActiveRunIndicator {
  active: boolean;
  taskId?: string;
  taskTitle?: string;
  agentName: string;
  agentNames: string[];
  model?: string;
  stageName: string;
  nextStageName?: string;
  step: number;
  totalSteps: number;
  stepId?: string;
  startedAt: number;
  elapsedMs: number;
  lastTool?: { tool: string; args: string };
  source: ActiveAgentInfo['source'] | 'session-cache';
}

const STORAGE_PREFIX = 'studio-active-run:';

export function activeRunStorageKey(profile = getActiveProfile() || 'default'): string {
  return `${STORAGE_PREFIX}${profile}`;
}

export function readPersistedActiveRun(profile?: string): PersistedActiveRun | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(activeRunStorageKey(profile));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedActiveRun>;
    if (!parsed || typeof parsed.taskId !== 'string' || typeof parsed.agentName !== 'string') return null;
    return {
      taskId: parsed.taskId,
      taskTitle: parsed.taskTitle ?? '',
      agentName: parsed.agentName,
      agentNames: Array.isArray(parsed.agentNames) && parsed.agentNames.length ? parsed.agentNames : [parsed.agentName],
      ...(parsed.model ? { model: parsed.model } : {}),
      stageName: parsed.stageName ?? 'Working',
      step: Number.isFinite(parsed.step) ? Number(parsed.step) : 1,
      totalSteps: Number.isFinite(parsed.totalSteps) ? Number(parsed.totalSteps) : 0,
      startedAt: Number.isFinite(parsed.startedAt) ? Number(parsed.startedAt) : Date.now(),
      updatedAt: Number.isFinite(parsed.updatedAt) ? Number(parsed.updatedAt) : Date.now(),
    };
  } catch {
    return null;
  }
}

export function writePersistedActiveRun(run: PersistedActiveRun | null, profile?: string): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const key = activeRunStorageKey(profile);
    if (!run) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(run));
    }
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

/**
 * Single source of truth for the active-run / active-agent indicator shared by:
 * - Top AppBar pill (`App.tsx`)
 * - Board status banner (`BoardScreen.tsx`)
 * - In Progress Kanban card (`BoardScreen.tsx`)
 *
 * Persists the last-known active run to `sessionStorage` (keyed by profile) so focus loss,
 * tab switches, or reconnects never blank the badge before the server confirms completion.
 */
export function useActiveRunIndicator(targetTask?: BoardTask | null): ActiveRunIndicator {
  const tasks = useTaskBoardStore((s) => s.tasks);
  const syncState = useTaskBoardStore((s) => s.syncState);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const activeInitiative = useAgentPipelineStore((s) => s.activeInitiative);
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const agentRuns = useAgentPipelineStore((s) => s.agentRuns);
  const catalog = useAgentPipelineStore((s) => s.catalog);
  const logs = useAgentPipelineStore((s) => s.logs);

  const runningTask = targetTask !== undefined
    ? (targetTask && targetTask.status === 'running' ? targetTask : null)
    : (tasks.find((t) => t.status === 'running') ?? null);

  const cached = readPersistedActiveRun();
  const isBoardRunning = Boolean(runningTask);
  const isPipelineRunning = executionState === 'running' && (targetTask === undefined || targetTask?.status === 'running');
  // Keep cached active run visible only while the board is still hydrating (syncState !== 'ready') or pipeline is running
  const canUseCache = Boolean(
    cached &&
    (targetTask === undefined || targetTask?.id === cached.taskId) &&
    (isBoardRunning || isPipelineRunning || syncState !== 'ready')
  );

  const active = isBoardRunning || isPipelineRunning || canUseCache;
  const now = useNow(active);

  const finished = dagNodes.filter((n) => n.status === 'completed').length;
  const current = dagNodes.find((n) => n.status === 'running') ?? dagNodes.find((n) => n.status === 'idle');
  const working = Object.values(agentRuns).filter((r) => r.status === 'running');
  const lastTool = working.flatMap((r) => r.toolCalls).sort((a, b) => b.at - a.at)[0];

  const resolved = active
    ? resolveActiveAgent({
        dagNodes,
        agentRuns,
        catalog,
        logs,
        task: runningTask ?? (activeInitiative ? { status: 'running', startedAt: undefined, assignee: null } : null),
      })
    : null;

  const taskId = runningTask?.id ?? activeInitiative?.initiativeId ?? cached?.taskId;
  const taskTitle = runningTask?.title ?? activeInitiative?.title ?? cached?.taskTitle;
  const totalSteps = dagNodes.length || cached?.totalSteps || 0;
  const step = dagNodes.length > 0 ? Math.min(finished + 1, dagNodes.length) : (cached?.step ?? 1);
  const stageName = current?.name ?? cached?.stageName ?? 'Working';
  const currentIdx = current ? dagNodes.findIndex((n) => n.id === current.id) : -1;
  const nextStageName = currentIdx >= 0 && currentIdx + 1 < dagNodes.length ? dagNodes[currentIdx + 1].name : undefined;

  // Prefer live resolved agent over cache; fall back to cached agent name when re-hydrating
  const useResolved = Boolean(resolved && (resolved.source === 'live-agent' || resolved.source === 'live-node' || !cached || cached.taskId !== taskId));
  const agentName = useResolved && resolved
    ? resolved.name
    : (cached && cached.taskId === taskId ? cached.agentName : resolved?.name ?? stageName);
  const agentNames = useResolved && resolved
    ? resolved.names
    : (cached && cached.taskId === taskId ? cached.agentNames : resolved?.names ?? [agentName]);
  const model = (useResolved ? resolved?.model : cached?.model) ?? resolved?.model;
  const source: ActiveRunIndicator['source'] = useResolved && resolved
    ? resolved.source
    : (cached && cached.taskId === taskId ? 'session-cache' : resolved?.source ?? 'none');
  const startedAt =
    (useResolved ? resolved?.startedAt : undefined) ??
    (runningTask?.startedAt ? new Date(runningTask.startedAt).getTime() : undefined) ??
    cached?.startedAt ??
    now;

  const agentNamesKey = agentNames.join('\0');
  // Persist while active; clear only on confirmed idle (board synced with zero running tasks and pipeline not running)
  useEffect(() => {
    if ((isBoardRunning || isPipelineRunning) && taskId && agentName) {
      writePersistedActiveRun({
        taskId,
        taskTitle: taskTitle ?? '',
        agentName,
        agentNames: agentNamesKey ? agentNamesKey.split('\0') : [agentName],
        ...(model ? { model } : {}),
        stageName,
        step,
        totalSteps,
        startedAt,
        updatedAt: Date.now(),
      });
    } else if (syncState === 'ready' && !isBoardRunning && executionState !== 'running') {
      writePersistedActiveRun(null);
    }
  }, [isBoardRunning, isPipelineRunning, syncState, executionState, taskId, taskTitle, agentName, agentNamesKey, model, stageName, step, totalSteps, startedAt]);

  return {
    active,
    taskId,
    taskTitle,
    agentName,
    agentNames,
    model,
    stageName,
    nextStageName,
    step,
    totalSteps,
    stepId: current?.id,
    startedAt,
    elapsedMs: active ? Math.max(0, now - startedAt) : 0,
    lastTool,
    source,
  };
}
