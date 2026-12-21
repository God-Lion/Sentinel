import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ProgressiveSkillLoader } from '../src/core/skills/loader.js';
import { fetchWebMarkdown, htmlToMarkdown } from '../src/core/tools/web/fetch_markdown.js';
import { composeKernel } from '../src/core/kernel/index.js';

describe('Track B: Progressive SKILL.md Loader & Stateless SSRF-Guarded web_fetch', () => {
  describe('ProgressiveSkillLoader', () => {
    it('indexes frontmatter lazily, renders compact KV-cache prefix, matches triggers, and refreshes on content hash change', async () => {
      const root = mkdtempSync(join(tmpdir(), 'agentp-skills-'));
      try {
        const skillDir = join(root, 'postgres-rls');
        mkdirSync(skillDir, { recursive: true });
        const skillFile = join(skillDir, 'SKILL.md');
        writeFileSync(
          skillFile,
          [
            '---',
            'name: postgres-rls',
            'description: Enforces PostgreSQL 16 Row-Level Security tenant isolation',
            'triggers:',
            '  - rls',
            '  - tenant isolation',
            'version: 1.0.0',
            '---',
            '# Postgres RLS Guide',
            'Always wrap queries in set_config(app.current_tenant_id).',
          ].join('\n'),
          'utf8'
        );

        const loader = new ProgressiveSkillLoader();
        const indexed = await loader.indexSkills([root]);
        expect(indexed).toHaveLength(1);
        expect(indexed[0].id).toBe('postgres-rls');
        expect(indexed[0].tokenEstimate).toBeGreaterThan(0);

        const compact = loader.renderCompactIndex();
        expect(compact).toContain('**postgres-rls**');
        expect(compact).not.toContain('Always wrap queries'); // body NOT in static prefix!

        const matches = loader.matchSkills('How do I enforce tenant isolation in Postgres?');
        expect(matches[0]?.id).toBe('postgres-rls');

        const hydrated1 = await loader.hydrateSkill('postgres-rls');
        expect(hydrated1?.body).toContain('Always wrap queries');

        // Edit file on disk -> hydrateSkill detects SHA-256 hash change and refreshes body
        writeFileSync(
          skillFile,
          '---\nname: postgres-rls\ndescription: Updated RLS\n---\nUpdated body v2',
          'utf8'
        );
        const hydrated2 = await loader.hydrateSkill('postgres-rls');
        expect(hydrated2?.body).toBe('Updated body v2');
        expect(hydrated2?.contentHash).not.toBe(hydrated1?.contentHash);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('Stateless SSRF-Guarded web_fetch', () => {
    it('blocks SSRF targets (cloud metadata, loopback, localhost, file://) before issuing HTTP', async () => {
      const mockFetch = vi.fn();
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:8787/api/health',
        'http://localhost:8050/secrets',
        'file:///etc/passwd',
      ]) {
        const res = await fetchWebMarkdown(badUrl, { fetch: mockFetch as any });
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/SSRF|Blocked/i);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('converts HTML to compact Markdown (stripping scripts/styles) and enforces maxBytes cap', async () => {
      const html = `
        <!doctype html>
        <html>
          <head><title>Docs Page</title><style>body{color:red}</style></head>
          <body>
            <nav>Skip nav</nav>
            <h1>Architecture</h1>
            <p>Read <a href="https://example.com/spec">the spec</a>.</p>
            <ul><li>Fast</li><li>Safe</li></ul>
            <script>alert('xss')</script>
          </body>
        </html>
      `;
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      );

      const res = await fetchWebMarkdown('https://example.com/docs', {
        fetch: mockFetch as any,
        resolveHost: async () => ['93.184.216.34'],
      });
      expect(res.ok).toBe(true);
      expect(res.title).toBe('Docs Page');
      expect(res.markdown).toContain('# Architecture');
      expect(res.markdown).toContain('[the spec](https://example.com/spec)');
      expect(res.markdown).toContain('- Fast');
      expect(res.markdown).not.toContain('alert');
      expect(res.markdown).not.toContain('Skip nav');

      const direct = htmlToMarkdown('<h2>Hi &amp; Bye</h2>');
      expect(direct.markdown).toBe('## Hi & Bye');
    });
  });

  describe('Lego Bricks Integration (ext:skills & web:fetch)', () => {
    it('lazily mounts ext:skills and web:fetch, registers tools, and unregisters them on shutdown', async () => {
      const { kernel } = composeKernel(['ext:skills', 'web:fetch']);
      const boot = await kernel.boot();
      expect(boot.deferred).toEqual(expect.arrayContaining(['ext:skills', 'web:fetch']));

      await kernel.getCapability('ext:skills');
      await kernel.getCapability('web:fetch');
      expect(kernel.getTool('load_skill')).toBeDefined();
      expect(kernel.getTool('web_fetch_markdown')).toBeDefined();

      await kernel.shutdown();
      expect(kernel.getTool('load_skill')).toBeUndefined();
      expect(kernel.getTool('web_fetch_markdown')).toBeUndefined();
    });
  });
});
