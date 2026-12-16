/**
 * Playwright browser agent tools for autonomous web interactions.
 *
 * Implements ADK FunctionTools for navigation, clicking, typing, text extraction,
 * screenshot capture, and DOM script evaluation with zero-trust URL security checks.
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { checkBrowserNavigationUrl } from './guard.js';
import { BrowserPool, getSharedBrowserPool } from './browser_pool.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface BrowserToolsOptions {
  pool?: BrowserPool;
}

export function createBrowserNavigateTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_navigate',
    description: '[BROWSER - NAVIGATE] Navigates the browser to a validated URL and returns the page title, URL, and status.',
    parameters: z.object({
      url: z.string().describe('The absolute http:// or https:// URL to navigate to'),
      waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional().describe('Wait condition before completing (default: "load")'),
      timeoutMs: z.number().optional().describe('Navigation timeout in milliseconds (default: 30000)'),
      sessionId: z.string().optional().describe('Session identifier for maintaining multi-step browsing context'),
    }),
    execute: async ({ url: targetUrl, waitUntil = 'load', timeoutMs = 30000, sessionId = 'default' }: { url: string; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeoutMs?: number; sessionId?: string }) => {
      const check = checkBrowserNavigationUrl(targetUrl);
      if (check.error || !check.url) {
        return {
          success: false,
          error: check.error || 'Blocked by security perimeter',
          url: targetUrl,
        };
      }

      try {
        const page = await pool.getPage(sessionId);
        const response = await page.goto(check.url.toString(), {
          waitUntil,
          timeout: timeoutMs,
        });

        const title = await page.title();
        const currentUrl = page.url();
        const status = response?.status() ?? 200;

        return {
          success: true,
          title,
          url: currentUrl,
          status,
          sessionId,
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Navigation failed: ${err?.message ?? err}`,
          url: targetUrl,
        };
      }
    },
  });
}

export function createBrowserClickTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_click',
    description: '[BROWSER - CLICK] Clicks an interactive element on the current page matching a CSS or text selector.',
    parameters: z.object({
      selector: z.string().describe('CSS selector or text selector (e.g. "button#submit", "text=Sign In")'),
      timeoutMs: z.number().optional().describe('Timeout in milliseconds waiting for element to be visible/clickable (default: 10000)'),
      sessionId: z.string().optional().describe('Session identifier'),
    }),
    execute: async ({ selector, timeoutMs = 10000, sessionId = 'default' }: { selector: string; timeoutMs?: number; sessionId?: string }) => {
      try {
        const page = await pool.getPage(sessionId);
        await page.click(selector, { timeout: timeoutMs });
        return {
          success: true,
          clicked: selector,
          currentUrl: page.url(),
          title: await page.title(),
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Click failed on "${selector}": ${err?.message ?? err}`,
        };
      }
    },
  });
}

export function createBrowserTypeTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_type',
    description: '[BROWSER - TYPE] Types text into an input field or textarea matching a selector.',
    parameters: z.object({
      selector: z.string().describe('CSS selector for the input element'),
      text: z.string().describe('The text value to input'),
      clearFirst: z.boolean().optional().describe('Whether to clear existing text before typing (default: true)'),
      pressEnter: z.boolean().optional().describe('Whether to press Enter after typing (default: false)'),
      sessionId: z.string().optional().describe('Session identifier'),
    }),
    execute: async ({ selector, text, clearFirst = true, pressEnter = false, sessionId = 'default' }: { selector: string; text: string; clearFirst?: boolean; pressEnter?: boolean; sessionId?: string }) => {
      try {
        const page = await pool.getPage(sessionId);
        if (clearFirst) {
          await page.fill(selector, text);
        } else {
          await page.type(selector, text);
        }
        if (pressEnter) {
          await page.press(selector, 'Enter');
        }
        return {
          success: true,
          typed: selector,
          length: text.length,
          currentUrl: page.url(),
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Type failed on "${selector}": ${err?.message ?? err}`,
        };
      }
    },
  });
}

export function createBrowserScreenshotTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_screenshot',
    description: '[BROWSER - SCREENSHOT] Captures a screenshot of the current page as a base64 image or saves it to disk.',
    parameters: z.object({
      fullPage: z.boolean().optional().describe('Whether to capture full scrollable page (default: false)'),
      savePath: z.string().optional().describe('Optional relative path to save the PNG image file'),
      sessionId: z.string().optional().describe('Session identifier'),
    }),
    execute: async (params?: { fullPage?: boolean; savePath?: string; sessionId?: string }) => {
      const { fullPage = false, savePath, sessionId = 'default' } = params || {};
      try {
        const page = await pool.getPage(sessionId);
        const buffer = await page.screenshot({ fullPage });

        let savedTo: string | undefined;
        if (savePath) {
          const resolved = path.resolve(savePath);
          await fs.mkdir(path.dirname(resolved), { recursive: true });
          await fs.writeFile(resolved, buffer);
          savedTo = resolved;
        }

        return {
          success: true,
          base64: `data:image/png;base64,${buffer.toString('base64')}`,
          byteLength: buffer.length,
          savedTo,
          title: await page.title(),
          url: page.url(),
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Screenshot failed: ${err?.message ?? err}`,
        };
      }
    },
  });
}

export function createBrowserExtractTextTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_extract_text',
    description: '[BROWSER - EXTRACT] Extracts readable text content from the current page or a specific container selector.',
    parameters: z.object({
      selector: z.string().optional().describe('CSS selector to extract from (defaults to "body")'),
      maxLength: z.number().optional().describe('Maximum characters to return (default: 10000)'),
      sessionId: z.string().optional().describe('Session identifier'),
    }),
    execute: async (params?: { selector?: string; maxLength?: number; sessionId?: string }) => {
      const { selector = 'body', maxLength = 10000, sessionId = 'default' } = params || {};
      try {
        const page = await pool.getPage(sessionId);
        const text = await page.$eval(selector, (el) => (el as HTMLElement).innerText || el.textContent || '');
        const cleanText = text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
        const truncated = cleanText.length > maxLength ? `${cleanText.slice(0, maxLength)}... [truncated]` : cleanText;

        return {
          success: true,
          text: truncated,
          length: truncated.length,
          originalLength: cleanText.length,
          url: page.url(),
          title: await page.title(),
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Text extraction failed for selector "${selector}": ${err?.message ?? err}`,
        };
      }
    },
  });
}

export function createBrowserEvaluateTool(pool: BrowserPool = getSharedBrowserPool()): FunctionTool {
  return new FunctionTool({
    name: 'browser_evaluate',
    description: '[BROWSER - EVALUATE] Evaluates a JavaScript expression on the current page and returns the JSON result.',
    parameters: z.object({
      script: z.string().describe('The JavaScript expression or function body to evaluate'),
      sessionId: z.string().optional().describe('Session identifier'),
    }),
    execute: async ({ script, sessionId = 'default' }: { script: string; sessionId?: string }) => {
      try {
        const page = await pool.getPage(sessionId);
        const result = await page.evaluate(script);
        return {
          success: true,
          result,
          url: page.url(),
        };
      } catch (err: any) {
        return {
          success: false,
          error: `Script evaluation failed: ${err?.message ?? err}`,
        };
      }
    },
  });
}

export function createBrowserTools(options: BrowserToolsOptions = {}): FunctionTool[] {
  const pool = options.pool ?? getSharedBrowserPool();
  return [
    createBrowserNavigateTool(pool),
    createBrowserClickTool(pool),
    createBrowserTypeTool(pool),
    createBrowserScreenshotTool(pool),
    createBrowserExtractTextTool(pool),
    createBrowserEvaluateTool(pool),
  ];
}
