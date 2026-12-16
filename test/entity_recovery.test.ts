import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Entity, resetEntityForTesting, computeNeuralCoherence } from '../src/core/entity/index.js';
import { canRunProactiveIdeation, tailLines, verifyWorkspace } from '../src/core/entity/recovery.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { setVerificationExecutor } from '../src/core/runtime/tools.js';

const FIVE_MIN = 5 * 60 * 1000;

function failedRun(store: ImprovementStore, workspace: string, id: string): void {
  store.recordRun({
    initiativeId: id,
    profile: 'test',
    workspace,
    archetype: 'bugfix',
    activeAgents: ['software-engineer'],
    status: 'FAILED_EXECUTION',
    gatePassed: false,
    durationMs: 1000,
  });
}

const typeError = () =>
  Object.assign(new Error('Command failed: pnpm run typecheck'), { code: 2, stdout: 'src/a.ts(1,1): error TS2304: Cannot find name x.', stderr: '' });

describe('Entity recovery: a trauma is settled by a check, not by text', () => {
  let workspace: string;
  let store: ImprovementStore;
  let lessons: LessonStore;
  let now: number;

  const make = (extra: Partial<ConstructorParameters<typeof Entity>[0]> = {}) => new Entity({ now: () => now, ...extra });

  beforeEach(() => {
    resetEntityForTesting();
    workspace = mkdtempSync(path.join(tmpdir(), 'recovery-'));
    writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }));
    store = new ImprovementStore(':memory:');
    useImprovementStore(store);
    lessons = new LessonStore(':memory:');
    useLessonStore(lessons);
    now = 1_000_000;
  });

  afterEach(() => {
    setVerificationExecutor(null);
    resetEntityForTesting();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('clears the failures only after the workspace check passes, and keeps a lesson', async () => {
    failedRun(store, workspace, 'a');
    failedRun(store, workspace, 'b');
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(2);
    setVerificationExecutor(async () => ({ stdout: '', stderr: '' }));

    const entity = make();
    const check = await entity.recover();

    expect(check?.status).toBe('passed');
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(0);
    expect(entity.getVitals().quarantine).toBeUndefined();
    expect(lessons.recent(workspace, 5).some((l) => l.outcome === 'recovered')).toBe(true);
  });

  it('holds the workspace when the check fails: alert, Autopilot off, evidence kept, failures still counted', async () => {
    failedRun(store, workspace, 'a');
    setVerificationExecutor(async () => {
      throw typeError();
    });
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const suspendAutopilot = vi.fn();
    const entity = make({ alerts, suspendAutopilot });

    const check = await entity.recover();

    expect(check?.status).toBe('failed');
    const vitals = entity.getVitals();
    expect(vitals.state).toBe('ALERT');
    expect(vitals.quarantine).toMatchObject({ command: 'npm run typecheck', exitCode: 2, workspace });
    expect(vitals.quarantine?.outputTail).toContain('error TS2304');
    expect(vitals.quarantine?.reason).toContain('exit 2');
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(1);
    expect(suspendAutopilot).toHaveBeenCalledTimes(1);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(alerts.raise.mock.calls[0][0]).toMatchObject({ kind: 'workspace_quarantined', severity: 'critical' });
    expect(lessons.recent(workspace, 5).some((l) => l.outcome === 'failed' && l.text.includes('error TS2304'))).toBe(true);
  });

  it('falls back to switching the board setting off when no Autopilot hook is attached', async () => {
    failedRun(store, workspace, 'a');
    setVerificationExecutor(async () => {
      throw typeError();
    });
    const boardStore: any = { running: () => [], settings: () => ({ autopilotEnabled: true }), saveSettings: vi.fn() };
    const entity = make({ store: boardStore });

    await entity.recover();

    expect(boardStore.saveSettings).toHaveBeenCalledWith({ autopilotEnabled: false });
  });

  it('does not alert again on a repeat failure, and re-checks only after the cooldown', async () => {
    failedRun(store, workspace, 'a');
    const executor = vi.fn(async () => {
      throw typeError();
    });
    setVerificationExecutor(executor);
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const entity = make({ alerts, suspendAutopilot: vi.fn() });

    await entity.recover();
    now += 60_000;
    expect(await entity.recover()).toBeNull();
    expect(executor).toHaveBeenCalledTimes(1);

    now += FIVE_MIN;
    await entity.recover();
    expect(executor).toHaveBeenCalledTimes(2);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
  });

  it('lifts the hold, and the alert, when a later check passes', async () => {
    failedRun(store, workspace, 'a');
    let healthy = false;
    setVerificationExecutor(async () => {
      if (!healthy) throw typeError();
      return { stdout: '', stderr: '' };
    });
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const entity = make({ alerts, suspendAutopilot: vi.fn() });
    await entity.recover();
    expect(entity.getVitals().quarantine).toBeDefined();

    healthy = true;
    now += FIVE_MIN + 1;
    const check = await entity.recover();

    expect(check?.status).toBe('passed');
    expect(entity.getVitals().quarantine).toBeUndefined();
    expect(entity.getVitals().state).toBe('AWAKE');
    expect(alerts.resolve).toHaveBeenCalledWith('workspace-quarantine');
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(0);
  });

  it('refuses to ideate or reflect while held', async () => {
    failedRun(store, workspace, 'a');
    setVerificationExecutor(async () => {
      throw typeError();
    });
    const submit = vi.fn();
    const directory: any = { get: vi.fn(() => ({ service: { submit } })), defaultName: () => 'default', names: () => ['default'] };
    const entity = make({ directory, suspendAutopilot: vi.fn() });
    await entity.recover();

    await entity.ideate();
    await entity.reflect();

    expect(submit).not.toHaveBeenCalled();
    expect(entity.getVitals().routines.ideate.status).toBe('idle');
  });

  it('does not wake from a dream, or from a quiet spell, while held', async () => {
    failedRun(store, workspace, 'a');
    setVerificationExecutor(async () => {
      throw typeError();
    });
    const entity = make({ suspendAutopilot: vi.fn() });
    await entity.recover();

    await entity.dream();
    expect(entity.getVitals().state).toBe('ALERT');

    now += 10 * 60 * 1000;
    await entity.pulse();
    expect(entity.getVitals().state).toBe('ALERT');
  });

  it('the operator can lift the hold', async () => {
    failedRun(store, workspace, 'a');
    setVerificationExecutor(async () => {
      throw typeError();
    });
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const entity = make({ alerts, suspendAutopilot: vi.fn() });
    await entity.recover();

    entity.resetCoherence();

    expect(entity.getVitals().quarantine).toBeUndefined();
    expect(entity.getVitals().state).toBe('AWAKE');
    expect(alerts.resolve).toHaveBeenCalledWith('workspace-quarantine');
  });

  it('a workspace with nothing to run proves nothing: no hold, failures stay counted', async () => {
    rmSync(path.join(workspace, 'package.json'));
    failedRun(store, workspace, 'a');
    const entity = make();

    const check = await entity.recover();

    expect(check?.status).toBe('unverifiable');
    expect(entity.getVitals().quarantine).toBeUndefined();
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(1);
  });

  it('does nothing when no failure is outstanding', async () => {
    const executor = vi.fn(async () => ({ stdout: '', stderr: '' }));
    setVerificationExecutor(executor);
    expect(await make().recover()).toBeNull();
    expect(executor).not.toHaveBeenCalled();
  });
});

describe('recovery helpers', () => {
  it('keeps the last 50 lines of output', () => {
    const text = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n');
    const tail = tailLines(text).split('\n');
    expect(tail).toHaveLength(50);
    expect(tail[0]).toBe('line 31');
    expect(tail.at(-1)).toBe('line 80');
  });

  it('gates ideation on the hold and on alert', () => {
    expect(canRunProactiveIdeation({ state: 'AWAKE', quarantined: false })).toBe(true);
    expect(canRunProactiveIdeation({ state: 'AWAKE', quarantined: true })).toBe(false);
    expect(canRunProactiveIdeation({ state: 'ALERT', quarantined: false })).toBe(false);
  });

  it('verifyWorkspace honours AUTO_VERIFY=0 and explicit commands', async () => {
    const off = await verifyWorkspace({ workspace: '.', env: { AUTO_VERIFY: '0' } as NodeJS.ProcessEnv });
    expect(off.status).toBe('unverifiable');

    setVerificationExecutor(async () => ({ stdout: '', stderr: '' }));
    try {
      const ok = await verifyWorkspace({ workspace: tmpdir(), commands: ['npm run typecheck'] });
      expect(ok.status).toBe('passed');
    } finally {
      setVerificationExecutor(null);
    }
  });
});
