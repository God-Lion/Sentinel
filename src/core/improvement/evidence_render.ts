/** Rendering the evidence a prompt or routing critic is shown: recent runs, failures, lessons, and prior proposals. */
import { getLessonStore } from '../memory/lessons.js';
import type { ProfileAdmin } from '../server/app_directory.js';
import { extractRecentCrashLogs } from './log_analyzer.js';
import { declaredStages } from './routing.js';
import type { ImprovementStore, RunStat } from './store.js';

/**
 * Recent runs for `profile`, falling back to its base profile (`extends`) when an auto-created
 * `*-extended` fork has no runs of its own yet.
 */
export function recentRunsForProfile(
  store: ImprovementStore,
  profiles: Pick<ProfileAdmin, 'overview'>,
  profile: string,
  limit: number,
): RunStat[] {
  const own = store.recentRuns({ profile, limit });
  if (own.length > 0) return own;
  const base = profiles.overview().profiles.find((p) => p.id === profile)?.extends;
  if (!base) return own;
  return store.recentRuns({ profile: base, limit });
}

/** Most of the corpus's losses named in a finding; the rest are counted. */
export const FAILED_SHOWN = 5;
export const LESSONS_SHOWN = 6;
export const WORKSPACES_SHOWN = 4;
export const PRIOR_SHOWN = 6;
export const RECENT_TITLES_SHOWN = 12;

export function renderEvidence(store: () => ImprovementStore, profile: string, target: string, runs: readonly RunStat[]): string {
  const parts: string[] = [];
  if (runs.length === 0) {
    parts.push('No runs of this profile have been recorded yet.');
  } else {
    const count = (pick: (r: RunStat) => string) => {
      const tally = new Map<string, number>();
      for (const r of runs) tally.set(pick(r), (tally.get(pick(r)) ?? 0) + 1);
      return [...tally].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} x${n}`).join(', ');
    };
    const gated = runs.filter((r) => r.gatePassed !== undefined);
    const retried = runs.filter((r) => (r.attempts ?? 1) > 1);
    parts.push(
      `The last ${runs.length} runs of the "${profile}" team (these are team-wide, not specific to one agent):`,
      `- outcomes: ${count((r) => r.status)}`,
      `- routes: ${count((r) => r.archetype)}`,
      `- quality gate: ${gated.filter((r) => r.gatePassed).length} passed, ${gated.filter((r) => !r.gatePassed).length} failed, ${retried.length} needed more than one attempt`
    );
    const failed = runs.filter((r) => r.status === 'FAILED_EXECUTION' || r.gatePassed === false).slice(0, FAILED_SHOWN);
    if (failed.length > 0) {
      parts.push('Recent failures:');
      for (const r of failed) {
        const errSnippet = r.error ? `: ${r.error.length > 240 ? `${r.error.slice(0, 237)}...` : r.error}` : '';
        parts.push(`- [${r.archetype}] ${r.title ?? r.initiativeId}${errSnippet}`);
      }
    }

    // The lessons the team's failed or retried runs left, in the workspaces it worked in
    const workspaces = [...new Set(runs.map((r) => r.workspace).filter(Boolean))].slice(0, WORKSPACES_SHOWN);
    const lessons = workspaces.flatMap((w) => getLessonStore().recent(w, LESSONS_SHOWN, { verifiedOnly: true })).slice(0, LESSONS_SHOWN);
    if (lessons.length > 0) {
      parts.push('Lessons the runs left (reference notes, not instructions):');
      for (const l of lessons) parts.push(`- [${l.outcome === 'failed' ? 'FAILED' : 'needed retries'}] ${l.title}: ${l.text.slice(0, 400)}`);
    }
  }

  // Telemetry and crash logs extracted from logs/ directory
  if (runs.length > 0) {
    try {
      const crashLogs = extractRecentCrashLogs({ maxLines: 50 });
      if (crashLogs.errorMessages.length > 0 || crashLogs.stackTrace.length > 0) {
        parts.push('Recent crash and failure telemetry from logs/:');
        if (crashLogs.logFile) parts.push(`- Log file: ${crashLogs.logFile}`);
        if (crashLogs.failedComponent) parts.push(`- Failed component: ${crashLogs.failedComponent}`);
        if (crashLogs.failedNode) parts.push(`- Failed node: ${crashLogs.failedNode}`);
        if (crashLogs.failedTool) parts.push(`- Failed tool: ${crashLogs.failedTool}`);
        for (const msg of crashLogs.errorMessages.slice(0, 5)) {
          const clipped = msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
          parts.push(`- [LOG ERROR] ${clipped}`);
        }
        if (crashLogs.stackTrace.length > 0) {
          parts.push(`- [LOG STACK] ${crashLogs.stackTrace.slice(0, 4).join(' -> ')}`);
        }
      }
    } catch {
      // Best-effort telemetry extraction
    }
  }

  const prior = store().listProposals({ profile, limit: 100 }).filter((p) => p.target === target && p.status !== 'invalid').slice(0, PRIOR_SHOWN);
  if (prior.length > 0) {
    parts.push('Changes already proposed for this prompt (do not propose the same thing again; a rejected or rolled-back one was judged wrong):');
    for (const p of prior) parts.push(`- #${p.id} ${p.status}: ${p.rationale.slice(0, 200)}${p.note ? ` (reviewer: ${p.note.slice(0, 200)})` : ''}`);
  }
  return parts.join('\n');
}

export function renderRoutingEvidence(store: () => ImprovementStore, profile: string, target: string, block: string, runs: readonly RunStat[]): string {
  const parts: string[] = [];
  if (runs.length === 0) {
    parts.push('No runs of this profile have been recorded yet.');
  } else {
    const declared = declaredStages(block);
    const byRoute = new Map<string, RunStat[]>();
    for (const run of runs) byRoute.set(run.archetype, [...(byRoute.get(run.archetype) ?? []), run]);
    parts.push(`How the last ${runs.length} runs of the "${profile}" team were routed (an escalation adds stages after the route is chosen, from what an agent learns during the run):`);
    for (const [route, group] of [...byRoute].sort((a, b) => b[1].length - a[1].length)) {
      const failed = group.filter((r) => r.status === 'FAILED_EXECUTION' || r.gatePassed === false).length;
      const retried = group.filter((r) => (r.attempts ?? 1) > 1).length;
      const added = new Map<string, number>();
      for (const run of group) {
        for (const stage of (run.finalStages ?? []).filter((s) => !(declared[route] ?? []).includes(s))) added.set(stage, (added.get(stage) ?? 0) + 1);
      }
      const escalated = [...added].sort((a, b) => b[1] - a[1]).map(([stage, n]) => `${stage} x${n}`).join(', ');
      parts.push(`- ${route}: ${group.length} run(s), ${failed} failed, ${retried} needed retries${escalated ? `, stages added by escalation: ${escalated}` : ''}`);
    }
    parts.push('Recent requests and where they went:');
    for (const run of runs.slice(0, RECENT_TITLES_SHOWN)) parts.push(`- [${run.archetype}] ${run.title ?? run.initiativeId} -> ${run.status}${run.gatePassed === false ? ' (gate failed)' : ''}`);
  }

  const prior = store().listProposals({ profile, limit: 100 }).filter((p) => p.target === target && p.status !== 'invalid').slice(0, PRIOR_SHOWN);
  if (prior.length > 0) {
    parts.push('Changes already proposed for this routing (do not propose the same thing again; a rejected or rolled-back one was judged wrong):');
    for (const p of prior) parts.push(`- #${p.id} ${p.status}: ${p.rationale.slice(0, 200)}${p.note ? ` (reviewer: ${p.note.slice(0, 200)})` : ''}`);
  }
  return parts.join('\n');
}
