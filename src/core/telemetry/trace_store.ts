/**
 * Visual run trace waterfall collector and OpenTelemetry (OTLP/HTTP JSON) exporter.
 * Captures stage, agent, tool, routing, and approval spans from `ServerEvent` streams
 * alongside detailed model/SLM cost breakdowns.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DetailedCostBreakdown } from '../config/model_pricing.js';
import type { ServerEvent } from '../execution/types.js';
import { getDbDir, openDatabase } from '../utils/sqlite_file.js';
import { redactCwe532Secrets } from './log_sanitizer.js';

export type TraceSpanKind = 'run' | 'stage' | 'agent' | 'tool' | 'routing' | 'approval' | 'queue' | 'voice';

export interface TraceSpan {
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: TraceSpanKind;
  startMs: number;
  endMs?: number;
  durationMs?: number;
  /** Time spent waiting for a lane/slot before compute began (ms). */
  queueWaitMs?: number;
  /** Time spent actively computing (ms). Defaults to durationMs - queueWaitMs when known. */
  computeMs?: number;
  status: 'running' | 'completed' | 'failed';
  attributes?: Record<string, string | number | boolean>;
}

const traceIdStore = new AsyncLocalStorage<string>();

/** Runs `fn` with an active unified `traceId` available to downstream telemetry, lane, and model hooks. */
export const runWithTraceId = <T>(traceId: string, fn: () => T): T => traceIdStore.run(traceId, fn);

/** Returns the active unified `traceId` from async context, if any. */
export const currentTraceId = (): string | undefined => traceIdStore.getStore();

/** Generates a 32-hex OTLP-compatible trace ID. */
export const newOtlpTraceId = (): string => randomBytes(16).toString('hex');

export interface RunTrace {
  traceId: string;
  initiativeId: string;
  profile: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  spans: TraceSpan[];
  cost?: DetailedCostBreakdown;
}

export interface SavingsSummary {
  runsTracked: number;
  totalActualUsd: number;
  totalHypotheticalAllFrontierUsd: number;
  totalSlmSavingsUsd: number;
  totalCachedSavingsUsd: number;
  totalLocalTokens: number;
  totalFrontierTokens: number;
}

export interface OtlpTracePayload {
  resourceSpans: Array<{
    resource: {
      attributes: Array<{
        key: string;
        value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
      }>;
    };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: Array<{
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        name: string;
        kind: number;
        startTimeUnixNano: string;
        endTimeUnixNano: string;
        status: { code: number; message?: string };
        attributes: Array<{
          key: string;
          value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
        }>;
      }>;
    }>;
  }>;
}

const MAX_TRACES = 100;
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const ns = (ms: number) => `${Math.max(0, Math.round(ms))}000000`;

function toOtlpAttr(key: string, value: string | number | boolean) {
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { key, value: { intValue: String(value) } } : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: redactCwe532Secrets(value) } };
}

/** Converts a `RunTrace` into standard OTLP/HTTP JSON (`resourceSpans`). */
export function toOtlpPayload(trace: RunTrace, serviceName = 'agent_pipline'): OtlpTracePayload {
  const traceIncomplete = trace.finishedAt === undefined;
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'agent_pipline.profile', value: { stringValue: trace.profile } },
            { key: 'agent_pipline.initiative_id', value: { stringValue: trace.initiativeId } },
            ...(traceIncomplete ? [toOtlpAttr('agent_pipline.trace_incomplete', true)] : []),
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'agent_pipline.telemetry', version: '1.0.0' },
            spans: trace.spans.map((span) => {
              const spanEnded = span.endMs !== undefined;
              const endTimeUnixNano = spanEnded
                ? ns(span.endMs!)
                : trace.finishedAt !== undefined
                  ? ns(trace.finishedAt)
                  : '0';
              return {
                traceId: trace.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId && { parentSpanId: span.parentSpanId }),
                name: span.name,
                kind: 1,
                startTimeUnixNano: ns(span.startMs),
                endTimeUnixNano,
                status: { code: span.status === 'failed' ? 2 : 1 },
                attributes: [
                  toOtlpAttr('span.kind', span.kind),
                  toOtlpAttr('agent_pipline.span_status', span.status),
                  toOtlpAttr('agent_pipline.span_ended', spanEnded),
                  ...(!spanEnded ? [toOtlpAttr('agent_pipline.span_incomplete', true)] : []),
                  ...(span.queueWaitMs !== undefined ? [toOtlpAttr('queue_wait_ms', span.queueWaitMs)] : []),
                  ...(span.computeMs !== undefined ? [toOtlpAttr('compute_ms', span.computeMs)] : []),
                  ...Object.entries(span.attributes ?? {}).map(([k, v]) => toOtlpAttr(k, v)),
                ],
              };
            }),
          },
        ],
      },
    ],
  };
}

/** Sends a `RunTrace` as OTLP/HTTP JSON to `PIPELINE_OTLP_ENDPOINT` (best-effort, 5s timeout, never throws). */
export async function exportOtlpTrace(
  trace: RunTrace,
  opts: { endpoint?: string; headers?: Record<string, string>; fetch?: typeof fetch } = {}
): Promise<boolean> {
  const endpoint = opts.endpoint ?? process.env.PIPELINE_OTLP_ENDPOINT?.trim();
  if (!endpoint) return false;
  try {
    const doFetch = opts.fetch ?? fetch;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
      body: JSON.stringify(toOtlpPayload(trace)),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export class RunTraceCollector {
  private readonly traces = new Map<string, RunTrace>();
  private readonly byTraceId = new Map<string, string>();
  private readonly order: string[] = [];
  private db: Database.Database | null = null;

  constructor(private readonly clock: () => number = Date.now) {}

  /**
   * Enables best-effort SQLite persistence (`run_traces` table inside `audit.db` by default)
   * so completed/failed traces survive server restarts and Colab reconnects.
   */
  enablePersistence(dbPath = `${getDbDir()}/audit.db`): void {
    if (this.db) return;
    try {
      const conn = openDatabase(dbPath);
      conn.exec(`
        CREATE TABLE IF NOT EXISTS run_traces (
          initiative_id TEXT PRIMARY KEY,
          trace_id TEXT NOT NULL,
          profile TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          duration_ms INTEGER,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS run_traces_by_trace_id ON run_traces (trace_id);
        CREATE INDEX IF NOT EXISTS run_traces_by_started ON run_traces (started_at DESC);
      `);
      this.db = conn;
      const rows = conn
        .prepare('SELECT payload_json FROM run_traces ORDER BY started_at DESC LIMIT ?')
        .all(MAX_TRACES) as Array<{ payload_json: string }>;
      for (const row of rows.reverse()) {
        try {
          const trace = JSON.parse(row.payload_json) as RunTrace;
          if (!trace?.initiativeId || !trace?.traceId) continue;
          if (!this.traces.has(trace.initiativeId)) {
            this.traces.set(trace.initiativeId, trace);
            this.byTraceId.set(trace.traceId, trace.initiativeId);
            this.order.push(trace.initiativeId);
          }
        } catch {
          // Skip corrupt rows
        }
      }
    } catch {
      this.db = null;
    }
  }

  closePersistence(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // Ignore close errors
    } finally {
      this.db = null;
    }
  }

  private persistTrace(trace: RunTrace): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT INTO run_traces (initiative_id, trace_id, profile, status, started_at, finished_at, duration_ms, payload_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(initiative_id) DO UPDATE SET
             trace_id = excluded.trace_id,
             profile = excluded.profile,
             status = excluded.status,
             started_at = excluded.started_at,
             finished_at = excluded.finished_at,
             duration_ms = excluded.duration_ms,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`
        )
        .run(
          trace.initiativeId,
          trace.traceId,
          trace.profile,
          trace.status,
          trace.startedAt,
          trace.finishedAt ?? null,
          trace.durationMs ?? null,
          JSON.stringify(trace),
          this.clock()
        );
      // Keep the table bounded to the newest MAX_TRACES * 5 rows
      this.db
        .prepare(
          `DELETE FROM run_traces WHERE initiative_id NOT IN (
             SELECT initiative_id FROM run_traces ORDER BY started_at DESC LIMIT ?
           )`
        )
        .run(MAX_TRACES * 5);
    } catch {
      // Best-effort persistence: never break execution paths
    }
  }

  startTrace(initiativeId: string, profile: string, existingTraceId?: string): string {
    const now = this.clock();
    const traceId = existingTraceId && /^[0-9a-f]{32}$/i.test(existingTraceId) ? existingTraceId.toLowerCase() : hex(16);
    const rootSpan: TraceSpan = {
      spanId: hex(8),
      name: `run:${initiativeId}`,
      kind: 'run',
      startMs: now,
      status: 'running',
      attributes: { profile, initiativeId },
    };
    const trace: RunTrace = {
      traceId,
      initiativeId,
      profile,
      status: 'running',
      startedAt: now,
      spans: [rootSpan],
    };
    this.traces.set(initiativeId, trace);
    this.byTraceId.set(traceId, initiativeId);
    this.order.push(initiativeId);
    while (this.order.length > MAX_TRACES) {
      const oldest = this.order.shift()!;
      if (oldest !== initiativeId) {
        const oldTrace = this.traces.get(oldest);
        if (oldTrace) this.byTraceId.delete(oldTrace.traceId);
        this.traces.delete(oldest);
      }
    }
    return traceId;
  }

  /** Appends an explicit span to a trace identified by either `initiativeId` or unified `traceId`. */
  recordSpan(
    key: string | undefined,
    span: Omit<TraceSpan, 'spanId'> & { spanId?: string }
  ): TraceSpan | undefined {
    if (!key) return undefined;
    const trace = this.getTrace(key);
    if (!trace) return undefined;
    const rootId = trace.spans[0]?.spanId;
    const created: TraceSpan = {
      ...span,
      spanId: span.spanId ?? hex(8),
      parentSpanId: span.parentSpanId ?? rootId,
    };
    trace.spans.push(created);
    return created;
  }

  /** Records prompt-cache read tokens onto the currently running agent span so RunScorecard aligns with [PromptCache]. */
  recordPromptCacheRead(initiativeId: string | undefined, cacheReadTokens: number): void {
    if (!initiativeId || !Number.isFinite(cacheReadTokens) || cacheReadTokens <= 0) return;
    const trace = this.traces.get(initiativeId);
    if (!trace) return;
    const open = [...trace.spans].reverse().find((s) => s.kind === 'agent' && s.status === 'running');
    if (!open) return;
    const prev = Number(open.attributes?.cacheReadTokens ?? 0);
    open.attributes = {
      ...(open.attributes ?? {}),
      promptCacheHit: true,
      cacheReadTokens: prev + cacheReadTokens,
    };
  }

  recordServerEvent(initiativeId: string, event: ServerEvent): void {
    const trace = this.traces.get(initiativeId);
    if (!trace) return;
    const now = this.clock();
    const rootId = trace.spans[0]?.spanId;

    if (event.type === 'node') {
      if (event.status === 'started') {
        trace.spans.push({
          spanId: hex(8),
          parentSpanId: rootId,
          name: event.name,
          kind: event.kind === 'agent' ? 'agent' : 'stage',
          startMs: now,
          status: 'running',
        });
      } else {
        const open = [...trace.spans].reverse().find((s) => s.name === event.name && s.status === 'running');
        if (open) {
          open.endMs = now;
          open.durationMs = Math.max(0, now - open.startMs);
          open.status = event.status === 'failed' ? 'failed' : 'completed';
          if (event.cached) open.attributes = { ...(open.attributes ?? {}), cached: true };
        }
      }
      return;
    }

    if (event.type === 'tool') {
      const parentAgent = [...trace.spans].reverse().find((s) => s.kind === 'agent' && s.name === event.agent && s.status === 'running');
      const rawArgs = (event as { args?: unknown }).args;
      const argsHash = rawArgs !== undefined ? JSON.stringify(rawArgs).slice(0, 160) : undefined;
      trace.spans.push({
        spanId: hex(8),
        parentSpanId: parentAgent?.spanId ?? rootId,
        name: `tool:${event.tool}`,
        kind: 'tool',
        startMs: now,
        status: 'running',
        attributes: { agent: event.agent, tool: event.tool, ...(argsHash ? { argsHash } : {}) },
      });
      return;
    }

    if (event.type === 'tool_result') {
      const open = [...trace.spans].reverse().find((s) => s.kind === 'tool' && s.attributes?.tool === event.tool && s.status === 'running');
      if (open) {
        open.endMs = now;
        open.durationMs = event.ms >= 0 ? event.ms : Math.max(0, now - open.startMs);
        open.status = event.ok ? 'completed' : 'failed';
        open.attributes = { ...(open.attributes ?? {}), ok: event.ok };
      }
      return;
    }

    if (event.type === 'log' && (event.component === 'ModelRouter' || event.component === 'IntentRouter' || event.component === 'Approval_Gate')) {
      trace.spans.push({
        spanId: hex(8),
        parentSpanId: rootId,
        name: `${event.component}`,
        kind: event.component === 'Approval_Gate' ? 'approval' : 'routing',
        startMs: now,
        endMs: now,
        durationMs: 0,
        status: 'completed',
        attributes: { message: event.message.slice(0, 240) },
      });
    }
  }

  finishTrace(initiativeId: string, status: string, cost?: DetailedCostBreakdown): RunTrace | undefined {
    const trace = this.traces.get(initiativeId);
    if (!trace) return undefined;
    const now = this.clock();
    trace.status = status;
    trace.finishedAt = now;
    trace.durationMs = Math.max(0, now - trace.startedAt);
    if (cost) trace.cost = cost;

    const failed = /FAILED|REJECTED|ERROR/i.test(status);
    for (const span of trace.spans) {
      if (span.status === 'running') {
        span.endMs = now;
        span.durationMs = Math.max(0, now - span.startMs);
        span.status = span.kind === 'run' && failed ? 'failed' : 'completed';
      }
    }

    this.persistTrace(trace);
    if (process.env.PIPELINE_OTLP_ENDPOINT?.trim()) {
      void exportOtlpTrace(trace);
    }
    return trace;
  }

  getTrace(initiativeIdOrTraceId: string): RunTrace | undefined {
    const direct = this.traces.get(initiativeIdOrTraceId);
    if (direct) return direct;
    const mapped = this.byTraceId.get(initiativeIdOrTraceId);
    if (mapped) return this.traces.get(mapped);
    if (this.db) {
      try {
        const row = this.db
          .prepare('SELECT payload_json FROM run_traces WHERE initiative_id = ? OR trace_id = ? LIMIT 1')
          .get(initiativeIdOrTraceId, initiativeIdOrTraceId) as { payload_json: string } | undefined;
        if (row) {
          const parsed = JSON.parse(row.payload_json) as RunTrace;
          if (parsed?.initiativeId && parsed?.traceId) {
            this.traces.set(parsed.initiativeId, parsed);
            this.byTraceId.set(parsed.traceId, parsed.initiativeId);
            return parsed;
          }
        }
      } catch {
        // Ignore read errors
      }
    }
    return undefined;
  }

  listTraces(limit = 30): RunTrace[] {
    return [...this.order]
      .reverse()
      .slice(0, Math.max(1, limit))
      .map((id) => this.traces.get(id))
      .filter((t): t is RunTrace => Boolean(t));
  }

  savingsSummary(): SavingsSummary {
    let runsTracked = 0;
    let totalActualUsd = 0;
    let totalHypotheticalAllFrontierUsd = 0;
    let totalSlmSavingsUsd = 0;
    let totalCachedSavingsUsd = 0;
    let totalLocalTokens = 0;
    let totalFrontierTokens = 0;

    for (const trace of this.traces.values()) {
      if (!trace.cost) continue;
      runsTracked++;
      totalActualUsd += trace.cost.actualUsd;
      totalHypotheticalAllFrontierUsd += trace.cost.hypotheticalAllFrontierUsd;
      totalSlmSavingsUsd += trace.cost.slmSavingsUsd;
      totalCachedSavingsUsd += trace.cost.cachedSavingsUsd;
      totalLocalTokens += trace.cost.localTokens;
      totalFrontierTokens += trace.cost.frontierTokens;
    }

    return {
      runsTracked,
      totalActualUsd,
      totalHypotheticalAllFrontierUsd,
      totalSlmSavingsUsd,
      totalCachedSavingsUsd,
      totalLocalTokens,
      totalFrontierTokens,
    };
  }
}

export type TraceFailureSignature =
  | 'ok'
  | 'scheduler_stall'
  | 'prefix_cache_miss'
  | 'model_reload_or_vram_thrash'
  | 'unexplained_latency_gap'
  | 'incomplete_trace';

export interface TraceDiagnostic {
  signature: TraceFailureSignature;
  reason: string;
  laneWaitMs: number;
  maxTtftMs: number;
  unexplainedMs: number;
  promptFingerprintChanged: boolean;
}

/**
 * Computes unexplained wall-clock gap (`e2e - merged union of child spans`) so
 * overlapping parallel spans are not double-counted.
 */
export function computeUnexplainedGapMs(trace: RunTrace): number {
  const e2e = trace.durationMs ?? (trace.finishedAt !== undefined ? Math.max(0, trace.finishedAt - trace.startedAt) : 0);
  if (e2e <= 0) return 0;
  const intervals = trace.spans
    .filter((s) => s.kind !== 'run')
    .map((s) => {
      const start = s.startMs;
      const dur = s.durationMs ?? (s.endMs !== undefined ? Math.max(0, s.endMs - s.startMs) : 0);
      return [start, start + Math.max(0, dur)] as [number, number];
    })
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  if (intervals.length === 0) return Math.round(e2e);
  let covered = 0;
  let [curS, curE] = intervals[0]!;
  for (let i = 1; i < intervals.length; i++) {
    const [ns, ne] = intervals[i]!;
    if (ns <= curE) curE = Math.max(curE, ne);
    else {
      covered += curE - curS;
      curS = ns;
      curE = ne;
    }
  }
  covered += curE - curS;
  return Math.max(0, Math.round(e2e - covered));
}

/**
 * Classifies a trace into an actionable latency failure signature:
 * - High `lane.wait` (+ optional low `gpuUtilPct`) => `scheduler_stall`
 * - Low `lane.wait` + spiky TTFT + mismatched prompt fingerprint => `prefix_cache_miss`
 * - Low `lane.wait` + spiky TTFT + matching prompt fingerprint => `model_reload_or_vram_thrash`
 */
export function diagnoseTraceSignature(
  trace: RunTrace,
  opts: {
    previousPromptFingerprint?: string;
    gpuUtilPct?: number;
    laneWaitThresholdMs?: number;
    ttftSpikeThresholdMs?: number;
    unexplainedGapThresholdMs?: number;
    staleRunningThresholdMs?: number;
    now?: number;
  } = {}
): TraceDiagnostic {
  const laneWaitThresholdMs = opts.laneWaitThresholdMs ?? 500;
  const ttftSpikeThresholdMs = opts.ttftSpikeThresholdMs ?? 2500;
  const unexplainedGapThresholdMs = opts.unexplainedGapThresholdMs ?? 2000;
  const staleRunningThresholdMs = opts.staleRunningThresholdMs ?? 30_000;
  const now = opts.now ?? Date.now();

  const queueSpans = trace.spans.filter((s) => s.kind === 'queue');
  const laneWaitMs = queueSpans.reduce((sum, s) => sum + (s.queueWaitMs ?? s.durationMs ?? 0), 0);

  const llmSpans = trace.spans.filter(
    (s) => s.kind === 'agent' && (s.name.includes(':ttft') || s.name === 'llm.call' || typeof s.attributes?.ttftMs === 'number')
  );
  const maxTtftMs = llmSpans.reduce((max, s) => {
    const ttft = typeof s.attributes?.ttftMs === 'number' ? s.attributes.ttftMs : (s.computeMs ?? s.durationMs ?? 0);
    return Math.max(max, ttft);
  }, 0);

  const fingerprints = llmSpans
    .map((s) => (typeof s.attributes?.promptFingerprint === 'string' ? s.attributes.promptFingerprint : undefined))
    .filter((f): f is string => Boolean(f));
  const lastFp = fingerprints.at(-1);
  const promptFingerprintChanged = Boolean(
    (fingerprints.length >= 2 && new Set(fingerprints).size > 1) ||
      (opts.previousPromptFingerprint && lastFp && opts.previousPromptFingerprint !== lastFp)
  );

  const unexplainedMs = computeUnexplainedGapMs(trace);

  if (laneWaitMs >= laneWaitThresholdMs && (opts.gpuUtilPct === undefined || opts.gpuUtilPct < 80)) {
    return {
      signature: 'scheduler_stall',
      reason: `High lane wait (${laneWaitMs}ms)${opts.gpuUtilPct !== undefined ? ` with GPU util ${opts.gpuUtilPct}%` : ''}: scheduler/serialization stall.`,
      laneWaitMs,
      maxTtftMs,
      unexplainedMs,
      promptFingerprintChanged,
    };
  }

  if (laneWaitMs < laneWaitThresholdMs && maxTtftMs >= ttftSpikeThresholdMs) {
    if (promptFingerprintChanged) {
      return {
        signature: 'prefix_cache_miss',
        reason: `Low lane wait (${laneWaitMs}ms), spiky TTFT (${maxTtftMs}ms), and mismatched prompt fingerprint: prefix/KV cache miss.`,
        laneWaitMs,
        maxTtftMs,
        unexplainedMs,
        promptFingerprintChanged,
      };
    }
    return {
      signature: 'model_reload_or_vram_thrash',
      reason: `Low lane wait (${laneWaitMs}ms), spiky TTFT (${maxTtftMs}ms), and matching prompt fingerprint: model reload or VRAM thrash.`,
      laneWaitMs,
      maxTtftMs,
      unexplainedMs,
      promptFingerprintChanged,
    };
  }

  if (trace.status === 'running' && trace.finishedAt === undefined && now - trace.startedAt >= staleRunningThresholdMs) {
    return {
      signature: 'incomplete_trace',
      reason: `Trace still marked 'running' after ${Math.round((now - trace.startedAt) / 1000)}s with no finishedAt (possible missing finally span close).`,
      laneWaitMs,
      maxTtftMs,
      unexplainedMs,
      promptFingerprintChanged,
    };
  }

  if (unexplainedMs >= unexplainedGapThresholdMs) {
    return {
      signature: 'unexplained_latency_gap',
      reason: `Unexplained wall-clock gap of ${unexplainedMs}ms (exceeds ${unexplainedGapThresholdMs}ms threshold); missing span coverage between recorded stages.`,
      laneWaitMs,
      maxTtftMs,
      unexplainedMs,
      promptFingerprintChanged,
    };
  }

  return {
    signature: 'ok',
    reason: `Within budget (lane wait ${laneWaitMs}ms, max TTFT ${maxTtftMs}ms, gap ${unexplainedMs}ms).`,
    laneWaitMs,
    maxTtftMs,
    unexplainedMs,
    promptFingerprintChanged,
  };
}

export const runTraceCollector = new RunTraceCollector();
