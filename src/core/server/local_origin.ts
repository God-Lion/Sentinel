/**
 * Security: CIDR and origin verification for same-machine and trusted-proxy deployments.
 *
 * Prevents DNS rebinding, cross-site request forgery (CSRF), and external Host header spoofing.
 */

export const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
export const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
import { isProductionMode } from '../security/provenance.js';

/** Default private & loopback CIDR blocks considered trusted when trustProxy is enabled */
const DEFAULT_TRUSTED_CIDRS = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

function ipToLong(ip: string): number {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) return -1;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/** Checks whether an IPv4 address falls within a given CIDR block */
export function isIpInCidr(ip: string, cidr: string): boolean {
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (cidr.startsWith('::ffff:')) cidr = cidr.slice(7);

  if (ip === cidr) return true;
  if (!cidr.includes('/')) return ip === cidr;

  const [range, prefixStr] = cidr.split('/');
  const prefix = parseInt(prefixStr, 10);
  if (isNaN(prefix) || prefix < 0 || prefix > 32) return false;

  const ipNum = ipToLong(ip);
  const rangeNum = ipToLong(range);
  if (ipNum === -1 || rangeNum === -1) return false;

  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (rangeNum & mask);
}

/** Whether an IP address is a loopback address (IPv4 127.0.0.0/8 or IPv6 ::1) */
export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip === '::1' || isIpInCidr(ip, '127.0.0.0/8');
}

/** Configured trusted proxy CIDRs from PIPELINE_TRUST_PROXY */
export function getTrustedProxyCidrs(env: NodeJS.ProcessEnv = process.env): string[] {
  const setting = env.PIPELINE_TRUST_PROXY?.trim();
  if (!setting || /^(off|0|false)$/i.test(setting)) return [];
  if (/^(on|1|true|loopback)$/i.test(setting)) return DEFAULT_TRUSTED_CIDRS;
  return setting.split(',').map((c) => c.trim()).filter(Boolean);
}

/** Whether the given remote IP belongs to a trusted proxy or loopback */
export function isTrustedRemoteAddress(remoteIp: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!remoteIp) return !isProductionMode(env); // Fail closed in production when remote IP is unknown
  let normalized = remoteIp;
  if (normalized.startsWith('::ffff:')) normalized = normalized.slice(7);
  if (isLoopbackIp(normalized)) return true;

  const trusted = getTrustedProxyCidrs(env);
  return trusted.some((cidr) => isIpInCidr(normalized, cidr));
}

/** Whether `host` is in a comma list of hosts: exact, `*.example.com` for subdomains, or `*` for any. The port is ignored. */
function extractHostname(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end !== -1) return host.slice(1, end).toLowerCase();
  }
  return host.split(':')[0].toLowerCase();
}

function matchesHostList(host: string, list: string): boolean {
  if (list === '*') return true;
  const hostWithoutPort = extractHostname(host);
  const patterns = list.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return patterns.some((p) => p === hostWithoutPort || (p.startsWith('*.') && hostWithoutPort.endsWith(p.slice(1))));
}

/** Configured host allowlist from PIPELINE_ALLOWED_HOSTS */
export function isHostAllowed(host: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!host) return false;
  if (LOCAL_HOST.test(host)) return true;

  const allowed = env.PIPELINE_ALLOWED_HOSTS?.trim();
  return !!allowed && matchesHostList(host, allowed);
}

/**
 * Translates `PIPELINE_ALLOWED_HOSTS` into Vite's `server.allowedHosts` option (`true` or `string[]`).
 * Returns `undefined` when unset so Vite keeps its default localhost-only restriction.
 */
export function viteAllowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): true | string[] | undefined {
  const raw = env.PIPELINE_ALLOWED_HOSTS?.trim();
  if (!raw) return undefined;

  const entries = raw.split(',').map((h) => h.trim()).filter(Boolean);
  if (entries.length === 0) return undefined;
  if (entries.some((h) => h === '*' || /^true$/i.test(h))) return true;

  const mapped: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let host: string;
    if (entry.startsWith('*.')) {
      const base = extractHostname(entry.slice(2));
      host = base ? `.${base}` : '';
    } else if (entry.startsWith('.')) {
      const base = extractHostname(entry.slice(1));
      host = base ? `.${base}` : '';
    } else {
      host = extractHostname(entry);
    }
    if (host && !seen.has(host)) {
      seen.add(host);
      mapped.push(host);
    }
  }
  return mapped.length > 0 ? mapped : undefined;
}

/** Configured origin allowlist: PIPELINE_ALLOWED_ORIGINS when set, else PIPELINE_ALLOWED_HOSTS */
export function isOriginAllowed(origin: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!origin) return true;
  if (LOCAL_ORIGIN.test(origin)) return true;

  const allowed = env.PIPELINE_ALLOWED_ORIGINS?.trim() || env.PIPELINE_ALLOWED_HOSTS?.trim();
  if (!allowed) return false;
  if (allowed === '*') return true;

  try {
    return matchesHostList(new URL(origin).host, allowed);
  } catch {
    return false;
  }
}

/**
 * Validates request origin and host.
 * If `remoteAddress` is provided and comes from an untrusted external network, Host header spoofing is rejected.
 */
export function isLocalRequest(
  headers: { host?: string; origin?: string; 'x-forwarded-for'?: string | string[] },
  remoteAddress?: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  // If remote address is known and NOT a trusted proxy / loopback, block external connections attempting Host header spoofing
  if (remoteAddress && !isTrustedRemoteAddress(remoteAddress, env)) {
    return false;
  }

  // Host header check
  const host = headers.host ?? '';
  if (!isHostAllowed(host, env)) {
    return false;
  }

  // Origin check for browser requests (CSRF guard)
  if (headers.origin && !isOriginAllowed(headers.origin, env)) {
    return false;
  }

  return true;
}
