/**
 * Server-side GitHub CLI (`gh`) authentication service backing `/api/auth/github/*`.
 *
 * Security invariants:
 * - OAuth `device_code`, `access_token`, and PATs stay strictly server-side (never returned to browsers or written to logs).
 * - Credentials are persisted via `gh auth login --with-token` + `gh auth setup-git` and backed up to Google Drive when mounted
 *   (matching `deploy/colab/setup_github_auth.sh` and `github_auth_guard.ts`).
 */
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import {
  backupHostsToDrive,
  defaultGitHubAuthRunner,
  ensureGitHubCliAuth,
  resolveDriveSecretsDir,
  resolveGhHostsPath,
  sharedGitHubAuthMonitor,
  type GitHubAuthRunner,
  type GitHubAuthSource,
  type GitHubAuthStatus,
} from '../daemon/github_auth_guard.js';

/** Official GitHub CLI public OAuth Device Flow client ID (override via PIPELINE_GITHUB_OAUTH_CLIENT_ID). */
const DEFAULT_GH_OAUTH_CLIENT_ID = '178c6fc778ccc68e1d6a';
const DEFAULT_GH_OAUTH_SCOPES = 'repo read:org gist';
const DEFAULT_GH_HOST = 'github.com';

export interface GitHubAuthStatusResponse {
  installed: boolean;
  authenticated: boolean;
  host: string;
  login?: string;
  source: GitHubAuthSource;
  restored: boolean;
  checkedAt: number;
  error?: string;
  pendingDevice?: {
    sessionId: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    expiresAt: number;
    interval: number;
  };
}

export interface GitHubDeviceStartResponse {
  sessionId: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  expiresAt: number;
  interval: number;
}

export interface GitHubDevicePollResponse {
  status: 'pending' | 'authenticated' | 'expired' | 'denied' | 'error';
  interval?: number;
  slowDown?: boolean;
  error?: string;
  auth?: GitHubAuthStatusResponse;
}

interface PendingDeviceSession {
  sessionId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  interval: number;
}

export interface GitHubAuthServiceOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  driveSecretsDir?: string;
  runner?: GitHubAuthRunner;
  fetchImpl?: typeof fetch;
  onStatusUpdated?: (status: GitHubAuthStatus) => void;
}

/** Extracts the authenticated GitHub login from `gh auth status` stdout/stderr if present. */
export function parseGitHubLogin(output: string): string | undefined {
  // Matches both newer `Logged in to github.com account <user>` and older `Logged in to github.com as <user>`
  const match = output.match(/Logged in to [^\s]+ (?:account|as)\s+([A-Za-z0-9-]+)(?:\s|\(|$)/i);
  return match?.[1];
}

export class GitHubAuthService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly driveSecretsDir?: string;
  private readonly runner: GitHubAuthRunner;
  private readonly fetchImpl: typeof fetch;
  private readonly onStatusUpdated?: (status: GitHubAuthStatus) => void;
  private pendingSession?: PendingDeviceSession;

  constructor(options: GitHubAuthServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? os.homedir();
    this.driveSecretsDir = options.driveSecretsDir;
    this.runner = options.runner ?? defaultGitHubAuthRunner;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onStatusUpdated = options.onStatusUpdated;
  }

  private clientId(): string {
    return (
      this.env.PIPELINE_GITHUB_OAUTH_CLIENT_ID?.trim() ||
      this.env.GITHUB_OAUTH_CLIENT_ID?.trim() ||
      DEFAULT_GH_OAUTH_CLIENT_ID
    );
  }

  private scopes(): string {
    return this.env.PIPELINE_GITHUB_OAUTH_SCOPES?.trim() || DEFAULT_GH_OAUTH_SCOPES;
  }

  private activePendingDevice(): GitHubAuthStatusResponse['pendingDevice'] {
    if (!this.pendingSession) return undefined;
    const remainingSec = Math.floor((this.pendingSession.expiresAt - Date.now()) / 1000);
    if (remainingSec <= 0) {
      this.pendingSession = undefined;
      return undefined;
    }
    return {
      sessionId: this.pendingSession.sessionId,
      user_code: this.pendingSession.userCode,
      verification_uri: this.pendingSession.verificationUri,
      expires_in: remainingSec,
      expiresAt: this.pendingSession.expiresAt,
      interval: this.pendingSession.interval,
    };
  }

  async getStatus(): Promise<GitHubAuthStatusResponse> {
    const base = await ensureGitHubCliAuth({
      env: this.env,
      homeDir: this.homeDir,
      driveSecretsDir: this.driveSecretsDir,
      runner: this.runner,
    });
    this.onStatusUpdated?.(base);

    let login: string | undefined;
    if (base.installed && base.authenticated) {
      const statusOut = await this.runner.exec('gh', ['auth', 'status'], { env: this.env, timeoutMs: 10_000 });
      login = parseGitHubLogin(`${statusOut.stdout}\n${statusOut.stderr}`);
      this.pendingSession = undefined;
    }

    return {
      ...base,
      host: DEFAULT_GH_HOST,
      ...(login ? { login } : {}),
      ...(this.activePendingDevice() ? { pendingDevice: this.activePendingDevice() } : {}),
    };
  }

  async startDeviceFlow(): Promise<GitHubDeviceStartResponse> {
    const body = new URLSearchParams({
      client_id: this.clientId(),
      scope: this.scopes(),
    });

    const response = await this.fetchImpl('https://github.com/login/device/code', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof data.device_code !== 'string' || typeof data.user_code !== 'string') {
      const detail =
        typeof data.error_description === 'string'
          ? data.error_description
          : typeof data.error === 'string'
            ? data.error
            : `GitHub device flow request failed (${response.status})`;
      throw new Error(detail);
    }

    const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 900;
    const interval = typeof data.interval === 'number' && data.interval >= 1 ? data.interval : 5;
    const verificationUri =
      typeof data.verification_uri === 'string' && data.verification_uri.startsWith('https://')
        ? data.verification_uri
        : 'https://github.com/login/device';

    const sessionId = randomBytes(12).toString('hex');
    const expiresAt = Date.now() + expiresIn * 1000;

    this.pendingSession = {
      sessionId,
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri,
      expiresAt,
      interval,
    };

    return {
      sessionId,
      user_code: data.user_code,
      verification_uri: verificationUri,
      expires_in: expiresIn,
      expiresAt,
      interval,
    };
  }

  async pollDeviceFlow(sessionId?: string): Promise<GitHubDevicePollResponse> {
    const session = this.pendingSession;
    if (!session || (sessionId && session.sessionId !== sessionId)) {
      return { status: 'expired', error: 'No active GitHub device authorization session. Start a new code.' };
    }
    if (Date.now() >= session.expiresAt) {
      this.pendingSession = undefined;
      return { status: 'expired', error: 'Device code expired. Request a new code.' };
    }

    const body = new URLSearchParams({
      client_id: this.clientId(),
      device_code: session.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });

    const response = await this.fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (typeof data.access_token === 'string' && data.access_token.trim()) {
      const token = data.access_token.trim();
      this.pendingSession = undefined;
      const auth = await this.authenticateWithToken(token);
      return { status: 'authenticated', auth };
    }

    const errCode = typeof data.error === 'string' ? data.error : '';
    if (errCode === 'authorization_pending') {
      return { status: 'pending', interval: session.interval };
    }
    if (errCode === 'slow_down') {
      session.interval = typeof data.interval === 'number' && data.interval > session.interval ? data.interval : session.interval + 5;
      return { status: 'pending', interval: session.interval, slowDown: true };
    }
    if (errCode === 'expired_token') {
      this.pendingSession = undefined;
      return { status: 'expired', error: 'Device code expired before authorization completed.' };
    }
    if (errCode === 'access_denied') {
      this.pendingSession = undefined;
      return { status: 'denied', error: 'GitHub authorization was cancelled by the user.' };
    }

    const detail =
      typeof data.error_description === 'string'
        ? data.error_description
        : errCode || `GitHub token poll failed (${response.status})`;
    return { status: 'error', error: detail };
  }

  async authenticateWithToken(rawToken: string): Promise<GitHubAuthStatusResponse> {
    const token = rawToken.trim();
    if (!token) {
      throw new Error('GitHub token must not be empty');
    }

    const ver = await this.runner.exec('gh', ['--version'], { env: this.env, timeoutMs: 5_000 });
    if (ver.exitCode !== 0) {
      throw new Error('GitHub CLI (gh) is not installed on the server');
    }

    const login = await this.runner.exec('gh', ['auth', 'login', '-h', DEFAULT_GH_HOST, '-p', 'ssh', '--with-token'], {
      env: this.env,
      stdin: `${token}\n`,
      timeoutMs: 15_000,
    });
    if (login.exitCode !== 0) {
      const errLine = (login.stderr || login.stdout || 'gh auth login failed').trim().split('\n')[0];
      throw new Error(errLine || 'GitHub CLI token authentication failed');
    }

    await this.runner.exec('gh', ['auth', 'setup-git'], { env: this.env, timeoutMs: 10_000 });
    const ghHostsPath = resolveGhHostsPath(this.homeDir, this.env);
    const driveSecretsDir = resolveDriveSecretsDir(this.env, this.driveSecretsDir);
    await backupHostsToDrive(ghHostsPath, driveSecretsDir);

    this.pendingSession = undefined;
    return await this.getStatus();
  }

  async logout(): Promise<GitHubAuthStatusResponse> {
    this.pendingSession = undefined;
    const ver = await this.runner.exec('gh', ['--version'], { env: this.env, timeoutMs: 5_000 });
    if (ver.exitCode === 0) {
      await this.runner.exec('gh', ['auth', 'logout', '-h', DEFAULT_GH_HOST], {
        env: this.env,
        stdin: 'Y\n',
        timeoutMs: 10_000,
      });
    }
    return await this.getStatus();
  }
}

export const sharedGitHubAuthService = new GitHubAuthService({
  onStatusUpdated: () => {
    // Keep the health monitor snapshot in sync without triggering redundant loops in tests
    if (!process.env.VITEST) {
      void sharedGitHubAuthMonitor.checkNow().catch(() => undefined);
    }
  },
});
