/**
 * Hardware topology detection and runtime tuning profile.
 *
 * Balances abundant system RAM (e.g. 32 GB) and fast NVMe storage against mobile CPU thermal envelopes
 * (e.g. Intel Core i7-1185G7 with 4 physical cores / 8 logical CPUs + Intel Dynamic Tuning) and
 * integrated graphics (Intel Iris Xe with 128 MB dedicated VRAM + shared system memory, no CUDA).
 */
import { existsSync } from 'node:fs';
import os from 'node:os';

export interface HardwareProfile {
  readonly cpuModel: string;
  readonly logicalCpus: number;
  readonly physicalCores: number;
  readonly isMobileCpu: boolean;
  readonly isIntelCpu: boolean;
  readonly hasNvidiaGpu: boolean;
  readonly totalMemoryMb: number;
  readonly hasAbundantMemory: boolean;
  /** Libuv worker pool size (`UV_THREADPOOL_SIZE`) for parallel async file, crypto, and compression I/O. */
  readonly uvThreadpoolSize: number;
  /** Compute threads for local LLM / BLAS / OpenMP workers, leaving headroom to prevent thermal throttling. */
  readonly inferenceThreads: number;
  /** Compute threads for SIMD-heavy in-process ONNX speech models (sized to physical cores, avoiding hyperthread contention). */
  readonly onnxThreads: number;
  /** V8 old-generation heap ceiling in MB (`--max-old-space-size`) to reduce major Mark-Compact GC frequency. */
  readonly v8MaxOldSpaceMb: number;
  /** V8 young-generation semi-space size in MB (`--max-semi-space-size`) to reduce minor Scavenge GC pauses. */
  readonly v8MaxSemiSpaceMb: number;
  /** SQLite in-RAM page cache per connection in KiB (negative `PRAGMA cache_size` value). */
  readonly sqliteCacheKb: number;
  /** SQLite memory-mapped NVMe window in bytes (`PRAGMA mmap_size`). */
  readonly sqliteMmapBytes: number;
  /** Async filesystem stream buffer size (`highWaterMark`) tuned for NVMe throughput. */
  readonly streamHighWaterMarkBytes: number;
  /** Cognitive router CPU load threshold (`0..1`) before background tasks shed local load to avoid thermal throttling. */
  readonly cpuLoadThreshold: number;
}

export interface HardwareProbeInput {
  cpus?: Array<{ model: string }>;
  totalMemBytes?: number;
  hasNvidiaGpu?: boolean;
}

const MOBILE_CPU_PATTERN = /\b(?:\d{4,5}(?:G[147]|U|P|H|HS|HX)|Core\(TM\)\s+Ultra\s+\d+\s+\d+[HU])\b/i;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Estimates physical core count when OS reports logical SMT/Hyper-Threading CPUs. */
export function estimatePhysicalCores(logicalCpus: number, cpuModel: string): number {
  if (logicalCpus <= 2) return Math.max(1, logicalCpus);
  if (/\bApple\b/i.test(cpuModel)) return logicalCpus;
  return Math.max(2, Math.floor(logicalCpus / 2));
}

/** Inspects host CPU/RAM characteristics and computes tuned runtime limits. */
export function detectHardwareProfile(input: HardwareProbeInput = {}): HardwareProfile {
  const cpus = input.cpus ?? os.cpus();
  const logicalCpus = Math.max(1, cpus.length || 4);
  const cpuModel = (cpus[0]?.model ?? 'unknown').trim();
  const isIntelCpu = /\bIntel\b/i.test(cpuModel);
  const isMobileCpu = MOBILE_CPU_PATTERN.test(cpuModel);
  const physicalCores = estimatePhysicalCores(logicalCpus, cpuModel);
  const hasNvidiaGpu =
    input.hasNvidiaGpu ?? (input.cpus === undefined && process.platform === 'linux' && existsSync('/dev/nvidia0'));

  const totalBytes = input.totalMemBytes ?? os.totalmem();
  const totalMemoryMb = Math.max(512, Math.round(totalBytes / (1024 * 1024)));
  const hasAbundantMemory = totalMemoryMb >= 24_576;

  // Leave 2 logical threads unpinned on >=6-thread mobile CPUs so Intel Dynamic Tuning avoids sustained 100% thermal throttling
  const reserveThreads = isMobileCpu && logicalCpus >= 6 ? 2 : logicalCpus >= 4 ? 1 : 0;
  const inferenceThreads = Math.max(2, logicalCpus - reserveThreads);

  return {
    cpuModel,
    logicalCpus,
    physicalCores,
    isMobileCpu,
    isIntelCpu,
    hasNvidiaGpu,
    totalMemoryMb,
    hasAbundantMemory,
    uvThreadpoolSize: clamp(logicalCpus, 4, 16),
    inferenceThreads,
    onnxThreads: clamp(physicalCores, 2, 4),
    v8MaxOldSpaceMb: hasAbundantMemory ? 8192 : totalMemoryMb >= 12_288 ? 4096 : 2048,
    v8MaxSemiSpaceMb: hasAbundantMemory ? 64 : 32,
    sqliteCacheKb: hasAbundantMemory ? 65_536 : 16_384,
    sqliteMmapBytes: hasAbundantMemory ? 268_435_456 : 67_108_864,
    streamHighWaterMarkBytes: 256 * 1024,
    cpuLoadThreshold: isMobileCpu ? 0.75 : 0.85,
  };
}

let cachedProfile: HardwareProfile | null = null;

/** Cached host hardware profile so hot paths never re-query `os.cpus()`. */
export function getHardwareProfile(): HardwareProfile {
  return (cachedProfile ??= detectHardwareProfile());
}

/** Appends V8 GC heap tuning flags to `NODE_OPTIONS` without overwriting explicit caller flags. */
export function buildNodeOptions(existing: string | undefined, profile: HardwareProfile = getHardwareProfile()): string {
  const parts = (existing ?? '').trim() ? [existing!.trim()] : [];
  const joined = parts.join(' ');
  if (!/--max-old-space-size\b/.test(joined)) {
    parts.push(`--max-old-space-size=${profile.v8MaxOldSpaceMb}`);
  }
  if (!/--max-semi-space-size\b/.test(joined)) {
    parts.push(`--max-semi-space-size=${profile.v8MaxSemiSpaceMb}`);
  }
  return parts.join(' ');
}

/**
 * Applies hardware-tuned environment defaults to `env` before libuv threadpool initialization
 * or child worker spawning. Explicit caller settings always win.
 */
export function applyProcessHardwareDefaults(
  env: NodeJS.ProcessEnv = process.env,
  profile: HardwareProfile = getHardwareProfile()
): HardwareProfile {
  if (!env.UV_THREADPOOL_SIZE?.trim()) {
    env.UV_THREADPOOL_SIZE = String(profile.uvThreadpoolSize);
  }
  env.NODE_OPTIONS = buildNodeOptions(env.NODE_OPTIONS, profile);

  const threads = String(profile.inferenceThreads);
  if (!env.OMP_NUM_THREADS?.trim()) env.OMP_NUM_THREADS = threads;
  if (!env.MKL_NUM_THREADS?.trim()) env.MKL_NUM_THREADS = threads;
  if (!env.OPENBLAS_NUM_THREADS?.trim()) env.OPENBLAS_NUM_THREADS = threads;

  // Prevent Python/ONNX subprocesses from probing non-existent NVIDIA CUDA drivers unless explicitly opted in or an NVIDIA GPU is present
  const cudaOptIn = /^(1|true|yes|on)$/i.test(env.COLI_CUDA?.trim() ?? '');
  if (env.CUDA_VISIBLE_DEVICES === undefined && !cudaOptIn && !profile.hasNvidiaGpu) {
    env.CUDA_VISIBLE_DEVICES = '';
  }

  return profile;
}

/**
 * Cooperative yield between batched background items so mobile CPUs can drop into lower C-states
 * (preventing sustained all-core thermal throttling) and pending async I/O callbacks can drain.
 * Under `VITEST`, yields a single event-loop turn (`setImmediate`) so test suites stay instantaneous.
 */
export async function yieldForThermals(signal?: AbortSignal, pauseMs = 150): Promise<void> {
  if (signal?.aborted) return;
  if (process.env.VITEST || pauseMs <= 0) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return;
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, pauseMs);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

