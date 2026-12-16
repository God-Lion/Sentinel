import { describe, it, expect, beforeEach, afterEach } from 'vitest';
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { SuspendedRunDB } from '../src/core/server/suspended_runs.js';
import { createWorkflowHost } from '../src/core/app/host.js';
import { createOrchestratorNode, createAdkWorkflow, runWorkflow } from '../src/core/pipelines/engine.js';
import { loadWorkflows } from '../src/core/pipelines/workflows.js';
import { InitiativeService } from '../src/core/execution/initiative_service.js';
import type { InitiativeApp, RunReport } from '../src/core/execution/types.js';
import type { NodeContext } from '@google/adk';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-ws-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('stage-level checkpointing and mid-run resume', () => {
  it('skips already-completed stages when resuming from a saved checkpoint in runWorkflow', async () => {
    const wfDir = path.join(workspace, 'workflows');
    const sampleDir = path.join(wfDir, 'two_step', 'prompts');
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, 'one.md'), 'Step one prompt');
    fs.writeFileSync(path.join(sampleDir, 'two.md'), 'Step two prompt');
    fs.writeFileSync(
      path.join(wfDir, 'two_step', 'pipeline.yaml'),
      [
        'request:',
        '  id: initiativeId',
        'stages:',
        '  stage_one:',
        '    agent: worker',
        '    prompt: one',
        '    output:',
        '      text: "{{ reply }}"',
        '  stage_two:',
        '    agent: worker',
        '    prompt: two',
        '    output:',
        '      text: "{{ reply }}"',
        'flow:',
        '  - stage: stage_one',
        '  - stage: stage_two',
        '  - finish: done',
        'results:',
        '  done:',
        '    value:',
        '      first: "{{ stages.stage_one.text }}"',
        '      second: "{{ stages.stage_two.text }}"',
      ].join('\n')
    );

    const agents = new Map<string, any>([['worker', { name: 'WorkerAgent' }]]);
    const definitions = loadWorkflows(agents, wfDir);
    const def = definitions.get('two_step')!;
    const host = createWorkflowHost();

    const state = new Map<string, unknown>();
    let calls = 0;
    let shouldCrashSecond = true;
    const makeCtx = () =>
      ({
        runId: 'run-cp-1',
        state: {
          get: (k: string) => state.get(k),
          set: (k: string, v: unknown) => {
            state.set(k, v);
          },
        },
        runNode: async (target: { name?: string }) => {
          calls++;
          if (calls === 1) return { output: { text: 'first-output' } };
          if (shouldCrashSecond) throw new Error('Simulated mid-run crash on stage 2');
          return { output: { text: `second-output-${target.name ?? 'agent'}` } };
        },
      }) as unknown as NodeContext;

    await expect(runWorkflow(makeCtx(), def, { initiativeId: 'INIT-CP-1' }, host)).rejects.toThrow(/Simulated mid-run crash/);
    expect(calls).toBe(2);

    // Second run with the same state resumes from stage_one checkpoint and executes ONLY stage_two
    shouldCrashSecond = false;
    const res = (await runWorkflow(makeCtx(), def, { initiativeId: 'INIT-CP-1' }, host)) as { first: string; second: string };
    expect(calls).toBe(3);
    expect(res.first).toBe('first-output');
    expect(res.second).toContain('second-output');
  });

  it('persists mid-run checkpoints across InitiativeService restart and cleans up on completion', async () => {
    const db = new SuspendedRunDB(':memory:');
    let failOnTurn2 = true;
    let turnCount = 0;

    const app: InitiativeApp = {
      parse: (raw: any) => ({ success: true, data: { initiativeId: String(raw?.initiativeId ?? 'INIT-1'), workspaceRoot: workspace } }),
      plan: () => ({ archetype: 'TEST', activeAgents: ['AgentA', 'AgentB'], bypassedAgents: [], reasoning: 'test' }),
      execute: async (ctx, initiative) => {
        const fakeAgentA = { name: 'AgentA' } as any;
        const fakeAgentB = { name: 'AgentB' } as any;
        const a = await ctx.runNode(fakeAgentA, 'prompt-a');
        const b = await ctx.runNode(fakeAgentB, 'prompt-b');
        return {
          status: 'COMPLETED',
          summary: `${String(a.output)} -> ${String(b.output)}`,
        } as RunReport;
      },
    };

    const runAgent = async (agent: { name: string }) => {
      turnCount++;
      if (agent.name === 'AgentB' && failOnTurn2) throw new Error('Mid-run process failure');
      return `${agent.name}-done`;
    };

    const svc1 = new InitiativeService({
      app,
      runAgent,
      allowedRoots: [],
      suspendedRuns: db.scoped('test-app'),
    });

    await expect(svc1.submit({ initiativeId: 'INIT-R1', workspaceRoot: workspace }, () => {})).rejects.toThrow(/Mid-run process failure/);
    expect(turnCount).toBe(2);
    expect(svc1.hasCheckpoint('INIT-R1')).toBe(true);
    // Crashed checkpoint is NOT treated as an active/suspended approval wait
    expect(svc1.has('INIT-R1')).toBe(false);

    // Simulate server restart: new InitiativeService restores checkpoint
    const svc2 = new InitiativeService({
      app,
      runAgent,
      allowedRoots: [],
      suspendedRuns: db.scoped('test-app'),
    });
    expect(svc2.restore()).toBe(1);
    expect(svc2.hasCheckpoint('INIT-R1')).toBe(true);
    expect(svc2.has('INIT-R1')).toBe(false);

    failOnTurn2 = false;
    const events: string[] = [];
    const report = await svc2.submit(
      { initiativeId: 'INIT-R1', workspaceRoot: workspace },
      (e) => {
        if (e.type === 'log') events.push(e.message);
      }
    );

    expect(report.status).toBe('COMPLETED');
    expect(report.summary).toBe('AgentA-done -> AgentB-done');
    // Only AgentB ran on resume; AgentA was replayed from checkpoint memo
    expect(turnCount).toBe(3);
    expect(events.some((m) => m.includes('Resuming') && m.includes('checkpoint'))).toBe(true);
    expect(svc2.hasCheckpoint('INIT-R1')).toBe(false);
    expect(db.scoped('test-app').load()).toEqual([]);

    // Keep unused imports referenced cleanly
    expect(typeof createOrchestratorNode).toBe('function');
    expect(typeof createAdkWorkflow).toBe('function');
    db.close();
  });
});
