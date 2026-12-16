import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentLibrary } from '../src/core/pipelines/agents.js';
import { PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE } from '../src/core/board/planner_agent.js';
import { GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE } from '../src/core/board/goal_planner_agent.js';
import { parseAgentDefinition } from '../src/profiles/shared/agent_format.js';
import { Entity, computeNeuralCoherence, MonologueStream } from '../src/core/entity/index.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { DaemonApi } from '../src/ui/services/daemonApi.js';
import { ChannelsApi } from '../src/ui/services/channelsApi.js';
import { setApiBase } from '../src/ui/services/apiClient.js';


describe('the built-in planners always load', () => {
  it('declares the tools the loader requires, and the model resolves instead of being the word "gemini"', async () => {
    for (const [name, source] of [
      [PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE],
      [GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE],
    ]) {
      const def = parseAgentDefinition(source, `${name} (built in)`);
      expect(def.tools.length).toBeGreaterThan(0);
      expect(def.model).toBe('inherit');
    }
    const library = new AgentLibrary();
    library.configure({ model: () => 'test-model' });
    const { FunctionTool } = await import('@google/adk');
    for (const name of ['read_workspace_file', 'list_workspace_directory']) {
      library.registerTool(name, new FunctionTool({ name, description: name, execute: async () => ({}) }));
    }
    expect(() => library.loadSource(PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE)).not.toThrow();
    expect(() => library.loadSource(GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE)).not.toThrow();
  });
});

describe('the shipped profiles load, including the archetype that switches approval off', () => {
  it('builds serafort and godlion (their pipeline.yaml files parse)', async () => {
    const { godlion, serafort } = await import('./support/apps.js');
    expect(serafort.id).toBe('serafort');
    expect(godlion.id).toBe('godlion');
    const plan = serafort.resolveExecutionPlan({ initiativeId: 'i-1', title: 'Charter', description: 'A server-run initiative that runs through the real pipeline', requestedBy: 'tester' });
    expect(plan.archetype).toBeTruthy();
  });
});

describe('the UI reads the answers the server really gives', () => {
  afterEach(() => vi.restoreAllMocks());
  const answer = (body: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

  it('a poll answers with results keyed by source; the client hands back a list', async () => {
    setApiBase('http://x/api');
    answer({ ok: true, results: { github: { sourceId: 'github', itemsFound: 2, tasksCreated: 1, durationMs: 5, timestamp: 1 } } });
    const res = await DaemonApi.triggerPoller();
    expect(Array.isArray(res.results)).toBe(true);
    expect(res.results.flatMap((r) => [r.tasksCreated])).toEqual([1]);
  });

  it('the channel overview lists adapters; the client counts them', async () => {
    setApiBase('http://x/api');
    answer({ adapters: [{ id: 'slack', name: 'Slack', connected: true }, { id: 'web', name: 'Web', connected: false }], messageCount: 4, lastActivityAt: null });
    const overview = await ChannelsApi.getOverview();
    expect(overview?.channelsCount).toBe(2);
    expect(overview?.channels.map((c) => c.id)).toEqual(['slack', 'web']);
  });
});

describe('Reset acknowledges earlier failures and keeps the history', () => {
  let store: ImprovementStore;
  const run = (n: number, status: string) =>
    store.recordRun({ initiativeId: `i${n}`, profile: 'p', workspace: '/w', archetype: 'a', activeAgents: [], status, gatePassed: status === 'ok', durationMs: 1 });
  beforeEach(() => {
    store = new ImprovementStore(':memory:');
    useImprovementStore(store);
  });

  it('puts an ALERT entity back to AWAKE, counts only newer runs, and deletes nothing', () => {
    let now = 1_000_000;
    const entity = new Entity({ monologue: new MonologueStream(), now: () => now });
    for (let n = 0; n < 3; n++) run(n, 'FAILED_EXECUTION');
    expect(computeNeuralCoherence()).toMatchObject({ unresolvedTraumas: 3, healthStatus: 'UNHEALTHY' });

    const { acknowledged } = entity.resetCoherence();
    expect(acknowledged).toBe(3);
    expect(computeNeuralCoherence()).toMatchObject({ unresolvedTraumas: 0, healthStatus: 'HEALTHY', qualityGatePassRate: 100, zeroTrustRiskIndex: expect.any(Number) });
    expect(store.recentRunsAll(50)).toHaveLength(3); // the history is still there

    // a failure after the reset counts again
    now += 1000;
    run(9, 'FAILED_EXECUTION');
    expect(computeNeuralCoherence().unresolvedTraumas).toBe(1);
  });

  it('survives a restart of the store (the baseline is kept in the file)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-'));
    const file = path.join(dir, 'improvement.db');
    try {
      const first = new ImprovementStore(file);
      useImprovementStore(first);
      store = first;
      run(1, 'FAILED_EXECUTION');
      new Entity({ monologue: new MonologueStream() }).resetCoherence();
      first.close?.();
      const second = new ImprovementStore(file);
      useImprovementStore(second);
      expect(computeNeuralCoherence().unresolvedTraumas).toBe(0);
      second.close?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
