/**
 * Permissions Seraph could suggest, from what the board has already seen.
 *
 * The evidence is runs that stopped at the approval gate, were approved, and then ended: how many, and whether any failed, were
 * rolled back or needed review. A profile earns a suggestion when enough of them went well and none went badly. A suggestion is only
 * a line for the owner to read, with the numbers behind it. Nothing here grants anything; the grant is made in the app, by a person.
 */
import type { BoardTask } from '../board/types.js';
import { within, type RiskAssessment } from './risk.js';
import type { GrantRisk } from './store.js';

const DAY_MS = 86_400_000;
export const PROPOSAL_WINDOW_DAYS = 30;

export interface TrustProposal {
  profile: string;
  /** Gated runs in the window that ended. */
  runs: number;
  clean: number;
  failed: number;
  neededReview: number;
  avgCostUsd: number;
  /** The highest risk any of those runs was rated. */
  maxRisk: GrantRisk;
  /** A little over the dearest of those runs: the most one run under the permission should be allowed to cost. */
  suggestedMaxRunUsd: number;
  suggestedDailyUsd: number;
  suggestedDays: number;
  /** What to say to the owner, with the evidence. */
  line: string;
}

export interface ProposalInput {
  tasks: readonly BoardTask[];
  /** Ids of the tasks that stopped at the gate. */
  gated: ReadonlySet<string>;
  /** Profiles that already have a permission in force. */
  covered: ReadonlySet<string>;
  assess: (task: BoardTask) => RiskAssessment;
  now: number;
  minRuns: number;
}

const finishedAt = (task: BoardTask): number => Date.parse(task.finishedAt ?? '') || 0;

export function buildProposals(input: ProposalInput): TrustProposal[] {
  const since = input.now - PROPOSAL_WINDOW_DAYS * DAY_MS;
  const byProfile = new Map<string, BoardTask[]>();
  for (const task of input.tasks) {
    if (!input.gated.has(task.id) || input.covered.has(task.app)) continue;
    if (task.status !== 'done' && task.status !== 'failed') continue;
    if (finishedAt(task) < since) continue;
    byProfile.set(task.app, [...(byProfile.get(task.app) ?? []), task]);
  }

  const proposals: TrustProposal[] = [];
  for (const [profile, tasks] of byProfile) {
    const failed = tasks.filter((t) => t.status === 'failed').length;
    const neededReview = tasks.filter((t) => t.status === 'done' && (t.result?.pullRequest?.tier === 'review' || t.result?.qualityGate?.passed === false)).length;
    const clean = tasks.length - failed - neededReview;
    if (tasks.length < input.minRuns || failed > 0 || neededReview > 0) continue;

    // The same rules that will judge the next run judge the past ones; the highest they reached is what a permission would have to cover
    let worst: 'low' | 'medium' | 'high' = 'low';
    for (const task of tasks) {
      const level = input.assess(task).level;
      if (level === 'high') worst = 'high';
      else if (level === 'medium' && worst === 'low') worst = 'medium';
    }
    if (!within(worst, 'medium')) continue;

    const avgCostUsd = tasks.reduce((sum, t) => sum + t.costUsd, 0) / tasks.length;
    const days = Math.max(1, new Set(tasks.map((t) => new Date(finishedAt(t)).toDateString())).size);
    const busiestDay = Math.max(1, ...[...new Set(tasks.map((t) => new Date(finishedAt(t)).toDateString()))].map((d) => tasks.filter((t) => new Date(finishedAt(t)).toDateString() === d).length));
    const dearest = Math.max(...tasks.map((t) => t.costUsd));
    const suggestedMaxRunUsd = Math.max(0.25, Math.ceil(dearest * 1.5 * 100) / 100);
    const suggestedDailyUsd = Math.max(1, Math.ceil(Math.max(suggestedMaxRunUsd, avgCostUsd * busiestDay * 2)));
    proposals.push({
      profile,
      runs: tasks.length,
      clean,
      failed,
      neededReview,
      avgCostUsd: Math.round(avgCostUsd * 100) / 100,
      maxRisk: worst === 'medium' ? 'medium' : 'low',
      suggestedMaxRunUsd,
      suggestedDailyUsd,
      suggestedDays: 7,
      line: `${profile} has run ${tasks.length} gated task${tasks.length === 1 ? '' : 's'} over ${days} day${days === 1 ? '' : 's'} with 0 failures, 0 rollbacks and nothing sent back for review (${worst} risk, about $${(Math.round(avgCostUsd * 100) / 100).toFixed(2)} each). You could let it go ahead on its own for a week: open Trust to set that up.`,
    });
  }
  return proposals.sort((a, b) => b.runs - a.runs);
}
