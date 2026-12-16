import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { getRunScope, setRepoPath, setWorkspaceRoot } from '../src/core/index.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { UsageMeter, recordModelUsage } from '../src/core/telemetry/usage_meter.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { CostCapExceededError } from '../src/core/server/initiative_service.js';
import { isProviderTrouble } from '../src/core/board/failures.js';
import { costLimitOf } from '../src/core/board/input.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

const response = (prompt: number, completion: number, provider?: string) => ({
  usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: completion, totalTokenCount: prompt + completion },
  ...(provider && { customMetadata: { provider } }),
});

describe('the dollar cap on a run approved under a standing permission', () => {
  it('stops the run once, at the call that crosses it, counting cost the way the board books it', () => {
    let aborted = 0;
    // An unpriced provider is charged at the flat rate: a million tokens at $1 a million is a dollar
    const scope = { usage: new UsageMeter(), costLimit: { usd: 1.5, flatUsdPerMTok: 1 }, abort: () => void aborted++ } as any;
    runInScope(scope, () => {
      recordModelUsage({ response: response(1_000_000, 0, 'deepseek'), context: { agentName: 'A' } } as any);
      expect(scope.costExceeded).toBeUndefined();
      recordModelUsage({ response: response(1_000_000, 0, 'deepseek'), context: { agentName: 'A' } } as any);
      recordModelUsage({ response: response(1_000_000, 0, 'deepseek'), context: { agentName: 'A' } } as any);
    });
    expect(aborted).toBe(1);
    expect(scope.costExceeded).toEqual({ limitUsd: 1.5, usedUsd: 2 });
  });

  it('does not count a local model, which costs nothing', () => {
    let aborted = 0;
    const scope = { usage: new UsageMeter(), costLimit: { usd: 0.5, flatUsdPerMTok: 1 }, abort: () => void aborted++ } as any;
    runInScope(scope, () => {
      for (let i = 0; i < 6; i++) recordModelUsage({ response: response(900_000, 0, 'local'), context: { agentName: 'A' } } as any);
    });
    expect(aborted).toBe(0);
    expect(scope.costExceeded).toBeUndefined();
  });

  it('does nothing without a cap', () => {
    const scope = { usage: new UsageMeter(), abort: () => { throw new Error('should not abort'); } } as any;
    runInScope(scope, () => recordModelUsage({ response: response(5_000_000_000, 0, 'deepseek') } as any));
    expect(scope.costExceeded).toBeUndefined();
  });

  it('is its own failure, never read as a provider outage whatever digits it holds', () => {
    const err = new CostCapExceededError(1, 1.43);
    expect(err.message).toMatch(/\$1\.43.*\$1\.00/);
    expect(isProviderTrouble(err)).toBe(false);
    expect(isProviderTrouble(Object.assign(new CostCapExceededError(1, 2), { message: 'rate limit 429 quota' }))).toBe(false);
  });

  it('is asked for by a decision, and only ever as a positive number', () => {
    expect(costLimitOf(2.5, 1)).toEqual({ costLimit: { usd: 2.5, flatUsdPerMTok: 1 } });
    for (const bad of [0, -1, NaN, Infinity, '3', undefined, null]) expect(costLimitOf(bad, 1)).toEqual({});
  });
});

describe('a gated run resumed under a cap', () => {
  let dir: string;
  let improvements: ImprovementStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cap-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
    improvements = new ImprovementStore(':memory:');
    useImprovementStore(improvements);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const initiative = (id: string) => ({
    initiativeId: id,
    title: 'Spend a little',
    description: 'Every agent turn uses 600 tokens',
    requestedBy: 'tester',
    isHighImpact: true,
    targetDirectory: 'src',
    workspaceRoot: dir,
    fileMutations: [{ filePath: 'src/a.ts', content: 'export const a = 1;' }],
  });

  /** Turns that are paid for (600 tokens on an unpriced provider) and stop at the run's signal, as a real turn does. */
  const spender = async (agent: LlmAgent) => {
    if (getRunScope()?.signal?.aborted) throw new RunCancelledError();
    recordModelUsage({ response: response(500, 100, 'deepseek'), context: { agentName: agent.name } } as any);
    return replyFor(agent.name, `[${agent.name}] ok`);
  };

  it('is stopped at the cap and fails with a message that says whose limit it was, its changes reverted', async () => {
    const service = serafort.createInitiativeService({ runAgent: spender, profile: 'serafort' });
    const parked = await service.submit(initiative('init-cap-1'), () => {});
    expect(parked.status).toMatch(/SUSPENDED/);

    // $0.001 is 1,000 tokens at $1 a million; each turn is 600
    const error = await service.decide('init-cap-1', { decision: 'APPROVED', costLimit: { usd: 0.001, flatUsdPerMTok: 1 } }, () => {}).then(() => undefined, (err) => err);
    expect(error).toBeInstanceOf(CostCapExceededError);
    expect(error.message).toMatch(/standing permission/);
    expect(service.has('init-cap-1')).toBe(false);
    await expect(fs.access(path.join(dir, 'src/a.ts'))).rejects.toThrow();
    const [row] = improvements.recentRunsAll(1);
    expect(row.status).toBe('FAILED_EXECUTION');
    expect(row.error).toMatch(/Cost cap reached/);
  });

  it('is not stopped under a cap it stays inside, nor without one', async () => {
    const roomy = serafort.createInitiativeService({ runAgent: spender, profile: 'serafort' });
    await roomy.submit(initiative('init-cap-2'), () => {});
    const done = await roomy.decide('init-cap-2', { decision: 'APPROVED', costLimit: { usd: 5, flatUsdPerMTok: 1 } }, () => {});
    expect(done.status).toBe('EXECUTED_SUCCESSFULLY');

    const free = serafort.createInitiativeService({ runAgent: spender, profile: 'serafort' });
    await free.submit(initiative('init-cap-3'), () => {});
    expect((await free.decide('init-cap-3', { decision: 'APPROVED' }, () => {})).status).toBe('EXECUTED_SUCCESSFULLY');
  });
});
