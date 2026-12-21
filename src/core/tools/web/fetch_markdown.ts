/**
 * Stateless SSRF-Guarded Web Fetch + HTML-to-Markdown Extractor (`web:fetch`).
 *
 * Lets agents read static web pages in milliseconds without spinning up Playwright:
 * - Enforces `http:`/`https:` scheme only and blocks private/loopback/link-local/metadata IPs via `isPublicAddress`.
 * - Streams responses up to a strict `maxBytes` cap with an explicit `AbortSignal` timeout.
 * - Converts HTML to compact, LLM-ready Markdown (stripping scripts, styles, nav, and SVG noise).
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from './guard.js';

export interface WebFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Custom fetch (primarily for testing without real network). */
  fetch?: typeof fetch;
  /** Custom DNS resolver (primarily for testing). */
  resolveHost?: (hostname: string) => Promise<string[]>;
  userAgent?: string;
}

export interface WebFetchMarkdownResult {
  ok: boolean;
  url: string;
  status?: number;
  contentType?: string;
  title?: string;
  markdown: string;
  byteLength: number;
  truncated: boolean;
  error?: string;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'");
}

/** Lightweight, zero-dependency HTML-to-Markdown converter for LLM consumption. */
export function htmlToMarkdown(html: string): { title?: string; markdown: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : undefined;

  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inner.trim()}\n\n`)
    .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => `[${label.trim()}](${href})`)
    .replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, '\n\n```\n$1\n```\n\n')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<(?:p|div|section|article|br|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  s = decodeEntities(s)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, markdown: s };
}

/** Verifies URL scheme and checks that all resolved IPs are public (blocks SSRF / cloud metadata). */
export async function assertSafePublicUrl(
  rawUrl: string,
  resolveHost?: (hostname: string) => Promise<string[]>
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL protocol "${parsed.protocol}" (only http/https permitted)`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF blocked: host "${host}" is not a public internet address`);
  }

  if (isIP(host) !== 0) {
    if (!isPublicAddress(host)) {
      throw new Error(`SSRF blocked: IP "${host}" is in a private or reserved range`);
    }
    return parsed;
  }

  const addrs = resolveHost
    ? await resolveHost(host)
    : (await lookup(host, { all: true })).map((a) => a.address);

  if (addrs.length === 0 || addrs.some((addr) => !isPublicAddress(addr))) {
    throw new Error(`SSRF blocked: host "${host}" resolved to a non-public address`);
  }
  return parsed;
}

/** Fetches a public URL with SSRF protection and bounded streaming, returning clean Markdown. */
export async function fetchWebMarkdown(
  rawUrl: string,
  options: WebFetchOptions = {}
): Promise<WebFetchMarkdownResult> {
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const timeoutMs = Math.max(200, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let safeUrl: URL;
  try {
    safeUrl = await assertSafePublicUrl(rawUrl, options.resolveHost);
  } catch (err: any) {
    return {
      ok: false,
      url: rawUrl,
      markdown: '',
      byteLength: 0,
      truncated: false,
      error: err?.message ?? String(err),
    };
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`web_fetch timed out after ${timeoutMs}ms`)), timeoutMs);

  try {
    const httpFetch = options.fetch ?? fetch;
    const res = await httpFetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': options.userAgent ?? 'agent_pipline-web-fetch/1.0',
        accept: 'text/html, text/markdown, text/plain, application/json;q=0.8',
      },
      signal: controller.signal,
    });

    const contentType = res.headers.get('content-type') ?? 'text/plain';
    const chunks: Buffer[] = [];
    let byteLength = 0;
    let truncated = false;

    if (res.body && typeof (res.body as any).getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (byteLength + buf.length > maxBytes) {
          chunks.push(buf.subarray(0, maxBytes - byteLength));
          byteLength = maxBytes;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(buf);
        byteLength += buf.length;
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        chunks.push(buf.subarray(0, maxBytes));
        byteLength = maxBytes;
        truncated = true;
      } else {
        chunks.push(buf);
        byteLength = buf.length;
      }
    }

    const rawText = Buffer.concat(chunks).toString('utf8');
    const isHtml = /html/i.test(contentType) || /^\s*<!doctype\s+html/i.test(rawText) || /<html[\s>]/i.test(rawText);
    const extracted = isHtml ? htmlToMarkdown(rawText) : { markdown: rawText.trim() };

    return {
      ok: res.ok,
      url: safeUrl.toString(),
      status: res.status,
      contentType,
      title: extracted.title,
      markdown: extracted.markdown,
      byteLength,
      truncated,
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err: any) {
    return {
      ok: false,
      url: safeUrl.toString(),
      markdown: '',
      byteLength: 0,
      truncated: false,
      error: err?.message ?? String(err),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}
