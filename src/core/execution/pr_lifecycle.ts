/**
 * The end of a run in an ephemeral worktree: stage what the run changed, commit it, push the branch and open a pull request.
 * Each step degrades on its own: no git identity gets a fallback one, a push that cannot happen leaves the commit on the local
 * branch (a warning, not a failure), and a missing `gh` leaves a pushed branch without a pull request.
 */
import { execFile } from 'child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'util';
import { commitStaged, hasStagedChanges, resolveAgentGitIdentity, stageChanges, type Worktree } from '../runtime/worktree.js';
import {
  formatAgentTag,
  formatAttributedCommitMessage,
  isEphemeralProbeId,
  isProbeBranch,
  isScopedAgentBranch,
  slugifyGitSegment,
  type AgentAttribution,
} from './git_attribution.js';
import { classifyStagedChange } from './staged_change.js';
import type { RunReport, ServerEvent } from './types.js';

const execFileAsync = promisify(execFile);

export interface PublishInput {
  id: string;
  title: string;
  worktree: Worktree;
  runRoot: string;
  originalRoot: string;
  branch: string;
  report: RunReport;
  emit: (e: ServerEvent) => void;
  /** Optional agent attribution metadata for commit trailers and milestone tags. */
  attribution?: Partial<AgentAttribution>;
  /** Override tag creation/pushing after a successful branch push. Defaults to `PIPELINE_GIT_PUSH_TAGS !== '0'`. */
  pushTag?: boolean;
  /** Skip invoking `gh pr create` after pushing (useful for local bare-repo tests or push-only flows). */
  skipPrCreate?: boolean;
}

export function resolveGitHubToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = (env.PIPELINE_GH_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  return token || undefined;
}

export function buildGitPushArgs(branch: string, token?: string): string[] {
  const args: string[] = [];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    args.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`);
  }
  args.push('push', '-u', 'origin', branch);
  return args;
}

export type PrCmdRunner = (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;

const defaultPrCmd: PrCmdRunner = (cmd, args, cwd) =>
  execFileAsync(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000 });

const EPHEMERAL_UNTRACKED_RE = /^(?:\.pipeline(?:\/|$)|.*\.tsbuildinfo$)/i;

/**
 * Filters `git status --porcelain` lines to only actionable dirty paths, ignoring benign untracked
 * ephemeral artifacts (`.pipeline/`, `*.tsbuildinfo`, and linked `node_modules`).
 */
export function filterActionableDirtyEntries(
  porcelain: string,
  options: { dependenciesLinked?: boolean } = {}
): string[] {
  const entries: string[] = [];
  for (const raw of porcelain.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 2);
    const filePath = raw.slice(3).trim().replace(/\\/g, '/');
    if (code === '??') {
      if (options.dependenciesLinked && /^node_modules(?:\/|$)/.test(filePath)) continue;
      if (EPHEMERAL_UNTRACKED_RE.test(filePath)) continue;
    }
    entries.push(raw.trim());
  }
  return entries;
}

/**
 * Verifies PR_Lifecycle preconditions before pushing/opening a PR:
 * 1. Branch must be a scoped agent branch (`agent/task-...` or `agent/<profile>/<agent>/<id>`) and never a probe branch.
 * 2. Worktree `git status --porcelain` must have no actionable dirty entries after commit.
 * 3. When a Node/TS project with `typecheck` + `node_modules` is present, `pnpm run typecheck` must exit 0.
 */
export async function validatePrPreconditions(input: {
  branch: string;
  runRoot: string;
  runCmd?: PrCmdRunner;
  skipTypecheck?: boolean;
  dependenciesLinked?: boolean;
}): Promise<{ ok: true } | { ok: false; reason: string; dirtyEntries?: string[] }> {
  const { branch, runRoot, runCmd = defaultPrCmd } = input;
  if (isProbeBranch(branch)) {
    return { ok: false, reason: `refusing PR from ephemeral probe/synthetic branch "${branch}"` };
  }
  if (!isScopedAgentBranch(branch)) {
    return { ok: false, reason: `refusing PR from non-scoped branch "${branch}" (expected agent/task-..., agent/<profile>/<agent>/<id>, or dev/agents/sandbox/<id>)` };
  }
  try {
    const status = await runCmd('git', ['status', '--porcelain'], runRoot);
    const dirty = filterActionableDirtyEntries(status.stdout, { dependenciesLinked: input.dependenciesLinked });
    if (dirty.length > 0) {
      const sample = dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? `, +${dirty.length - 5} more` : '');
      return { ok: false, reason: `worktree is not clean after commit (dirty git status: ${sample})`, dirtyEntries: dirty };
    }
  } catch (err: any) {
    return { ok: false, reason: `git status check failed: ${err?.message ?? err}` };
  }

  const skip = input.skipTypecheck ?? process.env.PIPELINE_PR_SKIP_TYPECHECK === '1';
  const pkgPath = join(runRoot, 'package.json');
  if (!skip && existsSync(pkgPath) && existsSync(join(runRoot, 'node_modules'))) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.typecheck) {
        const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
        await runCmd(pnpmCmd, ['run', 'typecheck'], runRoot);
      }
    } catch (err: any) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).split('\n')[0];
      return { ok: false, reason: `typecheck failed before PR creation: ${detail}` };
    }
  }
  return { ok: true };
}

async function pushMilestoneTag(
  runRoot: string,
  tag: string,
  annotation: string,
  ghToken: string | undefined,
  log: (level: 'info' | 'warn' | 'error', message: string) => void
): Promise<void> {
  const { name, email } = resolveAgentGitIdentity();
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  try {
    await execFileAsync('git', ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'tag', '-a', '-f', tag, '-m', annotation], { cwd: runRoot, env });
    const pushArgs = buildGitPushArgs(`refs/tags/${tag}`, ghToken).filter((a) => a !== '-u');
    await execFileAsync('git', pushArgs, { cwd: runRoot, env });
    log('info', `Created and pushed milestone tag ${tag}`);
  } catch (tagErr: any) {
    const rawMsg = String(tagErr?.stderr || tagErr?.message || tagErr).split('\n')[0];
    const safeMsg = ghToken ? rawMsg.replaceAll(ghToken, '***') : rawMsg;
    log('warn', `Milestone tag ${tag} skipped: ${safeMsg}`);
  }
}

export function formatAgentPrLabel(agentRole?: string): string | undefined {
  const role = agentRole?.trim();
  if (!role) return undefined;
  return `agent:${slugifyGitSegment(role, 'team')}`;
}

/**
 * Formats an automated PR title with profile + agent role attribution:
 *   `[<profile>/<agent-role>] <title>` (falls back to `[<agent-role>]` or `[<fallbackAuthor>]`).
 */
export function formatAttributedPrTitle(
  title: string,
  id: string,
  attribution: Pick<AgentAttribution, 'profile' | 'agentRole' | 'activeAgents'>,
  fallbackAuthor: string
): string {
  const cleanTitle = (title || id).replace(/\s+/g, ' ').trim();
  const profile = attribution.profile?.trim();
  const role = attribution.agentRole?.trim() || attribution.activeAgents?.[0]?.trim();
  const prefix = profile && role ? `${profile}/${role}` : role || fallbackAuthor;
  return `[${prefix}] ${cleanTitle}`;
}

/**
 * Formats an automated PR body with explicit agent attribution metadata and trailers.
 */
export function formatAttributedPrBody(input: {
  id: string;
  title: string;
  agentName: string;
  attribution: AgentAttribution;
  report: Pick<RunReport, 'status' | 'usage' | 'mutatedFiles'>;
  tier: string;
  reasons: string;
}): string {
  const { id, title, agentName, attribution, report, tier, reasons } = input;
  const role = attribution.agentRole?.trim() || attribution.activeAgents?.[0]?.trim();
  const profile = attribution.profile?.trim();
  const runId = attribution.runId?.trim();

  const trailers: string[] = [];
  if (role) trailers.push(`Agent: ${role}`);
  if (profile) trailers.push(`Profile: ${profile}`);
  if (runId) trailers.push(`Run-ID: ${runId}`);
  trailers.push(`Task-ID: ${id}`);

  return [
    `## Automated Design Summary for Task ${id}`,
    `**Author System:** \`${agentName}\``,
    ...(profile ? [`**Profile:** \`${profile}\``] : []),
    ...(role ? [`**Agent Role:** \`${role}\``] : []),
    ...(runId ? [`**Run ID:** \`${runId}\``] : []),
    `**Title:** ${title || 'Unknown'}`,
    `**Status:** ${report.status}`,
    `**Review tier:** ${tier}${reasons}`,
    `**Tokens Used:** ${report.usage?.totalTokens ?? 0}`,
    `### Mutated Files:`,
    ...(report.mutatedFiles ?? []).map((f: string) => `- ${f}`),
    '',
    '---',
    ...trailers,
  ].join('\n');
}

/** Returns whether a commit was made on the branch (the caller then keeps the branch when it removes the worktree). */
export async function publishWorktree(input: PublishInput): Promise<boolean> {
  const { id, title, worktree, runRoot, originalRoot, branch, report, emit } = input;
  const log = (level: 'info' | 'warn' | 'error', message: string) => emit({ type: 'log', level, component: 'PR_Lifecycle', message });
  if (isEphemeralProbeId(id) || isProbeBranch(branch)) {
    log('info', `Skipping git/PR lifecycle for ephemeral probe run ${id} (${branch}).`);
    return false;
  }
  let committed = false;
  try {
    log('info', `Committing changes and pushing feature branch ${branch}...`);
    await stageChanges(worktree);
    if (!(await hasStagedChanges(worktree))) {
      log('info', `No filesystem changes to commit for task ${id}.`);
      return false;
    }
    const blast = await classifyStagedChange(runRoot, originalRoot, report);
    const reasons = blast.reasons.length ? ` (${blast.reasons.join('; ')})` : '';
    log('info', `Blast radius: ${blast.tier}${reasons}`);
    const { name: agentName, email: agentEmail } = resolveAgentGitIdentity();
    const attribution: AgentAttribution = {
      taskId: id,
      runId: input.attribution?.runId,
      profile: input.attribution?.profile,
      agentRole: input.attribution?.agentRole,
      activeAgents: input.attribution?.activeAgents,
      reviewers: input.attribution?.reviewers,
    };
    const commitMsg = formatAttributedCommitMessage(title, attribution, agentEmail);
    await commitStaged(worktree, commitMsg);
    committed = true;
    const pre = await validatePrPreconditions({ branch, runRoot, dependenciesLinked: worktree.dependenciesLinked });
    if (!pre.ok) {
      report.pullRequest = {
        branch,
        note: `committed locally, NEEDS_REVIEW: ${pre.reason}`,
        tier: 'review',
        tierReasons: [...blast.reasons, pre.reason],
      };
      log('warn', `Skipping push/PR for ${branch} (NEEDS_REVIEW): ${pre.reason}`);
      return committed;
    }
    const ghToken = resolveGitHubToken();
    try {
      await execFileAsync('git', buildGitPushArgs(branch, ghToken), {
        cwd: runRoot,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (pushErr: any) {
      const rawMsg = String(pushErr.stderr || pushErr.message).split('\n')[0];
      const safeMsg = ghToken ? rawMsg.replaceAll(ghToken, '***') : rawMsg;
      report.pullRequest = { branch, note: 'committed locally, push skipped', tier: blast.tier, tierReasons: blast.reasons };
      log('warn', `Committed on local branch ${branch}; push skipped: ${safeMsg}`);
      return committed;
    }
    log('info', `Pushed changes to ${branch}. Creating Pull Request...`);
    const shouldPushTag = input.pushTag ?? process.env.PIPELINE_GIT_PUSH_TAGS !== '0';
    if (shouldPushTag && attribution.runId) {
      const tag = formatAgentTag({ taskId: id, agentRole: attribution.agentRole ?? attribution.activeAgents?.[0], runId: attribution.runId });
      await pushMilestoneTag(runRoot, tag, commitMsg, ghToken, log);
    }
    report.pullRequest = { branch, tier: blast.tier, tierReasons: blast.reasons };
    if (input.skipPrCreate) return committed;
    try {
      const prTitle = formatAttributedPrTitle(title, id, attribution, agentName);
      const prBody = formatAttributedPrBody({
        id,
        title,
        agentName,
        attribution,
        report,
        tier: blast.tier,
        reasons,
      });
      const roleLabel = formatAgentPrLabel(attribution.agentRole ?? attribution.activeAgents?.[0]);
      const ghEnv = { ...process.env, GH_PROMPT_DISABLED: '1', ...(ghToken ? { GH_TOKEN: ghToken } : {}) };
      const baseArgs = ['pr', 'create', '--title', prTitle, '--body', prBody];
      let prCmd: { stdout: string; stderr: string };
      if (roleLabel) {
        try {
          prCmd = await execFileAsync('gh', [...baseArgs, '--label', roleLabel], { cwd: runRoot, env: ghEnv, timeout: 60_000 });
        } catch (labelErr: any) {
          const msg = String(labelErr?.stderr || labelErr?.message || '');
          if (/label|not found/i.test(msg)) {
            prCmd = await execFileAsync('gh', baseArgs, { cwd: runRoot, env: ghEnv, timeout: 60_000 });
          } else {
            throw labelErr;
          }
        }
      } else {
        prCmd = await execFileAsync('gh', baseArgs, { cwd: runRoot, env: ghEnv, timeout: 60_000 });
      }
      log('info', `Pull Request created successfully: ${prCmd.stdout.trim()}`);
      report.pullRequest = { branch, url: prCmd.stdout.trim().split(/\s+/).pop(), tier: blast.tier, tierReasons: blast.reasons };
    } catch (ghErr: any) {
      report.pullRequest = { branch, note: 'pushed, but no pull request could be opened', tier: blast.tier, tierReasons: blast.reasons };
      log('warn', `Could not create PR via GitHub CLI (gh): ${ghErr.message}`);
    }
  } catch (e: any) {
    log('error', `Failed to execute PR-native lifecycle: ${e.message}`);
  }
  return committed;
}
