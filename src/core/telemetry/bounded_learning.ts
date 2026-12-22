/**
 * Milestone 10 — Bounded Learning & Drift Guardrails.
 *
 * Maintains epoch-keyed EMA and rolling quantile (`p50`, `p95`) latency stats for local/cloud
 * execution keys while quarantining outliers (`oom`, `aborted`, `cold_start`, and by default
 * `timeout`) so a single failure spike never permanently starves local models.
 *
 * Safety invariants:
 *   - Switching `backendEpoch` (e.g. Ollama restart or GPU profile change) resets steady-state stats.
 *   - Drift detection recommends rollback (`rollbackRecommended: true`) when p95 latency or
 *     error/OOM rate regresses against a registered baseline — with literal `autoApply: false`
 *     and `requiresApproval: true` (never auto-rewrites `vram_policy.ts` or protected files).
 */
export const BOUNDED_LEARNING_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_WINDOW_SAMPLES = 64;
export const DEFAULT_EMA_ALPHA = 0.25;

export type SampleOutcome = 'ok' | 'oom' | 'timeout' | 'aborted' | 'cold_start';

export interface ExecutionSample {
  /** Key such as `voice_turn:slm:secondary` or `agent_step:slm:primary`. */
  key: string;
  durationMs: number;
  outcome: SampleOutcome;
  backendEpoch?: string;
  inputTokens?: number;
  ts?: number;
}

export interface LearningBaseline {
  p95Ms: number;
  errorRatePct: number;
  registeredAt: number;
}

export interface KeyStatsSnapshot {
  key: string;
  epoch: string;
  steadyCount: number;
  quarantinedCount: number;
  quarantineByOutcome: Partial<Record<SampleOutcome, number>>;
  emaMs: number;
  p50Ms: number;
  p95Ms: number;
  errorRatePct: number;
  lastUpdatedAt: number;
}

export interface DriftEvaluation {
  key: string;
  epoch: string;
  status: 'ok' | 'insufficient_data' | 'regression' | 'no_baseline';
  rollbackRecommended: boolean;
  p95DeltaPct?: number;
  errorRateDeltaPct?: number;
  reasons: string[];
  autoApply: false;
  requiresApproval: true;
}

export interface BoundedLearningOptions {
  initialEpoch?: string;
  maxWindowSamples?: number;
  emaAlpha?: number;
  includeBoundedTimeouts?: boolean;
  timeoutCapMs?: number;
  minDriftSamples?: number;
  p95RegressionThresholdPct?: number;
  errorRateRegressionThresholdPct?: number;
  now?: () => number;
}

interface KeyBucket {
  epoch: string;
  steadyWindow: number[];
  emaMs: number;
  steadyCount: number;
  quarantinedCount: number;
  quarantineByOutcome: Partial<Record<SampleOutcome, number>>;
  errorCount: number;
  lastUpdatedAt: number;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

export class BoundedLearningStore {
  private epoch: string;
  private readonly maxWindowSamples: number;
  private readonly emaAlpha: number;
  private readonly includeBoundedTimeouts: boolean;
  private readonly timeoutCapMs: number;
  private readonly minDriftSamples: number;
  private readonly p95RegressionThresholdPct: number;
  private readonly errorRateRegressionThresholdPct: number;
  private readonly clock: () => number;

  private readonly buckets = new Map<string, KeyBucket>();
  private readonly baselines = new Map<string, LearningBaseline>();

  constructor(opts: BoundedLearningOptions = {}) {
    this.epoch = opts.initialEpoch?.trim() || 'default';
    this.maxWindowSamples = Math.max(8, Math.floor(opts.maxWindowSamples ?? DEFAULT_MAX_WINDOW_SAMPLES));
    this.emaAlpha = Math.min(0.9, Math.max(0.05, opts.emaAlpha ?? DEFAULT_EMA_ALPHA));
    this.includeBoundedTimeouts = opts.includeBoundedTimeouts ?? false;
    this.timeoutCapMs = Math.max(1_000, Math.floor(opts.timeoutCapMs ?? 30_000));
    this.minDriftSamples = Math.max(3, Math.floor(opts.minDriftSamples ?? 5));
    this.p95RegressionThresholdPct = Math.max(5, opts.p95RegressionThresholdPct ?? 25);
    this.errorRateRegressionThresholdPct = Math.max(1, opts.errorRateRegressionThresholdPct ?? 10);
    this.clock = opts.now ?? (() => Date.now());
  }

  getEpoch(): string {
    return this.epoch;
  }

  /**
   * Switches the active `backendEpoch` (e.g. after `update.sh --restart-ollama` or GPU swap),
   * clearing stale steady-state buckets so prior-epoch observations cannot poison new estimates.
   */
  setEpoch(nextEpoch: string): boolean {
    const clean = nextEpoch.trim();
    if (!clean || clean === this.epoch) return false;
    this.epoch = clean;
    this.buckets.clear();
    return true;
  }

  /** Records one execution sample, quarantining non-steady outcomes from EMA/quantile updates. */
  record(sample: ExecutionSample): { acceptedForModel: boolean; quarantined: boolean } {
    if (sample.backendEpoch && sample.backendEpoch.trim() && sample.backendEpoch.trim() !== this.epoch) {
      this.setEpoch(sample.backendEpoch);
    }
    const now = sample.ts ?? this.clock();
    const bucket = this.ensureBucket(sample.key, now);
    const dur = Math.max(0, Math.round(sample.durationMs));
    bucket.lastUpdatedAt = now;

    if (sample.outcome === 'oom' || sample.outcome === 'timeout') {
      bucket.errorCount += 1;
    }

    const acceptBoundedTimeout =
      sample.outcome === 'timeout' && this.includeBoundedTimeouts && dur <= this.timeoutCapMs;
    const acceptedForModel = sample.outcome === 'ok' || acceptBoundedTimeout;

    if (!acceptedForModel) {
      bucket.quarantinedCount += 1;
      bucket.quarantineByOutcome[sample.outcome] = (bucket.quarantineByOutcome[sample.outcome] ?? 0) + 1;
      return { acceptedForModel: false, quarantined: true };
    }

    bucket.steadyCount += 1;
    bucket.emaMs =
      bucket.steadyCount === 1
        ? dur
        : Math.round(this.emaAlpha * dur + (1 - this.emaAlpha) * bucket.emaMs);
    bucket.steadyWindow.push(dur);
    if (bucket.steadyWindow.length > this.maxWindowSamples) {
      bucket.steadyWindow.shift();
    }
    return { acceptedForModel: true, quarantined: false };
  }

  registerBaseline(key: string, baseline: { p95Ms: number; errorRatePct: number }): LearningBaseline {
    const rec: LearningBaseline = {
      p95Ms: Math.max(1, Math.round(baseline.p95Ms)),
      errorRatePct: Math.max(0, Math.round(baseline.errorRatePct * 10) / 10),
      registeredAt: this.clock(),
    };
    this.baselines.set(key, rec);
    return rec;
  }

  getStats(key: string): KeyStatsSnapshot | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    return this.toSnapshot(key, bucket);
  }

  /** Evaluates whether current epoch performance regressed past configured guardrails. */
  evaluateDrift(key: string): DriftEvaluation {
    const baseline = this.baselines.get(key);
    const base = { key, epoch: this.epoch, autoApply: false as const, requiresApproval: true as const };
    if (!baseline) {
      return { ...base, status: 'no_baseline', rollbackRecommended: false, reasons: ['no_baseline_registered'] };
    }
    const bucket = this.buckets.get(key);
    const total = bucket ? bucket.steadyCount + bucket.quarantinedCount : 0;
    if (!bucket || total < this.minDriftSamples) {
      return {
        ...base,
        status: 'insufficient_data',
        rollbackRecommended: false,
        reasons: [`samples=${total}/${this.minDriftSamples}`],
      };
    }

    const snap = this.toSnapshot(key, bucket);
    const p95DeltaPct = Math.round(((snap.p95Ms - baseline.p95Ms) / baseline.p95Ms) * 1000) / 10;
    const errorRateDeltaPct = Math.round((snap.errorRatePct - baseline.errorRatePct) * 10) / 10;
    const reasons: string[] = [];

    if (bucket.steadyCount >= this.minDriftSamples && p95DeltaPct >= this.p95RegressionThresholdPct) {
      reasons.push(`p95_regressed_+${p95DeltaPct}%`);
    }
    if (errorRateDeltaPct >= this.errorRateRegressionThresholdPct) {
      reasons.push(`error_rate_regressed_+${errorRateDeltaPct}pp`);
    }

    const regressed = reasons.length > 0;
    return {
      ...base,
      status: regressed ? 'regression' : 'ok',
      rollbackRecommended: regressed,
      p95DeltaPct,
      errorRateDeltaPct,
      reasons,
    };
  }

  snapshot(): {
    schemaVersion: typeof BOUNDED_LEARNING_SCHEMA_VERSION;
    epoch: string;
    keys: KeyStatsSnapshot[];
    drifts: DriftEvaluation[];
  } {
    const keys = [...this.buckets.entries()]
      .map(([key, bucket]) => this.toSnapshot(key, bucket))
      .sort((a, b) => a.key.localeCompare(b.key));
    const drifts = [...this.baselines.keys()].sort().map((key) => this.evaluateDrift(key));
    return {
      schemaVersion: BOUNDED_LEARNING_SCHEMA_VERSION,
      epoch: this.epoch,
      keys,
      drifts,
    };
  }

  private ensureBucket(key: string, now: number): KeyBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        epoch: this.epoch,
        steadyWindow: [],
        emaMs: 0,
        steadyCount: 0,
        quarantinedCount: 0,
        quarantineByOutcome: {},
        errorCount: 0,
        lastUpdatedAt: now,
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private toSnapshot(key: string, bucket: KeyBucket): KeyStatsSnapshot {
    const total = bucket.steadyCount + bucket.quarantinedCount;
    const errorRatePct = total > 0 ? Math.round((bucket.errorCount / total) * 1000) / 10 : 0;
    return {
      key,
      epoch: bucket.epoch,
      steadyCount: bucket.steadyCount,
      quarantinedCount: bucket.quarantinedCount,
      quarantineByOutcome: { ...bucket.quarantineByOutcome },
      emaMs: bucket.emaMs,
      p50Ms: percentile(bucket.steadyWindow, 50),
      p95Ms: percentile(bucket.steadyWindow, 95),
      errorRatePct,
      lastUpdatedAt: bucket.lastUpdatedAt,
    };
  }
}

let sharedStore: BoundedLearningStore | null = null;

export function getBoundedLearningStore(): BoundedLearningStore {
  return (sharedStore ??= new BoundedLearningStore());
}

export function resetBoundedLearningStoreForTesting(opts?: BoundedLearningOptions): BoundedLearningStore {
  sharedStore = new BoundedLearningStore(opts);
  return sharedStore;
}
