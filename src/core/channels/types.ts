/**
 * Types for the multi-channel messaging gateway.
 *
 * Every chat platform — WhatsApp, Telegram, Slack, Discord, iMessage, email, SMS, Teams, Matrix, generic webhooks —
 * is wrapped in a `ChannelAdapter`. Each adapter normalises inbound messages into `InboundMessage` and accepts
 * `OutboundMessage` for replies. The gateway routes them to the existing initiative, board and scheduler services
 * through the same API path as the browser, so the full security perimeter applies unchanged.
 */

import type { TrustTier } from '../security/trust_tiers.js';

/** Supported channel identifiers. New adapters register themselves here. */
export type ChannelId =
  | 'whatsapp'
  | 'telegram'
  | 'slack'
  | 'discord'
  | 'imessage'
  | 'email'
  | 'sms'
  | 'teams'
  | 'matrix'
  | 'webhook'
  | 'web';

/** Aliases for universal messaging envelopes */
export type IncomingMessage = InboundMessage;
export type OutgoingMessage = OutboundMessage;

/** How an inbound message was sent. */
export type MessageKind = 'text' | 'voice' | 'image' | 'file' | 'command' | 'reaction';

/** Explicit ingress origin used to guard command interpretation and trust-tier stamping. */
export type CommandSource =
  | 'web_ui'
  | 'voice'
  | 'telegram'
  | 'slack'
  | 'teams'
  | 'webhook'
  | 'internal_digest'
  | 'quoted_reply'
  | 'external_artifact';

export interface Attachment {
  /** Original filename when known (voice notes usually have none). */
  name?: string;
  /** MIME type (`audio/ogg`, `image/jpeg`, ...). */
  mimeType: string;
  /** A URL or local path the gateway can fetch the bytes from. */
  url: string;
  /** Byte length when the platform reports it. */
  sizeBytes?: number;
}

/**
 * The universal message envelope: every adapter turns its platform's payload into this. Fields that the platform does
 * not have (voice URL on a text-only channel, thread id on one that does not thread) are left undefined.
 */
export interface InboundMessage {
  /** Which adapter sent it. */
  channel: ChannelId;
  /** Platform-specific conversation or chat id. */
  threadId: string;
  /** Platform-specific sender id (phone number, user id, email address). */
  userId: string;
  /** Display name of the sender when the platform provides one. */
  userName?: string;
  /** The text content after any transcription. */
  text?: string;
  /** The kind of message that arrived. */
  kind: MessageKind;
  /** Voice note URL for transcription (WhatsApp, Telegram). */
  voiceUrl?: string;
  /** Files, images or documents attached to the message. */
  attachments?: Attachment[];
  /** The platform message id this replies to, when it is a reply. */
  replyTo?: string;
  /** The raw platform payload, kept for debugging and adapter-specific logic. */
  raw: unknown;
  /** When the platform says the message was sent (epoch ms). */
  timestamp: number;
  /** Whether the message was identified as a slash command */
  isCommand?: boolean;
  /** Explicit origin of the inbound message, stamped at the adapter edge. */
  commandSource?: CommandSource;
  /** When true, control commands (`/stop`, `/approve`, `!`) must not be parsed from `text`. */
  commandInterpretationSuppressed?: boolean;
  /** Resolved ingress trust tier stamped at the adapter edge before intent routing. */
  trustTier?: TrustTier;
  /** Canonical correlation ID for this inbound turn. */
  turnId?: string;
  /** Ingress idempotency key bound before routing/execution. */
  idempotencyKey?: string;
  /** Target profile bound at ingress when known. */
  profile?: string;
  /** Profile sensitivity classification bound at ingress. */
  profileSensitivity?: 'standard' | 'sensitive' | 'restricted';
  /** Frozen ingress admission verdict stamped before routing. */
  admission?: import('./ingress_admission.js').AdmissionVerdict;
}

export interface CardAction {
  id: string; // 'approve' | 'reject' | custom action
  label: string; // 'Approve' | 'Reject'
  style?: 'primary' | 'danger' | 'default';
  initiativeId: string;
  value?: string;
}

export interface InteractiveApprovalCard {
  initiativeId: string;
  title: string;
  summary: string;
  impact?: 'low' | 'medium' | 'high' | 'critical';
  approverRole?: string;
  budgetImpact?: string;
  mutatedFiles?: string[];
  actions: CardAction[];
  slackBlocks?: Record<string, unknown>[];
  teamsCard?: Record<string, unknown>;
}

/** Explicit outbound payload classification for transport-aware reply shaping. */
export type ReplyPayloadKind = 'progress' | 'notice' | 'tool_error' | 'final' | 'media_failure';

/** What the gateway sends back to a channel. */
export interface OutboundMessage {
  /** Plain text body. */
  text: string;
  /** Optional markdown-formatted body for channels that support it (Slack mrkdwn, Discord markdown, Telegram HTML). */
  markdown?: string;
  /** The platform message id to reply to, when continuing a thread. */
  replyTo?: string;
  /** Attached files (screenshots, reports). */
  attachments?: OutboundAttachment[];
  /** Interactive approval card with quick Approve / Reject action buttons (Slack Block Kit, Teams Adaptive Cards). */
  card?: InteractiveApprovalCard;
  /** When true (or when text is `NO_REPLY`), delivery is silently suppressed. */
  silent?: boolean;
  /** Explicit payload kind (`progress`, `notice`, `tool_error`, `final`, `media_failure`). */
  kind?: ReplyPayloadKind;
  /** Canonical correlation IDs propagated from ingress/execution. */
  turnId?: string;
  runId?: string;
  idempotencyKey?: string;
  /** Originating profile ID used to enforce domain channel delivery policies (e.g. accounting/hr redaction). */
  profileId?: string;
  /** When true, adapters should prefer ephemeral/private delivery (set automatically for sensitive profile overlays). */
  ephemeral?: boolean;
  /** Structured media failure detail preserved when an attachment cannot be delivered. */
  mediaError?: { name?: string; mimeType?: string; reason: string };
}

export interface OutboundAttachment {
  name: string;
  mimeType: string;
  /** A Buffer, a readable stream, or a URL the adapter can fetch. */
  content: Buffer | string;
}

/**
 * A channel adapter. Each adapter manages its own connection (long-polling, WebSocket, webhook listener) and calls
 * `onMessage` for every inbound message. The gateway sets `onMessage` before calling `start()`.
 *
 * The gateway never catches errors from `send()`: the caller (the alerts system, a run reply) is responsible for
 * deciding what a failed delivery means.
 */
export interface ChannelAdapter {
  /** The channel this adapter serves. */
  readonly id: ChannelId;
  /** Human-readable name for logs and the UI. */
  readonly name: string;
  /** Whether the adapter is connected and receiving messages. */
  readonly connected: boolean;
  /** Set by the gateway before `start()`. */
  onMessage: (msg: InboundMessage) => void | Promise<void>;
  /** Connects to the platform and begins receiving messages. Resolves when the connection is up. */
  start(): Promise<void>;
  /** Disconnects cleanly. Resolves when done. */
  stop(): Promise<void>;
  /** Sends a message to a conversation. */
  send(threadId: string, message: OutboundMessage): Promise<void>;
}

export const INTENT_CONVERT_TO_TASK = 'convert_to_task' as const;

/** What the gateway resolved an inbound message to: an action the server should take. */
export type ResolvedAction =
  | { kind: 'initiative'; app?: string; initiative: Record<string, unknown>; isCommand?: boolean }
  | { kind: 'task'; title: string; description?: string; app?: string; isCommand?: boolean }
  | { kind: 'command'; command: string; args: Record<string, unknown>; isCommand?: boolean }
  | { kind: 'reply'; text: string; isCommand?: boolean }
  | { kind: 'convert_to_task'; text?: string; isCommand?: boolean }
  /** Noise (emoji-only, spam, gibberish) the intent classifier chose to drop without a reply. */
  | { kind: 'ignore' };

/** What the normaliser returns after parsing the intent out of a message. */
export interface ParsedIntent {
  action: ResolvedAction;
  /** The channel and thread to reply to. */
  replyTarget: { channel: ChannelId; threadId: string; replyTo?: string };
  /** Flagged true when the action is a parsed slash command. */
  isCommand?: boolean;
}

/** Per-channel credentials, read from the environment. */
export interface ChannelCredentials {
  channel: ChannelId;
  /** The main token or API key. */
  token?: string;
  /** A secondary secret (webhook verify token, signing secret). */
  secret?: string;
  /** Additional key-value pairs the adapter needs. */
  extra: Record<string, string>;
}

/** Configuration for the gateway, built from the environment. */
export interface GatewayConfig {
  /** Which channels are enabled (have credentials). */
  enabled: ChannelId[];
  /** Credentials keyed by channel id. */
  credentials: Map<ChannelId, ChannelCredentials>;
  /** Whisper-compatible API for voice transcription. */
  whisperBaseUrl?: string;
  whisperApiKey?: string;
  whisperModel?: string;
  /** The application to route initiatives to when the message does not name one. */
  defaultApp?: string;
}

export interface SensoryResponseContext {
  channel: string;
  senderName?: string;
  /** Conversation or session thread ID for per-thread model attribution telemetry. */
  threadId?: string;
  text: string;
  /** The conversation so far, oldest first, without the message being answered. */
  history?: Array<{ role: string; content: string }>;
  /** Epoch ms after which the channel stops waiting for this answer; the local models are given only what is left of it. */
  deadlineAt?: number;
  /** Receives each piece of the primary model's answer as it is written (the final reply still comes back from `generateReply`). */
  onToken?: (delta: string) => void;
  /** Told which stage the turn has reached, for a page that shows it (see `TurnStatus`). */
  onStatus?: (stage: import('./turn_status.js').ChatStage) => void;
  /** Stops the turn when it fires (the person spoke over the answer): the model call is cancelled and nothing is said. */
  signal?: AbortSignal;
  /** The answer will be spoken aloud: short, plain, no lists or links. */
  voice?: boolean;
  /** Epoch ms when the message arrived: the speed of the answer is counted from then, so the time spent understanding it is included. */
  receivedAt?: number;
  /** Speculative prefetch: hippocampus context assembly started in parallel with intent classification. `readTurn` awaits this
   *  instead of issuing a fresh `assembleContext` call; falls back to a live fetch if the promise resolves undefined. */
  prefetchPromise?: Promise<import('../memory/hippocampus.js').CognitiveContext | undefined>;
}

