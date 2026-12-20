import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { RuntimeHandleCache } from '../src/core/runtime/handle_cache.js';
import { makeCallableTool, unwrapTool } from '../src/core/runtime/tool_wrap.js';
import {
  gateVerification,
  recordWorkspaceFileWrite,
  recordWorkspaceMutation,
  resetRunGuards,
} from '../src/core/runtime/run_guards.js';
import { McpBridge, parseMcpConfig, type McpConnection } from '../src/core/tools/mcp/bridge.js';
import {
  omitEnvKeysCaseInsensitive,
  sanitizeToolLocation,
  sanitizeToolTitle,
  sanitizeUntrustedUri,
  stripControlAndBidiChars,
} from '../src/core/tools/mcp/sanitizer.js';
import { classifyRunFailure } from '../src/core/board/failures.js';
import { ReplayEventLedger } from '../src/core/server/event_ledger.js';
import { RunJournal } from '../src/core/server/run_journal.js';
import { StaleEpochError } from '../src/core/utils/lease.js';
import { TurnDispatcherCustody } from '../src/core/channels/turn_custody.js';
import { resolveWorkspacePath, assertNoSymlinkEscape } from '../src/core/tools/pathSecurity.js';

describe('Hybrid Runtime Architecture — Phases 1-3 (Guards, Custody, Security, Replay & Chaos)', () => {
  beforeEach(() => {
    resetRunGuards();
  });

  afterEach(() => {
    resetRunGuards();
  });

  // --------------------------------------------------------------------------
  // Phase 1: Tool validation/repair, hash-gated typecheck, idle TTL handle cache
  // --------------------------------------------------------------------------

  describe('Phase 1 — Quick Wins', () => {
    it('enforces validation + MODEL_FORMAT_ERROR even when ADK invokes the unwrapped FunctionTool.execute', async () => {
      const spy = vi.fn(async (input: any) => ({ status: 'SUCCESS', filePath: input.filePath }));
      const wrapped = makeCallableTool(
        new FunctionTool({
          name: 'write_workspace_file',
          description: 'write',
          parameters: z.object({ filePath: z.string(), content: z.string() }),
          execute: spy,
        })
      );

      // Simulate ADK calling unwrapTool(t).execute(...) directly
      const rawTool = unwrapTool(wrapped);
      const bad = await rawTool.execute({ content: 'truncated payload without filePath' });
      expect(bad.status).toBe('ERROR');
      expect(bad.errorCode).toBe('MODEL_FORMAT_ERROR');
      expect(bad.validationFailed).toBe(true);
      expect(spy).not.toHaveBeenCalled();

      // Single-shot alias + bidi/control char repair succeeds
      const repaired = await rawTool.execute({
        path: 'src/\u202Eclean.ts',
        body: 'export const ok = true;\n',
      });
      expect(repaired.status).toBe('SUCCESS');
      expect(repaired.filePath).toBe('src/clean.ts');
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('hash-gates repeated typecheck retries until a guarded workspace file hash actually changes', () => {
      const first = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(first.refusal).toBeNull();
      first.record('FAILED');

      // Re-running typecheck without any file edit is refused immediately
      const second = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(second.refusal).toMatch(/hash-gated/i);

      // Writing a file changes the workspace hash -> retry allowed
      recordWorkspaceFileWrite('src/app.ts', 'export const v = 1;\n');
      const third = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(third.refusal).toBeNull();
      third.record('FAILED');

      // Rewriting identical content does NOT change the hash -> refused
      recordWorkspaceFileWrite('src/app.ts', 'export const v = 1;\n');
      const fourth = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(fourth.refusal).toMatch(/hash-gated/i);

      // Modifying the file content changes the hash -> retry allowed and passes
      recordWorkspaceFileWrite('src/app.ts', 'export const v = 2;\n');
      const fifth = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(fifth.refusal).toBeNull();
      fifth.record('SUCCESS');

      // New failure followed by external mutation (e.g. run_bash sed/patch) advances the hash -> retry allowed
      const sixth = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(sixth.refusal).toBeNull();
      sixth.record('FAILED');
      expect(gateVerification('pnpm run typecheck', { requireFileChange: true }).refusal).toMatch(/hash-gated/i);
      recordWorkspaceMutation(['src/app.ts'], 'bash-edit-1');
      const seventh = gateVerification('pnpm run typecheck', { requireFileChange: true });
      expect(seventh.refusal).toBeNull();
      seventh.record('SUCCESS');
    });

    it('evicts idle handles by TTL and tracks evictions + lastEvictedAt on RuntimeHandleCache and McpBridge', async () => {
      let now = 1_000_000;
      const closed: string[] = [];
      const cache = new RuntimeHandleCache<{ id: string }>({
        idleTtlMs: 10_000,
        maxEntries: 2,
        clock: () => now,
        onEvict: (key) => {
          closed.push(key);
        },
      });

      cache.set('h1', { id: 'h1' });
      now += 2_000;
      cache.set('h2', { id: 'h2' });
      // Capacity eviction when adding h3 -> h1 evicted (LRU)
      now += 1_000;
      cache.set('h3', { id: 'h3' });
      expect(closed).toEqual(['h1']);
      expect(cache.stats().capacityEvictions).toBe(1);
      expect(cache.stats().lastEvictedAt).toBe(now);

      // Advance past idle TTL -> sweep evicts h2 and h3
      now += 15_000;
      const swept = cache.sweepIdle();
      expect(swept).toBe(2);
      expect(cache.stats().idleEvictions).toBe(2);
      expect(cache.stats().evictions).toBe(3);
      expect(cache.stats().size).toBe(0);

      // Verify McpBridge exposes idle TTL + eviction counters
      let bridgeNow = 50_000;
      const closeSpy = vi.fn(async () => {});
      const { servers } = parseMcpConfig({
        mcpServers: {
          demo: { command: 'node', args: ['-e', '0'], read: ['ping'] },
        },
      });
      const bridge = new McpBridge(
        new Map(servers.map((s) => [s.id, s])),
        [],
        async (): Promise<McpConnection> => ({
          listTools: async () => [{ name: 'ping', description: 'ok' }],
          callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
          close: closeSpy,
        }),
        { idleTtlMs: 5_000, clock: () => bridgeNow }
      );
      const res = await bridge.call('demo', 'ping', {}, ['read']);
      expect(res.status).toBe('SUCCESS');
      expect(bridge.cacheStats().size).toBe(1);

      bridgeNow += 6_000;
      expect(bridge.sweepIdle()).toBe(1);
      expect(bridge.cacheStats().evictions).toBe(1);
      expect(bridge.cacheStats().lastEvictedAt).toBe(bridgeNow);
      await new Promise((r) => setTimeout(r, 10));
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  // --------------------------------------------------------------------------
  // Phase 2: Lease fencing, child env secret stripping, URI/tool sanitization, BLOCKED_BY_ENV
  // --------------------------------------------------------------------------

  describe('Phase 2 — Custody & Security Hardening', () => {
    it('strips provider/API secrets case-insensitively from child envs while keeping safe/allowlisted vars', () => {
      const scrubbed = omitEnvKeysCaseInsensitive(
        {
          PATH: '/usr/bin',
          HOME: '/home/dev',
          Anthropic_Api_Key: 'sk-ant-secret',
          openai_api_key: 'sk-openai-secret',
          GH_TOKEN: 'ghp_123456789012345678901234567890123456',
          DATABASE_URL: 'postgres://user:pass@host/db',
          MY_CUSTOM_SECRET: 'top-secret',
          SAFE_FLAG: '1',
          EXPLICIT_TOKEN: 'allowed-by-config',
        },
        { allowlist: ['EXPLICIT_TOKEN'] }
      );

      expect(scrubbed).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/dev',
        SAFE_FLAG: '1',
        EXPLICIT_TOKEN: 'allowed-by-config',
      });
    });

    it('sanitizes tool titles, locations, control/bidi spoofers, and untrusted URIs', () => {
      expect(stripControlAndBidiChars('hello\u202Eworld\u0007\u200B')).toBe('helloworld');
      expect(sanitizeToolTitle('Read \u202E file\n\tBearer sk-1234567890123456789012345')).not.toContain('\u202E');
      expect(sanitizeToolTitle('Read \u202E file\n\tBearer sk-1234567890123456789012345')).toContain('[REDACTED_SECRET]');

      expect(sanitizeToolLocation('src\\core\\\u202Etools.ts')).toBe('src/core/tools.ts');
      expect(() => sanitizeToolLocation('src/evil\0.ts')).toThrow(/null byte/i);

      expect(sanitizeUntrustedUri('javascript:alert(1)').ok).toBe(false);
      expect(sanitizeUntrustedUri('file:///etc/passwd').ok).toBe(false);
      expect(sanitizeUntrustedUri('data:text/html,<script>alert(1)</script>').ok).toBe(false);

      const safe = sanitizeUntrustedUri('https://user:secretpass@example.com/path?q=1\u202E');
      expect(safe.ok).toBe(true);
      expect(safe.sanitized).toBe('https://example.com/path?q=1');
    });

    it('classifies BLOCKED_BY_ENV, MODEL_FORMAT_ERROR, PROVIDER_TRANSIENT, POLICY_DENIED, and LOGIC_ERROR', () => {
      expect(classifyRunFailure(new Error('bash was not found on PATH')).category).toBe('BLOCKED_BY_ENV');
      expect(classifyRunFailure({ errorCode: 'MODEL_FORMAT_ERROR', message: 'unexpected end of JSON input' }).category).toBe(
        'MODEL_FORMAT_ERROR'
      );
      expect(classifyRunFailure(new Error('HTTP 503 Service Unavailable')).category).toBe('PROVIDER_TRANSIENT');
      expect(classifyRunFailure(new Error('Tenant Boundary Violation: denied')).category).toBe('POLICY_DENIED');
      expect(classifyRunFailure(new Error('TypeError: Cannot read properties of undefined')).category).toBe('LOGIC_ERROR');
    });
  });

  // --------------------------------------------------------------------------
  // Phase 3: Unified Replay Ledger & Chaos/Race Tests
  // --------------------------------------------------------------------------

  describe('Phase 3 — Unified Replay Ledger & Chaos/Race Resilience', () => {
    it('fences stale writers on concurrent cancel/respawn vs commit race', async () => {
      const ledger = new ReplayEventLedger(':memory:');
      const journal = new RunJournal({ ledger });
      const custody = new TurnDispatcherCustody();

      // Worker 1 starts epoch 1
      const run1 = journal.open('init-race', { ownerKey: 'worker-1' });
      const turn1 = custody.beginTurn({ turnId: 't1', leaseKey: 'web:default:init-race', epoch: run1.leaseEpoch });
      expect(run1.leaseEpoch).toBe(1);
      expect(run1.pushFenced('stage', { step: 'plan' }, 1)).toBe(true);

      // Concurrent cancel + respawn opens epoch 2
      await custody.abortLease('web:default:init-race');
      const run2 = journal.open('init-race', { ownerKey: 'worker-2' });
      expect(run2.leaseEpoch).toBe(2);
      expect(turn1.signal.aborted).toBe(true);
      expect(journal.isStaleEpoch('init-race', 1)).toBe(true);

      // Stale worker 1 attempts to commit/push under epoch 1 -> fenced with StaleEpochError
      expect(() => run1.pushFenced('result', { stale: true }, 1)).toThrow(StaleEpochError);
      expect(run1.fencedWrites).toBeGreaterThanOrEqual(1);

      // Worker 2 commits cleanly under epoch 2
      expect(run2.pushFenced('stage', { step: 'execute' }, 2)).toBe(true);
      run2.finish('result', { ok: true }, 2);

      const replayed = ledger.replay(run2.runId, 0);
      expect(replayed.map((e) => e.event)).toEqual(['stage', 'result']);
      ledger.close();
    });

    it('replays persisted runs across simulated server restart and never trims protected terminal/error events', () => {
      const ledger = new ReplayEventLedger(':memory:', {
        maxBytesPerRun: 400,
        maxEventsPerRun: 6,
      });
      const journalBeforeRestart = new RunJournal({ ledger });

      const run = journalBeforeRestart.open('init-replay', { tenantId: 't1', sessionKey: 'sess-1' });
      run.transition('checkpoint', { stage: 'plan' }, run.leaseEpoch);
      // Flood with noisy token events that exceed byte + count caps
      for (let i = 0; i < 15; i++) {
        run.push('token', { chunk: `chunk-${i}-` + 'x'.repeat(60) }, run.leaseEpoch);
      }
      run.push('tool_error', { tool: 'write_workspace_file', code: 'MODEL_FORMAT_ERROR' }, run.leaseEpoch);
      run.finish('error', { category: 'BLOCKED_BY_ENV', reason: 'docker unavailable' }, run.leaseEpoch);

      // Simulate server respawn: fresh RunJournal backed by the same SQLite ledger
      const journalAfterRestart = new RunJournal({ ledger });
      const hydrated = journalAfterRestart.get('init-replay');
      expect(hydrated).toBeDefined();
      expect(hydrated!.status).toBe('error');
      expect(hydrated!.leaseEpoch).toBe(1);

      const events = hydrated!.snapshot(0).map((e) => e.event);
      // Protected events MUST survive deterministic trimming
      expect(events).toContain('checkpoint');
      expect(events).toContain('tool_error');
      expect(events).toContain('error');
      // Trimming must have occurred on noisy token events
      const storedRun = ledger.getRun(run.runId)!;
      expect(storedRun.trimmedEvents).toBeGreaterThan(0);

      ledger.close();
    });

    it('bounds pathological protected-event floods while always pinning latest checkpoint and terminal event', () => {
      const ledger = new ReplayEventLedger(':memory:', {
        maxBytesPerRun: 50_000,
        maxEventsPerRun: 50,
        maxProtectedEventsPerRun: 5,
      });
      const journal = new RunJournal({ ledger });
      const run = journal.open('init-error-flood');

      run.transition('checkpoint', { stage: 'plan' }, run.leaseEpoch);
      for (let i = 0; i < 20; i++) {
        run.push('tool_error', { seq: i, msg: 'repeated error' }, run.leaseEpoch);
      }
      run.finish('error', { terminal: true, reason: 'final failure' }, run.leaseEpoch);

      const retained = ledger.replay(run.runId, 0);
      expect(retained.length).toBeLessThanOrEqual(5);
      expect(retained.some((e) => e.event === 'checkpoint')).toBe(true);
      expect(retained[retained.length - 1].event).toBe('error');
      expect(JSON.parse(retained[retained.length - 1].payload)).toMatchObject({ terminal: true });

      ledger.close();
    });

    it('blocks path traversal and symlink escapes outside the workspace root', async () => {
      const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-pipe-chaos-'));
      const workspace = path.join(tmpBase, 'workspace');
      const outside = path.join(tmpBase, 'outside');
      await fs.mkdir(workspace, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      const secretFile = path.join(outside, 'secret.txt');
      await fs.writeFile(secretFile, 'do-not-read', 'utf8');

      try {
        // Direct traversal rejected
        expect(() => resolveWorkspacePath(workspace, '../outside/secret.txt')).toThrow(/traversal|outside/i);

        // Symlink escape rejected (when OS permits symlink creation)
        const linkPath = path.join(workspace, 'escape-link');
        let symlinkCreated = false;
        try {
          await fs.symlink(outside, linkPath, 'junction');
          symlinkCreated = true;
        } catch {
          // Skip symlink check only if host OS forbids symlinks/junctions
        }
        if (symlinkCreated) {
          const target = resolveWorkspacePath(workspace, 'escape-link/secret.txt');
          await expect(assertNoSymlinkEscape(workspace, target)).rejects.toThrow(/symlink|escape|outside/i);
        }
      } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
      }
    });
  });
});
