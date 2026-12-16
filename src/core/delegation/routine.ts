/**
 * Event-Driven Threaded Routine Orchestrator.
 *
 * Coordinates multi-agent routines across conversation threads, managing
 * context passing, template variable rendering, and step handoffs.
 */
import type {
  ThreadedRoutine,
  RoutineExecutionResult,
} from './types.js';
import { ThreadManager, getSharedThreadManager } from './conversation.js';
import { DelegationManager, getSharedDelegationManager } from './delegation_protocol.js';

export class RoutineExecutor {
  private readonly threadManager: ThreadManager;
  private readonly delegationManager: DelegationManager;

  constructor(
    threadManager: ThreadManager = getSharedThreadManager(),
    delegationManager: DelegationManager = getSharedDelegationManager()
  ) {
    this.threadManager = threadManager;
    this.delegationManager = delegationManager;
  }

  /**
   * Executes a multi-agent routine within an isolated conversation thread.
   */
  async executeRoutine(
    routine: ThreadedRoutine,
    initialContext: Record<string, unknown> = {}
  ): Promise<RoutineExecutionResult> {
    const startTime = Date.now();

    // 1. Initialize dedicated thread for the routine
    const thread = this.threadManager.createThread({
      title: `Routine: ${routine.name}`,
      participants: routine.participants,
      initialContext,
    });

    this.threadManager.postMessage(thread.threadId, {
      sender: 'orchestrator',
      kind: 'handshake',
      content: `Starting multi-agent routine: ${routine.name}`,
      payload: { routineId: routine.id, stepsCount: routine.steps.length },
    });

    let turnsExecuted = 0;
    const maxTurns = routine.maxTurns ?? routine.steps.length * 2;

    try {
      for (const step of routine.steps) {
        if (turnsExecuted >= maxTurns) {
          throw new Error(`Routine "${routine.name}" reached max turn limit (${maxTurns})`);
        }

        // Render template variables from thread context
        const renderedPrompt = this.renderTemplate(step.promptTemplate, thread.context);

        // Dispatch step via delegation manager
        const res = await this.delegationManager.delegateTask({
          fromAgent: 'orchestrator',
          toAgent: step.agent,
          task: `${step.action}: ${renderedPrompt}`,
          input: thread.context,
          threadId: thread.threadId,
        });

        turnsExecuted++;

        if (!res.success) {
          throw new Error(`Routine step "${step.id}" failed on agent "${step.agent}": ${res.error}`);
        }

        // Store output into thread context
        if (step.outputKey) {
          this.threadManager.updateContext(thread.threadId, {
            [step.outputKey]: res.output,
          });
        }
      }

      this.threadManager.resolveThread(thread.threadId, `All ${routine.steps.length} steps completed successfully`);

      return {
        routineId: routine.id,
        threadId: thread.threadId,
        success: true,
        finalContext: thread.context,
        turnsExecuted,
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      this.threadManager.postMessage(thread.threadId, {
        sender: 'orchestrator',
        kind: 'escalation',
        content: `Routine failed: ${err?.message || err}`,
      });

      return {
        routineId: routine.id,
        threadId: thread.threadId,
        success: false,
        finalContext: thread.context,
        turnsExecuted,
        durationMs: Date.now() - startTime,
        error: err?.message || String(err),
      };
    }
  }

  private renderTemplate(template: string, context: Record<string, unknown>): string {
    return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key) => {
      const val = context[key];
      if (val === undefined || val === null) return '';
      if (typeof val === 'object') return JSON.stringify(val);
      return String(val);
    });
  }
}

/** Singleton shared routine executor */
let sharedRoutineExecutor: RoutineExecutor | undefined;

export function getSharedRoutineExecutor(): RoutineExecutor {
  if (!sharedRoutineExecutor) {
    sharedRoutineExecutor = new RoutineExecutor();
  }
  return sharedRoutineExecutor;
}
