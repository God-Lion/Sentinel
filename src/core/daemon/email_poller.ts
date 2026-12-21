/**
 * Email Poller & Inbox Task Processor.
 *
 * Implements PollerSource for incoming emails (IMAP / mock inbox),
 * filters relevant messages by subject/content keywords, and creates pipeline tasks.
 */
import type {
  PollerSource,
  PollerResult,
  EmailPollerConfig,
  EmailMessage,
} from './types.js';
import { ImapInboundClient, type EmailInboundClient } from './email_transport.js';

export class EmailPoller implements PollerSource {
  readonly id = 'email';
  readonly name = 'Email Inbox Poller';
  intervalMs: number;
  enabled = true;

  private readonly config: EmailPollerConfig;
  private readonly dispatcher?: (task: {
    title: string;
    description: string;
    source: string;
    metadata?: Record<string, unknown>;
  }) => Promise<string | undefined>;
  private readonly inbox: EmailMessage[] = [];
  private readonly processedIds = new Set<string>();
  private readonly listeners = new Set<(email: EmailMessage) => void | Promise<void>>();
  private readonly inboundClient: EmailInboundClient;
  private hasTestInjection = false;

  constructor(
    config: EmailPollerConfig = {},
    dispatcher?: (task: {
      title: string;
      description: string;
      source: string;
      metadata?: Record<string, unknown>;
    }) => Promise<string | undefined>
  ) {
    this.config = config;
    this.intervalMs = config.pollIntervalMs ?? 60000;
    this.dispatcher = dispatcher;
    this.inboundClient = config.inboundClient ?? new ImapInboundClient();
  }

  /**
   * Registers a listener invoked for every new, non-duplicate email polled.
   * Returns an unsubscribe function so channel adapters can reuse EmailPoller without duplicating polling loops.
   */
  addListener(listener: (email: EmailMessage) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Injects an email into the inbox (used in mock/testing mode).
   */
  injectEmail(email: Omit<EmailMessage, 'id' | 'date'> & { id?: string; date?: number }): EmailMessage {
    const fullEmail: EmailMessage = {
      id: email.id || `email_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      date: email.date || Date.now(),
      from: email.from,
      to: email.to,
      subject: email.subject,
      body: email.body,
      headers: email.headers,
    };
    this.hasTestInjection = true;
    this.inbox.push(fullEmail);
    return fullEmail;
  }

  /**
   * Polls the inbox, filters actionable emails, and dispatches tasks.
   */
  async runPoll(): Promise<PollerResult> {
    const startTime = Date.now();
    if (!this.hasTestInjection && !this.config.host) {
      return {
        sourceId: this.id,
        itemsFound: 0,
        tasksCreated: 0,
        errors: ['NOT_CONFIGURED: EmailPoller requires host or an explicit mail source'],
        durationMs: Date.now() - startTime,
        timestamp: Date.now(),
      };
    }

    let itemsFound = 0;
    let tasksCreated = 0;
    const errors: string[] = [];

    if (this.config.host && !this.config.mock && (this.config.inboundClient || (this.config.user && this.config.password))) {
      try {
        const fetched = await this.inboundClient.fetchUnread(this.config);
        const existingIds = new Set(this.inbox.map((m) => m.id));
        for (const msg of fetched) {
          if (!this.processedIds.has(msg.id) && !existingIds.has(msg.id)) {
            this.inbox.push(msg);
            existingIds.add(msg.id);
          }
        }
      } catch (err: any) {
        errors.push(`IMAP poll failed: ${err?.message || err}`);
      }
    }

    const unread = this.inbox.filter((m) => !this.processedIds.has(m.id));
    itemsFound = unread.length;

    for (const email of unread) {
      try {
        for (const listener of this.listeners) {
          await listener(email);
        }
        if (this.matchesFilter(email)) {
          const taskId = await this.dispatchEmailTask(email);
          if (taskId) {
            tasksCreated++;
          }
        }
        this.processedIds.add(email.id);
      } catch (err: any) {
        errors.push(`Error processing email "${email.subject}": ${err?.message || err}`);
      }
    }

    return {
      sourceId: this.id,
      itemsFound,
      tasksCreated,
      errors: errors.length > 0 ? errors : undefined,
      durationMs: Date.now() - startTime,
      timestamp: Date.now(),
    };
  }

  /**
   * Checks whether an email matches configured keywords or rules.
   */
  private matchesFilter(email: EmailMessage): boolean {
    if (!this.config.filterKeywords || this.config.filterKeywords.length === 0) {
      return true;
    }

    const textToScan = `${email.subject} ${email.body}`.toLowerCase();
    return this.config.filterKeywords.some((kw) => textToScan.includes(kw.toLowerCase()));
  }

  private async dispatchEmailTask(email: EmailMessage): Promise<string | undefined> {
    if (!this.dispatcher) return undefined;

    const title = `[Email Action] ${email.subject}`;
    const description = [
      `From: ${email.from}`,
      `To: ${email.to}`,
      `Date: ${new Date(email.date).toISOString()}`,
      `Subject: ${email.subject}`,
      `\nContent:\n${email.body}`,
    ].join('\n');

    return this.dispatcher({
      title,
      description,
      source: 'email:inbox',
      metadata: {
        emailId: email.id,
        from: email.from,
        subject: email.subject,
      },
    });
  }
}
