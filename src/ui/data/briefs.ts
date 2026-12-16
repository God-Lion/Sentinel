/**
 * How the Board shows the briefs the local models prepared while nobody was talking to the system. Pure functions: the
 * wording lives here so it is tested without a browser.
 */
import type { BriefRisk, TaskBriefListing } from '../../core/board/types.js';

export interface RiskLabel {
  label: string;
  color: 'success' | 'warning' | 'error';
}

const RISKS: Record<BriefRisk, RiskLabel> = {
  low: { label: 'Low risk', color: 'success' },
  medium: { label: 'Medium risk', color: 'warning' },
  high: { label: 'High risk', color: 'error' },
};

export const riskLabel = (risk: BriefRisk): RiskLabel => RISKS[risk];

/** Said wherever a brief is shown: nobody has checked it, and a small model wrote it. */
export const BRIEF_DISCLAIMER = 'Written automatically by a local model while the system was quiet. Nobody has checked it: use it to decide, not as fact.';

/** What the chip on a card says: the risk, or that the brief no longer matches the task. */
export function chipFor(brief: Pick<TaskBriefListing, 'risk' | 'stale'>): { label: string; color: RiskLabel['color'] | 'default'; outlined: boolean } {
  if (brief.stale) return { label: 'Brief out of date', color: 'default', outlined: true };
  const { label, color } = riskLabel(brief.risk);
  return { label, color, outlined: false };
}

/** The briefs of the tasks the board still holds in the backlog or To Do, by task id. A task that has moved on needs no brief. */
export function briefsByTask(briefs: readonly TaskBriefListing[]): Record<string, TaskBriefListing> {
  const out: Record<string, TaskBriefListing> = {};
  for (const brief of briefs) if (brief.status === 'backlog' || brief.status === 'todo') out[brief.taskId] = brief;
  return out;
}

/** "3 min ago", "2 h ago", "4 d ago". */
export function ageText(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}
