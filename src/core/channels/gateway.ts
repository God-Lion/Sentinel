/**
 * ChannelGateway — central multi-channel messaging router.
 *
 * Normalises incoming chat messages from any adapter into Initiatives, Board Tasks,
 * or Commands, and routes outbound run completions, approval requests,
 * and critical alerts back to originating channels.
 */
import { createHash } from 'node:crypto';
import type { Alerts, AlertRecord } from '../board/alerts.js';
import { getRunScope } from '../runtime/run_scope.js';
import { formatChannelSummary, resolveProfilePolicyOverlay } from '../runtime/profile_policy.js';
import type { BoardLauncher, BoardService } from '../board/service.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import { authenticateWebhookRequest } from './webhook_request_auth.js';
import { admitInboundTurn, extractHeaderValue } from './ingress_admission.js';
import { ChannelIdempotencyLedger } from './idempotency.js';
import { sensoryReplyOptions } from './reply_options.js';
import { helpText, isCommandInterpretationSuppressed, parseIntent, resolveIntent, CONVERT_TO_TASK_REGEX } from './normalizer.js';
import { custodyLeaseKey, isActiveRunSafeCommand, ThreadAbortCustody, ThreadReplyQueue, TurnDispatcherCustody } from './turn_custody.js';
import { InboundBurstDebouncer, isRenderablePayload, type DebouncerOptions } from './outbound_hygiene.js';
import { buildFailedDeliveryReceipt, deliverShapedReply, type DeliveryReceipt } from './reply_shaper.js';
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
import { TurnStatus } from './turn_status.js';
import { formatTaskList } from './task_list.js';
import { placeTask } from '../a2a/task_placement.js';
import { routerProfile } from '../board/router_profile.js';
import { getEntity } from '../entity/index.js';
import { useSnapshotSources, type SnapshotSources } from './system_snapshot.js';
import { decisionReply, guestOf, trustCommand, trustReply } from './trust_chat.js';
import { approvalMessage, type ApprovalBrief } from './approval_card.js';
import { formatAlertOutbound, revisionReply } from './approval_dispatch.js';
import { clearDraftForMessage, intakeKeyOf, PersistentIntakeDraftStore, type IntakeDraftStore } from './intake_store.js';
import { getRecentThreadTask, handleExecutionRequest, parseExecutionRequest, rememberThreadTask } from './execution_commands.js';
import { handleGroundedReadQuery } from './repo_delta_reader.js';
import { applyReplyFooter } from './grounded_answers.js';
import { hasRecentArtifactOrRunContext, mergePersistedHistory } from './intake_context.js';
import { ANAPHORIC_EDIT_FOLLOWUP_REGEX } from './patterns.js';
import { isTranscriptNoise } from '../voice/speech.js';
import { handlePendingDraftReply, processConvertToTaskIntake, processInitiativeIntake, type IntakeDeps } from './intake.js';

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

  private dispatchInboundSafe(msg: InboundMessage): void {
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
  }

  registerAdapter(adapter: ChannelAdapter): void {
    adapter.onMessage = (msg) => {
      if (this.debouncer) {
        this.debouncer.push(msg);
      } else {
        this.dispatchInboundSafe(msg);
      }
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

    // Apply active profile policy overlay (accounting/hr/governance redaction + mandatory idempotency)
    const activeProfileId = message.profileId ?? getRunScope()?.profilePolicy?.profileId;
    const policyOverlay = activeProfileId
      ? getRunScope()?.profilePolicy?.profileId === activeProfileId
        ? getRunScope()!.profilePolicy!
        : resolveProfilePolicyOverlay(activeProfileId)
      : undefined;

    let effectiveMessage: OutboundMessage = message;
    if (policyOverlay?.channelDeliveryMode === 'ephemeral_redacted') {
      const textSummary = formatChannelSummary(policyOverlay, message.text ?? '');
      const mdSummary = message.markdown ? formatChannelSummary(policyOverlay, message.markdown) : undefined;
      effectiveMessage = {
        ...message,
        text: textSummary.text,
        ...(mdSummary && { markdown: mdSummary.text }),
        ephemeral: true,
      };
    }

    let idemKey = effectiveMessage.idempotencyKey?.trim();
    if (!idemKey && policyOverlay?.requireIdempotencyKey) {
      const fingerprint = createHash('sha256')
        .update(`${effectiveMessage.turnId ?? ''}|${effectiveMessage.runId ?? ''}|${effectiveMessage.text ?? ''}`)
        .digest('hex')
        .slice(0, 16);
      idemKey = `policy:${policyOverlay.profileId}:${fingerprint}`;
      effectiveMessage = { ...effectiveMessage, idempotencyKey: idemKey };
    }

    if (idemKey) {
      const claim = this.idempotency.claim('outbound', `${channelId}:${threadId}:${idemKey}`);
      if (!claim.claimed) {
        const dupReceipt: DeliveryReceipt = {
          outcome: 'suppressed',
          delivered: false,
          suppressed: true,
          suppressionReason: 'duplicate_idempotency_key',
          channel: channelId,
          threadId,
          kind: effectiveMessage.kind ?? (effectiveMessage.mediaError ? 'media_failure' : 'final'),
          ...(effectiveMessage.turnId && { turnId: effectiveMessage.turnId }),
          ...(effectiveMessage.runId && { runId: effectiveMessage.runId }),
          idempotencyKey: idemKey,
          chunksSent: 0,
          mediaFailed: false,
          deliveredAt: this.clock(),
        };
        this.recordDeliveryReceipt(channelId, threadId, dupReceipt);
        return dupReceipt;
      }
    }
    try {
      const receipt = await deliverShapedReply(adapter, channelId, threadId, effectiveMessage, this.clock);
      this.recordDeliveryReceipt(channelId, threadId, receipt);
      if (idemKey) {
        this.idempotency.complete('outbound', `${channelId}:${threadId}:${idemKey}`, receipt);
      }
      return receipt;
    } catch (err) {
      const failed = buildFailedDeliveryReceipt(channelId, threadId, effectiveMessage, err, this.clock);
      this.recordDeliveryReceipt(channelId, threadId, failed);
      if (idemKey) {
        this.idempotency.release('outbound', `${channelId}:${threadId}:${idemKey}`);
      }
      throw err;
    }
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
    return async (target, text, markdown) => {
      if (signal?.aborted) return;
      if (custody && !custody.bypassQueue && this.abortCustody.isSuperseded(custody.threadKey, { epoch: custody.epoch })) {
        return;
      }
      if (!isRenderablePayload(text, markdown)) {
        status.done();
        return;
      }
      const deliver = async () => {
        if (signal?.aborted) return;
        if (custody && !custody.bypassQueue && this.abortCustody.isSuperseded(custody.threadKey, { epoch: custody.epoch })) {
          return;
        }
        status.done();
        const outText = applyReplyFooter(text);
        const outMd = markdown ? applyReplyFooter(markdown) : undefined;
        this.recordTurn(target.threadId, 'assistant', outText);
        if (msg.userId && msg.userId !== target.threadId) {
          this.recordTurn(msg.userId, 'assistant', outText);
        }
        try {
          await this.send(target.channel, target.threadId, {
            text: outText,
            markdown: outMd,
            replyTo: target.replyTo,
            ...(msg.turnId && { turnId: msg.turnId }),
          });
        } catch (err: any) {
          this.log('warn', `Could not send reply to ${target.channel}/${target.threadId}: ${err?.message ?? err}`);
        }
      };
      if (custody) {
        await this.replyQueue.enqueue(custody.threadKey, deliver, { bypass: custody.bypassQueue });
      } else {
        await deliver();
      }
    };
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
    const signal = turnOpts?.signal;
    if (signal?.aborted) return;

    const explicitIdemKey = msg.idempotencyKey?.trim();
    const verdict = admitInboundTurn(msg, { voice: turnOpts?.voice, profile: msg.profile ?? this.defaultApp });
    if (!verdict.admitted) {
      this.log('warn', `Rejected inbound message from ${msg.channel}/${msg.threadId}: ${verdict.reason ?? 'not admitted'}`);
      return;
    }

    const inboundIdemKey = explicitIdemKey ? `${msg.channel}:${msg.threadId}:${explicitIdemKey}` : undefined;
    if (inboundIdemKey) {
      const claim = this.idempotency.claim('inbound', inboundIdemKey);
      if (!claim.claimed) {
        this.log('info', `Suppressed duplicate inbound message (${claim.status}) for ${msg.channel}/${msg.threadId} key=${explicitIdemKey}`);
        return;
      }
    }

    const custodyKey = custodyLeaseKey({ channel: msg.channel, accountId: msg.profile, threadId: msg.threadId });
    const trimmedRaw = (msg.text ?? '').trim();
    const suppressCommands = isCommandInterpretationSuppressed(msg);
    const isStopCmd = !suppressCommands && /^\/(?:stop|cancel)\b/i.test(trimmedRaw);
    const bypassQueue = !suppressCommands && isActiveRunSafeCommand(trimmedRaw);

    if (isStopCmd) {
      await this.custody.abortLease(custodyKey, {
        cutoffTimestamp: msg.timestamp || this.clock(),
        cutoffMessageId: msg.replyTo,
      });
    } else if (this.abortCustody.isSuperseded(custodyKey, { timestamp: msg.timestamp, messageId: msg.replyTo })) {
      return;
    }
    const turnEpoch = this.abortCustody.currentEpoch(custodyKey);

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
    const intent = this.intentClassifier
      ? await resolveIntent(msg, this.defaultApp, this.intentClassifier, signal, isVoice)
      : parseIntent(msg, this.defaultApp);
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
          const sensoryReply = await timeChatStage('reply:total', () => sensoryResponder.generateReply(sensoryReplyOptions({
            msg,
            text: trimmed,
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
        const sensoryReply = await timeChatStage('reply:total', () => sensoryResponder.generateReply(sensoryReplyOptions({
          msg,
          text: action.text,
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
  ): Promise<{ ok: boolean; status?: number; error?: string; challenge?: string }> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      return { ok: false, status: 404, error: `Channel adapter "${channelId}" not found or disabled` };
    }

    const auth = authenticateWebhookRequest(adapter, channelId, payload, headers, rawBody);
    if (!auth.ok) return auth;

    const deliveryId =
      extractHeaderValue(headers, 'idempotency-key') ||
      extractHeaderValue(headers, 'x-delivery-id') ||
      extractHeaderValue(headers, 'x-github-delivery') ||
      extractHeaderValue(headers, 'x-slack-request-id');

    if (deliveryId) {
      const claim = this.idempotency.claim('webhook', `${channelId}:${deliveryId}`);
      if (!claim.claimed) {
        return { ok: true, status: 200 };
      }
    }

    try {
      if (typeof (adapter as any).handleWebhookPayload === 'function') {
        const secret = typeof headers['x-telegram-bot-api-secret-token'] === 'string'
          ? headers['x-telegram-bot-api-secret-token']
          : undefined;
        const result = await (adapter as any).handleWebhookPayload(payload, secret);
        if (deliveryId) this.idempotency.complete('webhook', `${channelId}:${deliveryId}`, result);
        return result;
      }

      if (typeof (adapter as any).handlePayload === 'function') {
        const result = await (adapter as any).handlePayload(payload, headers);
        if (deliveryId) this.idempotency.complete('webhook', `${channelId}:${deliveryId}`, result);
        return result;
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
        ...(deliveryId && { idempotencyKey: deliveryId }),
        raw: payload,
        timestamp: this.clock(),
      };

      adapter.onMessage(inbound);
      if (deliveryId) this.idempotency.complete('webhook', `${channelId}:${deliveryId}`);
      return { ok: true, status: 200 };
    } catch (err) {
      if (deliveryId) this.idempotency.release('webhook', `${channelId}:${deliveryId}`);
      throw err;
    }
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
    const backlogItems = snapshot?.tasks.filter((t) => t.status === 'backlog').slice(0, 3) ?? [];
    const backlogPreview = backlogItems.length
      ? `\nBacklog: ${backlogItems.map((t) => `${t.id} ("${t.title}")`).join(', ')}`
      : '';
    const sensoryStatus = await sensoryResponder.handleCommand('status', args);
    const text = `Status: ${activeRuns} active run(s). Board: ${counts.todo} to-do, ${counts.backlog} backlog, ${counts.running} running, ${counts.done} done.${backlogPreview}\n\n${sensoryStatus}`;
    const md = [
      '📊 *Agent Pipeline Status*',
      '',
      `• *Active Runs*: ${activeRuns}`,
      snapshot ? `• *Board*: ${counts.running} running, ${counts.todo} to do, ${counts.backlog} backlog, ${counts.done} done, ${counts.failed} failed` : '',
      ...(backlogItems.length ? [`• *Backlog items*: ${backlogItems.map((t) => `\`${t.id}\` (${t.title})`).join(', ')}`] : []),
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
      rememberThreadTask(intakeKeyOf(msg), task.id, task.title, this.clock());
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

  /** Whether a spoken turn is sub-threshold VAD noise ("Mm", "I", "So") that should not trigger routing. */
  private isSpokenNoise(trimmedText: string, isVoice: boolean): boolean {
    return isVoice && Boolean(trimmedText) && !trimmedText.startsWith('/') && isTranscriptNoise(trimmedText, { allowBackchannel: true });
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

