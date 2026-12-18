import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ensureGitHubCliAuth,
  GitHubAuthMonitor,
  type GitHubAuthRunner,
} from '../src/core/daemon/github_auth_guard.js';
import { HealthMonitor } from '../src/core/daemon/health.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('ensureGitHubCliAuth', () => {
  it('reports missing when gh binary is not installed', async () => {
    const runner: GitHubAuthRunner = {
      async exec() {
        return { exitCode: 127, stdout: '', stderr: 'gh: not found' };
      },
    };
    const res = await ensureGitHubCliAuth({ runner, env: {} });
    expect(res.installed).toBe(false);
    expect(res.authenticated).toBe(false);
    expect(res.source).toBe('missing');
  });

  it('backs up hosts.yml to Drive when already authenticated', async () => {
    const homeDir = await makeTempDir('gh-home-');
    const driveDir = await makeTempDir('gh-drive-');
    const ghHosts = path.join(homeDir, '.config', 'gh', 'hosts.yml');
    await fs.mkdir(path.dirname(ghHosts), { recursive: true });
    await fs.writeFile(ghHosts, 'github.com:\n  user: God-Lion\n', 'utf8');

    const runner: GitHubAuthRunner = {
      async exec(_cmd, args) {
        if (args[0] === '--version') return { exitCode: 0, stdout: 'gh version 2.65.0', stderr: '' };
        if (args[0] === 'auth' && args[1] === 'status') return { exitCode: 0, stdout: 'Logged in', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    };

    const res = await ensureGitHubCliAuth({
      runner,
      env: {},
      homeDir,
      driveSecretsDir: driveDir,
    });
    expect(res.installed).toBe(true);
    expect(res.authenticated).toBe(true);
    expect(res.source).toBe('existing');
    expect(res.restored).toBe(false);

    const backedUp = await fs.readFile(path.join(driveDir, 'gh-hosts.yml'), 'utf8');
    expect(backedUp).toContain('God-Lion');
  });

  it('restores hosts.yml from Drive backup when unauthenticated', async () => {
    const homeDir = await makeTempDir('gh-home-');
    const driveDir = await makeTempDir('gh-drive-');
    await fs.writeFile(path.join(driveDir, 'gh-hosts.yml'), 'github.com:\n  user: restored-user\n', 'utf8');

    let statusCalls = 0;
    const calls: string[][] = [];
    const runner: GitHubAuthRunner = {
      async exec(_cmd, args) {
        calls.push(args);
        if (args[0] === '--version') return { exitCode: 0, stdout: 'gh version 2.65.0', stderr: '' };
        if (args[0] === 'auth' && args[1] === 'status') {
          statusCalls++;
          return statusCalls === 1
            ? { exitCode: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' }
            : { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        if (args[0] === 'auth' && args[1] === 'setup-git') return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    };

    const res = await ensureGitHubCliAuth({
      runner,
      env: {},
      homeDir,
      driveSecretsDir: driveDir,
    });
    expect(res.authenticated).toBe(true);
    expect(res.source).toBe('drive-backup');
    expect(res.restored).toBe(true);

    const restored = await fs.readFile(path.join(homeDir, '.config', 'gh', 'hosts.yml'), 'utf8');
    expect(restored).toContain('restored-user');
    expect(calls.some((a) => a[0] === 'auth' && a[1] === 'setup-git')).toBe(true);
  });

  it('authenticates via PIPELINE_GH_TOKEN when Drive backup is absent', async () => {
    const homeDir = await makeTempDir('gh-home-');
    const driveDir = path.join(await makeTempDir('gh-drive-missing-'), 'nonexistent');

    let statusCalls = 0;
    let receivedStdin = '';
    const runner: GitHubAuthRunner = {
      async exec(_cmd, args, opts) {
        if (args[0] === '--version') return { exitCode: 0, stdout: 'gh version 2.65.0', stderr: '' };
        if (args[0] === 'auth' && args[1] === 'status') {
          statusCalls++;
          return statusCalls === 1
            ? { exitCode: 1, stdout: '', stderr: 'not logged in' }
            : { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        if (args[0] === 'auth' && args[1] === 'login') {
          receivedStdin = opts?.stdin ?? '';
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'auth' && args[1] === 'setup-git') return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    };

    const res = await ensureGitHubCliAuth({
      runner,
      env: { PIPELINE_GH_TOKEN: 'ghp_test_token_123' },
      homeDir,
      driveSecretsDir: driveDir,
    });
    expect(res.authenticated).toBe(true);
    expect(res.source).toBe('env-token');
    expect(res.restored).toBe(true);
    expect(receivedStdin.trim()).toBe('ghp_test_token_123');
  });

  it('surfaces unauthenticated gh warning in HealthMonitor', async () => {
    const runner: GitHubAuthRunner = {
      async exec(_cmd, args) {
        if (args[0] === '--version') return { exitCode: 0, stdout: 'gh version 2.65.0', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' };
      },
    };
    const monitor = new GitHubAuthMonitor({
      runner,
      env: {},
      homeDir: await makeTempDir('gh-home-'),
      driveSecretsDir: path.join(await makeTempDir('gh-drive-'), 'missing'),
    });
    await monitor.checkNow();

    const health = new HealthMonitor({ githubAuth: monitor });
    const report = health.getReport();
    expect(report.subsystems.githubAuth?.authenticated).toBe(false);
    expect(report.status).toBe('DEGRADED');
    expect(report.warnings?.some((w) => w.includes('GitHub CLI is not authenticated'))).toBe(true);
  });
});
