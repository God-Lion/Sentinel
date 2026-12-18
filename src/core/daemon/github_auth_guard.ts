/**
 * Automatic GitHub CLI (`gh`) authentication restore and health monitor.
 *
 * Keeps `gh` authenticated across restarts and ephemeral environments (e.g. Colab)
 * without manual logins by:
 *   1. Checking `gh auth status`
 *   2. Restoring `~/.config/gh/hosts.yml` from a Google Drive backup when present
 *   3. Authenticating non-interactively via `PIPELINE_GH_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`
 *   4. Backing up valid `~/.config/gh/hosts.yml` back to Google Drive when mounted
 *   5. Periodically re-checking health and exposing the cached snapshot to `/api/health` and `HealthMonitor`
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type GitHubAuthSource = 'existing' | 'drive-backup' | 'env-token' | 'missing' | 'none';

export interface GitHubAuthStatus {
  installed: boolean;
  authenticated: boolean;
  source: GitHubAuthSource;
  restored: boolean;
  checkedAt: number;
  error?: string;
}

export interface GitHubAuthRunner {
  exec(
    cmd: string,
    args: string[],
    options?: { stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface EnsureGitHubAuthOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  driveSecretsDir?: string;
  runner?: GitHubAuthRunner;
}

const DEFAULT_DRIVE_ROOT = '/content/drive/MyDrive';
const DEFAULT_CHECK_INTERVAL_MS = 15 * 60 * 1000;

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export const defaultGitHubAuthRunner: GitHubAuthRunner = {
  async exec(cmd, args, options = {}) {
    const timeout = options.timeoutMs ?? 15_000;
    const env = options.env ?? process.env;
    if (options.stdin !== undefined) {
      return await new Promise((resolve) => {
        const child = execFile(
          cmd,
          args,
          { env, timeout, windowsHide: true },
          (error, stdout, stderr) => {
            const exitCode = error && typeof (error as any).code === 'number' ? (error as any).code : error ? 1 : 0;
            resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          }
        );
        if (child.stdin) {
          child.stdin.write(options.stdin);
          child.stdin.end();
        }
      });
    }
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, { env, timeout, windowsHide: true });
      return { exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
    } catch (err: any) {
      const exitCode = typeof err?.code === 'number' ? err.code : 1;
      return {
        exitCode,
        stdout: String(err?.stdout ?? ''),
        stderr: String(err?.stderr ?? err?.message ?? ''),
      };
    }
  },
};

export function resolveGhHostsPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, 'gh', 'hosts.yml');
  return path.join(homeDir, '.config', 'gh', 'hosts.yml');
}

export function resolveDriveSecretsDir(env: NodeJS.ProcessEnv, explicit?: string): string {
  return explicit ?? env.PIPELINE_DRIVE_SECRETS_DIR?.trim() ?? path.join(DEFAULT_DRIVE_ROOT, 'agent_pipline_secrets');
}

function resolveEnvToken(env: NodeJS.ProcessEnv): string | undefined {
  const tok = env.PIPELINE_GH_TOKEN?.trim() || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  return tok || undefined;
}

export async function backupHostsToDrive(ghHostsPath: string, driveSecretsDir: string): Promise<boolean> {
  try {
    if (!(await pathExists(ghHostsPath))) return false;
    const driveParent = path.dirname(driveSecretsDir);
    if (!(await pathExists(driveSecretsDir)) && !(await pathExists(driveParent))) {
      return false;
    }
    await fs.mkdir(driveSecretsDir, { recursive: true });
    const driveHostsPath = path.join(driveSecretsDir, 'gh-hosts.yml');
    await fs.copyFile(ghHostsPath, driveHostsPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether `gh` is authenticated and attempts non-interactive recovery
 * (Drive backup restore, then env token login) if not. Never prompts interactively.
 */
export async function ensureGitHubCliAuth(options: EnsureGitHubAuthOptions = {}): Promise<GitHubAuthStatus> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const driveSecretsDir = resolveDriveSecretsDir(env, options.driveSecretsDir);
  const runner = options.runner ?? defaultGitHubAuthRunner;
  const ghHostsPath = resolveGhHostsPath(homeDir, env);
  const driveHostsPath = path.join(driveSecretsDir, 'gh-hosts.yml');
  const checkedAt = Date.now();

  // 1. Check whether `gh` binary exists
  const ver = await runner.exec('gh', ['--version'], { env, timeoutMs: 5_000 });
  if (ver.exitCode !== 0) {
    return {
      installed: false,
      authenticated: false,
      source: 'missing',
      restored: false,
      checkedAt,
      error: 'gh CLI is not installed',
    };
  }

  // 2. Fast path: already authenticated
  const initialStatus = await runner.exec('gh', ['auth', 'status'], { env, timeoutMs: 10_000 });
  if (initialStatus.exitCode === 0) {
    await backupHostsToDrive(ghHostsPath, driveSecretsDir);
    return {
      installed: true,
      authenticated: true,
      source: 'existing',
      restored: false,
      checkedAt,
    };
  }

  // 3. Attempt restore from Google Drive backup
  if (await pathExists(driveHostsPath)) {
    try {
      await fs.mkdir(path.dirname(ghHostsPath), { recursive: true });
      await fs.copyFile(driveHostsPath, ghHostsPath);
      if (process.platform !== 'win32') {
        await fs.chmod(ghHostsPath, 0o600).catch(() => {});
      }
      await runner.exec('gh', ['auth', 'setup-git'], { env, timeoutMs: 10_000 });
      const afterRestore = await runner.exec('gh', ['auth', 'status'], { env, timeoutMs: 10_000 });
      if (afterRestore.exitCode === 0) {
        return {
          installed: true,
          authenticated: true,
          source: 'drive-backup',
          restored: true,
          checkedAt,
        };
      }
    } catch {
      // Fall through to token-based recovery
    }
  }

  // 4. Attempt non-interactive token login via PIPELINE_GH_TOKEN / GH_TOKEN / GITHUB_TOKEN
  const token = resolveEnvToken(env);
  if (token) {
    const login = await runner.exec('gh', ['auth', 'login', '-h', 'github.com', '-p', 'ssh', '--with-token'], {
      env,
      stdin: `${token}\n`,
      timeoutMs: 15_000,
    });
    if (login.exitCode === 0) {
      await runner.exec('gh', ['auth', 'setup-git'], { env, timeoutMs: 10_000 });
      await backupHostsToDrive(ghHostsPath, driveSecretsDir);
      const afterToken = await runner.exec('gh', ['auth', 'status'], { env, timeoutMs: 10_000 });
      if (afterToken.exitCode === 0) {
        return {
          installed: true,
          authenticated: true,
          source: 'env-token',
          restored: true,
          checkedAt,
        };
      }
    }
  }

  const errText = (initialStatus.stderr || initialStatus.stdout || 'gh auth status failed').trim().split('\n')[0];
  return {
    installed: true,
    authenticated: false,
    source: 'none',
    restored: false,
    checkedAt,
    error: errText || 'GitHub CLI is not authenticated',
  };
}

export interface GitHubAuthMonitorOptions extends EnsureGitHubAuthOptions {
  intervalMs?: number;
  onStatus?: (status: GitHubAuthStatus) => void;
}

/**
 * Background monitor that ensures `gh` stays authenticated at startup and on a periodic interval.
 * Exposes the latest cached status synchronously for `/api/health` and `HealthMonitor`.
 */
export class GitHubAuthMonitor {
  private readonly options: GitHubAuthMonitorOptions;
  private readonly intervalMs: number;
  private timer?: NodeJS.Timeout;
  private status?: GitHubAuthStatus;
  private checking = false;

  constructor(options: GitHubAuthMonitorOptions = {}) {
    this.options = options;
    const envInterval = Number(process.env.PIPELINE_GH_AUTH_CHECK_INTERVAL_MS);
    this.intervalMs =
      options.intervalMs ??
      (Number.isFinite(envInterval) && envInterval >= 10_000 ? envInterval : DEFAULT_CHECK_INTERVAL_MS);
  }

  getStatus(): GitHubAuthStatus | undefined {
    return this.status;
  }

  async checkNow(): Promise<GitHubAuthStatus> {
    if (this.checking && this.status) return this.status;
    this.checking = true;
    try {
      const next = await ensureGitHubCliAuth(this.options);
      this.status = next;
      this.options.onStatus?.(next);
      return next;
    } finally {
      this.checking = false;
    }
  }

  start(): void {
    if (this.timer) return;
    if (/^(0|false|off|no)$/i.test(process.env.PIPELINE_GH_AUTH_MONITOR?.trim() ?? '')) return;
    void this.checkNow();
    this.timer = setInterval(() => {
      void this.checkNow();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

export const sharedGitHubAuthMonitor = new GitHubAuthMonitor();
