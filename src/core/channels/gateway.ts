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
import { admitAndClaimInbound } from './inbound_helpers.js';
import { runExecuteCommand, runGoalCommand, runScheduleCommand, runStopCommand } from './gateway_commands.js';
import {
  createGatewayReplySender,
  deliverChannelMessageWithReceipt,
  dispatchGatewayWebhook,
} from './gateway_delivery.js';
import { runStatusSlashCommand, runTaskSlashCommand } from './gateway_slash_commands.js';
import { ChannelIdempotencyLedger } from './idempotency.js';
import { sensoryReplyOptions } from './reply_options.js';
import { helpText, isCommandInterpretationSuppressed, parseIntent, resolveIntent } from './normalizer.js';
import { custodyLeaseKey, isActiveRunSafeCommand, ThreadAbortCustody, ThreadReplyQueue, TurnDispatcherCustody } from './turn_custody.js';
import { InboundBurstDebouncer, type DebouncerOptions } from './outbound_hygiene.js';
import type { DeliveryReceipt } from './reply_shaper.js';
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
import { buildVoiceBriefing } from './reply_pipeline.js';
import { speculativePrefetch } from './prefetch.js';
import { recordChatTier, timeChatStage } from './chat_metrics.js';
import { currentTraceId, runTraceCollector, runWithTraceId } from '../telemetry/trace_store.js';
import { TurnStatus } from './turn_status.js';
import { getEntity } from '../entity/index.js';
import { useSnapshotSources, type SnapshotSources } from './system_snapshot.js';
import { decisionReply, guestOf, trustCommand, trustReply } from './trust_chat.js';
import { approvalMessage, type ApprovalBrief } from './approval_card.js';
import { formatAlertOutbound, revisionReply } from './approval_dispatch.js';
import { clearDraftForMessage, intakeKeyOf, PersistentIntakeDraftStore, type IntakeDraftStore } from './intake_store.js';
import { getRecentThreadTask, handleExecutionRequest, parseExecutionRequest } from './execution_commands.js';
import { handleGroundedReadQuery } from './repo_delta_reader.js';
import { hasRecentArtifactOrRunContext, mergePersistedHistory } from './intake_context.js';
import { ANAPHORIC_EDIT_FOLLOWUP_REGEX } from './patterns.js';
import { isTranscriptNoise } from '../voice/speech.js';
import { handlePendingDraftReply, processConvertToTaskIntake, processInitiativeIntake, type IntakeDeps } from './intake.js';
import {
  enrichInboundLinks,
  LinkUnfurler,
  type LinkUnfurlScopePolicy,
} from '../tools/web/links.js';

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
  /** Optional persistent/in-memory store for pending chat intake drafts. */
  intakeStore?: IntakeDraftStore;
  /** Optional inbound burst debouncer config for non-web channels (disabled when omitted or false). */
  debounce?: DebouncerOptions | false;
  /** Optional claimable idempotency ledger for inbound/outbound deduplication. */
  idempotency?: ChannelIdempotencyLedger;
  /** Optional opt-in inbound bare-URL link unfurling policy + unfurler instance. */
  linkUnfurling?: {
    policy: LinkUnfurlScopePolicy;
    unfurler?: LinkUnfurler;
  };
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
  private readonly intakeStore: IntakeDraftStore;
  readonly replyQueue = new ThreadReplyQueue();
  readonly abortCustody = new ThreadAbortCustody();
  readonly debouncer?: InboundBurstDebouncer;
  readonly custody: TurnDispatcherCustody;
  readonly idempotency: ChannelIdempotencyLedger;
  private readonly linkUnfurlPolicy?: LinkUnfurlScopePolicy;
  private readonly linkUnfurler?: LinkUnfurler;
  private readonly deliveryReceipts = new Map<string, DeliveryReceipt>();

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
    this.intakeStore = options.intakeStore ?? new PersistentIntakeDraftStore({ clock: this.clock });
    this.idempotency = options.idempotency ?? new ChannelIdempotencyLedger({ now: this.clock });
    if (options.linkUnfurling) {
      this.linkUnfurlPolicy = options.linkUnfurling.policy;
      this.linkUnfurler = options.linkUnfurling.unfurler ?? new LinkUnfurler();
    }
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[ChannelGateway] ${msg}`);
    });

    if (options.debounce) {
      this.debouncer = new InboundBurstDebouncer((merged) => this.dispatchInboundSafe(merged), options.debounce);
    }
    this.custody = new TurnDispatcherCustody(this.abortCustody, this.replyQueue, this.debouncer, this.clock);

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

  private dispatchInboundSafe(msg: InboundMessage): Promise<void> {
    return this.handleInbound(msg).catch(async (err) => {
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
  }

  registerAdapter(adapter: ChannelAdapter): void {
    adapter.onMessage = (msg) => {
      // Mark activity synchronously before routing/await can delay preemption.
      this.activity.touch(msg.channel);
      if (!this.debouncer) return this.dispatchInboundSafe(msg);
      this.debouncer.push(msg);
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
    await this.custody.waitForIdle(2000);
    this.debouncer?.stop();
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

  getLastDeliveryReceipt(channelId: ChannelId, threadId: string): DeliveryReceipt | undefined {
    return this.deliveryReceipts.get(`${channelId}:${threadId}`);
  }

  async sendWithReceipt(channelId: ChannelId, threadId: string, message: OutboundMessage): Promise<DeliveryReceipt> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      throw new Error(`No adapter registered for channel "${channelId}"`);
    }
    return deliverChannelMessageWithReceipt(
      {
        adapter,
        idempotency: this.idempotency,
        clock: this.clock,
        recordReceipt: (ch, th, rec) => this.recordDeliveryReceipt(ch, th, rec),
      },
      channelId,
      threadId,
      message
    );
  }

  private recordDeliveryReceipt(channelId: ChannelId, threadId: string, receipt: DeliveryReceipt): void {
    const key = `${channelId}:${threadId}`;
    this.deliveryReceipts.set(key, receipt);
    if (this.deliveryReceipts.size > 500) {
      const oldest = this.deliveryReceipts.keys().next().value;
      if (oldest !== undefined) this.deliveryReceipts.delete(oldest);
    }
  }

  async send(channelId: ChannelId, threadId: string, message: OutboundMessage): Promise<void> {
    await this.sendWithReceipt(channelId, threadId, message);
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

  private buildReplySender(
    msg: InboundMessage,
    status: TurnStatus,
    signal?: AbortSignal,
    custody?: { threadKey: string; epoch: number; bypassQueue: boolean }
  ): (target: { channel: ChannelId; threadId: string; replyTo?: string }, text: string, markdown?: string) => Promise<void> {
    return createGatewayReplySender(
      {
        abortCustody: this.abortCustody,
        replyQueue: this.replyQueue,
        recordTurn: (id, role, content) => this.recordTurn(id, role, content),
        send: (ch, th, out) => this.send(ch, th, out),
        log: this.log,
      },
      msg,
      status,
      signal,
      custody
    );
  }

  private async maybeHandlePendingIntake(
    msg: InboundMessage,
    reply: (text: string, markdown?: string) => Promise<void>
  ): Promise<boolean> {
    const draftResult = await handlePendingDraftReply(this.intakeDeps(msg), msg, msg.text!, reply);
    if (!draftResult.handled) return false;
    if (draftResult.created) {
      recordChatTier('deliberation', this.clock() - (typeof msg.timestamp === 'number' ? msg.timestamp : this.clock()));
    }
    return true;
  }

  /** Normalises and routes an incoming chat message */
  async handleInbound(msg: InboundMessage): Promise<void> {
    const turnOpts = msg.channel === 'web' ? this.webAdapter?.turnOf(msg.replyTo) : undefined;
    if (turnOpts?.traceId) {
      return runWithTraceId(turnOpts.traceId, () => this.handleInboundWithOptions(msg, turnOpts));
    }
    return this.handleInboundWithOptions(msg, turnOpts);
  }

  private async handleInboundWithOptions(
    msg: InboundMessage,
    turnOpts: { signal?: AbortSignal; voice?: boolean; traceId?: string } | undefined
  ): Promise<void> {
    const signal = turnOpts?.signal;
    if (signal?.aborted) return;

    const admission = await admitAndClaimInbound(msg, {
      voice: turnOpts?.voice,
      defaultApp: this.defaultApp,
      idempotency: this.idempotency,
      custody: this.custody,
      abortCustody: this.abortCustody,
      clock: this.clock,
      log: this.log,
    });
    if (!admission.proceed) return;
    const { custodyKey, turnEpoch, bypassQueue } = admission;

    this.messageCount++;
    this.lastActivityAt = this.clock();
    this.activity.touch(msg.channel);
    const status = new TurnStatus(msg.channel === 'web' ? this.webAdapter?.statusSink(msg.replyTo) : undefined);
    status.set('understanding');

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

    const pending = trustReply(msg, this.isVoice(msg));
    const settled = pending instanceof Promise ? await pending : pending;
    if (settled) {
      if (signal?.aborted) return;
      status.done();
      this.recordTurn(msg.threadId, 'assistant', settled);
      await this.send(msg.channel, msg.threadId, { text: settled, replyTo: msg.replyTo });
      return;
    }

    const replyToTarget = this.buildReplySender(msg, status, signal, {
      threadKey: custodyKey,
      epoch: turnEpoch,
      bypassQueue,
    });
    const trimmedText = msg.text?.trim() ?? '';
    const isVoice = Boolean(turnOpts?.voice);
    if (trimmedText && !trimmedText.startsWith('/') && this.intakeStore.get(intakeKeyOf(msg))) {
      status.set('route:clarify');
      const handled = await this.maybeHandlePendingIntake(msg, (text, markdown) =>
        replyToTarget({ channel: msg.channel, threadId: msg.threadId, replyTo: msg.replyTo }, text, markdown)
      );
      if (handled) return;
    }
    if (signal?.aborted) return;

    if (this.isSpokenNoise(trimmedText, isVoice)) {
      status.done();
      if (msg.channel === 'web') {
        this.webAdapter?.settleIgnored(msg.replyTo, msg.threadId);
      }
      const activeTrace = currentTraceId();
      if (activeTrace) {
        const trace = runTraceCollector.getTrace(activeTrace);
        if (trace?.status === 'running') {
          runTraceCollector.finishTrace(trace.initiativeId, 'IGNORED');
        }
      }
      this.log('info', `Suppressed sub-threshold voice noise from ${msg.channel}/${msg.threadId}`);
      return;
    }

    const threadKey = intakeKeyOf(msg);
    const lastAssistant = [...this.historyOf(msg)].reverse().find((t) => t.role === 'assistant')?.content;
    const hasBoardActivity = Boolean(
      this.board?.snapshot().tasks.some((t) => t.status === 'running' || t.status === 'todo' || t.status === 'backlog')
    );
    const execReq = parseExecutionRequest(trimmedText, {
      hasRecentTask: Boolean(getRecentThreadTask(threadKey, this.clock())),
      lastAssistant,
      hasBoardActivity,
    });
    if (execReq) {
      status.set('route:board');
      await handleExecutionRequest({
        req: execReq,
        board: this.board,
        defaultApp: this.defaultApp,
        createdBy: `${msg.channel}:${msg.userName ?? msg.userId}`,
        threadKey,
        lastAssistant,
        reply: (text, markdown) => replyToTarget({ channel: msg.channel, threadId: msg.threadId, replyTo: msg.replyTo }, text, markdown),
        now: this.clock(),
      });
      return;
    }

    const grounded = await handleGroundedReadQuery({
      trimmedText, isVoice, lastAssistant, threadKey, board: this.board,
      onRouteChat: () => status.set('route:chat'),
      reply: (text, markdown) => replyToTarget({ channel: msg.channel, threadId: msg.threadId, replyTo: msg.replyTo }, text, markdown),
    });
    if (grounded) return;

    const prefetchPromise = msg.text && !msg.text.trimStart().startsWith('/')
      ? speculativePrefetch(msg.text.trim(), (msg as { deadlineAt?: number }).deadlineAt, isVoice)
      : undefined;
    const intentStartedAt = this.clock();
    const intent = this.intentClassifier
      ? await resolveIntent(msg, this.defaultApp, this.intentClassifier, signal, isVoice)
      : parseIntent(msg, this.defaultApp);
    const activeTrace = currentTraceId();
    if (activeTrace) {
      const intentEnd = this.clock();
      const intentMs = Math.max(0, intentEnd - intentStartedAt);
      runTraceCollector.recordSpan(activeTrace, {
        name: 'intent:classify',
        kind: 'routing',
        startMs: intentStartedAt,
        endMs: intentEnd,
        durationMs: intentMs,
        computeMs: intentMs,
        status: 'completed',
        attributes: {
          action: intent.action.kind,
          voice: isVoice,
          classifier: this.intentClassifier ? 'slm' : 'regex',
        },
      });
    }
    if (signal?.aborted) return;

    await this.dispatchResolvedAction(msg, intent.action, intent.replyTarget, replyToTarget, status, turnOpts, signal, prefetchPromise);
  }

  private async dispatchResolvedAction(
    msg: InboundMessage,
    action: Awaited<ReturnType<typeof resolveIntent>>['action'],
    replyTarget: { channel: ChannelId; threadId: string; replyTo?: string },
    replyToTarget: (target: { channel: ChannelId; threadId: string; replyTo?: string }, text: string, markdown?: string) => Promise<void>,
    status: TurnStatus,
    turnOpts: { signal?: AbortSignal; voice?: boolean } | undefined,
    signal: AbortSignal | undefined,
    prefetchPromise: ReturnType<typeof speculativePrefetch> | undefined
  ): Promise<void> {
    const reply = (text: string, markdown?: string) => replyToTarget(replyTarget, text, markdown);
    const maybeEnrichLinks = async (rawText: string): Promise<string> => {
      if (!this.linkUnfurlPolicy || !this.linkUnfurler) return rawText;
      const res = await enrichInboundLinks(
        {
          channel: msg.channel,
          text: rawText,
          isVoice: Boolean(turnOpts?.voice),
          commandInterpretationSuppressed: msg.commandInterpretationSuppressed,
          signal,
        },
        this.linkUnfurlPolicy,
        this.linkUnfurler
      );
      return res.enrichedText;
    };
    switch (action.kind) {
      case 'command': {
        const trimmed = (msg.text ?? '').trim();
        const isExplicitSlash = trimmed.startsWith('/');
        const isDetailFollowUp = /\b(?:about\s+what|what(?:'s|\s+is|\s+was)\s+.*\s+about|summari[sz]e|explain|details?|briefing|describe|tell\s+me\s+more)\b/i.test(trimmed);
        const prevAssistant = [...this.historyOf(msg)].reverse().find((t) => t.role === 'assistant')?.content ?? '';
        const prevWasStatusBlock = /Agent Pipeline Status|Status:\s*\d+\s+active\s+run/i.test(prevAssistant);
        if (action.command === 'status' && !isExplicitSlash && (isDetailFollowUp || prevWasStatusBlock)) {
          status.set('route:chat');
          const history = this.historyOf(msg);
          const enrichedText = await maybeEnrichLinks(trimmed);
          if (signal?.aborted) return;
          const sensoryReply = await timeChatStage('reply:total', () => sensoryResponder.generateReply(sensoryReplyOptions({
            msg,
            text: enrichedText,
            turnOpts,
            signal,
            onStatus: status.set,
            history,
            prefetchPromise,
            webAdapter: this.webAdapter,
            clock: this.clock,
          })));
          await reply(sensoryReply);
          break;
        }
        status.set('route:command');
        await this.handleCommand(msg, action.command, action.args, reply);
        break;
      }
      case 'convert_to_task':
        status.set('route:board');
        await this.handleConvertToTask(msg, reply);
        break;
      case 'initiative': {
        status.set('route:clarify');
        const res = await this.handleInitiative(action.initiative, action.app, reply, msg);
        if (res?.created) {
          status.set('route:board');
          recordChatTier('deliberation', this.clock() - (typeof msg.timestamp === 'number' ? msg.timestamp : this.clock()));
        }
        break;
      }
      case 'reply': {
        const history = this.historyOf(msg);
        if (ANAPHORIC_EDIT_FOLLOWUP_REGEX.test(action.text.trim()) && (await hasRecentArtifactOrRunContext(msg, history, this.board))) {
          status.set('route:clarify');
          const res = await this.handleInitiative(
            {
              title: action.text.trim(),
              description: action.text.trim(),
              requestedBy: `${msg.channel}:${msg.userName ?? msg.userId}`,
              source: msg.channel,
              sourceThreadId: msg.threadId,
            },
            this.defaultApp,
            reply,
            msg
          );
          if (res?.created) {
            recordChatTier('deliberation', this.clock() - (typeof msg.timestamp === 'number' ? msg.timestamp : this.clock()));
          }
          break;
        }
        status.set('route:chat');
        const enrichedText = await maybeEnrichLinks(action.text);
        if (signal?.aborted) return;
        const sensoryReply = await timeChatStage('reply:total', () => sensoryResponder.generateReply(sensoryReplyOptions({
          msg,
          text: enrichedText,
          turnOpts,
          signal,
          onStatus: status.set,
          history,
          prefetchPromise,
          webAdapter: this.webAdapter,
          clock: this.clock,
        })));
        await reply(sensoryReply);
        break;
      }
      case 'ignore': {
        status.done();
        if (msg.channel === 'web') {
          this.webAdapter?.settleIgnored(msg.replyTo, msg.threadId);
        }
        const activeTrace = currentTraceId();
        if (activeTrace) {
          const trace = runTraceCollector.getTrace(activeTrace);
          if (trace?.status === 'running') {
            runTraceCollector.finishTrace(trace.initiativeId, 'IGNORED');
          }
        }
        this.log('info', `Ignored a message from ${msg.channel}/${msg.threadId} the intent classifier judged to be noise`);
        break;
      }
    }
  }

  /**
   * The turns before the one being answered (it was recorded already), so a follow-up like "and what about the failed one?" has its antecedent.
   * The web chat opens a new thread per message, so the person's own buffer is the longer one there; a chat that names its conversation keeps one thread.
   */
  private historyOf(msg: InboundMessage): Array<{ role: 'user' | 'assistant'; content: string }> {
    const byThread = this.getSessionHistory(msg.threadId);
    const byPerson = msg.userId && !ownsThread(msg) ? this.getSessionHistory(msg.userId) : [];
    const inMem = byPerson.length > byThread.length ? byPerson : byThread;
    return mergePersistedHistory(msg, inMem, 12);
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
  ): Promise<{ ok: boolean; status?: number; error?: string; challenge?: string; deduplicated?: boolean }> {
    return dispatchGatewayWebhook(
      this.adapters.get(channelId),
      this.idempotency,
      this.clock,
      channelId,
      payload,
      headers,
      rawBody
    );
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
    ['status', (g, _m, _c, a, r) => runStatusSlashCommand({ board: g.board, launcher: g.launcher }, a, r)],
    ['task', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['tasks', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['board', (g, m, c, a, r) => g.cmdTask(m, c, a, r)],
    ['schedule', (g, _m, _c, _a, r) => runScheduleCommand(g.commandDeps(), r)],
    ['run', (g, _m, _c, a, r) => runExecuteCommand(g.commandDeps(), a, r)],
    ['stop', (g, _m, _c, a, r) => runStopCommand(g.commandDeps(), a, r)],
    ['cancel', (g, _m, _c, a, r) => runStopCommand(g.commandDeps(), a, r)],
    ['approve', async (g, m, c, a, r) => r(decisionReply(g.board, m, c, a, g.isVoice(m)))],
    ['reject', async (g, m, c, a, r) => r(decisionReply(g.board, m, c, a, g.isVoice(m)))],
    ['revise', async (g, m, _c, a, r) => r(revisionReply(g.board, m, a))],
    ['goal', (g, _m, _c, a, r) => runGoalCommand(g.commandDeps(), a, r)],
    ['extend', async (g, m, c, a, r) => r(trustCommand(m, c, a, g.isVoice(m)))],
    ['trust', async (g, m, c, a, r) => r(trustCommand(m, c, a, g.isVoice(m)))],
  ]);

  private async handleCommand(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    const handler = this.commands.get(command);
    if (!handler) {
      await reply(`Unknown command "/${command}". Send /help for available commands.`);
      return;
    }
    await handler(this, msg, command, args, reply);
  }

  /** `/help` and `/slm`: the responder's own answer, sent as it is (voice `help` swaps to a factual spoken briefing). */
  private async cmdPlain(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    if (command === 'help' && this.isVoice(msg)) {
      const briefing = buildVoiceBriefing(this.board, getEntity().getVitals());
      await reply(briefing, briefing);
      return;
    }
    const text = await sensoryResponder.handleCommand(command, args);
    await reply(text, text);
  }

  private async cmdClear(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    this.clearSessionHistory(msg.threadId);
    if (msg.userId) this.clearSessionHistory(msg.userId);
    clearDraftForMessage(this.intakeStore, msg);
    const text = await sensoryResponder.handleCommand(command, args);
    await reply(text, text);
  }

  /** `/task`, `/tasks`, `/board`: list the board, or with text after `/task`, put a new task on it. */
  private async cmdTask(msg: InboundMessage, command: string, args: Record<string, unknown>, reply: Reply): Promise<void> {
    await runTaskSlashCommand(
      {
        board: this.board,
        defaultApp: this.defaultApp,
        clock: this.clock,
        handleConvertToTask: (m, r) => this.handleConvertToTask(m, r),
      },
      msg,
      command,
      args,
      reply
    );
  }

  private commandDeps() {
    return { board: this.board, launcher: this.launcher, scheduler: this.scheduler, defaultApp: this.defaultApp, log: this.log };
  }

  /** The account a task is filed on when the sender is not the owner (nothing to say for the owner: the operator's, as always). */
  private guest(msg: InboundMessage): [] | [NonNullable<ReturnType<typeof guestOf>>] {
    const guest = guestOf(msg);
    return guest ? [guest] : [];
  }

  /** Whether a spoken turn is sub-threshold VAD noise ("Mm", "I", "So") that should not trigger routing. */
  private isSpokenNoise(trimmedText: string, isVoice: boolean): boolean {
    return isVoice && Boolean(trimmedText) && !trimmedText.startsWith('/') && isTranscriptNoise(trimmedText, { allowBackchannel: true });
  }

  /** Whether a message was spoken (the voice channel sends its turns through the web chat). */
  private isVoice(msg: InboundMessage): boolean {
    return msg.channel === 'web' && this.webAdapter?.turnOf(msg.replyTo).voice === true;
  }

  /** Sends an interactive approval card with quick Approve and Reject action buttons */
  async sendApprovalCard(channelId: ChannelId, threadId: string, brief: ApprovalBrief): Promise<void> {
    await this.send(channelId, threadId, approvalMessage(brief));
  }

  private intakeDeps(msg?: InboundMessage): IntakeDeps {
    return {
      board: this.board,
      launcher: this.launcher,
      defaultApp: this.defaultApp,
      intakeStore: this.intakeStore,
      ...(msg && { history: this.historyOf(msg) }),
      clock: this.clock,
      log: this.log,
      guestOf: (m) => this.guest(m),
    };
  }

  private async handleInitiative(
    initiative: Record<string, unknown>,
    app: string | undefined,
    reply: (text: string, markdown?: string) => Promise<void>,
    msg?: InboundMessage
  ): Promise<{ created: boolean }> {
    return processInitiativeIntake(this.intakeDeps(msg), initiative, app, reply, msg);
  }

  private async handleConvertToTask(
    msg: InboundMessage,
    reply: (text: string, markdown?: string) => Promise<void>
  ): Promise<void> {
    let history = this.getSessionHistory(msg.threadId);
    if (history.length === 0 && msg.userId) {
      history = this.getSessionHistory(msg.userId);
    }
    if (history.length === 0 && msg.text) {
      history = [{ role: 'user', content: msg.text, timestamp: this.clock() }];
    }
    await processConvertToTaskIntake(this.intakeDeps(msg), msg, history, reply);
  }
}

export * from './slm_dispatcher.js';

