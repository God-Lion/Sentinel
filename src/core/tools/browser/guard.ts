/**
 * Zero-trust URL security guard for browser automation.
 *
 * Prevents SSRF attacks, local file disclosures (file://), browser internal probing (chrome://),
 * and access to private network resources or cloud metadata services (169.254.169.254).
 */
import { isPublicAddress } from '../web/guard.js';
import { isIP } from 'node:net';

const BANNED_PROTOCOLS = new Set([
  'file:',
  'chrome:',
  'about:',
  'data:',
  'javascript:',
  'vbscript:',
  'blob:',
  'view-source:',
]);

const PRIVATE_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private)$/i;

export interface UrlCheckResult {
  url?: URL;
  error?: string;
}

/**
 * Validates a URL before the browser agent navigates to it.
 * Refuses banned protocols, internal names, credentials, and non-public IPs.
 */
export function checkBrowserNavigationUrl(rawUrl: string): UrlCheckResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { error: `Invalid URL format: ${rawUrl.slice(0, 200)}` };
  }

  const protocol = url.protocol.toLowerCase();
  if (BANNED_PROTOCOLS.has(protocol)) {
    return { error: `Security violation: browser navigation to protocol "${protocol}" is strictly prohibited` };
  }

  if (protocol !== 'http:' && protocol !== 'https:') {
    return { error: `Only http:// and https:// URLs are permitted, got "${protocol}"` };
  }

  if (url.username || url.password) {
    return { error: 'URLs containing embedded credentials are prohibited' };
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    return { error: 'URL must contain a valid hostname' };
  }

  // Allow local test servers only if explicitly enabled
  const allowLocal = process.env.ALLOW_LOCAL_BROWSER === '1' || process.env.NODE_ENV === 'test';
  if (allowLocal && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) {
    return { url };
  }

  if (PRIVATE_NAME.test(host)) {
    return { error: `Private network host "${host}" is restricted from automated browsing` };
  }

  const ipFamily = isIP(host);
  if (ipFamily !== 0 && !isPublicAddress(host)) {
    return { error: `Target IP ${host} is a private, loopback, or cloud-metadata address and cannot be reached` };
  }

  return { url };
}
