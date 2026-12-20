/**
 * Git attribution, branch naming, commit trailers, milestone tags, and ephemeral probe guards.
 *
 * Because SSH/signing standardizes the git author/committer identity around `synthetic-brain`,
 * per-agent attribution is encoded cleanly at the branch, commit trailer, and tag layers.
 */

export interface AgentAttribution {
  taskId: string;
  runId?: string;
  profile?: string;
  agentRole?: string;
  /** All agents that participated in the run (for multi-agent handoff trailers). */
  activeAgents?: readonly string[];
  /** Reviewer agents that evaluated or signed off on the run. */
  reviewers?: readonly string[];
}

export interface ParsedAgentTrailers {
  agentRole?: string;
  agentProfile?: string;
  pipelineRun?: string;
  boardTask?: string;
  coAuthoredBy: string[];
  reviewedBy: string[];
}

const PROBE_ID_RE = /(?:^|[-_/])(probe|builtin-probe|test-synthetic|synthetic-test)(?:$|[-_./0-9])/i;
const REVIEWER_ROLE_RE = /(?:review|audit|qa|security|gate)/i;

/** Sanitizes a segment for use in a git branch or tag name. */
export function slugifyGitSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
    .replace(/\.{2,}/g, '.');
  return cleaned || fallback;
}

/** True when a task/run id belongs to an ephemeral probe or synthetic self-test. */
export function isEphemeralProbeId(id: string | undefined): boolean {
  if (!id) return false;
  return PROBE_ID_RE.test(id.trim());
}

/** True when a git branch name belongs to an ephemeral probe or synthetic test. */
export function isProbeBranch(branch: string | undefined): boolean {
  if (!branch) return false;
  const trimmed = branch.trim();
  if (/^probe\//i.test(trimmed)) return true;
  if (/^agent\/test-synthetic/i.test(trimmed)) return true;
  const leaf = trimmed.split('/').pop() ?? trimmed;
  return isEphemeralProbeId(leaf.replace(/^task-/i, ''));
}

/**
 * The quarantined namespace agents branch under. It is a namespace, not a branch: git cannot have both
 * `dev/agents/sandbox` and `dev/agents/sandbox/<id>` as refs (a ref is either a file or a directory), so the
 * shared integration branch is `dev/agents/sandbox/integration` and runs get `dev/agents/sandbox/<taskId>`.
 */
export const SANDBOX_NAMESPACE = 'dev/agents/sandbox';

/** The shared branch runs merge into (serialized by the engine; never pushed to directly by an agent). */
export const SANDBOX_INTEGRATION_BRANCH = `${SANDBOX_NAMESPACE}/integration`;

/** True for anything inside the sandbox namespace, including the integration branch. */
export function isSandboxBranch(branch: string | undefined): boolean {
  if (!branch) return false;
  return branch.trim().startsWith(`${SANDBOX_NAMESPACE}/`);
}

/** True for a run's own branch under the sandbox (not the integration branch itself). */
export function isSandboxRunBranch(branch: string | undefined): boolean {
  const trimmed = branch?.trim();
  return !!trimmed && trimmed.startsWith(`${SANDBOX_NAMESPACE}/`) && trimmed !== SANDBOX_INTEGRATION_BRANCH;
}

/** A run branch in the sandbox: `dev/agents/sandbox/<taskId>[-<runId>]`. The task id keeps its case; only the run suffix is slugified. */
export function formatSandboxBranch(input: { taskId: string; runId?: string }): string {
  const task = input.taskId.trim().replace(/[^A-Za-z0-9._-]+/g, '-') || 'task';
  const run = input.runId ? `-${slugifyGitSegment(input.runId, 'run')}` : '';
  return `${SANDBOX_NAMESPACE}/${task}${run}`;
}

/** Branches an agent must never write to directly, whatever the command. */
export function isProtectedIntegrationBranch(branch: string | undefined): boolean {
  if (!branch) return false;
  const trimmed = branch.trim();
  return /^(?:main|master|trunk)$/i.test(trimmed) || /^release\//i.test(trimmed) || /^hotfix\//i.test(trimmed);
}

/**
 * Why an agent may not write `branch` for `action`, or undefined when it may. Pure policy: callers decide how to
 * raise it (a ServiceError in the engine, a refusal in a tool). Probe branches stay allowed for synthetic runs.
 */
export function branchWriteViolation(branch: string | undefined, action: 'create' | 'merge' | 'push' | 'delete' = 'create'): string | undefined {
  const trimmed = branch?.trim();
  if (!trimmed) return `Refusing to ${action}: the branch name is empty.`;
  if (isProtectedIntegrationBranch(trimmed)) {
    return `Refusing to ${action} protected branch \`${trimmed}\`: agents work under \`${SANDBOX_NAMESPACE}\`.`;
  }
  if (isProbeBranch(trimmed) || isSandboxBranch(trimmed)) return undefined;
  return `Refusing to ${action} \`${trimmed}\`: agent branches live under \`${SANDBOX_NAMESPACE}\`.`;
}

/** True when a branch is a valid, scoped agent work branch (and never a probe branch). */
export function isScopedAgentBranch(branch: string | undefined): boolean {
  if (!branch || isProbeBranch(branch)) return false;
  const trimmed = branch.trim();
  // Sandbox run branches: dev/agents/sandbox/<taskId>[-<runId>]
  if (isSandboxRunBranch(trimmed)) return true;
  // Legacy: agent/task-<id>
  if (/^agent\/task-[^/\s]+$/i.test(trimmed)) return true;
  // Attributed: agent/<profile>/<agent-slug>/<task-id>
  if (/^agent\/[^/\s]+\/[^/\s]+\/[^/\s]+$/i.test(trimmed)) return true;
  return false;
}

/** Extracts the task id from `dev/agents/sandbox/<id>`, `agent/task-<id>`, `agent/<profile>/<agent>/<id>`, or `probe/<id>`. */
export function extractTaskIdFromBranch(branch: string): string {
  const trimmed = branch.trim();
  if (/^agent\/task-/i.test(trimmed)) return trimmed.replace(/^agent\/task-/i, '');
  if (/^probe\//i.test(trimmed)) return trimmed.replace(/^probe\//i, '');
  const parts = trimmed.split('/');
  const leaf = parts[parts.length - 1] ?? trimmed;
  if (isSandboxRunBranch(trimmed)) {
    // A run branch may carry a run suffix, but a task id is the TASK-<alnum> prefix.
    const taskId = /^(TASK-[A-Z0-9]+)/i.exec(leaf)?.[1];
    if (taskId) return taskId;
  }
  return leaf;
}

/**
 * Formats a git branch name for a run:
 * - Probes/synthetic runs: `probe/<id>`
 * - Attributed runs (when profile + agentRole are known): `agent/<profile>/<agent-slug>/<taskId>`
 * - Fallback: `agent/task-<taskId>`
 */
export function formatAgentBranch(input: { taskId: string; profile?: string; agentRole?: string }): string {
  const taskId = input.taskId.trim();
  if (isEphemeralProbeId(taskId)) {
    return `probe/${slugifyGitSegment(taskId, 'probe')}`;
  }
  if (input.profile && input.agentRole) {
    const profileSlug = slugifyGitSegment(input.profile, 'default');
    const roleSlug = slugifyGitSegment(input.agentRole, 'team');
    return `agent/${profileSlug}/${roleSlug}/${taskId}`;
  }
  return `agent/task-${taskId}`;
}

/** Formats a milestone git tag for a completed, pushed run: `agent/<agent-slug>/<taskId>/<runId>`. */
export function formatAgentTag(input: { taskId: string; agentRole?: string; runId?: string }): string {
  const roleSlug = slugifyGitSegment(input.agentRole, 'team');
  const taskSlug = input.taskId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-') || 'task';
  const runSlug = slugifyGitSegment(input.runId, 'run');
  return `agent/${roleSlug}/${taskSlug}/${runSlug}`;
}

/** Builds a commit message with structured agent attribution trailers and multi-agent handoff credits. */
export function formatAttributedCommitMessage(title: string, attribution: AgentAttribution, authorEmail = 'synthetic-brain@users.noreply.github.com'): string {
  const primaryRole = attribution.agentRole?.trim() || attribution.activeAgents?.[0]?.trim() || 'team';
  const cleanTitle = (title || '').replace(/\s+/g, ' ').trim();
  const baseSubject = cleanTitle || `Auto-generated changes for task ${attribution.taskId}`;
  const subject = `[${primaryRole}] ${baseSubject}`.slice(0, 120);

  const trailers: string[] = [`Agent-Role: ${primaryRole}`];
  if (attribution.profile?.trim()) trailers.push(`Agent-Profile: ${attribution.profile.trim()}`);
  if (attribution.runId?.trim()) trailers.push(`Pipeline-Run: ${attribution.runId.trim()}`);
  trailers.push(`Board-Task: ${attribution.taskId.trim()}`);

  const seenCoAuthors = new Set<string>([primaryRole.toLowerCase()]);
  const seenReviewers = new Set<string>();

  for (const reviewer of attribution.reviewers ?? []) {
    const name = reviewer.trim();
    if (!name || seenReviewers.has(name.toLowerCase())) continue;
    seenReviewers.add(name.toLowerCase());
    trailers.push(`Reviewed-by: ${name} <${authorEmail}>`);
  }

  for (const agent of attribution.activeAgents ?? []) {
    const name = agent.trim();
    const key = name.toLowerCase();
    if (!name || seenCoAuthors.has(key)) continue;
    seenCoAuthors.add(key);
    if (REVIEWER_ROLE_RE.test(name) && !seenReviewers.has(key)) {
      seenReviewers.add(key);
      trailers.push(`Reviewed-by: ${name} <${authorEmail}>`);
    } else if (!seenReviewers.has(key)) {
      trailers.push(`Co-authored-by: ${name} <${authorEmail}>`);
    }
  }

  return `${subject}\n\n${trailers.join('\n')}`;
}

/** Parses structured agent trailers back out of a commit message. */
export function parseAgentTrailers(message: string): ParsedAgentTrailers {
  const parsed: ParsedAgentTrailers = { coAuthoredBy: [], reviewedBy: [] };
  for (const rawLine of message.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^([A-Za-z-]+):\s*(.+)$/);
    if (!match) continue;
    const [, key, value] = match;
    switch (key.toLowerCase()) {
      case 'agent-role':
        parsed.agentRole = value.trim();
        break;
      case 'agent-profile':
        parsed.agentProfile = value.trim();
        break;
      case 'pipeline-run':
        parsed.pipelineRun = value.trim();
        break;
      case 'board-task':
        parsed.boardTask = value.trim();
        break;
      case 'co-authored-by':
        parsed.coAuthoredBy.push(value.trim());
        break;
      case 'reviewed-by':
        parsed.reviewedBy.push(value.trim());
        break;
    }
  }
  return parsed;
}
