/**
 * Managed Chromium browser instance and page session pool.
 *
 * Provides lazy launch, session reuse, concurrency control, and clean teardown.
 */
import type { Browser, BrowserContext, Page } from 'playwright';

/** Playwright takes ~250 ms to load and most processes never open a browser, so it is loaded on the first launch, not at startup. */
let playwright: Promise<typeof import('playwright')> | undefined;
const loadChromium = async () => (await (playwright ??= import('playwright'))).chromium;

export interface BrowserPoolOptions {
  headless?: boolean;
  maxConcurrentPages?: number;
  idleTimeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface PageSession {
  context: BrowserContext;
  page: Page;
  lastUsedAt: number;
}

export class BrowserPool {
  private browser?: Browser;
  private readonly sessions = new Map<string, PageSession>();
  private readonly headless: boolean;
  private readonly maxPages: number;
  private readonly idleTimeoutMs: number;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private isLaunching = false;

  constructor(options: BrowserPoolOptions = {}) {
    this.headless = options.headless ?? (process.env.PLAYWRIGHT_HEADLESS !== 'false');
    this.maxPages = options.maxConcurrentPages ?? 3;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 300_000;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[BrowserPool] ${msg}`);
    });
  }

  /**
   * Retrieves an active page for a session, creating or reusing one.
   */
  async getPage(sessionId: string = 'default'): Promise<Page> {
    const existing = this.sessions.get(sessionId);
    if (existing && !existing.page.isClosed()) {
      existing.lastUsedAt = Date.now();
      return existing.page;
    }

    if (!this.browser || !this.browser.isConnected()) {
      await this.ensureBrowser();
    }

    // Enforce max concurrency: prune oldest session if needed
    if (this.sessions.size >= this.maxPages) {
      this.pruneOldestSession();
    }

    const context = await this.browser!.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 (AgentPipeline/1.0)',
    });

    const page = await context.newPage();
    this.sessions.set(sessionId, {
      context,
      page,
      lastUsedAt: Date.now(),
    });

    page.on('close', () => {
      this.sessions.delete(sessionId);
    });

    return page;
  }

  /**
   * Closes a specific page session and its browser context.
   */
  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.delete(sessionId);
      try {
        await session.page.close().catch(() => {});
        await session.context.close().catch(() => {});
      } catch (err: any) {
        this.log('warn', `Error closing session ${sessionId}: ${err?.message ?? err}`);
      }
    }
  }

  /**
   * Closes all active sessions and the browser process.
   */
  async closeAll(): Promise<void> {
    for (const [id] of this.sessions) {
      await this.closeSession(id);
    }
    this.sessions.clear();

    if (this.browser) {
      try {
        await this.browser.close();
      } catch (err: any) {
        this.log('warn', `Error closing browser instance: ${err?.message ?? err}`);
      } finally {
        this.browser = undefined;
      }
    }
  }

  /**
   * Checks whether Playwright Chromium is launchable in this environment.
   */
  async isAvailable(): Promise<boolean> {
    try {
      if (!this.browser || !this.browser.isConnected()) {
        const b = await (await loadChromium()).launch({ headless: true });
        await b.close();
      }
      return true;
    } catch {
      return false;
    }
  }

  private async ensureBrowser(): Promise<void> {
    if (this.isLaunching) {
      while (this.isLaunching) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return;
    }

    this.isLaunching = true;
    try {
      this.log('info', `Launching Playwright Chromium (headless: ${this.headless})`);
      this.browser = await (await loadChromium()).launch({
        headless: this.headless,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
    } catch (err: any) {
      this.log('error', `Failed to launch Chromium: ${err?.message ?? err}`);
      throw new Error(`Browser automation unavailable: Chromium could not be launched (${err?.message})`);
    } finally {
      this.isLaunching = false;
    }
  }

  private pruneOldestSession(): void {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;

    for (const [key, session] of this.sessions) {
      if (session.lastUsedAt < oldestTime) {
        oldestTime = session.lastUsedAt;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      this.log('info', `Pruning oldest browser session "${oldestKey}" to free capacity`);
      void this.closeSession(oldestKey);
    }
  }
}

let sharedPool: BrowserPool | undefined;

export function getSharedBrowserPool(): BrowserPool {
  if (!sharedPool) {
    sharedPool = new BrowserPool();
  }
  return sharedPool;
}
