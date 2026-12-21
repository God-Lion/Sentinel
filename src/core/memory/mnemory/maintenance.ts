/**
 * Periodic background maintenance service for mnemory-ts.
 *
 * Runs automatic FSCK consistency checks and async memory consolidation on configured schedules.
 */

import type { Config } from './config.js';
import type { FsckService } from './fsck.js';
import type { ConsolidationService } from './consolidation.js';
import type { MetricsCollector } from './metrics.js';
import type { MemoryService } from './memory.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export class MaintenanceService {
  private config: Config;
  private fsck: FsckService;
  private consolidation?: ConsolidationService;
  private metrics?: MetricsCollector;
  private memoryService?: MemoryService;

  private fsckTimer?: NodeJS.Timeout;
  private consolidationTimer?: NodeJS.Timeout;

  private _running = false;
  private _nextFsckRun: number | null = null;
  private _nextConsolidationRun: number | null = null;

  constructor(
    config: Config,
    fsck: FsckService,
    consolidation?: ConsolidationService,
    metrics?: MetricsCollector,
    memoryService?: MemoryService
  ) {
    this.config = config;
    this.fsck = fsck;
    this.consolidation = consolidation;
    this.metrics = metrics;
    this.memoryService = memoryService;
  }

  get isRunning(): boolean {
    return this._running;
  }

  get nextFsckRun(): number | null {
    return this._nextFsckRun;
  }

  get nextConsolidationRun(): number | null {
    return this._nextConsolidationRun;
  }

  /**
   * Start scheduled background tasks.
   */
  start(): void {
    if (this._running) return;
    this._running = true;

    // 1. Auto-FSCK scheduling
    const fsckIntervalMs = this.config.memory.fsck_auto_interval * 1000;
    if (fsckIntervalMs > 0) {
      this._nextFsckRun = Date.now() + fsckIntervalMs;
      this.fsckTimer = setInterval(async () => {
        try {
          await this.runFsckSweep();
        } catch (err) { recordMnemoryStorageError('maintenance', 'scheduled_job', err); }
        this._nextFsckRun = Date.now() + fsckIntervalMs;
      }, fsckIntervalMs);
    }

    // 2. Consolidation scheduling
    if (this.config.memory.consolidation_check_interval > 0 && this.consolidation) {
      const consolidationIntervalMs = this.config.memory.consolidation_check_interval * 1000;
      this._nextConsolidationRun = Date.now() + consolidationIntervalMs;

      this.consolidationTimer = setInterval(async () => {
        try {
          await this.runConsolidationSweep();
        } catch (err) { recordMnemoryStorageError('maintenance', 'scheduled_job', err); }
        this._nextConsolidationRun = Date.now() + consolidationIntervalMs;
      }, consolidationIntervalMs);
    }
  }

  /**
   * Stop scheduled background tasks.
   */
  stop(): void {
    this._running = false;
    if (this.fsckTimer) {
      clearInterval(this.fsckTimer);
      this.fsckTimer = undefined;
    }
    if (this.consolidationTimer) {
      clearInterval(this.consolidationTimer);
      this.consolidationTimer = undefined;
    }
    this._nextFsckRun = null;
    this._nextConsolidationRun = null;
  }

  /**
   * Execute an auto-FSCK sweep across memories.
   */
  async runFsckSweep(): Promise<void> {
    const report = await this.fsck.runCheck(undefined, true);
    if (this.metrics) {
      for (const issue of report.issues) {
        this.metrics.recordFsckIssue(issue.type, issue.severity);
      }
    }
  }

  /**
   * Execute a consolidation sweep across raw memories.
   */
  async runConsolidationSweep(): Promise<void> {
    if (!this.consolidation || !this.memoryService) return;

    // Scroll memories that are raw and active
    const listRes = await this.memoryService.vector.getAll({
      limit: this.config.memory.consolidation_batch_size || 100,
    });

    const rawActive = listRes.results.filter(
      (m): m is typeof m & { metadata: { source_session_id: string } } =>
        m.metadata?.memory_layer === 'raw' &&
        m.metadata?.revision_state === 'active' &&
        typeof m.metadata?.source_session_id === 'string'
    );

    // Group by session ID
    const sessionMap = new Map<string, typeof rawActive>();
    for (const mem of rawActive) {
      const sessId = mem.metadata.source_session_id;
      if (!sessionMap.has(sessId)) {
        sessionMap.set(sessId, []);
      }
      sessionMap.get(sessId)!.push(mem);
    }

    // Process each session
    for (const [sessionId, rawMemories] of sessionMap.entries()) {
      try {
        const res = await this.consolidation.consolidateSession(
          sessionId,
          '',
          rawMemories
        );
        if (this.metrics) {
          this.metrics.recordConsolidation(res.status);
        }
      } catch (err) {
        recordMnemoryStorageError('maintenance', 'runConsolidationSweep', err);
        if (this.metrics) {
          this.metrics.recordConsolidation('failed');
        }
      }
    }
  }
}
