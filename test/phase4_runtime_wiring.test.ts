import { describe, it, expect, vi, afterEach } from 'vitest';
import { GitHubListener } from '../src/core/daemon/github_listener.js';
import { EmailPoller } from '../src/core/daemon/email_poller.js';
import { parseRfc5322Headers } from '../src/core/daemon/email_transport.js';
import { emailAdapterBrick } from '../src/core/kernel/bricks/channels.js';
import { KernelRegistry } from '../src/core/kernel/registry.js';
import { setActiveServerKernel } from '../src/core/app/kernel_runtime.js';
import { listAppTools } from '../src/core/app/agent_setup.js';

describe('Phase 4: Real Runtime Wiring (GitHub, Email, Microkernel)', () => {
  afterEach(() => {
    setActiveServerKernel(undefined);
  });

  it('GitHubListener polls GitHub REST API with ETag caching and dispatches PRs & issues', async () => {
    let callCount = 0;
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      callCount++;
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers['If-None-Match'] === '"etag-pr-1"' && u.includes('/pulls')) {
        return new Response(null, { status: 304 });
      }
      if (u.includes('/pulls')) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: 'Add live poller',
              body: 'Details',
              html_url: 'https://github.com/org/repo/pull/42',
              user: { login: 'alice' },
              head: { ref: 'feat/poll', sha: 'abcdef1234567' },
            },
          ]),
          { status: 200, headers: { etag: '"etag-pr-1"' } }
        );
      }
      if (u.includes('/issues')) {
        return new Response(
          JSON.stringify([
            // PR entry inside /issues should be skipped
            { number: 42, title: 'Add live poller', pull_request: {} },
            {
              number: 99,
              title: 'Bug in parser',
              body: 'Steps to repro',
              html_url: 'https://github.com/org/repo/issues/99',
              user: { login: 'bob' },
              labels: [{ name: 'bug' }],
            },
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;

    const dispatched: Array<{ title: string; source: string }> = [];
    const listener = new GitHubListener(
      { repo: 'org/repo', token: 'ghp_test', fetch: mockFetch },
      async (task) => {
        dispatched.push({ title: task.title, source: task.source });
        return `task-${dispatched.length}`;
      }
    );

    const first = await listener.runPoll();
    expect(first.errors).toBeUndefined();
    expect(first.itemsFound).toBe(2);
    expect(first.tasksCreated).toBe(2);
    expect(dispatched.map((d) => d.source)).toEqual(['github:pr', 'github:issue']);

    // Second poll hits 304 on /pulls and deduplicates issue #99
    const second = await listener.runPoll();
    expect(second.tasksCreated).toBe(0);
    expect(callCount).toBe(4);
  });

  it('EmailPoller fetches unread mail from inboundClient when host is configured', async () => {
    const fetchUnread = vi.fn(async () => [
      {
        id: '<msg-1@example.com>',
        from: 'boss@example.com',
        to: 'bot@example.com',
        subject: 'Urgent deploy',
        body: 'Please deploy v2',
        date: Date.now(),
        headers: { 'message-id': '<msg-1@example.com>' },
      },
    ]);
    const dispatched: string[] = [];
    const poller = new EmailPoller(
      { host: 'imap.example.com', user: 'bot', password: 'pw', inboundClient: { fetchUnread } },
      async (t) => {
        dispatched.push(t.title);
        return 'task-email-1';
      }
    );
    const res = await poller.runPoll();
    expect(fetchUnread).toHaveBeenCalledTimes(1);
    expect(res.itemsFound).toBe(1);
    expect(res.tasksCreated).toBe(1);
    expect(dispatched[0]).toContain('Urgent deploy');
  });

  it('parseRfc5322Headers unfolds multiline headers cleanly', () => {
    const headers = parseRfc5322Headers(
      'From: Alice <alice@example.com>\r\nSubject: Re: Long\r\n subject line\r\nMessage-ID: <abc@x>\r\n'
    );
    expect(headers.from).toBe('Alice <alice@example.com>');
    expect(headers.subject).toBe('Re: Long subject line');
    expect(headers['message-id']).toBe('<abc@x>');
  });

  it('emailAdapterBrick accepts smtpHost config and mounts cleanly', async () => {
    const kernel = new KernelRegistry({
      configs: {
        'chan:adapter-email': {
          fromAddress: 'bot@example.com',
          smtpHost: 'smtp.example.com',
          smtpPort: 465,
        },
      },
    });
    kernel.register(emailAdapterBrick);
    const adapter = await kernel.getCapability<any>('channel:email');
    expect(adapter).toBeDefined();
    expect(adapter.id).toBe('email');
    await kernel.shutdown();
  });

  it('listAppTools merges tools registered on the active server Microkernel', async () => {
    const kernel = new KernelRegistry();
    const { z } = await import('zod');
    kernel.register({
      id: 'test:custom-tool-brick',
      version: '1.0.0',
      provides: ['test:tool'],
      activation: 'eager',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount(ctx) {
        ctx.registerTool('kernel_demo_tool', {
          name: 'kernel_demo_tool',
          description: 'Registered by Microkernel brick',
          execute: async () => 'ok',
        });
        return { exports: { 'test:tool': true }, dispose: () => {} };
      },
    });
    await kernel.boot();
    setActiveServerKernel(kernel);
    const tools = listAppTools();
    expect(tools.some((t) => t.name === 'kernel_demo_tool')).toBe(true);
    await kernel.shutdown();
  });
});
