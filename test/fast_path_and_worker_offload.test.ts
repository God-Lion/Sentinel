import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveFastPathAssignee } from '../src/core/board/fast_path.js';
import { BoardService, type BoardLauncher } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import {
  clearDynamicSecrets,
  getWorkerOffloadStats,
  hashSha256Async,
  registerDynamicSecret,
  sanitizePayloadAsync,
  shutdownWorkerOffload,
} from '../src/core/telemetry/log_sanitizer.js';

describe('low-risk fast-path profile selector', () => {
  const agents = ['product-manager', 'system-architect', 'software-engineer', 'code-reviewer'];

  it('routes low-risk scoped tasks directly to a single executor agent', () => {
    const decision = resolveFastPathAssignee(
      {
        title: 'Fix typo in button label',
        description: 'Update the submit button copy and add a unit test.',
        highImpact: false,
        assignee: { kind: 'team' },
        targetDirectory: 'src/ui/components',
      },
      agents
    );
    expect(decision.eligible).toBe(true);
    expect(decision.agentId).toBe('software-engineer');
  });

  it('keeps full-repo `.`, high-impact, and architectural/security tasks on full team deliberation', () => {
    expect(
      resolveFastPathAssignee(
        { title: 'Fix typo', description: 'Small typo fix', highImpact: false, assignee: { kind: 'team' }, targetDirectory: '.' },
        agents
      ).eligible
    ).toBe(false);

    expect(
      resolveFastPathAssignee(
        { title: 'Fix auth bug', description: 'Fix authentication token handling', highImpact: false, assignee: { kind: 'team' }, targetDirectory: 'src/core/server' },
        agents
      ).eligible
    ).toBe(false);

    expect(
      resolveFastPathAssignee(
        { title: 'Fix typo', description: 'Small typo fix', highImpact: true, assignee: { kind: 'team' }, targetDirectory: 'src/ui' },
        agents
      ).eligible
    ).toBe(false);

    expect(
      resolveFastPathAssignee(
        { title: 'Fix typo', description: 'Small typo fix', highImpact: false, assignee: { kind: 'team' }, targetDirectory: 'src/ui' },
        agents,
        { PIPELINE_AUTOPILOT_FAST_PATH: 'off' } as NodeJS.ProcessEnv
      ).eligible
    ).toBe(false);
  });

  it('wires fast-path single-agent routing in BoardService.run for autopilot but not manual runs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-path-board-'));
    const store = new BoardStore(':memory:');
    const launched: Array<Record<string, unknown>> = [];
    const launcher: BoardLauncher = {
      defaultApp: () => 'godlion',
      validate: () => {},
      assignableAgents: () => ['software-engineer'],
      hasGate: () => true,
      activeRuns: () => 0,
      launch: async (_app, initiative) => {
        launched.push(initiative);
        return { report: { status: 'COMPLETED', summary: 'done' }, events: [] };
      },
      isActive: () => false,
      cancel: () => ({ status: 'CANCELLED' }),
    };
    const svc = new BoardService({ store, launcher });
    try {
      const tAuto = svc.create('godlion', {
        title: 'Add unit test for parser',
        description: 'Cover edge cases in parser.',
        status: 'todo',
        assignee: { kind: 'team' },
        workspaceRoot: tmpDir,
        targetDirectory: 'src/core/parser',
      });
      svc.run(tAuto.id, 'autopilot');
      await svc.settled();

      const tHuman = svc.create('godlion', {
        title: 'Add unit test for logger',
        description: 'Cover edge cases in logger.',
        status: 'todo',
        assignee: { kind: 'team' },
        workspaceRoot: tmpDir,
        targetDirectory: 'src/core/logger',
      });
      svc.run(tHuman.id, 'human');
      await svc.settled();

      expect(launched).toHaveLength(2);
      expect(launched[0].fastPath).toBe(true);
      expect(launched[0].assignee).toEqual({ kind: 'agent', agentId: 'software-engineer' });
      expect(launched[1].fastPath).toBeUndefined();
      expect(launched[1].assignee).toBeUndefined();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('bounded worker_threads offload for log_sanitizer and hashing', () => {
  afterEach(() => clearDynamicSecrets());
  afterAll(async () => {
    await shutdownWorkerOffload();
  });

  it('redacts secrets and preserves numeric token metrics inside a worker thread', async () => {
    registerDynamicSecret('super-secret-runtime-val-999');
    const payload = {
      message: 'Auth failed for sk-1234567890abcdefghij and super-secret-runtime-val-999',
      authorization: 'Bearer eyJhbGciOi.eyJzdWIiOi.sig12345',
      tokenCount: 4096,
      nested: {
        dbUrl: 'postgres://admin:topsecret@localhost:5432/app',
        promptTokens: 1024,
      },
    };

    const sanitized = await sanitizePayloadAsync(payload, { forceWorker: true });
    expect(sanitized.message).toContain('sk-[REDACTED_KEY]');
    expect(sanitized.message).toContain('[REDACTED_SECRET]');
    expect(sanitized.authorization).toBe('[REDACTED]');
    expect(sanitized.tokenCount).toBe(4096);
    expect(sanitized.nested.dbUrl).toBe('postgres://admin:[REDACTED_PASSWORD]@localhost:5432/app');
    expect(sanitized.nested.promptTokens).toBe(1024);
  });

  it('hashes large payloads in worker threads matching synchronous SHA-256 and respects maxWorkers', async () => {
    const big = 'payload-line-'.repeat(2000);
    const expected = createHash('sha256').update(big).digest('hex');

    const results = await Promise.all([
      hashSha256Async(big, { forceWorker: true }),
      hashSha256Async(big, { forceWorker: true }),
      hashSha256Async(big, { forceWorker: true }),
      hashSha256Async(big, { forceWorker: true }),
    ]);

    for (const digest of results) {
      expect(digest).toBe(expected);
    }
    const stats = getWorkerOffloadStats();
    expect(stats.activeWorkers).toBeLessThanOrEqual(stats.maxWorkers);
    expect(stats.completed).toBeGreaterThanOrEqual(4);
  });
});
