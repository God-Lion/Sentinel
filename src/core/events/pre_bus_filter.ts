/**
 * Fail-Closed Pre-Bus Event Filter.
 *
 * Runs strictly ahead of `event_outbox`:
 *   1. CWE-532 recursive secret scrubbing (runs first so even deferred records never store raw secrets)
 *   2. Deterministic schema validation (`EventAppendInputSchema`)
 *   3. Payload byte-size guard
 *   4. Residual secret defense-in-depth scan
 *   5. Optional local entity/intent semantic filter (e.g. GLiNER / Laya / local SLM) with AbortSignal timeout
 *
 * Any failure, rejection, error, or timeout fails closed by returning `{ status: 'defer', ... }`
 * so the caller persists to `event_deferred_backlog` instead of `event_outbox`.
 */
import { redactCwe532Secrets, SECRET_VALUE_PATTERNS } from '../telemetry/log_sanitizer.js';
import {
  EventAppendInputSchema,
  canonicalJson,
  type EventAppendInput,
  type PreBusRejectCode,
  type SentinelAggregateType,
} from './types.js';

const DEFAULT_MAX_PAYLOAD_BYTES = 65_536;
const DEFAULT_TIMEOUT_MS = 500;
const RAW_BEARER_RE = /Bearer\s+(?!\[REDACTED_TOKEN\])[A-Za-z0-9._~+/-]{16,}/i;

export interface SemanticFilterTraceDetail {
  traceId?: string;
  detail?: Record<string, unknown>;
}

export type SemanticFilterDecision =
  | { allowed: true; intent?: string; entities?: string[]; confidence?: number; traceId?: string; detail?: Record<string, unknown> }
  | { allowed: false; reason: string; intent?: string; entities?: string[]; traceId?: string; detail?: Record<string, unknown> };

export interface SemanticFilterContext {
  readonly aggregateType: SentinelAggregateType;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly correlationId: string;
  readonly untrusted: boolean;
  readonly payload: Record<string, unknown>;
  readonly canonicalPayloadJson: string;
  readonly state?: Record<string, unknown>;
  readonly question?: string;
}

export type SemanticFilterFn = (
  input: SemanticFilterContext,
  signal: AbortSignal
) => Promise<SemanticFilterDecision> | SemanticFilterDecision;

export interface PreBusFilterOptions {
  maxPayloadBytes?: number;
  timeoutMs?: number;
  semanticFilter?: SemanticFilterFn;
  stateProvider?: () => Record<string, unknown> | undefined;
  typedQuestion?: string;
  extraSecretPatterns?: readonly RegExp[];
  now?: () => number;
}

export type PreBusFilterResult =
  | {
      status: 'pass';
      scrubbedInput: EventAppendInput;
      canonicalPayloadJson: string;
      intent?: string;
      entities?: string[];
      traceId?: string;
      detail?: Record<string, unknown>;
      durationMs: number;
    }
  | {
      status: 'defer';
      code: PreBusRejectCode;
      reason: string;
      scrubbedPayload: Record<string, unknown>;
      canonicalPayloadJson: string;
      traceId?: string;
      detail?: Record<string, unknown>;
      durationMs: number;
    };

function toPlainRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

function testPattern(regex: RegExp, text: string): boolean {
  const flags = regex.flags.replace('g', '');
  return new RegExp(regex.source, flags).test(text);
}

function hasResidualSecret(text: string, extraPatterns: readonly RegExp[]): boolean {
  if (RAW_BEARER_RE.test(text)) return true;
  for (const { regex } of SECRET_VALUE_PATTERNS) {
    if (testPattern(regex, text)) return true;
  }
  for (const regex of extraPatterns) {
    if (testPattern(regex, text)) return true;
  }
  return false;
}

const TIMEOUT_SENTINEL = Symbol('pre_bus_semantic_timeout');

export class PreBusFilter {
  private readonly maxPayloadBytes: number;
  private readonly timeoutMs: number;
  private readonly semanticFilter?: SemanticFilterFn;
  private readonly stateProvider?: () => Record<string, unknown> | undefined;
  private readonly typedQuestion?: string;
  private readonly extraSecretPatterns: readonly RegExp[];
  private readonly now: () => number;

  constructor(options: PreBusFilterOptions = {}) {
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.semanticFilter = options.semanticFilter;
    this.stateProvider = options.stateProvider;
    this.typedQuestion = options.typedQuestion;
    this.extraSecretPatterns = options.extraSecretPatterns ?? [];
    this.now = options.now ?? Date.now;
  }

  async evaluate(rawInput: EventAppendInput): Promise<PreBusFilterResult> {
    const started = this.now();
    const elapsed = () => Math.max(0, this.now() - started);

    // 1. Always scrub first so neither event_log nor event_deferred_backlog can ever hold raw secrets
    const scrubbedPayload = toPlainRecord(redactCwe532Secrets(rawInput?.payload ?? {}));
    const canonicalPayloadJson = canonicalJson(scrubbedPayload);

    const defer = (
      code: PreBusRejectCode,
      reason: string,
      meta: SemanticFilterTraceDetail = {}
    ): PreBusFilterResult => ({
      status: 'defer',
      code,
      reason,
      scrubbedPayload,
      canonicalPayloadJson,
      ...(meta.traceId ? { traceId: meta.traceId } : {}),
      ...(meta.detail ? { detail: meta.detail } : {}),
      durationMs: elapsed(),
    });

    // 2. Deterministic schema validation
    const parsed = EventAppendInputSchema.safeParse({
      ...rawInput,
      payload: scrubbedPayload,
    });
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      return defer('schema_invalid', detail);
    }

    // 3. Payload size guard
    const bytes = Buffer.byteLength(canonicalPayloadJson, 'utf8');
    if (bytes > this.maxPayloadBytes) {
      return defer(
        'payload_too_large',
        `Payload size ${bytes} bytes exceeds limit of ${this.maxPayloadBytes} bytes`
      );
    }

    // 4. Residual secret defense-in-depth scan
    if (hasResidualSecret(canonicalPayloadJson, this.extraSecretPatterns)) {
      return defer('secret_residual', 'Potential secret pattern survived CWE-532 scrubbing (fail-closed)');
    }

    // 5. Optional local semantic / entity / intent filter with timeout
    if (!this.semanticFilter) {
      return {
        status: 'pass',
        scrubbedInput: parsed.data,
        canonicalPayloadJson,
        durationMs: elapsed(),
      };
    }

    return this.runSemanticFilter(parsed.data, scrubbedPayload, canonicalPayloadJson, elapsed, defer);
  }

  private async runSemanticFilter(
    scrubbedInput: EventAppendInput,
    scrubbedPayload: Record<string, unknown>,
    canonicalPayloadJson: string,
    elapsed: () => number,
    defer: (code: PreBusRejectCode, reason: string, meta?: SemanticFilterTraceDetail) => PreBusFilterResult
  ): Promise<PreBusFilterResult> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(TIMEOUT_SENTINEL);
      }, this.timeoutMs);
    });

    try {
      const rawState = this.stateProvider?.();
      const state = rawState ? toPlainRecord(redactCwe532Secrets(rawState)) : undefined;
      const ctx: SemanticFilterContext = {
        aggregateType: scrubbedInput.aggregateType,
        aggregateId: scrubbedInput.aggregateId,
        eventType: scrubbedInput.eventType,
        correlationId: scrubbedInput.correlationId,
        untrusted: scrubbedInput.untrusted === true,
        payload: scrubbedPayload,
        canonicalPayloadJson,
        ...(state ? { state } : {}),
        ...(this.typedQuestion ? { question: this.typedQuestion } : {}),
      };
      const outcome = await Promise.race([
        Promise.resolve().then(() => this.semanticFilter!(ctx, controller.signal)),
        timeoutPromise,
      ]);

      if (outcome === TIMEOUT_SENTINEL) {
        return defer(
          'semantic_timeout',
          `Pre-bus semantic filter timed out after ${this.timeoutMs}ms (fail-closed)`
        );
      }
      if (!outcome || outcome.allowed !== true) {
        return defer(
          'semantic_rejected',
          outcome?.reason || 'Rejected by pre-bus semantic filter',
          { ...(outcome?.traceId ? { traceId: outcome.traceId } : {}), ...(outcome?.detail ? { detail: outcome.detail } : {}) }
        );
      }
      return {
        status: 'pass',
        scrubbedInput,
        canonicalPayloadJson,
        intent: outcome.intent,
        entities: outcome.entities,
        ...(outcome.traceId ? { traceId: outcome.traceId } : {}),
        ...(outcome.detail ? { detail: outcome.detail } : {}),
        durationMs: elapsed(),
      };
    } catch (err) {
      return defer('semantic_error', err instanceof Error ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
