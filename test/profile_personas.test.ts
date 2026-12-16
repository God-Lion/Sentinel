import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createProfileApplication, discoverProfiles, loadProfile } from '../src/core/app/profile.js';
import { classifyProfileFile } from '../src/core/app/profile_editor.js';
import { NO_PERSONAS, PersonaRegistry, loadPersonas, personaFileName, readPersonaFile } from '../src/core/personas/registry.js';
import { WRITE_TOOL_NAMES } from '../src/core/app/profile.js';
import { godlion, serafort } from './support/apps.js';

const SRC = resolve(__dirname, '..', 'src', 'profiles');

/** Every file under a folder, as paths relative to it. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)).map((p) => `${entry.name}/${p}`) : [entry.name]
  );

const GOVERNANCE_BOARD = [
  'IAM_ADMINISTRATOR',
  'IDENTITY_GOVERNANCE_MANAGER',
  'COMPLIANCE_AUDITOR',
  'PRIVILEGED_USER',
  'MACHINE_SERVICE_IDENTITY',
  'HR_SPECIALIST',
  'CUSTOMER_SUCCESS_MANAGER',
  'ENTERPRISE_USER',
];

describe('profiles are data, with no TypeScript', () => {
  it.each(['godlion', 'serafort'])('%s holds no code files', (name) => {
    const code = walk(join(SRC, name)).filter((file) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file));
    expect(code).toEqual([]);
  });
});

describe('the personas of serafort', () => {
  it('has the executives, the delivery agents and the governance board, one YAML file each', () => {
    const ids = serafort.personas.list().map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['CEO', 'CTO', 'CISO', 'CFO', 'PARTNER_CISO', 'PARTNER_CTO', 'TRIAGE', 'DEV_OPS', 'WORKSPACE_ANALYST', ...GOVERNANCE_BOARD]));
    expect(ids).toHaveLength(22);
    const files = readdirSync(join(SRC, 'serafort', 'personas')).sort();
    expect(files).toEqual(ids.map(personaFileName).sort());
  });

  it('gives each governance-board persona an agent that takes it and cannot change anything', () => {
    for (const id of GOVERNANCE_BOARD) {
      const name = personaFileName(id).replace(/\.yaml$/, '');
      const text = readFileSync(join(SRC, 'serafort', 'agents', `${name}.md`), 'utf8');
      expect(text, name).toMatch(new RegExp(`^persona: ${id}\\r?$`, 'm'));
      const agent = serafort.getAgent(name);
      const tools = ((agent.tools ?? []) as Array<{ name?: string }>).map((t) => t.name ?? '');
      expect(tools.length, name).toBeGreaterThan(0);
      expect(tools.filter((t) => WRITE_TOOL_NAMES.has(t)), name).toEqual([]);
      // The persona block (goals, pain points, SLA targets) is in front of the agent's own instruction
      expect(String(agent.instruction), name).toContain(serafort.personas.get(id).roleSummary);
    }
  });

  it('can be assigned a task like any other agent of the team', () => {
    for (const id of GOVERNANCE_BOARD) expect(serafort.assignableAgents()).toContain(personaFileName(id).replace(/\.yaml$/, ''));
  });

  it('lists its personas in the catalog, which is how the governance screen gets them', () => {
    expect(serafort.catalog().personas.map((p) => p.id).sort()).toEqual(serafort.personas.list().map((p) => p.id).sort());
  });
});

describe('personas are optional', () => {
  it('godlion keeps just the CISO its workflow checks', () => {
    expect(godlion.personas.list().map((p) => p.id)).toEqual(['CISO']);
    expect(godlion.catalog().personas.map((p) => p.id)).toEqual(['CISO']);
  });

  it('no folder means no personas', () => {
    expect(loadPersonas(undefined)).toBe(NO_PERSONAS);
    expect(loadPersonas(join(tmpdir(), 'definitely-not-a-folder-of-personas'))).toBe(NO_PERSONAS);
    expect(NO_PERSONAS.size).toBe(0);
    expect(NO_PERSONAS.has('CISO')).toBe(false);
    expect(() => NO_PERSONAS.get('CISO')).toThrow(/not defined by this profile \(it has: none\)\. Add personas\/ciso\.yaml/);
  });

  describe('a team that declares none', () => {
    let root: string;
    const teamDir = () => join(root, 'plain-team');
    const build = () => {
      const { profiles } = discoverProfiles([{ dir: root, builtin: false }]);
      const loaded = loadProfile('plain-team', profiles);
      try {
        return createProfileApplication(loaded);
      } finally {
        loaded.dispose();
      }
    };

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'personas-optional-'));
      cpSync(join(SRC, 'godlion'), teamDir(), { recursive: true });
      const manifest = join(teamDir(), 'profile.yaml');
      writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/^id: .*$/m, 'id: plain-team'), 'utf8');
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('fails on load when a workflow checks a persona the team does not have', () => {
      rmSync(join(teamDir(), 'personas'), { recursive: true, force: true });
      expect(() => build()).toThrow(/sla step for persona "CISO", which this profile does not define .*personas\/ciso\.yaml/);
    });

    it('builds once the SLA step is gone, with an empty persona list', () => {
      const file = join(teamDir(), 'workflows', 'devlopement', 'pipeline.yaml');
      const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      const without = text.replace(/ *- sla:\n *persona: CISO\n *metrics:\n *identity_risk_index: .*\n/, '');
      expect(without).not.toBe(text);
      writeFileSync(file, without, 'utf8');
      const app = build();
      expect(app.personas.size).toBe(0);
      expect(app.catalog().personas).toEqual([]);
    });

    it('refuses an agent that names a persona the team does not have', () => {
      const agent = join(teamDir(), 'agents', 'triage.md');
      const text = readFileSync(agent, 'utf8').replace(/\r\n/g, '\n');
      writeFileSync(agent, text.replace('\nmodel: inherit\n', '\nmodel: inherit\npersona: CISO\n'), 'utf8');
      expect(() => build()).toThrow(/Persona 'CISO' is not defined by this profile/);
    });
  });
});

describe('reading a persona file', () => {
  let dir: string;
  const valid = readFileSync(join(SRC, 'serafort', 'personas', 'ciso.yaml'), 'utf8');
  const put = (name: string, text: string) => {
    const file = join(dir, name);
    writeFileSync(file, text, 'utf8');
    return file;
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'persona-files-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a valid file', () => {
    expect(readPersonaFile(put('ciso.yaml', valid))).toMatchObject({ id: 'CISO', category: 'SECURITY_COMPLIANCE' });
  });

  it('refuses a file not named after its id', () => {
    expect(() => readPersonaFile(put('security.yaml', valid))).toThrow(/must live in a file called ciso\.yaml/);
  });

  it('refuses an unknown key, a bad id and a bad SLA target, naming the file and the field', () => {
    expect(() => readPersonaFile(put('ciso.yaml', `${valid}surprise: 1\n`))).toThrow(/ciso\.yaml: .*surprise/);
    expect(() => readPersonaFile(put('ciso.yaml', valid.replace('id: CISO', 'id: ciso')))).toThrow(/id: must be UPPER_SNAKE_CASE/);
    expect(() => readPersonaFile(put('ciso.yaml', valid.replace('operator: <=', 'operator: "!="')))).toThrow(/slatargets\.0\.operator|slaTargets\.0\.operator/);
    expect(() => readPersonaFile(put('ciso.yaml', valid.replace('enforcementLevel: HARD_GATE', 'enforcementLevel: SOFT')))).toThrow(/enforcementLevel/);
  });

  it('refuses text that is not YAML and a file that is too large', () => {
    expect(() => readPersonaFile(put('ciso.yaml', 'id: [unclosed'))).toThrow(/not valid YAML/);
    expect(() => readPersonaFile(put('ciso.yaml', `${valid}${'#'.repeat(70 * 1024)}\n`))).toThrow(/the limit is/);
  });

  it('loads a folder in file order and refuses the same persona twice', () => {
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    writeFileSync(join(folder, 'ciso.yaml'), valid, 'utf8');
    writeFileSync(join(folder, 'cfo.yaml'), readFileSync(join(SRC, 'serafort', 'personas', 'cfo.yaml'), 'utf8'), 'utf8');
    writeFileSync(join(folder, 'notes.txt'), 'ignored', 'utf8');
    expect(loadPersonas(folder).list().map((p) => p.id)).toEqual(['CFO', 'CISO']);

    const persona = readPersonaFile(join(folder, 'ciso.yaml'));
    expect(() => new PersonaRegistry([persona, persona])).toThrow(/defined twice/);
  });

  it('looks a persona up in any letter case and renders its instruction from its own data', () => {
    const registry = loadPersonas(join(SRC, 'serafort', 'personas'));
    expect(registry.get('ciso').id).toBe('CISO');
    expect(registry.instruction('CISO', 'Prioritize SOC 2 audits.')).toContain('ADDITIONAL DOMAIN DIRECTIVES:\nPrioritize SOC 2 audits.');
    expect(registry.byCategory('EXECUTIVE_LEADERSHIP').map((p) => p.id)).toEqual(expect.arrayContaining(['CEO', 'CTO', 'CFO']));
  });
});

describe('the profile editor and persona files', () => {
  it('accepts personas/<name>.yaml and nothing else under personas/', () => {
    expect(classifyProfileFile('personas/ciso.yaml')).toBe('persona');
    expect(classifyProfileFile('personas/partner-cto.yaml')).toBe('persona');
    expect(classifyProfileFile('personas/CISO.yaml')).toBeNull();
    expect(classifyProfileFile('personas/ciso.md')).toBeNull();
    expect(classifyProfileFile('personas/deep/ciso.yaml')).toBeNull();
    expect(existsSync(join(SRC, 'serafort', 'personas'))).toBe(true);
  });
});
