import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Entity, resetEntityForTesting } from '../src/core/entity/index.js';
import { AUTO_EXECUTE_MIN_PASS_RATE, ideationSettings, mayAutoExecute } from '../src/core/entity/ideation.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';

describe('ideationSettings', () => {
  it('is off unless both switches are set', () => {
    expect(ideationSettings({})).toEqual({ enabled: false, autoExecute: false });
    expect(ideationSettings({ PIPELINE_IDLE_WORK: '1' } as any)).toEqual({ enabled: true, autoExecute: false });
    expect(ideationSettings({ PIPELINE_IDLE_WORK: '0', PIPELINE_IDLE_AUTO_EXECUTE: 'on' } as any)).toEqual({ enabled: false, autoExecute: true });
  });
});

describe('mayAutoExecute', () => {
  const on = { enabled: true, autoExecute: true };
  it('needs the switch and a healthy gate pass rate', () => {
    expect(mayAutoExecute(on, 100)).toBe(true);
    expect(mayAutoExecute(on, AUTO_EXECUTE_MIN_PASS_RATE)).toBe(true);
    expect(mayAutoExecute(on, AUTO_EXECUTE_MIN_PASS_RATE - 1)).toBe(false);
    expect(mayAutoExecute({ enabled: true, autoExecute: false }, 100)).toBe(false);
  });
});

describe('Entity ideation never builds on its own', () => {
  const saved = { work: process.env.PIPELINE_IDLE_WORK, exec: process.env.PIPELINE_IDLE_AUTO_EXECUTE };
  const report = { status: 'EXECUTED_SUCCESSFULLY', summary: '1. Add a retry to the sync job (src/sync): it drops writes on a timeout.' };

  const setup = () => {
    const submit = vi.fn(async () => report);
    const create = vi.fn();
    const directory: any = { get: vi.fn(() => ({ service: { submit } })), defaultName: () => 'godlion', names: () => ['godlion'] };
    const entity = new Entity({ directory, board: { create, snapshot: () => ({ tasks: [] }) } as any });
    return { submit, create, entity };
  };

  beforeEach(() => {
    resetEntityForTesting();
    // No run history of its own: the pass rate must not depend on the real db/improvement.db
    useImprovementStore(new ImprovementStore(':memory:'));
    delete process.env.PIPELINE_IDLE_WORK;
    delete process.env.PIPELINE_IDLE_AUTO_EXECUTE;
  });
  afterEach(() => {
    for (const [key, value] of [['PIPELINE_IDLE_WORK', saved.work], ['PIPELINE_IDLE_AUTO_EXECUTE', saved.exec]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEntityForTesting();
  });

  it('runs the read-only route by default and files the proposals in the Backlog', async () => {
    const { submit, create, entity } = setup();
    await entity.ideate();

    const initiative = (submit.mock.calls[0] as any[])[0];
    expect(initiative.executionArchetype).toBe('READ_ONLY_INQUIRY');
    expect(initiative.description).toContain('read-only');
    expect(create).toHaveBeenCalledTimes(1);
    const [app, card, by] = create.mock.calls[0] as any[];
    expect(app).toBe('godlion');
    expect(card.status).toBe('backlog');
    expect(card.description).toContain('retry to the sync job');
    expect(by).toEqual({ origin: 'agent', createdBy: 'agent:ideation' });
  });

  it('files nothing when the analyst did not finish', async () => {
    const { submit, create, entity } = setup();
    submit.mockResolvedValueOnce({ status: 'FAILED_EXECUTION', summary: 'partial' } as any);
    await entity.ideate();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the full pipeline only when PIPELINE_IDLE_AUTO_EXECUTE is on', async () => {
    process.env.PIPELINE_IDLE_AUTO_EXECUTE = '1';
    const { submit, create, entity } = setup();
    await entity.ideate();

    const initiative = (submit.mock.calls[0] as any[])[0];
    expect(initiative.executionArchetype).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('stays read-only while the quality gate is rejecting runs, even with PIPELINE_IDLE_AUTO_EXECUTE on', async () => {
    process.env.PIPELINE_IDLE_AUTO_EXECUTE = '1';
    const store = new ImprovementStore(':memory:');
    useImprovementStore(store);
    const run = (gatePassed: boolean) =>
      store.recordRun({ initiativeId: `i-${Math.random()}`, profile: 'godlion', workspace: '/w', archetype: 'FULL', activeAgents: [], status: gatePassed ? 'EXECUTED_SUCCESSFULLY' : 'FAILED_EXECUTION', gatePassed, durationMs: 1 });
    run(true);
    run(false);
    run(false);

    const { submit, create, entity } = setup();
    await entity.ideate();

    const initiative = (submit.mock.calls[0] as any[])[0];
    expect(initiative.executionArchetype).toBe('READ_ONLY_INQUIRY');
    expect(create).toHaveBeenCalledTimes(1);
  });

  describe('on its own idle clock', () => {
    // Each idle tick runs one due routine; a minute apart (inside every cooldown) they run once each, in turn: dream, patrol, reflect, ideate, orient
    const tickThrough = async (switchOn: boolean) => {
      if (switchOn) process.env.PIPELINE_IDLE_WORK = '1';
      // A fresh workspace: no run history, so reflection has nothing to work on
      useImprovementStore(new ImprovementStore(':memory:'));
      let now = 10_000_000;
      const submit = vi.fn(async () => report);
      const directory: any = { get: vi.fn(() => ({ service: { submit } })), defaultName: () => 'godlion', names: () => ['godlion'] };
      const entity = new Entity({ directory, board: { create: vi.fn(), snapshot: () => ({ tasks: [] }) } as any, now: () => now });
      for (let i = 0; i < 8; i++) {
        await entity.idle();
        now += 60_000;
      }
      return submit.mock.calls.map((c) => (c as any[])[0]?.title);
    };
    const modelRoutines = ['Autonomic Proactive Ideation', 'What is the structure, purpose, and technology stack of this workspace?'];

    it('runs no model routine (reflect, ideate, orient) unless PIPELINE_IDLE_WORK is on', async () => {
      expect(await tickThrough(false)).toEqual([]);
    });

    it('reaches ideate and orient on a fresh workspace, where reflect has no history to work on and steps aside', async () => {
      const titles = await tickThrough(true);
      for (const title of modelRoutines) expect(titles).toContain(title);
    });
  });
});
