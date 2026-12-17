import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyProcessHardwareDefaults,
  buildNodeOptions,
  detectHardwareProfile,
  estimatePhysicalCores,
  yieldForThermals,
} from '../src/core/config/hardware.js';
import { openDatabase } from '../src/core/utils/sqlite_file.js';
import { resolveSherpaProvider, resolveSherpaThreads } from '../src/core/voice/sherpa.js';
import { DailyLogWriter, dailyLogName } from '../src/core/server/log_writer.js';
import { readWorkspaceFileStream } from '../src/core/runtime/tools.js';

const I7_1185G7_CPUS = Array.from({ length: 8 }, () => ({
  model: '11th Gen Intel(R) Core(TM) i7-1185G7 @ 3.00GHz',
}));
const RAM_32GB_BYTES = 32_768 * 1024 * 1024;

describe('Hardware profile optimization (i7-1185G7 / 32 GB RAM / Iris Xe / NVMe)', () => {
  it('computes mobile thermal headroom, thread pools, V8 GC heaps, and SQLite caches for i7-1185G7 + 32 GB RAM', () => {
    const profile = detectHardwareProfile({
      cpus: I7_1185G7_CPUS,
      totalMemBytes: RAM_32GB_BYTES,
    });

    expect(profile.logicalCpus).toBe(8);
    expect(profile.physicalCores).toBe(4);
    expect(profile.isIntelCpu).toBe(true);
    expect(profile.isMobileCpu).toBe(true);
    expect(profile.totalMemoryMb).toBe(32_768);
    expect(profile.hasAbundantMemory).toBe(true);

    // Multi-threading + anti-thermal-throttling budgets
    expect(profile.uvThreadpoolSize).toBe(8);
    expect(profile.inferenceThreads).toBe(6);
    expect(profile.onnxThreads).toBe(4);
    expect(profile.cpuLoadThreshold).toBe(0.75);

    // 32 GB RAM V8 GC & SQLite/NVMe caching budgets
    expect(profile.v8MaxOldSpaceMb).toBe(8192);
    expect(profile.v8MaxSemiSpaceMb).toBe(64);
    expect(profile.sqliteCacheKb).toBe(65_536);
    expect(profile.sqliteMmapBytes).toBe(268_435_456);
    expect(profile.streamHighWaterMarkBytes).toBe(256 * 1024);
  });

  it('populates process environment defaults without clobbering explicit user overrides', () => {
    const profile = detectHardwareProfile({ cpus: I7_1185G7_CPUS, totalMemBytes: RAM_32GB_BYTES });
    const env: NodeJS.ProcessEnv = {};
    applyProcessHardwareDefaults(env, profile);

    expect(env.UV_THREADPOOL_SIZE).toBe('8');
    expect(env.OMP_NUM_THREADS).toBe('6');
    expect(env.MKL_NUM_THREADS).toBe('6');
    expect(env.OPENBLAS_NUM_THREADS).toBe('6');
    expect(env.CUDA_VISIBLE_DEVICES).toBe('');
    expect(env.NODE_OPTIONS).toContain('--max-old-space-size=8192');
    expect(env.NODE_OPTIONS).toContain('--max-semi-space-size=64');

    // Explicit overrides stay untouched
    const customEnv: NodeJS.ProcessEnv = {
      UV_THREADPOOL_SIZE: '12',
      NODE_OPTIONS: '--max-old-space-size=4096 --enable-source-maps',
      OMP_NUM_THREADS: '4',
    };
    applyProcessHardwareDefaults(customEnv, profile);
    expect(customEnv.UV_THREADPOOL_SIZE).toBe('12');
    expect(customEnv.OMP_NUM_THREADS).toBe('4');
    expect(customEnv.NODE_OPTIONS).toBe('--max-old-space-size=4096 --enable-source-maps --max-semi-space-size=64');
    expect(buildNodeOptions('--expose-gc', profile)).toBe('--expose-gc --max-old-space-size=8192 --max-semi-space-size=64');

    // NVIDIA GPU hosts and COLI_CUDA=1 keep CUDA_VISIBLE_DEVICES untouched
    const gpuProfile = detectHardwareProfile({ cpus: I7_1185G7_CPUS, totalMemBytes: RAM_32GB_BYTES, hasNvidiaGpu: true });
    expect(gpuProfile.hasNvidiaGpu).toBe(true);
    const gpuEnv: NodeJS.ProcessEnv = {};
    applyProcessHardwareDefaults(gpuEnv, gpuProfile);
    expect(gpuEnv.CUDA_VISIBLE_DEVICES).toBeUndefined();

    const coliEnv: NodeJS.ProcessEnv = { COLI_CUDA: '1' };
    applyProcessHardwareDefaults(coliEnv, profile);
    expect(coliEnv.CUDA_VISIBLE_DEVICES).toBeUndefined();
  });

  it('supports DirectML and OpenVINO for ONNX speech while rejecting unavailable CUDA providers', () => {
    expect(resolveSherpaProvider(undefined, {} as any)).toBe('cpu');
    expect(resolveSherpaProvider('directml', {} as any)).toBe('directml');
    expect(resolveSherpaProvider(undefined, { PIPELINE_VOICE_ONNX_PROVIDER: 'OpenVINO' } as any)).toBe('openvino');
    // No NVIDIA GPU: CUDA / TensorRT fall back cleanly to CPU
    expect(resolveSherpaProvider('cuda', {} as any)).toBe('cpu');
    expect(resolveSherpaProvider(undefined, { PIPELINE_VOICE_ONNX_PROVIDER: 'tensorrt' } as any)).toBe('cpu');

    expect(resolveSherpaThreads(undefined, { PIPELINE_VOICE_ONNX_THREADS: '4' } as any)).toBe(4);
    expect(estimatePhysicalCores(8, '11th Gen Intel(R) Core(TM) i7-1185G7')).toBe(4);
  });

  it('configures SQLite with WAL, in-memory temp_store, large RAM page cache, and NVMe mmap', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-hw-'));
    const dbFile = path.join(tmpDir, 'state.db');
    const db = openDatabase(dbFile);
    try {
      const journalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase();
      const tempStore = Number(db.pragma('temp_store', { simple: true }));
      const cacheSize = Number(db.pragma('cache_size', { simple: true }));
      const mmapSize = Number(db.pragma('mmap_size', { simple: true }));

      expect(journalMode).toBe('wal');
      expect(tempStore).toBe(2); // 2 = MEMORY
      expect(cacheSize).toBeLessThanOrEqual(-16_384);
      expect(mmapSize).toBeGreaterThan(0);
    } finally {
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('coalesces burst log writes into a single async NVMe appendFile call and reads byte slices positionally', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nvme-io-'));
    try {
      const appendSpy = vi.spyOn(fs, 'appendFile');
      const fixedNow = Date.UTC(2026, 10, 4, 12, 0, 0);
      const writer = new DailyLogWriter({ dir: tmpDir, now: () => fixedNow });

      for (let i = 0; i < 15; i++) {
        writer.write({ level: 'info', component: 'Worker', message: `line-${i}` });
      }
      await writer.flush();
      expect(appendSpy).toHaveBeenCalledTimes(1);
      appendSpy.mockRestore();

      const logFile = dailyLogName(fixedNow);
      const lines = (await fs.readFile(path.join(tmpDir, logFile), 'utf-8')).trimEnd().split('\n');
      expect(lines).toHaveLength(15);
      expect(lines[0]).toContain('line-0');
      expect(lines[14]).toContain('line-14');

      const slice = await readWorkspaceFileStream(logFile, { offset: 0, length: 32 }, tmpDir);
      expect(slice.readBytes).toBe(32);
      expect(slice.isTruncated).toBe(true);
      expect(slice.content).toBe(lines[0].slice(0, 32));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('cooperatively yields between background batches and respects abort signals', async () => {
    await expect(yieldForThermals()).resolves.toBeUndefined();
    const aborted = new AbortController();
    aborted.abort();
    await expect(yieldForThermals(aborted.signal, 5000)).resolves.toBeUndefined();
  });
});
