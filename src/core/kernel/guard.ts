/**
 * Kernel Capability Guard — least-privilege manifest enforcement for Lego Bricks.
 *
 * Every brick receives a scoped permission checker and a capability-scoped `fetch`
 * built strictly from its declared `permissions` manifest (fs globs, egress hosts,
 * loopback opt-in, db tables, capabilities, event topics).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { matchGlob } from '../security/capabilities.js';
import type { BrickPermission } from './contracts.js';

export type PermissionCheck =
  | { kind: 'fs'; mode: 'read' | 'write'; path: string }
  | { kind: 'egress'; host: string }
  | { kind: 'db'; table: string };

export class BrickPermissionError extends Error {
  override readonly name = 'BrickPermissionError';
  constructor(
    readonly brickId: string,
    message: string
  ) {
    super(`[Brick:${brickId}] Permission denied: ${message}`);
  }
}

export interface EgressDenyEvent {
  brickId: string;
  host: string;
  scheme: string;
  reason: string;
  hop: number;
  timestamp: string;
}

export interface ScopedFetchOptions {
  brickId: string;
  permissions: readonly BrickPermission[];
  upstreamFetch?: typeof globalThis.fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  maxRedirects?: number;
  onDeny?: (event: EgressDenyEvent) => void;
}

const PRIVATE_NON_LOOPBACK = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_NON_LOOPBACK.addSubnet(net, prefix, 'ipv4');
}
PRIVATE_NON_LOOPBACK.addAddress('::', 'ipv6');
for (const [net, prefix] of [
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['64:ff9b::', 96],
  ['2001::', 32],
  ['2002::', 16],
] as const) {
  PRIVATE_NON_LOOPBACK.addSubnet(net, prefix, 'ipv6');
}

const LOOPBACK_LIST = new BlockList();
LOOPBACK_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_LIST.addAddress('::1', 'ipv6');

function normalizeMappedIp(address: string): { ip: string; family: 0 | 4 | 6 } {
  const clean = address.trim().replace(/^\[|\]$/g, '');
  const mappedDec = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
  if (mappedDec) {
    const ip = mappedDec[1];
    return { ip, family: isIP(ip) as 0 | 4 | 6 };
  }
  const family = isIP(clean) as 0 | 4 | 6;
  if (family === 6) {
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (mappedHex) {
      const high = parseInt(mappedHex[1], 16);
      const low = parseInt(mappedHex[2], 16);
      const ip = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
      return { ip, family: 4 };
    }
  }
  return { ip: clean, family };
}

export function isLoopbackAddress(address: string): boolean {
  const { ip, family } = normalizeMappedIp(address);
  if (family === 0) return false;
  return LOOPBACK_LIST.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

export function isBlockedEgressAddress(address: string, allowLoopback = false): boolean {
  const { ip, family } = normalizeMappedIp(address);
  if (family === 0) return true;
  if (LOOPBACK_LIST.check(ip, family === 4 ? 'ipv4' : 'ipv6')) {
    return !allowLoopback;
  }
  return PRIVATE_NON_LOOPBACK.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

function findMatchingEgressPermission(
  permissions: readonly BrickPermission[],
  host: string
): { kind: 'egress'; hosts: string[]; allowLoopback?: boolean } | undefined {
  const norm = host.toLowerCase();
  for (const p of permissions) {
    if (p.kind !== 'egress') continue;
    if (p.hosts.some((h) => h.toLowerCase() === norm)) {
      return p;
    }
  }
  return undefined;
}

export function assertBrickPermission(
  brickId: string,
  permissions: readonly BrickPermission[],
  check: PermissionCheck
): void {
  if (check.kind === 'fs') {
    const allowed = permissions.some(
      (p) =>
        p.kind === 'fs' &&
        (p.mode === 'write' || check.mode === 'read') &&
        p.globs.some((g) => matchGlob(g, check.path))
    );
    if (!allowed) {
      throw new BrickPermissionError(brickId, `fs:${check.mode} on "${check.path}" is not in brick manifest`);
    }
    return;
  }

  if (check.kind === 'egress') {
    const host = check.host.replace(/^\[|\]$/g, '').toLowerCase();
    const matched = findMatchingEgressPermission(permissions, host);
    if (!matched) {
      throw new BrickPermissionError(brickId, `egress host "${host}" is not in brick manifest`);
    }
    return;
  }

  const table = check.table.toLowerCase();
  const allowed = permissions.some(
    (p) => p.kind === 'db' && p.tables.some((t) => t === '*' || t.toLowerCase() === table)
  );
  if (!allowed) {
    throw new BrickPermissionError(brickId, `db table "${table}" is not in brick manifest`);
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const results = await dnsLookup(hostname, { all: true });
  return results.map((r) => r.address);
}

function extractUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Creates a capability-scoped `fetch` wrapper for a Lego Brick.
 * Enforces scheme allowlist, manifest egress host allowlist, post-DNS private/metadata
 * CIDR blocking (with per-brick `allowLoopback` opt-in), and per-hop redirect validation.
 */
export function createScopedFetch(options: ScopedFetchOptions): typeof globalThis.fetch {
  const {
    brickId,
    permissions,
    upstreamFetch = globalThis.fetch,
    resolveHost = defaultResolveHost,
    maxRedirects = 5,
    onDeny,
  } = options;

  const deny = (host: string, scheme: string, reason: string, hop: number): never => {
    onDeny?.({
      brickId,
      host,
      scheme,
      reason,
      hop,
      timestamp: new Date().toISOString(),
    });
    throw new BrickPermissionError(brickId, reason);
  };

  async function validateTarget(rawUrl: string, hop: number): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return deny('<invalid>', '<invalid>', `invalid egress URL`, hop);
    }

    const scheme = parsed.protocol;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') {
      return deny(host, scheme, `blocked egress protocol "${scheme}"`, hop);
    }
    if (!host) {
      return deny('<empty>', scheme, `egress URL has no hostname`, hop);
    }

    const matched = findMatchingEgressPermission(permissions, host);
    if (!matched) {
      return deny(host, scheme, `egress host "${host}" is not in brick manifest`, hop);
    }

    const allowLoopback = matched.allowLoopback === true;
    if (isIP(host) !== 0) {
      if (isBlockedEgressAddress(host, allowLoopback)) {
        return deny(host, scheme, `egress IP "${host}" is in a blocked private/reserved range`, hop);
      }
      return parsed;
    }

    let addresses: string[];
    try {
      addresses = await resolveHost(host);
    } catch {
      return deny(host, scheme, `DNS resolution failed for egress host "${host}"`, hop);
    }
    if (addresses.length === 0) {
      return deny(host, scheme, `DNS resolution returned no addresses for "${host}"`, hop);
    }
    for (const addr of addresses) {
      if (isBlockedEgressAddress(addr, allowLoopback)) {
        return deny(
          host,
          scheme,
          `egress host "${host}" resolved to blocked address "${addr}"`,
          hop
        );
      }
    }
    return parsed;
  }

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let currentUrl = extractUrlString(input);
    let currentInit: RequestInit = { ...(init ?? {}), redirect: 'manual' };

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const safeUrl = await validateTarget(currentUrl, hop);
      const res = await upstreamFetch(safeUrl.toString(), currentInit);

      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }

      const location = res.headers.get('location');
      if (!location) {
        return res;
      }

      if (hop === maxRedirects) {
        return deny(
          safeUrl.hostname,
          safeUrl.protocol,
          `exceeded maximum redirect hops (${maxRedirects})`,
          hop + 1
        );
      }

      currentUrl = new URL(location, safeUrl).toString();
      if (res.status === 303) {
        currentInit = { ...currentInit, method: 'GET', body: undefined, redirect: 'manual' };
      }
    }

    throw new BrickPermissionError(brickId, `exceeded maximum redirect hops (${maxRedirects})`);
  }) as typeof globalThis.fetch;
}
