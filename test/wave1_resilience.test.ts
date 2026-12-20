import { describe, it, expect, beforeEach } from 'vitest';
import {
  checkToolLoopBreaker,
  recordToolOutcomeForLoopGuard,
  resetRunGuards,
} from '../src/core/runtime/run_guards.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { abortableSleep } from '../src/core/execution/agent_runner.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { sseJson } from '../src/core/utils/deepseek_llm.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';

describe('Wave 1: Semantic loop-hash breaker', () => {
  beforeEach(() => {
    resetRunGuards();
  });

  it('refuses repeated identical (tool, args, output) calls and resets after a mutating tool succeeds', () => {
    runInScope({ initiativeId: 'wave1-loop-test' }, () => {
      const args = { query: 'find foo', limit: 10 };
      const out = { hits: ['a.ts'], count: 1 };

      expect(checkToolLoopBreaker('mcp_search', args)).toBeNull();
      recordToolOutcomeForLoopGuard('mcp_search', args, out);
      expect(checkToolLoopBreaker('mcp_search', args)).toBeNull();
      recordToolOutcomeForLoopGuard('mcp_search', args, out);

      const refusal = checkToolLoopBreaker('mcp_search', args);
      expect(refusal).toContain("Loop breaker: tool 'mcp_search'");

      // Mutating tool success clears read/search loop history
      recordToolOutcomeForLoopGuard('write_workspace_file', { path: 'a.ts' }, { status: 'OK' });
      expect(checkToolLoopBreaker('mcp_search', args)).toBeNull();
    });
  });

  it('warns when a tool produces identical output across varied arguments (no-op loop)', () => {
    runInScope({ initiativeId: 'wave1-noop-test' }, () => {
      const empty = { results: [] };
      expect(recordToolOutcomeForLoopGuard('web_search', { q: 'v1' }, empty)).toBeNull();
      expect(recordToolOutcomeForLoopGuard('web_search', { q: 'v2' }, empty)).toBeNull();
      const warning = recordToolOutcomeForLoopGuard('web_search', { q: 'v3' }, empty);
      expect(warning).toContain("Loop warning: tool 'web_search'");
    });
  });
});

describe('Wave 1: AbortSignal propagation', () => {
  it('abortableSleep rejects immediately with RunCancelledError when aborted', async () => {
    const controller = new AbortController();
    const p = abortableSleep(30_000, controller.signal);
    controller.abort();
    await expect(p).rejects.toBeInstanceOf(RunCancelledError);
  });

  it('sseJson stops reading immediately when abortSignal fires', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('data: {"chunk":1}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });

    const received: unknown[] = [];
    await expect(
      (async () => {
        for await (const item of sseJson(stream, controller.signal)) {
          received.push(item);
          controller.abort();
        }
      })()
    ).rejects.toThrow();

    expect(received).toEqual([{ chunk: 1 }]);
    expect(cancelled).toBe(true);
  });
});

describe('Wave 1: AuditStore TTL pruning', () => {
  it('prunes rows older than maxAgeDays while preserving chain verification via anchor', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const store = new AuditStore(':memory:', 1000, { maxAgeDays: 7, now: () => nowMs });

    // 3 old rows (10+ days old) + 2 recent rows (1 day old)
    for (let i = 0; i < 3; i++) {
      store.append({
        runId: `old-${i}`,
        tenantId: 't1',
        workflowName: 'wf',
        taskTree: {},
        tokenCount: 10,
        durationMs: 5,
        actorId: 'agent',
        timestamp: new Date(nowMs - (12 - i) * dayMs).toISOString(),
      });
    }
    for (let i = 0; i < 2; i++) {
      store.append({
        runId: `new-${i}`,
        tenantId: 't1',
        workflowName: 'wf',
        taskTree: {},
        tokenCount: 10,
        durationMs: 5,
        actorId: 'agent',
        timestamp: new Date(nowMs - (2 - i) * dayMs).toISOString(),
      });
    }

    const removed = store.prune(nowMs);
    expect(removed).toBe(3);
    expect(store.count()).toBe(2);
    expect(store.chainAnchor()?.id).toBe(3);
    expect(store.verify()).toEqual({ ok: true, checked: 2 });
    store.close();
  });
});
