import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { writeWorkspaceFile } from '../src/core/runtime/tools.js';
import { ServiceError, type InitiativeService } from '../src/core/server/initiative_service.js';
import type { ServerEvent } from '../src/core/server/context.js';
import { assignableAgents, assignedWorkflowDocument, createAssignedWorkflow, assignedStageId } from '../src/core/app/assigned_workflow.js';
import { godlion, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

// One agent on its own: the same journal, gate, change policy and quality gate as the team, with only that agent called.
const AWS_KEY = `AKIA${'A1B2C3D4E5F6G7H8'}`;

let workspace: string;
/** Every agent turn, in order. */
const asked: string[] = [];
/** What the stand-in model does for an agent; by default it answers in prose (or the JSON shape its stage asks for). */
let behaviour: (agent: string) => Promise<string | undefined> = async () => undefined;

const runAgent = async (agent: { name: string }) => {
  asked.push(agent.name);
  return (await behaviour(agent.name)) ?? replyFor(agent.name, `[${agent.name}] did the assigned task`);
};

let counter = 0;
const initiative = (extra: Record<string, unknown> = {}) => ({
  initiativeId: `TASK-ASSIGNED-${++counter}`,
  title: 'Assigned task',
  description: 'Look into the health endpoint',
  requestedBy: 'tester',
  targetDirectory: 'src',
  workspaceRoot: workspace,
  ...extra,
});
const assignedTo = (agentId: string) => ({ assignee: { kind: 'agent', agentId } });

const submit = async (service: InitiativeService, raw: Record<string, unknown>) => {
  const events: ServerEvent[] = [];
  const report = (await service.submit(raw, (e) => events.push(e))) as Record<string, any>;
  return { report, events };
};

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'assigned-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
  asked.length = 0;
  behaviour = async () => undefined;
});
afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('the workflow made for one assigned agent', () => {
  it('has a stage per agent that can be assigned, and none for the board\'s own planner', () => {
    expect(assignableAgents(godlion.agents)).toEqual(['code-reviewer', 'dev-ops', 'product-manager', 'software-engineer', 'system-architect', 'triage', 'ux-ui-designer', 'workspace-analyst']);
    expect(serafort.assignableAgents()).toContain('ciso');
    const assigned = createAssignedWorkflow(godlion.agents)!;
    expect([...assigned.stages.keys()]).toContain(assignedStageId('code-reviewer'));
    expect([...assigned.stages.keys()]).not.toContain('agent_task_planner');
    // It is not one of the profile's own workflows: its checks and catalog describe the team's pipeline
    expect([...godlion.workflows.keys()]).not.toContain('assigned');
  });

  it('has no gate for a profile that works without one, and one for a profile that does not', () => {
    const steps = (doc: Record<string, unknown>) => JSON.stringify(doc.flow);
    expect(steps(assignedWorkflowDocument(godlion.agents, { humanApproval: 'none' }))).not.toContain('"approval"');
    expect(steps(assignedWorkflowDocument(serafort.agents, { humanApproval: 'required' }))).toContain('"approval"');
    // Absent means required, the safe reading
    expect(steps(assignedWorkflowDocument(serafort.agents, {}))).toContain('"approval"');
  });

  it('has no escalations and no retry loop: an agent on its own makes one pass', () => {
    const doc = assignedWorkflowDocument(serafort.agents, { humanApproval: 'required' }) as any;
    expect(doc.routing.escalations).toBeUndefined();
    expect(JSON.stringify(doc.flow)).not.toContain('"repeat"');
    expect(JSON.stringify(doc.flow)).not.toContain('"reroute"');
  });

  it('is a document the engine accepts for any set of agents with at least one assignable', () => {
    expect(createAssignedWorkflow(new Map())).toBeUndefined();
    for (const app of [godlion, serafort]) expect(() => createAssignedWorkflow(app.agents, { humanApproval: app.profile.humanApproval })).not.toThrow();
  });
});

describe('running a task assigned to one agent', () => {
  it('calls only that agent, and keeps its answer as the outcome', async () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative(assignedTo('code-reviewer')));

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    // Exactly one turn: no triage, no DevOps review (there is nothing to verify), no one else
    expect(asked).toEqual(['CodeReviewerAgent']);
    expect(report.summary).toContain('did the assigned task');
    expect(report.executionPlan.archetype).toBe('ASSIGNED');
    expect(report.executionPlan.stages[assignedStageId('code-reviewer')]).toBe(true);
    expect(report.executionPlan.stages[assignedStageId('software-engineer')]).toBe(false);
    expect(report.qualityGateResult).toMatchObject({ passed: true });
    expect(report.mutatedFiles).toEqual([]);
  });

  it('runs the team pipeline when the team is the assignee, or there is none', async () => {
    const service = serafort.createInitiativeService({ runAgent: runAgent as any });
    await submit(service, initiative({ assignee: { kind: 'team' } }));
    expect(asked).toContain('ProductManagerAgent');
    expect(asked).toContain('SoftwareEngineerAgent');
    asked.length = 0;
    await submit(service, initiative());
    expect(asked).toContain('ProductManagerAgent');
  });

  it('shows what ran in the run\'s own events, so the UI can follow it', async () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { events } = await submit(service, initiative(assignedTo('workspace-analyst')));
    const started = events.filter((e) => e.type === 'node' && e.status === 'started').map((e) => (e as { name: string }).name);
    expect(started).toContain('WorkspaceAnalystAgent');
    expect(started).not.toContain('ProductManagerAgent');
  });

  it('lets a writing agent change files, which are kept when the gate passes', async () => {
    behaviour = async (agent) => {
      if (agent !== 'SoftwareEngineerAgent') return undefined;
      await writeWorkspaceFile('src/health.ts', 'export const health = () => "ok";\n');
      return 'Added src/health.ts';
    };
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative({ ...assignedTo('software-engineer'), requireChanges: true }));

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.mutatedFiles).toEqual(['src/health.ts']);
    expect(report.summary).toBe('Added src/health.ts');
    expect(await fs.readFile(path.join(workspace, 'src/health.ts'), 'utf-8')).toContain('health');
  });

  it('fails the gate and puts everything back when the agent adds a credential', async () => {
    behaviour = async (agent) => {
      if (agent !== 'SoftwareEngineerAgent') return undefined;
      await writeWorkspaceFile('src/ok.ts', 'export const fine = 1;\n');
      await writeWorkspaceFile('src/aws.ts', `export const key = '${AWS_KEY}';\n`);
      return 'Wrote two files';
    };
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative(assignedTo('software-engineer')));

    expect(report.status).toBe('FAILED_EXECUTION');
    expect(report.summary).toMatch(/hardcoded AWS access key/);
    // Nothing of the run survives, including the file that was fine on its own
    await expect(fs.access(path.join(workspace, 'src/ok.ts'))).rejects.toThrow();
    await expect(fs.access(path.join(workspace, 'src/aws.ts'))).rejects.toThrow();
    expect(report.rolledBackFiles.length).toBe(2);
    // and the credential itself is never in the report
    expect(JSON.stringify(report)).not.toContain(AWS_KEY);
  });

  it('fails an agent that was asked to change files and changed none', async () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative({ ...assignedTo('software-engineer'), requireChanges: true }));
    expect(report.status).toBe('FAILED_EXECUTION');
    expect(report.summary).toMatch(/requires code changes/);
  });

  it('fails the run, rolls back, and says why when the agent itself breaks', async () => {
    behaviour = async (agent) => {
      if (agent !== 'SoftwareEngineerAgent') return undefined;
      await writeWorkspaceFile('src/half.ts', 'export const half = 1;\n');
      throw new Error('model unreachable');
    };
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    await expect(submit(service, initiative(assignedTo('software-engineer')))).rejects.toThrow(/model unreachable/);
    await expect(fs.access(path.join(workspace, 'src/half.ts'))).rejects.toThrow();
  });
});

describe('the Human Approval gate for an assigned agent', () => {
  it('stops a high-impact task before the agent\'s first turn, and runs it once the Co-CEO approves', async () => {
    const service = serafort.createInitiativeService({ runAgent: runAgent as any });
    const raw = initiative({ ...assignedTo('software-engineer'), isHighImpact: true });
    const { report: parked } = await submit(service, raw);

    expect(parked.status).toBe('SUSPENDED_AWAITING_APPROVAL');
    expect(parked.executiveBrief.requiresApproval ?? parked.executiveBrief.requiresHumanCoCeoApproval).toBe(true);
    expect(parked.executiveBrief.actionRequired).toMatch(/sign off/);
    // Nothing ran ahead of the sign-off
    expect(asked).toEqual([]);

    const decided = (await service.decide(String(raw.initiativeId), { decision: 'APPROVED', justification: 'ok' }, () => undefined)) as Record<string, any>;
    expect(decided.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(asked.filter((name) => name === 'SoftwareEngineerAgent')).toHaveLength(1);
    expect(decided.auditRecord.reviewerDecision ?? decided.auditRecord.coCeoDecision).toBe('APPROVED');
  });

  it('ends a vetoed task without ever calling the agent', async () => {
    const service = serafort.createInitiativeService({ runAgent: runAgent as any });
    const raw = initiative({ ...assignedTo('software-engineer'), isHighImpact: true });
    await submit(service, raw);
    const decided = (await service.decide(String(raw.initiativeId), { decision: 'REJECTED', justification: 'no' }, () => undefined)) as Record<string, any>;
    expect(decided.status).toBe('REJECTED');
    expect(decided.summary).toContain('no');
    expect(asked).toEqual([]);
  });

  it('lifts the gate only for the operator\'s own Autonomous Delegation', async () => {
    const service = serafort.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative({ ...assignedTo('code-reviewer'), isHighImpact: false, autonomousDelegation: true }));
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.executiveBrief.actionRequired).toMatch(/Autonomous Delegation/);
  });

  it('does not stop a low-impact task, in a profile that has a gate', async () => {
    const service = serafort.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative(assignedTo('code-reviewer')));
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.executiveBrief.requiresApproval ?? report.executiveBrief.requiresHumanCoCeoApproval).toBe(false);
  });

  it('has no gate in a profile that is declared to work without one, which is why Autopilot will not run its high-impact tasks', async () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    const { report } = await submit(service, initiative({ ...assignedTo('code-reviewer'), isHighImpact: true }));
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(godlion.profile.humanApproval).toBe('none');
  });
});

describe('routing and refusing an assignee', () => {
  it('runs the verification stage only when the request has commands to run', () => {
    const plan = (extra: Record<string, unknown>) => godlion.initiativeApp.plan({ ...initiative(assignedTo('software-engineer')), ...extra } as any) as any;
    expect(plan({}).stages.verification).toBe(false);
    expect(plan({ verificationCommands: ['npm test'] }).stages.verification).toBe(true);
    expect(plan({}).stages.quality_gate).toBe(true);
    expect(plan({}).activeAgents).toEqual(expect.arrayContaining(['SoftwareEngineerAgent']));
  });

  it('refuses an agent the profile does not have, as a 400 before anything runs', () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    expect(() => service.preflight(initiative(assignedTo('ceo')))).toThrow(ServiceError);
    try {
      service.preflight(initiative(assignedTo('ceo')));
    } catch (err) {
      expect((err as ServiceError).status).toBe(400);
      expect((err as ServiceError).message).toMatch(/"ceo" is not an agent that can be assigned a task/);
      expect((err as ServiceError).message).toContain('code-reviewer');
    }
    // The board's own planner is not someone to hand a task to
    expect(() => service.preflight(initiative(assignedTo('task-planner')))).toThrow(/not an agent/);
    expect(asked).toEqual([]);
  });

  it('accepts a malformed assignee as the schema error it is', () => {
    const service = godlion.createInitiativeService({ runAgent: runAgent as any });
    expect(() => service.preflight(initiative({ assignee: { kind: 'robot' } }))).toThrow(/Invalid initiative/);
    expect(() => service.preflight(initiative({ assignee: { kind: 'agent' } }))).toThrow(/Invalid initiative/);
  });
});
