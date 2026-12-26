/**
 * Worktree-gated apply and Level-4 rollback helpers for `ImprovementService`.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { ServiceError } from '../server/initiative_service.js';
import type { ImprovementStore, Proposal } from './store.js';
import { validateAndMergeInWorktree } from './worktree_gate.js';

export async function applyInWorktreeIfGitRepo(opts: {
  repoRoot: string;
  proposalId: number;
  store: ImprovementStore;
  decidedBy?: string;
  commitMessage: string;
  writes: Array<{ path: string; content: string }>;
  testFiles?: string[];
  skipQualityGate?: boolean;
}): Promise<boolean> {
  if (opts.skipQualityGate || !existsSync(join(opts.repoRoot, '.git'))) {
    return false;
  }
  const res = await validateAndMergeInWorktree({
    repoRoot: opts.repoRoot,
    proposalId: opts.proposalId,
    commitMessage: opts.commitMessage,
    writes: opts.writes,
    testFiles: opts.testFiles,
    skipQualityGate: false,
  });
  if (!res.ok) {
    const errText = res.errors.join('; ') || 'Worktree quality gate failed';
    opts.store.updateProposal(opts.proposalId, {
      status: 'invalid',
      decidedBy: opts.decidedBy ?? 'quality-gate',
      note: `Quality Gate failed: ${errText}`,
    });
    throw new ServiceError(422, `Quality Gate failed for proposal ${opts.proposalId}: ${errText}`);
  }
  return true;
}

export function scheduleAutoRestartIfAllowed(
  proposalId: number,
  restartLabel: string,
  activeRunsProvider?: () => number
): void {
  const autoRestartDisabled = /^(0|false|off|no)$/i.test(process.env.PIPELINE_AUTO_RESTART?.trim() ?? '');
  const activeRuns = activeRunsProvider?.() ?? 0;
  if (autoRestartDisabled) {
    console.warn(`[ImprovementService] ${restartLabel} ${proposalId} applied, but auto-restart is disabled via PIPELINE_AUTO_RESTART.`);
  } else if (activeRuns > 0) {
    console.warn(
      `[ImprovementService] ${restartLabel} ${proposalId} applied. Deferring server reload because ${activeRuns} active run(s) are still in flight.`
    );
  } else {
    console.log(`[ImprovementService] ${restartLabel} ${proposalId} applied. Reloading server process...`);
    setTimeout(() => {
      const remaining = activeRunsProvider?.() ?? 0;
      if (remaining > 0) {
        console.warn(`[ImprovementService] Aborting scheduled reload for ${proposalId}: ${remaining} active run(s) started before exit.`);
        return;
      }
      process.exit(0);
    }, 500);
  }
}

export function rollbackLevel4Proposal(opts: {
  proposal: Proposal;
  store: ImprovementStore;
  repoRoot: string;
  decidedBy: string;
  note?: string;
  contentHash: (content: string) => string;
}): Proposal {
  const { proposal, store, repoRoot, decidedBy, note, contentHash } = opts;
  const applied = store.versionOfProposal(proposal.id);
  const before = applied ? store.versionBefore(proposal.profile, proposal.target, applied.id) : undefined;
  if (!applied || !before) {
    throw new ServiceError(409, `No earlier version of ${proposal.target} was kept for proposal ${proposal.id}`);
  }

  const fullTarget = join(repoRoot, proposal.target);
  if (!existsSync(fullTarget)) {
    throw new ServiceError(409, `${proposal.target} is missing on disk; cannot verify hash before rollback.`);
  }
  const currentContent = readFileSync(fullTarget, 'utf8');
  if (contentHash(currentContent) !== proposal.appliedHash) {
    throw new ServiceError(
      409,
      `${proposal.target} has changed since proposal ${proposal.id} was applied, so it cannot be rolled back on its own.`
    );
  }

  if (before.own) {
    mkdirSync(dirname(fullTarget), { recursive: true });
    writeFileSync(fullTarget, before.content, 'utf8');
  } else {
    unlinkSync(fullTarget);
  }
  store.addVersion({
    profile: proposal.profile,
    path: proposal.target,
    sha256: before.sha256,
    content: before.content,
    own: before.own,
    source: 'rollback',
    proposalId: proposal.id,
  });
  return store.updateProposal(proposal.id, { status: 'rolled_back', decidedBy, note })!;
}
