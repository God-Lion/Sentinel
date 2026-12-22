/**
 * Milestone 6 — Read-Only Resource State Snapshot Collector.
 *
 * Produces a versioned, advisory `ResourceSnapshot` combining:
 *   - Host CPU / RAM / disk metrics (reusing `getHardwareProfile()`),
 *   - Optional GPU telemetry via `nvidia-smi` (gracefully `available: false` when absent),
 *   - Ollama `/api/ps` residency status (preserving `timeout`/`unreachable`/`http_error` instead of silent `[]`),
 *   - Active SLM leases, queue depths, and voice pin state (reusing `getSlmScheduler()` and `getVramSnapshot()`).
 *
 * Guarantees:
 *   - Strictly read-only: never modifies routing, admission, or `vram_policy` state.
 *   - Non-blocking: `getSnapshot()` is always synchronous; `refreshSnapshot()` never throws and
 *     returns cached data with `stale: true` if probes time out or fail.
 *   - Works cleanly when `nvidia-smi` is absent (Windows CPU dev boxes and CI).
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { getHardwareProfile, type HardwareProfile } from '../config/hardware.js';
import { getSlmScheduler, type SlmEngine, type SlmSchedulerSnapshot } from '../models/slm_lanes.js';
import {
  evaluateVramPressure,
  getVramSnapshot,
  probeOllamaPsWithStatus,
  type OllamaLoadedModel,
  type OllamaProbeStatus,
  type VramPressure,
  type VramSnapshot,
} from '../models/vram_policy.js';

const execFileAsync = promisify(execFile);
const MB = 1024 * 1024;

export const RESOURCE_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_SNAPSHOT_TTL_MS = 5_000;
export const DEFAULT_GPU_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_COLLECTOR_INTERVAL_MS = 3_000;

/** Computes a stable short fingerprint of resource/routing-relevant env settings. */
export function computeConfigFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const material = [
    env.OLLAMA_HOST ?? '',
    env.SECONDARY_SLM_BASE_URL ?? '',
    env.PRIMARY_SLM_BASE_URL ?? '',
    env.VLLM_BASE_URL ?? '',
    env.PIPELINE_VRAM_POLICY ?? '',
    env.PIPELINE_VRAM_BUDGET_MB ?? '',
    env.SLM_LANES ?? '',
    env.SLM_PRIMARY_SLOTS ?? '',
    env.SLM_SECONDARY_SLOTS ?? '',
  ].join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

export type ProbeStatus = OllamaProbeStatus | 'unavailable';

export interface HostResourceState {
  cpuModel: string;
  logicalCpus: number;
  physicalCores: number;
  isMobileCpu: boolean;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  cpuLoadRatio: number;
  cpuLoadThreshold: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  usedMemoryMb: number;
  memoryUsedRatio: number;
  diskPath: string;
  diskTotalMb?: number;
  diskFreeMb?: number;
  diskProbeStatus: ProbeStatus;
}

export interface GpuDeviceState {
  index: number;
  name: string;
  totalVramMb: number;
  usedVramMb: number;
  freeVramMb: number;
  memoryUsedRatio: number;
  utilizationGpuPct?: number;
  temperatureC?: number;
}

export interface GpuResourceState {
  available: boolean;
  probeStatus: ProbeStatus;
  devices: GpuDeviceState[];
  driverVersion?: string;
  error?: string;
}

export interface ResidentModelState {
  name: string;
  sizeMb: number;
  sizeVramMb: number;
  partiallyOffloaded: boolean;
}

export interface RuntimeResourceState {
  ollamaProbeStatus: ProbeStatus;
  ollamaProbeLatencyMs?: number;
  ollamaProbeError?: string;
  vramPressure: VramPressure;
  partialOffload: boolean;
  vramBudgetMb?: number;
  totalOllamaVramMb: number;
  residentModels: ResidentModelState[];
  activeVoiceSessions: number;
  voicePinnedEngine?: SlmEngine;
  slmScheduler: SlmSchedulerSnapshot;
}

export interface ResourceSnapshot {
  schemaVersion: typeof RESOURCE_SNAPSHOT_SCHEMA_VERSION;
  collectedAt: number;
  snapshotAgeMs: number;
  stale: boolean;
  degraded: string[];
  backendEpoch: string;
  configFingerprint: string;
  host: HostResourceState;
  gpu: GpuResourceState;
  runtime: RuntimeResourceState;
}

export interface DiskProbeResult {
  status: ProbeStatus;
  totalMb?: number;
  freeMb?: number;
}

export interface HostMetricsSample {
  loadAvg: [number, number, number];
  totalMemBytes: number;
  freeMemBytes: number;
}

export interface ResourceCollectorOptions {
  ttlMs?: number;
  gpuProbeTimeoutMs?: number;
  diskPath?: string;
  backendEpoch?: string;
  configFingerprint?: string;
  now?: () => number;
  probeGpu?: () => Promise<GpuResourceState>;
  probeOllama?: () => Promise<{ status: ProbeStatus; models: OllamaLoadedModel[]; latencyMs?: number; error?: string }>;
  probeDisk?: (diskPath: string) => Promise<DiskProbeResult>;
  getHostMetrics?: () => HostMetricsSample;
  getHardware?: () => HardwareProfile;
  getVram?: () => VramSnapshot;
  getSchedulerSnapshot?: () => SlmSchedulerSnapshot;
}

const roundRatio = (num: number, den: number): number => {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return Math.round(Math.min(1, Math.max(0, num / den)) * 1000) / 1000;
};

const parseOptionalMetric = (raw: string | undefined): number | undefined => {
  const s = (raw ?? '').trim();
  if (!s || /^\[?(?:n\/a|not supported|unknown)\]?$/i.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

/** Parses `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` output into typed devices. */
export function parseNvidiaSmiCsv(stdout: string): { devices: GpuDeviceState[]; driverVersion?: string } {
  const devices: GpuDeviceState[] = [];
  let driverVersion: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 5) continue;

    const index = parseOptionalMetric(cols[0]);
    const name = cols[1] || 'unknown';
    const totalVramMb = parseOptionalMetric(cols[2]);
    const usedVramMb = parseOptionalMetric(cols[3]);
    const freeVramMb = parseOptionalMetric(cols[4]);
    if (index === undefined || totalVramMb === undefined || usedVramMb === undefined || freeVramMb === undefined) {
      continue;
    }

    const utilizationGpuPct = parseOptionalMetric(cols[5]);
    const temperatureC = parseOptionalMetric(cols[6]);
    const drv = cols[7]?.trim();
    if (!driverVersion && drv && !/^\[?(?:n\/a|not supported)\]?$/i.test(drv)) driverVersion = drv;

    devices.push({
      index: Math.round(index),
      name,
      totalVramMb: Math.round(totalVramMb),
      usedVramMb: Math.round(usedVramMb),
      freeVramMb: Math.round(freeVramMb),
      memoryUsedRatio: roundRatio(usedVramMb, totalVramMb),
      ...(utilizationGpuPct !== undefined && { utilizationGpuPct: Math.round(utilizationGpuPct) }),
      ...(temperatureC !== undefined && { temperatureC: Math.round(temperatureC) }),
    });
  }

  return { devices, ...(driverVersion && { driverVersion }) };
}

/** Runs `nvidia-smi` with a bounded timeout. Returns `available: false` cleanly when absent. */
export async function probeNvidiaSmi(timeoutMs = DEFAULT_GPU_PROBE_TIMEOUT_MS): Promise<GpuResourceState> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,driver_version',
        '--format=csv,noheader,nounits',
      ],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }
    );
    const { devices, driverVersion } = parseNvidiaSmiCsv(stdout);
    if (devices.length === 0) {
      return { available: false, probeStatus: 'empty', devices: [], ...(driverVersion && { driverVersion }) };
    }
    return {
      available: true,
      probeStatus: 'ok',
      devices,
      ...(driverVersion && { driverVersion }),
    };
  } catch (err) {
    const e = err as { code?: string | number; killed?: boolean; signal?: string; message?: string };
    if (e?.code === 'ENOENT') {
      return { available: false, probeStatus: 'unavailable', devices: [], error: 'nvidia-smi not found' };
    }
    if (e?.killed || e?.signal === 'SIGTERM' || /timed? ?out/i.test(e?.message ?? '')) {
      return { available: false, probeStatus: 'timeout', devices: [], error: `nvidia-smi timed out after ${timeoutMs}ms` };
    }
    return {
      available: false,
      probeStatus: 'unreachable',
      devices: [],
      error: e?.message ?? String(err),
    };
  }
}

async function defaultProbeDisk(diskPath: string): Promise<DiskProbeResult> {
  try {
    const stats = await statfs(diskPath);
    const blockSize = Number(stats.bsize) || 0;
    const totalMb = Math.round((Number(stats.blocks) * blockSize) / MB);
    const freeMb = Math.round((Number(stats.bavail) * blockSize) / MB);
    return { status: 'ok', totalMb, freeMb };
  } catch {
    return { status: 'unavailable' };
  }
}

const defaultHostMetrics = (): HostMetricsSample => {
  const [l1 = 0, l5 = 0, l15 = 0] = os.loadavg();
  return { loadAvg: [l1, l5, l15], totalMemBytes: os.totalmem(), freeMemBytes: os.freemem() };
};

const toResidentModels = (models: readonly OllamaLoadedModel[]): ResidentModelState[] =>
  models.map((m) => ({
    name: m.name,
    sizeMb: Math.round(Math.max(0, m.sizeBytes) / MB),
    sizeVramMb: Math.round(Math.max(0, m.sizeVramBytes) / MB),
    partiallyOffloaded: m.sizeBytes > 0 && m.sizeVramBytes > 0 && m.sizeVramBytes < m.sizeBytes * 0.92,
  }));

function isProbeDegraded(status: ProbeStatus): boolean {
  return status !== 'ok' && status !== 'empty';
}

function withTimeoutFallback<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      }
    );
  });
}

export class ResourceSnapshotCollector {
  private readonly ttlMs: number;
  private readonly gpuProbeTimeoutMs: number;
  private readonly diskPath: string;
  private readonly clock: () => number;
  private readonly probeGpu: () => Promise<GpuResourceState>;
  private readonly probeOllama: () => Promise<{ status: ProbeStatus; models: OllamaLoadedModel[]; latencyMs?: number; error?: string }>;
  private readonly probeDisk: (diskPath: string) => Promise<DiskProbeResult>;
  private readonly getHostMetrics: () => HostMetricsSample;
  private readonly getHardware: () => HardwareProfile;
  private readonly getVram: () => VramSnapshot;
  private readonly getSchedulerSnapshot: () => SlmSchedulerSnapshot;

  private backendEpoch: string;
  private readonly configFingerprint: string;
  private lastGpu: GpuResourceState = { available: false, probeStatus: 'unavailable', devices: [] };
  private lastDisk: DiskProbeResult = { status: 'unavailable' };
  private lastOllama: { status: ProbeStatus; models: OllamaLoadedModel[]; latencyMs?: number; error?: string } = {
    status: 'unavailable',
    models: [],
  };
  private lastCollectedAt = 0;
  private inflight: Promise<ResourceSnapshot> | undefined;

  constructor(opts: ResourceCollectorOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
    this.gpuProbeTimeoutMs = opts.gpuProbeTimeoutMs ?? DEFAULT_GPU_PROBE_TIMEOUT_MS;
    this.diskPath = opts.diskPath ?? process.cwd();
    this.clock = opts.now ?? (() => Date.now());
    this.backendEpoch = opts.backendEpoch ?? `epoch-${this.clock()}`;
    this.configFingerprint = opts.configFingerprint ?? computeConfigFingerprint();
    this.probeGpu = opts.probeGpu ?? (() => probeNvidiaSmi(this.gpuProbeTimeoutMs));
    this.probeOllama = opts.probeOllama ?? (() => probeOllamaPsWithStatus());
    this.probeDisk = opts.probeDisk ?? defaultProbeDisk;
    this.getHostMetrics = opts.getHostMetrics ?? defaultHostMetrics;
    this.getHardware = opts.getHardware ?? getHardwareProfile;
    this.getVram = opts.getVram ?? getVramSnapshot;
    this.getSchedulerSnapshot = opts.getSchedulerSnapshot ?? (() => getSlmScheduler().snapshot());
  }

  /** Advances `backendEpoch` after backend restarts or config reloads without touching any DB. */
  rotateEpoch(nextEpoch?: string): string {
    const candidate = nextEpoch ?? `epoch-${this.clock()}`;
    this.backendEpoch = candidate === this.backendEpoch && !nextEpoch ? `epoch-${this.clock()}-1` : candidate;
    return this.backendEpoch;
  }

  /** Builds a snapshot synchronously from current OS metrics + cached async probe results. Never blocks. */
  getSnapshot(): ResourceSnapshot {
    const now = this.clock();
    const hw = this.getHardware();
    const hostMetrics = this.getHostMetrics();
    const vram = this.getVram();
    const scheduler = this.getSchedulerSnapshot();

    const totalMemMb = Math.max(1, Math.round(hostMetrics.totalMemBytes / MB));
    const freeMemMb = Math.max(0, Math.round(hostMetrics.freeMemBytes / MB));
    const usedMemMb = Math.max(0, totalMemMb - freeMemMb);
    const [load1, load5, load15] = hostMetrics.loadAvg;

    const hasFreshOllama = this.lastOllama.status === 'ok' || this.lastOllama.status === 'empty';
    const hasCachedOllama = hasFreshOllama || this.lastOllama.models.length > 0;
    const models = hasCachedOllama ? this.lastOllama.models : vram.models;
    const pressureEval = evaluateVramPressure(models, {
      budgetMb: vram.budgetMb,
      voicePinned: vram.activeVoiceSessions > 0,
    });

    const degraded: string[] = [];
    if (isProbeDegraded(this.lastGpu.probeStatus)) degraded.push(`gpu_${this.lastGpu.probeStatus}`);
    if (isProbeDegraded(this.lastOllama.status)) degraded.push(`ollama_${this.lastOllama.status}`);
    if (isProbeDegraded(this.lastDisk.status)) degraded.push(`disk_${this.lastDisk.status}`);

    const snapshotAgeMs = this.lastCollectedAt > 0 ? Math.max(0, now - this.lastCollectedAt) : -1;
    const stale = this.lastCollectedAt === 0 || now - this.lastCollectedAt > this.ttlMs || degraded.length > 0;

    return {
      schemaVersion: RESOURCE_SNAPSHOT_SCHEMA_VERSION,
      collectedAt: this.lastCollectedAt || now,
      snapshotAgeMs,
      stale,
      degraded,
      backendEpoch: this.backendEpoch,
      configFingerprint: this.configFingerprint,
      host: {
        cpuModel: hw.cpuModel,
        logicalCpus: hw.logicalCpus,
        physicalCores: hw.physicalCores,
        isMobileCpu: hw.isMobileCpu,
        loadAvg1m: Math.round(load1 * 100) / 100,
        loadAvg5m: Math.round(load5 * 100) / 100,
        loadAvg15m: Math.round(load15 * 100) / 100,
        cpuLoadRatio: roundRatio(load1, hw.logicalCpus),
        cpuLoadThreshold: hw.cpuLoadThreshold,
        totalMemoryMb: totalMemMb,
        freeMemoryMb: freeMemMb,
        usedMemoryMb: usedMemMb,
        memoryUsedRatio: roundRatio(usedMemMb, totalMemMb),
        diskPath: this.diskPath,
        ...(this.lastDisk.totalMb !== undefined && { diskTotalMb: this.lastDisk.totalMb }),
        ...(this.lastDisk.freeMb !== undefined && { diskFreeMb: this.lastDisk.freeMb }),
        diskProbeStatus: this.lastDisk.status,
      },
      gpu: this.lastGpu,
      runtime: {
        ollamaProbeStatus: this.lastOllama.status,
        ...(this.lastOllama.latencyMs !== undefined && { ollamaProbeLatencyMs: this.lastOllama.latencyMs }),
        ...(this.lastOllama.error !== undefined && { ollamaProbeError: this.lastOllama.error }),
        vramPressure: hasCachedOllama ? pressureEval.pressure : vram.pressure,
        partialOffload: hasCachedOllama ? pressureEval.partialOffload : vram.partialOffload,
        ...(vram.budgetMb !== undefined && { vramBudgetMb: vram.budgetMb }),
        totalOllamaVramMb: hasCachedOllama ? pressureEval.totalVramMb : vram.totalVramMb,
        residentModels: toResidentModels(models),
        activeVoiceSessions: vram.activeVoiceSessions,
        ...(vram.voicePinnedEngine && { voicePinnedEngine: vram.voicePinnedEngine }),
        slmScheduler: scheduler,
      },
    };
  }

  /**
   * Refreshes cached async probes if stale. Never throws.
   * When `waitForMs` is supplied and probes exceed it, returns the cached snapshot immediately with `stale: true`.
   */
  async refreshSnapshot(opts: { force?: boolean; waitForMs?: number } = {}): Promise<ResourceSnapshot> {
    const now = this.clock();
    const isExpired = this.lastCollectedAt === 0 || now - this.lastCollectedAt >= this.ttlMs;
    if ((opts.force || isExpired) && !this.inflight) {
      this.inflight = this.runProbes().finally(() => {
        this.inflight = undefined;
      });
    }
    if (!this.inflight) return this.getSnapshot();

    if (opts.waitForMs !== undefined && opts.waitForMs >= 0) {
      const completed = await withTimeoutFallback(this.inflight, opts.waitForMs);
      if (completed) return completed;
      return { ...this.getSnapshot(), stale: true };
    }
    return this.inflight;
  }

  private async runProbes(): Promise<ResourceSnapshot> {
    const [gpuRes, ollamaRes, diskRes] = await Promise.allSettled([
      this.probeGpu(),
      this.probeOllama(),
      this.probeDisk(this.diskPath),
    ]);

    if (gpuRes.status === 'fulfilled') {
      // Preserve last known devices if a transient probe timed out/failed
      if (gpuRes.value.probeStatus === 'ok' || !this.lastGpu.available) {
        this.lastGpu = gpuRes.value;
      } else {
        this.lastGpu = { ...this.lastGpu, probeStatus: gpuRes.value.probeStatus, error: gpuRes.value.error };
      }
    } else {
      this.lastGpu = {
        ...this.lastGpu,
        available: this.lastGpu.devices.length > 0,
        probeStatus: 'unreachable',
        error: String(gpuRes.reason),
      };
    }

    if (ollamaRes.status === 'fulfilled') {
      // Preserve previously known resident models on transient error while surfacing the degraded status
      if (ollamaRes.value.status === 'ok' || ollamaRes.value.status === 'empty') {
        this.lastOllama = ollamaRes.value;
      } else {
        this.lastOllama = { ...ollamaRes.value, models: this.lastOllama.models };
      }
    } else {
      this.lastOllama = { status: 'unreachable', models: this.lastOllama.models, error: String(ollamaRes.reason) };
    }

    if (diskRes.status === 'fulfilled') {
      this.lastDisk = diskRes.value;
    } else {
      this.lastDisk = { status: 'unavailable' };
    }

    this.lastCollectedAt = this.clock();
    return this.getSnapshot();
  }
}

let sharedCollector: ResourceSnapshotCollector | null = null;

export function getSharedResourceCollector(): ResourceSnapshotCollector {
  return (sharedCollector ??= new ResourceSnapshotCollector());
}

export function getResourceSnapshot(): ResourceSnapshot {
  return getSharedResourceCollector().getSnapshot();
}

export function refreshResourceSnapshot(opts?: { force?: boolean; waitForMs?: number }): Promise<ResourceSnapshot> {
  return getSharedResourceCollector().refreshSnapshot(opts);
}

/**
 * Starts a non-blocking, unref'd background refresh loop for the resource snapshot collector.
 * Returns a stop callback to clear the interval during graceful shutdown or tests.
 */
export function startResourceSnapshotCollector(
  collector: ResourceSnapshotCollector = getSharedResourceCollector(),
  intervalMs: number = DEFAULT_COLLECTOR_INTERVAL_MS
): () => void {
  void collector.refreshSnapshot().catch(() => undefined);
  const timer = setInterval(() => {
    void collector.refreshSnapshot().catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
