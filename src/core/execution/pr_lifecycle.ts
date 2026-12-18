/**
 * The end of a run in an ephemeral worktree: stage what the run changed, commit it, push the branch and open a pull request.
 * Each step degrades on its own: no git identity gets a fallback one, a push that cannot happen leaves the commit on the local
 * branch (a warning, not a failure), and a missing `gh` leaves a pushed branch without a pull request.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { commitStaged, hasStagedChanges, resolveAgentGitIdentity, stageChanges, type Worktree } from '../runtime/worktree.js';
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

/** Returns whether a commit was made on the branch (the caller then keeps the branch when it removes the worktree). */
export async function publishWorktree(input: PublishInput): Promise<boolean> {
  const { id, title, worktree, runRoot, originalRoot, branch, report, emit } = input;
  const log = (level: 'info' | 'warn' | 'error', message: string) => emit({ type: 'log', level, component: 'PR_Lifecycle', message });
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
    await commitStaged(worktree, `Auto-generated changes for task ${id}`);
    committed = true;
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
    report.pullRequest = { branch, tier: blast.tier, tierReasons: blast.reasons };
    try {
      const { name: agentName } = resolveAgentGitIdentity();
      const prBody = [
        `## Automated Design Summary for Task ${id}`,
        `**Author System:** \`${agentName}\``,
        `**Title:** ${title || 'Unknown'}`,
        `**Status:** ${report.status}`,
        `**Review tier:** ${blast.tier}${reasons}`,
        `**Tokens Used:** ${report.usage?.totalTokens ?? 0}`,
        `### Mutated Files:`,
        ...(report.mutatedFiles ?? []).map((f: string) => `- ${f}`),
      ].join('\n');
      const ghEnv = ghToken ? { ...process.env, GH_TOKEN: ghToken } : process.env;
      const prCmd = await execFileAsync(
        'gh',
        ['pr', 'create', '--title', `[${agentName}] ${title || id}`, '--body', prBody],
        { cwd: runRoot, env: ghEnv }
      );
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
