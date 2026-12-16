/**
 * What a tool that fetches a URL on an agent's behalf may reach: the public internet, and nothing on the machine or the
 * network the pipeline runs on. A page an agent reads is untrusted, and so is the URL it picked: without this, "fetch
 * http://169.254.169.254/latest/meta-data" (cloud credentials) or "http://localhost:8050" (the memory server) is one
 * prompt injection away.
 *
 * The address check runs where the connection is made (`guardedLookup`), not before it, so a host name that resolves to a
 * public address when checked and to a private one when connected (DNS rebinding) is refused all the same.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
// IPv4: this network, private, CGNAT, loopback, link-local (cloud metadata), IETF/test/benchmark ranges, multicast, reserved, broadcast
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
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
  blocked.addSubnet(net, prefix, 'ipv4');
}
// IPv6: unspecified, loopback, unique-local, link-local, multicast, documentation, NAT64, Teredo, 6to4
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
for (const [net, prefix] of [
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['64:ff9b::', 96],
  ['2001::', 32],
  ['2002::', 16],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True for an address on the public internet. Anything that is not an IP address, or is in a private or reserved range, is not. */
export function isPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1] : address;
  const family = isIP(ip);
  if (family === 0) return false;
  // `::ffff:7f00:1` style (hex) IPv4-mapped addresses: the last 32 bits are the IPv4 address
  if (family === 6) {
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (hex) {
      const high = parseInt(hex[1], 16);
      const low = parseInt(hex[2], 16);
      return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

const PRIVATE_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private)$/i;

/** Why a URL may not be fetched, or undefined when it may. Cheap checks only; the address check is `guardedLookup`. */
export function checkFetchUrl(raw: string): { url: URL } | { error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `Not a valid URL: ${raw.slice(0, 200)}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: `Only http and https URLs can be fetched, not ${url.protocol}` };
  if (url.username || url.password) return { error: 'URLs with credentials in them are refused' };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return { error: 'The URL has no host' };
  if (PRIVATE_NAME.test(host)) return { error: `"${host}" is a local or private name, which is not fetched` };
  if (isIP(host) !== 0 && !isPublicAddress(host)) return { error: `${host} is a private or reserved address, which is not fetched` };
  return { url };
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A `lookup` for `http.request` that fails when the host resolves to any address that is not public. */
export function guardedLookup(hostname: string, options: { all?: boolean; family?: number } | number | undefined, callback: LookupCallback): void {
  const opts = typeof options === 'object' && options !== null ? options : {};
  dnsLookup(hostname, { all: true, family: opts.family }, (err, addresses) => {
    if (err) return callback(err, '');
    const list = addresses as LookupAddress[];
    const bad = list.find((entry) => !isPublicAddress(entry.address));
    if (bad || list.length === 0) {
      const refused: NodeJS.ErrnoException = new Error(`"${hostname}" resolves to ${bad?.address ?? 'nothing'}, which is not a public address`);
      refused.code = 'EBLOCKED';
      return callback(refused, '');
    }
    if (opts.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}
