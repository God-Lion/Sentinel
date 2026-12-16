import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { ImprovementStore, MAX_RUN_STATS_PER_PROFILE, improvementStoreFromEnv, useImprovementStore } from '../src/core/improvement/store.js';
import { createInitiativeService, godlion } from './support/apps.js';
import { replyFor } from './support/replies.js';

const stat = (overrides: Record<string, unknown> = {}) => ({
  initiativeId: 'init-1',
  profile: 'godlion',
  workspace: '/repo-a',
  archetype: 'ENGINEERING_FEATURE',
  activeAgents: ['triage', 'software_engineer'],
  status: 'EXECUTED_SUCCESSFULLY',
  durationMs: 1200,
  ...overrides,
});

describe('the run statistics store', () => {
  it('keeps what a run was and how it ended, newest first', () => {
    const store = new ImprovementStore();
    store.recordRun(stat({ gatePassed: true, attempts: 2, filesChanged: 3, totalTokens: 900, finalStages: ['triage', 'software_engineer', 'quality_gate'] }));
    store.recordRun(stat({ initiativeId: 'init-2', archetype: 'SECURITY_AUDIT', status: 'FAILED_EXECUTION', gatePassed: false, error: 'boom' }));

    const [newest, oldest] = store.recentRuns({ profile: 'godlion' });
    expect(newest).toMatchObject({ initiativeId: 'init-2', archetype: 'SECURITY_AUDIT', gatePassed: false, error: 'boom' });
    expect(oldest).toMatchObject({ initiativeId: 'init-1', gatePassed: true, attempts: 2, filesChanged: 3, totalTokens: 900 });
    expect(oldest.finalStages).toEqual(['triage', 'software_engineer', 'quality_gate']);
    expect(oldest.activeAgents).toEqual(['triage', 'software_engineer']);
  });

  it('tells a run with no gate from one whose gate failed', () => {
    const store = new ImprovementStore();
    store.recordRun(stat());
    const [row] = store.recentRuns({ profile: 'godlion' });
    expect(row.gatePassed).toBeUndefined();
    expect(row.finalStages).toBeUndefined();
  });

  it('keeps one profile\'s rows out of another\'s and pages backwards', () => {
    const store = new ImprovementStore();
    for (let i = 0; i < 5; i++) store.recordRun(stat({ initiativeId: `g-${i}` }));
    store.recordRun(stat({ profile: 'serafort', initiativeId: 's-0' }));

    expect(store.countRuns('godlion')).toBe(5);
    expect(store.countRuns('serafort')).toBe(1);
    const page = store.recentRuns({ profile: 'godlion', limit: 2 });
    expect(page.map((r) => r.initiativeId)).toEqual(['g-4', 'g-3']);
    expect(store.recentRuns({ profile: 'godlion', limit: 2, beforeId: page[1].id }).map((r) => r.initiativeId)).toEqual(['g-2', 'g-1']);
  });

  it('forgets the oldest rows of a profile beyond the cap', () => {
    const store = new ImprovementStore();
    for (let i = 0; i < MAX_RUN_STATS_PER_PROFILE + 3; i++) store.recordRun(stat({ initiativeId: `r-${i}` }));
    expect(store.countRuns('godlion')).toBe(MAX_RUN_STATS_PER_PROFILE);
    expect(store.recentRuns({ profile: 'godlion', limit: 1 })[0].initiativeId).toBe(`r-${MAX_RUN_STATS_PER_PROFILE + 2}`);
  });

  it('sanitizes and truncates the text it stores', () => {
    const store = new ImprovementStore();
    const row = store.recordRun(stat({ error: `line one\n\nline   two ${'x'.repeat(1000)}` }));
    expect(row.error).not.toContain('\n');
    expect(row.error!.length).toBeLessThanOrEqual(300);
  });

  it('can be told to stay in the process', () => {
    const store = improvementStoreFromEnv({ PIPELINE_IMPROVEMENT_DB: 'off' });
    store.recordRun(stat());
    expect(store.countRuns('godlion')).toBe(1);
  });
});

describe('what a run leaves behind', () => {
  let dir: string;
  let store: ImprovementStore;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-stats-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
    store = new ImprovementStore();
    useImprovementStore(store);
  });
  afterEach(async () => {
    useImprovementStore(new ImprovementStore());
    await fs.rm(dir, { recursive: true, force: true });
  });

  const initiative = (id: string, extra: Record<string, unknown> = {}) => ({
    initiativeId: id,
    title: 'what does this project do',
    description: '',
    requestedBy: 'tester',
    isHighImpact: false,
    workspaceRoot: dir,
    ...extra,
  });

  it('records the route, the profile and the outcome of a finished run', async () => {
    const service = createInitiativeService({ runAgent: async (agent: LlmAgent) => replyFor(agent.name, `[${agent.name}] ok`) });
    const report = await service.submit(initiative('init-stat-1'), () => {});

    const [row] = store.recentRuns({ profile: godlion.id });
    expect(row).toMatchObject({ initiativeId: 'init-stat-1', profile: godlion.id, status: report.status, workspace: dir });
    expect(row.archetype).toBe('READ_ONLY_INQUIRY');
    expect(row.activeAgents.length).toBeGreaterThan(0);
    expect(row.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('records a run that threw, with its error', async () => {
    const service = createInitiativeService({
      runAgent: async () => {
        throw new Error('the model is down');
      },
    });
    await expect(service.submit(initiative('init-stat-2'), () => {})).rejects.toThrow('the model is down');

    const rows = store.recentRuns({ profile: godlion.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ initiativeId: 'init-stat-2', status: 'FAILED_EXECUTION', error: 'the model is down', archetype: 'READ_ONLY_INQUIRY' });
  });

  it('never fails a run because the statistics could not be written', async () => {
    const broken = new ImprovementStore();
    broken.recordRun = () => {
      throw new Error('disk full');
    };
    useImprovementStore(broken);
    const service = createInitiativeService({ runAgent: async (agent: LlmAgent) => replyFor(agent.name, `[${agent.name}] ok`) });
    await expect(service.submit(initiative('init-stat-3'), () => {})).resolves.toBeDefined();
  });
});
