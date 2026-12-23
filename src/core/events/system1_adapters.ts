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

export type System1PreBusEngine = 'off' | 'rules' | 'laya' | 'gliner';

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

export function createLayaSemanticFilter(options: Omit<System1AdapterOptions, 'engine'> = {}): SemanticFilterFn {
  const env = options.env ?? process.env;
  const endpoint = validateEndpoint('Laya', options.layaUrl ?? env.PIPELINE_LAYA_URL, options.allowRemote === true);
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const doFetch = options.fetchImpl ?? fetch;

  return async (ctx: SemanticFilterContext, signal: AbortSignal): Promise<SemanticFilterDecision> => {
    if (!endpoint.ok) return { allowed: false, reason: endpoint.reason };
    const response = await doFetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        aggregateType: ctx.aggregateType,
        aggregateId: ctx.aggregateId,
        eventType: ctx.eventType,
        correlationId: ctx.correlationId,
        untrusted: ctx.untrusted,
        payload: ctx.payload,
        text: ctx.canonicalPayloadJson,
      }),
    });
    if (!response.ok) return { allowed: false, reason: `Laya returned HTTP ${response.status} (fail-closed)` };

    let parsed: Record<string, unknown>;
    try {
      const raw = await response.json();
      if (!raw || typeof raw !== 'object') return { allowed: false, reason: 'Laya returned non-object JSON (fail-closed)' };
      parsed = raw as Record<string, unknown>;
    } catch {
      return { allowed: false, reason: 'Laya returned malformed JSON (fail-closed)' };
    }

    const intent = typeof parsed.intent === 'string' ? parsed.intent : undefined;
    const entities = Array.isArray(parsed.entities) ? parsed.entities.map(String) : undefined;
    const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence) ? parsed.confidence : undefined;
    if (parsed.allowed !== true) {
      const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason : 'Rejected by Laya classifier';
      return { allowed: false, reason, intent, entities };
    }
    if (confidence !== undefined && confidence < minConfidence) {
      return { allowed: false, reason: `Laya confidence ${confidence} below threshold ${minConfidence}`, intent, entities };
    }
    return { allowed: true, intent, entities, confidence };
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
  return new PreBusFilter({ timeoutMs, semanticFilter });
}

export function describeSystem1PreBusConfig(env: NodeJS.ProcessEnv = process.env): {
  engine: string;
  localOnly: true;
  endpointConfigured: boolean;
  timeoutMs: number;
} {
  const engine = (env.PIPELINE_SYSTEM1_PREBUS_ENGINE ?? 'off').trim().toLowerCase() || 'off';
  const endpointConfigured =
    engine === 'laya'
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
