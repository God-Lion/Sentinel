/**
 * `run_bash`: lets an agent work in a real bash shell inside its workspace (list, grep, git status, run scripts,
 * chain commands), which the allow-listed `run_test_or_build` cannot do.
 *
 * A shell cannot be path-confined from the outside, so this is layered instead of pretending to be a jail:
 *
 *   start    bash is spawned directly (`shell: false`) in a sandbox-checked folder under the workspace root, with the
 *            same scrubbed environment Claude Code gets (no API keys), stdin closed, a timeout and the run's abort signal;
 *   guard    a best-effort screen of the command text refuses what an agent never needs: parent-directory or
 *            home/system paths, `.git`/`.ssh`/key/env files, `sudo`, `git push`, pipe-to-shell, `rm -rf .`. It is a
 *            tripwire that teaches the agent the rules, not a security boundary;
 *   undo     like Claude Code, the folder is snapshotted around the run, so whatever the command changed is journaled
 *            (and rolled back with a failed initiative), and the change policy judges it at the quality gate;
 *            changes inside the protected profile folders are undone and refused;
 *   audit    every command, blocked or run, is a telemetry event with secrets redacted;
 *   loops    a type-check that keeps failing, or the whole test suite run again and again, is refused (run_guards.ts).
 *
 * Settings (all optional):
 *   PIPELINE_BASH              `off` disables the tool for every agent (it is on for agents that list it in `tools:`)
 *   PIPELINE_BASH_PATH         the bash executable (else resolved: Git for Windows' bash, never the WSL launcher)
 *   PIPELINE_BASH_TIMEOUT_MS   default timeout per command (60000)
 *   PIPELINE_BASH_MAX_TIMEOUT_MS  the longest a command may ask for (600000)
 *   PIPELINE_BASH_MAX_OUTPUT   characters kept per stream; the middle is dropped when longer (30000)
 *   PIPELINE_SANDBOX_RUNTIME   `docker` runs each command in a locked-down container (see `planSandbox`); any other value is refused
 *   PIPELINE_SANDBOX_IMAGE     the image for it (needs bash, git, node); PIPELINE_SANDBOX_NETWORK/MEMORY/CPUS/PIDS tune the limits
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn, execFile, type ChildProcess } from 'child_process';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { envInt } from '../config/env_defaults.js';
import { getRequestTenant } from '../tenancy/tenant_context.js';
import { assertNoSymlinkEscape, getWorkspaceRoot, makeCallableTool, resolveWorkspacePath, sanitizeEnv } from './tools.js';
import { assertWritable, withProtectedTrees } from './protected_paths.js';
import { evaluatePath } from './change_policy.js';
import { getActiveJournal } from './workspace_journal.js';
import { getRunScope } from './run_scope.js';
import { checkCapability } from '../security/trust_tiers.js';
import { gateBashCommand, gateVerification, recordWorkspaceMutation } from './run_guards.js';
import { assertEgressAllowed, parseEgressAllowlist, planProfileSandbox, resolveSandboxProfile, type SandboxProfile } from './sandbox_profile.js';

const DEFAULT_TIMEOUT_MS = envInt('PIPELINE_BASH_TIMEOUT_MS', 60_000);
const MAX_TIMEOUT_MS = envInt('PIPELINE_BASH_MAX_TIMEOUT_MS', 600_000);
const MAX_OUTPUT_CHARS = envInt('PIPELINE_BASH_MAX_OUTPUT', 30_000);
const MAX_COMMAND_CHARS = 8_000;

export type BashStatus = 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'ABORTED' | 'BLOCKED' | 'ERROR';

export interface BashResult {
  status: BashStatus;
  command: string;
  /** Folder the command ran in, relative to the workspace root. */
  cwd?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
  /** Files the command added, changed or deleted (relative to the folder it ran in); only when a change journal is active. */
  changedFiles?: string[];
  error?: string;
}

export interface BashParams {
  command: string;
  /** Sub-directory of the workspace to run in. */
  workingDir?: string;
  timeoutMs?: number;
  /** Explicit tenant identifier for multi-tenant boundary isolation. */
  tenantId?: string;
}

export function bashEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|0|false|no|disabled?)$/i.test(env.PIPELINE_BASH?.trim() ?? '');
}

// ----------------------------------------------------------------------------
// Finding bash
// ----------------------------------------------------------------------------

const fileExists = (p: string) => fs.access(p).then(() => true, () => false);

/** `bash.exe` in System32 and WindowsApps is the WSL launcher: it runs in a Linux VM that cannot see this workspace. */
const isWslLauncher = (p: string) => /[\\/](windows[\\/]system32|windowsapps)[\\/]/i.test(p);

/**
 * Finds a bash executable. On Windows that is Git for Windows' (found next to `git`, then in the usual install
 * folders); the WSL launcher is skipped on purpose. `PIPELINE_BASH_PATH` overrides the search.
 */
export async function resolveBashExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (env.PIPELINE_BASH_PATH) return (await fileExists(env.PIPELINE_BASH_PATH)) ? env.PIPELINE_BASH_PATH : null;

  const win = platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
  const candidates: string[] = [];

  if (win) {
    for (const dir of dirs) {
      // Git for Windows puts `git.exe` in <Git>\cmd and `bash.exe` in <Git>\bin
      if (await fileExists(path.join(dir, 'git.exe'))) candidates.push(path.join(dir, '..', 'bin', 'bash.exe'));
      candidates.push(path.join(dir, 'bash.exe'));
    }
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) candidates.push(path.join(base, 'Git', 'bin', 'bash.exe'));
    }
  } else {
    for (const dir of dirs) candidates.push(path.join(dir, 'bash'));
    candidates.push('/bin/bash', '/usr/bin/bash');
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!isWslLauncher(resolved) && (await fileExists(resolved))) return resolved;
  }
  return null;
}

// ----------------------------------------------------------------------------
// Command guard
// ----------------------------------------------------------------------------

const GUARD_RULES: Array<{ test: RegExp; reason: string }> = [
  { test: /(^|[\s;&|()<>"'=:])\.\.([\\/]|$|[\s;&|)"'])/, reason: 'parent-directory paths ("..") are not allowed; stay inside the workspace and use paths relative to it' },
  { test: /(^|[\s;&|()<>"'=:])(~|\$\{?HOME\}?|\$\{?USERPROFILE\}?)([\\/]|$|[\s;&|)"'])/, reason: 'the home directory is outside the workspace' },
  { test: /(^|[\s;&|()<>"'=:])(\/(etc|root|home|proc|sys|boot|var|usr|bin|sbin|dev|mnt)(\/|$)|\/[a-z]\/(users|windows|program)|[A-Za-z]:[\\/])/i, reason: 'absolute system paths are outside the workspace; use paths relative to it' },
  { test: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rRf][a-zA-Z]*\s+(-[a-zA-Z]*\s+)*(\/|\*|\.|\.\/|\.\/\*|~)(\s|$|[;&|])/, reason: 'recursive/forced removal of the workspace root or everything in it is not allowed; name the files to delete' },
  { test: /\b(sudo|doas|su|chown|mkfs|shutdown|reboot|diskpart|format)\b\s/, reason: 'privileged and system commands are not allowed' },
  { test: /\b(powershell|pwsh|cmd(\.exe)?\s+\/c)\b/i, reason: 'start no other shell from here; use bash commands' },
  { test: /\b(ssh|scp|sftp|nc|ncat|netcat|telnet)\b\s/, reason: 'remote shell and raw network tools are not allowed' },
  { test: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, reason: 'piping a download into a shell is not allowed' },
  { test: /\bgit\s+(push|remote|config|credential|reset\s+--hard|clean\b[^\n]*-[a-z]*[fdx])/, reason: 'git history and remotes are changed by people, not by agents (git status, diff, log, add and commit stay available)' },
  { test: /(^|[\s;&|()<>"'=:])\.env(\.(?!example\b|sample\b|template\b|defaults\b)[\w.-]+)?($|[\s;&|)"'<>])/, reason: 'environment files hold credentials and are off limits to the shell' },
  { test: /(^|[;&|]\s*)(pnpm|npm|yarn|bun)\s+(install|i|add|remove|rm|uninstall|update|up|upgrade|prune|ci|dedupe)(\s|$|[;&|])/i, reason: 'package-manager installs and dependency mutations are not allowed by agents (worktrees share a linked node_modules with the live server); use already-installed dependencies' },
];

/** Splits the command into the words that could be file paths. */
const pathLikeTokens = (command: string): string[] =>
  command.split(/[\s"'`;&|<>()=]+/).filter((t) => t.length > 1 && /[./\\]/.test(t));

/** Heuristic check for strictly read-only shell commands (no redirection or mutating utilities). */
const MUTATING_SHELL_REGEX =
  /(?:>>?|\btee\b|\bsed\s+[^\n]*-i\b|\bperl\s+[^\n]*-i\b|\b(?:mv|cp|rm|chmod|chown|touch|mkdir|rmdir|truncate|dd|install|ln|patch)\b|\b(?:node|python3?|ruby|php)\s+[^\n]*-[ec]\b|\bgit\s+(?:checkout|restore|apply|rm|mv)\b)/i;

export function isReadOnlyBashCommand(command: string): boolean {
  return !MUTATING_SHELL_REGEX.test(command);
}

/**
 * Throws when the command text trips a rule. Best-effort by nature: a shell can build any path at run time, so this
 * catches the honest mistake and the obvious attempt, and the journal and the change policy deal with the rest.
 */
export function assertBashCommandAllowed(command: string): void {
  if (!command || !command.trim()) throw new Error('Empty command');
  if (command.includes('\0')) throw new Error('Invalid command: null byte');
  if (command.length > MAX_COMMAND_CHARS) {
    throw new Error(`Command is ${command.length} characters, over the limit of ${MAX_COMMAND_CHARS}; write a script file into the workspace and run that`);
  }

  for (const rule of GUARD_RULES) {
    if (rule.test.test(command)) throw new Error(`Command refused: ${rule.reason}.`);
  }

  const readOnly = isReadOnlyBashCommand(command);
  // The same never-writable paths the file tools honour (.git, keys, PIPELINE_POLICY_DENY);
  // write-protected source files (readAllowed) may still be inspected by strictly read-only commands.
  for (const token of pathLikeTokens(command)) {
    const normalized = token.replace(/\\/g, '/').replace(/^\.\//, '');
    if (/(^|\/)node_modules(\/|$)/i.test(normalized)) continue;
    const verdict = evaluatePath(normalized);
    if (verdict.decision === 'DENY') {
      if (readOnly && verdict.readAllowed) continue;
      throw new Error(`Command refused: '${token}': ${verdict.reason}.`);
    }
  }
}

// ----------------------------------------------------------------------------
// Running it
// ----------------------------------------------------------------------------

/** Keeps the start and the end of a stream: the beginning has the command's own message, the end has the failure. */
class OutputCapture {
  private head = '';
  private tail = '';
  private dropped = 0;
  private readonly half = Math.max(1, Math.floor(MAX_OUTPUT_CHARS / 2));

  push(chunk: string): void {
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (!chunk) return;
    const combined = this.tail + chunk;
    if (combined.length > this.half) {
      this.dropped += combined.length - this.half;
      this.tail = combined.slice(-this.half);
    } else {
      this.tail = combined;
    }
  }

  get text(): string {
    const raw = this.dropped > 0 ? `${this.head}\n...[${this.dropped} characters omitted]...\n${this.tail}` : this.head + this.tail;
    return String(sanitizeLogValue(raw));
  }
}

/** Ends the process and everything it started: bash leaves children running when only it is killed. */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch {}
      });
      killer.unref();
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function clampTimeout(requested?: number): number {
  if (!requested || !Number.isFinite(requested) || requested <= 0) return Math.min(DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  return Math.min(Math.floor(requested), MAX_TIMEOUT_MS);
}

async function audit(
  eventType: 'BASH_COMMAND' | 'BASH_COMMAND_BLOCKED',
  payload: Record<string, unknown>,
  explicitTenantId?: string
): Promise<void> {
  const scope = getRunScope();
  const tenantId = explicitTenantId ?? scope?.tenantId ?? getRequestTenant()?.tenantId;
  if (!tenantId && process.env.NODE_ENV !== 'test') {
    throw new Error('Tenant Boundary Violation: Sandbox bash execution requires an explicit tenant context.');
  }
  await telemetryPipeline.recordEvent({
    runId: scope?.initiativeId ?? `bash-${globalThis.crypto.randomUUID()}`,
    tenantId: tenantId ?? 'test-tenant',
    eventType,
    payload,
  });
}

interface RawRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

/** How a command is started: on the host, or inside a container. */
export interface SandboxPlan {
  exe: string;
  args: string[];
  /** The container's name, so it can be killed when the process that started it is (killing `docker run` leaves the container going). */
  container?: string;
}

/**
 * Decides how `command` is run. Unset: bash on the host (the screen, snapshot and protected folders above are all that confine it).
 * `PIPELINE_SANDBOX_RUNTIME=docker`: in a container that has no network, no capabilities, no privilege escalation, limited
 * memory, CPU and processes, and only the working folder mounted; it needs `PIPELINE_SANDBOX_IMAGE` (an image with the tools the
 * agents use: bash, git, node). Any other value, or a missing image, is an error: a setting meant to confine commands must never
 * fall back to running them unconfined.
 *
 *   PIPELINE_SANDBOX_NETWORK=1     give the container a network (installs, fetches); default none
 *   PIPELINE_SANDBOX_MEMORY        default 2g        PIPELINE_SANDBOX_CPUS   default 2        PIPELINE_SANDBOX_PIDS  default 256
 */
export function planSandbox(
  executable: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  name = `pipeline-bash-${process.pid}-${Date.now().toString(36)}`,
  profile?: SandboxProfile
): SandboxPlan {
  const allowlist = profile?.egressAllowlist ?? parseEgressAllowlist(env.PIPELINE_SANDBOX_EGRESS_ALLOWLIST);
  if (allowlist.length > 0) {
    const egress = assertEgressAllowed(command, allowlist);
    if (!egress.allowed) throw new Error(`Command refused by egress allowlist: disallowed host(s) ${egress.blockedHosts.join(', ')}`);
  }
  if (profile) return planProfileSandbox(executable, command, cwd, profile, { name });
  const runtime = env.PIPELINE_SANDBOX_RUNTIME?.trim().toLowerCase();
  if (!runtime || runtime === 'none' || runtime === 'host') {
    const named = env.PIPELINE_SANDBOX_PROFILE?.trim();
    return named ? planProfileSandbox(executable, command, cwd, resolveSandboxProfile(named, env), { name }) : { exe: executable, args: ['-c', command] };
  }
  if (runtime === 'wsl2') {
    return planProfileSandbox(executable, command, cwd, { ...resolveSandboxProfile('wsl2', env), runtime: 'wsl2', egressAllowlist: allowlist }, { name });
  }
  if (runtime !== 'docker') {
    throw new Error(`PIPELINE_SANDBOX_RUNTIME=${runtime} is not supported (use "docker" or "wsl2"). Commands are refused rather than run unconfined.`);
  }
  const image = env.PIPELINE_SANDBOX_IMAGE?.trim();
  if (!image) throw new Error('PIPELINE_SANDBOX_RUNTIME=docker needs PIPELINE_SANDBOX_IMAGE (an image with bash, git and node). Commands are refused rather than run unconfined.');
  const network = /^(1|true|yes|on)$/i.test(env.PIPELINE_SANDBOX_NETWORK?.trim() ?? '');
  const args = [
    'run', '--rm', '--init', '--name', name,
    '--network', network ? 'bridge' : 'none',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--memory', env.PIPELINE_SANDBOX_MEMORY?.trim() || '2g',
    '--cpus', env.PIPELINE_SANDBOX_CPUS?.trim() || '2',
    '--pids-limit', env.PIPELINE_SANDBOX_PIDS?.trim() || '256',
    '--read-only', '--tmpfs', '/tmp:rw,size=256m',
    '-v', `${cwd}:/workspace`, '-w', '/workspace',
    '-e', 'CI=1', '-e', 'GIT_TERMINAL_PROMPT=0', '-e', 'NO_COLOR=1', '-e', 'HOME=/tmp',
  ];
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') args.push('--user', `${process.getuid()}:${process.getgid()}`);
  args.push(image, 'bash', '-c', command);
  return { exe: 'docker', args, container: name };
}

function spawnBash(executable: string, command: string, cwd: string, timeoutMs: number): Promise<RawRun> {
  return new Promise<RawRun>((resolve, reject) => {
    let plan: SandboxPlan;
    try {
      plan = planSandbox(executable, command, cwd);
    } catch (e) {
      reject(e);
      return;
    }
    const spawnExe = plan.exe;
    const spawnArgs = plan.args;

    const child = spawn(spawnExe, spawnArgs, {
      cwd,
      env: { ...sanitizeEnv(process.env), CI: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
      shell: false,
      // A process group on POSIX so the whole tree can be killed; stdin closed so nothing waits for input
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const out = new OutputCapture();
    const err = new OutputCapture();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    child.stdout?.setEncoding('utf8').on('data', (d: string) => out.push(d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => err.push(d));

    const finish = (result: RawRun) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const forceTerminate = () => {
      killTree(child);
      if (plan.container) execFile('docker', ['kill', plan.container], () => {});
      setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        setTimeout(() => {
          finish({ exitCode: null, stdout: out.text, stderr: err.text, timedOut, aborted });
        }, 1000);
      }, 500);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceTerminate();
    }, timeoutMs);

    const signal = getRunScope()?.signal;
    const onAbort = () => {
      aborted = true;
      forceTerminate();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (e) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(e);
      }
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout: out.text, stderr: err.text, timedOut, aborted });
    });
  });
}

/** Returns true when a search command (`grep`/`rg`/`git grep`) exited 1 simply because no lines matched (not an error). */
export function isBenignSearchNoMatch(command: string, exitCode: number | null, stdout: string, stderr: string): boolean {
  if (exitCode !== 1 || stdout.trim() !== '' || stderr.trim() !== '') return false;
  return /^(?:grep|egrep|fgrep|rg|git\s+grep)\b/i.test(command.trim());
}

export async function runBash(params: BashParams): Promise<BashResult> {
  const { command, workingDir = '.' } = params;
  const root = getWorkspaceRoot();
  const blocked = async (error: string): Promise<BashResult> => {
    await audit('BASH_COMMAND_BLOCKED', { command: sanitizeLogValue(command), reason: sanitizeLogValue(error) });
    return { status: 'BLOCKED', command, error };
  };

  if (!bashEnabled()) return blocked('The bash tool is switched off (PIPELINE_BASH=off).');
  const cap = checkCapability('canRunBash', getRunScope());
  if (!cap.allowed) return blocked(cap.reason);

  let cwd: string;
  try {
    assertBashCommandAllowed(command);
    cwd = resolveWorkspacePath(root, workingDir.trim() || '.');
    await assertNoSymlinkEscape(root, cwd);
    assertWritable(cwd);
  } catch (e: any) {
    return blocked(String(sanitizeLogValue(e.message)));
  }

  const stat = await fs.stat(cwd).catch(() => null);
  if (!stat?.isDirectory()) return blocked(`'${workingDir}' is not a folder under the workspace root (${root}). Paths are relative to that root.`);

  // Loop guards: repeated identical commands, excessive broad exploration, failing type-checks, and full suites
  const loopRefusal = gateBashCommand(command);
  if (loopRefusal) return blocked(loopRefusal);
  const gate = gateVerification(command, { requireFileChange: true });
  if (gate.refusal) return blocked(gate.refusal);

  const executable = await resolveBashExecutable();
  if (!executable) {
    return {
      status: 'ERROR',
      command,
      error: 'bash was not found. Install Git for Windows (or bash on Linux/macOS), or set PIPELINE_BASH_PATH to the executable.',
    };
  }

  const timeoutMs = clampTimeout(params.timeoutMs);
  const relCwd = path.relative(root, cwd) || '.';
  const started = Date.now();

  // The command can change any file under cwd: snapshot it so the change is journaled (and rolled back with the run).
  // Fails closed when the folder is too large to snapshot, in which case a narrower workingDir is the way forward.
  let watch: Awaited<ReturnType<NonNullable<ReturnType<typeof getActiveJournal>>['watchTree']>> | null = null;
  try {
    watch = (await getActiveJournal()?.watchTree(cwd)) ?? null;
  } catch (e: any) {
    return blocked(String(sanitizeLogValue(e.message)));
  }

  let changed: string[] = [];
  let raw: RawRun;
  try {
    raw = await withProtectedTrees(cwd, () => spawnBash(executable, command, cwd, timeoutMs));
  } catch (e: any) {
    changed = (await watch?.finish().catch(() => [])) ?? [];
    return blocked(String(sanitizeLogValue(e.message)));
  }
  changed = (await watch?.finish()) ?? [];
  if (changed.length > 0 || (!watch && raw.exitCode === 0 && !isReadOnlyBashCommand(command))) {
    recordWorkspaceMutation(changed.map((f) => path.relative(cwd, f).split(path.sep).join('/')));
  }

  const durationMs = Date.now() - started;
  const noMatch = !raw.aborted && !raw.timedOut && isBenignSearchNoMatch(command, raw.exitCode, raw.stdout, raw.stderr);
  const status: BashStatus = raw.aborted
    ? 'ABORTED'
    : raw.timedOut
      ? 'TIMED_OUT'
      : raw.exitCode === 0 || noMatch
        ? 'SUCCESS'
        : 'FAILED';
  const result: BashResult = {
    status,
    command,
    cwd: relCwd,
    exitCode: raw.exitCode,
    stdout: noMatch ? '(no matches)' : raw.stdout,
    stderr: raw.stderr,
    durationMs,
    ...(watch && { changedFiles: changed.map((f) => path.relative(cwd, f).split(path.sep).join('/')) }),
    ...(status === 'TIMED_OUT' && { error: `Command exceeded ${timeoutMs} ms and was killed. Run something shorter, or pass a larger timeoutMs (at most ${MAX_TIMEOUT_MS}).` }),
    ...(status === 'ABORTED' && { error: 'The run was stopped by the operator.' }),
  };
  const hint =
    status === 'ABORTED'
      ? null
      : gate.record(
          status === 'SUCCESS' ? 'SUCCESS' : 'FAILED',
          status === 'SUCCESS' ? undefined : `${raw.stderr}\n${raw.stdout}`
        );
  if (hint) result.error = result.error ? `${result.error} ${hint}` : hint;

  await audit(
    'BASH_COMMAND',
    {
      command: sanitizeLogValue(command),
      cwd: relCwd,
      status,
      exitCode: raw.exitCode,
      durationMs,
      changedFiles: changed.length,
    },
    params.tenantId
  );
  return result;
}

export const runBashTool = makeCallableTool(
  new FunctionTool({
    name: 'run_bash',
    description:
      'Runs a bash command in the workspace (Git Bash on Windows) and returns its exit code, stdout and stderr. Use it for ' +
      'listing, searching (grep, find), git status/diff/log/add/commit, running scripts, and chaining commands with pipes and &&. ' +
      'Paths are relative to the workspace root; "..", home, system and absolute paths, .git/.env/key files, sudo and git push are refused. ' +
      'Commands must finish on their own (no interactive prompts, no servers): they are killed at the timeout. ' +
      'A non-zero exit code is a FAILED result, not an error: read stderr and fix the cause.',
    parameters: z.object({
      command: z.string().describe('The bash command line, for example: grep -rn "TODO" src | head -20'),
      workingDir: z.string().optional().describe('Sub-directory of the workspace to run in (default: the workspace root)'),
      timeoutMs: z.number().optional().describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS})`),
      tenantId: z.string().optional().describe('Explicit tenant boundary identifier for multi-tenant isolation'),
    }),
    execute: async (params: BashParams) => runBash(params),
  })
);
