/**
 * Prometheus metrics collection for mnemory-ts.
 */

import { Registry, Gauge, Counter, Histogram } from 'prom-client';
import type { Config } from './config.js';
import type { SessionStore } from './storage/session.js';
import type { VectorStore } from './storage/vector.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export class MetricsCollector {
  private registry: Registry;
  private vectorStore?: VectorStore;
  private sessionStore?: SessionStore;
  private config: Config;

  private infoGauge: Gauge<string>;
  private activeSessionsGauge: Gauge<string>;
  private memoriesTotalGauge: Gauge<string>;
  private operationsCounter: Counter<string>;
  private consolidationCounter: Counter<string>;
  private fsckIssuesCounter: Counter<string>;
  private durationHistogram: Histogram<string>;

  private lastScrape = 0;
  private cacheTtl: number;

  constructor(
    config: Config,
    vectorStore?: VectorStore,
    sessionStore?: SessionStore
  ) {
    this.config = config;
    this.vectorStore = vectorStore;
    this.sessionStore = sessionStore;
    this.cacheTtl = config.server.metrics_cache_ttl * 1000;

    this.registry = new Registry();

    // 1. Server info metadata
    this.infoGauge = new Gauge({
      name: 'mnemory_info',
      help: 'mnemory server metadata (always 1)',
      labelNames: ['version', 'vector_backend', 'artifact_backend'],
      registers: [this.registry],
    });

    this.infoGauge.set(
      {
        version: '1.15.2',
        vector_backend: 'qdrant',
        artifact_backend: config.artifact.backend,
      },
      1
    );

    // 2. Active sessions
    this.activeSessionsGauge = new Gauge({
      name: 'mnemory_active_sessions',
      help: 'Number of active memory sessions',
      registers: [this.registry],
    });

    // 3. Stored memories
    this.memoriesTotalGauge = new Gauge({
      name: 'mnemory_memories_total',
      help: 'Total memories stored in vector database',
      registers: [this.registry],
    });

    // 4. Operations counter
    this.operationsCounter = new Counter({
      name: 'mnemory_operations_total',
      help: 'Total number of MCP and REST operations',
      labelNames: ['operation', 'user_id', 'agent_id'],
      registers: [this.registry],
    });

    // 5. Consolidation runs
    this.consolidationCounter = new Counter({
      name: 'mnemory_consolidation_runs_total',
      help: 'Total number of consolidation runs executed',
      labelNames: ['status'],
      registers: [this.registry],
    });

    // 6. FSCK issues
    this.fsckIssuesCounter = new Counter({
      name: 'mnemory_fsck_issues_total',
      help: 'Total number of consistency issues detected by FSCK',
      labelNames: ['type', 'severity'],
      registers: [this.registry],
    });

    // 7. Operation duration
    this.durationHistogram = new Histogram({
      name: 'mnemory_operation_duration_seconds',
      help: 'Duration of operations in seconds',
      labelNames: ['operation'],
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });
  }

  recordOperation(
    operation: string,
    userId = 'unknown',
    agentId = 'unknown',
    durationSeconds?: number
  ): void {
    this.operationsCounter.inc({
      operation,
      user_id: userId,
      agent_id: agentId,
    });

    if (durationSeconds !== undefined) {
      this.durationHistogram.observe({ operation }, durationSeconds);
    }
  }

  recordConsolidation(status: 'consolidated' | 'failed' | 'idle'): void {
    this.consolidationCounter.inc({ status });
  }

  recordFsckIssue(type: string, severity: string, count = 1): void {
    this.fsckIssuesCounter.inc({ type, severity }, count);
  }

  async getMetrics(): Promise<string> {
    const now = Date.now();
    if (now - this.lastScrape > this.cacheTtl) {
      // Refresh async gauges
      try {
        if (this.sessionStore) {
          const active = await this.sessionStore.countActive();
          this.activeSessionsGauge.set(active);
        }

        if (this.vectorStore) {
          const total = await this.vectorStore.count();
          this.memoriesTotalGauge.set(total);
        }

        this.lastScrape = now;
      } catch (err) { recordMnemoryStorageError('metrics', 'collect', err); }
    }

    return this.registry.metrics();
  }

  async getStatsJson(): Promise<Record<string, any>> {
    let activeSessions = 0;
    let totalMemories = 0;

    try {
      if (this.sessionStore) {
        activeSessions = await this.sessionStore.countActive();
      }
      if (this.vectorStore) {
        totalMemories = await this.vectorStore.count();
      }
    } catch (err) { recordMnemoryStorageError('metrics', 'collect', err); }

    return {
      version: '1.15.2',
      totals: {
        memories: totalMemories,
        active_sessions: activeSessions,
      },
      backends: {
        vector: 'qdrant',
        artifact: this.config.artifact.backend,
        session: this.config.memory.session_backend,
      },
    };
  }
}

