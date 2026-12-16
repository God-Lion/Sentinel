/** The one-line descriptions the server writes to its log: what was asked, how a run ended, and what failed. */
import { RunCancelledError } from '../../pipelines/engine.js';
import { ServiceError } from '../initiative_service.js';
import type { RunReport } from '../app.js';

/** "initiative run requested: <id> - <title>", so the log says what was asked. */
export function describeRequest(initiative: unknown): string {
  const i = (initiative && typeof initiative === 'object' ? initiative : {}) as Record<string, unknown>;
  const flat = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const id = flat(i.initiativeId);
  const title = flat(i.title);
  return ['initiative run requested', id && `${id}`, title && `"${title}"`].filter(Boolean).join(': ').replace(': "', ' - "');
}

/**
 * A request the server refuses (bad input, "already running", 409/4xx) is the caller's mistake, not a
 * failed run, so it is a warning that names the status. Anything else is a real failure.
 */
export function describeRunError(err: unknown): { level: 'warn' | 'error'; message: string } {
  const message = (err as { message?: string })?.message ?? String(err);
  if (err instanceof RunCancelledError) return { level: 'warn', message: 'run stopped by the operator' };
  if (err instanceof ServiceError && err.status < 500) {
    return { level: 'warn', message: `request rejected (${err.status}): ${message}` };
  }
  return { level: 'error', message: `run failed: ${message}` };
}

const OUTCOME_SUMMARY_CHARS = 300;

/** One bounded line for a finished run: status, files changed, whether anything verified them, a short summary. */
export function describeOutcome(report: RunReport): string {
  const parts = [`run finished: ${report.status} (${report.state})`];

  const files = report.mutatedFiles?.length ?? 0;
  if (files > 0) parts.push(`${files} file(s) changed`);

  const checks = report.devOpsDeliverable?.verificationResults ?? [];
  if (checks.length > 0) {
    parts.push(`verification: ${checks.map((c) => `${c.command} ${c.status}${c.simulated ? ' (simulated)' : ''}`).join(', ')}`);
  } else if (files > 0) {
    parts.push('NOT VERIFIED: no build or test command ran');
  }

  const summary = String(report.summary ?? '').replace(/\s+/g, ' ').trim();
  if (summary) parts.push(summary.length > OUTCOME_SUMMARY_CHARS ? `${summary.slice(0, OUTCOME_SUMMARY_CHARS)}...` : summary);
  return parts.join('; ');
}
