import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ChannelGateway,
  TelegramAdapter,
  WebhookAdapter,
  configFromEnv,
  parseChannelCredentials,
  parseIntent,
  helpText,
  type InboundMessage,
  type OutboundMessage,
} from '../src/core/channels/index.js';
import { createHmac } from 'node:crypto';
import { SlackAdapter } from '../src/core/channels/adapters/slack.js';
import { Alerts } from '../src/core/board/alerts.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';

describe('Phase 1: Multi-Channel Messaging Gateway', () => {
  describe('auth & environment loader', () => {
    it('parses channel credentials and builds gateway config from environment', () => {
      const env = {
        TELEGRAM_BOT_TOKEN: '123456:telegram-token',
        TELEGRAM_ALERT_CHAT_ID: '-100999',
        SLACK_BOT_TOKEN: 'xoxb-slack-token',
        CHANNELS_WEBHOOK_ENABLED: '1',
        CHANNELS_WEBHOOK_SECRET: 'wh-secret-123',
        WHISPER_API_KEY: 'sk-whisper-key',
      };

      const creds = parseChannelCredentials(env);
      expect(creds.has('telegram')).toBe(true);
      expect(creds.get('telegram')?.token).toBe('123456:telegram-token');
      expect(creds.get('telegram')?.extra.chatId).toBe('-100999');
      expect(creds.has('slack')).toBe(true);
      expect(creds.has('webhook')).toBe(true);

      const config = configFromEnv(env);
      expect(config.enabled).toContain('telegram');
      expect(config.enabled).toContain('slack');
      expect(config.enabled).toContain('webhook');
      expect(config.whisperApiKey).toBe('sk-whisper-key');
    });
  });

  describe('intent normalizer', () => {
    it('parses commands with arguments and targets', () => {
      const msg: InboundMessage = {
        channel: 'telegram',
        threadId: 'chat-42',
        userId: 'user-7',
        userName: 'alice',
        text: '/approve init-999 looks great to deploy',
        kind: 'command',
        raw: {},
        timestamp: Date.now(),
      };

      const intent = parseIntent(msg, 'godlion');
      expect(intent.action.kind).toBe('command');
      if (intent.action.kind === 'command') {
        expect(intent.action.command).toBe('approve');
        expect(intent.action.args.initiativeId).toBe('init-999');
        expect(intent.action.args.justification).toBe('looks great to deploy');
      }
      expect(intent.replyTarget).toEqual({ channel: 'telegram', threadId: 'chat-42', replyTo: undefined });
    });

    it('parses natural language requests as initiatives', () => {
      const msg: InboundMessage = {
        channel: 'telegram',
        threadId: 'chat-42',
        userId: 'user-7',
        userName: 'bob',
        text: 'Fix memory leak in websocket server\nProfile heap allocations and release stale buffers',
        kind: 'text',
        raw: {},
        timestamp: Date.now(),
      };

      const intent = parseIntent(msg, 'godlion');
      expect(intent.action.kind).toBe('initiative');
      if (intent.action.kind === 'initiative') {
        expect(intent.action.initiative.title).toBe('Fix memory leak in websocket server');
        expect(intent.action.initiative.description).toContain('Profile heap allocations');
        expect(intent.action.initiative.requestedBy).toBe('telegram:bob');
      }
    });

    it('treats very short text as a conversational reply', () => {
      const msg: InboundMessage = {
        channel: 'telegram',
        threadId: 'chat-42',
        userId: 'user-7',
        text: 'ok thanks',
        kind: 'text',
        raw: {},
        timestamp: Date.now(),
      };

      const intent = parseIntent(msg);
      expect(intent.action.kind).toBe('reply');
      if (intent.action.kind === 'reply') {
        expect(intent.action.text).toBe('ok thanks');
      }
    });

    it('provides help text containing common slash commands', () => {
      const text = helpText();
      expect(text).toContain('/status');
      expect(text).toContain('/approve');
      expect(text).toContain('/run');
      expect(text).toContain('/tasks');
    });
  });

  describe('TelegramAdapter', () => {
    it('verifies connection on start, handles incoming webhook updates, and sends replies', async () => {
      const sentRequests: Array<{ url: string; body: any }> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(input);
        const bodyStr = init?.body ? JSON.parse(String(init.body)) : {};
        sentRequests.push({ url: urlStr, body: bodyStr });

        if (urlStr.endsWith('/getMe')) {
          return new Response(JSON.stringify({ ok: true, result: { id: 12345, username: 'test_bot' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/sendMessage')) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 888 } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      });

      const adapter = new TelegramAdapter({
        token: 'test-token',
        webhookSecret: 'secret-token',
        fetch: mockFetch as any,
      });

      await adapter.start();
      expect(adapter.connected).toBe(true);

      const received: InboundMessage[] = [];
      adapter.onMessage = (m) => received.push(m);

      // Webhook update payload
      const webhookPayload = {
        update_id: 100,
        message: {
          message_id: 55,
          chat: { id: 9876, type: 'private' },
          from: { id: 42, first_name: 'Carol', username: 'carol' },
          text: '/status',
          date: 1700000000,
        },
      };

      const authFail = await adapter.handleWebhookPayload(webhookPayload, 'wrong-secret');
      expect(authFail.status).toBe(401);

      const authSuccess = await adapter.handleWebhookPayload(webhookPayload, 'secret-token');
      expect(authSuccess.ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].channel).toBe('telegram');
      expect(received[0].text).toBe('/status');
      expect(received[0].userId).toBe('42');
      expect(received[0].userName).toBe('carol');
      expect(received[0].threadId).toBe('9876');

      // Test send
      await adapter.send('9876', { text: 'Everything is running smoothly', markdown: '*Everything* is running smoothly' });
      const sendReq = sentRequests.find((r) => r.url.endsWith('/sendMessage'));
      expect(sendReq).toBeDefined();
      expect(sendReq?.body.chat_id).toBe('9876');
      expect(sendReq?.body.parse_mode).toBe('Markdown');

      await adapter.stop();
      expect(adapter.connected).toBe(false);
    });
  });

  describe('WebhookAdapter', () => {
    it('receives webhook payloads, validates secret, and records outbound sent history', async () => {
      const adapter = new WebhookAdapter({
        secret: 'webhook-pass',
        callbackUrl: 'https://example.com/callback',
        fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })),
      });

      await adapter.start();
      expect(adapter.connected).toBe(true);

      const received: InboundMessage[] = [];
      adapter.onMessage = (m) => received.push(m);

      // Test unauthorized
      const fail = await adapter.handlePayload({ text: 'hello' }, {});
      expect(fail.status).toBe(401);

      // Test authorized
      const ok = await adapter.handlePayload(
        { text: 'Deploy service v2', user: 'dave', threadId: 'thread-123' },
        { 'x-webhook-secret': 'webhook-pass' }
      );
      expect(ok.ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].text).toBe('Deploy service v2');
      expect(received[0].userId).toBe('dave');
      expect(received[0].threadId).toBe('thread-123');

      // Test send
      await adapter.send('thread-123', { text: 'Deployment initiated' });
      expect(adapter.sentHistory).toHaveLength(1);
      expect(adapter.sentHistory[0].message.text).toBe('Deployment initiated');

      await adapter.stop();
      expect(adapter.connected).toBe(false);
    });
  });

  describe('SlackAdapter inbound (Events API)', () => {
    const SECRET = 'slack-signing-secret';
    const sign = (body: string, ts: number) => ({
      'x-slack-request-timestamp': String(ts),
      'x-slack-signature': 'v0=' + createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex'),
    });
    const nowSec = () => Math.floor(Date.now() / 1000);
    const setup = () => {
      const adapter = new SlackAdapter({ signingSecret: SECRET, botToken: 'xoxb-test', log: () => {} });
      const gateway = new ChannelGateway({ adapters: [adapter] });
      // The gateway installs its own handler when it registers the adapter; replace it to see what the adapter hands over
      const received: InboundMessage[] = [];
      adapter.onMessage = (m) => received.push(m);
      return { adapter, received, gateway };
    };
    const event = (over: Record<string, unknown> = {}, eventId = 'Ev1') =>
      JSON.stringify({ type: 'event_callback', event_id: eventId, event: { type: 'message', channel: 'C123', user: 'U999', text: 'hello seraph', ...over } });

    it('verifies the signature and refuses a missing, wrong or stale one', () => {
      const { adapter } = setup();
      const body = event();
      expect(adapter.verifyRequest(body, sign(body, nowSec()))).toBe(true);
      expect(adapter.verifyRequest(body, {})).toBe(false);
      expect(adapter.verifyRequest(body + ' ', sign(body, nowSec()))).toBe(false);
      expect(adapter.verifyRequest(body, sign(body, nowSec() - 6 * 60))).toBe(false);
      expect(new SlackAdapter({ log: () => {} }).verifyRequest(body, sign(body, nowSec()))).toBe(false);
    });

    it('answers the url_verification challenge once the request is signed', async () => {
      const { gateway } = setup();
      const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
      const ok = await gateway.handleWebhook('slack', JSON.parse(body), sign(body, nowSec()), body);
      expect(ok).toMatchObject({ ok: true, status: 200, challenge: 'abc123' });
      const bad = await gateway.handleWebhook('slack', JSON.parse(body), {}, body);
      expect(bad.status).toBe(401);
    });

    it('turns a signed message event into an inbound message and ignores bots, edits, redeliveries and duplicates', async () => {
      const { received, gateway } = setup();
      const post = (body: string, extra: Record<string, string> = {}) =>
        gateway.handleWebhook('slack', JSON.parse(body), { ...sign(body, nowSec()), ...extra }, body);

      const first = event({ text: '<@UBOT> hello seraph' });
      expect((await post(first)).ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ channel: 'slack', threadId: 'C123', userId: 'U999', text: 'hello seraph' });

      await post(first); // same event id again
      await post(event({ bot_id: 'B1' }, 'Ev2'));
      await post(event({ subtype: 'message_changed' }, 'Ev3'));
      await post(event({}, 'Ev4'), { 'x-slack-retry-num': '1' });
      await post(event({ type: 'reaction_added' }, 'Ev5'));
      expect(received).toHaveLength(1);
    });

    it('refuses an unsigned message event and never reaches the adapter', async () => {
      const { received, gateway } = setup();
      const body = event();
      const res = await gateway.handleWebhook('slack', JSON.parse(body), {}, body);
      expect(res.status).toBe(401);
      expect(received).toHaveLength(0);
    });

    it('logs when Slack answers 200 but refuses the message', async () => {
      const log = vi.fn();
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: 'not_in_channel' }), { status: 200 }));
      const adapter = new SlackAdapter({ botToken: 'xoxb-test', fetch: fetchMock, log });
      await adapter.send('C123', { text: 'hi' });
      expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('not_in_channel'));
    });

    it('refuses everything over HTTP when no signing secret is configured', async () => {
      const adapter = new SlackAdapter({ log: () => {} });
      const gateway = new ChannelGateway({ adapters: [adapter] });
      const res = await gateway.handleWebhook('slack', JSON.parse(event()), {}, event());
      expect(res.status).toBe(401);
    });
  });

  describe('ChannelGateway routing & commands', () => {
    let mockBoard: any;
    let mockLauncher: any;
    let mockScheduler: any;
    let alerts: Alerts;
    let webhookAdapter: WebhookAdapter;
    let gateway: ChannelGateway;

    beforeEach(() => {
      mockBoard = {
        snapshot: vi.fn(() => ({
          tasks: [
            { id: 'task-1', title: 'Security Audit', status: 'running' },
            { id: 'task-2', title: 'Update Dependencies', status: 'todo' },
          ],
        })),
        get: vi.fn((id: string) => (id === 'task-1' ? { id: 'task-1', title: 'Security Audit' } : undefined)),
        create: vi.fn((app: string, input: any) => ({ id: 'task-99', app, ...input })),
        run: vi.fn().mockReturnValue({ initiativeId: 'task-1' }),
        cancel: vi.fn(),
        decide: vi.fn().mockReturnValue({ initiativeId: 'task-1' }),
      };

      mockLauncher = {
        activeRuns: vi.fn(() => 1),
        cancel: vi.fn(),
        launch: vi.fn().mockResolvedValue({ status: 'COMPLETED' }),
        defaultApp: () => 'godlion',
      };

      mockScheduler = {
        list: vi.fn(() => [
          { id: 'sched-1', name: 'Nightly Scan', when: 'Every day at midnight', enabled: true },
        ]),
        runNow: vi.fn().mockResolvedValue(undefined),
      };

      alerts = new Alerts({ now: () => 1700000000000, log: () => {} });
      webhookAdapter = new WebhookAdapter({ allowUnsigned: true });

      gateway = new ChannelGateway({
        adapters: [webhookAdapter],
        board: mockBoard,
        launcher: mockLauncher,
        scheduler: mockScheduler,
        alerts,
        defaultApp: 'godlion',
      });
    });

    it('responds to /help command', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/help', threadId: 'test-thread' });

      expect(webhookAdapter.sentHistory).toHaveLength(1);
      expect(webhookAdapter.sentHistory[0].message.text).toContain('/status');
      expect(webhookAdapter.sentHistory[0].message.text).toContain('/help');
    });

    it('responds to /status command with active runs and board task summary', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/status', threadId: 'test-thread' });

      expect(webhookAdapter.sentHistory).toHaveLength(1);
      const msg = webhookAdapter.sentHistory[0].message.text;
      expect(msg).toContain('Status: 1 active run(s)');
      expect(msg).toContain('1 running');
      expect(msg).toContain('1 to-do');
    });

    it('responds to /tasks and /board command', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/tasks', threadId: 'test-thread' });

      expect(webhookAdapter.sentHistory).toHaveLength(1);
      const msg = webhookAdapter.sentHistory[0].message.text;
      expect(msg).toContain('Security Audit');
      expect(msg).toContain('task-1');
    });

    it('responds to /schedule command', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/schedule', threadId: 'test-thread' });

      expect(webhookAdapter.sentHistory).toHaveLength(1);
      const msg = webhookAdapter.sentHistory[0].message.text;
      expect(msg).toContain('Nightly Scan');
      expect(msg).toContain('sched-1');
    });

    it('runs a board task with /run <id>', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/run task-1', threadId: 'test-thread' });

      expect(mockBoard.run).toHaveBeenCalledWith('task-1');
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Launched task "Security Audit"');
    });

    it('fires a schedule with /run <id> when task is not on board', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/run sched-1', threadId: 'test-thread' });

      expect(mockScheduler.runNow).toHaveBeenCalledWith('sched-1');
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Fired schedule "sched-1"');
    });

    it('cancels a task with /cancel <id>', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/cancel task-1', threadId: 'test-thread' });

      expect(mockBoard.cancel).toHaveBeenCalledWith('task-1');
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Cancelled task "task-1"');
    });

    it('approves a Co-CEO gate decision with /approve <id>', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/approve task-1 looks secure', threadId: 'test-thread' });

      expect(mockBoard.decide).toHaveBeenCalledWith('task-1', {
        decision: 'APPROVED',
        justification: 'looks secure',
      });
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Approved');
    });

    it('rejects a gate decision with /reject <id>, and says how to use /approve and /run without an id', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/reject task-1 too risky', threadId: 'test-thread' });
      expect(mockBoard.decide).toHaveBeenCalledWith('task-1', { decision: 'REJECTED', justification: 'too risky' });
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Rejected');

      await webhookAdapter.handlePayload({ text: '/approve', threadId: 'test-thread' });
      expect(webhookAdapter.sentHistory[1].message.text).toContain('Usage: /approve <initiative-id>');

      await webhookAdapter.handlePayload({ text: '/run', threadId: 'test-thread' });
      expect(webhookAdapter.sentHistory[2].message.text).toContain('Usage: /run');
    });

    it('stops a task with /stop <id>, and says how to use it without one', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/stop task-1', threadId: 'test-thread' });
      expect(mockBoard.cancel).toHaveBeenCalledWith('task-1');
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Cancelled task "task-1"');

      await webhookAdapter.handlePayload({ text: '/stop', threadId: 'test-thread' });
      expect(webhookAdapter.sentHistory[1].message.text).toContain('Usage: /stop <id>');
    });

    it('queues a goal with /goal <text>, and says how to use it without text', async () => {
      mockBoard.createGoal = vi.fn(() => ({ id: 'goal-9', title: 'Ship the invoicing flow' }));
      await gateway.start();
      await webhookAdapter.handlePayload({ text: '/goal Ship the invoicing flow', threadId: 'test-thread' });
      expect(mockBoard.createGoal).toHaveBeenCalledWith('godlion', expect.objectContaining({ title: 'Ship the invoicing flow' }));
      expect(webhookAdapter.sentHistory[0].message.text).toContain('goal-9');

      await webhookAdapter.handlePayload({ text: '/goal', threadId: 'test-thread' });
      expect(webhookAdapter.sentHistory[1].message.text).toContain('Usage: /goal');
    });

    it('answers an unknown command, including a name every object has, as an unknown command', async () => {
      await gateway.start();
      // Command names are lowercase (see COMMAND_REGEX), so these are the ones that could collide with what Object has
      for (const name of ['frobnicate', 'constructor', '__proto__']) {
        webhookAdapter.sentHistory.length = 0;
        await webhookAdapter.handlePayload({ text: `/${name}`, threadId: 'test-thread' });
        expect(webhookAdapter.sentHistory, `reply to /${name}`).toHaveLength(1);
        expect(webhookAdapter.sentHistory[0].message.text).toContain(`Unknown command "/${name}"`);
      }
    });

    it('queues a natural language initiative as a board task', async () => {
      await gateway.start();
      await webhookAdapter.handlePayload({
        text: 'Refactor authentication service\nMigrate sessions to signed JWTs',
        user: 'eve',
        threadId: 'test-thread',
      });

      expect(mockBoard.create).toHaveBeenCalledWith(
        'godlion',
        expect.objectContaining({
          title: 'Refactor authentication service',
          description: expect.stringContaining('Migrate sessions to signed JWTs'),
          requestedBy: 'webhook:eve',
          origin: 'human',
        })
      );
      expect(webhookAdapter.sentHistory[0].message.text).toContain('Created task "Refactor authentication service"');
    });

    it('forwards alerts raised by Alerts subsystem to channel adapters', async () => {
      await gateway.start();
      alerts.raise({
        key: 'approval:1',
        kind: 'approval_waiting',
        severity: 'warning',
        title: 'Run waiting at Co-CEO gate',
        detail: 'Task task-1 requires executive authorization to continue.',
      });

      expect(webhookAdapter.sentHistory).toHaveLength(1);
      const alertMsg = webhookAdapter.sentHistory[0].message.text;
      expect(alertMsg).toContain('[ALERT]');
      expect(alertMsg).toContain('Run waiting at Co-CEO gate');
      expect(alertMsg).toContain('requires executive authorization');
    });
  });

  describe('HTTP Server Integration (/api/channels)', () => {
    it('serves GET /api/channels overview and POST /api/channels/webhook/:channel', async () => {
      const adapter = new WebhookAdapter({ secret: 'http-secret' });
      const gateway = new ChannelGateway({ adapters: [adapter] });

      const service = new InitiativeService({
        runInitiative: vi.fn(),
        allowedRoots: [process.cwd()],
      });

      const server = createServer(service, {
        channels: { gateway, autoStart: false },
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as any).port;

      try {
        // GET /api/channels (with client header)
        const getRes = await fetch(`http://127.0.0.1:${port}/api/channels`, {
          headers: { 'x-pipeline-client': 'ui' },
        });
        expect(getRes.status).toBe(200);
        const overview = (await getRes.json()) as any;
        expect(overview.adapters).toHaveLength(1);
        expect(overview.adapters[0].id).toBe('webhook');

        // Without the shared secret the request is refused
        const refused = await fetch(`http://127.0.0.1:${port}/api/channels/webhook/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '/help', threadId: 'external-thread' }),
        });
        expect(refused.status).toBe(401);
        expect(adapter.sentHistory).toHaveLength(0);

        // POST /api/channels/webhook/webhook (incoming external webhook, no client header needed)
        const postRes = await fetch(`http://127.0.0.1:${port}/api/channels/webhook/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-webhook-secret': 'http-secret' },
          body: JSON.stringify({
            text: '/help',
            user: 'test-user',
            threadId: 'external-thread',
          }),
        });

        expect(postRes.status).toBe(200);
        const postResult = (await postRes.json()) as any;
        expect(postResult.ok).toBe(true);

        // Verify adapter received and replied
        expect(adapter.sentHistory).toHaveLength(1);
        expect(adapter.sentHistory[0].message.text).toContain('/status');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
