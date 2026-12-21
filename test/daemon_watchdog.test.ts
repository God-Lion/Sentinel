import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import { createHmac } from 'node:crypto';
import {
  EventPoller,
  GitHubListener,
  EmailPoller,
  HealthMonitor,
  ProcessWatchdog,
  DaemonManager,
  type PollerSource,
  type PollerResult,
} from '../src/core/daemon/index.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';

describe('Phase 5: Persistent Background Daemon & Event Supervision', () => {
  describe('EventPoller Coordinator', () => {
    it('registers, schedules, and triggers poll sources', async () => {
      let pollCount = 0;
      const testSource: PollerSource = {
        id: 'test_metric_source',
        name: 'Test Metric Poller',
        intervalMs: 1000,
        enabled: true,
        runPoll: async (): Promise<PollerResult> => {
          pollCount++;
          return {
            sourceId: 'test_metric_source',
            itemsFound: 3,
            tasksCreated: 1,
            durationMs: 5,
            timestamp: Date.now(),
          };
        },
      };

      const poller = new EventPoller([testSource]);
      expect(poller.isRunning()).toBe(false);

      const statusBefore = poller.getStatus();
      expect(statusBefore.test_metric_source).toBeDefined();
      expect(statusBefore.test_metric_source.name).toBe('Test Metric Poller');

      // Trigger manual poll
      const results = await poller.triggerPoll('test_metric_source');
      expect(pollCount).toBe(1);
      expect(results.test_metric_source.itemsFound).toBe(3);
      expect(results.test_metric_source.tasksCreated).toBe(1);

      // Start and verify running
      await poller.start();
      expect(poller.isRunning()).toBe(true);

      await poller.stop();
      expect(poller.isRunning()).toBe(false);

      // Unregister
      const removed = poller.unregisterSource('test_metric_source');
      expect(removed).toBe(true);
      expect(poller.getStatus().test_metric_source).toBeUndefined();
    });

    it('prevents concurrent / overlapping runs of the same source', async () => {
      let activePolls = 0;
      let maxActive = 0;

      const slowSource: PollerSource = {
        id: 'slow_source',
        name: 'Slow Poller',
        intervalMs: 50,
        enabled: true,
        runPoll: async (): Promise<PollerResult> => {
          activePolls++;
          maxActive = Math.max(maxActive, activePolls);
          await new Promise((r) => setTimeout(r, 60));
          activePolls--;
          return {
            sourceId: 'slow_source',
            itemsFound: 1,
            tasksCreated: 0,
            durationMs: 60,
            timestamp: Date.now(),
          };
        },
      };

      const poller = new EventPoller([slowSource]);

      // Fire multiple simultaneous triggers
      const p1 = poller.triggerPoll('slow_source');
      const p2 = poller.triggerPoll('slow_source');
      await Promise.all([p1, p2]);

      expect(maxActive).toBe(1); // Never exceeded 1 concurrent run
    });
  });

  describe('GitHubListener: Webhooks & Event Poller', () => {
    const webhookSecret = 'test-secret-key-12345';

    function signPayload(body: string, secret: string): string {
      const hmac = createHmac('sha256', secret);
      hmac.update(body);
      return `sha256=${hmac.digest('hex')}`;
    }

    it('verifies HMAC SHA-256 webhook signatures', () => {
      const listener = new GitHubListener({ webhookSecret });
      const rawBody = JSON.stringify({ action: 'opened' });
      const validSig = signPayload(rawBody, webhookSecret);
      const invalidSig = signPayload(rawBody, 'wrong-secret');

      expect(listener.verifySignature(rawBody, validSig)).toBe(true);
      expect(listener.verifySignature(rawBody, invalidSig)).toBe(false);
      expect(listener.verifySignature(rawBody, 'malformed-signature')).toBe(false);
    });

    it('processes Pull Request events and dispatches review tasks', async () => {
      const dispatchedTasks: any[] = [];
      const listener = new GitHubListener(
        { repo: 'enterprise/app' },
        async (task) => {
          dispatchedTasks.push(task);
          return `task_${dispatchedTasks.length}`;
        }
      );

      const prPayload = {
        action: 'opened',
        repository: { full_name: 'enterprise/app', html_url: 'https://github.com/enterprise/app' },
        sender: { login: 'octocat' },
        pull_request: {
          number: 42,
          title: 'Add JWT authorization middleware',
          body: 'Fixes CVE-2026-0001',
          html_url: 'https://github.com/enterprise/app/pull/42',
          head: { ref: 'feat/jwt-auth', sha: 'a1b2c3d4e5f6' },
        },
      };

      const result = await listener.handleWebhook('pull_request', prPayload);
      expect(result.ok).toBe(true);
      expect(result.taskId).toBe('task_1');
      expect(dispatchedTasks).toHaveLength(1);
      expect(dispatchedTasks[0].title).toContain('Review PR: Add JWT authorization middleware');
      expect(dispatchedTasks[0].metadata.prNumber).toBe(42);

      // Repeat event should be deduplicated
      const repeatResult = await listener.handleWebhook('pull_request', prPayload);
      expect(repeatResult.ok).toBe(true);
      expect(repeatResult.message).toContain('already processed');
      expect(dispatchedTasks).toHaveLength(1);
    });

    it('processes Issue events and dispatches triage tasks', async () => {
      const dispatchedTasks: any[] = [];
      const listener = new GitHubListener(
        { repo: 'enterprise/app' },
        async (task) => {
          dispatchedTasks.push(task);
          return `task_issue_${dispatchedTasks.length}`;
        }
      );

      const issuePayload = {
        action: 'opened',
        repository: { full_name: 'enterprise/app', html_url: 'https://github.com/enterprise/app' },
        sender: { login: 'security-researcher' },
        issue: {
          number: 101,
          title: 'Memory leak under sustained high throughput',
          body: 'Profiler traces show leaked worker threads',
          html_url: 'https://github.com/enterprise/app/issues/101',
          labels: [{ name: 'bug' }, { name: 'performance' }],
        },
      };

      const result = await listener.handleWebhook('issues', issuePayload);
      expect(result.ok).toBe(true);
      expect(result.taskId).toBe('task_issue_1');
      expect(dispatchedTasks).toHaveLength(1);
      expect(dispatchedTasks[0].title).toContain('Triage: Memory leak');
      expect(dispatchedTasks[0].description).toContain('bug, performance');
    });

    it('polls queued mock events in runPoll()', async () => {
      const dispatchedTasks: any[] = [];
      const listener = new GitHubListener({ repo: 'enterprise/app' }, async (t) => {
        dispatchedTasks.push(t);
        return 'task_queued_1';
      });

      listener.enqueueMockEvent('pull_request', {
        action: 'opened',
        repository: { full_name: 'enterprise/app' },
        pull_request: {
          number: 99,
          title: 'Update dependencies',
          html_url: 'https://github.com/enterprise/app/pull/99',
          head: { ref: 'deps', sha: '999999' },
        },
      });

      const pollRes = await listener.runPoll();
      expect(pollRes.itemsFound).toBe(1);
      expect(pollRes.tasksCreated).toBe(1);
      expect(dispatchedTasks).toHaveLength(1);
    });
  });

  describe('EmailPoller: Inbox Intake & Task Dispatcher', () => {
    it('filters incoming emails by keywords and dispatches tasks', async () => {
      const dispatchedTasks: any[] = [];
      const poller = new EmailPoller(
        { filterKeywords: ['Urgent', 'Invoice', 'Incident'] },
        async (task) => {
          dispatchedTasks.push(task);
          return `email_task_${dispatchedTasks.length}`;
        }
      );

      // Inject 3 emails: 2 match filter keywords, 1 is spam/unrelated
      poller.injectEmail({
        from: 'accounting@partner.com',
        to: 'agent@corp.local',
        subject: 'Monthly Invoice #INV-2026-90',
        body: 'Please process the attached payment invoice for cloud infrastructure.',
      });

      poller.injectEmail({
        from: 'newsletter@marketing.com',
        to: 'agent@corp.local',
        subject: 'Weekly Tech Insights Roundup',
        body: 'Top 10 trends in AI development this week.',
      });

      poller.injectEmail({
        from: 'alerts@ops.corp.local',
        to: 'agent@corp.local',
        subject: '[URGENT] Database failover triggered',
        body: 'Secondary replica promoted in US-East region.',
      });

      const pollRes = await poller.runPoll();
      expect(pollRes.itemsFound).toBe(3);
      expect(pollRes.tasksCreated).toBe(2);
      expect(dispatchedTasks).toHaveLength(2);
      expect(dispatchedTasks[0].title).toContain('Monthly Invoice');
      expect(dispatchedTasks[1].title).toContain('[URGENT]');

      // Subsequent poll should not re-dispatch
      const secondPoll = await poller.runPoll();
      expect(secondPoll.itemsFound).toBe(0);
      expect(secondPoll.tasksCreated).toBe(0);
    });
  });

  describe('ProcessWatchdog & Self-Healing', () => {
    it('tracks heartbeats, intercepts failures, and handles recovery', async () => {
      let crashNotified = false;
      let recoverCount = 0;

      const watchdog = new ProcessWatchdog({
        heartbeatIntervalMs: 50,
        maxConsecutiveErrors: 3,
        autoRecover: true,
        onCrash: () => {
          crashNotified = true;
        },
        onRecover: () => {
          recoverCount++;
        },
      });

      watchdog.start();
      const status1 = watchdog.getStatus();
      expect(status1.running).toBe(true);
      expect(status1.status).toBe('ok');

      // Simulate failure
      const testErr = new Error('Database pool connection timeout');
      const failRes = await watchdog.handleFailure(testErr);

      expect(crashNotified).toBe(true);
      expect(recoverCount).toBe(1);
      expect(failRes.recovered).toBe(true);
      expect(failRes.restarts).toBe(1);

      // Check status telemetry
      const status2 = watchdog.getStatus();
      expect(status2.restarts).toBe(1);
      expect(status2.consecutiveErrors).toBe(1);

      // Reset errors
      watchdog.resetErrors();
      expect(watchdog.getStatus().consecutiveErrors).toBe(0);

      watchdog.stop();
      expect(watchdog.getStatus().running).toBe(false);
    });

    it('separates control-plane heartbeats from progress proofs, detects loops, and gates lease renewal', () => {
      const watchdog = new ProcessWatchdog({
        heartbeatIntervalMs: 50,
        progressStallMs: 1000,
        maxRepeatedFingerprint: 3,
      });

      watchdog.start();
      expect(watchdog.canRenewLease().renewable).toBe(true);

      // Distinct progress advances progressSeq and keeps lease renewable
      const p1 = watchdog.recordProgress({ kind: 'tool', fingerprint: 'read:a.ts', activeToolSpan: 'read_file' });
      expect(p1.accepted).toBe(true);
      expect(p1.loopDetected).toBe(false);
      expect(p1.seq).toBe(1);

      // Repeating the same fingerprint does not advance seq; 3rd hit flags loopDetected
      const p2 = watchdog.recordProgress({ kind: 'tool', fingerprint: 'read:a.ts' });
      expect(p2.accepted).toBe(false);
      expect(p2.loopDetected).toBe(false);
      expect(p2.seq).toBe(1);

      const p3 = watchdog.recordProgress({ kind: 'tool', fingerprint: 'read:a.ts' });
      expect(p3.accepted).toBe(false);
      expect(p3.loopDetected).toBe(true);
      expect(watchdog.getSnapshot().status).toBe('degraded');
      expect(watchdog.canRenewLease()).toEqual({ renewable: false, reason: 'loop_detected' });

      // New distinct progress clears the loop flag
      const p4 = watchdog.recordProgress({ kind: 'checkpoint', fingerprint: 'diff:b.ts' });
      expect(p4.accepted).toBe(true);
      expect(p4.seq).toBe(2);
      expect(watchdog.getSnapshot().status).toBe('ok');
      expect(watchdog.canRenewLease().renewable).toBe(true);

      // Stalled progress blocks lease renewal even while control plane is alive
      const future = Date.now() + 2000;
      expect(watchdog.getSnapshot(future).processAlive).toBe(true);
      expect(watchdog.getSnapshot(future).progressStalled).toBe(true);
      expect(watchdog.canRenewLease(future)).toEqual({ renewable: false, reason: 'progress_stalled' });

      watchdog.stop();
    });

    it('persists draining state to server.lease.json via onDrain hook and honors instanceId ownership', async () => {
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { acquireServerLease, markServerLeaseDraining, readServerLease } = await import('../src/core/server/lease.js');

      const dir = mkdtempSync(join(tmpdir(), 'wd-lease-'));
      const env = { ...process.env, PIPELINE_LEASE_FILE: join(dir, 'server.lease.json') };
      try {
        const lease = acquireServerLease({ port: 8787, ttlMs: 5000 }, env);

        // Wrong instanceId must not mark another owner as draining
        expect(markServerLeaseDraining({ instanceId: 'wrong-id', reason: 'stale' }, env)).toBeNull();
        expect(readServerLease(env).lease?.state).toBeUndefined();

        const watchdog = new ProcessWatchdog({
          onDrain: (reason) => {
            markServerLeaseDraining({ instanceId: lease.instanceId, reason, graceMs: 15_000 }, env);
          },
        });
        watchdog.start();
        await watchdog.enterDrain('self-upgrade');

        const snap = watchdog.getSnapshot();
        expect(snap.draining).toBe(true);
        expect(snap.status).toBe('draining');
        expect(snap.drainReason).toBe('self-upgrade');
        expect(watchdog.canRenewLease()).toEqual({ renewable: false, reason: 'draining' });

        const persisted = readServerLease(env).lease;
        expect(persisted?.state).toBe('draining');
        expect(persisted?.drainReason).toBe('self-upgrade');
        expect(persisted?.drainingSince).toBeDefined();
        expect(persisted?.expiresAtMs).toBeGreaterThanOrEqual(lease.expiresAtMs ?? 0);

        watchdog.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('HealthMonitor Telemetry Aggregator', () => {
    it('aggregates process and subsystem metrics into health report', () => {
      const poller = new EventPoller();
      const watchdog = new ProcessWatchdog();

      const monitor = new HealthMonitor({
        poller,
        watchdog,
      });

      const report = monitor.getReport();
      expect(report.status).toBe('HEALTHY');
      expect(report.uptimeSeconds).toBeGreaterThanOrEqual(0);
      expect(report.memory.rssMb).toBeGreaterThan(0);
      expect(report.memory.heapUsedMb).toBeGreaterThan(0);
      expect(report.subsystems.pollers).toBeDefined();
      expect(report.subsystems.watchdog).toBeDefined();
    });

    it('reports DEGRADED when poller has consecutive errors', () => {
      const poller = new EventPoller([
        {
          id: 'faulty_source',
          name: 'Faulty Poller',
          intervalMs: 100,
          enabled: true,
          runPoll: async () => {
            throw new Error('Connection refused');
          },
        },
      ]);

      const monitor = new HealthMonitor({ poller });

      // Run poll to register error count
      return poller.triggerPoll('faulty_source').then(() => {
        const report = monitor.getReport();
        expect(report.status).toBe('DEGRADED');
        expect(report.warnings?.some((w) => w.includes('faulty_source'))).toBe(true);
      });
    });
  });

  describe('DaemonManager Supervisor Lifecycle', () => {
    it('starts, triggers pollers, and stops cleanly', async () => {
      const daemon = new DaemonManager({
        pollers: {
          github: { repo: 'test/repo' },
          email: { filterKeywords: ['Task'] },
        },
      });

      expect(daemon.isRunning()).toBe(false);
      await daemon.start();
      expect(daemon.isRunning()).toBe(true);

      const health = daemon.getHealth();
      expect(health.status).toBe('HEALTHY');
      expect(health.subsystems.pollers?.activeCount).toBe(2);

      const pollResults = await daemon.triggerPoll('github');
      expect(pollResults.github).toBeDefined();
      expect(pollResults.github.sourceId).toBe('github');

      await daemon.stop();
      expect(daemon.isRunning()).toBe(false);
    });
  });

  describe('Server HTTP REST Endpoints (/api/daemon)', () => {
    let server: http.Server;
    let baseUrl: string;

    beforeAll(async () => {
      const mockService = new InitiativeService({
        workspaceRoot: process.cwd(),
      });

      server = createServer(mockService, {
        catalog: () => ({ agents: [], stages: [], gates: [] }),
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('requires x-pipeline-client header for GET /api/daemon/status', async () => {
      const res = await fetch(`${baseUrl}/api/daemon/status`);
      expect(res.status).toBe(403);
    });

    it('fetches daemon status and health report via REST API', async () => {
      const res = await fetch(`${baseUrl}/api/daemon/health`, {
        headers: { 'x-pipeline-client': 'ui' },
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(['HEALTHY', 'DEGRADED', 'UNHEALTHY']).toContain(data.status);
      expect(data.memory).toBeDefined();
      expect(data.uptimeSeconds).toBeGreaterThanOrEqual(0);
    });

    it('triggers manual poller cycle via POST /api/daemon/poller/trigger', async () => {
      const res = await fetch(`${baseUrl}/api/daemon/poller/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.ok).toBe(true);
      expect(data.results).toBeDefined();
    });

    it('receives external GitHub webhook on /api/daemon/github/webhook without ui header', async () => {
      const res = await fetch(`${baseUrl}/api/daemon/github/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issues',
        },
        body: JSON.stringify({
          action: 'opened',
          issue: {
            number: 77,
            title: 'Webhook Integration Test',
            html_url: 'https://github.com/org/repo/issues/77',
          },
        }),
      });

      // 404 when no GitHub listener is registered on the shared daemon; 401 when there is one without a secret (unsigned webhooks are
      // refused, see test/p0_hardening.test.ts). Either way the answer is not a 403 about the missing UI header.
      expect([401, 404]).toContain(res.status);
    });
  });
});
