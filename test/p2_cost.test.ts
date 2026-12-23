import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { getRunScope, setRepoPath, setWorkspaceRoot } from '../src/core/index.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { UsageMeter, recordModelUsage } from '../src/core/telemetry/usage_meter.js';
import { costOfUsage, priceTableFromEnv, totalCostUsd } from '../src/core/config/pricing.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { DEFAULT_RUN_MAX_TOKENS, TokenBudgetExceededError, runTokenLimit, summarizeUsage } from '../src/core/server/initiative_service.js';
import { runCostUsd } from '../src/core/board/service.js';
import { isProviderTrouble } from '../src/core/board/failures.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { Entity, resetEntityForTesting } from '../src/core/entity/index.js';
import {
  UNPRODUCTIVE_BACKOFF_MS,
  ROUTINE_COOLDOWN_MS,
  YIELD_WINDOW,
  isUnproductive,
  metaRoutineStore,
  routineDue,
} from '../src/core/entity/routine_policy.js';
import { createInitiativeService } from './support/apps.js';
import { replyFor } from './support/replies.js';

const response = (prompt: number, completion: number, provider?: string) => ({
  usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: completion, totalTokenCount: prompt + completion },
  ...(provider && { customMetadata: { provider } }),
});

describe('the usage meter', () => {
  it('keeps tokens by provider and by agent, and a response that does not say who answered is gemini', () => {
    const meter = new UsageMeter();
    meter.record(response(1000, 100, 'local'), { agent: 'EngineerAgent' });
    meter.record(response(2000, 200), { agent: 'EngineerAgent' });
    meter.record(response(500, 50, 'deepseek'), { agent: 'ReviewerAgent' });

    const s = meter.snapshot();
    expect(s.totalTokens).toBe(3850);
    expect(s.byProvider).toMatchObject({ local: { totalTokens: 1100, calls: 1 }, gemini: { totalTokens: 2200 }, deepseek: { totalTokens: 550 } });
    expect(s.byAgent).toMatchObject({ EngineerAgent: { totalTokens: 3300, calls: 2 }, ReviewerAgent: { totalTokens: 550 } });
  });

  it('reports the difference since a snapshot, per provider', () => {
    const meter = new UsageMeter();
    meter.record(response(100, 0, 'local'));
    const before = meter.snapshot();
    meter.record(response(10, 5, 'local'));
    meter.record(response(7, 3, 'gemini'));
    const d = meter.since(before);
    expect(d.totalTokens).toBe(25);
    expect(d.byProvider).toEqual({ local: { promptTokens: 10, completionTokens: 5, totalTokens: 15, calls: 1 }, gemini: { promptTokens: 7, completionTokens: 3, totalTokens: 10, calls: 1 } });
  });

  it('does not let one run grow the per-agent table without bound', () => {
    const meter = new UsageMeter();
    for (let i = 0; i < 80; i++) meter.record(response(1, 1), { agent: `agent-${i}` });
    expect(Object.keys(meter.snapshot().byAgent!)).toHaveLength(50);
    expect(meter.snapshot().totalTokens).toBe(160);
  });
});

describe('pricing', () => {
  it('makes a local model free and leaves other providers unpriced until a price is set', () => {
    const table = priceTableFromEnv({});
    const cost = costOfUsage({ local: { promptTokens: 9_000_000, completionTokens: 1_000_000, totalTokens: 10_000_000, calls: 5 }, gemini: { promptTokens: 2_000_000, completionTokens: 0, totalTokens: 2_000_000, calls: 2 } }, table);
    expect(cost).toEqual({ pricedUsd: 0, unpricedTokens: 2_000_000 });
    expect(totalCostUsd(cost, 1)).toBe(2);
  });

  it('prices input and output separately when asked', () => {
    const table = priceTableFromEnv({ PIPELINE_PRICE_GEMINI_IN: '0.3', PIPELINE_PRICE_GEMINI_OUT: '2.5' } as any);
    const cost = costOfUsage({ gemini: { promptTokens: 4_000_000, completionTokens: 1_000_000, totalTokens: 5_000_000, calls: 3 } }, table);
    expect(cost.pricedUsd).toBeCloseTo(0.3 * 4 + 2.5, 6);
    expect(cost.unpricedTokens).toBe(0);
  });

  it('takes one price for both directions, and ignores a half-set or invalid one', () => {
    expect(priceTableFromEnv({ PIPELINE_PRICE_DEEPSEEK: '0.5' } as any).deepseek).toEqual({ inUsdPerMTok: 0.5, outUsdPerMTok: 0.5 });
    expect(priceTableFromEnv({ PIPELINE_PRICE_DEEPSEEK_IN: '0.5' } as any).deepseek).toBeUndefined();
    expect(priceTableFromEnv({ PIPELINE_PRICE_DEEPSEEK: 'free' } as any).deepseek).toBeUndefined();
    expect(priceTableFromEnv({ PIPELINE_PRICE_LOCAL: '3' } as any).local).toEqual({ inUsdPerMTok: 3, outUsdPerMTok: 3 });
  });

  it('charges the board by what a run really cost: a local run is free, an old record keeps the flat rate', () => {
    const local = summarizeUsage(
      (() => {
        const m = new UsageMeter();
        m.record(response(30_000_000, 100_000, 'local'));
        return m.snapshot();
      })(),
      {} as any
    );
    expect(runCostUsd(local, 1)).toBe(0);
    expect(runCostUsd({ totalTokens: 5_000_000 }, 1)).toBe(5);
    expect(runCostUsd({ totalTokens: 5_000_000, pricedUsd: 0.5, unpricedTokens: 1_000_000 }, 2)).toBeCloseTo(2.5, 6);
    expect(runCostUsd(undefined, 1)).toBe(0);
  });

  it('lists the agents that spent the most, biggest first', () => {
    const m = new UsageMeter();
    m.record(response(10, 0), { agent: 'small' });
    m.record(response(900, 0), { agent: 'big' });
    m.record(response(90, 0), { agent: 'mid' });
    expect(summarizeUsage(m.snapshot(), {} as any).topAgents?.map((a) => a.agent)).toEqual(['big', 'mid', 'small']);
  });
});

describe('the token limit', () => {
  it('is 60M by default, can be set, and 0 or off removes it', () => {
    expect(runTokenLimit({})).toBe(DEFAULT_RUN_MAX_TOKENS);
    expect(runTokenLimit({ PIPELINE_RUN_MAX_TOKENS: '5000000' } as any)).toBe(5_000_000);
    expect(runTokenLimit({ PIPELINE_RUN_MAX_TOKENS: '0' } as any)).toBeUndefined();
    expect(runTokenLimit({ PIPELINE_RUN_MAX_TOKENS: 'off' } as any)).toBeUndefined();
    expect(runTokenLimit({ PIPELINE_RUN_MAX_TOKENS: 'lots' } as any)).toBe(DEFAULT_RUN_MAX_TOKENS);
  });

  it('stops the run once, at the call that crosses it', () => {
    let aborted = 0;
    const scope = { usage: new UsageMeter(), tokenLimit: 1000, abort: () => void aborted++ } as any;
    runInScope(scope, () => {
      recordModelUsage({ response: response(600, 0), context: { agentName: 'A' } } as any);
      expect(scope.budgetExceeded).toBeUndefined();
      recordModelUsage({ response: response(600, 0), context: { agentName: 'A' } } as any);
      recordModelUsage({ response: response(600, 0), context: { agentName: 'A' } } as any);
    });
    expect(aborted).toBe(1);
    expect(scope.budgetExceeded).toEqual({ limit: 1000, used: 1200 });
  });

  it('does not count local-model tokens toward the limit: they cost nothing', () => {
    let aborted = 0;
    const scope = { usage: new UsageMeter(), tokenLimit: 1000, abort: () => void aborted++ } as any;
    const local = (tokens: number) => response(tokens, 0, 'local');
    runInScope(scope, () => {
      for (let i = 0; i < 5; i++) recordModelUsage({ response: local(600), context: { agentName: 'A' } } as any);
      expect(scope.budgetExceeded).toBeUndefined();
      // paid tokens still count, and the free ones stay in the totals
      recordModelUsage({ response: response(600, 0), context: { agentName: 'A' } } as any);
      recordModelUsage({ response: response(600, 0), context: { agentName: 'A' } } as any);
    });
    expect(aborted).toBe(1);
    expect(scope.budgetExceeded).toEqual({ limit: 1000, used: 1200 });
    expect(scope.usage.snapshot().byProvider.local.totalTokens).toBe(3000);
  });

  it('counts the calls that only ask to look, and what they cost, apart from the rest', () => {
    const meter = new UsageMeter();
    const call = (tokens: number, ...tools: string[]) => ({
      usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: 0, totalTokenCount: tokens },
      content: { parts: tools.map((name) => ({ functionCall: { name, args: {} } })) },
    });
    meter.record(call(1000, 'list_workspace_directory'));
    meter.record(call(2000, 'read_workspace_file', 'read_workspace_file'));
    const baseline = meter.snapshot();
    meter.record(call(3000, 'read_workspace_file', 'write_workspace_file')); // a write among them: not reconnaissance
    meter.record(call(4000)); // a plain answer
    meter.record(call(500, 'graphify_query')); // the graph is the alternative to exploring, not exploring
    const totals = meter.snapshot();
    expect(totals).toMatchObject({ reconCalls: 2, reconTokens: 3000, totalTokens: 10500 });
    expect(meter.since(baseline)).toMatchObject({ reconCalls: 0, reconTokens: 0, totalTokens: 7500 });
  });

  it('does nothing without a limit', () => {
    const scope = { usage: new UsageMeter(), abort: () => { throw new Error('should not abort'); } } as any;
    runInScope(scope, () => recordModelUsage({ response: response(10_000_000_000, 0) } as any));
    expect(scope.budgetExceeded).toBeUndefined();
  });

  it('is never read as a provider outage, whatever digits its message holds', () => {
    const err = new TokenBudgetExceededError(60_000_000, 61_429_000);
    expect(err.message).toMatch(/61\.4M/);
    expect(isProviderTrouble(err)).toBe(false);
    // even a message that would match, once it is this error
    const odd = Object.assign(new TokenBudgetExceededError(1, 2), { message: 'rate limit 429 quota' });
    expect(isProviderTrouble(odd)).toBe(false);
  });
});

describe('a run that goes over its limit', () => {
  const saved = process.env.PIPELINE_RUN_MAX_TOKENS;
  let dir: string;
  let store: ImprovementStore;

  beforeEach(async () => {
    process.env.PIPELINE_RUN_MAX_TOKENS = '1000';
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'budget-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
    store = new ImprovementStore(':memory:');
    useImprovementStore(store);
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.PIPELINE_RUN_MAX_TOKENS;
    else process.env.PIPELINE_RUN_MAX_TOKENS = saved;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const initiative = (id: string) => ({
    initiativeId: id,
    title: 'Spend a lot',
    description: 'Every agent turn uses 600 tokens',
    requestedBy: 'tester',
    isHighImpact: false,
    targetDirectory: 'src',
    workspaceRoot: dir,
    fileMutations: [{ filePath: 'src/a.ts', content: 'export const a = 1;' }],
  });

  /** An agent runner whose turns are paid for (600 tokens) and that stops at the run's signal, as a real turn does. */
  const spenderOn = (provider: string) => async (agent: LlmAgent) => {
    if (getRunScope()?.signal?.aborted) throw new RunCancelledError();
    recordModelUsage({ response: response(500, 100, provider), context: { agentName: agent.name } } as any);
    return replyFor(agent.name, `[${agent.name}] ok`);
  };
  const spender = spenderOn('gemini');
  /** The same turns on a local model: free, so they never count toward the limit. */
  const localSpender = spenderOn('local');

  it('is stopped and fails with a message that says why, not as a stop by the operator', async () => {
    const service = createInitiativeService({ runAgent: spender, profile: 'godlion' });
    const error = await service.submit(initiative('init-budget'), () => {}).then(() => undefined, (err) => err);

    expect(error).toBeInstanceOf(TokenBudgetExceededError);
    expect(error.message).toMatch(/Token budget exceeded/);
    expect(service.has('init-budget')).toBe(false);
    // its changes were reverted like any failed run
    await expect(fs.access(path.join(dir, 'src/a.ts'))).rejects.toThrow();

    const [row] = store.recentRunsAll(1);
    expect(row.status).toBe('FAILED_EXECUTION');
    expect(row.error).toMatch(/Token budget exceeded/);
    // the breakdown is kept: who answered, and which agents spent it
    expect(row.usage?.byProvider?.gemini?.totalTokens).toBeGreaterThanOrEqual(1200);
    expect(row.usage?.topAgents?.length).toBeGreaterThan(0);
  });

  it('is not reported as cancelled, and the id can be run again', async () => {
    const service = createInitiativeService({ runAgent: spender, profile: 'godlion' });
    const outcome = await service.submit(initiative('init-budget-2'), () => {}).then(() => 'ok', (err) => err);
    expect(outcome).not.toBeInstanceOf(RunCancelledError);
    process.env.PIPELINE_RUN_MAX_TOKENS = 'off';
    const again = createInitiativeService({ runAgent: spender, profile: 'godlion' });
    expect((await again.submit(initiative('init-budget-2'), () => {})).status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('lets a local run use far more tokens than the limit, records the breakdown, and prices it at nothing', async () => {
    // the limit is still 1000 here: a local run is free, so it is not what the limit is for
    const service = createInitiativeService({ runAgent: localSpender, profile: 'godlion' });
    const report = await service.submit(initiative('init-ok'), () => {});
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.usage?.totalTokens).toBeGreaterThan(1000);
    expect(report.usage?.byProvider?.local?.totalTokens).toBe(report.usage?.totalTokens);
    expect(report.usage?.pricedUsd).toBe(0);
    expect(report.usage?.unpricedTokens).toBe(0);
    expect(runCostUsd(report.usage, 1)).toBe(0);
  });
});

describe('routines that yield nothing', () => {
  const productive = Array(2).fill('productive');
  const empty = (n: number) => Array(n).fill('empty');

  it('are put aside only after a full window of runs with nothing to show, and only the ones that spend model time', () => {
    expect(isUnproductive('ideate', { lastExecutedAt: 1, status: 'completed', outcomes: empty(YIELD_WINDOW - 1) as any })).toBe(false);
    expect(isUnproductive('ideate', { lastExecutedAt: 1, status: 'completed', outcomes: empty(YIELD_WINDOW) as any })).toBe(true);
    expect(isUnproductive('reflect', { lastExecutedAt: 1, status: 'completed', outcomes: [...productive, ...empty(YIELD_WINDOW)] as any })).toBe(true);
    expect(isUnproductive('reflect', { lastExecutedAt: 1, status: 'completed', outcomes: [...empty(YIELD_WINDOW - 1), 'productive'] as any })).toBe(false);
    // dream and patrol are bookkeeping: they cost no tokens
    expect(isUnproductive('dream', { lastExecutedAt: 1, status: 'completed', outcomes: empty(20) as any })).toBe(false);
  });

  it('wait a week before they are tried again', () => {
    const record = { lastExecutedAt: 1_000, status: 'completed' as const, outcomes: empty(YIELD_WINDOW) as any };
    const cooldown = ROUTINE_COOLDOWN_MS.ideate;
    expect(routineDue(record, cooldown, 1_000 + cooldown + 1, 'ideate')).toBe(false);
    expect(routineDue(record, cooldown, 1_000 + UNPRODUCTIVE_BACKOFF_MS + 1, 'ideate')).toBe(true);
    // the same record on a routine that is not tracked is due as usual
    expect(routineDue(record, cooldown, 1_000 + cooldown + 1, 'dream')).toBe(true);
  });

  describe('in the entity', () => {
    const saved = process.env.PIPELINE_IDLE_WORK;
    let improvement: ImprovementStore;
    let now: number;

    const entityWith = (submit: (...a: any[]) => any, alerts?: { raise: any; resolve: any }, board?: any) =>
      new Entity({
        directory: { get: () => ({ service: { submit } }), defaultName: () => 'godlion', names: () => ['godlion'] } as any,
        board,
        routineStore: metaRoutineStore(() => improvement),
        alerts,
        now: () => now,
      });

    beforeEach(() => {
      resetEntityForTesting();
      improvement = new ImprovementStore(':memory:');
      useImprovementStore(improvement);
      now = 1_000_000_000_000;
      delete process.env.PIPELINE_IDLE_WORK;
      for (let i = 0; i < 2; i++) improvement.recordRun({ initiativeId: `r${i}`, profile: 'godlion', workspace: '/w', archetype: 'X', activeAgents: [], status: 'EXECUTED_SUCCESSFULLY', durationMs: 1 });
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.PIPELINE_IDLE_WORK;
      else process.env.PIPELINE_IDLE_WORK = saved;
      resetEntityForTesting();
    });

    it('records an ideation with nothing filed as empty, pauses the routine after a window, and says so once', async () => {
      const alerts = { raise: (() => {}) as any, resolve: (() => {}) as any };
      const raised: any[] = [];
      alerts.raise = (a: any) => void raised.push(a);
      const board = { create: () => {}, snapshot: () => ({ tasks: [] }) };
      // A successful run whose summary has no proposals: the board gets nothing
      const entity = entityWith(async () => ({ status: 'EXECUTED_SUCCESSFULLY', summary: '' }), alerts, board);

      for (let i = 0; i < YIELD_WINDOW; i++) {
        await entity.ideate();
        now += 1000;
      }
      const record = entity.getVitals().routines.ideate;
      expect(record.outcomes).toEqual(Array(YIELD_WINDOW).fill('empty'));
      expect(raised.filter((a) => a.key === 'routine-unproductive:ideate')).toHaveLength(1);

      // remembered by a restarted entity, and still paused
      const again = entityWith(async () => ({ status: 'EXECUTED_SUCCESSFULLY' }), alerts, board).getVitals().routines.ideate;
      expect(isUnproductive('ideate', again)).toBe(true);
    });

    it('counts an ideation that filed a proposal as productive, which keeps the routine going', async () => {
      const board = { create: () => {}, snapshot: () => ({ tasks: [] }) };
      const entity = entityWith(async () => ({ status: 'EXECUTED_SUCCESSFULLY', summary: '1. Add a retry to the sync job: it drops writes.' }), undefined, board);
      for (let i = 0; i < YIELD_WINDOW; i++) {
        await entity.ideate();
        now += 1000;
      }
      expect(entity.getVitals().routines.ideate.outcomes).toEqual(Array(YIELD_WINDOW).fill('productive'));
    });

    it('counts a reflection that left a proposal as productive, and one that left none as empty', async () => {
      const add = () =>
        improvement.addProposal({ level: 1, profile: 'p', target: 'agents/a.md', baseHash: 'h', baseOwn: true, newContent: 'x', rationale: 'r', status: 'pending', findings: [], large: false, changedLines: 1 } as any);
      const entity = entityWith(async () => {
        if (now % 2 === 0) add();
        return { status: 'EXECUTED_SUCCESSFULLY' };
      });
      now = 1_000_000_000_001;
      await entity.reflect(); // odd: nothing proposed
      now = 1_000_000_000_002;
      await entity.reflect(); // even: a proposal
      expect(entity.getVitals().routines.reflect.outcomes).toEqual(['empty', 'productive']);
    });

    it('lets the operator Reset lift the pause and the backoff', async () => {
      const resolved: string[] = [];
      const entity = entityWith(async () => ({ status: 'FAILED_EXECUTION', error: 'x' }), { raise: () => {}, resolve: (k: string) => void resolved.push(k) });
      for (let i = 0; i < 3; i++) await entity.reflect();
      expect(entity.getVitals().routines.reflect.consecutiveFailures).toBe(3);

      entity.resetCoherence();
      const record = entity.getVitals().routines.reflect;
      expect(record.consecutiveFailures).toBeUndefined();
      expect(record.outcomes).toBeUndefined();
      expect(record.lastExecutedAt).toBeNull();
      expect(resolved).toContain('routine-suspended:reflect');
      expect(resolved).toContain('routine-unproductive:ideate');
    });
  });
});
