/**
 * Milestone 7 — Normalized Readiness Registry & Backend Lease Accounting.
 *
 * Separates `configured` / `available` (port open / key present) from `ready`
 * (healthy + warm/resident + circuit closed + lease capacity available) across:
 *   - Local SLM backends (`ollama`, `lmstudio`, `vllm`, `litellm`),
 *   - Voice / speech runtimes (`voice`, e.g. Sherpa-ONNX),
 *   - Tool/worker runtimes (`mcp`),
 *   - Cloud providers (`frontier`).
 *
 * Provides explicit TTL leases (`acquireLease` / `release` / `reapExpired`) matching
 * `SLM_MAX_HOLD_MS` semantics so hung callers can never permanently latch capacity.
 */
import type { SlmModelTelemetry } from '../models/slm_lanes.js';

export const READINESS_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
export const DEFAULT_LEASE_TTL_MS = 60_000;

export type BackendKind = 'ollama' | 'lmstudio' | 'vllm' | 'litellm' | 'voice' | 'mcp' | 'frontier';
export type WarmupState = 'unknown' | 'cold' | 'warming' | 'warm' | 'unloading';
export type CircuitState = 'closed' | 'open' | 'half_open';

export interface BackendRegistration {
  id: string;
  kind: BackendKind;
  label?: string;
  endpoint?: string;
  model?: string;
  configured?: boolean;
  maxLeases?: number;
  leaseTtlMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  warmup?: WarmupState;
  available?: boolean;
}

export interface BackendLeaseStats {
  active: number;
  max: number;
  heldOverTtl: number;
  totalAcquired: number;
  totalReleased: number;
  totalExpired: number;
}

export interface BackendStatus {
  id: string;
  kind: BackendKind;
  label: string;
  endpoint?: string;
  model?: string;
  configured: boolean;
  available: boolean;
  /** True only when configured, available, circuit is not open, not warming/unloading, and has lease capacity. */
  ready: boolean;
  notReadyReasons: string[];
  warmup: WarmupState;
  circuit: CircuitState;
  consecutiveFailures: number;
  circuitOpenedAt?: number;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  leases: BackendLeaseStats;
}

export interface ReadinessSnapshot {
  schemaVersion: typeof READINESS_SCHEMA_VERSION;
  updatedAt: number;
  backends: BackendStatus[];
  summary: {
    total: number;
    configured: number;
    available: number;
    ready: number;
    openCircuits: number;
    activeLeases: number;
    expiredLeases: number;
  };
}

export interface BackendLease {
  readonly id: string;
  readonly backendId: string;
  readonly owner: string;
  readonly acquiredAt: number;
  readonly expiresAt: number;
  release(): void;
}

export type LeaseAcquireResult =
  | { ok: true; lease: BackendLease }
  | { ok: false; reason: 'unknown' | 'not_ready' | 'saturated'; details?: string[] };

interface LeaseRecord {
  id: string;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

interface BackendEntry {
  id: string;
  kind: BackendKind;
  label: string;
  endpoint?: string;
  model?: string;
  configured: boolean;
  available: boolean;
  warmup: WarmupState;
  circuit: CircuitState;
  consecutiveFailures: number;
  circuitOpenedAt?: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  maxLeases: number;
  leaseTtlMs: number;
  activeLeases: Map<string, LeaseRecord>;
  totalAcquired: number;
  totalReleased: number;
  totalExpired: number;
}

export interface ReadinessRegistryOptions {
  now?: () => number;
}

function computeNotReadyReasons(entry: BackendEntry, now: number): string[] {
  const reasons: string[] = [];
  if (!entry.configured) reasons.push('not_configured');
  if (!entry.available) reasons.push('unavailable');
  if (entry.circuit === 'open') {
    const cooldownLeft = entry.circuitOpenedAt !== undefined ? Math.max(0, entry.circuitCooldownMs - (now - entry.circuitOpenedAt)) : 0;
    reasons.push(cooldownLeft > 0 ? `circuit_open(${Math.ceil(cooldownLeft / 1000)}s)` : 'circuit_open');
  }
  if (entry.warmup === 'warming') reasons.push('warming');
  if (entry.warmup === 'unloading') reasons.push('unloading');
  if (entry.maxLeases > 0 && entry.activeLeases.size >= entry.maxLeases) reasons.push('lease_saturated');
  return reasons;
}

function normalizeCircuitForNow(entry: BackendEntry, now: number): void {
  if (entry.circuit !== 'open' || entry.circuitOpenedAt === undefined) return;
  if (now - entry.circuitOpenedAt >= entry.circuitCooldownMs) {
    entry.circuit = 'half_open';
  }
}

export class ReadinessRegistry {
  private readonly clock: () => number;
  private readonly entries = new Map<string, BackendEntry>();
  private leaseSeq = 0;

  constructor(opts: ReadinessRegistryOptions = {}) {
    this.clock = opts.now ?? (() => Date.now());
  }

  register(spec: BackendRegistration): BackendStatus {
    const existing = this.entries.get(spec.id);
    if (existing) {
      if (spec.label !== undefined) existing.label = spec.label;
      if (spec.endpoint !== undefined) existing.endpoint = spec.endpoint;
      if (spec.model !== undefined) existing.model = spec.model;
      if (spec.configured !== undefined) existing.configured = spec.configured;
      if (spec.maxLeases !== undefined) existing.maxLeases = Math.max(0, Math.floor(spec.maxLeases));
      if (spec.leaseTtlMs !== undefined) existing.leaseTtlMs = Math.max(100, Math.floor(spec.leaseTtlMs));
      if (spec.warmup !== undefined) existing.warmup = spec.warmup;
      if (spec.available !== undefined) existing.available = spec.available;
      return this.toStatus(existing, this.clock());
    }

    const entry: BackendEntry = {
      id: spec.id,
      kind: spec.kind,
      label: spec.label ?? spec.id,
      ...(spec.endpoint !== undefined && { endpoint: spec.endpoint }),
      ...(spec.model !== undefined && { model: spec.model }),
      configured: spec.configured ?? true,
      available: spec.available ?? false,
      warmup: spec.warmup ?? 'unknown',
      circuit: 'closed',
      consecutiveFailures: 0,
      circuitFailureThreshold: Math.max(1, spec.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD),
      circuitCooldownMs: Math.max(1_000, spec.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS),
      maxLeases: Math.max(0, Math.floor(spec.maxLeases ?? 2)),
      leaseTtlMs: Math.max(100, Math.floor(spec.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS)),
      activeLeases: new Map(),
      totalAcquired: 0,
      totalReleased: 0,
      totalExpired: 0,
    };
    this.entries.set(spec.id, entry);
    return this.toStatus(entry, this.clock());
  }

  /** Updates health/reachability/warmup state from a probe without resetting unrelated fields. */
  updateProbe(
    id: string,
    update: { available: boolean; warmup?: WarmupState; latencyMs?: number; error?: string; checkedAt?: number }
  ): BackendStatus | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const now = update.checkedAt ?? this.clock();
    entry.available = update.available;
    entry.lastCheckedAt = now;
    if (update.warmup !== undefined) entry.warmup = update.warmup;
    if (update.latencyMs !== undefined) entry.lastLatencyMs = Math.max(0, Math.round(update.latencyMs));
    if (update.available) {
      entry.lastError = undefined;
      normalizeCircuitForNow(entry, now);
    } else if (update.error !== undefined) {
      entry.lastError = update.error;
    }
    return this.toStatus(entry, now);
  }

  setWarmup(id: string, warmup: WarmupState): BackendStatus | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    entry.warmup = warmup;
    return this.toStatus(entry, this.clock());
  }

  /** Records an invocation outcome to drive circuit breaker transitions. */
  recordOutcome(
    id: string,
    outcome: { ok: boolean; latencyMs?: number; error?: string; at?: number }
  ): BackendStatus | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const now = outcome.at ?? this.clock();
    entry.lastCheckedAt = now;
    if (outcome.latencyMs !== undefined) entry.lastLatencyMs = Math.max(0, Math.round(outcome.latencyMs));

    if (outcome.ok) {
      entry.available = true;
      entry.consecutiveFailures = 0;
      entry.circuit = 'closed';
      entry.circuitOpenedAt = undefined;
      entry.lastError = undefined;
    } else {
      entry.consecutiveFailures += 1;
      entry.lastError = outcome.error ?? 'invocation_failed';
      if (entry.circuit === 'half_open' || entry.consecutiveFailures >= entry.circuitFailureThreshold) {
        entry.circuit = 'open';
        entry.circuitOpenedAt = now;
      }
    }
    return this.toStatus(entry, now);
  }

  /** Reclaims leases that exceeded their TTL. Returns the total number reclaimed. */
  reapExpired(now = this.clock()): number {
    let reaped = 0;
    for (const entry of this.entries.values()) {
      for (const [leaseId, rec] of entry.activeLeases.entries()) {
        if (now >= rec.expiresAt) {
          entry.activeLeases.delete(leaseId);
          entry.totalExpired += 1;
          reaped += 1;
        }
      }
    }
    return reaped;
  }

  /** Acquires a bounded TTL lease against a ready backend. */
  acquireLease(id: string, opts: { owner?: string; ttlMs?: number; allowWhenUnknownWarmup?: boolean } = {}): LeaseAcquireResult {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, reason: 'unknown' };
    const now = this.clock();
    this.reapExpired(now);
    normalizeCircuitForNow(entry, now);

    const reasons = computeNotReadyReasons(entry, now);
    if (reasons.includes('lease_saturated')) {
      return { ok: false, reason: 'saturated', details: reasons };
    }
    if (reasons.length > 0) {
      return { ok: false, reason: 'not_ready', details: reasons };
    }

    const leaseId = `lease-${++this.leaseSeq}`;
    const ttlMs = Math.max(100, Math.floor(opts.ttlMs ?? entry.leaseTtlMs));
    const rec: LeaseRecord = {
      id: leaseId,
      owner: opts.owner ?? 'dispatcher',
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };
    entry.activeLeases.set(leaseId, rec);
    entry.totalAcquired += 1;

    let released = false;
    const lease: BackendLease = {
      id: leaseId,
      backendId: id,
      owner: rec.owner,
      acquiredAt: rec.acquiredAt,
      expiresAt: rec.expiresAt,
      release: () => {
        if (released) return;
        released = true;
        if (entry.activeLeases.delete(leaseId)) {
          entry.totalReleased += 1;
        }
      },
    };
    return { ok: true, lease };
  }

  /** Synchronizes normalized state from `SlmScheduler.modelTelemetry()` without duplicating queue logic. */
  syncFromSlmTelemetry(models: readonly SlmModelTelemetry[], now = this.clock()): void {
    for (const m of models) {
      const id = m.id === 'secondary' ? 'slm:secondary' : 'slm:primary';
      const kind: BackendKind = m.baseUrl.includes('11434') ? 'ollama' : 'lmstudio';
      const disabled = !m.model || /^(off|false|0|none)$/i.test(m.model);
      const warmup: WarmupState =
        m.loadedInVram === true ? 'warm' : m.loadedInVram === false ? 'cold' : 'unknown';

      this.register({
        id,
        kind,
        label: `${m.id} (${m.model || 'unconfigured'})`,
        endpoint: m.baseUrl,
        model: m.model,
        configured: !disabled,
        maxLeases: Math.max(1, m.slots),
      });

      const entry = this.entries.get(id)!;
      if (m.reachable !== undefined) entry.available = m.reachable;
      entry.warmup = warmup;
      entry.lastCheckedAt = m.updatedAt || now;
      if (m.lastLatencyMs !== undefined) entry.lastLatencyMs = m.lastLatencyMs;
      if (m.lastError !== undefined) entry.lastError = m.lastError;
      if (m.state === 'degraded' && entry.circuit === 'closed') {
        entry.consecutiveFailures = Math.max(entry.consecutiveFailures, 1);
      }
    }
  }

  /** Registers default backend entries from existing environment contracts (no new config keys). */
  seedFromEnv(env: NodeJS.ProcessEnv = process.env): void {
    const hasGemini = Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENAI_API_KEY);
    const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY);
    const hasDeepseek = Boolean(env.DEEPSEEK_API_KEY);
    const hasOpenAi = Boolean(env.OPENAI_API_KEY);

    const frontierList: Array<{ id: string; label: string; configured: boolean }> = [
      { id: 'frontier:gemini', label: 'Gemini API', configured: hasGemini },
      { id: 'frontier:anthropic', label: 'Anthropic API', configured: hasAnthropic },
      { id: 'frontier:deepseek', label: 'DeepSeek API', configured: hasDeepseek },
      { id: 'frontier:openai', label: 'OpenAI API', configured: hasOpenAi },
    ];
    for (const f of frontierList) {
      if (!this.entries.has(f.id)) {
        this.register({
          id: f.id,
          kind: 'frontier',
          label: f.label,
          configured: f.configured,
          available: f.configured,
          warmup: f.configured ? 'warm' : 'unknown',
          maxLeases: 8,
        });
      }
    }

    if (env.VLLM_BASE_URL?.trim() && !this.entries.has('slm:vllm')) {
      this.register({
        id: 'slm:vllm',
        kind: 'vllm',
        label: 'vLLM Server',
        endpoint: env.VLLM_BASE_URL.trim(),
        configured: true,
        available: false,
        maxLeases: 4,
      });
    }
    if (env.LITELLM_BASE_URL?.trim() && !this.entries.has('slm:litellm')) {
      this.register({
        id: 'slm:litellm',
        kind: 'litellm',
        label: 'LiteLLM Proxy',
        endpoint: env.LITELLM_BASE_URL.trim(),
        configured: true,
        available: false,
        maxLeases: 8,
      });
    }
    if (!this.entries.has('voice:sherpa')) {
      this.register({
        id: 'voice:sherpa',
        kind: 'voice',
        label: 'Sherpa-ONNX Voice',
        configured: true,
        available: false,
        warmup: 'unknown',
        maxLeases: 1,
      });
    }
  }

  getStatus(id: string): BackendStatus | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const now = this.clock();
    this.reapExpired(now);
    return this.toStatus(entry, now);
  }

  snapshot(): ReadinessSnapshot {
    const now = this.clock();
    this.reapExpired(now);
    const backends = [...this.entries.values()]
      .map((e) => this.toStatus(e, now))
      .sort((a, b) => a.id.localeCompare(b.id));

    return {
      schemaVersion: READINESS_SCHEMA_VERSION,
      updatedAt: now,
      backends,
      summary: {
        total: backends.length,
        configured: backends.filter((b) => b.configured).length,
        available: backends.filter((b) => b.available).length,
        ready: backends.filter((b) => b.ready).length,
        openCircuits: backends.filter((b) => b.circuit === 'open').length,
        activeLeases: backends.reduce((sum, b) => sum + b.leases.active, 0),
        expiredLeases: backends.reduce((sum, b) => sum + b.leases.totalExpired, 0),
      },
    };
  }

  private toStatus(entry: BackendEntry, now: number): BackendStatus {
    normalizeCircuitForNow(entry, now);
    const notReadyReasons = computeNotReadyReasons(entry, now);
    let heldOverTtl = 0;
    for (const rec of entry.activeLeases.values()) {
      if (now >= rec.expiresAt) heldOverTtl += 1;
    }

    return {
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      ...(entry.endpoint !== undefined && { endpoint: entry.endpoint }),
      ...(entry.model !== undefined && { model: entry.model }),
      configured: entry.configured,
      available: entry.available,
      ready: notReadyReasons.length === 0,
      notReadyReasons,
      warmup: entry.warmup,
      circuit: entry.circuit,
      consecutiveFailures: entry.consecutiveFailures,
      ...(entry.circuitOpenedAt !== undefined && { circuitOpenedAt: entry.circuitOpenedAt }),
      ...(entry.lastCheckedAt !== undefined && { lastCheckedAt: entry.lastCheckedAt }),
      ...(entry.lastLatencyMs !== undefined && { lastLatencyMs: entry.lastLatencyMs }),
      ...(entry.lastError !== undefined && { lastError: entry.lastError }),
      leases: {
        active: entry.activeLeases.size,
        max: entry.maxLeases,
        heldOverTtl,
        totalAcquired: entry.totalAcquired,
        totalReleased: entry.totalReleased,
        totalExpired: entry.totalExpired,
      },
    };
  }
}

let sharedRegistry: ReadinessRegistry | null = null;

export function getReadinessRegistry(): ReadinessRegistry {
  if (!sharedRegistry) {
    sharedRegistry = new ReadinessRegistry();
    sharedRegistry.seedFromEnv();
  }
  return sharedRegistry;
}

export function resetReadinessRegistryForTesting(opts?: ReadinessRegistryOptions): ReadinessRegistry {
  sharedRegistry = new ReadinessRegistry(opts);
  return sharedRegistry;
}
