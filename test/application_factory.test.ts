import { describe, it, expect } from 'vitest';
import { godlion, serafort } from './support/apps.js';
import { createApplication, createProfileApplication, loadProfile, startApplicationServer, InitiativeSchema } from '../src/core/app/index.js';
import { loadApplication, loadApplications } from '../src/core/apps.js';

const { resolveExecutionPlan, isReadOnlyQuestion } = serafort;
const { ExecutionResultSchema: EnterpriseExecutionResultSchema, UxUiDesignDeliverableSchema } = serafort.schemas;
const { ExecutionResultSchema: DevlopementExecutionResultSchema, UxUiDesignDeliverableSchema: GodlionUxSchema } = godlion.schemas;
const node = (name: string) => serafort.pack.node(name);

// Both applications are built in this one process. Each owns its agents, workflows, host and pack, so neither can
// see, or change, what the other loaded.
describe('createApplication (serafort)', () => {
  it('builds the pack, host and typed node exports from the definitions beside the module', () => {
    expect(serafort.id).toBe('serafort');
    expect(serafort.pack.name).toBe('app');
    for (const name of ['EnterpriseMatrixWorkflow', 'PartnerWorkflow', 'CeoDecompositionNode', 'QualityGateNode']) expect(node(name)).toBeDefined();
    expect(serafort.assets.AGENTS_DIR).toMatch(/serafort[\\/]agents$/);
  });

  it('routes an initiative through the workflow named in the spec', () => {
    const plan = resolveExecutionPlan({
      initiativeId: 'i-1',
      title: 'Charter',
      description: 'A server-run initiative that runs through the real pipeline',
      requestedBy: 'tester',
    });
    expect(plan.archetype).toBe('STRATEGIC_ENTERPRISE');
    expect(plan.requiresCeo).toBe(true);
    expect(isReadOnlyQuestion('List tools', 'list all mcp tools we have')).toBe(true);
  });

  it('hosts the application through the shared InitiativeApp contract', () => {
    const parsed = serafort.initiativeApp.parse({ initiativeId: 'i-1', title: 't', description: 'd', requestedBy: 'r' });
    expect(parsed.success).toBe(true);
    expect(serafort.initiativeApp.parse({ title: 'missing the rest' }).success).toBe(false);
    expect(serafort.createInitiativeService()).toBeDefined();
    expect(typeof serafort.runWorkflow).toBe('function');
    expect(typeof startApplicationServer).toBe('function');
  });

  it('describes itself: its own agents and workflows, and the presets its spec gives (none here)', () => {
    expect(serafort.presets()).toEqual([]);
    const catalog = serafort.catalog({ presets: serafort.presets() });
    expect(catalog.presets).toEqual([]);
    expect(catalog.agents.map((a) => a.definition).sort()).toEqual([...serafort.agents.keys()].sort());
    expect(catalog.workflows.map((w) => w.id).sort()).toEqual(['enterprise', 'partner']);
  });
});

describe('two applications in one process', () => {
  it('keeps their agents, workflows and packs apart', () => {
    expect(godlion).not.toBe(serafort);
    expect([...godlion.agents.keys()]).not.toContain('ceo');
    expect([...serafort.agents.keys()]).toContain('ceo');
    expect(godlion.getAgent('dev-ops')).not.toBe(serafort.getAgent('dev-ops'));
    expect(godlion.listWorkflows().map((w) => w.id)).toEqual(['devlopement']);
    expect(serafort.listWorkflows().map((w) => w.id).sort()).toEqual(['enterprise', 'partner']);
    expect(godlion.pack).not.toBe(serafort.pack);
    expect(godlion.host).not.toBe(serafort.host);
    expect(godlion.library).not.toBe(serafort.library);
  });

  it('routes the same request by each application\'s own workflow', () => {
    const request = { initiativeId: 'i-2', title: 'Charter', description: 'A server-run initiative that runs through the real pipeline', requestedBy: 'tester' };
    expect(godlion.resolveExecutionPlan(request).archetype).toBe('STRATEGIC_Devlopement');
    expect(serafort.resolveExecutionPlan(request).archetype).toBe('STRATEGIC_ENTERPRISE');
  });

  it('can build the same definitions again: nothing is registered process-wide', () => {
    const again = createApplication({
      id: 'again',
      name: 'again',
      envPrefix: 'AGAIN',
      assets: serafort.assets,
      initiativeSchema: InitiativeSchema,
      workflow: 'enterprise',
    });
    expect(again.agents.size).toBe(serafort.agents.size);
    expect(again.getAgent('ceo')).not.toBe(serafort.getAgent('ceo'));
    expect(createProfileApplication(loadProfile('serafort')).getAgent('ceo')).not.toBe(serafort.getAgent('ceo'));
  });

  it('is what the registry loads, together or by name', async () => {
    expect(await loadApplication('serafort')).toBe(serafort);
    expect((await loadApplications()).map((app) => app.id)).toEqual(['godlion', 'serafort', 'assistant', 'improver']);
    expect(await loadApplication('godlion')).toBe(godlion);
    expect((await loadApplications(['serafort', 'godlion'])).map((app) => app.id)).toEqual(['serafort', 'godlion']);
  });
});

describe('createDomainSchemas', () => {
  const audit = (schema: { shape: { auditRecord: { shape: object } } }) => Object.keys(schema.shape.auditRecord.shape).sort();

  it('lets an application choose the audit record and the default design system', () => {
    expect(audit(EnterpriseExecutionResultSchema)).toEqual(['ceo', 'cfo', 'ciso', 'coCeoDecision', 'cto', 'executedAt']);
    expect(audit(DevlopementExecutionResultSchema)).toEqual(['executedAt']);
    expect(UxUiDesignDeliverableSchema.parse({ initiativeId: 'i' }).designSystemPreset).toBe('EnterpriseBentoGlass');
    expect(GodlionUxSchema.parse({ initiativeId: 'i' }).designSystemPreset).toBe('DevlopementBentoGlass');
  });
});
