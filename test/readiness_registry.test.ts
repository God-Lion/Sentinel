import { describe, expect, it } from 'vitest';
import type { SlmModelTelemetry } from '../src/core/models/slm_lanes.js';
import {
  READINESS_SCHEMA_VERSION,
  ReadinessRegistry,
} from '../src/core/telemetry/readiness_registry.js';

describe('ReadinessRegistry', () => {
  it('separates available from ready for warming, unloading, and saturated states', () => {
    let now = 1_000;
    const registry = new ReadinessRegistry({ now: () => now });

    registry.register({
      id: 'slm:ollama',
      kind: 'ollama',
      configured: true,
      available: true,
      warmup: 'warming',
      maxLeases: 1,
    });

    let status = registry.getStatus('slm:ollama')!;
    expect(status.available).toBe(true);
    expect(status.ready).toBe(false);
    expect(status.notReadyReasons).toContain('warming');

    registry.setWarmup('slm:ollama', 'unloading');
    status = registry.getStatus('slm:ollama')!;
    expect(status.ready).toBe(false);
    expect(status.notReadyReasons).toContain('unloading');

    registry.setWarmup('slm:ollama', 'warm');
    status = registry.getStatus('slm:ollama')!;
    expect(status.ready).toBe(true);
    expect(status.notReadyReasons).toEqual([]);

    const lease1 = registry.acquireLease('slm:ollama', { owner: 'voice', ttlMs: 5_000 });
    expect(lease1.ok).toBe(true);
    status = registry.getStatus('slm:ollama')!;
    expect(status.ready).toBe(false);
    expect(status.notReadyReasons).toContain('lease_saturated');

    const lease2 = registry.acquireLease('slm:ollama', { owner: 'bg' });
    expect(lease2).toEqual({ ok: false, reason: 'saturated', details: ['lease_saturated'] });

    if (lease1.ok) {
      lease1.lease.release();
      lease1.lease.release(); // idempotent
    }
    status = registry.getStatus('slm:ollama')!;
    expect(status.ready).toBe(true);
    expect(status.leases.active).toBe(0);
    expect(status.leases.totalReleased).toBe(1);
  });

  it('transitions circuit breaker closed -> open -> half_open -> closed and reopens on half-open failure', () => {
    let now = 10_000;
    const registry = new ReadinessRegistry({ now: () => now });
    registry.register({
      id: 'slm:vllm',
      kind: 'vllm',
      available: true,
      warmup: 'warm',
      circuitFailureThreshold: 2,
      circuitCooldownMs: 10_000,
    });

    registry.recordOutcome('slm:vllm', { ok: false, error: 'timeout' });
    expect(registry.getStatus('slm:vllm')!.circuit).toBe('closed');

    registry.recordOutcome('slm:vllm', { ok: false, error: '502' });
    let status = registry.getStatus('slm:vllm')!;
    expect(status.circuit).toBe('open');
    expect(status.ready).toBe(false);
    expect(status.notReadyReasons[0]).toMatch(/^circuit_open/);

    now += 10_000;
    status = registry.getStatus('slm:vllm')!;
    expect(status.circuit).toBe('half_open');
    expect(status.ready).toBe(true);

    registry.recordOutcome('slm:vllm', { ok: false, error: 'still down' });
    expect(registry.getStatus('slm:vllm')!.circuit).toBe('open');

    now += 10_000;
    registry.recordOutcome('slm:vllm', { ok: true, latencyMs: 42 });
    status = registry.getStatus('slm:vllm')!;
    expect(status.circuit).toBe('closed');
    expect(status.consecutiveFailures).toBe(0);
    expect(status.lastLatencyMs).toBe(42);
    expect(status.ready).toBe(true);
  });

  it('reclaims expired leases automatically via TTL', () => {
    let now = 5_000;
    const registry = new ReadinessRegistry({ now: () => now });
    registry.register({ id: 'mcp:fs', kind: 'mcp', available: true, warmup: 'warm', maxLeases: 1, leaseTtlMs: 1_000 });

    const acquired = registry.acquireLease('mcp:fs', { owner: 'stuck-worker' });
    expect(acquired.ok).toBe(true);
    expect(registry.getStatus('mcp:fs')!.leases.active).toBe(1);

    now += 1_001;
    const reaped = registry.reapExpired();
    expect(reaped).toBe(1);
    const status = registry.getStatus('mcp:fs')!;
    expect(status.leases.active).toBe(0);
    expect(status.leases.totalExpired).toBe(1);
    expect(status.ready).toBe(true);
  });

  it('syncs from SlmModelTelemetry and seeds env backends without duplicating config', () => {
    const registry = new ReadinessRegistry({ now: () => 20_000 });
    registry.seedFromEnv({
      GEMINI_API_KEY: 'test-key',
      VLLM_BASE_URL: 'http://127.0.0.1:8000/v1',
    } as NodeJS.ProcessEnv);

    const models: SlmModelTelemetry[] = [
      {
        id: 'secondary',
        model: 'qwen3:8b',
        baseUrl: 'http://127.0.0.1:11434/v1',
        state: 'idle',
        inflight: 0,
        slots: 2,
        queueDepth: 0,
        activeLanes: [],
        reachable: true,
        loadedInVram: true,
        lastLatencyMs: 15,
        seq: 1,
        updatedAt: 20_000,
      },
    ];

    registry.syncFromSlmTelemetry(models);
    const snap = registry.snapshot();
    expect(snap.schemaVersion).toBe(READINESS_SCHEMA_VERSION);
    expect(snap.summary.total).toBeGreaterThanOrEqual(7);

    const secondary = snap.backends.find((b) => b.id === 'slm:secondary')!;
    expect(secondary.kind).toBe('ollama');
    expect(secondary.warmup).toBe('warm');
    expect(secondary.available).toBe(true);
    expect(secondary.ready).toBe(true);

    const gemini = snap.backends.find((b) => b.id === 'frontier:gemini')!;
    expect(gemini.configured).toBe(true);
    expect(gemini.ready).toBe(true);

    const vllm = snap.backends.find((b) => b.id === 'slm:vllm')!;
    expect(vllm.endpoint).toBe('http://127.0.0.1:8000/v1');
    expect(vllm.available).toBe(false);
    expect(vllm.ready).toBe(false);
  });
});
