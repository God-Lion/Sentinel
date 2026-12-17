/**
 * ChannelGateway — central multi-channel messaging router.
 *
 * Normalises incoming chat messages from any adapter into Initiatives, Board Tasks,
 * or Commands, and routes outbound run completions, approval requests,
 * and critical alerts back to originating channels.
 */
import type { Alerts, AlertRecord } from '../board/alerts.js';
import type { BoardLauncher, BoardService } from '../board/service.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import { authenticateWebhookRequest } from './webhook_request_auth.js';
import { sensoryReplyOptions } from './reply_options.js';
import { helpText, parseIntent, resolveIntent, CONVERT_TO_TASK_REGEX } from './normalizer.js';
import type { IntentClassifier } from './intent_classifier.js';
import type {
  ChannelAdapter,
  ChannelId,
  GatewayConfig,
  InboundMessage,
  OutboundMessage,
} from './types.js';
import type { WebAdapter } from './adapters/web.js';
import { ownsThread } from './adapters/web.js';
import { ActivityWatcher } from './activity.js';
import { sensoryResponder } from './sensory_responder.js';
import { speculativePrefetch } from './prefetch.js';
import { recordChatTier, timeChatStage } from './chat_metrics.js';
import { TurnStatus } from './turn_status.js';
import { formatTaskList } from './task_list.js';
import { placeTask } from '../a2a/task_placement.js';
import { getA2ARuntime } from '../a2a/state.js';
import { routerProfile } from '../board/router_profile.js';
import { synthesizeTaskFromHistory } from './slm_dispatcher.js';
import { getEntity } from '../entity/index.js';
import { evaluateCognitiveLoad, computeSynapticThreshold } from '../config/bascule.js';
import { useSnapshotSources, type SnapshotSources } from './system_snapshot.js';
import { decisionReply, guestOf, trustCommand, trustReply } from './trust_chat.js';
import { approvalMessage, type ApprovalBrief } from './approval_card.js';
import { formatAlertOutbound, revisionReply } from './approval_dispatch.js';

/** Sends a reply to the chat a message came from, with a richer version for channels that render markdown. */
type Reply = (text: string, markdown?: string) => Promise<void>;
type CommandHandler = (gateway: ChannelGateway, msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply) => Promise<void>;

export interface ChannelGatewayOptions {
  adapters?: ChannelAdapter[];
  config?: GatewayConfig;
  board?: BoardService;
  launcher?: BoardLauncher;
  scheduler?: Scheduler;
  alerts?: Alerts;
  defaultApp?: string;
  /** Optional small local model that routes plain-language messages; regex routing is used without it or when it fails. */
  intentClassifier?: IntentClassifier;
  /** Shared with whatever needs to know when the channels are quiet. A gateway makes its own when none is given. */
  activity?: ActivityWatcher;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  now?: () => number;
}

export class ChannelGateway {
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private board?: BoardService;
  private launcher?: BoardLauncher;
  private scheduler?: Scheduler;
  private alerts?: Alerts;
  public defaultApp?: string;
  private readonly intentClassifier?: IntentClassifier;
  private readonly clock: () => number;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** When a person last spoke on any channel; what background work uses to know it is quiet, and to be told it is not. */
  readonly activity: ActivityWatcher;

  private messageCount = 0;
  private lastActivityAt: number | null = null;
  private isRunning = false;
  private unregisterAlerts?: () => void;

  /** Rolling conversation buffers per thread/session ID across all channels */
  private readonly conversationBuffers = new Map<string, Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }>>();
  private readonly maxSessionBuffer = 20;

  recordTurn(threadOrSessionId: string, role: 'user' | 'assistant', content: string): void {
    if (!threadOrSessionId) return;
    const history = this.conversationBuffers.get(threadOrSessionId) ?? [];
    history.push({ role, content, timestamp: this.clock() });
    if (history.length > this.maxSessionBuffer) {
      history.shift();
    }
    this.conversationBuffers.set(threadOrSessionId, history);
  }

  getSessionHistory(threadOrSessionId: string): Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }> {
    if (!threadOrSessionId) return [];
    const web = this.webAdapter;
    const fromWeb = web ? web.getSessionHistory(threadOrSessionId) : [];
    const fromGateway = this.conversationBuffers.get(threadOrSessionId) ?? [];
    if (fromGateway.length >= fromWeb.length && fromGateway.length > 0) {
      return [...fromGateway];
    }
    if (fromWeb.length > 0) {
      return [...fromWeb];
    }
    return [];
  }

  clearSessionHistory(threadOrSessionId: string): void {
    this.conversationBuffers.delete(threadOrSessionId);
    this.webAdapter?.clearSessionHistory(threadOrSessionId);
  }

  constructor(options: ChannelGatewayOptions = {}) {
    this.board = options.board;
    this.launcher = options.launcher;
    this.scheduler = options.scheduler;
    this.alerts = options.alerts;
    this.defaultApp = options.defaultApp ?? 'assistant';
    this.intentClassifier = options.intentClassifier;
    this.clock = options.now ?? Date.now;
    this.activity = options.activity ?? new ActivityWatcher(this.clock);
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[ChannelGateway] ${msg}`);
    });

    if (options.adapters) {
      for (const adapter of options.adapters) {
        this.registerAdapter(adapter);
      }
    }
  }

  attachServices(services: {
    board?: BoardService;
    launcher?: BoardLauncher;
    scheduler?: Scheduler;
    alerts?: Alerts;
    defaultApp?: string;
    /** What the assistant reads to answer questions about running work. */
    directory?: SnapshotSources['directory'];
  }): void {
    useSnapshotSources({
      ...(services.scheduler && { scheduler: services.scheduler }),
      ...(services.alerts && { alerts: services.alerts }),
      ...(services.launcher && { launcher: services.launcher }),
      ...(services.directory && { directory: services.directory }),
    });
    if (services.board) this.board = services.board;
    if (services.launcher) this.launcher = services.launcher;
    if (services.scheduler) this.scheduler = services.scheduler;
    if (services.defaultApp) this.defaultApp = services.defaultApp;
    if (services.alerts) {
      this.alerts = services.alerts;
      if (this.unregisterAlerts) this.unregisterAlerts();
      this.unregisterAlerts = this.alerts.addListener((rec) => this.handleAlert(rec));
    }
  }

  registerAdapter(adapter: ChannelAdapter): void {
    adapter.onMessage = (msg) => {
      void this.handleInbound(msg).catch(async (err) => {
        if (err?.name === 'AbortError' || err?.message === 'The turn was stopped') {
          this.log('info', `Inbound turn from ${msg.channel} was stopped`);
          return;
        }
        this.log('error', `Error handling inbound message from ${msg.channel}: ${err?.message ?? err}`);
        try {
          await this.send(msg.channel, msg.threadId, {
            text: `Error processing message: ${err?.message ?? err}`,
            replyTo: msg.replyTo,
          });
        } catch {}
      });
    };
    this.adapters.set(adapter.id, adapter);
    this.log('info', `Registered adapter for channel "${adapter.id}" (${adapter.name})`);
  }

  getAdapter(id: ChannelId): ChannelAdapter | undefined {
    return this.adapters.get(id);
  }

  get webAdapter(): WebAdapter | undefined {
    return this.adapters.get('web') as WebAdapter | undefined;
  }

  listAdapters(): Array<{ id: ChannelId; name: string; connected: boolean }> {
    return Array.from(this.adapters.values()).map((a) => ({
      id: a.id,
      name: a.name,
      connected: a.connected,
    }));
  }

  get running(): boolean {
    return this.isRunning;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    // Start all registered adapters
    for (const [id, adapter] of this.adapters) {
      try {
        await adapter.start();
      } catch (err: any) {
        this.log('warn', `Failed to start adapter "${id}": ${err?.message ?? err}`);
      }
    }

    // Subscribe to Alerts if present and not already registered
    if (this.alerts && !this.unregisterAlerts) {
      this.unregisterAlerts = this.alerts.addListener((record) => {
        this.handleAlert(record);
      });
    }

    this.log('info', `ChannelGateway started with ${this.adapters.size} adapter(s)`);
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.unregisterAlerts) {
      this.unregisterAlerts();
      this.unregisterAlerts = undefined;
    }
    for (const [id, adapter] of this.adapters) {
      try {
        await adapter.stop();
      } catch (err: any) {
        this.log('warn', `Error stopping adapter "${id}": ${err?.message ?? err}`);
      }
    }
    this.log('info', 'ChannelGateway stopped');
  }

  async send(channelId: ChannelId, threadId: string, message: OutboundMessage): Promise<void> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      throw new Error(`No adapter registered for channel "${channelId}"`);
    }
    await adapter.send(threadId, message);
  }

  async broadcast(message: OutboundMessage): Promise<void> {
    for (const adapter of this.adapters.values()) {
      if (!adapter.connected) continue;
      try {
        // Send to adapter's default or thread
        await adapter.send('', message);
      } catch {
        // Broadcast failures are ignored per channel
      }
    }
  }

  /** Normalises and routes an incoming chat message */
  async handleInbound(msg: InboundMessage): Promise<void> {
    const turnOpts = msg.channel === 'web' ? this.webAdapter?.turnOf(msg.replyTo) : undefined;
    const signal = turnOpts?.signal;
    if (signal?.aborted) return;

    this.messageCount++;
    this.lastActivityAt = this.clock();
    // First, before any routing: background work using the local models steps aside the moment a person speaks
    this.activity.touch(msg.channel);
    // What the owner sees while the answer is worked out; only announced if it takes more than a moment
    const status = new TurnStatus(msg.channel === 'web' ? this.webAdapter?.statusSink(msg.replyTo) : undefined);
    status.set('understanding');

    // Record user turn in conversational buffer
    if (msg.text) {
      this.recordTurn(msg.threadId, 'user', msg.text);
      if (msg.userId && msg.userId !== msg.threadId) {
        this.recordTurn(msg.userId, 'user', msg.text);
      }
    }

    getEntity().perceive(msg.channel, msg.text || '', {
      userId: msg.userId,
      userName: msg.userName,
      threadId: msg.threadId,
    });

    if (signal?.aborted) return;

    // The owner settling what waits ("approve", "extend 5") is understood by rules, before any model, and only while something does wait
    const pending = trustReply(msg, this.isVoice(msg));
    const settled = pending instanceof Promise ? await pending : pending;
    if (settled) {
      if (signal?.aborted) return;
      status.done();
      this.recordTurn(msg.threadId, 'assistant', settled);
      await this.send(msg.channel, msg.threadId, { text: settled, replyTo: msg.replyTo });
      return;
    }

    if (signal?.aborted) return;

    // Speculative prefetch (L5): start hippocampus context assembly in parallel with SLM classification.
    // Non-command messages overwhelmingly end up as 'reply'; if classification picks a different action the promise is discarded.
    const isVoice = Boolean(turnOpts?.voice);
    const prefetchPromise = msg.text && !msg.text.trimStart().startsWith('/')
      ? speculativePrefetch(msg.text.trim(), (msg as { deadlineAt?: number }).deadlineAt, isVoice)
      : undefined;
    const intent = this.intentClassifier
      ? await resolveIntent(msg, this.defaultApp, this.intentClassifier, signal, isVoice)
      : parseIntent(msg, this.defaultApp);
    const { action, replyTarget } = intent;

    if (signal?.aborted) return;

    const reply = async (text: string, markdown?: string) => {
      if (signal?.aborted) return;
      status.done();
      // Record assistant turn in conversational buffer
      this.recordTurn(replyTarget.threadId, 'assistant', text);
      if (msg.userId && msg.userId !== replyTarget.threadId) {
        this.recordTurn(msg.userId, 'assistant', text);
      }
      try {
        await this.send(replyTarget.channel, replyTarget.threadId, {
          text,
          markdown,
          replyTo: replyTarget.replyTo,
        });
      } catch (err: any) {
        this.log('warn', `Could not send reply to ${replyTarget.channel}/${replyTarget.threadId}: ${err?.message ?? err}`);
      }
    };

    switch (action.kind) {
      case 'command':
        await this.handleCommand(msg, action.command, action.args, reply);
        break;

      case 'convert_to_task':
        await this.handleConvertToTask(msg, reply);
        break;

      case 'initiative':
        await this.handleInitiative(action.initiative, action.app, reply);
        recordChatTier('deliberation', this.clock() - (typeof msg.timestamp === 'number' ? msg.timestamp : this.clock()));
        break;

      case 'reply': {
        const sensoryReply = await timeChatStage('reply:total', () => sensoryResponder.generateReply(sensoryReplyOptions({
          msg,
          text: action.text,
          turnOpts,
          signal,
          onStatus: status.set,
          history: this.historyOf(msg),
          prefetchPromise,
          webAdapter: this.webAdapter,
          clock: this.clock,
        })));
        await reply(sensoryReply);
        break;
      }

      case 'ignore':
        status.done();
        this.log('info', `Ignored a message from ${msg.channel}/${msg.threadId} the intent classifier judged to be noise`);
        break;
    }
  }

  /**
   * The turns before the one being answered (it was recorded already), so a follow-up like "and what about the failed one?" has its antecedent.
   * The web chat opens a new thread per message, so the person's own buffer is the longer one there; a chat that names its conversation keeps one thread.
   */
  private historyOf(msg: InboundMessage): Array<{ role: 'user' | 'assistant'; content: string }> {
    const byThread = this.getSessionHistory(msg.threadId);
    const byPerson = msg.userId && !ownsThread(msg) ? this.getSessionHistory(msg.userId) : [];
    return byPerson.length > byThread.length ? byPerson : byThread;
  }

  /** Formats and distributes an alert to chat channels */
  handleAlert(record: AlertRecord): void {
    const outbound = formatAlertOutbound(record, this.board);
    for (const adapter of this.adapters.values()) {
      if (!adapter.connected) continue;
      // Send to adapter-configured alert targets (e.g. Telegram alertChatId, Webhook callbackUrl)
      void adapter.send('', outbound).catch((err) => {
        this.log('warn', `Failed to send alert to channel ${adapter.id}: ${err?.message ?? err}`);
      });
    }
  }

  /** Direct webhook dispatch from server HTTP routes */
  async handleWebhook(
    channelId: ChannelId,
    payload: unknown,
    headers: Record<string, string | string[] | undefined> = {},
    rawBody?: string | Buffer
  ): Promise<{ ok: boolean; status?: number; error?: string; challenge?: string }> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      return { ok: false, status: 404, error: `Channel adapter "${channelId}" not found or disabled` };
    }

    const auth = authenticateWebhookRequest(adapter, channelId, payload, headers, rawBody);
    if (!auth.ok) return auth;

    if (typeof (adapter as any).handleWebhookPayload === 'function') {
      const secret = typeof headers['x-telegram-bot-api-secret-token'] === 'string'
        ? headers['x-telegram-bot-api-secret-token']
        : undefined;
      return (adapter as any).handleWebhookPayload(payload, secret);
    }

    if (typeof (adapter as any).handlePayload === 'function') {
      return (adapter as any).handlePayload(payload, headers);
    }

    // Generic fallback: interpret body as InboundMessage
    const b = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const text = typeof b.text === 'string' ? b.text : typeof b.message === 'string' ? b.message : '';
    const inbound: InboundMessage = {
      channel: channelId,
      threadId: String(b.threadId ?? b.chatId ?? 'webhook'),
      userId: String(b.userId ?? 'webhook'),
      userName: typeof b.userName === 'string' ? b.userName : undefined,
      text,
      kind: text.startsWith('/') ? 'command' : 'text',
      raw: payload,
      timestamp: this.clock(),
    };

    adapter.onMessage(inbound);
    return { ok: true, status: 200 };
  }

  getOverview(): {
    adapters: Array<{ id: ChannelId; name: string; connected: boolean }>;
    messageCount: number;
    lastActivityAt: number | null;
  } {
    return {
      adapters: this.listAdapters(),
      messageCount: this.messageCount,
      lastActivityAt: this.lastActivityAt,
    };
  }

  /** What each slash command does (Map avoids Object prototype lookup on unknown commands). */
  private readonly commands = new Map<string, CommandHandler>([
    ['help', (g, m, c, a, r) => g.cmdPlain(m, c, a, r)],
    ['slm', (g, m, c, a, r) => g.cmdPlain(m, c, a, r)],
    ['clear', (g, m, c, a, r) => g.cmdClear(m, c, a, r)],
    ['status', (g, m, c, a, r) => g.cmdStatus(m, c, a, r)],
    ['task', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['tasks', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['board', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['schedule', (g, m, c, a, r) => g.cmdSchedule(m, c, a, r)],
    ['run', (g, m, c, a, r) => g.cmdRun(m, c, a, r)],
    ['stop', (g, m, c, a, r) => g.cmdStop(m, c, a, r)],
    ['cancel', (g, m, c, a, r) => g.cmdStop(m, c, a, r)],
    ['approve', (g, m, c, a, r) => g.cmdDecision(m, c, a, r)],
    ['reject', (g, m, c, a, r) => g.cmdDecision(m, c, a, r)],
    ['revise', (g, m, _c, a, r) => g.cmdRevise(m, a, r)],
    ['goal', (g, m, c, a, r) => g.cmdGoal(m, c, a, r)],
    ['extend', (g, m, c, a, r) => g.cmdTrust(m, c, a, r)],
    ['trust', (g, m, c, a, r) => g.cmdTrust(m, c, a, r)],
  ]);

  private async handleCommand(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const handler = this.commands.get(command);
    if (!handler) {
      await reply(`Unknown command "/${command}". Send /help for available commands.`);
      return;
    }
    await handler(this, msg, command, args, reply);
  }

  /** `/help` and `/slm`: the responder's own answer, sent as it is. */
  private async cmdPlain(_msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const text = await sensoryResponder.handleCommand(command, args);
    await reply(text, text);
  }

  private async cmdClear(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    this.clearSessionHistory(msg.threadId);
    if (msg.userId) this.clearSessionHistory(msg.userId);
    const text = await sensoryResponder.handleCommand(command, args);
    await reply(text, text);
  }

  private async cmdStatus(_msg: InboundMessage, _command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const entity = getEntity();
    const vitals = entity.getVitals();
    const activeRuns = Math.max(this.launcher?.activeRuns() ?? 0, vitals.currentFocus ? 1 : 0);
    const snapshot = this.board?.snapshot();
    const counts = { backlog: 0, todo: 0, running: 0, awaiting_approval: 0, done: 0, failed: 0 };
    if (snapshot) {
      for (const t of snapshot.tasks) {
        if (t.status in counts) (counts as any)[t.status]++;
      }
    }
    const sensoryStatus = await sensoryResponder.handleCommand('status', args);
    const text = `Status: ${activeRuns} active run(s). Board: ${counts.todo} to-do, ${counts.running} running, ${counts.done} done.\n\n${sensoryStatus}`;
    const md = [
      '📊 *Agent Pipeline Status*',
      '',
      `• *Active Runs*: ${activeRuns}`,
      snapshot ? `• *Board*: ${counts.running} running, ${counts.todo} to do, ${counts.backlog} backlog, ${counts.done} done, ${counts.failed} failed` : '',
      '',
      sensoryStatus,
    ].filter(Boolean).join('\n');
    await reply(text, md);
  }

  /** `/task`, `/tasks`, `/board`: list the board, or with text after `/task`, put a new task on it. */
  private async cmdTask(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    if (!this.board) {
      await reply('Task board is not enabled on this server.');
      return;
    }
    const textArg = String(args.text ?? '').trim();
    if (command === 'task' && textArg) {
      if (textArg.toLowerCase() === 'create' || CONVERT_TO_TASK_REGEX.test(textArg)) {
        await this.handleConvertToTask(msg, reply);
        return;
      }
      // Manual immediate task trigger: /task [title], or /task @profile [title] to name the profile
      const placed = await this.placeFromChat(textArg, reply);
      if (!placed) return;
      const targetApp = placed.app;
      const task = this.board.create(targetApp, {
        title: placed.text,
        description: `Manual task created via slash command: /task ${placed.text}`,
        targetDirectory: 'src',
        assignee: { kind: 'team' },
        status: 'todo',
        origin: 'human',
        createdBy: `chat:${msg.userName ?? msg.userId ?? 'operator'}`,
      }, ...this.guest(msg));
      const assigneeName = task.assignee?.kind === 'agent' ? task.assignee.agentId : 'team';
      const replyText = `✅ Created Task \`${task.id}\` on the Board (To Do: Assigned to ${assigneeName})${placed.routed ? ` · profile: ${targetApp}` : ''}`;
      const md = [
        '📋 **Task Created on Board**',
        `- **ID:** \`${task.id}\``,
        `- **Title:** ${task.title}`,
        `- **Assignee:** ${assigneeName}`,
        `- **Status:** To Do`,
      ].join('\n');
      await reply(replyText, md);
      return;
    }

    const listing = formatTaskList(this.board.snapshot().tasks);
    await reply(listing, `📋 *Tasks*\n\n${listing}`);
  }

  private async cmdSchedule(_msg: InboundMessage, _command: string, _args: Record<string, unknown>, reply: Reply): Promise<void> {
    if (!this.scheduler) {
      await reply('Scheduler is not enabled on this server.');
      return;
    }
    const list = this.scheduler.list();
    if (list.length === 0) {
      await reply('No schedules configured.');
      return;
    }
    const lines = list.map((s) => `• \`${s.id}\`: ${s.name} (${s.when}) - ${s.enabled ? 'Enabled' : 'Disabled'}`);
    const md = ['⏰ *Schedules:*', '', ...lines].join('\n');
    await reply(lines.join('\n'), md);
  }

  /** `/run <id>`: a board task if there is one with that id, otherwise a schedule. */
  private async cmdRun(_msg: InboundMessage, _command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const id = String(args.id ?? '').trim();
    if (!id) {
      await reply('Usage: /run <task-or-schedule-id>');
      return;
    }

    // Check if it's a board task
    if (this.board) {
      try {
        const task = this.board.get(id);
        if (task) {
          this.board.run(id);
          await reply(`🚀 Launched task "${task.title}" (${id}). Follow progress or send /status.`);
          return;
        }
      } catch (err: any) {
        this.log('error', `Run task ${id} failed: ${err?.message ?? err}`);
      }
    }

    // Check if it's a schedule
    if (this.scheduler) {
      try {
        await this.scheduler.runNow(id);
        await reply(`🚀 Fired schedule "${id}" on demand.`);
      } catch (err: any) {
        await reply(`Could not run schedule "${id}": ${err?.message ?? err}`);
      }
      return;
    }

    await reply(`Could not find task or schedule with id "${id}".`);
  }

  /** `/stop <id>` and `/cancel <id>`. */
  private async cmdStop(_msg: InboundMessage, _command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const id = String(args.id ?? '').trim();
    if (!id) {
      await reply('Usage: /stop <id>');
      return;
    }
    try {
      if (this.board) {
        this.board.cancel(id);
        await reply(`⏹️ Cancelled task "${id}".`);
        return;
      }
      if (this.launcher) {
        this.launcher.cancel(id);
        await reply(`⏹️ Cancelled run "${id}".`);
        return;
      }
    } catch (err: any) {
      await reply(`Could not cancel "${id}": ${err?.message ?? err}`);
    }
  }

  /** The account a task is filed on when the sender is not the owner (nothing to say for the owner: the operator's, as always). */
  private guest(msg: InboundMessage): [] | [NonNullable<ReturnType<typeof guestOf>>] {
    const guest = guestOf(msg);
    return guest ? [guest] : [];
  }

  /** Whether a message was spoken (the voice channel sends its turns through the web chat). */
  private isVoice(msg: InboundMessage): boolean {
    return msg.channel === 'web' && this.webAdapter?.turnOf(msg.replyTo).voice === true;
  }

  /** `/extend [usd]` adds to today's budget and `/trust` says what waits: the owner's, by word. */
  private async cmdTrust(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    await reply(trustCommand(msg, command, args, this.isVoice(msg)));
  }

  /** `/approve <id> [reason]` and `/reject <id> [reason]`: the decision at a run's gate. Without an id, the one thing that waits. */
  private async cmdDecision(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    await reply(decisionReply(this.board, msg, command, args, this.isVoice(msg)));
  }

  private async cmdRevise(msg: InboundMessage, args: Record<string, unknown>, reply: Reply): Promise<void> {
    await reply(revisionReply(this.board, msg, args));
  }

  private async cmdGoal(_msg: InboundMessage, _command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const text = String(args.text ?? '').trim();
    if (!text) {
      await reply('Usage: /goal <goal title or outcome>');
      return;
    }
    if (this.board && typeof (this.board as any).createGoal === 'function') {
      const targetApp = this.defaultApp ?? 'assistant';
      const goal = (this.board as any).createGoal(targetApp, {
        title: text,
        description: text,
        successCriteria: [text],
      });
      const replyText = `🎯 Created business goal "${goal.title}" [${goal.id}] on the board.`;
      const md = `🎯 *Business Goal Queued on Board*\n*Goal*: ${goal.title}\n*ID*: \`${goal.id}\`\n\nThe autonomous engine will decompose and drive milestones toward this goal.`;
      await reply(replyText, md);
      return;
    }
    await reply('Goal store is not enabled on this server.');
  }

  /** Sends an interactive approval card with quick Approve and Reject action buttons */
  async sendApprovalCard(channelId: ChannelId, threadId: string, brief: ApprovalBrief): Promise<void> {
    await this.send(channelId, threadId, approvalMessage(brief));
  }

  private async handleInitiative(
    initiative: Record<string, unknown>,
    app: string | undefined,
    reply: (text: string, markdown?: string) => Promise<void>
  ): Promise<void> {
    const title = String(initiative.title ?? 'Chat initiative');
    const description = String(initiative.description ?? '');

    // Natural-language goal detection: "Goal: Reconcile Q3 Expenses"
    const isGoal = /^goal:\s*/i.test(title) || /^goal:\s*/i.test(description);
    if (isGoal && this.board && typeof (this.board as any).createGoal === 'function') {
      const targetApp = app ?? this.defaultApp ?? 'assistant';
      const goalTitle = title.replace(/^goal:\s*/i, '').trim() || title;
      const goalDesc = description.replace(/^goal:\s*/i, '').trim() || goalTitle;
      const goal = (this.board as any).createGoal(targetApp, {
        title: goalTitle,
        description: goalDesc,
        successCriteria: [goalTitle],
      });
      const text = `🎯 Created business goal "${goal.title}" [${goal.id}] on the board.`;
      const md = `🎯 *Business Goal Queued on Board*\n*Goal*: ${goal.title}\n*ID*: \`${goal.id}\`\n\nThe autonomous engine will decompose and drive milestones toward this goal.`;
      await reply(text, md);
      return;
    }

    // Synaptic Signal Gating & Bascule Check
    let escalatedToFrontier = false;
    try {
      const metrics = await evaluateCognitiveLoad({
        text: `${title} ${description}`,
        files: Array.isArray(initiative.files) ? (initiative.files as string[]) : undefined,
      });
      const synapticGating = computeSynapticThreshold(metrics);
      if (synapticGating.targetTier === 'frontier') {
        escalatedToFrontier = true;
        this.log('info', `Synaptic bascule triggered for "${title}": ${synapticGating.reason} (Escalating to Frontier tier)`);
        initiative.targetTier = 'frontier';
      }
    } catch {
      // Non-fatal evaluation
    }

    let targetApp = app ?? this.defaultApp ?? (this.launcher ? this.launcher.defaultApp() : 'assistant');
    let taskTitle = title;
    let taskDescription = description || title;
    if (targetApp === routerProfile()) {
      const runtime = getA2ARuntime();
      if (runtime) {
        const placed = await placeTask(`${title}. ${description}`, runtime);
        if (placed.kind === 'placed') {
          targetApp = placed.app;
          if (placed.explicit) {
            const lines = placed.text.split('\n').map((l) => l.trim()).filter(Boolean);
            taskTitle = (lines[0] ?? placed.text).slice(0, 200);
            taskDescription = lines.slice(1).join('\n') || placed.text;
          }
        } else {
          const wantsCodeWork =
            initiative.domain === 'engineering' ||
            /\b(codebase|repo(?:sitory)?|source\s*code|src\/|refactor|bug|test|architecture|module)\b/i.test(`${title} ${description}`);
          if (wantsCodeWork) {
            const known = runtime.registry().list().map((e) => e.id);
            const preferred = ['software-engineering', 'godlion', 'engineering'].find((id) => known.includes(id));
            if (preferred) targetApp = preferred;
          }
        }
      }
    }

    if (this.board) {
      try {
        const task = this.board.create(targetApp, {
          title: taskTitle,
          description: taskDescription,
          origin: 'human',
          requestedBy: String(initiative.requestedBy ?? 'chat'),
          ...(escalatedToFrontier && { highImpact: true, priority: 2 }),
        });

        const confirmation = sensoryResponder.formatInitiativeConfirmation(task.id, task.title);
        await reply(confirmation.text, confirmation.markdown);
        return;
      } catch (err: any) {
        await reply(`Failed to queue task on board: ${err?.message ?? err}`);
        return;
      }
    }

    if (this.launcher) {
      try {
        const launchPromise = this.launcher.launch(targetApp, {
          ...initiative,
          title: taskTitle,
          description: taskDescription,
        });
        void launchPromise.catch((err) => {
          this.log('error', `Direct launch failed: ${err?.message ?? err}`);
        });
        await reply(`🚀 Initiative "${taskTitle}" submitted to ${targetApp}.`);
        return;
      } catch (err: any) {
        await reply(`Failed to launch initiative: ${err?.message ?? err}`);
        return;
      }
    }

    await reply('No board or workflow launcher available to handle this request.');
  }

  /** Synthesizes conversation history into a structured Task and injects it into BoardService */
  /**
   * Where a task made from chat belongs. When this gateway serves the personal assistant, Seraph's router picks the specialist profile
   * (or the owner names one with `@profile`); two equally good fits are put to the owner, and nothing is created until they choose.
   * Otherwise (another default profile, no router, no fit) the task stays on the default profile as before. `undefined`: the owner was asked.
   */
  private async placeFromChat(
    text: string,
    reply: (text: string, markdown?: string) => Promise<void>
  ): Promise<{ app: string; text: string; routed: boolean } | undefined> {
    const fallback = { app: this.defaultApp ?? 'assistant', text: text.trim(), routed: false };
    if (fallback.app !== routerProfile()) return fallback;
    const placement = await placeTask(text);
    if (placement.kind === 'placed') return { app: placement.app, text: placement.text, routed: true };
    if (placement.kind === 'ask') {
      await reply(`${placement.question}\nTell me with /task @<profile> <title>. Profiles: ${placement.candidates.join(', ')}.`);
      return undefined;
    }
    return fallback;
  }

  private async handleConvertToTask(
    msg: InboundMessage,
    reply: (text: string, markdown?: string) => Promise<void>
  ): Promise<void> {
    if (!this.board) {
      await reply('Task board is not enabled on this server.');
      return;
    }

    // 1. Gather chat history from thread or user buffer
    let history = this.getSessionHistory(msg.threadId);
    if (history.length === 0 && msg.userId) {
      history = this.getSessionHistory(msg.userId);
    }
    if (history.length === 0 && msg.text) {
      history = [{ role: 'user', content: msg.text, timestamp: this.clock() }];
    }

    // 2. Synthesize task attributes using local SLM (or deterministic fallback)
    const taskDraft = await synthesizeTaskFromHistory(history, msg.text);

    // 3. Determine target app (the specialist Seraph routes it to) and valid assignee
    const placed = await this.placeFromChat(`${taskDraft.title}. ${taskDraft.description}`, reply);
    if (!placed) return;
    const targetApp = placed.app;
    let assignee: { kind: 'team' } | { kind: 'agent'; agentId: string } = { kind: 'team' };
    if (taskDraft.assignee && taskDraft.assignee !== 'team') {
      const assignable = this.launcher ? this.launcher.assignableAgents(targetApp) : [];
      if (assignable.includes(taskDraft.assignee)) {
        assignee = { kind: 'agent', agentId: taskDraft.assignee };
      } else {
        assignee = { kind: 'team' };
      }
    }

    // 4. Dispatch to Board Service
    try {
      const boardTask = this.board.create(targetApp, {
        title: taskDraft.title,
        description: taskDraft.description,
        targetDirectory: taskDraft.targetDirectory || 'src',
        assignee,
        status: 'todo',
        origin: 'human',
        createdBy: `chat:${msg.userName ?? msg.userId ?? 'operator'}`,
      }, ...this.guest(msg));

      // 5. Send confirmation back to user
      const assigneeLabel = boardTask.assignee?.kind === 'agent' ? boardTask.assignee.agentId : 'Team';
      const replyText = `✅ Created Task \`${boardTask.id}\` on the Board (To Do: Assigned to ${assigneeLabel})${placed.routed ? ` · profile: ${targetApp}` : ''}`;
      const md = [
        '📋 **Task Created on Board**',
        `- **ID:** \`${boardTask.id}\``,
        `- **Title:** ${boardTask.title}`,
        `- **Assignee:** ${assigneeLabel}`,
        `- **Status:** To Do`,
      ].join('\n');

      await reply(replyText, md);
    } catch (err: any) {
      await reply(`Failed to create task on board: ${err?.message ?? err}`);
    }
  }
}

export * from './slm_dispatcher.js';

