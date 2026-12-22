import { describe, expect, it } from 'vitest';
import { probeOllamaPsWithStatus, type VramSnapshot } from '../src/core/models/vram_policy.js';
import type { SlmSchedulerSnapshot } from '../src/core/models/slm_lanes.js';
import type { HardwareProfile } from '../src/core/config/hardware.js';
import {
  RESOURCE_SNAPSHOT_SCHEMA_VERSION,
  ResourceSnapshotCollector,
  computeConfigFingerprint,
  parseNvidiaSmiCsv,
} from '../src/core/telemetry/resource_snapshot.js';

const mockHardware: HardwareProfile = {
  cpuModel: 'Test CPU 8-Core',
  logicalCpus: 8,
  physicalCores: 4,
  isMobileCpu: false,
  isIntelCpu: true,
  hasNvidiaGpu: false,
  totalMemoryMb: 32_768,
  hasAbundantMemory: true,
  uvThreadpoolSize: 8,
  inferenceThreads: 7,
  onnxThreads: 4,
  v8MaxOldSpaceMb: 8192,
  v8MaxSemiSpaceMb: 64,
  sqliteCacheKb: 65_536,
  sqliteMmapBytes: 268_435_456,
  streamHighWaterMarkBytes: 262_144,
  cpuLoadThreshold: 0.85,
};

const mockScheduler: SlmSchedulerSnapshot = {
  enabled: true,
  engines: {
    primary: { slots: 1, inFlight: [], queued: { decision: 0, agent: 0, background: 0 } },
    secondary: { slots: 2, inFlight: [], queued: { decision: 0, agent: 0, background: 0 } },
  },
  lanes: {
    decision: {
      granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0,
      cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0,
      waitP50Ms: 0, waitP95Ms: 0,
    },
    agent: {
      granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0,
      cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0,
      waitP50Ms: 0, waitP95Ms: 0,
    },
    background: {
      granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0,
      cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0,
      waitP50Ms: 0, waitP95Ms: 0,
    },
  },
};

const mockVram: VramSnapshot = {
  pressure: 'normal',
  models: [],
  totalVramMb: 0,
  partialOffload: false,
  activeVoiceSessions: 0,
  sampledAt: 0,
};

describe('parseNvidiaSmiCsv', () => {
  it('parses valid rows and tolerates [N/A] and malformed lines', () => {
    const csv = [
      '0, NVIDIA L4, 23034, 6120, 16914, 34, 52, 550.54.15',
      '1, NVIDIA A100-SXM4-40GB, 40960, 1024, 39936, [N/A], [Not Supported], 550.54.15',
      '',
      'bad,line',
    ].join('\n');

    const parsed = parseNvidiaSmiCsv(csv);
    expect(parsed.driverVersion).toBe('550.54.15');
    expect(parsed.devices).toHaveLength(2);
    expect(parsed.devices[0]).toEqual({
      index: 0,
      name: 'NVIDIA L4',
      totalVramMb: 23034,
      usedVramMb: 6120,
      freeVramMb: 16914,
      memoryUsedRatio: 0.266,
      utilizationGpuPct: 34,
      temperatureC: 52,
    });
    expect(parsed.devices[1]?.utilizationGpuPct).toBeUndefined();
    expect(parsed.devices[1]?.temperatureC).toBeUndefined();
  });
});

describe('probeOllamaPsWithStatus', () => {
  it('distinguishes ok, empty, http_error, timeout, and unreachable', async () => {
    const okFetch = async () =>
      new Response(
        JSON.stringify({ models: [{ name: 'qwen3:8b', size: 5_000_000_000, size_vram: 5_000_000_000 }] }),
        { status: 200 }
      );
    const ok = await probeOllamaPsWithStatus('http://127.0.0.1:11434/v1', okFetch as typeof fetch);
    expect(ok.status).toBe('ok');
    expect(ok.models).toHaveLength(1);

    const emptyFetch = async () => new Response(JSON.stringify({ models: [] }), { status: 200 });
    const empty = await probeOllamaPsWithStatus('http://127.0.0.1:11434', emptyFetch as typeof fetch);
    expect(empty.status).toBe('empty');
    expect(empty.models).toEqual([]);

    const errFetch = async () => new Response('boom', { status: 503 });
    const httpErr = await probeOllamaPsWithStatus('http://127.0.0.1:11434', errFetch as typeof fetch);
    expect(httpErr.status).toBe('http_error');
    expect(httpErr.httpStatus).toBe(503);

    const timeoutFetch = async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    const timeout = await probeOllamaPsWithStatus('http://127.0.0.1:11434', timeoutFetch as typeof fetch);
    expect(timeout.status).toBe('timeout');

    const unreachFetch = async () => {
      throw new TypeError('fetch failed');
    };
    const unreach = await probeOllamaPsWithStatus('http://127.0.0.1:11434', unreachFetch as typeof fetch);
    expect(unreach.status).toBe('unreachable');
  });
});

describe('ResourceSnapshotCollector', () => {
  it('works cleanly when nvidia-smi is absent and surfaces degraded flags', async () => {
    const collector = new ResourceSnapshotCollector({
      now: () => 1_000,
      probeGpu: async () => ({ available: false, probeStatus: 'unavailable', devices: [], error: 'nvidia-smi not found' }),
      probeOllama: async () => ({ status: 'empty', models: [], latencyMs: 5 }),
      probeDisk: async () => ({ status: 'ok', totalMb: 500_000, freeMb: 250_000 }),
      getHostMetrics: () => ({ loadAvg: [1.5, 1.0, 0.8], totalMemBytes: 32 * 1024 ** 3, freeMemBytes: 16 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const snap = await collector.refreshSnapshot();
    expect(snap.schemaVersion).toBe(RESOURCE_SNAPSHOT_SCHEMA_VERSION);
    expect(snap.gpu.available).toBe(false);
    expect(snap.gpu.probeStatus).toBe('unavailable');
    expect(snap.degraded).toContain('gpu_unavailable');
    expect(snap.stale).toBe(true);
    expect(snap.host.memoryUsedRatio).toBe(0.5);
    expect(snap.host.diskFreeMb).toBe(250_000);
  });

  it('never blocks when a probe hangs past waitForMs and returns stale cached snapshot', async () => {
    let clock = 10_000;
    const collector = new ResourceSnapshotCollector({
      ttlMs: 1_000,
      now: () => clock,
      probeGpu: () => new Promise(() => {}),
      probeOllama: () => new Promise(() => {}),
      probeDisk: () => new Promise(() => {}),
      getHostMetrics: () => ({ loadAvg: [0.5, 0.5, 0.5], totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const start = Date.now();
    const snap = await collector.refreshSnapshot({ waitForMs: 25 });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(500);
    expect(snap.stale).toBe(true);
    expect(snap.snapshotAgeMs).toBe(-1);
  });

  it('preserves previous resident models and marks degraded on transient Ollama timeout', async () => {
    let clock = 1_000;
    let ollamaCall = 0;
    const collector = new ResourceSnapshotCollector({
      ttlMs: 500,
      now: () => clock,
      probeGpu: async () => ({
        available: true,
        probeStatus: 'ok',
        devices: [{ index: 0, name: 'NVIDIA L4', totalVramMb: 23034, usedVramMb: 8000, freeVramMb: 15034, memoryUsedRatio: 0.347 }],
      }),
      probeOllama: async () => {
        ollamaCall += 1;
        if (ollamaCall === 1) {
          return {
            status: 'ok',
            models: [{ name: 'gemma4:12b', sizeBytes: 8 * 1024 ** 3, sizeVramBytes: 8 * 1024 ** 3 }],
            latencyMs: 12,
          };
        }
        return { status: 'timeout', models: [], latencyMs: 1200, error: 'timed out' };
      },
      probeDisk: async () => ({ status: 'ok', totalMb: 100_000, freeMb: 80_000 }),
      getHostMetrics: () => ({ loadAvg: [1, 1, 1], totalMemBytes: 32 * 1024 ** 3, freeMemBytes: 20 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const first = await collector.refreshSnapshot();
    expect(first.stale).toBe(false);
    expect(first.degraded).toEqual([]);
    expect(first.runtime.residentModels.map((m) => m.name)).toEqual(['gemma4:12b']);

    clock += 1_000;
    const second = await collector.refreshSnapshot();
    expect(second.stale).toBe(true);
    expect(second.degraded).toEqual(['ollama_timeout']);
    expect(second.runtime.ollamaProbeStatus).toBe('timeout');
    expect(second.runtime.residentModels.map((m) => m.name)).toEqual(['gemma4:12b']);
  });

  it('coalesces 20 concurrent refreshSnapshot() calls into a single probe invocation', async () => {
    let gpuCalls = 0;
    let ollamaCalls = 0;
    let diskCalls = 0;
    const collector = new ResourceSnapshotCollector({
      ttlMs: 5_000,
      now: () => 20_000,
      probeGpu: async () => {
        gpuCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          available: true,
          probeStatus: 'ok',
          devices: [{ index: 0, name: 'NVIDIA L4', totalVramMb: 23034, usedVramMb: 4000, freeVramMb: 19034, memoryUsedRatio: 0.174 }],
        };
      },
      probeOllama: async () => {
        ollamaCalls += 1;
        return { status: 'empty', models: [], latencyMs: 3 };
      },
      probeDisk: async () => {
        diskCalls += 1;
        return { status: 'ok', totalMb: 100_000, freeMb: 75_000 };
      },
      getHostMetrics: () => ({ loadAvg: [0.5, 0.5, 0.5], totalMemBytes: 32 * 1024 ** 3, freeMemBytes: 16 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const results = await Promise.all(Array.from({ length: 20 }, () => collector.refreshSnapshot({ force: true })));
    expect(gpuCalls).toBe(1);
    expect(ollamaCalls).toBe(1);
    expect(diskCalls).toBe(1);
    for (const snap of results) {
      expect(snap).toBe(results[0]);
    }
  });

  it('never exposes forbidden allocator keys on the snapshot', async () => {
    const collector = new ResourceSnapshotCollector({
      now: () => 5_000,
      probeGpu: async () => ({ available: false, probeStatus: 'unavailable', devices: [] }),
      probeOllama: async () => ({ status: 'empty', models: [] }),
      probeDisk: async () => ({ status: 'ok', totalMb: 100_000, freeMb: 50_000 }),
      getHostMetrics: () => ({ loadAvg: [0.2, 0.2, 0.2], totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const snap = await collector.refreshSnapshot();
    const forbidden = ['reservedVramMb', 'allocatedBySeraphMb', 'gpuReservation', 'reservedComputePct'];
    for (const key of forbidden) {
      expect(key in snap).toBe(false);
    }
  });

  it('advances backendEpoch on rotateEpoch() and changes configFingerprint on relevant env deltas', () => {
    const clock = 1_000;
    const collector = new ResourceSnapshotCollector({
      now: () => clock,
      getHostMetrics: () => ({ loadAvg: [0, 0, 0], totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3 }),
      getHardware: () => mockHardware,
      getVram: () => mockVram,
      getSchedulerSnapshot: () => mockScheduler,
    });

    const initial = collector.getSnapshot().backendEpoch;
    const rotated = collector.rotateEpoch();
    expect(rotated).not.toBe(initial);
    expect(collector.getSnapshot().backendEpoch).toBe(rotated);

    const explicit = collector.rotateEpoch('colab-restart-42');
    expect(explicit).toBe('colab-restart-42');
    expect(collector.getSnapshot().backendEpoch).toBe('colab-restart-42');

    const base = computeConfigFingerprint({});
    expect(computeConfigFingerprint({ OLLAMA_HOST: 'http://10.0.0.2:11434' })).not.toBe(base);
    expect(computeConfigFingerprint({ PIPELINE_VRAM_POLICY: 'strict' })).not.toBe(base);
    expect(computeConfigFingerprint({ SLM_PRIMARY_SLOTS: '2' })).not.toBe(base);
    expect(computeConfigFingerprint({ SLM_SECONDARY_SLOTS: '3' })).not.toBe(base);
  });
});
