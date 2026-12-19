/**
 * Verification commands (build / test / lint): allow-listed package-manager scripts, never a free-form shell.
 * `runtime/tools.ts` re-exports everything here, so callers keep importing from there.
 */
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { getRunScope } from './run_scope.js';
import { assertNoSymlinkEscape, getWorkspaceRoot, sanitizePath } from './tools.js';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

const VERIFICATION_PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'vitest']);
const VERIFICATION_SUBCOMMANDS = new Set(['test', 't', 'run', 'build', 'lint', 'typecheck']);
/** Rejects shell metacharacters, so the Windows `shell: true` fallback cannot be abused. */
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9_:.@/=-]+$/;

export interface VerificationCommandResult {
  command: string;
  status: 'SUCCESS' | 'FAILED';
  stdout: string;
  stderr: string;
  simulated?: boolean;
  error?: string;
  /** The process's exit code, when it ran and exited with one (absent for a timeout, a refused command or a kill). */
  exitCode?: number;
  /** The command was stopped because it ran past its time limit: the tests did not fail, they were cut off. */
  timedOut?: boolean;
}

export type VerificationExecutor = (
  cmd: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<{ stdout: string; stderr: string }>;

let verificationExecutor: VerificationExecutor | null = null;

/** Test seam: replaces the real process spawn. Pass null to restore the default. */
export function setVerificationExecutor(executor: VerificationExecutor | null): void {
  verificationExecutor = executor;
}

/** The rules `parseVerificationCommand` enforces, so a UI can check a command before sending it and never drift from the server. */
export function describeVerificationPolicy(): { packageManagers: string[]; subcommands: string[]; argumentPattern: string } {
  return {
    packageManagers: [...VERIFICATION_PACKAGE_MANAGERS],
    subcommands: [...VERIFICATION_SUBCOMMANDS],
    argumentPattern: SAFE_COMMAND_TOKEN.source,
  };
}

export function parseVerificationCommand(command: string): { cmd: string; args: string[] } {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const [cmd, sub] = tokens;
  const permitted =
    tokens.length >= 2 &&
    VERIFICATION_PACKAGE_MANAGERS.has(cmd) &&
    VERIFICATION_SUBCOMMANDS.has(sub) &&
    (sub !== 'run' || tokens.length >= 3) &&
    tokens.every((t) => SAFE_COMMAND_TOKEN.test(t));

  if (!permitted) {
    throw new Error(
      `Command not permitted: only "<npm|pnpm|yarn|vitest> <test|run <script>|build|lint|typecheck> [args]" may be executed, got "${command}"`
    );
  }
  return { cmd, args: tokens.slice(1) };
}

const defaultVerificationExecutor: VerificationExecutor = (cmd, args, { cwd, timeoutMs }) => {
  const options = { cwd, timeout: timeoutMs, signal: getRunScope()?.signal, maxBuffer: 10 * 1024 * 1024 };
  if (process.platform !== 'win32') return execFileAsync(cmd, args, options) as Promise<{ stdout: string; stderr: string }>;

  // npm/pnpm/yarn are .cmd shims on Windows and need a shell. Passing an args array together with `shell: true` is
  // deprecated (DEP0190: the arguments are only concatenated), so build the one command line ourselves from tokens
  // that are re-checked here against SAFE_COMMAND_TOKEN: nothing in it can be a shell metacharacter.
  const tokens = [cmd, ...args];
  if (!tokens.every((t) => SAFE_COMMAND_TOKEN.test(t))) throw new Error('Command not permitted: unsafe token');
  return execAsync(tokens.join(' '), options) as Promise<{ stdout: string; stderr: string }>;
};

/** How long a verification command may run: `VERIFY_TIMEOUT_MS`, default 90 seconds. A real test suite often needs more. */
export function verificationTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VERIFY_TIMEOUT_MS?.trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90_000;
}

/** Runs an allow-listed build/test command inside `rootDir/subDirectory` (sandbox-checked). */
export async function runVerificationCommand(
  command: string,
  subDirectory: string = '.',
  rootDir?: string,
  timeoutMs: number = verificationTimeoutMs()
): Promise<VerificationCommandResult> {
  const root = rootDir || getWorkspaceRoot();
  const cwd = sanitizePath(subDirectory, root);
  await assertNoSymlinkEscape(root, cwd);

  let parsed: { cmd: string; args: string[] };
  try {
    parsed = parseVerificationCommand(command);
  } catch (err: any) {
    return { command, status: 'FAILED', stdout: '', stderr: '', error: err.message };
  }

  if (!verificationExecutor && (process.env.MOCK_BUILD_TOOL === 'true' || process.env.NODE_ENV === 'test')) {
    return {
      command,
      status: 'SUCCESS',
      simulated: true,
      stdout: `[SIMULATED] Command '${command}' passed with 0 errors in ${subDirectory}.`,
      stderr: '',
    };
  }

  try {
    const { stdout, stderr } = await (verificationExecutor ?? defaultVerificationExecutor)(
      parsed.cmd,
      parsed.args,
      { cwd, timeoutMs }
    );
    return { command, status: 'SUCCESS', stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (err: any) {
    // The time limit stops the process with a signal: it was killed, it did not exit
    const timedOut = err.killed === true && !getRunScope()?.signal?.aborted;
    return {
      command,
      status: 'FAILED',
      stdout: String(err.stdout ?? ''),
      stderr: String(sanitizeLogValue(err.stderr ?? '')),
      error: timedOut
        ? `Timed out after ${Math.round(timeoutMs / 1000)}s and was stopped; this is not a test failure. Run one test file or pattern instead of the whole suite (the limit is VERIFY_TIMEOUT_MS).`
        : String(sanitizeLogValue(err.message)),
      ...(timedOut && { timedOut }),
      ...(typeof err.code === 'number' && { exitCode: err.code }),
    };
  }
}
