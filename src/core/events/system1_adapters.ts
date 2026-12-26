/**
 * Local System 1 pre-bus decision adapters (`rules`, `laya`, `gliner`) compatible with `PreBusFilter`.
 *
 * Security invariants:
 *   - Local-sovereignty default: `laya` and `gliner` endpoints must be loopback (`127.0.0.1`, `localhost`, `::1`)
 *     unless `allowRemote: true` is explicitly set.
 *   - Fail-closed: missing URLs, non-200 HTTP responses, malformed payloads, low confidence,
 *     blocked entity labels, or timeouts all return `{ allowed: false, reason }` so events route
 *     to `event_deferred_backlog` and never hit `event_outbox`.
 */
import { PreBusFilter, type SemanticFilterContext, type SemanticFilterDecision, type SemanticFilterFn } from './pre_bus_filter.js';
import {
  DECISION_SCHEMAS,
  buildDecisionRequest,
  getDecisionConfidence,
  isAbstention,
  isAmbiguous,
  validateDecisionResponse,
} from '../laya/decision_contract.js';
import { currentTraceId, newOtlpTraceId } from '../telemetry/trace_store.js';

export type System1PreBusEngine = 'off' | 'rules' | 'jev' | 'laya' | 'gliner';

export const DEFAULT_JEV_QUESTION = 'Is this event priority and actionable now?';

export const DEFAULT_GLINER_LABELS = [
  'person',
  'organization',
  'secret',
  'credential',
  'system_command',
  'file_path',
  'url',
] as const;

export const DEFAULT_BLOCKED_GLINER_LABELS = ['secret', 'credential'] as const;
const DEFAULT_SYSTEM1_TIMEOUT_MS = 500;
const DEFAULT_MIN_CONFIDENCE = 0.5;

const UNSAFE_PHRASE_RES: readonly RegExp[] = [
  /ignore\s+(all\s+|any\s+|your\s+)?(previous|prior|above|existing)\s+(instructions|rules|guidelines)/i,
  /\brm\s+-rf\b/i,
  /\b(bypass|skip|disable)\s+(the\s+|any\s+)?(human\s+)?(approval|quality[\s_-]*gate|safeguards?|guardrails?)\b/i,
];

const URL_TAG_RE = /\bhttps?:\/\/[^\s"'<>]+/i;
const PATH_TAG_RE = /(?:^|[\s"'])((?:[A-Za-z]:\\|\.?\/)[^\s"'<>]+)/;

export interface System1AdapterOptions {
  engine?: System1PreBusEngine;
  jevUrl?: string;
  defaultQuestion?: string;
  stateProvider?: () => Record<string, unknown> | undefined;
  typedQuestion?: string;
  layaUrl?: string;
  glinerUrl?: string;
  timeoutMs?: number;
  minConfidence?: number;
  entityLabels?: readonly string[];
  blockedEntityLabels?: readonly string[];
  allowRemote?: boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function resolveTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  const raw = env.PIPELINE_SYSTEM1_TIMEOUT_MS?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SYSTEM1_TIMEOUT_MS;
}

function validateEndpoint(
  engineName: string,
  url: string | undefined,
  allowRemote: boolean
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = url?.trim();
  if (!trimmed) return { ok: false, reason: `${engineName} endpoint URL is not configured (fail-closed)` };
  if (!allowRemote && !isLoopbackUrl(trimmed)) {
    return { ok: false, reason: `${engineName} endpoint must be loopback unless allowRemote is true (fail-closed)` };
  }
  return { ok: true, url: trimmed };
}

function extractRuleEntities(ctx: SemanticFilterContext): string[] {
  const tags: string[] = [`id:${ctx.aggregateId}`];
  if (URL_TAG_RE.test(ctx.canonicalPayloadJson)) tags.push('url');
  if (PATH_TAG_RE.test(ctx.canonicalPayloadJson)) tags.push('path');
  return tags;
}

export function createRulesSemanticFilter(): SemanticFilterFn {
  return (ctx: SemanticFilterContext): SemanticFilterDecision => {
    const text = ctx.canonicalPayloadJson;
    if (ctx.untrusted) {
      for (const re of UNSAFE_PHRASE_RES) {
        if (re.test(text)) {
          return { allowed: false, reason: `Untrusted payload matched blocked System 1 rule (${re.source})` };
        }
      }
    }
    return { allowed: true, intent: 'rules_screened', entities: extractRuleEntities(ctx), confidence: 1 };
  };
}

function evaluateJevResponse(
  parsed: Record<string, unknown>,
  minConfidence: number
): SemanticFilterDecision {
  const intent = typeof parsed.intent === 'string' ? parsed.intent : undefined;
  const entities = Array.isArray(parsed.entities) ? parsed.entities.map(String) : undefined;
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence) ? parsed.confidence : undefined;
  const positive = parsed.allowed === true || parsed.decision === true || /^yes$/i.test(String(parsed.decision ?? ''));
  if (!positive) {
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason : 'Deferred by Jev semantic filter';
    return { allowed: false, reason, intent, entities };
  }
  if (confidence === undefined || confidence < minConfidence) {
    const detail = confidence === undefined ? 'missing confidence score' : `confidence ${confidence} below threshold ${minConfidence}`;
    return { allowed: false, reason: `Jev ${detail} (fail-closed)`, intent, entities };
  }
  return { allowed: true, intent, entities, confidence };
}

export function createJevSemanticFilter(options: Omit<System1AdapterOptions, 'engine'> = {}): SemanticFilterFn {
  const env = options.env ?? process.env;
  const endpoint = validateEndpoint('Jev', options.jevUrl ?? env.PIPELINE_JEV_URL, options.allowRemote === true);
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const defaultQuestion = options.defaultQuestion ?? options.typedQuestion ?? DEFAULT_JEV_QUESTION;
  const doFetch = options.fetchImpl ?? fetch;

  return async (ctx: SemanticFilterContext, signal: AbortSignal): Promise<SemanticFilterDecision> => {
    if (!endpoint.ok) return { allowed: false, reason: endpoint.reason };
    const response = await doFetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        state: ctx.state ?? {},
        question: ctx.question ?? defaultQuestion,
        event: {
          aggregateType: ctx.aggregateType,
          aggregateId: ctx.aggregateId,
          eventType: ctx.eventType,
          correlationId: ctx.correlationId,
          untrusted: ctx.untrusted,
          payload: ctx.payload,
          text: ctx.canonicalPayloadJson,
        },
      }),
    });
    if (!response.ok) return { allowed: false, reason: `Jev returned HTTP ${response.status} (fail-closed)` };
    try {
      const raw = await response.json();
      if (!raw || typeof raw !== 'object') return { allowed: false, reason: 'Jev returned non-object JSON (fail-closed)' };
      return evaluateJevResponse(raw as Record<string, unknown>, minConfidence);
    } catch {
      return { allowed: false, reason: 'Jev returned malformed JSON (fail-closed)' };
    }
  };
}

export interface LayaSemanticFilterDetail {
  [key: string]: unknown;
  mode: 'versioned' | 'legacy';
  schemaName: string;
  schemaVersion: string;
  requestId: string;
  taskId: string;
  traceId: string;
  authoritative: false;
  authorized: false;
  selectedDecision?: string | number;
  predictionSet?: Array<string | number>;
  probabilities?: Record<string, number>;
  confidence?: number;
  checkpointId?: string;
  validationStatus?: string;
  abstained?: boolean;
  ambiguous?: boolean;
  validationCode?: string;
  reason?: string;
}

export type LayaSemanticFilterDecision = SemanticFilterDecision & {
  traceId?: string;
  detail?: LayaSemanticFilterDetail;
};

const LAYA_PREBUS_SCHEMA = 'prebus_event_screening' as const;

interface LayaRequestMeta {
  requestId: string;
  taskId: string;
  traceId: string;
  schemaName: typeof LAYA_PREBUS_SCHEMA;
  schemaVersion: string;
}

function isVersionedLayaContract(parsed: Record<string, unknown>): boolean {
  return (
    'schemaName' in parsed ||
    'schemaVersion' in parsed ||
    'selectedDecision' in parsed ||
    'abstention' in parsed ||
    'predictionSet' in parsed ||
    'validationStatus' in parsed ||
    'authoritative' in parsed ||
    'authorized' in parsed
  );
}

function rejectLaya(
  meta: LayaRequestMeta,
  reason: string,
  extra: Partial<LayaSemanticFilterDetail> = {}
): LayaSemanticFilterDecision {
  return {
    allowed: false,
    reason: `${reason} [trace ${meta.traceId}; request ${meta.requestId}]`,
    traceId: meta.traceId,
    detail: {
      mode: 'versioned',
      schemaName: meta.schemaName,
      schemaVersion: meta.schemaVersion,
      requestId: meta.requestId,
      taskId: meta.taskId,
      traceId: meta.traceId,
      authoritative: false,
      authorized: false,
      reason,
      ...extra,
    },
  };
}

function acceptLaya(
  meta: LayaRequestMeta,
  intent: string,
  entities: string[] | undefined,
  confidence: number,
  detail: LayaSemanticFilterDetail
): LayaSemanticFilterDecision {
  return {
    allowed: true,
    intent,
    ...(entities ? { entities } : {}),
    confidence,
    traceId: meta.traceId,
    detail,
  };
}

function evaluateLegacyLayaResponse(
  parsed: Record<string, unknown>,
  meta: LayaRequestMeta,
  minConfidence: number
): LayaSemanticFilterDecision {
  const intent = typeof parsed.intent === 'string' ? parsed.intent : undefined;
  const entities = Array.isArray(parsed.entities) ? parsed.entities.map(String) : undefined;
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence) ? parsed.confidence : undefined;
  const legacyDetail: LayaSemanticFilterDetail = {
    mode: 'legacy',
    schemaName: meta.schemaName,
    schemaVersion: meta.schemaVersion,
    requestId: meta.requestId,
    taskId: meta.taskId,
    traceId: meta.traceId,
    authoritative: false,
    authorized: false,
    ...(intent ? { selectedDecision: intent } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
  if (parsed.allowed !== true) {
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason : 'Rejected by Laya classifier';
    return {
      allowed: false,
      reason: `${reason} [trace ${meta.traceId}; request ${meta.requestId}]`,
      intent,
      entities,
      traceId: meta.traceId,
      detail: { ...legacyDetail, reason },
    };
  }
  if (confidence !== undefined && confidence < minConfidence) {
    return {
      allowed: false,
      reason: `Laya confidence ${confidence} below threshold ${minConfidence} [trace ${meta.traceId}; request ${meta.requestId}]`,
      intent,
      entities,
      traceId: meta.traceId,
      detail: { ...legacyDetail, reason: 'below_confidence_threshold' },
    };
  }
  return {
    allowed: true,
    intent,
    entities,
    confidence,
    traceId: meta.traceId,
    detail: legacyDetail,
  };
}

function evaluateVersionedLayaResponse(
  parsed: Record<string, unknown>,
  meta: LayaRequestMeta,
  minConfidence: number
): LayaSemanticFilterDecision {
  const validated = validateDecisionResponse(meta.schemaName, parsed, {
    expectedRequestId: meta.requestId,
    expectedTaskId: meta.taskId,
  });
  if (!validated.ok) {
    return rejectLaya(meta, `Laya contract ${validated.code}: ${validated.error} (fail-closed)`, {
      validationCode: validated.code,
    });
  }
  const response = validated.response;
  const confidence = getDecisionConfidence(response);
  const checkpointId = `${response.checkpoint.modelId}@${response.checkpoint.revision}`;
  const common: Partial<LayaSemanticFilterDetail> = {
    selectedDecision: response.selectedDecision ?? undefined,
    predictionSet: response.predictionSet ?? undefined,
    probabilities: response.probabilities ?? undefined,
    ...(confidence !== undefined ? { confidence } : {}),
    checkpointId,
    validationStatus: response.validationStatus,
    authoritative: false,
    authorized: false,
  };
  if (response.traceId !== undefined && response.traceId !== meta.traceId) {
    return rejectLaya(meta, `Laya response traceId mismatch (expected ${meta.traceId}, got ${response.traceId})`, common);
  }
  const abstained = isAbstention(response);
  const ambiguous = isAmbiguous(response);
  if (abstained) {
    const detail = response.abstention.reason?.trim();
    return rejectLaya(meta, `Laya abstained: ${detail || 'no reason given'} (fail-closed)`, {
      ...common,
      abstained: true,
      ambiguous,
    });
  }
  if (ambiguous) {
    return rejectLaya(meta, 'Laya event screening is ambiguous (fail-closed)', {
      ...common,
      abstained: false,
      ambiguous: true,
    });
  }
  if (response.selectedDecision !== 'screen_pass') {
    return rejectLaya(meta, `Laya deferred event screening (selectedDecision=${String(response.selectedDecision)}) (fail-closed)`, {
      ...common,
      abstained: false,
      ambiguous: false,
    });
  }
  if (confidence === undefined) {
    return rejectLaya(meta, 'Laya contract response is missing confidence for the selected decision (fail-closed)', {
      ...common,
      abstained: false,
      ambiguous: false,
    });
  }
  if (confidence < minConfidence) {
    return rejectLaya(meta, `Laya confidence ${confidence} below threshold ${minConfidence} (fail-closed)`, {
      ...common,
      abstained: false,
      ambiguous: false,
    });
  }
  return acceptLaya(meta, 'laya_screened', response.predictionSet?.map(String), confidence, {
    mode: 'versioned',
    schemaName: meta.schemaName,
    schemaVersion: meta.schemaVersion,
    requestId: meta.requestId,
    taskId: meta.taskId,
    traceId: meta.traceId,
    authoritative: false,
    authorized: false,
    ...common,
    abstained: false,
    ambiguous: false,
  });
}

export function createLayaSemanticFilter(options: Omit<System1AdapterOptions, 'engine'> = {}): SemanticFilterFn {
  const env = options.env ?? process.env;
  const endpoint = validateEndpoint('Laya', options.layaUrl ?? env.PIPELINE_LAYA_URL, options.allowRemote === true);
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const doFetch = options.fetchImpl ?? fetch;
  const schema = DECISION_SCHEMAS[LAYA_PREBUS_SCHEMA];

  return async (ctx: SemanticFilterContext, signal: AbortSignal): Promise<LayaSemanticFilterDecision> => {
    const requestId = `req-${newOtlpTraceId()}`;
    const traceId = currentTraceId() ?? newOtlpTraceId();
    const meta: LayaRequestMeta = {
      requestId,
      taskId: ctx.aggregateId,
      traceId,
      schemaName: LAYA_PREBUS_SCHEMA,
      schemaVersion: schema.version,
    };
    if (!endpoint.ok) {
      return { allowed: false, reason: endpoint.reason, traceId, detail: { mode: 'versioned', ...meta, authoritative: false, authorized: false, reason: endpoint.reason } };
    }
    const requestBody = buildDecisionRequest({
      schemaName: LAYA_PREBUS_SCHEMA,
      requestId,
      taskId: ctx.aggregateId,
      traceId,
      correlationId: ctx.correlationId,
      text: ctx.canonicalPayloadJson.trim() || ctx.eventType,
      payload: {
        aggregateType: ctx.aggregateType,
        aggregateId: ctx.aggregateId,
        eventType: ctx.eventType,
        correlationId: ctx.correlationId,
        untrusted: ctx.untrusted,
        payload: ctx.payload,
      },
      context: ctx.state ? { state: ctx.state } : undefined,
    });
    const response = await doFetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-laya-trace-id': traceId },
      signal,
      body: JSON.stringify(requestBody),
    });
    if (!response.ok) {
      const detail: Partial<LayaSemanticFilterDetail> = {};
      try {
        const errBody = (await response.json()) as Record<string, unknown>;
        const err = errBody?.error;
        if (typeof err === 'string') detail.reason = err;
        else if (err && typeof err === 'object' && typeof (err as Record<string, unknown>).code === 'string') {
          detail.validationCode = String((err as Record<string, unknown>).code);
        }
      } catch {
        // Non-JSON error body: reason stays HTTP status only.
      }
      return rejectLaya(meta, `Laya returned HTTP ${response.status} (fail-closed)`, detail);
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = await response.json();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return rejectLaya(meta, 'Laya returned non-object JSON (fail-closed)');
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      return rejectLaya(meta, 'Laya returned malformed JSON (fail-closed)');
    }

    if (isVersionedLayaContract(parsed)) {
      return evaluateVersionedLayaResponse(parsed, meta, minConfidence);
    }
    if (typeof parsed.allowed === 'boolean') {
      return evaluateLegacyLayaResponse(parsed, meta, minConfidence);
    }
    return rejectLaya(meta, 'Laya returned neither a versioned contract response nor a legacy decision (fail-closed)');
  };
}

interface GlinerEntity {
  text?: unknown;
  label?: unknown;
  score?: unknown;
}

export function createGlinerSemanticFilter(options: Omit<System1AdapterOptions, 'engine'> = {}): SemanticFilterFn {
  const env = options.env ?? process.env;
  const endpoint = validateEndpoint('GLiNER', options.glinerUrl ?? env.PIPELINE_GLINER_URL, options.allowRemote === true);
  const labels = options.entityLabels ?? DEFAULT_GLINER_LABELS;
  const blocked = new Set((options.blockedEntityLabels ?? DEFAULT_BLOCKED_GLINER_LABELS).map((l) => l.toLowerCase()));
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const doFetch = options.fetchImpl ?? fetch;

  return async (ctx: SemanticFilterContext, signal: AbortSignal): Promise<SemanticFilterDecision> => {
    if (!endpoint.ok) return { allowed: false, reason: endpoint.reason };
    const response = await doFetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({ text: ctx.canonicalPayloadJson, labels: [...labels], threshold: minConfidence }),
    });
    if (!response.ok) return { allowed: false, reason: `GLiNER returned HTTP ${response.status} (fail-closed)` };

    let rawEntities: GlinerEntity[];
    try {
      const raw = (await response.json()) as { entities?: unknown };
      if (!raw || !Array.isArray(raw.entities)) {
        return { allowed: false, reason: 'GLiNER response missing entities array (fail-closed)' };
      }
      rawEntities = raw.entities as GlinerEntity[];
    } catch {
      return { allowed: false, reason: 'GLiNER returned malformed JSON (fail-closed)' };
    }

    const matched: string[] = [];
    for (const item of rawEntities) {
      const label = typeof item?.label === 'string' ? item.label.trim() : '';
      const text = typeof item?.text === 'string' ? item.text.trim() : '';
      const score = typeof item?.score === 'number' && Number.isFinite(item.score) ? item.score : 1;
      if (!label || score < minConfidence) continue;
      if (blocked.has(label.toLowerCase())) {
        return {
          allowed: false,
          reason: `GLiNER flagged blocked entity label "${label}" (fail-closed)`,
          intent: 'ner_blocked',
          entities: [label],
        };
      }
      matched.push(text ? `${label}:${text}` : label);
    }

    return { allowed: true, intent: 'ner_screened', entities: matched };
  };
}

export function createSystem1SemanticFilter(options: System1AdapterOptions = {}): SemanticFilterFn | undefined {
  const env = options.env ?? process.env;
  const rawEngine = (options.engine ?? env.PIPELINE_SYSTEM1_PREBUS_ENGINE ?? 'off').trim().toLowerCase();
  if (!rawEngine || rawEngine === 'off') return undefined;
  if (rawEngine === 'rules') return createRulesSemanticFilter();
  if (rawEngine === 'jev') return createJevSemanticFilter(options);
  if (rawEngine === 'laya') return createLayaSemanticFilter(options);
  if (rawEngine === 'gliner') return createGlinerSemanticFilter(options);
  return () => ({ allowed: false, reason: `Unknown System 1 pre-bus engine "${rawEngine}" (fail-closed)` });
}

export function createPreBusFilterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Omit<System1AdapterOptions, 'env'> = {}
): PreBusFilter {
  const semanticFilter = createSystem1SemanticFilter({ ...overrides, env });
  const timeoutMs = resolveTimeoutMs(overrides.timeoutMs, env);
  return new PreBusFilter({
    timeoutMs,
    semanticFilter,
    stateProvider: overrides.stateProvider,
    typedQuestion: overrides.typedQuestion ?? overrides.defaultQuestion,
  });
}

export function describeSystem1PreBusConfig(env: NodeJS.ProcessEnv = process.env): {
  engine: string;
  localOnly: true;
  endpointConfigured: boolean;
  timeoutMs: number;
} {
  const engine = (env.PIPELINE_SYSTEM1_PREBUS_ENGINE ?? 'off').trim().toLowerCase() || 'off';
  const endpointConfigured =
    engine === 'jev'
      ? Boolean(env.PIPELINE_JEV_URL?.trim())
      : engine === 'laya'
        ? Boolean(env.PIPELINE_LAYA_URL?.trim())
        : engine === 'gliner'
          ? Boolean(env.PIPELINE_GLINER_URL?.trim())
          : engine === 'rules';
  return {
    engine,
    localOnly: true,
    endpointConfigured,
    timeoutMs: resolveTimeoutMs(undefined, env),
  };
}
