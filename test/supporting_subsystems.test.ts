/**
 * Fault-injection regression suite for Supporting Subsystems (Phases 1–4):
 * - (a) Duplicate/rollback SQLite retention counts & cache invalidation + CWE-532 redaction
 * - (b) Single-owner `SubsystemRegistry` & repeated `SIGTERM` drain listener stability (`close` <= 2)
 * - (c) `write_workspace_file` malformed JSON recovery, chunked-write fallback, and structured read pivot payloads
 * - (d) Explicit `BLOCKED_ENV` terminal classification (distinct from `FAILED_EXECUTION`)
 * - (e) Document/Widget Guard path containment, strict CSP headers, and worker-offloaded script validation
 */
import * as http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { DecisionReceiptStore } from '../src/core/telemetry/decision_receipts.js';
import {
  ArtifactPathError,
  SubsystemRegistry,
  buildSandboxHeaders,
  ensureServerSubsystemRegistry,
  normalizeArtifactId,
  registerServerDisposer,
  registerSupportingSubsystems,
  resolveContainedArtifactPath,
  validateWidgetPayloadAsync,
} from '../src/core/subsystems/index.js';
import {
  buildFileReadPivot,
  gateFileRead,
  getWorkingSetLedger,
  recordFileReadCursor,
  resetRunGuards,
} from '../src/core/runtime/run_guards.js';
import { writeWorkspaceFileTool } from '../src/core/runtime/tools.js';
import { outcomeOf } from '../src/core/board/outcome.js';
import { shutdownWorkerOffload } from '../src/core/utils/worker_offload.js';

describe('Supporting Subsystems — Phase 1–4 Fault-Injection & Regression Gates', () => {
  afterEach(() => {
    resetRunGuards();
  });

  // (a) SQLite rollback cache invalidation & metadata-only redaction
  describe('SQLite rollback cache invalidation & secret redaction', () => {
    it('invalidates cached count and hash chain state on rolled-back AuditStore transactions', () => {
      const store = new AuditStore(':memory:', 100);
      try {
        const first = store.append({
          runId: 'run-1',
          tenantId: 'default',
          workflowName: 'test-wf',
          taskTree: { apiKey: 'sk-supersecretkeyvalue1234567890', note: 'clean' },
          tokenCount: 10,
          durationMs: 50,
          actorId: 'agent',
          timestamp: '2026-12-20T00:00:00.000Z',
        });
        expect(store.count()).toBe(1);
        // Metadata-only secret redaction
        expect(first.taskTree.apiKey).toBe('[REDACTED]');

        // Inject a failing SQLite trigger to force a transaction rollback
        const db = (store as any).db;
        db.exec(`
          CREATE TRIGGER fail_bad_run BEFORE INSERT ON audit_log
          WHEN NEW.run_id = 'poison-rollback'
          BEGIN
            SELECT RAISE(ABORT, 'injected rollback fault');
          END;
        `);

        expect(() =>
          store.append({
            runId: 'poison-rollback',
            tenantId: 'default',
            workflowName: 'test-wf',
            taskTree: {},
            tokenCount: 5,
            durationMs: 10,
            actorId: 'agent',
            timestamp: '2026-12-20T00:00:01.000Z',
          })
        ).toThrow(/injected rollback fault/);

        // Count must remain accurate (not poisoned by failed tx) and subsequent append must chain cleanly
        expect(store.count()).toBe(1);
        const second = store.append({
          runId: 'run-2',
          tenantId: 'default',
          workflowName: 'test-wf',
          taskTree: { ok: true },
          tokenCount: 20,
          durationMs: 60,
          actorId: 'agent',
          timestamp: '2026-12-20T00:00:02.000Z',
        });
        expect(second.prevHash).toBe(first.hash);
        expect(store.count()).toBe(2);
        expect(store.verify()).toEqual({ ok: true, checked: 2 });
      } finally {
        store.close();
      }
    });

    it('invalidates cached count on rolled-back DecisionReceiptStore inserts', () => {
      const receipts = new DecisionReceiptStore(':memory:', 50);
      try {
        receipts.record({
          runId: 'r-1',
          profile: 'software',
          model: 'gemma4:12b',
          gateResult: 'PASS',
        });
        expect(receipts.count()).toBe(1);

        const db = (receipts as any).db;
        db.exec(`
          CREATE TRIGGER fail_receipt BEFORE INSERT ON decision_receipts
          WHEN NEW.run_id = 'boom'
          BEGIN
            SELECT RAISE(ABORT, 'receipt rollback fault');
          END;
        `);

        expect(() =>
          receipts.record({
            runId: 'boom',
            profile: 'software',
            model: 'gemma4:12b',
            gateResult: 'FAIL',
          })
        ).toThrow(/receipt rollback fault/);

        expect(receipts.count()).toBe(1);
        receipts.record({
          runId: 'r-2',
          profile: 'software',
          model: 'qwen3:8b',
          gateResult: 'PASS',
        });
        expect(receipts.count()).toBe(2);
      } finally {
        receipts.close();
      }
    });
  });

  // (b) Single-owner SubsystemRegistry & server close-listener hygiene
  describe('Server listener hygiene & SubsystemRegistry lifecycle', () => {
    it('keeps http.Server close listener count <= 2 even with 15+ registered subsystems and repeated attaches', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      const events: string[] = [];

      const registry = ensureServerSubsystemRegistry(server);
      // Repeated attach calls must remain idempotent
      ensureServerSubsystemRegistry(server);
      registry.attachToServer(server);

      registerSupportingSubsystems(registry, {
        onDrainTelemetry: () => {
          events.push('drain:telemetry');
        },
      });

      for (let i = 0; i < 12; i++) {
        registerServerDisposer(server, `worker-hook-${i}`, () => {
          events.push(`dispose:${i}`);
        });
      }

      expect(server.listenerCount('close')).toBeLessThanOrEqual(2);
      expect(server.listenerCount('listening')).toBeLessThanOrEqual(2);

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const healthBefore = await registry.health();
      expect(healthBefore.ok).toBe(true);
      expect(healthBefore.subsystems.security?.ok).toBe(true);
      expect(healthBefore.subsystems.telemetry?.ok).toBe(true);

      // Idempotent drain
      await registry.drainAll();
      await registry.drainAll();
      expect(events.filter((e) => e === 'drain:telemetry')).toHaveLength(1);

      await new Promise<void>((resolve) => server.close(() => resolve()));
      // Give async dispose microtasks a tick
      await new Promise((r) => setTimeout(r, 20));
      expect(events.filter((e) => e.startsWith('dispose:'))).toHaveLength(12);
    });

    it('reports degraded security health in SubsystemRegistry when production boundaries are violated', async () => {
      const registry = new SubsystemRegistry();
      registerSupportingSubsystems(registry, {
        env: { NODE_ENV: 'production', PIPELINE_API_AUTH: 'off' },
      });
      const health = await registry.health();
      expect(health.ok).toBe(false);
      expect(health.subsystems.security.ok).toBe(false);
      expect(health.subsystems.security.status).toBe('degraded');
    });
  });

  // (c) write_workspace_file malformed JSON recovery & structured read pivot
  describe('Tool-refusal pivots & write_workspace_file malformed JSON recovery', () => {
    it('returns structured already-read byte ranges and nextOffset on duplicate read refusal', () => {
      getWorkingSetLedger().recordReadRange('src/core/runtime/tools.ts', 0, 4096, 'chunk-0');
      recordFileReadCursor('src/core/runtime/tools.ts', 4096, 12000, 120, 400);

      expect(gateFileRead('src/core/runtime/tools.ts', 0)).toBeNull();
      expect(gateFileRead('src/core/runtime/tools.ts', 0)).toBeNull();
      const refusal = gateFileRead('src/core/runtime/tools.ts', 0);
      expect(refusal).toContain('0..4096');
      expect(refusal).toContain('offset=4096');

      const pivot = buildFileReadPivot('src/core/runtime/tools.ts', 0);
      expect(pivot.alreadyReadRanges).toHaveLength(1);
      expect(pivot.nextOffset).toBe(4096);
      expect(pivot.suggestedTool).toBe('read_workspace_file');
    });

    it('returns bounded chunked-write fallback hint and trips circuit breaker on repeated malformed write_workspace_file JSON', async () => {
      const first = await writeWorkspaceFileTool('{"content": "truncated without filePath' as any);
      expect(first.status).toBe('ERROR');
      expect(first.errorCode).toBe('MODEL_FORMAT_ERROR');
      expect(first.chunkedWriteFallback).toBe(true);
      expect(first.suggestedAction).toContain('filePath');

      const second = await writeWorkspaceFileTool('{"content": "still broken' as any);
      expect(second.status).toBe('BLOCKED');
      expect(second.circuitTripped).toBe(true);
      expect(second.failoverRecommended).toBe(true);
      expect(second.chunkedWriteFallback).toBe(true);
    });
  });

  // (d) Explicit BLOCKED_ENV terminal classification
  describe('BLOCKED_ENV terminal classification', () => {
    it('classifies BLOCKED_ENV separately from FAILED_EXECUTION without treating it as an execution failure', () => {
      const task: any = { id: 'task-1', title: 'Deploy check', assignee: 'DevOps', origin: 'user' };
      const outcome = outcomeOf(
        task,
        {
          report: {
            status: 'BLOCKED_ENV',
            summary: 'Missing gh CLI credentials in environment',
          },
          events: [],
        },
        Date.now() - 1000,
        Date.now(),
        false
      );
      expect(outcome.status).toBe('blocked_by_env');
      expect(outcome.label).toBe('blocked_by_env');
      expect(outcome.envBlocked).toBe(true);
    });
  });

  // (e) Document/Widget Guard & worker offload
  describe('Document/Widget Guard & worker-thread script validation', () => {
    it('enforces artifact ID normalization and fsRoot path containment', () => {
      expect(normalizeArtifactId('report_2026-12.html')).toBe('report_2026-12.html');
      expect(() => normalizeArtifactId('../secret.txt')).toThrow(ArtifactPathError);
      expect(() => normalizeArtifactId('bad/path')).toThrow(ArtifactPathError);

      const root = mkdtempSync(path.join(os.tmpdir(), 'artifact-guard-'));
      try {
        writeFileSync(path.join(root, 'index.html'), '<h1>ok</h1>');
        const safe = resolveContainedArtifactPath(root, 'index.html');
        expect(safe.endsWith('index.html')).toBe(true);
        expect(() => resolveContainedArtifactPath(root, '../../etc/passwd')).toThrow(ArtifactPathError);
        expect(() => resolveContainedArtifactPath(root, '/abs/escape.html')).toThrow(ArtifactPathError);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('produces strict sandboxed CSP, no-store, and no-referrer headers', () => {
      const headers = buildSandboxHeaders();
      expect(headers['Cache-Control']).toBe('no-store');
      expect(headers['Referrer-Policy']).toBe('no-referrer');
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['Content-Security-Policy']).toContain("default-src 'none'");
      expect(headers['Content-Security-Policy']).toContain("connect-src 'none'");
      expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
      expect(headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
    });

    it('validates widget scripts off-thread via worker_offload and rejects external scripts or syntax errors', async () => {
      try {
        const good = await validateWidgetPayloadAsync(
          '<div>Hello</div><script>const x = 1 + 2; console.log(x);</script>',
          { forceWorker: true }
        );
        expect(good.ok).toBe(true);
        expect(good.scriptsChecked).toBe(1);
        expect(good.offloaded).toBe(true);

        const badSyntax = await validateWidgetPayloadAsync(
          '<script>function broken( { return 1; }</script>',
          { forceWorker: true }
        );
        expect(badSyntax.ok).toBe(false);
        expect(badSyntax.errors[0]).toContain('syntax error');

        const externalScript = await validateWidgetPayloadAsync(
          '<script src="https://evil.example/payload.js"></script>'
        );
        expect(externalScript.ok).toBe(false);
        expect(externalScript.errors[0]).toContain('External <script src=');
      } finally {
        await shutdownWorkerOffload();
      }
    });
  });
});
