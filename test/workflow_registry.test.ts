import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWorkflow, loadWorkflows, discoverWorkflowIds, renderTemplate } from '../src/core/index.js';
import { WORKFLOWS_DIR } from './support/apps.js';
import { godlion, resolveExecutionPlan } from './support/apps.js';

const { getWorkflow, listWorkflows } = godlion;
const workflowRegistry = godlion.workflows;

const fakeAgents = new Map<string, any>([
  ['serafort-ceo', { name: 'SerafortCeoAgent' }],
  ['serafort-cto', { name: 'SerafortCtoAgent' }],
]);

const sources = (prompts: Record<string, string> = {}) => ({
  agents: fakeAgents,
  readPrompt: (n: string) => {
    if (!(n in prompts)) throw new Error('missing');
    return prompts[n];
  },
});

function writeWorkflow(root: string, id: string, yaml: string, prompts: Record<string, string> = {}) {
  mkdirSync(join(root, id, 'prompts'), { recursive: true });
  writeFileSync(join(root, id, 'pipeline.yaml'), yaml);
  for (const [name, body] of Object.entries(prompts)) writeFileSync(join(root, id, 'prompts', `${name}.md`), body);
}

describe('workflow registry (src/profiles/godlion/workflows)', () => {
  it('registers every workflow folder automatically', () => {
    const onDisk = readdirSync(WORKFLOWS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    expect(workflowRegistry.size).toBe(onDisk);
    expect(listWorkflows().map((w) => w.id)).toEqual(expect.arrayContaining(['devlopement']));
    expect(() => getWorkflow('nope')).toThrow(/Available:/);
  });

  it('binds every stage of every workflow to a real agent', () => {
    for (const wf of listWorkflows()) {
      for (const [id, stage] of wf.stages) {
        // A stage that is pure code (an `action` and no agent) has nothing to bind
        if (stage.agent === undefined) expect(stage.action, `${wf.id}/${id}`).toBeDefined();
        else expect(wf.agent(id).name, `${wf.id}/${id}`).toMatch(/Agent$/);
      }
    }
    const devlopement = getWorkflow('devlopement');
    expect(devlopement.agent('software_engineer').name).toBe('SoftwareEngineerAgent');
    expect(devlopement.agent('devops_review').name).toBe('DevOpsAgent');
    expect(devlopement.maxRemediationIterations).toBe(3);
  });

  it('uses every prompt file that exists and no placeholder is malformed', () => {
    for (const wf of listWorkflows()) {
      const dir = join(WORKFLOWS_DIR, wf.id, 'prompts');
      const files = readdirSync(dir).filter((f) => f.endsWith('.md'));
      expect([...wf.stages.values()].filter((s) => s.template !== undefined).length, wf.id).toBe(files.length);
      for (const f of files) {
        const body = readFileSync(join(dir, f), 'utf8');
        expect(body.replace(/\{\{\s*\w+\s*\}\}/g, ''), `${wf.id}/${f}`).not.toMatch(/\{\{|\}\}/);
      }
    }
  });

  it('resolves every `requires` flag against a real execution plan', () => {
    const plan = resolveExecutionPlan({ initiativeId: 'i', title: 'Add login', description: 'd', requestedBy: 'u', isHighImpact: false, targetDirectory: 'src' } as any);
    for (const wf of listWorkflows()) for (const id of wf.stages.keys()) expect(typeof wf.isRequired(plan, id), `${wf.id}/${id}`).toBe('boolean');
  });

  it('renders the original prompt wording', () => {
    const devlopement = getWorkflow('devlopement');
    expect(devlopement.prompt('workspace_inquiry', { title: 'T', description: 'D', targetDirectory: 'src' })).toBe(
      'Answer this question about the connected codebase (read-only, do not change anything):\nQuestion: T\nDetails: D\nTarget Directory: src'
    );
  });
});

describe('renderTemplate', () => {
  it('fills placeholders in one pass and never re-expands substituted values', () => {
    expect(renderTemplate('A {{x}} B {{ y }}', { x: '{{y}}', y: 2 })).toBe('A {{y}} B 2');
  });
  it('renders undefined/null as empty and throws on an unsupplied variable', () => {
    expect(renderTemplate('[{{x}}]', { x: undefined })).toBe('[]');
    expect(() => renderTemplate('{{missing}}', {}, 'stage')).toThrow(/missing/);
  });
});

describe('parseWorkflow validation', () => {
  const ok = 'description: d\nstages:\n  a:\n    agent: serafort-ceo\n    prompt: p\n    requires: requiresCeo\n';

  it('accepts a valid definition and defaults max_iterations', () => {
    const wf = parseWorkflow('w', ok, sources({ p: 'Hi {{x}}\n' }));
    expect(wf.stage('a')).toMatchObject({ agent: 'serafort-ceo', template: 'Hi {{x}}', requires: 'requiresCeo' });
    expect(wf.maxRemediationIterations).toBe(3);
    expect(wf.description).toBe('d');
    expect(wf.isRequired({ requiresCeo: false }, 'a')).toBe(false);
    expect(() => wf.isRequired({}, 'a')).toThrow(/not a boolean/);
    expect(wf.agent('a').name).toBe('SerafortCeoAgent');
  });

  it.each([
    ['unknown agent', 'stages:\n  a:\n    agent: ghost\n', /ghost/],
    ['missing prompt file', 'stages:\n  a:\n    agent: serafort-ceo\n    prompt: nope\n', /nope/],
    ['unknown stage key', 'stages:\n  a:\n    agent: serafort-ceo\n    agnet: x\n', /unknown key/],
    ['unknown top-level key', 'stagez: {}\n', /unknown top-level key/],
    ['bad stage id', 'stages:\n  Bad-Id:\n    agent: serafort-ceo\n', /snake_case/],
    ['bad max_iterations', 'remediation:\n  max_iterations: 0\nstages:\n  a:\n    agent: serafort-ceo\n', /max_iterations/],
    ['empty stages', 'stages: {}\n', /non-empty/],
  ])('rejects %s and names the workflow', (_name, yaml, message) => {
    expect(() => parseWorkflow('w', yaml, sources())).toThrow(message);
    expect(() => parseWorkflow('w', yaml, sources())).toThrow(/Workflow "w"/);
  });
});

describe('workflow discovery', () => {
  it('picks up a newly added workflow folder with no code change, ignoring folders without pipeline.yaml and _ folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'workflows-'));
    writeWorkflow(root, 'one', 'stages:\n  a:\n    agent: serafort-ceo\n    prompt: p\n', { p: 'Hi {{x}}' });
    mkdirSync(join(root, 'no-yaml'));
    writeWorkflow(root, '_draft', 'stages:\n  a:\n    agent: serafort-ceo\n');
    expect(discoverWorkflowIds(root)).toEqual(['one']);

    writeWorkflow(root, 'brand-new', 'stages:\n  s:\n    agent: serafort-cto\n');
    const loaded = loadWorkflows(fakeAgents as any, root);
    expect([...loaded.keys()]).toEqual(['brand-new', 'one']);
    expect(loaded.get('brand-new')!.agent('s').name).toBe('SerafortCtoAgent');
  });
});
