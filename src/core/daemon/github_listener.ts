/**
 * GitHub Event Listener & Webhook Receiver.
 *
 * Implements PollerSource for GitHub repository activity (PRs, issues, commits),
 * verifies webhook HMAC signatures, and translates repository events into pipeline tasks.
 */
import { allowUnsignedWebhooks, verifyHmacSha256 } from '../security/webhook_auth.js';
import type {
  PollerSource,
  PollerResult,
  GitHubListenerConfig,
  GitHubEventPayload,
} from './types.js';

export class GitHubListener implements PollerSource {
  readonly id = 'github';
  readonly name = 'GitHub Activity Poller';
  intervalMs: number;
  enabled = true;

  private readonly config: GitHubListenerConfig;
  private readonly dispatcher?: (task: {
    title: string;
    description: string;
    source: string;
    metadata?: Record<string, unknown>;
  }) => Promise<string | undefined>;
  private readonly mockEventQueue: Array<{ event: string; payload: GitHubEventPayload }> = [];
  private readonly processedEventIds = new Set<string>();
  private hasTestInjection = false;

  constructor(
    config: GitHubListenerConfig = {},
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
  }

  /**
   * Enqueues an event for mock mode or testing.
   */
  enqueueMockEvent(event: string, payload: GitHubEventPayload): void {
    this.hasTestInjection = true;
    this.mockEventQueue.push({ event, payload });
  }

  /** Whether a webhook secret is configured: without one the HTTP route refuses requests (see `security/webhook_auth.ts`). */
  hasWebhookSecret(): boolean {
    return !!this.config.webhookSecret;
  }

  /**
   * Verifies an incoming webhook HMAC SHA-256 signature. With no secret configured nothing can be verified, so it is refused
   * unless the operator allowed unsigned webhooks.
   */
  verifySignature(rawBody: string | Buffer, signatureHeader?: string): boolean {
    if (!this.config.webhookSecret) return allowUnsignedWebhooks();
    return verifyHmacSha256(this.config.webhookSecret, rawBody, signatureHeader);
  }

  /**
   * Handles an incoming GitHub webhook payload.
   */
  async handleWebhook(
    event: string,
    payload: GitHubEventPayload,
    signatureHeader?: string,
    rawBody?: string | Buffer
  ): Promise<{ ok: boolean; taskId?: string; message: string }> {
    // The signature is over the exact bytes received, so a caller that has a secret configured must hand them over: a request
    // that arrives without them cannot be checked and is not trusted (the route used to skip the check by not passing them)
    if (this.config.webhookSecret && !rawBody) {
      return { ok: false, message: 'Webhook body was not provided for signature verification' };
    }
    if (rawBody && !this.verifySignature(rawBody, signatureHeader)) {
      return { ok: false, message: 'Invalid webhook signature' };
    }

    return this.processEvent(event, payload);
  }

  /**
   * Polling cycle implementation. Checks mock queue or remote GitHub API.
   */
  async runPoll(): Promise<PollerResult> {
    const startTime = Date.now();
    if (!this.hasTestInjection && !this.config.token && !this.config.webhookSecret) {
      return {
        sourceId: this.id,
        itemsFound: 0,
        tasksCreated: 0,
        errors: ['NOT_CONFIGURED: GitHubListener requires a GitHub token or webhookSecret'],
        durationMs: Date.now() - startTime,
        timestamp: Date.now(),
      };
    }

    let itemsFound = 0;
    let tasksCreated = 0;
    const errors: string[] = [];

    // Process all enqueued mock events
    while (this.mockEventQueue.length > 0) {
      const item = this.mockEventQueue.shift()!;
      itemsFound++;
      try {
        const res = await this.processEvent(item.event, item.payload);
        if (res.ok && res.taskId) {
          tasksCreated++;
        }
      } catch (err: any) {
        errors.push(`Failed to process event ${item.event}: ${err?.message || err}`);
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

  private async processEvent(
    event: string,
    payload: GitHubEventPayload
  ): Promise<{ ok: boolean; taskId?: string; message: string }> {
    const repo = payload.repository?.full_name || this.config.repo || 'unknown/repo';

    // 1. Pull Request Event
    if (event === 'pull_request' && payload.pull_request) {
      const pr = payload.pull_request;
      const action = payload.action || 'opened';
      const eventId = `pr_${repo}_${pr.number}_${action}_${pr.head?.sha || Date.now()}`;

      if (this.processedEventIds.has(eventId)) {
        return { ok: true, message: 'Event already processed' };
      }
      this.processedEventIds.add(eventId);

      if (action === 'opened' || action === 'synchronize' || action === 'reopened') {
        const title = `[GitHub PR #${pr.number}] Review PR: ${pr.title}`;
        const description = [
          `Repository: ${repo}`,
          `Pull Request #${pr.number}: ${pr.title}`,
          `URL: ${pr.html_url}`,
          `Branch: ${pr.head?.ref} (${pr.head?.sha?.slice(0, 7)})`,
          `Author: ${payload.sender?.login || 'unknown'}`,
          `\nDescription:\n${pr.body || 'No description provided.'}`,
        ].join('\n');

        let taskId: string | undefined;
        if (this.dispatcher) {
          taskId = await this.dispatcher({
            title,
            description,
            source: 'github:pr',
            metadata: {
              repo,
              prNumber: pr.number,
              action,
              headSha: pr.head?.sha,
              htmlUrl: pr.html_url,
            },
          });
        }

        return {
          ok: true,
          taskId,
          message: `Created review task for PR #${pr.number}`,
        };
      }
    }

    // 2. Issue Event
    if (event === 'issues' && payload.issue) {
      const issue = payload.issue;
      const action = payload.action || 'opened';
      const eventId = `issue_${repo}_${issue.number}_${action}`;

      if (this.processedEventIds.has(eventId)) {
        return { ok: true, message: 'Event already processed' };
      }
      this.processedEventIds.add(eventId);

      if (action === 'opened' || action === 'labeled') {
        const title = `[GitHub Issue #${issue.number}] Triage: ${issue.title}`;
        const description = [
          `Repository: ${repo}`,
          `Issue #${issue.number}: ${issue.title}`,
          `URL: ${issue.html_url}`,
          `Author: ${payload.sender?.login || 'unknown'}`,
          `Labels: ${issue.labels?.map((l) => l.name).join(', ') || 'none'}`,
          `\nBody:\n${issue.body || 'No description.'}`,
        ].join('\n');

        let taskId: string | undefined;
        if (this.dispatcher) {
          taskId = await this.dispatcher({
            title,
            description,
            source: 'github:issue',
            metadata: {
              repo,
              issueNumber: issue.number,
              action,
              htmlUrl: issue.html_url,
            },
          });
        }

        return {
          ok: true,
          taskId,
          message: `Created triage task for Issue #${issue.number}`,
        };
      }
    }

    return { ok: true, message: `Ignored unhandled GitHub event "${event}"` };
  }
}
