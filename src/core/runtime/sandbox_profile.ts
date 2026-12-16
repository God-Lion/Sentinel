/**
 * First-class sandboxed execution profiles: container/WSL2 isolation, outbound egress allowlists,
 * read-only mounts, and ephemeral JIT-validated secret injection (never leaking host `.env` secrets).
 */
import * as path from 'node:path';
import {
  validateCryptographicJitCredentials,
  type JitCredentialPayload,
} from '../security/jitCredentials.js';

export type SandboxRuntimeKind = 'host' | 'docker' | 'wsl2';

export interface SandboxProfile {
  name: string;
  runtime: SandboxRuntimeKind;
  image?: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  readOnlyRootFs: boolean;
  readOnlyMounts: Array<{ hostPath: string; containerPath: string }>;
  egressAllowlist: string[];
  allowedSecretScopes: string[];
}

export interface EphemeralSecretInjectionResult {
  env: Record<string, string>;
  injectedKeys: string[];
  rejected: Array<{ tokenId: string; reason: string }>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
const URL_REGEX = /\bhttps?:\/\/([^\s/:@"'`<>|;&)]+)/gi;

/** Converts a Windows path (`C:\Users\dev\repo`) into its WSL2 `/mnt/c/Users/dev/repo` path. */
export function toWslPath(winPath: string): string {
  const normalized = winPath.trim();
  const match = normalized.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!match) return normalized.replace(/\\/g, '/');
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/** Parses comma-separated egress domains/hosts into normalized lowercase entries. */
export function parseEgressAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

function hostMatchesAllowlist(host: string, allowlist: readonly string[]): boolean {
  const lower = host.toLowerCase();
  if (LOCAL_HOSTS.has(lower)) return true;
  for (const entry of allowlist) {
    if (entry === '*') return true;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // '.domain'
      if (lower.endsWith(suffix) || lower === entry.slice(2)) return true;
    } else if (lower === entry) {
      return true;
    }
  }
  return false;
}

/** Checks outbound HTTP(S) hostnames referenced in `command` against `allowlist`. */
export function assertEgressAllowed(command: string, allowlist: readonly string[]): { allowed: boolean; blockedHosts: string[] } {
  const blocked: string[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(URL_REGEX.source, 'gi');
  while ((match = re.exec(command)) !== null) {
    const host = match[1].toLowerCase();
    if (!hostMatchesAllowlist(host, allowlist) && !blocked.includes(host)) {
      blocked.push(host);
    }
  }
  return { allowed: blocked.length === 0, blockedHosts: blocked };
}

function defaultProfileFromEnv(name: string, env: NodeJS.ProcessEnv): SandboxProfile {
  const rawRuntime = env.PIPELINE_SANDBOX_RUNTIME?.trim().toLowerCase();
  const runtime: SandboxRuntimeKind =
    rawRuntime === 'docker' ? 'docker' : rawRuntime === 'wsl2' ? 'wsl2' : 'host';
  const pids = Number(env.PIPELINE_SANDBOX_PIDS);
  return {
    name,
    runtime,
    image: env.PIPELINE_SANDBOX_IMAGE?.trim() || undefined,
    memory: env.PIPELINE_SANDBOX_MEMORY?.trim() || '2g',
    cpus: env.PIPELINE_SANDBOX_CPUS?.trim() || '2',
    pidsLimit: Number.isFinite(pids) && pids > 0 ? Math.floor(pids) : 256,
    readOnlyRootFs: true,
    readOnlyMounts: [],
    egressAllowlist: parseEgressAllowlist(env.PIPELINE_SANDBOX_EGRESS_ALLOWLIST),
    allowedSecretScopes: [],
  };
}

/** Resolves a named sandbox profile from `PIPELINE_SANDBOX_PROFILES` JSON, falling back to `PIPELINE_SANDBOX_*` defaults. */
export function resolveSandboxProfile(profileName = 'default', env: NodeJS.ProcessEnv = process.env): SandboxProfile {
  const base = defaultProfileFromEnv(profileName, env);
  const rawProfiles = env.PIPELINE_SANDBOX_PROFILES?.trim();
  if (!rawProfiles) return base;
  try {
    const parsed = JSON.parse(rawProfiles) as Record<string, Partial<SandboxProfile>>;
    const override = parsed?.[profileName];
    if (!override || typeof override !== 'object') return base;
    return {
      ...base,
      ...override,
      name: profileName,
      runtime: override.runtime === 'docker' || override.runtime === 'wsl2' || override.runtime === 'host' ? override.runtime : base.runtime,
      readOnlyMounts: Array.isArray(override.readOnlyMounts) ? override.readOnlyMounts : base.readOnlyMounts,
      egressAllowlist: Array.isArray(override.egressAllowlist)
        ? override.egressAllowlist.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
        : base.egressAllowlist,
      allowedSecretScopes: Array.isArray(override.allowedSecretScopes)
        ? override.allowedSecretScopes.map(String)
        : base.allowedSecretScopes,
    };
  } catch {
    return base;
  }
}

/**
 * Validates JIT credentials cryptographically and injects ONLY matching scoped ephemeral secrets into a sandbox env map.
 * Never reads or forwards ambient host `.env` secrets.
 */
export async function buildEphemeralSecretEnv(input: {
  credentials: JitCredentialPayload[];
  secretValues: Record<string, string>;
  requiredScope: string;
  signingSecret: string;
  nowMs?: number;
}): Promise<EphemeralSecretInjectionResult> {
  const env: Record<string, string> = {};
  const injectedKeys: string[] = [];
  const rejected: Array<{ tokenId: string; reason: string }> = [];

  for (const cred of input.credentials) {
    const check = await validateCryptographicJitCredentials(cred, {
      requiredScope: input.requiredScope,
      signingSecret: input.signingSecret,
      currentTimeMs: input.nowMs,
    });
    if (!check.valid) {
      rejected.push({ tokenId: cred.tokenId || 'unknown', reason: check.reason ?? check.errorCode ?? 'invalid' });
      continue;
    }
    const key = cred.subject.trim();
    if (key && Object.prototype.hasOwnProperty.call(input.secretValues, key)) {
      env[key] = input.secretValues[key];
      injectedKeys.push(key);
    }
  }

  return { env, injectedKeys, rejected };
}

/** Plans command execution under a `SandboxProfile` (`host`, `docker`, or `wsl2`) with egress and ephemeral secret enforcement. */
export function planProfileSandbox(
  executable: string,
  command: string,
  cwd: string,
  profile: SandboxProfile,
  opts: { name?: string; ephemeralEnv?: Record<string, string> } = {}
): { exe: string; args: string[]; container?: string } {
  if (profile.runtime !== 'host' || profile.egressAllowlist.length > 0) {
    const egress = assertEgressAllowed(command, profile.egressAllowlist);
    if (!egress.allowed) {
      throw new Error(`Command blocked by sandbox egress policy (${profile.name}): disallowed host(s) ${egress.blockedHosts.join(', ')}`);
    }
  }

  const ephemeralEntries = Object.entries(opts.ephemeralEnv ?? {}).filter(([k]) => /^[A-Z0-9_]+$/i.test(k));

  if (profile.runtime === 'host') {
    return { exe: executable, args: ['-c', command] };
  }

  if (profile.runtime === 'wsl2') {
    const wslCwd = toWslPath(path.resolve(cwd));
    const envArgs = ['CI=1', 'GIT_TERMINAL_PROMPT=0', 'NO_COLOR=1', ...ephemeralEntries.map(([k, v]) => `${k}=${v}`)];
    return {
      exe: 'wsl.exe',
      args: ['--cd', wslCwd, '--', 'env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', ...envArgs, 'bash', '-c', command],
    };
  }

  if (!profile.image) {
    throw new Error(`Sandbox profile '${profile.name}' uses docker runtime and requires an image`);
  }
  const containerName = opts.name ?? `pipeline-bash-${process.pid}-${Date.now().toString(36)}`;
  const args = [
    'run', '--rm', '--init', '--name', containerName,
    '--network', profile.egressAllowlist.length > 0 ? 'bridge' : 'none',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--memory', profile.memory,
    '--cpus', profile.cpus,
    '--pids-limit', String(profile.pidsLimit),
    ...(profile.readOnlyRootFs ? ['--read-only', '--tmpfs', '/tmp:rw,size=256m'] : []),
    '-v', `${cwd}:/workspace`,
    '-w', '/workspace',
  ];
  for (const mount of profile.readOnlyMounts) {
    args.push('-v', `${mount.hostPath}:${mount.containerPath}:ro`);
  }
  args.push('-e', 'CI=1', '-e', 'GIT_TERMINAL_PROMPT=0', '-e', 'NO_COLOR=1', '-e', 'HOME=/tmp');
  for (const [k, v] of ephemeralEntries) args.push('-e', `${k}=${v}`);
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    args.push('--user', `${process.getuid()}:${process.getgid()}`);
  }
  args.push(profile.image, 'bash', '-c', command);
  return { exe: 'docker', args, container: containerName };
}
