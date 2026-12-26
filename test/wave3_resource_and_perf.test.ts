import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getVramSnapshot,
  recordVramSample,
  refreshVramSample,
  resetVramPolicy,
  setVramProbe,
} from '../src/core/models/vram_policy.js';
import {
  buildShadowAdaptiveContext,
  evaluateShadowAdmission,
  recordSlmSpanAndTelemetry,
  resetShadowAdaptiveCacheForTesting,
} from '../src/core/channels/slm_telemetry_hooks.js';
import { getBoundedLearningStore, resetBoundedLearningStoreForTesting } from '../src/core/telemetry/bounded_learning.js';
import { getReadinessRegistry, resetReadinessRegistryForTesting } from '../src/core/telemetry/readiness_registry.js';
import { runTraceCollector } from '../src/core/telemetry/trace_store.js';
import {
  buildImprovementDrafts,
  DEFAULT_OPTIMIZATION_TARGET_HINTS,
  persistImprovementDraftsToStore,
} from '../src/core/telemetry/controlled_improvement.js';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { readFileStreamBounded } from '../src/core/runtime/file_stream.js';
import { evaluateChangeSet } from '../src/core/runtime/change_policy.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';

describe('Wave 3 Resource, Performance & M5-M10 Closing Loops (P2)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    resetVramPolicy();
    resetShadowAdaptiveCacheForTesting();
    resetBoundedLearningStoreForTesting();
    resetReadinessRegistryForTesting();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('preserves cached VRAM sample on failed /api/ps probe instead of resetting pressure to normal', async () => {
    resetVramPolicy();
    recordVramSample(
      [
        { name: 'gemma4:12b', sizeBytes: 10_000_000_000, sizeVramBytes: 6_000_000_000 },
        { name: 'qwen3:8b', sizeBytes: 5_000_000_000, sizeVramBytes: 4_000_000_000 },
      ],
      1000
    );
    expect(getVramSnapshot().pressure).toBe('high');

    setVramProbe(undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const snap = await refreshVramSample(Date.now() + 60_000);
    expect(snap.pressure).toBe('high');
    expect(snap.models.length).toBe(2);
  });

  it('wires M4 context, M7 readiness, M9 shadow admission, and M10 bounded learning via slm_telemetry_hooks', () => {
    resetBoundedLearningStoreForTesting();
    resetReadinessRegistryForTesting();
    const traceId = `w3-trace-${Date.now()}`;
    runTraceCollector.startTrace(traceId, 'chat');

    const ctx = buildShadowAdaptiveContext(getVramSnapshot());
    expect(ctx.profile).toBeDefined();
    expect(typeof ctx.frontierAvailable).toBe('boolean');

    const adm = evaluateShadowAdmission({ traceId, lane: 'decision', targetBackendId: 'slm:secondary' });
    expect(adm).toBeDefined();

    recordSlmSpanAndTelemetry({
      traceId,
      engine: 'secondary',
      model: 'qwen3:8b',
      lane: 'decision',
      startedAt: 1000,
      finishedAt: 1250,
      queueWaitMs: 42,
      fingerprint: 'fp1',
      ok: false,
      error: new Error('timeout waiting for token'),
    });

    const learn = getBoundedLearningStore().snapshot();
    expect(learn.keys.some((k) => k.key === 'intent_classify:slm:secondary')).toBe(true);
    const trace = runTraceCollector.getTrace(traceId);
    const secSpan = trace?.spans.find((s) => s.name === 'slm:secondary:ttft');
    expect(secSpan?.status).toBe('failed');
    expect(secSpan?.queueWaitMs).toBe(42);
    expect(trace?.spans.some((s) => s.name === 'AdmissionController:shadow')).toBe(true);

    const readiness = getReadinessRegistry().snapshot();
    expect(readiness.backends.some((b) => b.id === 'slm:secondary')).toBe(true);
  });

  it('persists eligible M5 drafts to ImprovementStore with autoApply=false, skips protected & duplicates', () => {
    const store = new ImprovementStore(':memory:');
    try {
      const { drafts } = buildImprovementDrafts({
        traces: [],
        recommendations: [
          {
            id: 'vram_headroom_offload',
            title: 'Protected VRAM tweak',
            category: 'vram',
            evidence: 'high pressure',
            recommendedExperiment: 'adjust policy',
            expectedEffect: 'less thrash',
            risk: 'medium',
            confidence: 0.8,
            baselineAvailable: true,
            autoApply: false,
            requiresApproval: true,
          },
          {
            id: 'prefix_cache_stabilization',
            title: 'Stabilize prompt prefix',
            category: 'caching',
            evidence: 'cache misses',
            recommendedExperiment: 'reorder prompt',
            expectedEffect: 'lower ttft',
            risk: 'low',
            confidence: 0.85,
            baselineAvailable: true,
            autoApply: false,
            requiresApproval: true,
          },
        ],
        targetHints: DEFAULT_OPTIMIZATION_TARGET_HINTS,
      });

      const first = persistImprovementDraftsToStore(drafts, store, 'assistant');
      expect(first.skippedProtected).toBe(1);
      expect(first.created).toBe(1);
      expect(first.skippedDuplicate).toBe(0);

      const second = persistImprovementDraftsToStore(drafts, store, 'assistant');
      expect(second.created).toBe(0);
      expect(second.skippedDuplicate).toBe(1);
      expect(second.skippedProtected).toBe(1);

      const saved = store.listProposals({ profile: 'assistant', status: 'pending' });
      expect(saved.length).toBe(1);
      expect((saved[0].evidence as any).autoApply).toBe(false);
      expect((saved[0].evidence as any).requiresApproval).toBe(true);
    } finally {
      store.close();
    }
  });

  it('computes exact line numbers across paginated chunks using the cached line index', async () => {
    const tmp = makeTmp('w3-stream-');
    const lines = Array.from({ length: 12_000 }, (_, i) => `line-${String(i + 1).padStart(5, '0')}-padding`);
    const content = lines.join('\n');
    writeFileSync(join(tmp, 'big.txt'), content, 'utf8');

    const p1 = await readFileStreamBounded(tmp, 'big.txt', { offset: 0, length: 70_000, maxFileSize: 5_000_000, maxReadChars: 100_000 });
    const p2 = await readFileStreamBounded(tmp, 'big.txt', { offset: 70_000, length: 50_000, maxFileSize: 5_000_000, maxReadChars: 100_000 });
    expect(p1.startLine).toBe(1);
    expect(p1.totalLines).toBe(12_000);
    const expectedStartLine = content.slice(0, 70_000).split('\n').length;
    expect(p2.startLine).toBe(expectedStartLine);
    expect(p2.totalLines).toBe(12_000);
  });

  it('catches duplicate newly added secret lines in evaluateChangeSet', () => {
    const fakeKey = `sk-ant-api03-${'A'.repeat(40)}`;
    const verdict = evaluateChangeSet([
      {
        path: 'src/sample.ts',
        status: 'modified',
        binary: false,
        before: `const a = "${fakeKey}";\nconst b = 1;\n`,
        after: `const a = "${fakeKey}";\nconst b = 1;\nconst a = "${fakeKey}";\n`,
      },
    ]);
    expect(verdict.decision).toBe('DENY');
    expect(verdict.violations.some((v) => v.kind === 'secret')).toBe(true);
  });

  it('AuditStore append + verify pass with single-pass taskTree serialization', () => {
    const store = new AuditStore(':memory:');
    try {
      store.append({
        runId: 'r1',
        tenantId: 't1',
        workflowName: 'wf',
        taskTree: { a: 1, b: [2, 3] },
        tokenCount: 10,
        durationMs: 20,
        actorId: 'u1',
        timestamp: new Date().toISOString(),
      });
      expect(store.verify().valid).toBe(true);
    } finally {
      store.close();
    }
  });

  it('Colab setup.sh launches Ollama with OLLAMA_NUM_PARALLEL=2 matching .env template', () => {
    const sh = readFileSync('deploy/colab/setup.sh', 'utf8');
    expect(sh).toContain('OLLAMA_NUM_PARALLEL="${OLLAMA_NUM_PARALLEL:-2}"');
    expect(sh).toContain('OLLAMA_NUM_PARALLEL=2');
  });
});
