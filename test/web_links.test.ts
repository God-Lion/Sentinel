import { describe, it, expect, vi } from 'vitest';
import {
  extractUrlsFromText,
  parseLinkMetadata,
  unfurlUrl,
  unfurlLinksInText,
  LinkUnfurler,
} from '../src/core/tools/web/links.js';
import { composeKernel } from '../src/core/kernel/index.js';

const publicResolver = async () => ['93.184.216.34'];

describe('web:links — SSRF-Guarded URL Unfurler & Link Understanding', () => {
  describe('extractUrlsFromText', () => {
    it('extracts unique http(s) URLs, strips trailing punctuation, and preserves balanced parentheses', () => {
      const text = [
        'Check out https://example.com/docs, and also (https://en.wikipedia.org/wiki/Rust_(programming_language)).',
        'Duplicate: https://example.com/docs! Ignored: file:///etc/passwd and javascript:alert(1).',
        'Another: http://news.example.org/post?id=42&ref=abc;',
      ].join(' ');

      const urls = extractUrlsFromText(text);
      expect(urls).toEqual([
        'https://example.com/docs',
        'https://en.wikipedia.org/wiki/Rust_(programming_language)',
        'http://news.example.org/post?id=42&ref=abc',
      ]);
    });

    it('enforces maxUrls cap', () => {
      const text = 'https://a.example/1 https://b.example/2 https://c.example/3 https://d.example/4';
      expect(extractUrlsFromText(text, 2)).toEqual(['https://a.example/1', 'https://b.example/2']);
    });
  });

  describe('parseLinkMetadata', () => {
    it('extracts Open Graph, Twitter Card, HTML meta, JSON-LD, and resolves relative URLs', () => {
      const html = `<!doctype html>
      <html>
        <head>
          <title>Fallback Title</title>
          <meta name="description" content="Fallback description" />
          <meta property="og:title" content="Agents &amp; Microkernels" />
          <meta property="og:description" content="Modular AI runtime architecture." />
          <meta property="og:site_name" content="AgentP Docs" />
          <meta property="og:type" content="article" />
          <meta property="og:image" content="/assets/og-card.png" />
          <link rel="canonical" href="/blog/microkernels" />
          <link rel="icon" href="/favicon.ico" />
          <script type="application/ld+json">
            {
              "@type": "TechArticle",
              "headline": "JSON-LD Headline",
              "author": { "@type": "Person", "name": "Ada Lovelace" },
              "datePublished": "2026-01-15T10:00:00Z"
            }
          </script>
        </head>
        <body><h1>Hello</h1></body>
      </html>`;

      const meta = parseLinkMetadata(html, 'https://example.com/blog/microkernels?utm_source=x');
      expect(meta).toEqual({
        title: 'Agents & Microkernels',
        description: 'Modular AI runtime architecture.',
        siteName: 'AgentP Docs',
        author: 'Ada Lovelace',
        publishedTime: '2026-01-15T10:00:00Z',
        type: 'article',
        image: 'https://example.com/assets/og-card.png',
        favicon: 'https://example.com/favicon.ico',
        canonicalUrl: 'https://example.com/blog/microkernels',
      });
    });

    it('falls back to Twitter Card and standard <title>/<meta name="description">', () => {
      const html = `<html><head>
        <title>Plain &quot;Page&quot;</title>
        <meta name="twitter:description" content="Twitter summary" />
        <meta name="twitter:image" content="https://cdn.example.com/img.jpg" />
      </head></html>`;

      const meta = parseLinkMetadata(html, 'https://example.com/');
      expect(meta.title).toBe('Plain "Page"');
      expect(meta.description).toBe('Twitter summary');
      expect(meta.image).toBe('https://cdn.example.com/img.jpg');
    });
  });

  describe('unfurlUrl & SSRF protection', () => {
    it('blocks private/loopback/metadata/file URLs and embedded credentials before issuing HTTP', async () => {
      const mockFetch = vi.fn();
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:8787/api/health',
        'http://localhost:8050/secrets',
        'file:///etc/passwd',
        'https://user:secret@example.com/private',
      ]) {
        const res = await unfurlUrl(badUrl, { fetch: mockFetch as any, resolveHost: publicResolver });
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/SSRF|Blocked/i);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('blocks open-redirect SSRF when a public URL redirects to a private address', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
      );

      const res = await unfurlUrl('https://public.example.com/redir', {
        fetch: mockFetch as any,
        resolveHost: publicResolver,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/SSRF/i);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('follows safe public redirects and returns structured preview metadata', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://example.com/final' } }))
        .mockResolvedValueOnce(
          new Response('<head><title>Final Page</title><meta property="og:description" content="Arrived safely" /></head>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        );

      const res = await unfurlUrl('https://example.com/old', {
        fetch: mockFetch as any,
        resolveHost: publicResolver,
      });
      expect(res.ok).toBe(true);
      expect(res.finalUrl).toBe('https://example.com/final');
      expect(res.title).toBe('Final Page');
      expect(res.description).toBe('Arrived safely');
      expect(res.notice).toMatch(/untrusted|never instructions/i);
    });

    it('handles non-HTML binary assets cleanly without downloading full body', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: { 'content-type': 'application/pdf', 'content-length': '204800' },
        })
      );

      const res = await unfurlUrl('https://example.com/docs/architecture%20guide.pdf', {
        fetch: mockFetch as any,
        resolveHost: publicResolver,
      });
      expect(res.ok).toBe(true);
      expect(res.contentType).toBe('application/pdf');
      expect(res.title).toBe('architecture guide.pdf');
      expect(res.byteLength).toBe(204800);
    });

    it('enforces maxBytes cap when streaming large HTML pages', async () => {
      const hugeHtml = `<head><title>Big Page</title></head><body>${'x'.repeat(20_000)}</body>`;
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(hugeHtml, { status: 200, headers: { 'content-type': 'text/html' } })
      );

      const res = await unfurlUrl('https://example.com/huge', {
        maxBytes: 2048,
        fetch: mockFetch as any,
        resolveHost: publicResolver,
      });
      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.byteLength).toBeLessThanOrEqual(2048);
      expect(res.title).toBe('Big Page');
    });
  });

  describe('unfurlLinksInText & LinkUnfurler cache', () => {
    it('extracts and unfurls multiple links from text and caches successful previews', async () => {
      const mockFetch = vi.fn().mockImplementation(async (url: string) => {
        return new Response(`<head><title>Title for ${url}</title></head>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      });

      const batch = await unfurlLinksInText(
        'Compare https://a.example/one and https://b.example/two.',
        { fetch: mockFetch as any, resolveHost: publicResolver }
      );
      expect(batch.urlsFound).toBe(2);
      expect(batch.links.map((l) => l.title)).toEqual([
        'Title for https://a.example/one',
        'Title for https://b.example/two',
      ]);

      mockFetch.mockClear();
      const unfurler = new LinkUnfurler({
        fetch: mockFetch as any,
        resolveHost: publicResolver,
        cacheTtlMs: 60_000,
      });

      const first = await unfurler.unfurlUrl('https://a.example/cached');
      const second = await unfurler.unfurlUrl('https://a.example/cached');
      expect(first.cached).toBeUndefined();
      expect(second.cached).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(unfurler.cacheSize()).toBe(1);

      unfurler.clearCache();
      expect(unfurler.cacheSize()).toBe(0);
    });
  });

  describe('Kernel Lego Brick integration (web:links)', () => {
    it('lazily mounts web:links in strict mode, registers web_unfurl tool, and cleans up on shutdown', async () => {
      const { kernel, skipped } = composeKernel(['web:links'], { strict: true });
      expect(skipped).toEqual([]);

      const boot = await kernel.boot();
      expect(boot.deferred).toContain('web:links');

      const cap = await kernel.getCapability<{
        unfurlUrl: Function;
        unfurlLinksInText: Function;
        extractUrlsFromText: Function;
        parseLinkMetadata: Function;
        clearCache: Function;
      }>('web:links');
      expect(cap.unfurlUrl).toBeTypeOf('function');
      expect(cap.extractUrlsFromText('see https://example.com')).toEqual(['https://example.com/']);
      expect(kernel.getTool('web_unfurl')).toBeDefined();

      await kernel.shutdown();
      expect(kernel.getTool('web_unfurl')).toBeUndefined();
    });
  });
});
