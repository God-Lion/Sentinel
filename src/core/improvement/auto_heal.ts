/**
 * Autonomous Crash Recovery & Auto-Healing Subsystem.
 *
 * Automatically triggered when a task fails, throws an unhandled exception,
 * exhausts quality gate retries, or when the server recovers from a crash.
 * Reads recent telemetry and error logs from `logs/`, invokes the `improver` agent team,
 * formulates a corrective proposal, and applies the verified fix.
 */
import { randomUUID } from 'node:crypto';
import type { AppDirectory, ProfileAdmin } from '../server/app_directory.js';
import type { DailyLogWriter } from '../server/log_writer.js';
import type { RunReport } from '../server/app.js';
import { selfImprovementEnabled } from '../app/profile.js';
import {
  extractRecentCrashLogs,
  inferImprovementTarget,
  type CrashLogDiagnostics,
} from './log_analyzer.js';
import { getEntity } from '../entity/index.js';
import { isProviderTrouble } from '../board/failures.js';
import { isEnvironmentBlocked, isPolicyOrElevationBlocked } from '../board/env_probe.js';
import { isContextLengthError } from '../utils/deepseek_llm.js';
import { IMPROVER_PROFILE } from './service.js';

export function isNonHealableModelError(error: unknown): boolean {
  if (isProviderTrouble(error)) return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String((error as { message?: unknown })?.message ?? '');
  return isContextLengthError(message);
}

export interface CrashTriggerContext {
  initiativeId?: string;
  profile?: string;
  workflow?: string;
  title?: string;
  targetDirectory?: string;
  report?: RunReport;
  error?: unknown;
  runId?: string;
  source?: 'task_failure' | 'server_crash';
  exitCode?: number;
}

export interface AutoHealResult {
  triggered: boolean;
  autoHealInitiativeId?: string;
  target?: string;
  diagnostics?: CrashLogDiagnostics;
  status?: string;
  proposal?: unknown;
  summary?: string;
  reason?: string;
  /** The extension of a built-in profile that the fix went into, when the failing agent belongs to a built-in one. */
  forkedProfile?: { from: string; id: string; created: boolean };
}

/** Targets that change a profile's own files: `<profile>/<agent>` and `<profile>/workflows/<workflow>`. (`<profile>/tools` proposes engine tools and changes no profile.) */
const PROFILE_FILE_TARGET = /^([a-z][a-z0-9-]{1,39})\/(workflows\/[a-z0-9][a-z0-9-]*|[a-z0-9][a-z0-9-]*)$/;
const FORK_SUFFIX = '-extended';
const PROFILE_ID_MAX = 40;

export interface HealingTarget {
  /** What the improver is pointed at: the original target, or the same file in the extension. */
  target: string;
  forked?: { from: string; id: string; created: boolean };
  /** Set when the target is a built-in profile's and no extension could be made: the improver would only be refused. */
  reason?: string;
}

/**
 * Built-in profiles ship with the code and are never changed in place, so a fix for one of their agents or workflows goes into
 * a profile of the user's that extends it (`<profile>-extended`, made on first use and reused after). The extension holds only
 * what the fix changes and inherits the rest, so the built-in profile stays as it shipped.
 */
export function healingTargetFor(profiles: ProfileAdmin | undefined, target: string): HealingTarget {
  const match = PROFILE_FILE_TARGET.exec(target);
  if (!match || match[2] === 'tools' || !profiles) return { target };
  const [, from, rest] = match;
  if (from === IMPROVER_PROFILE) return { target };
  const listed = profiles.overview().profiles;
  const source = listed.find((p) => p.id === from);
  if (!source?.builtin) return { target };

  const id = `${from.slice(0, PROFILE_ID_MAX - FORK_SUFFIX.length).replace(/-+$/, '')}${FORK_SUFFIX}`;
  const existing = listed.find((p) => p.id === id);
  if (existing) {
    if (existing.extends === from && !existing.builtin) return { target: `${id}/${rest}`, forked: { from, id, created: false } };
    return { target, reason: `"${from}" is a built-in profile and a profile "${id}" already exists that does not extend it, so there is nowhere to put the fix.` };
  }
  try {
    profiles.create({
      id,
      name: `${source.name} (Auto-Healed)`.slice(0, 80),
      description: `Made by AutoHeal: extends the built-in "${from}" so fixes can be applied without changing it.`,
      from,
      mode: 'extend',
    });
  } catch (err: any) {
    return { target, reason: `"${from}" is a built-in profile and its extension "${id}" could not be made: ${err?.message ?? String(err)}` };
  }
  return { target: `${id}/${rest}`, forked: { from, id, created: true } };
}

/** In-flight and cooldown tracking to prevent runaway recursion or duplicate runs */
const inFlight = new Set<string>();
let lastAutoHealTimestamp = 0;
const COOLDOWN_MS = 5000;

export function resetAutoHealCooldownForTesting(): void {
  lastAutoHealTimestamp = 0;
  inFlight.clear();
}

/**
 * Checks whether auto-healing is globally enabled.
 * Defaults to true when self-improvement is enabled, unless PIPELINE_AUTO_HEAL is explicitly set to '0' or 'false'.
 */
export function isAutoHealEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|false|off|no)$/i.test(env.PIPELINE_AUTO_HEAL?.trim() ?? '')) {
    return false;
  }
  return selfImprovementEnabled(env);
}

function autoHealApplyFlags(target: string, env: NodeJS.ProcessEnv = process.env): { autoApply: boolean; autoRestart: boolean } {
  const isEngineOrServer = target.startsWith('src/core/') || target.startsWith('server/routes/');
  const autoApply = /^(1|true|yes|on)$/i.test(env.PIPELINE_AUTO_APPLY_CRASH_FIX?.trim() ?? '');
  const autoRestartAllowed = !/^(0|false|off|no)$/i.test(env.PIPELINE_AUTO_RESTART?.trim() ?? '');
  return { autoApply, autoRestart: autoApply && isEngineOrServer && autoRestartAllowed };
}

/**
 * Triggers the autonomous improver team to analyze logs/ and repair the crash.
 */
export async function triggerAutoHealAfterCrash(
  directory: AppDirectory,
  context: CrashTriggerContext,
  logWriter?: DailyLogWriter
): Promise<AutoHealResult> {
  if (!isAutoHealEnabled()) {
    return { triggered: false, reason: 'Auto-healing is disabled or self-improvement is off.' };
  }

  // Guard against recursion: never auto-heal an improver task or a prior auto-heal run
  const initId = context.initiativeId ?? '';
  if (
    context.profile === 'improver' ||
    initId.startsWith('auto-heal-') ||
    initId.startsWith('reflect-')
  ) {
    return { triggered: false, reason: 'Recursive auto-heal call prevented.' };
  }

  // A provider outage (429, 503, no quota), context-length limit, or environment/policy block is not a defect of the agent prompt
  if (context.error !== undefined && isNonHealableModelError(context.error)) {
    return { triggered: false, reason: 'The failure is the model provider\'s (rate limit, quota, outage, or context-length limit), not the agent\'s; nothing to heal.' };
  }
  if (
    context.report?.status === 'BLOCKED_BY_ENVIRONMENT' ||
    context.report?.status === 'NEEDS_HUMAN_ELEVATION' ||
    isEnvironmentBlocked(context.error, context.report).blocked ||
    isPolicyOrElevationBlocked(context.error, context.report).blocked
  ) {
    return { triggered: false, reason: 'The failure is an environment or Zero-Trust policy/elevation block, not an agent code defect; nothing to heal.' };
  }

  // Check cooldown and in-flight tasks
  const now = Date.now();
  if (now - lastAutoHealTimestamp < COOLDOWN_MS) {
    return { triggered: false, reason: 'Auto-heal rate-limited (cooldown active).' };
  }

  let improverApp;
  try {
    improverApp = directory.get('improver');
  } catch {
    return { triggered: false, reason: 'Improver profile application not hosted in directory.' };
  }

  if (!improverApp?.service) {
    return { triggered: false, reason: 'Improver service not available.' };
  }

  lastAutoHealTimestamp = now;
  const autoHealId = `auto-heal-${now}-${randomUUID().slice(0, 4)}`;
  inFlight.add(autoHealId);

  let target = context.targetDirectory ?? '';

  try {
    // 1. Flush any pending log writes to ensure logs/ has the latest entries
    if (logWriter) {
      await logWriter.flush().catch(() => {});
    }

    // 2. Extract crash diagnostics from logs/
    const diagnostics = extractRecentCrashLogs({
      runId: context.runId,
      initiativeId: context.initiativeId,
      maxLines: 250,
    });

    // A failed run (or restart crash recovery) may report no inline error text, only the log:
    // when every logged error is a provider outage or context-length limit, there is nothing to heal.
    if (context.error === undefined && diagnostics.errorMessages.length > 0 && diagnostics.errorMessages.every((m) => isNonHealableModelError(m))) {
      return { triggered: false, diagnostics, reason: 'Every error of the run is the model provider\'s (rate limit, quota, outage, or context-length limit); nothing to heal.' };
    }

    // 3. Infer target directory for improver
    target = inferImprovementTarget(diagnostics, {
      profile: context.profile,
      workflow: context.workflow,
      targetDirectory: context.targetDirectory,
      error: context.error,
      source: context.source,
    });

    // A built-in profile is not changed in place: the fix goes into its extension
    const healing = healingTargetFor(directory.profiles, target);
    if (healing.reason) {
      logWriter?.write({ level: 'warn', component: 'AutoHeal', message: healing.reason });
      return { triggered: false, target, diagnostics, reason: healing.reason };
    }
    const forked = healing.forked;
    if (forked) {
      const note = `"${forked.from}" is built in and is not changed in place; the fix for "${target}" goes into "${forked.id}"${forked.created ? ' (made now)' : ''}.`;
      logWriter?.write({ level: 'info', component: 'AutoHeal', message: note });
      console.log(`[AutoHeal] ${note}`);
    }
    const failedTarget = target;
    target = healing.target;

    const { autoApply, autoRestart } = autoHealApplyFlags(target);

    logWriter?.write({
      level: 'info',
      component: 'AutoHeal',
      message: `Triggering improver agents for target "${target}". Reason: ${diagnostics.summary}`,
    });

    console.log(`\n[AutoHeal] Triggering improver agents to diagnose & fix crash in "${target}"...`);

    // 4. Submit the auto-heal initiative to the improver profile service
    const forkNote = forked
      ? `\n\nThe failure happened in "${failedTarget}" of the built-in profile "${forked.from}", which is not changed in place. Fix it in "${target}", the extension "${forked.id}" made for this.`
      : '';
    const initiativePayload = {
      initiativeId: autoHealId,
      title: `Auto-Heal Crash: ${context.title ?? context.initiativeId ?? target}`,
      description: `Analyze recent crash logs and autonomously repair ${target}.${forkNote}\n\nCrash Summary:\n${diagnostics.summary}\n\nLog File: ${diagnostics.logFile ?? 'logs/'}`,
      requestedBy: 'AutonomousImprover',
      targetDirectory: target,
      autoApply,
      autonomousDelegation: true,
      autoRestart,
      skipQualityGate: false,
    };

    const emitEvent = (event: any) => {
      logWriter?.writeEvent(event, autoHealId.slice(0, 8));
    };

    try {
      getEntity().deliberate(`Auto-heal reflex triggered for "${target}". Formulating corrective plan...`, 'healing');
    } catch {}

    const report = await improverApp.service.submit(initiativePayload, emitEvent, { unattended: true });

    const proposal = (report as any)?.proposal;
    const summary = (report as any)?.summary ?? report.status;

    try {
      getEntity().deliberate(`Auto-heal completed for "${target}": ${summary}`, 'deliberate');
    } catch {}

    logWriter?.write({
      level: report.status === 'EXECUTED_SUCCESSFULLY' ? 'info' : 'warn',
      component: 'AutoHeal',
      message: `Improver completed auto-healing for "${target}": ${summary}`,
    });

    console.log(`[AutoHeal] Completed auto-healing for "${target}": ${summary}`);

    return {
      triggered: true,
      autoHealInitiativeId: autoHealId,
      target,
      ...(forked && { forkedProfile: forked }),
      diagnostics,
      status: report.status,
      proposal,
      summary,
    };
  } catch (err: any) {
    const errorMsg = err?.message ?? String(err);
    logWriter?.write({
      level: 'error',
      component: 'AutoHeal',
      message: `Auto-heal execution failed: ${errorMsg}`,
    });
    console.error(`[AutoHeal] Auto-heal execution failed: ${errorMsg}`);
    try {
      getEntity().deliberate(`Auto-heal analysis concluded for "${target}". Entity remains awake and operational.`, 'observing');
    } catch {}
    return {
      triggered: true,
      autoHealInitiativeId: autoHealId,
      reason: `Failed to execute improver: ${errorMsg}`,
    };
  } finally {
    inFlight.delete(autoHealId);
  }
}
