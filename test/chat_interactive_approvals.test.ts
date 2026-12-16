import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Alerts } from '../src/core/board/alerts.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, type BoardLauncher } from '../src/core/board/service.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { approvalMessage } from '../src/core/channels/approval_card.js';
import { formatAlertOutbound, revisionReply } from '../src/core/channels/approval_dispatch.js';
import { parseIntent } from '../src/core/channels/normalizer.js';
import { SlackAdapter } from '../src/core/channels/adapters/slack.js';
import { TeamsAdapter } from '../src/core/channels/adapters/teams.js';
import { TelegramAdapter } from '../src/core/channels/adapters/telegram.js';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../src/core/channels/types.js';

describe('two-way interactive approvals in chat', () => {
  const prevOwners = process.env.PIPELINE_OWNER_IDS;
  const stores: BoardStore[] = [];

  beforeEach(() => {
    process.env.PIPELINE_OWNER_IDS = 'telegram:1001,slack:U_OWNER,teams:T_OWNER';
  });

  afterEach(() => {
    if (prevOwners === undefined) delete process.env.PIPELINE_OWNER_IDS;
    else process.env.PIPELINE_OWNER_IDS = prevOwners;
    for (const s of stores.splice(0)) s.close();
  });

  it('builds approvalMessage with mutatedFiles and Request Revision action across Slack, Teams, and Telegram', async () => {
    const msg = approvalMessage({
      initiativeId: 'TASK-123',
      title: 'Update auth middleware',
      summary: 'Adds rate limiting',
      impact: 'high',
      approverRole: 'Security Lead',
      mutatedFiles: ['src/auth.ts', 'test/auth.test.ts'],
    });
    expect(msg.card?.actions.map((a) => a.id)).toEqual(['approve', 'reject', 'revise']);
    expect(msg.text).toContain('/revise TASK-123');
    expect(msg.markdown).toContain('src/auth.ts');

    // Slack Block Kit omits invalid style on default button and adds changed files context
    const blocks = SlackAdapter.formatBlockKitCard(msg.card!, msg.text);
    const actionsBlock = blocks.find((b) => b.type === 'actions') as { elements: Array<{ style?: string; action_id: string }> };
    expect(actionsBlock.elements.map((e) => e.style)).toEqual(['primary', 'danger', undefined]);
    expect(blocks.some((b) => b.type === 'context')).toBe(true);

    // Teams Adaptive Card maps default button style
    const card = TeamsAdapter.formatAdaptiveCard(msg.card!, msg.text) as { actions: Array<{ style: string }> };
    expect(card.actions.map((a) => a.style)).toEqual(['positive', 'destructive', 'default']);

    // Telegram renders 2 buttons per row when > 2 buttons
    const payloads: Array<{ method: string; body: any }> = [];
    const tg = new TelegramAdapter({
      token: 'bot-token',
      alertChatId: '1001',
      fetch: (async (url: string, init?: RequestInit) => {
        payloads.push({ method: url.split('/').pop()!, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }) as typeof fetch,
    });
    await tg.send('1001', msg);
    const sendCall = payloads.find((p) => p.method === 'sendMessage');
    expect(sendCall?.body.reply_markup.inline_keyboard).toHaveLength(2);
    expect(sendCall?.body.reply_markup.inline_keyboard[0]).toHaveLength(2);
    expect(sendCall?.body.reply_markup.inline_keyboard[1]).toHaveLength(1);
  });

  it('parses /revise commands and button callbacks across Telegram, Slack, and Teams', async () => {
    const parsed = parseIntent({
      channel: 'slack',
      threadId: 'C1',
      userId: 'U_OWNER',
      text: '/revise TASK-42 Please add unit tests for edge cases',
      kind: 'command',
      raw: {},
      timestamp: Date.now(),
    });
    expect(parsed.action).toEqual({
      kind: 'command',
      command: 'revise',
      args: { text: 'TASK-42 Please add unit tests for edge cases', initiativeId: 'TASK-42', justification: 'Please add unit tests for edge cases' },
      isCommand: true,
    });

    // Slack interactive button click for revise
    const slackInbound: InboundMessage[] = [];
    const slack = new SlackAdapter({ signingSecret: 'sec' });
    slack.onMessage = (m) => slackInbound.push(m);
    await slack.handlePayload({
      type: 'block_actions',
      user: { id: 'U_OWNER', name: 'owner' },
      channel: { id: 'C9' },
      actions: [{ action_id: 'revise_initiative_TASK-42', value: JSON.stringify({ initiativeId: 'TASK-42', action: 'revise' }) }],
    });
    expect(slackInbound[0]?.text).toBe('/revise TASK-42');

    // Teams Adaptive Card submit for revise with guidance
    const teamsInbound: InboundMessage[] = [];
    const teams = new TeamsAdapter();
    teams.onMessage = (m) => teamsInbound.push(m);
    await teams.handlePayload({
      from: { id: 'T_OWNER', name: 'Owner' },
      conversation: { id: 'conv-1' },
      value: { action: 'revise', initiativeId: 'TASK-42', guidance: 'Keep old route' },
    });
    expect(teamsInbound[0]?.text).toBe('/revise TASK-42 Keep old route');

    // Telegram callback_query for revise
    const tgInbound: InboundMessage[] = [];
    const tg = new TelegramAdapter({
      token: 'bot-token',
      webhookSecret: 'sec',
      fetch: (async () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 })) as typeof fetch,
    });
    tg.onMessage = (m) => tgInbound.push(m);
    await tg.handleWebhookPayload(
      {
        update_id: 1,
        callback_query: {
          id: 'cb-1',
          from: { id: 1001, username: 'owner' },
          message: { message_id: 10, chat: { id: 1001, type: 'private' }, date: 1 },
          data: 'revise:TASK-42',
        },
      },
      'sec'
    );
    expect(tgInbound[0]?.text).toBe('/revise TASK-42');
  });

  it('upgrades approval_waiting alerts into interactive cards and routes /revise with owner enforcement', async () => {
    const store = new BoardStore(':memory:');
    stores.push(store);
    const alerts = new Alerts({ keep: 20 });
    const decisions: Array<{ id: string; body: unknown }> = [];

    const launcher: BoardLauncher = {
      defaultApp: () => 'serafort',
      validate: () => {},
      assignableAgents: () => ['software-engineer'],
      hasGate: () => true,
      activeRuns: () => 0,
      launch: async (_app, initiative, decision) => {
        if (decision) {
          decisions.push({ id: String(initiative.initiativeId), body: decision });
          return { report: { status: 'COMPLETED', summary: 'Revised and completed' }, events: [] };
        }
        return {
          report: {
            status: 'SUSPENDED_AWAITING_APPROVAL',
            summary: 'Awaiting sign-off',
            mutatedFiles: ['src/app.ts'],
          },
          events: [],
        };
      },
      isActive: () => true,
      cancel: () => ({ status: 'CANCELLED' }),
    };

    const board = new BoardService({ store, launcher, alerts });
    const sent: OutboundMessage[] = [];
    const mockAdapter: ChannelAdapter = {
      id: 'slack',
      name: 'Mock Slack',
      connected: true,
      onMessage: () => {},
      start: async () => {},
      stop: async () => {},
      send: async (_threadId, message) => {
        sent.push(message);
      },
    };
    const gateway = new ChannelGateway({ adapters: [mockAdapter], board, alerts });
    await gateway.start();

    const task = board.create('serafort', {
      title: 'Deploy rate limiter',
      description: 'Add rate limiter',
      status: 'todo',
      assignee: { kind: 'team' },
      highImpact: true,
    });

    board.run(task.id);
    await board.settled();

    // Settling at awaiting_approval immediately emits an interactive approval card alert
    expect(board.get(task.id).status).toBe('awaiting_approval');
    const cardAlert = sent.find((m) => m.card?.initiativeId === task.id);
    expect(cardAlert).toBeDefined();
    expect(cardAlert?.card?.actions.map((a) => a.id)).toEqual(['approve', 'reject', 'revise']);
    expect(cardAlert?.card?.mutatedFiles).toEqual(['src/app.ts']);

    // Non-owner is refused /revise
    const refused = revisionReply(
      board,
      { channel: 'slack', threadId: 'C1', userId: 'U_STRANGER', kind: 'command', raw: {}, timestamp: Date.now() },
      { initiativeId: task.id, justification: 'Do something' }
    );
    expect(refused).toMatch(/not set up as yours/);

    // Button click without guidance prompts for instructions
    const promptMsg = revisionReply(
      board,
      { channel: 'slack', threadId: 'C1', userId: 'U_OWNER', kind: 'command', raw: {}, timestamp: Date.now() },
      { initiativeId: task.id }
    );
    expect(promptMsg).toContain(`/revise ${task.id}`);

    // Authenticated owner sends /revise via gateway
    await gateway.handleInbound({
      channel: 'slack',
      threadId: 'C1',
      userId: 'U_OWNER',
      userName: 'Owner',
      text: `/revise ${task.id} Use sliding window instead of fixed`,
      kind: 'command',
      raw: {},
      timestamp: Date.now(),
    });
    await board.settled();

    expect(decisions).toHaveLength(1);
    expect(decisions[0].body).toMatchObject({
      decision: 'REVISION_REQUESTED',
      guidance: 'Use sliding window instead of fixed',
    });
    expect(board.get(task.id).status).toBe('done');
    expect(formatAlertOutbound({ id: 1, at: 1, key: 'budget:today', kind: 'budget_exhausted', severity: 'warning', title: 'Budget', detail: 'Used up', resolvedAt: null, delivered: false }).card).toBeUndefined();

    await gateway.stop();
  });
});
