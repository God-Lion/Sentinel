/**
 * Low-risk fast-path profile selector for Autopilot runs.
 *
 * When Autopilot starts a non-high-impact, path-scoped team task that matches low-risk criteria
 * (tests, docs, typos, lint/format, small fixes), routing it directly to a single executor agent
 * uses `application.ts`'s `assigned` workflow—skipping full multi-role deliberation (PM -> Architect ->
 * Engineer -> Reviewer) while keeping the sandbox, change policy, and quality/approval gates intact.
 *
 * Disabled via `PIPELINE_AUTOPILOT_FAST_PATH=off`. Preferred executor can be overridden with
 * `PIPELINE_FAST_PATH_AGENT`.
 */
import { normalizeScopePath } from './concurrency.js';
import type { TaskRecord } from './store_types.js';

const HIGH_RISK_KEYWORDS =
  /\b(architect(?:ure)?|redesign|migration|migrate|schema|security|auth(?:entication|orization)?|crypto(?:graphy)?|payment|billing|delete\s+all|drop\s+table|production\s+deploy|rewrite\s+entire)\b/i;

const LOW_RISK_KEYWORDS =
  /\b(fix|bugfix|typo|test|tests|unit\s+test|lint|format|docs?|readme|comment|rename|bump|chore|small|minor|guard|log(?:ging)?|cleanup|polish)\b/i;

const PREFERRED_EXECUTORS = ['software-engineer', 'engineer', 'coder', 'developer', 'writer'];

const MAX_FAST_PATH_DESCRIPTION_CHARS = 1500;

export interface FastPathDecision {
  eligible: boolean;
  agentId?: string;
  reason: string;
}

export function resolveFastPathAssignee(
  task: Pick<TaskRecord, 'title' | 'description' | 'highImpact' | 'assignee' | 'targetDirectory'>,
  availableAgents: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): FastPathDecision {
  if (/^(off|false|0|no)$/i.test(env.PIPELINE_AUTOPILOT_FAST_PATH?.trim() ?? '')) {
    return { eligible: false, reason: 'disabled by PIPELINE_AUTOPILOT_FAST_PATH' };
  }
  if (task.highImpact) {
    return { eligible: false, reason: 'task is marked high-impact' };
  }
  if (task.assignee?.kind === 'agent') {
    return { eligible: false, reason: 'task is already assigned to a specific agent' };
  }
  const scope = normalizeScopePath(task.targetDirectory);
  if (scope === '.') {
    return { eligible: false, reason: 'full-repo scope (`.`) requires full team deliberation' };
  }
  if (task.description.length > MAX_FAST_PATH_DESCRIPTION_CHARS) {
    return { eligible: false, reason: 'description exceeds fast-path size threshold' };
  }
  const combined = `${task.title}\n${task.description}`;
  if (HIGH_RISK_KEYWORDS.test(combined)) {
    return { eligible: false, reason: 'task mentions high-risk architectural or security scope' };
  }
  if (!LOW_RISK_KEYWORDS.test(combined)) {
    return { eligible: false, reason: 'task does not match low-risk fast-path signals' };
  }

  const override = env.PIPELINE_FAST_PATH_AGENT?.trim();
  const agentId =
    (override && availableAgents.includes(override) ? override : undefined) ??
    PREFERRED_EXECUTORS.find((id) => availableAgents.includes(id));
  if (!agentId) {
    return { eligible: false, reason: 'no eligible fast-path executor agent in profile' };
  }
  return { eligible: true, agentId, reason: `low-risk scoped task ('${scope}') routed directly to ${agentId}` };
}
