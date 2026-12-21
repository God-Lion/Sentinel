/**
 * GitHub Event Listener & Webhook Receiver.
 *
 * Implements PollerSource for GitHub repository activity (PRs, issues, commits),
 * verifies webhook HMAC signatures, and translates repository events into pipeline tasks.
 */
import { allowUnsignedWebhooks, verifyHmacSha256 } from '../security/webhook_auth.js';
import { createScopedFetch } from '../kernel/guard.js';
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
  private readonly etags = new Map<string, string>();
  private readonly httpFetch: typeof fetch;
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
    this.httpFetch =
      config.fetch ??
      createScopedFetch({
        brickId: 'daemon:github',
        permissions: [{ kind: 'egress', hosts: ['api.github.com'] }],
      });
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

    // Live GitHub REST API polling when token + repo are configured
    if (this.config.token && this.config.repo) {
      const apiRes = await this.pollGitHubApi();
      itemsFound += apiRes.itemsFound;
      tasksCreated += apiRes.tasksCreated;
      errors.push(...apiRes.errors);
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

  private async fetchGitHubJson(path: string): Promise<unknown[] | null> {
    const baseUrl = (this.config.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.config.token}`,
      'User-Agent': 'agent-pipeline',
    };
    const prevEtag = this.etags.get(path);
    if (prevEtag) headers['If-None-Match'] = prevEtag;

    const res = await this.httpFetch(url, { method: 'GET', headers });
    if (res.status === 304) return null;
    if (!res.ok) {
      throw new Error(`GitHub API ${path} returned HTTP ${res.status}`);
    }
    const nextEtag = res.headers?.get?.('etag');
    if (nextEtag) this.etags.set(path, nextEtag);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  private async pollGitHubApi(): Promise<{ itemsFound: number; tasksCreated: number; errors: string[] }> {
    let itemsFound = 0;
    let tasksCreated = 0;
    const errors: string[] = [];
    const repo = this.config.repo!;

    if (this.config.enablePrReview !== false) {
      try {
        const prs = await this.fetchGitHubJson(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=20`);
        for (const pr of (prs ?? []) as Array<Record<string, any>>) {
          itemsFound++;
          const res = await this.processEvent('pull_request', {
            action: 'opened',
            repository: { full_name: repo },
            sender: { login: pr.user?.login },
            pull_request: {
              number: pr.number,
              title: pr.title,
              body: pr.body ?? '',
              html_url: pr.html_url,
              head: { ref: pr.head?.ref ?? 'unknown', sha: pr.head?.sha ?? '' },
            },
          });
          if (res.ok && res.taskId) tasksCreated++;
        }
      } catch (err: any) {
        errors.push(`GitHub PR poll error: ${err?.message || err}`);
      }
    }

    if (this.config.enableIssueTriage !== false) {
      try {
        const issues = await this.fetchGitHubJson(`/repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=20`);
        for (const issue of (issues ?? []) as Array<Record<string, any>>) {
          if (issue.pull_request) continue; // GitHub /issues includes PRs
          itemsFound++;
          const res = await this.processEvent('issues', {
            action: 'opened',
            repository: { full_name: repo },
            sender: { login: issue.user?.login },
            issue: {
              number: issue.number,
              title: issue.title,
              body: issue.body ?? '',
              html_url: issue.html_url,
              labels: issue.labels,
            },
          });
          if (res.ok && res.taskId) tasksCreated++;
        }
      } catch (err: any) {
        errors.push(`GitHub issue poll error: ${err?.message || err}`);
      }
    }

    return { itemsFound, tasksCreated, errors };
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
