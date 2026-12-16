import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BUILTIN_PROFILES_DIR,
  PROFILE_ID_PATTERN,
  discoverProfiles,
  loadProfile,
  profileChain,
  readRawManifest,
  resolveManifest,
  createProfileApplication,
} from '../src/core/app/profile.js';
import { applicationNames, listProfiles, loadApplication, loadApplications, reloadApplication } from '../src/core/apps.js';
import { godlion } from './support/apps.js';

let userDir: string;
const roots = () => [
  { dir: BUILTIN_PROFILES_DIR, builtin: true },
  { dir: userDir, builtin: false },
];

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};

/** A profile folder. `manifest` is the YAML lines of profile.yaml below the id; `files` are paths under the folder. */
function profile(id: string, manifest: string, files: Record<string, string> = {}): string {
  const dir = path.join(userDir, id);
  write(path.join(dir, 'profile.yaml'), `id: ${id}\n${manifest}\n`);
  for (const [file, text] of Object.entries(files)) write(path.join(dir, file), text);
  return dir;
}

const AGENT = (name: string, description: string, tools = 'read_file') =>
  `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\nYou are ${name}.\n`;

beforeEach(() => {
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-test-'));
});

afterEach(() => {
  fs.rmSync(userDir, { recursive: true, force: true });
});

describe('built-in profiles', () => {
  it('are found beside core, godlion first', () => {
    const { profiles, problems } = discoverProfiles(roots());
    expect(problems).toEqual([]);
    expect([...profiles.keys()]).toEqual(['godlion', 'serafort', 'assistant']);
    expect(profiles.get('godlion')).toMatchObject({ builtin: true });
  });

  it('carry what their manifest says', () => {
    const godlionManifest = loadProfile('godlion').manifest;
    expect(godlionManifest).toMatchObject({
      id: 'godlion',
      workflow: 'devlopement',
      envPrefix: 'GODLION',
      schema: { designSystemPreset: 'DevlopementBentoGlass', auditFields: [] },
    });
    expect(godlionManifest.presets.length).toBeGreaterThan(0);

    const serafortManifest = loadProfile('serafort').manifest;
    expect(serafortManifest).toMatchObject({ workflow: 'enterprise', envPrefix: 'SERAFORT', presets: [] });
    expect(serafortManifest.schema.auditFields).toEqual(['ceo', 'cto', 'ciso', 'cfo', 'coCeoDecision']);
  });

  it('expose the application facts the server and UI read', () => {
    expect(godlion.profile).toMatchObject({ builtin: true });
    expect(godlion.profile.description).toMatch(/Software-delivery/);
    expect(godlion.schemas.UxUiDesignDeliverableSchema.parse({ initiativeId: 'i' }).designSystemPreset).toBe('DevlopementBentoGlass');
  });
});

describe('a user profile', () => {
  it('is discovered beside the built-in ones and builds into its own application', () => {
    profile('ops-team', 'name: Ops team\nextends: godlion');
    const { profiles } = discoverProfiles(roots());
    expect([...profiles.keys()]).toEqual(['godlion', 'serafort', 'assistant', 'ops-team']);
    expect(profiles.get('ops-team')).toMatchObject({ builtin: false });

    const app = createProfileApplication(loadProfile('ops-team', profiles));
    expect(app.id).toBe('ops-team');
    expect(app.name).toBe('Ops team');
    expect(app.profile).toMatchObject({ builtin: false, extends: 'godlion' });
    expect(app.resolveExecutionPlan({ initiativeId: 'i', title: 'Fix typo', description: 'Fix a typo', requestedBy: 'u' } as any).archetype).toBe(
      'BUGFIX_OR_QUICK_EDIT'
    );
  });

  it('inherits the parent\'s files and replaces the ones it has itself', () => {
    profile('custom-eng', 'extends: godlion', {
      'agents/software-engineer.md': AGENT('software-engineer', 'A careful engineer that only reads.'),
    });
    const app = createProfileApplication(loadProfile('custom-eng', discoverProfiles(roots()).profiles));

    expect([...app.agents.keys()].sort()).toEqual([...godlion.agents.keys()].sort());
    const catalog = app.catalog();
    expect(catalog.agents.find((a) => a.definition === 'software-engineer')?.description).toBe('A careful engineer that only reads.');
    expect(catalog.agents.find((a) => a.definition === 'dev-ops')?.description).toBe(
      godlion.catalog().agents.find((a) => a.definition === 'dev-ops')?.description
    );
    expect(app.getAgent('software-engineer')).not.toBe(godlion.getAgent('software-engineer'));
  });

  it('may add an agent of its own and inherits manifest fields it leaves out', () => {
    profile('extra-agent', 'extends: serafort\nschema:\n  designSystemPreset: MyGlass', {
      'agents/reviewer.md': AGENT('reviewer', 'Reviews diffs.'),
    });
    const { manifest } = loadProfile('extra-agent', discoverProfiles(roots()).profiles);
    expect(manifest).toMatchObject({ workflow: 'enterprise', envPrefix: 'EXTRA_AGENT', extends: 'serafort' });
    // the schema merges field by field: the audit fields come from the parent, the design system from the child
    expect(manifest.schema).toEqual({ designSystemPreset: 'MyGlass', auditFields: ['ceo', 'cto', 'ciso', 'cfo', 'coCeoDecision'] });

    const app = createProfileApplication(loadProfile('extra-agent', discoverProfiles(roots()).profiles));
    expect(app.agents.has('reviewer')).toBe(true);
    expect(app.agents.has('ceo')).toBe(true);
    expect(app.listWorkflows().map((w) => w.id).sort()).toEqual(['enterprise', 'partner']);
  });

  it('reads presets from a file beside the manifest or from the manifest itself', () => {
    profile('with-file', 'extends: godlion\npresets: tasks.json', {
      'tasks.json': JSON.stringify([
        { title: 'Ship it', description: 'Ship the thing.', isHighImpact: false },
        { title: '', description: 'invalid: no title', isHighImpact: false },
      ]),
    });
    profile('inline', 'extends: godlion\npresets:\n  - title: Inline task\n    description: From the manifest.\n    isHighImpact: true');
    const profiles = discoverProfiles(roots()).profiles;
    expect(loadProfile('with-file', profiles).manifest.presets.map((p) => p.title)).toEqual(['Ship it']);
    expect(loadProfile('inline', profiles).manifest.presets).toEqual([{ title: 'Inline task', description: 'From the manifest.', isHighImpact: true }]);
  });

  it('fails on load, naming the typo, when its definitions are wrong', () => {
    profile('typo', 'extends: godlion', { 'agents/software-engineer.md': AGENT('software-engineer', 'x', 'read_file, no_such_tool') });
    expect(() => createProfileApplication(loadProfile('typo', discoverProfiles(roots()).profiles))).toThrow(/unknown tool "no_such_tool"/);
  });
});

describe('profile manifests that are refused', () => {
  const problemsOf = () => discoverProfiles(roots()).problems.map((p) => p.error);

  it('an unknown key, a bad id, an id that does not match the folder', () => {
    profile('odd-key', 'extends: godlion\nflavour: mint');
    write(path.join(userDir, 'Bad_Name', 'profile.yaml'), 'id: Bad_Name\n');
    write(path.join(userDir, 'wrong-folder', 'profile.yaml'), 'id: another-id\n');
    const problems = problemsOf();
    expect(problems.some((e) => /odd-key.*flavour|flavour/.test(e))).toBe(true);
    expect(problems.some((e) => /kebab-case/.test(e))).toBe(true);
    expect(problems.some((e) => /must match the folder name/.test(e))).toBe(true);
    // none of them is served, the others still are
    expect([...discoverProfiles(roots()).profiles.keys()]).toEqual(['godlion', 'serafort', 'assistant']);
  });

  it('YAML that does not parse, and a manifest over the size limit', () => {
    write(path.join(userDir, 'broken', 'profile.yaml'), 'id: broken\nname: [unclosed\n');
    write(path.join(userDir, 'huge', 'profile.yaml'), `id: huge\ndescription: ${'x'.repeat(70 * 1024)}\n`);
    const problems = problemsOf();
    expect(problems.some((e) => /not valid YAML/.test(e))).toBe(true);
    expect(problems.some((e) => /the limit is/.test(e))).toBe(true);
  });

  it('a user profile that reuses a built-in id', () => {
    const dir = path.join(userDir, 'godlion');
    write(path.join(dir, 'profile.yaml'), 'id: godlion\nextends: serafort\n');
    const { profiles, problems } = discoverProfiles(roots());
    expect(profiles.get('godlion')?.builtin).toBe(true);
    expect(problems[0].error).toMatch(/already taken/);
  });

  it('an extends cycle, an unknown parent, a chain that is too deep', () => {
    profile('cycle-a', 'extends: cycle-b');
    profile('cycle-b', 'extends: cycle-a');
    profile('orphan', 'extends: nobody');
    const profiles = discoverProfiles(roots()).profiles;
    expect(() => profileChain('cycle-a', profiles)).toThrow(/cycle/);
    expect(() => profileChain('orphan', profiles)).toThrow(/extends "nobody", which does not exist/);

    profile('deep-0', 'extends: godlion');
    for (let i = 1; i <= 6; i++) profile(`deep-${i}`, `extends: deep-${i - 1}`);
    expect(() => profileChain('deep-6', discoverProfiles(roots()).profiles)).toThrow(/deeper than/);
  });

  it('a profile with no workflow or design system anywhere in its chain', () => {
    profile('incomplete', 'name: Incomplete');
    const profiles = discoverProfiles(roots()).profiles;
    expect(() => resolveManifest(profileChain('incomplete', profiles))).toThrow(/names no "workflow"/);
  });

  it('a standalone profile missing its agents folder', () => {
    profile('no-agents', 'workflow: devlopement\nschema:\n  designSystemPreset: X');
    expect(() => loadProfile('no-agents', discoverProfiles(roots()).profiles)).toThrow(/has no "agents" folder/);
  });

  it('accepts only kebab-case ids, which are also safe folder names', () => {
    for (const ok of ['godlion', 'ops-team', 'a1']) expect(PROFILE_ID_PATTERN.test(ok)).toBe(true);
    for (const bad of ['', 'x', 'Ops', '../etc', 'a/b', 'a b', '-lead', '1team', 'a'.repeat(41)]) expect(PROFILE_ID_PATTERN.test(bad)).toBe(false);
    expect(() => readRawManifest(path.join(userDir, 'missing'))).toThrow(/no profile.yaml/);
  });
});

describe('the application registry and user profiles', () => {
  const saved = process.env.PIPELINE_PROFILES_DIR;
  beforeEach(() => {
    process.env.PIPELINE_PROFILES_DIR = userDir;
  });
  afterEach(() => {
    process.env.PIPELINE_PROFILES_DIR = saved;
    for (const id of ['mine', 'broken-one']) reloadApplication(id);
  });

  it('lists and loads a user profile next to the built-in ones', async () => {
    profile('mine', 'extends: godlion');
    expect(applicationNames()).toEqual(['godlion', 'serafort', 'assistant', 'improver', 'mine']);
    expect((await loadApplications()).map((app) => app.id)).toEqual(['godlion', 'serafort', 'assistant', 'improver', 'mine']);
    expect(await loadApplication('mine')).toBe(await loadApplication('mine'));
  });

  it('leaves a broken user profile out of "all", but reports it when it is named', async () => {
    profile('mine', 'extends: godlion');
    profile('broken-one', 'extends: godlion', { 'agents/dev-ops.md': AGENT('dev-ops', 'x', 'no_such_tool') });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (message: string) => void warnings.push(message);
    try {
      expect((await loadApplications()).map((app) => app.id)).toEqual(['godlion', 'serafort', 'assistant', 'improver', 'mine']);
    } finally {
      console.warn = warn;
    }
    expect(warnings.join('\n')).toMatch(/Profile "broken-one" was left out: .*no_such_tool/);
    await expect(loadApplication('broken-one')).rejects.toThrow(/no_such_tool/);
    expect(listProfiles().profiles.has('broken-one')).toBe(true);
  });

  it('picks up an edit after reloadApplication, and the old instance keeps what it loaded', async () => {
    const dir = profile('mine', 'extends: godlion');
    const before = await loadApplication('mine');
    write(path.join(dir, 'agents', 'dev-ops.md'), AGENT('dev-ops', 'Edited after the first load.'));

    expect(await loadApplication('mine')).toBe(before);
    reloadApplication('mine');
    const after = await loadApplication('mine');
    expect(after).not.toBe(before);
    expect(after.catalog().agents.find((a) => a.definition === 'dev-ops')?.description).toBe('Edited after the first load.');
    expect(before.catalog().agents.find((a) => a.definition === 'dev-ops')?.description).not.toBe('Edited after the first load.');
  });
});

describe('merged copies of profiles that extend another', () => {
  it('removes copies an earlier process left behind, but only stale ones, and its own on dispose', async () => {
    const root = process.env.PIPELINE_TMP_DIR!;
    const stale = path.join(root, 'pipeline-profile-gone-abc123');
    const fresh = path.join(root, 'pipeline-profile-running-abc123');
    const unrelated = path.join(root, 'something-else');
    for (const dir of [stale, fresh, unrelated]) fs.mkdirSync(dir, { recursive: true });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(unrelated, twoDaysAgo, twoDaysAgo);

    // the sweep runs once per process, so load a fresh copy of the module
    vi.resetModules();
    const fresh_ = await import('../src/core/app/profile.js');
    profile('sweeper', 'extends: godlion');
    const loaded = fresh_.loadProfile('sweeper', fresh_.discoverProfiles(roots()).profiles);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true); // not ours: only pipeline-profile-* goes
    expect(fs.existsSync(loaded.assets.AGENTS_DIR)).toBe(true);

    loaded.dispose();
    expect(fs.existsSync(loaded.assets.AGENTS_DIR)).toBe(false);
    for (const dir of [fresh, unrelated]) fs.rmSync(dir, { recursive: true, force: true });
  });
});
