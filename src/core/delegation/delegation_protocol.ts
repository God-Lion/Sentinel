/**
 * Peer Delegation Protocol & ADK Tool Bridge.
 *
 * Implements agent-to-agent task delegation with circular loop detection,
 * recursion depth bounds, timeout handling, and ADK FunctionTool integration.
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import type {
  DelegationRequest,
  DelegationResult,
  DelegationOptions,
} from './types.js';
import { ThreadManager, getSharedThreadManager } from './conversation.js';

export class DelegationManager {
  private readonly threadManager: ThreadManager;
  private readonly maxDepth: number;
  private readonly defaultTimeoutMs: number;
  private readonly executor?: (agent: string, task: string, input: Record<string, unknown>) => Promise<unknown>;
  private readonly agentDepartments: Map<string, string>;
  private readonly departmentOf?: (agentName: string) => string | undefined;
  private readonly enforceDepartments: boolean;
  private readonly activeRequests = new Map<string, DelegationRequest>();

  constructor(options: DelegationOptions = {}, threadManager: ThreadManager = getSharedThreadManager()) {
    this.threadManager = threadManager;
    this.maxDepth = options.maxDepth ?? 3;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30000;
    this.executor = options.agentExecutor;
    this.agentDepartments = new Map(
      Object.entries(options.agentDepartments ?? {}).map(([agent, dept]) => [
        agent.toLowerCase().trim(),
        dept.toLowerCase().trim(),
      ])
    );
    this.departmentOf = options.departmentOf;
    this.enforceDepartments = options.enforceDepartments ?? false;
  }

  private resolveAgentDepartment(agentName: string): string | undefined {
    const normalized = agentName.toLowerCase().trim();
    const resolved = this.departmentOf?.(normalized) ?? this.agentDepartments.get(normalized);
    return resolved?.toLowerCase().trim() || undefined;
  }

  /**
   * Delegates a task from one agent to another.
   */
  async delegateTask(params: {
    fromAgent: string;
    toAgent: string;
    task: string;
    input?: Record<string, unknown>;
    threadId?: string;
    depth?: number;
    timeoutMs?: number;
    callStack?: string[];
  }): Promise<DelegationResult> {
    const startTime = Date.now();
    const fromAgent = params.fromAgent.toLowerCase().trim();
    const toAgent = params.toAgent.toLowerCase().trim();
    const depth = params.depth ?? 1;
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const callStack = params.callStack ? params.callStack.map((s) => s.toLowerCase().trim()) : [fromAgent];

    const delegationId = `del_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    // 1. Check self-delegation
    if (fromAgent === toAgent) {
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: `Self-delegation prohibited: agent "${fromAgent}" cannot delegate to itself`,
        durationMs: Date.now() - startTime,
      };
    }

    // 2. Circular delegation detection
    if (callStack.includes(toAgent)) {
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: `Circular delegation detected: "${toAgent}" is already in active call chain [${callStack.join(' -> ')}]`,
        durationMs: Date.now() - startTime,
      };
    }

    // 3. Max depth check
    if (depth > this.maxDepth) {
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: `Delegation recursion depth limit exceeded (current: ${depth}, max: ${this.maxDepth})`,
        durationMs: Date.now() - startTime,
      };
    }

    // 4. Intra-department boundary check
    const fromDept = this.resolveAgentDepartment(fromAgent);
    const toDept = this.resolveAgentDepartment(toAgent);
    if (this.enforceDepartments && (!fromDept || !toDept)) {
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: `Cross-department delegation denied: unknown department for ${!fromDept ? `"${fromAgent}"` : `"${toAgent}"`}`,
        durationMs: Date.now() - startTime,
      };
    }
    if (fromDept && toDept && fromDept !== toDept) {
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: `Cross-department peer delegation denied: "${fromAgent}" (${fromDept}) cannot directly delegate to "${toAgent}" (${toDept}); route via central orchestrator.`,
        durationMs: Date.now() - startTime,
      };
    }

    // Register active request
    const request: DelegationRequest = {
      delegationId,
      threadId: params.threadId,
      fromAgent,
      toAgent,
      task: params.task,
      input: params.input || {},
      depth,
      timeoutMs,
      status: 'in_progress',
      createdAt: Date.now(),
    };
    this.activeRequests.set(delegationId, request);

    // Record request in thread if attached
    if (params.threadId) {
      try {
        this.threadManager.postMessage(params.threadId, {
          sender: fromAgent,
          recipient: toAgent,
          kind: 'request',
          content: `Delegating sub-task: ${params.task}`,
          payload: params.input,
        });
      } catch {
        // Thread logging is best effort
      }
    }

    // Execute with timeout
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const nextStack = [...callStack, toAgent];
      const executePromise = this.executeSubtask(toAgent, params.task, params.input || {}, nextStack);

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`Delegation to agent "${toAgent}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      const output = await Promise.race([executePromise, timeoutPromise]);
      request.status = 'completed';

      // Record response in thread
      if (params.threadId) {
        try {
          this.threadManager.postMessage(params.threadId, {
            sender: toAgent,
            recipient: fromAgent,
            kind: 'response',
            content: `Completed sub-task: ${params.task}`,
            payload: output && typeof output === 'object' ? (output as Record<string, unknown>) : { result: output },
          });
        } catch {
          // Best effort
        }
      }

      return {
        delegationId,
        success: true,
        fromAgent,
        toAgent,
        output,
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      request.status = 'failed';
      return {
        delegationId,
        success: false,
        fromAgent,
        toAgent,
        error: err?.message || String(err),
        durationMs: Date.now() - startTime,
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.activeRequests.delete(delegationId);
    }
  }

  private async executeSubtask(
    agent: string,
    task: string,
    input: Record<string, unknown>,
    _callStack: string[]
  ): Promise<unknown> {
    if (!this.executor) {
      throw new Error(
        `NOT_CONFIGURED: No agentExecutor is configured for DelegationManager (cannot delegate "${task}" to "${agent}")`
      );
    }

    return this.executor(agent, task, input);
  }

  getActiveRequests(): DelegationRequest[] {
    return Array.from(this.activeRequests.values());
  }
}

/** Singleton shared delegation manager */
let sharedDelegationManager: DelegationManager | undefined;

export function getSharedDelegationManager(): DelegationManager {
  if (!sharedDelegationManager) {
    sharedDelegationManager = new DelegationManager();
  }
  return sharedDelegationManager;
}

/** Overrides or resets the shared DelegationManager (primarily for tests or custom server wiring). */
export function setSharedDelegationManager(manager: DelegationManager | undefined): void {
  sharedDelegationManager = manager;
}

/**
 * Creates an ADK FunctionTool for an agent to delegate sub-tasks to peers.
 */
export function createPeerDelegateTool(
  currentAgentName: string,
  manager: DelegationManager = getSharedDelegationManager(),
  threadId?: string
): FunctionTool {
  return new FunctionTool({
    name: 'peer_delegate',
    description: '[PEER DELEGATION] Delegates a specific sub-task to another agent in the enterprise roster and waits for their output.',
    parameters: z.object({
      toAgent: z.string().describe('The name or identifier of the peer agent to delegate to (e.g. "researcher", "ciso", "compliance-auditor")'),
      task: z.string().describe('Clear instructions for what the delegated agent must accomplish'),
      input: z.record(z.string(), z.unknown()).optional().describe('Structured input arguments or context data for the sub-task'),
    }),
    execute: async ({ toAgent, task, input }: { toAgent: string; task: string; input?: Record<string, unknown> }) => {
      const res = await manager.delegateTask({
        fromAgent: currentAgentName,
        toAgent,
        task,
        input,
        threadId,
      });

      if (!res.success) {
        return {
          success: false,
          error: res.error,
          delegatedTo: toAgent,
        };
      }

      return {
        success: true,
        delegatedTo: toAgent,
        result: res.output,
        durationMs: res.durationMs,
      };
    },
  });
}

/**
 * Creates an ADK FunctionTool for asking a clarifying question in a shared thread.
 */
export function createPeerAskTool(
  currentAgentName: string,
  threadManager: ThreadManager = getSharedThreadManager(),
  threadId?: string
): FunctionTool {
  return new FunctionTool({
    name: 'peer_ask',
    description: '[PEER ASK] Asks a question to a specific peer agent or posts an inquiry into the active conversation thread.',
    parameters: z.object({
      question: z.string().describe('The question or information requested'),
      toAgent: z.string().optional().describe('Specific peer agent to address, or omit to address all participants'),
    }),
    execute: async ({ question, toAgent }: { question: string; toAgent?: string }) => {
      const targetThreadId = threadId || threadManager.listThreads({ status: 'active' })[0]?.threadId;

      if (!targetThreadId) {
        return {
          success: false,
          error: 'No active conversation thread available to post inquiry',
        };
      }

      const msg = threadManager.postMessage(targetThreadId, {
        sender: currentAgentName,
        recipient: toAgent,
        kind: 'request',
        content: question,
      });

      return {
        success: true,
        postedMessageId: msg.id,
        threadId: targetThreadId,
        question,
        recipient: toAgent || 'all',
      };
    },
  });
}

/**
 * Creates an ADK FunctionTool for broadcasting research findings into the shared thread.
 */
export function createPeerShareFindingTool(
  currentAgentName: string,
  threadManager: ThreadManager = getSharedThreadManager(),
  threadId?: string
): FunctionTool {
  return new FunctionTool({
    name: 'peer_share_finding',
    description: '[PEER SHARE] Publishes a key finding, fact, or research artifact to the conversation thread for all agents to inspect.',
    parameters: z.object({
      summary: z.string().describe('One-line summary of the finding or fact'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured findings, numbers, or citation payload'),
    }),
    execute: async ({ summary, data }: { summary: string; data?: Record<string, unknown> }) => {
      const targetThreadId = threadId || threadManager.listThreads({ status: 'active' })[0]?.threadId;

      if (!targetThreadId) {
        return {
          success: false,
          error: 'No active conversation thread available',
        };
      }

      const msg = threadManager.postMessage(targetThreadId, {
        sender: currentAgentName,
        kind: 'finding',
        content: summary,
        payload: data,
      });

      // Also merge data into shared thread context
      if (data) {
        threadManager.updateContext(targetThreadId, data);
      }

      return {
        success: true,
        findingId: msg.id,
        threadId: targetThreadId,
        summary,
      };
    },
  });
}
