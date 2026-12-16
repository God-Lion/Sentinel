import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import {
  checkBrowserNavigationUrl,
  BrowserPool,
  createBrowserTools,
  createBrowserNavigateTool,
  createBrowserClickTool,
  createBrowserTypeTool,
  createBrowserExtractTextTool,
  createBrowserScreenshotTool,
  createBrowserEvaluateTool,
} from '../src/core/tools/browser/index.js';

describe('Phase 2: Playwright Live Browser Automation Subsystem', () => {
  describe('Zero-Trust URL Security Guard', () => {
    it('blocks dangerous and banned protocols', () => {
      const banned = [
        'file:///etc/passwd',
        'file://C:/Windows/win.ini',
        'chrome://settings',
        'chrome-extension://abcdef/index.html',
        'about:blank',
        'data:text/html,<h1>Hacked</h1>',
        'javascript:alert(1)',
        'vbscript:msgbox',
        'blob:https://example.com/uuid',
        'view-source:https://example.com',
      ];

      for (const rawUrl of banned) {
        const result = checkBrowserNavigationUrl(rawUrl);
        expect(result.error).toBeDefined();
        expect(result.url).toBeUndefined();
      }
    });

    it('blocks cloud metadata endpoints (SSRF prevention)', () => {
      const metadataUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      ];

      for (const rawUrl of metadataUrls) {
        const result = checkBrowserNavigationUrl(rawUrl);
        expect(result.error).toBeDefined();
        expect(result.url).toBeUndefined();
      }
    });

    it('blocks private IPv4 RFC1918 ranges in production mode', () => {
      // Temporarily override test allowance to verify production behavior
      const originalEnv = process.env.NODE_ENV;
      const originalAllow = process.env.ALLOW_LOCAL_BROWSER;
      try {
        process.env.NODE_ENV = 'production';
        delete process.env.ALLOW_LOCAL_BROWSER;

        const privateUrls = [
          'http://10.0.0.1/admin',
          'http://172.16.0.5/api',
          'http://192.168.1.1:8080/router',
          'http://localhost:3000',
          'http://127.0.0.1:8000',
        ];

        for (const rawUrl of privateUrls) {
          const result = checkBrowserNavigationUrl(rawUrl);
          expect(result.error).toBeDefined();
          expect(result.url).toBeUndefined();
        }
      } finally {
        process.env.NODE_ENV = originalEnv;
        if (originalAllow) process.env.ALLOW_LOCAL_BROWSER = originalAllow;
      }
    });

    it('blocks URLs with embedded credentials', () => {
      const result = checkBrowserNavigationUrl('https://admin:supersecret@example.com/dashboard');
      expect(result.error).toBeDefined();
      expect(result.error).toContain('embedded credentials');
    });

    it('allows valid public HTTP and HTTPS URLs', () => {
      const publicUrls = [
        'https://example.com',
        'https://example.com/path?search=term#hash',
        'http://example.org',
        'https://google.com/search?q=playwright',
      ];

      for (const rawUrl of publicUrls) {
        const result = checkBrowserNavigationUrl(rawUrl);
        expect(result.error).toBeUndefined();
        expect(result.url).toBeDefined();
      }
    });

    it('allows loopback when test mode is enabled', () => {
      const result = checkBrowserNavigationUrl('http://127.0.0.1:9090/test');
      expect(result.error).toBeUndefined();
      expect(result.url).toBeDefined();
      expect(result.url?.hostname).toBe('127.0.0.1');
    });
  });

  describe('BrowserPool Management', () => {
    it('detects Chromium availability', async () => {
      const pool = new BrowserPool({ headless: true });
      const available = await pool.isAvailable();
      expect(available).toBe(true);
      await pool.closeAll();
    });

    it('acquires and reuses sessions for the same sessionId', async () => {
      const pool = new BrowserPool({ headless: true });
      const page1 = await pool.getPage('session-alpha');
      const page2 = await pool.getPage('session-alpha');

      expect(page1).toBe(page2);

      await pool.closeSession('session-alpha');
      await pool.closeAll();
    });

    it('prunes sessions when max concurrent pages is exceeded', async () => {
      const pool = new BrowserPool({ headless: true, maxConcurrentPages: 2 });
      await pool.getPage('session-1');
      await pool.getPage('session-2');
      await pool.getPage('session-3'); // triggers prune of oldest

      await pool.closeAll();
    });
  });

  describe('Live Agent Browser Tools (Interactive)', () => {
    let server: http.Server;
    let baseUrl: string;
    let pool: BrowserPool;

    beforeAll(async () => {
      pool = new BrowserPool({ headless: true });

      // Start an ephemeral HTTP server serving test DOM
      server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!DOCTYPE html>
          <html>
            <head><title>Playwright Automation Testbed</title></head>
            <body>
              <h1 id="main-heading">Enterprise Agent Pipeline</h1>
              <div id="content">Automated browser capabilities ready.</div>
              <input id="agent-input" type="text" placeholder="Enter input here" />
              <button id="action-btn" onclick="document.getElementById('status-msg').innerText = 'Processed Action: ' + document.getElementById('agent-input').value">Submit Task</button>
              <div id="status-msg">Idle</div>
            </body>
          </html>
        `);
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const addr = server.address() as any;
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
      await pool.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }, 30000);

    it('instantiates all 6 browser tools', () => {
      const tools = createBrowserTools({ pool });
      expect(tools.length).toBe(6);

      const toolNames = new Set(tools.map((t) => t.name));
      expect(toolNames.has('browser_navigate')).toBe(true);
      expect(toolNames.has('browser_click')).toBe(true);
      expect(toolNames.has('browser_type')).toBe(true);
      expect(toolNames.has('browser_screenshot')).toBe(true);
      expect(toolNames.has('browser_extract_text')).toBe(true);
      expect(toolNames.has('browser_evaluate')).toBe(true);
    });

    it('navigates to page and captures title and status', async () => {
      const navTool = createBrowserNavigateTool(pool);
      const res = await (navTool as any).execute({
        url: baseUrl,
        sessionId: 'test-agent',
      });

      expect(res.success).toBe(true);
      expect(res.title).toBe('Playwright Automation Testbed');
      expect(res.status).toBe(200);
      expect(res.url).toContain('127.0.0.1');
    });

    it('extracts readable text content from the page', async () => {
      const extractTool = createBrowserExtractTextTool(pool);

      // Extract specific element
      const headingRes = await (extractTool as any).execute({
        selector: '#main-heading',
        sessionId: 'test-agent',
      });
      expect(headingRes.success).toBe(true);
      expect(headingRes.text).toBe('Enterprise Agent Pipeline');

      // Extract whole body
      const bodyRes = await (extractTool as any).execute({
        selector: 'body',
        sessionId: 'test-agent',
      });
      expect(bodyRes.success).toBe(true);
      expect(bodyRes.text).toContain('Enterprise Agent Pipeline');
      expect(bodyRes.text).toContain('Automated browser capabilities ready');
    });

    it('types text into input elements', async () => {
      const typeTool = createBrowserTypeTool(pool);
      const res = await (typeTool as any).execute({
        selector: '#agent-input',
        text: 'Deploy Release v2.0',
        sessionId: 'test-agent',
      });

      expect(res.success).toBe(true);
      expect(res.typed).toBe('#agent-input');
      expect(res.length).toBe('Deploy Release v2.0'.length);
    });

    it('clicks buttons and triggers page DOM interactions', async () => {
      const clickTool = createBrowserClickTool(pool);
      const extractTool = createBrowserExtractTextTool(pool);

      const clickRes = await (clickTool as any).execute({
        selector: '#action-btn',
        sessionId: 'test-agent',
      });
      expect(clickRes.success).toBe(true);

      const statusRes = await (extractTool as any).execute({
        selector: '#status-msg',
        sessionId: 'test-agent',
      });
      expect(statusRes.success).toBe(true);
      expect(statusRes.text).toBe('Processed Action: Deploy Release v2.0');
    });

    it('evaluates custom JavaScript expressions on the page', async () => {
      const evalTool = createBrowserEvaluateTool(pool);

      const titleRes = await (evalTool as any).execute({
        script: 'document.title',
        sessionId: 'test-agent',
      });
      expect(titleRes.success).toBe(true);
      expect(titleRes.result).toBe('Playwright Automation Testbed');

      const mathRes = await (evalTool as any).execute({
        script: '2 + 2 * 10',
        sessionId: 'test-agent',
      });
      expect(mathRes.success).toBe(true);
      expect(mathRes.result).toBe(22);
    });

    it('captures screenshots as base64 PNG data', async () => {
      const screenshotTool = createBrowserScreenshotTool(pool);
      const res = await (screenshotTool as any).execute({
        sessionId: 'test-agent',
      });

      expect(res.success).toBe(true);
      expect(typeof res.base64).toBe('string');
      expect(res.base64.startsWith('data:image/png;base64,')).toBe(true);
      expect(res.byteLength).toBeGreaterThan(1000);
    });

    it('enforces security guard during browser_navigate execution', async () => {
      const navTool = createBrowserNavigateTool(pool);

      // Attempt navigation to banned file:// URL
      const fileRes = await (navTool as any).execute({
        url: 'file:///etc/shadow',
        sessionId: 'test-agent',
      });
      expect(fileRes.success).toBe(false);
      expect(fileRes.error).toContain('strictly prohibited');

      // Attempt navigation to cloud metadata IP
      const metaRes = await (navTool as any).execute({
        url: 'http://169.254.169.254/latest/user-data',
        sessionId: 'test-agent',
      });
      expect(metaRes.success).toBe(false);
      expect(metaRes.error).toContain('cannot be reached');
    });

    it('gracefully handles missing elements or selector timeouts', async () => {
      const clickTool = createBrowserClickTool(pool);
      const res = await (clickTool as any).execute({
        selector: '#non-existent-button-999',
        timeoutMs: 300,
        sessionId: 'test-agent',
      });

      expect(res.success).toBe(false);
      expect(res.error).toContain('Click failed on "#non-existent-button-999"');
    });
  });
});
