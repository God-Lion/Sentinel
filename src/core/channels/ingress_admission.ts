/**
 * Fail-closed ingress admission, payload/attachment caps, and MsgContext sanitization.
 *
 * Produces one immutable `AdmissionVerdict` at the channel/webhook edge so downstream
 * routing, A2A handoffs, and tool execution never re-evaluate drifted or unsanitized state.
 */
import { createHash, randomUUID } from 'node:crypto';
import { resolveTrustTier, type TrustTier } from '../security/trust_tiers.js';
import type { Attachment, ChannelId, CommandSource, InboundMessage } from './types.js';

export type ProfileSensitivity = 'standard' | 'sensitive' | 'restricted';

export interface IngressLimits {
  maxTextChars: number;
  maxPayloadBytes: number;
  maxAttachments: number;
  maxAttachmentBytes: number;
}

export interface AdmissionVerdict {
  readonly admitted: boolean;
  readonly status?: number;
  readonly reason?: string;
  readonly turnId: string;
  readonly sessionKey: string;
  readonly idempotencyKey: string;
  readonly trustTier: TrustTier;
  readonly commandSource: CommandSource;
  readonly commandInterpretationSuppressed: boolean;
  readonly profile?: string;
  readonly profileSensitivity: ProfileSensitivity;
  readonly sanitized: boolean;
}

export interface AdmitInboundOptions {
  voice?: boolean;
  profile?: string;
  idempotencyKey?: string;
  headers?: Record<string, string | string[] | undefined>;
  limits?: Partial<IngressLimits>;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SENSITIVE_PROFILES = new Set(['godlion', 'serafort']);
const SUPPRESSED_SOURCES = new Set<CommandSource>(['external_artifact', 'internal_digest', 'quoted_reply']);
const UNSAFE_ATTACHMENT_URL_RE = /^(?:file:|javascript:|data:text\/html)/i;
// Strips NUL and non-whitespace C0/C1 control chars while keeping \t, \n, \r
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function envPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function resolveIngressLimits(
  overrides?: Partial<IngressLimits>,
  env: NodeJS.ProcessEnv = process.env
): IngressLimits {
  return {
    maxTextChars: overrides?.maxTextChars ?? envPositiveInt(env, 'PIPELINE_MAX_INBOUND_TEXT_CHARS', 32_000),
    maxPayloadBytes: overrides?.maxPayloadBytes ?? envPositiveInt(env, 'PIPELINE_MAX_WEBHOOK_BYTES', 512 * 1024),
    maxAttachments: overrides?.maxAttachments ?? envPositiveInt(env, 'PIPELINE_MAX_INBOUND_ATTACHMENTS', 8),
    maxAttachmentBytes: overrides?.maxAttachmentBytes ?? envPositiveInt(env, 'PIPELINE_MAX_ATTACHMENT_BYTES', 15 * 1024 * 1024),
  };
}

export function resolveProfileSensitivity(
  profile?: string,
  env: NodeJS.ProcessEnv = process.env
): ProfileSensitivity {
  const norm = profile?.trim().toLowerCase();
  if (!norm) return 'standard';
  if (DEFAULT_SENSITIVE_PROFILES.has(norm)) return 'sensitive';
  const extra = (env.PIPELINE_SENSITIVE_PROFILES ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (extra.includes(norm)) return 'sensitive';
  return 'standard';
}

export function sanitizeInboundText(value: string): { text: string; changed: boolean } {
  const cleaned = value.replace(CONTROL_CHARS_RE, '');
  return { text: cleaned, changed: cleaned !== value };
}

export function validateWebhookPayloadSize(
  rawBody: string | Buffer | undefined,
  payload: unknown,
  limits: IngressLimits = resolveIngressLimits()
): { ok: true; bytes: number } | { ok: false; status: number; error: string } {
  let bytes: number;
  if (typeof rawBody === 'string') {
    bytes = Buffer.byteLength(rawBody, 'utf8');
  } else if (Buffer.isBuffer(rawBody)) {
    bytes = rawBody.byteLength;
  } else {
    try {
      bytes = Buffer.byteLength(JSON.stringify(payload ?? ''), 'utf8');
    } catch {
      return { ok: false, status: 400, error: 'Webhook payload could not be serialized' };
    }
  }
  if (bytes > limits.maxPayloadBytes) {
    return {
      ok: false,
      status: 413,
      error: `Webhook payload exceeds maximum allowed size (${bytes} > ${limits.maxPayloadBytes} bytes)`,
    };
  }
  return { ok: true, bytes };
}

export function extractHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function inferCommandSource(msg: InboundMessage, voice?: boolean): CommandSource {
  if (msg.commandSource) return msg.commandSource;
  if (msg.channel === 'web') return voice ? 'voice' : 'web_ui';
  if (msg.channel === 'telegram' || msg.channel === 'slack' || msg.channel === 'teams' || msg.channel === 'webhook') {
    return msg.channel;
  }
  return 'external_artifact';
}

export function defaultTrustTierForChannel(channel: ChannelId | undefined): TrustTier {
  if (!channel || channel === 'web') return 'T3_LOCAL_OPERATOR';
  if (channel === 'telegram' || channel === 'slack' || channel === 'teams' || channel === 'discord' || channel === 'whatsapp') {
    return 'T2_AUTHENTICATED_USER';
  }
  if (channel === 'webhook') return 'T1_AUTOMATED_JOB';
  return 'T0_UNTRUSTED_CONTENT';
}

function inferTrustTier(msg: InboundMessage, commandSource: CommandSource): TrustTier {
  if (SUPPRESSED_SOURCES.has(commandSource)) return 'T0_UNTRUSTED_CONTENT';
  if (msg.trustTier) return msg.trustTier;
  if (msg.channel === 'web') return resolveTrustTier('loopback_ui');
  if (msg.channel === 'telegram' || msg.channel === 'slack' || msg.channel === 'teams') {
    return resolveTrustTier('channel_owner');
  }
  if (msg.channel === 'webhook') return resolveTrustTier('webhook');
  return resolveTrustTier('external_artifact');
}

function deriveIdempotencyKey(msg: InboundMessage, opts: AdmitInboundOptions): string {
  const explicit =
    opts.idempotencyKey?.trim() ||
    msg.idempotencyKey?.trim() ||
    extractHeaderValue(opts.headers, 'idempotency-key') ||
    extractHeaderValue(opts.headers, 'x-delivery-id');
  if (explicit) return explicit;
  return createHash('sha256')
    .update(JSON.stringify([msg.channel, msg.threadId, msg.userId, msg.replyTo ?? '', msg.timestamp, (msg.text ?? '').slice(0, 512)]))
    .digest('hex')
    .slice(0, 32);
}

function validateAttachments(
  attachments: Attachment[] | undefined,
  trustTier: TrustTier,
  limits: IngressLimits
): { ok: true } | { ok: false; status: number; reason: string } {
  if (!attachments || attachments.length === 0) return { ok: true };
  if (attachments.length > limits.maxAttachments) {
    return {
      ok: false,
      status: 413,
      reason: `Too many attachments (${attachments.length} > ${limits.maxAttachments})`,
    };
  }
  for (const att of attachments) {
    if (att.sizeBytes !== undefined && att.sizeBytes > limits.maxAttachmentBytes) {
      return {
        ok: false,
        status: 413,
        reason: `Attachment "${att.name ?? att.mimeType}" exceeds max size (${att.sizeBytes} > ${limits.maxAttachmentBytes} bytes)`,
      };
    }
    if (trustTier !== 'T3_LOCAL_OPERATOR' && UNSAFE_ATTACHMENT_URL_RE.test(att.url ?? '')) {
      return {
        ok: false,
        status: 400,
        reason: `Attachment URL scheme not permitted for trust tier ${trustTier}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Admits, sanitizes, and stamps an `InboundMessage` in place with a frozen `AdmissionVerdict`.
 * Returns the verdict; when `admitted` is false, callers must drop/reject the turn before routing.
 */
export function admitInboundTurn(msg: InboundMessage, opts: AdmitInboundOptions = {}): AdmissionVerdict {
  const env = opts.env ?? process.env;
  const limits = resolveIngressLimits(opts.limits, env);
  const commandSource = inferCommandSource(msg, opts.voice);
  const trustTier = inferTrustTier(msg, commandSource);
  const commandInterpretationSuppressed =
    msg.commandInterpretationSuppressed === true ||
    SUPPRESSED_SOURCES.has(commandSource);

  const turnId = msg.turnId?.trim() || `turn-${randomUUID().slice(0, 12)}`;
  const sessionKey = `${msg.channel}:${msg.threadId}`;
  const idempotencyKey = deriveIdempotencyKey(msg, opts);
  const profile = opts.profile ?? msg.profile;
  const profileSensitivity = resolveProfileSensitivity(profile, env);

  let sanitized = false;
  if (typeof msg.text === 'string') {
    if (msg.text.length > limits.maxTextChars) {
      return Object.freeze({
        admitted: false,
        status: 413,
        reason: `Inbound message text exceeds limit (${msg.text.length} > ${limits.maxTextChars} chars)`,
        turnId,
        sessionKey,
        idempotencyKey,
        trustTier,
        commandSource,
        commandInterpretationSuppressed,
        ...(profile && { profile }),
        profileSensitivity,
        sanitized: false,
      });
    }
    const cleanText = sanitizeInboundText(msg.text);
    if (cleanText.changed) {
      msg.text = cleanText.text;
      sanitized = true;
    }
  }

  if (typeof msg.userName === 'string') {
    const cleanName = sanitizeInboundText(msg.userName);
    if (cleanName.changed) {
      msg.userName = cleanName.text;
      sanitized = true;
    }
  }

  const attCheck = validateAttachments(msg.attachments, trustTier, limits);
  if (!attCheck.ok) {
    return Object.freeze({
      admitted: false,
      status: attCheck.status,
      reason: attCheck.reason,
      turnId,
      sessionKey,
      idempotencyKey,
      trustTier,
      commandSource,
      commandInterpretationSuppressed,
      ...(profile && { profile }),
      profileSensitivity,
      sanitized,
    });
  }

  const verdict: AdmissionVerdict = Object.freeze({
    admitted: true,
    turnId,
    sessionKey,
    idempotencyKey,
    trustTier,
    commandSource,
    commandInterpretationSuppressed,
    ...(profile && { profile }),
    profileSensitivity,
    sanitized,
  });

  msg.turnId = turnId;
  msg.idempotencyKey = idempotencyKey;
  msg.commandSource = commandSource;
  msg.trustTier = trustTier;
  msg.commandInterpretationSuppressed = commandInterpretationSuppressed;
  if (profile) msg.profile = profile;
  msg.profileSensitivity = profileSensitivity;
  msg.admission = verdict;

  return verdict;
}
