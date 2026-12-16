import type { BoardLauncher, BoardLaunchResult } from '../../src/core/board/service.js';
import { ServiceError } from '../../src/core/server/initiative_service.js';
import type { RunReport } from '../../src/core/server/app.js';
import type { FollowUpPlan, GoalPlan } from '../../src/core/app/handoffs.js';

/** A launcher whose runs the test finishes by hand, so every state a run goes through can be looked at. */
export class FakeLauncher implements BoardLauncher {
  held = new Set<string>();
  launched: Array<{ initiative: Record<string, unknown>; decision?: unknown; options?: { unattended?: boolean } }> = [];
  /** Runs the board asked to stop. With `honourCancel` the run then ends, cancelled, as the real service's does. */
  cancelled: string[] = [];
  honourCancel = false;
  private pending = new Map<string, (result: BoardLaunchResult) => void>();
  cancelAnswer: 'CANCELLING' | 'CANCELLED' | 'none' = 'CANCELLING';
  invalid: string | undefined;
  /** What the planner is asked, and how it answers (by default it proposes nothing). */
  asked: Array<{ app: string; prompt: string; workspaceRoot?: string }> = [];
  planner: ((prompt: string) => Promise<{ plan: FollowUpPlan; totalTokens: number } | undefined>) | undefined;
  planFollowUps = async (app: string, prompt: string, workspaceRoot?: string) => {
    this.asked.push({ app, prompt, workspaceRoot });
    return this.planner?.(prompt);
  };

  /** What the goal planner is asked, and how it answers (by default there is none, like an application without one). */
  goalAsked: Array<{ app: string; prompt: string; workspaceRoot?: string }> = [];
  goalPlanner: ((prompt: string) => Promise<{ plan: GoalPlan; totalTokens: number } | undefined>) | undefined;
  planGoal = async (app: string, prompt: string, workspaceRoot?: string) => {
    this.goalAsked.push({ app, prompt, workspaceRoot });
    return this.goalPlanner?.(prompt);
  };

  defaultApp = () => 'godlion';
  /** Applications declared to work without a Co-CEO gate. */
  ungated = new Set<string>();
  /** Runs executing that the board did not start. */
  others = 0;
  hasGate = (app: string) => !this.ungated.has(app);
  activeRuns = () => this.others;
  assignable = ['code-reviewer', 'software-engineer'];
  assignableAgents = (_app: string) => this.assignable;
  validate(_app: string, _initiative: Record<string, unknown>) {
    if (this.invalid) throw new ServiceError(400, this.invalid);
  }
  isActive = (id: string) => this.held.has(id);
  launch(_app: string, initiative: Record<string, unknown>, decision?: unknown, options?: { unattended?: boolean }) {
    const id = String(initiative.initiativeId);
    this.launched.push({ initiative, decision, options });
    this.held.add(id);
    return new Promise<BoardLaunchResult>((resolve) => this.pending.set(id, resolve));
  }
  cancel(id: string) {
    if (this.cancelAnswer === 'none') throw new ServiceError(404, 'not held');
    if (this.cancelAnswer === 'CANCELLED') this.held.delete(id);
    this.cancelled.push(id);
    if (this.honourCancel) this.finish(id, { error: Object.assign(new Error('Run cancelled'), { name: 'RunCancelledError' }) });
    return { status: this.cancelAnswer };
  }
  /** Ends the run the board started for `id`. A suspended report keeps the initiative held, like the real service. */
  finish(id: string, result: Partial<BoardLaunchResult> & { report?: Partial<RunReport> & Record<string, unknown> }) {
    const resolve = this.pending.get(id);
    if (!resolve) throw new Error(`no run of ${id} is pending`);
    this.pending.delete(id);
    const status = result.report?.status;
    const isSuspended = status === 'SUSPENDED_AWAITING_APPROVAL' || status === 'AWAITING_APPROVAL';
    if (!isSuspended) this.held.delete(id);
    resolve({ events: [], ...result } as BoardLaunchResult);
  }
}

