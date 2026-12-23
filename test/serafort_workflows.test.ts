import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { serafort, godlion } from './support/apps.js';
import { replyFor } from './support/replies.js';

/** A context that answers every agent with a fixed line and remembers which agents were asked, in order. */
function createContext(initialState: Record<string, unknown> = {}, called: string[] = []) {
  const stateMap = new Map<string, unknown>(Object.entries(initialState));
  const ctx: any = {
    runId: 'serafort-workflows-test',
    state: { get: (key: string) => stateMap.get(key), set: (key: string, val: unknown) => void stateMap.set(key, val) },
    runNode: async (nodeOrAgent: any, input: unknown) => {
      if (nodeOrAgent.handler) {
        const nested = createContext(Object.fromEntries(stateMap), called).ctx;
        return { output: await nodeOrAgent.handler(nested, input) };
      }
      called.push(nodeOrAgent.name);
      return { output: replyFor(nodeOrAgent.name, `[${nodeOrAgent.name}] assessment`) };
    },
  };
  return { ctx, called };
}

let workspace: string;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-workflows-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const strategic = (initiativeId: string, extra: Record<string, unknown> = {}) => ({
  initiativeId,
  title: 'Company charter',
  description: 'A server-run initiative that runs through the real pipeline',
  requestedBy: 'tester',
  isHighImpact: true,
  allocatedBudgetUsd: 900,
  workspaceRoot: workspace,
  ...extra,
});

describe('serafort enterprise workflow: the C-suite tier', () => {
  it('plans the four executive stages for a strategic request and none of them for a quick edit', () => {
    const plan = serafort.resolveExecutionPlan(strategic('p-1') as any);
    expect(plan.archetype).toBe('STRATEGIC_ENTERPRISE');
    expect(plan.stages).toMatchObject({ ceo_decomposition: true, cto_planning: true, ciso_audit: true, cfo_budget: true });
    expect([plan.requiresCeo, plan.requiresCto, plan.requiresCiso, plan.requiresCfo]).toEqual([true, true, true, true]);

    const quick = serafort.resolveExecutionPlan({ initiativeId: 'p-2', title: 'Fix typo', description: 'Fix a typo in the readme', requestedBy: 'tester' } as any);
    expect(quick.archetype).toBe('BUGFIX_OR_QUICK_EDIT');
    expect(quick.stages).toMatchObject({ ceo_decomposition: false, cto_planning: false, ciso_audit: false, cfo_budget: false });
  });

  it('has the CEO decompose first, then the CTO, CISO and CFO deliberate, before suspending at the Co-CEO gate', async () => {
    const { ctx, called } = createContext();
    const result = await serafort.executeInitiative(ctx, strategic('e-1') as any);

    expect(called.slice(0, 4)[0]).toBe('CeoAgent');
    expect(called.slice(1, 4).sort()).toEqual(['CfoAgent', 'CisoAgent', 'CtoAgent']);
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
    expect(result.executiveBrief).toMatchObject({
      ceoAssessment: '[CeoAgent] assessment',
      ctoAssessment: '[CtoAgent] assessment',
      cisoAssessment: '[CisoAgent] assessment',
      cfoAssessment: '[CfoAgent] assessment',
      requiresHumanCoCeoApproval: true,
    });
    expect(result.brief?.summary).toBe('[CeoAgent] assessment');
    expect(result.mutatedFiles).toEqual([]);
    expect(result.auditRecord).toMatchObject({ coCeoDecision: 'PENDING_HUMAN_SIGN_OFF' });
  });

  it('records the executives in the audit record once the Co-CEO approves, and runs the delivery tiers', async () => {
    const { ctx, called } = createContext({ 'user:co_ceo_approval:e-2': 'APPROVED' });
    const result = await serafort.executeInitiative(
      ctx,
      strategic('e-2', { fileMutations: [{ filePath: 'charter/plan.md', content: '# Plan' }] }) as any
    );

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.mutatedFiles).toContain('charter/plan.md');
    expect(await fs.readFile(path.join(workspace, 'charter', 'plan.md'), 'utf8')).toBe('# Plan');
    expect(result.auditRecord).toMatchObject({
      ceo: '[CeoAgent] assessment',
      cto: '[CtoAgent] assessment',
      ciso: '[CisoAgent] assessment',
      cfo: '[CfoAgent] assessment',
      coCeoDecision: 'APPROVED',
    });
    expect(Object.keys(serafort.schemas.ExecutionResultSchema.shape.auditRecord.shape).sort()).toEqual(
      ['ceo', 'cfo', 'ciso', 'coCeoDecision', 'cto', 'executedAt']
    );
    expect(called.indexOf('CeoAgent')).toBeLessThan(called.indexOf('ProductManagerAgent'));
  });

  it('keeps the brief complete when the route skips the executives, and never asks them', async () => {
    const { ctx, called } = createContext();
    const result = await serafort.executeInitiative(ctx, {
      initiativeId: 'e-3',
      title: 'Update docs',
      description: 'Fix a typo in the readme',
      requestedBy: 'tester',
      isHighImpact: false,
      workspaceRoot: workspace,
      fileMutations: [{ filePath: 'docs/readme.md', content: 'ok' }],
    } as any);

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(called).not.toContain('CeoAgent');
    expect(called).not.toContain('CtoAgent');
    expect(result.executiveBrief.ceoAssessment).toMatch(/not required/);
    expect(result.auditRecord).toMatchObject({ coCeoDecision: 'AUTO_APPROVED_LOW_IMPACT' });
  });

  it('records the veto when the Co-CEO rejects', async () => {
    const { ctx } = createContext({ 'user:co_ceo_approval:e-4': 'REJECTED', 'user:co_ceo_rejection_reason:e-4': 'Out of budget.' });
    const result = await serafort.executeInitiative(ctx, strategic('e-4') as any);
    expect(result.status).toBe('REJECTED');
    expect(result.summary).toContain('Out of budget.');
    expect(result.auditRecord).toMatchObject({ coCeoDecision: 'REJECTED' });
  });

  it('does not give godlion any executive stage', () => {
    const stages = godlion.getWorkflow('devlopement').stages;
    for (const id of ['ceo_decomposition', 'cto_planning', 'ciso_audit', 'cfo_budget']) expect(stages.has(id)).toBe(false);
  });
});

describe('serafort partner workflow', () => {
  const task = (taskId: string, extra: Record<string, unknown> = {}) => ({
    taskId,
    title: 'Add SCIM sync job',
    subsystem: 'Authentication',
    specification: 'A job that syncs directory users on a schedule.',
    ...extra,
  });
  const run = (ctx: unknown, input: unknown) => serafort.runWorkflow<any>('partner', ctx as any, input);

  it('plans and audits, then pauses until the Co-CEO decides, without touching any file', async () => {
    const { ctx, called } = createContext();
    const result = await run(ctx, task('t-1', { fileMutations: [{ filePath: 'Authentication/app/jobs/never.ts', content: 'x' }] }));

    expect(called).toEqual(['PartnerCtoAgent', 'PartnerCisoAgent']);
    expect(['PAUSED_AWAITING_APPROVAL', 'PAUSED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
    expect(result.ctoPlan).toBe('[PartnerCtoAgent] assessment');
    expect(result.cisoAudit).toMatchObject({ agentFeedback: '[PartnerCisoAgent] assessment', passed: expect.any(Boolean) });
    expect(result.cisoAudit.policyFindings).toBeInstanceOf(Array);
    expect(result.nextStep).toContain('user:co_ceo_approval:t-1');
    await expect(fs.access(path.join(workspace, 'Authentication', 'app', 'jobs', 'never.ts'))).rejects.toThrow();
  });

  it('writes the files and runs the requested command once authorized', async () => {
    const { ctx } = createContext({ 'user:co_ceo_approval:t-2': 'APPROVED' });
    const result = await run(
      ctx,
      task('t-2', {
        fileMutations: [{ filePath: 'Authentication/app/jobs/scim_sync.ts', content: 'export class ScimSyncJob {}' }],
        commandToRun: 'npm test',
      })
    );

    expect(result.status).toBe('TASK_COMPLETED');
    expect(result.mutatedFiles).toEqual(['Authentication/app/jobs/scim_sync.ts']);
    expect(await fs.readFile(path.join(workspace, 'Authentication', 'app', 'jobs', 'scim_sync.ts'), 'utf8')).toBe('export class ScimSyncJob {}');
    expect(result.testOrBuildOutput).toMatchObject({ status: 'SUCCESS' });
    expect(result.executionOutput).toBe('Direct implementation completed.');
    expect(typeof result.executedAt).toBe('string');
  });

  it('accepts a boolean approval, and runs Claude Code when the task asks for it', async () => {
    const { ctx } = createContext({ 'user:co_ceo_approval:t-3': true });
    const result = await run(ctx, task('t-3', { claudeCodePrompt: 'Uncomment queue_provider in adonisrc.ts' }));
    expect(result.status).toBe('TASK_COMPLETED');
    expect(result.executionOutput).toMatch(/Claude Code is unavailable/);
    expect(result.executionOutput).not.toBe('Direct implementation completed.');
  });

  it('fails the task, and writes nothing, when the Human Reviewer vetoes it', async () => {
    const { ctx } = createContext({ 'user:co_ceo_approval:t-4': 'REJECTED' });
    const result = await run(ctx, task('t-4', { fileMutations: [{ filePath: 'Authentication/app/jobs/vetoed.ts', content: 'x' }] }));
    expect(result.status).toBe('TASK_FAILED');
    expect(result.nextStep).toBe('Task was vetoed by Human Reviewer.');
    await expect(fs.access(path.join(workspace, 'Authentication', 'app', 'jobs', 'vetoed.ts'))).rejects.toThrow();
  });
});
