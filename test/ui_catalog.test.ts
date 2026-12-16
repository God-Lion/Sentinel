import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { AGENTS_DIR } from './support/apps.js';
import { createInitiativeService } from './support/apps.js';
import { createServer } from '../src/core/server/index.js';
import type { Catalog } from '../src/core/server/catalog.js';
import { godlion, serafort } from './support/apps.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { AgentPipelineBridge, setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { buildLanes, buildStepIndex, membersOfStep, prettyId } from '../src/ui/data/pipelineMap.js';
import { lanesOf } from '../src/core/server/catalog.js';
import { buildRoster, findRosterAgent } from '../src/ui/data/studioRoster.js';
import { agentOptions, resolveAgent, sameAgent } from '../src/ui/data/agentDirectory.js';

const agentFiles = () => readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md' && !f.startsWith('_'));

const store = () => useAgentPipelineStore.getState();

describe('backend catalog', () => {
  const catalog = godlion.catalog();

  it('lists exactly the agent definitions on disk, under both of their names', () => {
    expect(catalog.agents.map((a) => a.definition).sort()).toEqual(agentFiles().map((f) => f.replace(/\.md$/, '')).sort());
    const devOps = catalog.agents.find((a) => a.definition === 'dev-ops')!;
    expect(devOps.id).toBe('DevOpsAgent');
    expect(devOps.tools.length).toBeGreaterThan(0);
    expect(devOps.description).toMatch(/DevOps/);
  });

  it('describes the workflow stages in order, with the node names run events use', () => {
    const wf = catalog.workflows.find((w) => w.id === 'devlopement')!;
    const ids = wf.stages.map((s) => s.id);
    expect(ids.indexOf('product_management')).toBeLessThan(ids.indexOf('lead_architect'));
    expect(wf.stages.find((s) => s.id === 'product_management')).toMatchObject({ agent: 'ProductManagerAgent', node: 'ProductManagementNode' });
    expect(wf.stages.find((s) => s.id === 'devops_review')).toMatchObject({ agent: 'DevOpsAgent', node: 'DevOpsNode' });
    // Pure code: no agent, no model
    expect(wf.stages.find((s) => s.id === 'quality_gate')).toMatchObject({ node: 'QualityGateNode', agent: undefined });
  });

  it('lists the steps of the flow in the order pipeline.yaml reaches them, and the workflow that runs an initiative', () => {
    expect(catalog.workflow).toBe('devlopement');
    const lanes = catalog.workflows.find((w) => w.id === 'devlopement')!.lanes!;
    const stages = lanes.flatMap((l) => l.stages);
    expect(stages.indexOf('product_management')).toBeLessThan(stages.indexOf('lead_architect'));
    expect(stages.indexOf('ux_ui_design')).toBeLessThan(stages.indexOf('software_engineer'));
    expect(stages.indexOf('devops_review')).toBeLessThan(stages.indexOf('quality_gate'));
    // a stage the retry loop runs again is still one step
    expect(stages.filter((s) => s === 'software_engineer')).toHaveLength(1);
  });

  it('lists the approval gate where the flow has one, and not where it does not', () => {
    expect(catalog.workflows.find((w) => w.id === 'devlopement')!.approvals).toEqual([]);
    const enterprise = serafort.catalog();
    expect(enterprise.workflow).toBe('enterprise');
    expect(enterprise.workflows.find((w) => w.id === 'enterprise')!.approvals.map((a) => a.node)).toContain('humanCoCeoApprovalGate');
  });
});

describe('pipeline lanes from the catalog', () => {
  const catalog = godlion.catalog();
  const lanes = buildLanes(catalog);
  const index = buildStepIndex(catalog);
  const enterprise = serafort.catalog();
  const enterpriseLanes = buildLanes(enterprise);

  it('has one step per stage of the flow, numbered in the order pipeline.yaml reaches them', () => {
    expect(lanes.map((l) => l.name)).toEqual([
      'Triage',
      'Workspace Analyst',
      'Product Manager',
      'System Architect',
      'UX UI Designer',
      'Software Engineer',
      'DevOps',
      'Code Reviewer',
      'Quality Gate',
    ]);
    expect(lanes.map((l) => l.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  });

  it('shows no approval step for a workflow that has no gate, and one where the flow has it', () => {
    expect(lanes.some((l) => l.kind === 'approval')).toBe(false);
    const gate = enterpriseLanes.find((l) => l.kind === 'approval')!;
    expect(gate).toMatchObject({ name: 'Co-CEO approval', members: ['humanCoCeoApprovalGate'] });
    expect(gate.description).toMatch(/Co-CEO approves or rejects the executive brief/);
    // the gate sits after the executives deliberate and before the product tier starts
    const names = enterpriseLanes.map((l) => l.name);
    expect(names.indexOf('Co-CEO approval')).toBeGreaterThan(names.findIndex((n) => /CTO/.test(n)));
    expect(names.indexOf('Co-CEO approval')).toBeLessThan(names.indexOf('Product Manager'));
  });

  it('shows stages that run side by side as one step', () => {
    const together = enterpriseLanes.find((l) => l.stageIds.length > 1)!;
    expect(together.stageIds).toEqual(['cto_planning', 'ciso_audit', 'cfo_budget']);
    expect(together.name).toBe('CTO · CISO · CFO');
  });

  it('places each real agent, node and approval gate in its step', () => {
    expect(index).toMatchObject({
      ProductManagerAgent: '3',
      ProductManagementNode: '3',
      SystemArchitectAgent: '4',
      WorkspaceAnalystAgent: '2',
      UxUiDesignerAgent: '5',
      SoftwareEngineerAgent: '6',
      DevOpsAgent: '7',
      DevOpsNode: '7',
      QualityGateNode: '9',
    });
    const enterpriseIndex = buildStepIndex(enterprise);
    const gate = enterpriseLanes.find((l) => l.kind === 'approval')!;
    expect(enterpriseIndex.humanCoCeoApprovalGate).toBe(gate.id);
  });

  it('does not know agents or gates the workflow does not have', () => {
    expect(index.SerafortCeoAgent).toBeUndefined();
    expect(index.CeoAgent).toBeUndefined();
    expect(index.humanCoCeoApprovalGate).toBeUndefined();
  });

  it('lists a step\'s agents before its nodes', () => {
    expect(membersOfStep(index, '7')).toEqual(['DevOpsAgent', 'DevOpsNode']);
  });

  it('describes a step with what its agent does, and a code-only step as code', () => {
    expect(lanes.find((l) => l.name === 'Product Manager')!.description).toBe(catalog.agents.find((a) => a.id === 'ProductManagerAgent')!.description);
    expect(lanes.find((l) => l.name === 'Quality Gate')!.description).toMatch(/runs as code/);
  });

  it('groups the steps the way the roster does', () => {
    expect(lanes.map((l) => l.group)).toEqual([
      'Executive Office',
      'Product & Architecture',
      'Product & Architecture',
      'Product & Architecture',
      'Engineering & Design',
      'Engineering & Design',
      'Verification & Delivery',
      'Verification & Delivery',
      'Verification & Delivery',
    ]);
  });

  it('follows the workflow definition: change the flow and the steps change with it, nothing else', () => {
    const wf = godlion.getWorkflow('devlopement');
    const trimmed = { ...wf, spec: { ...wf.spec, flow: [{ kind: 'stage', stage: 'quality_gate', record: true }, { kind: 'stage', stage: 'product_management', record: true }] } };
    expect(lanesOf(trimmed as typeof wf).map((l) => l.stages)).toEqual([['quality_gate'], ['product_management']]);
    // a stage the flow never reaches is not a step
    expect(lanesOf({ ...wf, spec: { ...wf.spec, flow: [] } } as typeof wf)).toEqual([]);
  });

  it('shows the workflow the catalog names, and the first when it names none', () => {
    const both: Catalog = { ...enterprise, workflow: 'partner' };
    const names = buildLanes(both).map((l) => l.name);
    expect(names).toContain('Partner CTO');
    expect(names).not.toContain('Product Manager');
    expect(buildLanes({ ...enterprise, workflow: undefined }).length).toBe(enterpriseLanes.length);
  });

  it('falls back to one step per stage for a catalog from a server that does not list the flow', () => {
    const old: Catalog = {
      agents: [],
      workflows: [
        {
          id: 'w',
          stages: [
            { id: 'software_engineer', label: 'Engineer', node: 'SoftwareEngineerNode', agent: 'SoftwareEngineerAgent' },
            { id: 'security_scan', label: 'Scan', node: 'SecurityScanNode', agent: 'SecurityScannerAgent' },
          ],
          approvals: [],
        },
      ],
    };
    expect(buildStepIndex(old)).toEqual({ SoftwareEngineerNode: '1', SoftwareEngineerAgent: '1', SecurityScanNode: '2', SecurityScannerAgent: '2' });
  });

  it('is empty until a catalog is loaded', () => {
    expect(buildLanes(null)).toEqual([]);
    expect(buildStepIndex(null)).toEqual({});
  });
});

describe('roster from the catalog', () => {
  const catalog: Catalog = { ...godlion.catalog(), llm: { provider: 'test', model: 'model-x' } };
  const roster = buildRoster(catalog, buildStepIndex(catalog));

  it('has one entry per agent definition plus the code-only stages, and nothing invented', () => {
    const codeStages = catalog.workflows.flatMap((w) => w.stages).filter((s) => !s.agent).map((s) => s.node);
    expect(roster.map((a) => a.id).sort()).toEqual([...catalog.agents.map((a) => a.id), ...codeStages].sort());
    expect(roster.some((a) => /Ceo|Cto|Cfo|Ciso/.test(a.id))).toBe(false);
  });

  it('fills every profile from its definition', () => {
    const architect = findRosterAgent(roster, 'SystemArchitectAgent')!;
    const def = catalog.agents.find((a) => a.id === 'SystemArchitectAgent')!;
    expect(architect).toMatchObject({ kind: 'agent', name: 'System Architect', tier: 'Product & Architecture', stepId: '4' });
    expect(architect.assignedTools).toEqual(def.tools);
    expect(architect.description).toBe(def.description);
    expect(architect.model).toBe('model-x'); // `inherit` resolves to the configured model
    expect(architect.capabilities).toContain('Runs the "Lead Architect" stage');
  });

  it('shows a code-only stage as an engine with no model or tools', () => {
    const gate = findRosterAgent(roster, 'QualityGateNode')!;
    expect(gate).toMatchObject({ kind: 'engine', tier: 'Verification & Delivery', assignedTools: [] });
    expect(gate.model).toMatch(/no model/);
    expect(gate.capabilities).toEqual(['Runs the "Quality Gate" stage']);
  });

  it('marks agents that can only read as read-only', () => {
    const analyst = findRosterAgent(roster, 'WorkspaceAnalystAgent')!;
    expect(analyst.capabilities).toContain('Reads the connected workspace (read-only)');
  });

  it('follows the pipeline order', () => {
    const lanes = roster.map((a) => Number(a.stepId ?? 99));
    expect(lanes).toEqual([...lanes].sort((a, b) => a - b));
  });

  it('is empty without a catalog', () => {
    expect(buildRoster(null, {})).toEqual([]);
  });
});

describe('agent directory', () => {
  const catalog = godlion.catalog();

  it('resolves a definition name and a runtime name to the same agent', () => {
    const a = resolveAgent(catalog, 'dev-ops');
    const b = resolveAgent(catalog, 'DevOpsAgent');
    expect(a).toMatchObject({ label: 'DevOps', known: true });
    expect(b.label).toBe(a.label);
    expect(b.accent).toBe(a.accent);
  });

  it('gives ids the backend does not define a readable label and a neutral colour', () => {
    expect(resolveAgent(catalog, 'corporate-matrix-studio')).toMatchObject({ label: 'Corporate Matrix Studio', known: false, color: 'default' });
    expect(resolveAgent(null, 'dev-ops')).toMatchObject({ known: false });
    expect(resolveAgent(catalog, undefined).label).toBe('Unknown Agent');
  });

  it('offers every catalog agent once, plus ids only the data mentions', () => {
    const options = agentOptions(catalog, ['system-architect', 'SystemArchitectAgent', undefined, 'legacy-planner']);
    const ids = options.map((o) => o.id);
    expect(ids.filter((id) => id === 'system-architect')).toHaveLength(1);
    expect(ids).toContain('legacy-planner');
    expect(options.find((o) => o.id === 'legacy-planner')!.label).toBe('Legacy Planner');
    for (const agent of catalog.agents) expect(ids).toContain(agent.definition);
    expect(options.map((o) => o.label)).toEqual([...options.map((o) => o.label)].sort((a, b) => a.localeCompare(b)));
  });

  it('matches a stored id against an agent under any of its names', () => {
    expect(sameAgent(catalog, 'SystemArchitectAgent', 'system-architect')).toBe(true);
    expect(sameAgent(catalog, 'system-architect', 'system-architect')).toBe(true);
    expect(sameAgent(catalog, 'product-manager', 'system-architect')).toBe(false);
    expect(sameAgent(catalog, undefined, 'system-architect')).toBe(false);
  });

  it('reads kebab-case ids naturally', () => {
    expect(prettyId('ux-ui-designer')).toBe('UX UI Designer');
    expect(prettyId('corporate-matrix-studio')).toBe('Corporate Matrix Studio');
    expect(prettyId('ceo')).toBe('CEO');
  });
});

describe('loading the catalog through the API', () => {
  let server: ReturnType<typeof createServer>;
  let withoutCatalog: ReturnType<typeof createServer>;
  let base: string;
  let bareBase: string;

  const listen = async (s: ReturnType<typeof createServer>) => {
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}/api`;
  };

  beforeAll(async () => {
    const service = createInitiativeService({ runAgent: async () => 'ok' });
    server = createServer(service, { catalog: godlion.catalog });
    withoutCatalog = createServer(service);
    base = await listen(server);
    bareBase = await listen(withoutCatalog);
  });

  afterAll(async () => {
    await Promise.all([server, withoutCatalog].map((s) => new Promise<void>((r) => s.close(() => r()))));
  });

  beforeEach(() => useAgentPipelineStore.setState({ catalog: null, stepIndex: {}, catalogStatus: 'idle', catalogError: null }));

  it('GET /api/catalog returns the agents, stages and the model `inherit` resolves to', async () => {
    const res = await fetch(`${base}/catalog`, { headers: { 'x-pipeline-client': 'ui' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Catalog;
    expect(body.agents.length).toBe(agentFiles().length);
    expect(body.workflows[0].stages.length).toBeGreaterThan(0);
    expect(body.llm?.model).toBeTruthy();
  });

  it('fills the store, which then maps live node events onto the pipeline lanes', async () => {
    setApiBase(base);
    await AgentPipelineBridge.loadCatalog();
    expect(store().catalogStatus).toBe('ready');
    expect(store().stepIndex.DevOpsAgent).toBe('7');

    store().resetDagNodes();
    store().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    expect(store().agentRuns.ProductManagerAgent.dagId).toBe('3');
    expect(store().dagNodes.find((n) => n.id === '3')!.status).toBe('running');
  });

  it('does not ask again once loaded, unless forced', async () => {
    setApiBase(base);
    await AgentPipelineBridge.loadCatalog();
    const first = store().catalog;
    await AgentPipelineBridge.loadCatalog();
    expect(store().catalog).toBe(first);
    await AgentPipelineBridge.loadCatalog(true);
    expect(store().catalog).not.toBe(first);
  });

  it('records the failure instead of throwing when the backend has no catalog', async () => {
    setApiBase(bareBase);
    await expect(AgentPipelineBridge.loadCatalog()).resolves.toBeUndefined();
    expect(store().catalogStatus).toBe('error');
    expect(store().catalogError).toMatch(/does not publish a catalog/);
    expect(store().catalog).toBeNull();
  });
});
