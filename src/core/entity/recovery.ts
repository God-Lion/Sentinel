/**
 * Recovery from a trauma (failed runs): what proves a workspace is healthy again, and when the entity may start new work.
 *
 * A reflection that merely *finished* is not a recovery: only a check that ran against the workspace and passed is. The
 * checks are the project's own type-check or build script, run through the same allow-list and sandbox as an agent's
 * `verificationCommands`; tests only when `AUTO_VERIFY_TESTS` asks for them.
 */
import { autoVerifyEnabled, detectVerificationCommands } from '../runtime/verification.js';
import { runVerificationCommand, verificationTimeoutMs } from '../runtime/tools.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { ConsciousnessState } from './state.js';

/** How much of a failed command's output is kept: what a person (or a model) needs to see why it failed. */
export const EVIDENCE_TAIL_LINES = 50;
const EVIDENCE_MAX_CHARS = 4000;

export interface WorkspaceCheck {
  /**
   * `passed`: every check ran and succeeded. `failed`: one did not. `unverifiable`: the workspace has nothing to run (not a Node
   * project, no type-check/build script, or `AUTO_VERIFY=0`), so there is no evidence either way.
   */
  status: 'passed' | 'failed' | 'unverifiable';
  workspace: string;
  /** The command that failed, or the last one that passed. */
  command?: string;
  exitCode?: number;
  /** The last lines of what the failing command printed (stdout and stderr, sanitized). */
  outputTail?: string;
  /** One line for a log, an alert or the monologue. */
  summary: string;
}

/** The last `lines` lines of `text`, trimmed and capped. */
export function tailLines(text: string, lines = EVIDENCE_TAIL_LINES): string {
  const tail = text.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join('\n');
  return tail.length > EVIDENCE_MAX_CHARS ? tail.slice(tail.length - EVIDENCE_MAX_CHARS) : tail;
}

export interface VerifyWorkspaceOptions {
  workspace: string;
  /** Replaces the detected commands (tests; an operator who knows better). */
  commands?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Runs the workspace's own checks in order and stops at the first that fails. Never throws. */
export async function verifyWorkspace(options: VerifyWorkspaceOptions): Promise<WorkspaceCheck> {
  const { workspace } = options;
  const env = options.env ?? process.env;
  if (!options.commands && !autoVerifyEnabled(env)) {
    return { status: 'unverifiable', workspace, summary: 'Automatic verification is switched off (AUTO_VERIFY=0), so the workspace cannot be checked.' };
  }

  let commands: string[];
  try {
    // Attended defaults: the static check only. A full test suite is slow and, in a project that already has failing tests,
    // would hold the entity in quarantine over something it did not break
    commands = options.commands ?? (await detectVerificationCommands(workspace, '.', env, false));
  } catch (err: any) {
    return { status: 'unverifiable', workspace, summary: `The workspace could not be inspected: ${err?.message ?? err}` };
  }
  if (commands.length === 0) {
    return { status: 'unverifiable', workspace, summary: 'The workspace has no type-check or build script to run.' };
  }

  let last = commands[0];
  for (const command of commands) {
    last = command;
    let result;
    try {
      result = await runVerificationCommand(command, '.', workspace, options.timeoutMs ?? verificationTimeoutMs(env));
    } catch (err: any) {
      return { status: 'failed', workspace, command, summary: `"${command}" could not run: ${err?.message ?? err}`, outputTail: String(sanitizeLogValue(err?.message ?? '')) };
    }
    if (result.status === 'SUCCESS') continue;

    const outputTail = String(sanitizeLogValue(tailLines([result.stdout, result.stderr, result.error ?? ''].filter(Boolean).join('\n'))));
    const exit = result.exitCode !== undefined ? ` (exit ${result.exitCode})` : '';
    const firstLine = outputTail.split('\n').find((l) => /error|fail/i.test(l)) ?? outputTail.split('\n').pop() ?? '';
    return {
      status: 'failed',
      workspace,
      command,
      ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
      outputTail,
      summary: `"${command}" failed${exit} in ${workspace}${firstLine ? `: ${firstLine.trim().slice(0, 200)}` : ''}`,
    };
  }
  return { status: 'passed', workspace, command: last, summary: `${commands.map((c) => `"${c}"`).join(', ')} passed in ${workspace}.` };
}

export interface IdeationGate {
  state: ConsciousnessState;
  /** Set while a failed check holds the workspace. */
  quarantined: boolean;
}

/**
 * Whether the entity may think up new work. Never while the workspace is held after a failed check, or while it is on alert:
 * ideating against a tree that does not build only adds tasks that collide with the break.
 */
export function canRunProactiveIdeation(gate: IdeationGate): boolean {
  return !gate.quarantined && gate.state !== 'ALERT';
}
