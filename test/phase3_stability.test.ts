import { describe, it, expect, beforeEach, afterEach } from 'vitest';
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { NodeContext } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import {
  ServiceError,
  defaultServiceErrorCode,
  isServiceError,
  toServiceError,
} from '../src/core/execution/errors.js';
import {
  CHECKPOINT_STATE_KEY,
  readCheckpoint,
  saveStageCheckpoint,
  type StageCheckpoint,
} from '../src/core/pipelines/checkpoint.js';
import {
  SuspendedRunDB,
  deserializeRunStore,
  serializeRunStore,
} from '../src/core/server/suspended_runs.js';
import { createWorkflowHost } from '../src/core/app/host.js';
import { HopCapExceededError, runWorkflow } from '../src/core/pipelines/engine.js';
import { loadWorkflows } from '../src/core/pipelines/workflows.js';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3-ws-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('ServiceError standardization', () => {
  it('derives structured codes, retryable flags, details, and JSON serialization', () => {
    const notFound = new ServiceError(404, 'Task not found');
    expect(notFound.code).toBe('NOT_FOUND');
    expect(notFound.retryable).toBe(false);
    expect(notFound.toJSON()).toEqual({
      error: 'Task not found',
      code: 'NOT_FOUND',
      status: 404,
      retryable: false,
    });

    const rateLimited = new ServiceError(429, 'Budget exhausted', {
      details: { limitUsd: 5 },
    });
    expect(rateLimited.code).toBe('RATE_LIMITED');
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.toJSON().details).toEqual({ limitUsd: 5 });

    const wrapped = toServiceError(new Error('boom'), 502);
    expect(isServiceError(wrapped)).toBe(true);
    expect(wrapped.status).toBe(502);
    expect(wrapped.code).toBe(defaultServiceErrorCode(502));
    expect(wrapped.retryable).toBe(true);
    expect(toServiceError(notFound)).toBe(notFound);
  });
});

describe('atomic checkpoint integrity and crash recovery', () => {
  it('writes versioned SHA-256 checkpoints and rejects tampered state safely', async () => {
    const state = new Map<string, unknown>();
    const ctx = {
      runId: 'run-integrity-1',
      state: {
        get: (k: string) => state.get(k),
        set: (k: string, v: unknown) => {
          state.set(k, v);
        },
      },
    } as unknown as NodeContext;

    await saveStageCheckpoint(ctx, 'INIT-INT-1', 'wf_demo', 'stage_a', { ok: true }, 42);
    const saved = readCheckpoint(ctx, 'INIT-INT-1', 'wf_demo');
    expect(saved).toBeDefined();
    expect(saved?.version).toBe(1);
    expect(typeof saved?.checksum).toBe('string');
    expect(saved?.completedStages.stage_a.output).toEqual({ ok: true });

    // Tamper with the stored output without updating the checksum -> readCheckpoint returns undefined
    const raw = state.get(CHECKPOINT_STATE_KEY('INIT-INT-1')) as StageCheckpoint;
    raw.completedStages.stage_a.output = { ok: false, tampered: true };
    expect(readCheckpoint(ctx, 'INIT-INT-1', 'wf_demo')).toBeUndefined();
  });

  it('detects corrupted SuspendedRunDB payloads via checksum without crashing startup', () => {
    const db = new SuspendedRunDB(':memory:');
    const scoped = db.scoped('demo-app');
    const store = {
      initiative: { initiativeId: 'INIT-SR-1' },
      state: new Map<string, unknown>([['k', 'v']]),
      memo: new Map<string, string>([['m', '1']]),
      createdAt: 1700000000000,
    };

    const serialized = serializeRunStore(store);
    expect(deserializeRunStore(serialized).initiative).toEqual({ initiativeId: 'INIT-SR-1' });

    // Tamper with checksum
    const parsed = JSON.parse(serialized);
    parsed.initiative = { initiativeId: 'INIT-TAMPERED' };
    expect(() => deserializeRunStore(JSON.stringify(parsed))).toThrow(/checksum mismatch/i);

    // Transactional save & load works cleanly
    scoped.save('INIT-SR-1', store);
    const loaded = scoped.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe('INIT-SR-1');
    db.close();
  });
});

describe('pipeline engine branching and hop-cap limits', () => {
  it('routes through multi-way branch cases and default branch', async () => {
    const wfDir = path.join(workspace, 'workflows');
    const dir = path.join(wfDir, 'branch_wf', 'prompts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'p.md'), 'Run stage');
    fs.writeFileSync(
      path.join(wfDir, 'branch_wf', 'pipeline.yaml'),
      [
        'request:',
        '  id: initiativeId',
        'max_hops: 10',
        'stages:',
        '  fast_path:',
        '    agent: worker',
        '    prompt: p',
        '    output: "fast:{{ reply }}"',
        '  deep_path:',
        '    agent: worker',
        '    prompt: p',
        '    output: "deep:{{ reply }}"',
        '  fallback_path:',
        '    agent: worker',
        '    prompt: p',
        '    output: "default:{{ reply }}"',
        'flow:',
        '  - branch:',
        '      cases:',
        '        - label: fast',
        '          when: "request.mode == \'fast\'"',
        '          steps:',
        '            - stage: fast_path',
        '            - finish: fast_done',
        '        - label: deep',
        '          when: "request.mode == \'deep\'"',
        '          steps:',
        '            - stage: deep_path',
        '            - finish: deep_done',
        '      default:',
        '        - stage: fallback_path',
        '        - finish: default_done',
        'results:',
        '  fast_done:',
        '    value:',
        '      route: fast',
        '      out: "{{ stages.fast_path }}"',
        '      hops: "{{ run.hops }}"',
        '  deep_done:',
        '    value:',
        '      route: deep',
        '      out: "{{ stages.deep_path }}"',
        '      hops: "{{ run.hops }}"',
        '  default_done:',
        '    value:',
        '      route: default',
        '      out: "{{ stages.fallback_path }}"',
        '      hops: "{{ run.hops }}"',
      ].join('\n')
    );

    const agents = new Map<string, any>([['worker', { name: 'WorkerAgent' }]]);
    const def = loadWorkflows(agents, wfDir).get('branch_wf')!;
    const host = createWorkflowHost();

    const makeCtx = () => {
      const state = new Map<string, unknown>();
      return {
        runId: 'run-branch',
        state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => state.set(k, v) },
        runNode: async (target: { name?: string }) => ({ output: target.name ?? 'ok' }),
      } as unknown as NodeContext;
    };

    const r1 = (await runWorkflow(makeCtx(), def, { initiativeId: 'B1', mode: 'fast' }, host)) as any;
    expect(r1).toEqual({ route: 'fast', out: 'FastPathNode', hops: 2 });

    const r2 = (await runWorkflow(makeCtx(), def, { initiativeId: 'B2', mode: 'deep' }, host)) as any;
    expect(r2).toEqual({ route: 'deep', out: 'DeepPathNode', hops: 2 });

    const r3 = (await runWorkflow(makeCtx(), def, { initiativeId: 'B3', mode: 'other' }, host)) as any;
    expect(r3).toEqual({ route: 'default', out: 'FallbackPathNode', hops: 2 });
  });

  it('throws HopCapExceededError when a workflow exceeds max_hops', async () => {
    const wfDir = path.join(workspace, 'workflows');
    const dir = path.join(wfDir, 'hop_wf', 'prompts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'p.md'), 'Run stage');
    fs.writeFileSync(
      path.join(wfDir, 'hop_wf', 'pipeline.yaml'),
      [
        'request:',
        '  id: initiativeId',
        'max_hops: 3',
        'stages:',
        '  step_stage:',
        '    agent: worker',
        '    prompt: p',
        '    output: "{{ reply }}"',
        'flow:',
        '  - repeat:',
        '      max: "5"',
        '      steps:',
        '        - stage: step_stage',
        '  - finish: done',
        'results:',
        '  done:',
        '    value: "ok"',
      ].join('\n')
    );

    const agents = new Map<string, any>([['worker', { name: 'WorkerAgent' }]]);
    const def = loadWorkflows(agents, wfDir).get('hop_wf')!;
    const host = createWorkflowHost();
    const state = new Map<string, unknown>();
    const ctx = {
      runId: 'run-hop-cap',
      state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => state.set(k, v) },
      runNode: async () => ({ output: 'ok' }),
    } as unknown as NodeContext;

    await expect(runWorkflow(ctx, def, { initiativeId: 'HOP-1' }, host)).rejects.toThrow(HopCapExceededError);
  });
});
