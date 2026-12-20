import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireServerLease,
  readServerLease,
  releaseServerLease,
} from '../../src/core/server/lease.js';
import { createDrainController } from '../../src/core/server/http_dispatch.js';
import { diagnoseRun, type RunDiagnosis } from '../../src/cli/commands/runs_diagnose.js';
import { runCli } from '../../src/cli/index.js';
import { EXIT_CODE, type CliEnvelope, type CliIO } from '../../src/cli/contracts.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentp-sliceb-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Slice B: Lease, Drain Controller & runs diagnose', () => {
  it('acquires, verifies, detects stale lease, and releases by instanceId', () => {
    const dir = makeTempDir();
    const env: NodeJS.ProcessEnv = { PIPELINE_DB_DIR: dir };

    const lease = acquireServerLease({ port: 8787, command: 'test' }, env);
    const live = readServerLease(env);
    expect(live.alive).toBe(true);
    expect(live.stale).toBe(false);
    expect(live.lease?.pid).toBe(process.pid);
    expect(live.lease?.port).toBe(8787);

    // Wrong instanceId does not release another owner's lease
    expect(releaseServerLease('wrong-instance', env)).toBe(false);
    expect(readServerLease(env).lease?.instanceId).toBe(lease.instanceId);

    // Correct instanceId releases cleanly
    expect(releaseServerLease(lease.instanceId, env)).toBe(true);
    expect(readServerLease(env).lease).toBeNull();

    // Dead PID is marked stale and can be overwritten
    acquireServerLease({ port: 8787, pid: 99999999, force: true }, env);
    const stale = readServerLease(env);
    expect(stale.stale).toBe(true);
    expect(stale.alive).toBe(false);
    const replaced = acquireServerLease({ port: 8788 }, env);
    expect(replaced.pid).toBe(process.pid);
  });

  it('DrainController waits for in-flight requests and fires onDrainReady once', async () => {
    let drainedCalls = 0;
    const controller = createDrainController(() => {
      drainedCalls++;
    });

    controller.trackRequestStart();
    expect(controller.activeRequests).toBe(1);
    const state = controller.beginDrain(2_000);
    expect(state.draining).toBe(true);
    expect(controller.draining).toBe(true);
    expect(drainedCalls).toBe(0);

    controller.trackRequestEnd();
    expect(controller.activeRequests).toBe(0);
    expect(drainedCalls).toBe(1);
  });

  it('diagnoseRun correlates repeats, loop breakers, LocalLLM 500s, JSON repair failures, and empty diffs', () => {
    const pipelineLog = [
      '[Scorecard] gate=FAIL repeats=32/40 tool_failed=22/40',
      '[Agent] Loop breaker triggered after identical read_file calls',
      '[Guard] REFUSAL CIRCUIT BREAKER tripped',
      '[Tool] write_workspace_file JSON repair failed with HTTP 500',
      '[LocalLLM] status=500 upstream model error',
      '[Git] Run finished with empty diff (0 files changed)',
    ].join('\n');

    const result = diagnoseRun({ runId: 'run-42', pipelineLogText: pipelineLog });
    expect(result.gatePassed).toBe(false);
    expect(result.metrics.repeatRatePct).toBe(80);
    expect(result.metrics.loopBreakerHits).toBe(1);
    expect(result.metrics.refusalBreakerHits).toBe(1);
    expect(result.metrics.localLlm500Count).toBeGreaterThanOrEqual(1);
    expect(result.metrics.jsonRepairFailureCount).toBe(1);
    expect(result.metrics.emptyDiffDetected).toBe(true);

    const codes = new Set(result.findings.map((f) => f.code));
    expect(codes.has('HIGH_REPEAT_RATE')).toBe(true);
    expect(codes.has('LOOP_BREAKER')).toBe(true);
    expect(codes.has('REFUSAL_BREAKER')).toBe(true);
    expect(codes.has('LOCAL_LLM_500')).toBe(true);
    expect(codes.has('JSON_REPAIR_FAILURE')).toBe(true);
    expect(codes.has('EMPTY_DIFF')).toBe(true);
  });

  it('agentp runs diagnose --log <file> --json returns EXIT_CODE.GATE_OR_ROLLBACK (5) on critical findings', async () => {
    const dir = makeTempDir();
    const logFile = join(dir, 'pipeline.log');
    writeFileSync(logFile, '[Scorecard] gate=FAIL repeats=20/40\n[Agent] Loop breaker hit\n', 'utf8');

    let out = '';
    const io: CliIO = {
      stdout: { write: (c: string) => { out += c; return true; }, isTTY: false },
      stderr: { write: () => true, isTTY: false },
      env: { ...process.env, PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'off' },
      cwd: dir,
    };

    const code = await runCli(['runs', 'diagnose', 'run-99', '--log', logFile, '--json'], io);
    expect(code).toBe(EXIT_CODE.GATE_OR_ROLLBACK);
    const envelope = JSON.parse(out) as CliEnvelope<RunDiagnosis>;
    expect(envelope.ok).toBe(false);
    expect(envelope.exitCode).toBe(5);
    expect(envelope.data?.runId).toBe('run-99');
    expect(envelope.data?.findings.some((f) => f.code === 'LOOP_BREAKER')).toBe(true);
  });

  it('agentp doctor --local --json emits valid JSON envelope', async () => {
    const dir = makeTempDir();
    let out = '';
    const io: CliIO = {
      stdout: { write: (c: string) => { out += c; return true; }, isTTY: false },
      stderr: { write: () => true, isTTY: false },
      env: { ...process.env, PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'off' },
      cwd: dir,
    };

    const code = await runCli(['doctor', '--local', '--json'], io);
    expect(code).toBe(EXIT_CODE.OK);
    const envelope = JSON.parse(out) as CliEnvelope<{ healthy: boolean; checks: unknown[] }>;
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.healthy).toBe(true);
    expect(Array.isArray(envelope.data?.checks)).toBe(true);
  });
});
