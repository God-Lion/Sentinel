/**
 * Real-time event streaming pipeline (Server-Sent Events, an in-process pub/sub bus) and the audit trail. The bus is a
 * stand-in for Redis Pub/Sub; the audit trail is real once `auditQueue.attach` is given a store.
 */

import {
  NodeTransitionEvent,
  GenerativeTokenStreamEvent,
  CriticDefectFlaggingEvent,
  AuditLogArchivalJob,
} from '../types/telemetry.js';
import { sanitizeLogValue } from './log_sanitizer.js';
import type { AuditRow, AuditStore } from './audit_store.js';

export interface VoiceLatencyMetricsEvent {
  traceId?: string;
  responseId: string;
  t0_vad_speech_end_ms: number;
  t1_stt_transcription_ms: number;
  t2_intent_classification_ms?: number;
  t3_first_token_ms?: number;
  t4_first_chunk_ms?: number;
  t5_first_tts_audio_ms?: number;
  t6_ttfa_ms?: number;
  stt_ms?: number;
  intent_ms?: number;
  lane_wait_ms?: number;
  lane?: string;
  ttft_ms?: number;
  buffering_delta_ms?: number;
  cpu_load?: number;
}

export type PipelineEvent =
  | { type: 'STAGE_TRANSITION'; data: NodeTransitionEvent }
  | { type: 'TOKEN_STREAM'; data: GenerativeTokenStreamEvent }
  | { type: 'CRITIC_DEFECT'; data: CriticDefectFlaggingEvent }
  | { type: 'VOICE_LATENCY_METRICS'; data: VoiceLatencyMetricsEvent };

/** In-memory Redis Pub/Sub mock bus */
export class RedisPubSubMock {
  private subscribers: Map<string, Array<(channel: string, payload: unknown) => void>> = new Map();

  subscribe(channel: string, handler: (channel: string, payload: unknown) => void): () => void {
    if (!this.subscribers.has(channel)) {
      this.subscribers.set(channel, []);
    }
    this.subscribers.get(channel)!.push(handler);
    return () => {
      const list = this.subscribers.get(channel) ?? [];
      const idx = list.indexOf(handler);
      if (idx !== -1) list.splice(idx, 1);
    };
  }

  publish(channel: string, payload: unknown): void {
    const handlers = this.subscribers.get(channel) ?? [];
    for (const h of handlers) {
      h(channel, sanitizeLogValue(payload));
    }
  }
}

/**
 * Where audit records go: a window of the newest ones in the process (the tests and the live view read it) and, once the server
 * has attached one, the durable `AuditStore`. The window is bounded: it used to be an array that grew for as long as the process ran.
 */
export const AUDIT_WINDOW = 5000;

export class AuditQueue {
  public jobs: AuditLogArchivalJob[] = [];
  private store?: AuditStore;
  private shadowWriter?: { mirrorAuditRow(row: AuditRow): unknown };
  private storeFailed = false;

  /** Records from now on are also written to `store` (a record already in the window is not back-filled). */
  attach(store: AuditStore | undefined): void {
    this.store = store;
    this.storeFailed = false;
  }

  /** Optionally mirrors committed audit rows into a shadow Event Sourcing writer (non-blocking, fail-safe). */
  attachShadowWriter(writer: { mirrorAuditRow(row: AuditRow): unknown } | undefined): void {
    this.shadowWriter = writer;
  }

  get durable(): boolean {
    return this.store !== undefined;
  }

  async add(name: string, job: AuditLogArchivalJob): Promise<{ id: string; name: string }> {
    const sanitizedJob = sanitizeLogValue(job) as AuditLogArchivalJob;
    this.jobs.push(sanitizedJob);
    if (this.jobs.length > AUDIT_WINDOW) this.jobs.splice(0, this.jobs.length - AUDIT_WINDOW);
    let id = `job-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    if (this.store) {
      try {
        const row = this.store.append(sanitizedJob);
        id = `audit-${row.id}`;
        if (this.shadowWriter) {
          Promise.resolve(this.shadowWriter.mirrorAuditRow(row)).catch(() => {});
        }
      } catch (err) {
        // A broken audit file must not stop the work, but it must not be silent either: say so once, until it recovers
        if (!this.storeFailed) console.error('[Audit] could not write the audit trail to disk:', (err as Error)?.message ?? err);
        this.storeFailed = true;
      }
    }
    return { id, name };
  }
}

/** @deprecated the name from when this was a simulator; it now writes to disk once a store is attached. */
export const AuditQueueMock = AuditQueue;

/** Central Telemetry Manager */
export class TelemetryEventPipeline {
  public readonly redis = new RedisPubSubMock();
  public readonly auditQueue = new AuditQueue();

  /** Emits an SSE-formatted string chunk */
  formatSse(event: string, data: unknown): string {
    const cleanData = JSON.stringify(sanitizeLogValue(data));
    return `event: ${event}\ndata: ${cleanData}\n\n`;
  }

  emitStageTransition(data: NodeTransitionEvent): void {
    this.redis.publish('agent_pipeline_events', { type: 'STAGE_TRANSITION', data });
  }

  emitTokenStream(data: GenerativeTokenStreamEvent): void {
    this.redis.publish('agent_pipeline_events', { type: 'TOKEN_STREAM', data });
  }

  emitCriticDefect(data: CriticDefectFlaggingEvent): void {
    this.redis.publish('agent_pipeline_events', { type: 'CRITIC_DEFECT', data });
  }

  emitVoiceLatencyMetrics(data: VoiceLatencyMetricsEvent): void {
    this.redis.publish('agent_pipeline_events', { type: 'VOICE_LATENCY_METRICS', data });
  }

  async archiveAuditRecord(job: AuditLogArchivalJob): Promise<void> {
    await this.auditQueue.add('archive_soc2_audit_trace', job);
  }

  async recordEvent(event: {
    runId: string;
    tenantId: string;
    eventType: string;
    payload: unknown;
  }): Promise<void> {
    await this.archiveAuditRecord({
      runId: event.runId,
      tenantId: event.tenantId,
      workflowName: event.eventType,
      taskTree: (event.payload as Record<string, unknown>) ?? {},
      tokenCount: 0,
      durationMs: 0,
      actorId: 'system:telemetry',
      timestamp: new Date().toISOString(),
    });
  }
}

export const telemetryPipeline = new TelemetryEventPipeline();
