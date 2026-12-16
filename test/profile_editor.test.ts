import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTIN_PROFILES_DIR, discoverProfiles, profileChain, readRawManifest, type ProfileSource } from '../src/core/app/profile.js';
import {
  MAX_FILE_BYTES,
  MAX_FILES_PER_PROFILE,
  ProfileEditError,
  assertProfileFilePath,
  classifyProfileFile,
  createProfile,
  deleteProfileFile,
  deleteProfileFolder,
  dependentsOf,
  formatManifest,
  listProfileFiles,
  readProfileFile,
  writeProfileFile,
  writeProfileManifest,
} from '../src/core/app/profile_editor.js';
import { formatAgentDefinition, parseAgentDefinition } from '../src/profiles/shared/agent_format.js';

let root: string;
const roots = () => [
  { dir: BUILTIN_PROFILES_DIR, builtin: true },
  { dir: root, builtin: false },
];
const profiles = () => discoverProfiles(roots()).profiles;
const chainOf = (id: string) => profileChain(id, profiles());
const statusOf = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof ProfileEditError ? err.status : -1;
  }
  return undefined;
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-editor-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('which files a profile may hold', () => {
  it('classifies the shapes of definition files', () => {
    expect(classifyProfileFile('agents/dev-ops.md')).toBe('agent');
    expect(classifyProfileFile('agents/_draft.md')).toBe('agent');
    expect(classifyProfileFile('workflows/enterprise/pipeline.yaml')).toBe('workflow');
    expect(classifyProfileFile('workflows/enterprise/prompts/ceo-decomposition.md')).toBe('prompt');
    expect(classifyProfileFile('nodes/app.yaml')).toBe('nodes');
    expect(classifyProfileFile('presets.json')).toBe('presets');
  });

  it.each([
    ['a traversal', '../profile.yaml'],
    ['a traversal inside a path', 'agents/../../x.md'],
    ['a traversal between shapes', 'workflows/../agents/x.md'],
    ['an absolute path', '/etc/passwd'],
    ['a drive path', 'C:/Windows/win.ini'],
    ['a backslash', 'agents\\x.md'],
    ['a null byte', 'agents/x.md\0.png'],
    ['an alternate data stream', 'agents/x.md:secret'],
    ['a hidden file', 'agents/.x.md'],
    ['an upper-case name', 'agents/CON.md'],
    ['the wrong extension', 'agents/x.txt'],
    ['a script', 'agents/x.mjs'],
    ['the manifest (saved through its own route)', 'profile.yaml'],
    ['an unknown folder', 'scripts/x.md'],
    ['a prompt nested too deep', 'workflows/a/prompts/b/c.md'],
    ['an empty segment', 'agents//x.md'],
    ['a dot segment', 'agents/./x.md'],
    ['a path that is too long', `agents/${'a'.repeat(300)}.md`],
    ['an empty path', ''],
  ])('refuses %s', (_label, candidate) => {
    expect(() => assertProfileFilePath(candidate)).toThrow(ProfileEditError);
    expect(statusOf(() => assertProfileFilePath(candidate))).toBe(400);
  });

  it('refuses values that are not paths at all', () => {
    for (const value of [undefined, null, 42, {}, ['agents/x.md']]) expect(statusOf(() => assertProfileFilePath(value))).toBe(400);
  });
});

describe('creating a profile', () => {
  const make = (over: Record<string, unknown> = {}) =>
    createProfile(root, profiles(), { id: 'new-team', name: 'New team', description: 'For tests', from: 'godlion', ...over });

  it('by extending: a manifest that names its parent and nothing else', () => {
    const dir = make();
    expect(dir).toBe(path.join(root, 'new-team'));
    expect(fs.readdirSync(dir)).toEqual(['profile.yaml']);
    expect(readRawManifest(dir)).toMatchObject({ id: 'new-team', name: 'New team', description: 'For tests', extends: 'godlion' });
    expect(chainOf('new-team').map((s) => s.id)).toEqual(['godlion', 'new-team']);
  });

  it('by copying: its own copy of every file, no longer following the parent', () => {
    make({ id: 'copy-team', mode: 'copy', from: 'serafort' });
    const manifest = readRawManifest(path.join(root, 'copy-team'));
    expect(manifest.extends).toBeUndefined();
    expect(manifest).toMatchObject({ workflow: 'enterprise', schema: { designSystemPreset: 'EnterpriseBentoGlass', auditFields: ['ceo', 'cto', 'ciso', 'cfo', 'coCeoDecision'] } });
    const files = listProfileFiles(chainOf('copy-team'));
    expect(files.every((f) => f.own && f.source === 'copy-team')).toBe(true);
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['agents/ceo.md', 'workflows/enterprise/pipeline.yaml', 'workflows/partner/prompts/cto-plan.md', 'nodes/app.yaml']));
    expect(files.map((f) => f.path).sort()).toEqual(listProfileFiles(chainOf('serafort')).map((f) => f.path).sort());
  });

  it('a copy made from an extending profile holds the inherited files too, and its presets inline', () => {
    make({ id: 'mid-team' });
    make({ id: 'flat-team', mode: 'copy', from: 'mid-team' });
    expect(fs.existsSync(path.join(root, 'flat-team', 'agents', 'dev-ops.md'))).toBe(true);
    const presets = readRawManifest(path.join(root, 'flat-team')).presets;
    expect(Array.isArray(presets) && presets.length > 0).toBe(true);
    expect(fs.existsSync(path.join(root, 'flat-team', 'presets.json'))).toBe(false);
  });

  it.each([
    ['a bad id', { id: 'Bad Id' }, 400],
    ['a traversal id', { id: '../evil' }, 400],
    ['a one-letter id', { id: 'x' }, 400],
    ['no name', { name: '  ' }, 400],
    ['a long name', { name: 'x'.repeat(81) }, 400],
    ['an unknown mode', { mode: 'move' }, 400],
    ['an unknown parent', { from: 'nobody' }, 404],
    ['an id a built-in profile has', { id: 'godlion' }, 409],
  ])('refuses %s', (_label, over, status) => {
    expect(statusOf(() => make(over))).toBe(status);
    expect(fs.readdirSync(root)).toEqual([]); // nothing half-made is left behind
  });

  it('refuses an id that is already taken, and leaves the existing profile alone', () => {
    make();
    const before = fs.readFileSync(path.join(root, 'new-team', 'profile.yaml'), 'utf8');
    expect(statusOf(() => make({ name: 'Another' }))).toBe(409);
    expect(fs.readFileSync(path.join(root, 'new-team', 'profile.yaml'), 'utf8')).toBe(before);
    expect(fs.readdirSync(root).filter((n) => n.startsWith('.creating'))).toEqual([]);
  });
});

describe('the files of a profile', () => {
  let own: ProfileSource;
  beforeEach(() => {
    createProfile(root, profiles(), { id: 'files-team', name: 'Files team', from: 'godlion' });
    own = profiles().get('files-team')!;
  });

  it('lists what it uses: inherited files, and its own marked as such, overrides naming what they replace', () => {
    writeProfileFile(own, 'agents/dev-ops.md', '---\nname: dev-ops\ndescription: mine\ntools: read_file\n---\nx');
    writeProfileFile(own, 'agents/reviewer.md', '---\nname: reviewer\ndescription: new\ntools: read_file\n---\nx');
    const files = Object.fromEntries(listProfileFiles(chainOf('files-team')).map((f) => [f.path, f]));

    expect(files['agents/dev-ops.md']).toMatchObject({ own: true, source: 'files-team', overrides: 'godlion', kind: 'agent' });
    expect(files['agents/reviewer.md']).toMatchObject({ own: true });
    expect(files['agents/reviewer.md'].overrides).toBeUndefined();
    expect(files['agents/software-engineer.md']).toMatchObject({ own: false, source: 'godlion' });
    expect(Object.keys(files)).toEqual(Object.keys(files).sort());
  });

  it('reads the profile\'s own copy where it has one, else the inherited file', () => {
    expect(readProfileFile(chainOf('files-team'), 'agents/dev-ops.md')).toMatchObject({ own: false, source: 'godlion' });
    writeProfileFile(own, 'agents/dev-ops.md', 'mine');
    expect(readProfileFile(chainOf('files-team'), 'agents/dev-ops.md')).toEqual({ path: 'agents/dev-ops.md', content: 'mine', source: 'files-team', own: true });
    expect(statusOf(() => readProfileFile(chainOf('files-team'), 'agents/nobody.md'))).toBe(404);
    expect(statusOf(() => readProfileFile(chainOf('files-team'), '../profile.yaml'))).toBe(400);
  });

  it('saves into its own folder only: the parent\'s file is untouched', () => {
    const parentFile = path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'dev-ops.md');
    const before = fs.readFileSync(parentFile, 'utf8');
    expect(writeProfileFile(own, 'agents/dev-ops.md', 'override')).toEqual({ path: 'agents/dev-ops.md', created: true });
    expect(writeProfileFile(own, 'agents/dev-ops.md', 'override again')).toEqual({ path: 'agents/dev-ops.md', created: false });
    expect(fs.readFileSync(parentFile, 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(root, 'files-team', 'agents', 'dev-ops.md'), 'utf8')).toBe('override again');
  });

  it('writes whole files or nothing, leaving no temporary file', () => {
    writeProfileFile(own, 'workflows/mine/prompts/intro.md', 'hello');
    const all = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(dir, e.name)) : [e.name]));
    expect(all(path.join(root, 'files-team')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses content that is too big, not text, or not a string', () => {
    expect(statusOf(() => writeProfileFile(own, 'agents/a.md', 'x'.repeat(MAX_FILE_BYTES + 1)))).toBe(413);
    expect(statusOf(() => writeProfileFile(own, 'agents/a.md', 'x'.repeat(MAX_FILE_BYTES)))).toBeUndefined();
    expect(statusOf(() => writeProfileFile(own, 'agents/b.md', 'a\0b'))).toBe(400);
    expect(statusOf(() => writeProfileFile(own, 'agents/c.md', 42))).toBe(400);
    expect(statusOf(() => writeProfileFile(own, 'agents/d.md', undefined))).toBe(400);
  });

  it('refuses a path outside the allowed shapes before touching the disk', () => {
    for (const bad of ['../profile.yaml', 'profile.yaml', 'agents/../../escape.md', '/tmp/x.md', 'agents\\x.md']) {
      expect(statusOf(() => writeProfileFile(own, bad, 'x'))).toBe(400);
    }
    expect(fs.readdirSync(root)).toEqual(['files-team']);
    expect(fs.readdirSync(path.join(root, 'files-team'))).toEqual(['profile.yaml']);
  });

  it('refuses to write through a link that leaves the profile', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-editor-outside-'));
    try {
      try {
        fs.symlinkSync(outside, path.join(root, 'files-team', 'agents'), 'junction');
      } catch {
        return; // this machine does not allow links: nothing to check
      }
      expect(statusOf(() => writeProfileFile(own, 'agents/escape.md', 'x'))).toBe(400);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('holds at most MAX_FILES_PER_PROFILE files, but still lets an existing one be saved', () => {
    for (let i = 0; i < MAX_FILES_PER_PROFILE; i++) writeProfileFile(own, `agents/a${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}x.md`, 'x');
    expect(statusOf(() => writeProfileFile(own, 'agents/one-too-many.md', 'x'))).toBe(409);
    expect(statusOf(() => writeProfileFile(own, 'agents/aa0x.md', 'changed'))).toBeUndefined();
  });

  it('deleting an override reverts to the inherited file; deleting a file it added removes it', () => {
    writeProfileFile(own, 'agents/dev-ops.md', 'override');
    writeProfileFile(own, 'agents/reviewer.md', 'added');
    deleteProfileFile(own, 'agents/dev-ops.md');
    expect(readProfileFile(chainOf('files-team'), 'agents/dev-ops.md')).toMatchObject({ source: 'godlion', own: false });
    deleteProfileFile(own, 'agents/reviewer.md');
    expect(statusOf(() => readProfileFile(chainOf('files-team'), 'agents/reviewer.md'))).toBe(404);
  });

  it('cannot delete an inherited file, or one that is not there', () => {
    expect(statusOf(() => deleteProfileFile(own, 'agents/software-engineer.md'))).toBe(404);
    expect(statusOf(() => deleteProfileFile(own, 'agents/nobody.md'))).toBe(404);
    expect(statusOf(() => deleteProfileFile(own, '../profile.yaml'))).toBe(400);
    expect(fs.existsSync(path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'software-engineer.md'))).toBe(true);
  });

  it('deleting a workflow\'s pipeline removes the whole own workflow folder with its prompts; a last prompt takes its folder', () => {
    writeProfileFile(own, 'workflows/side/pipeline.yaml', 'x');
    writeProfileFile(own, 'workflows/side/prompts/one.md', 'x');
    writeProfileFile(own, 'workflows/side/prompts/two.md', 'x');
    deleteProfileFile(own, 'workflows/side/prompts/one.md');
    expect(fs.existsSync(path.join(root, 'files-team', 'workflows', 'side', 'prompts', 'two.md'))).toBe(true);
    const gone = deleteProfileFile(own, 'workflows/side/pipeline.yaml');
    expect(gone.removed.sort()).toEqual(['workflows/side/pipeline.yaml', 'workflows/side/prompts/two.md']);
    expect(fs.existsSync(path.join(root, 'files-team', 'workflows', 'side'))).toBe(false);

    writeProfileFile(own, 'workflows/solo/prompts/only.md', 'x');
    deleteProfileFile(own, 'workflows/solo/prompts/only.md');
    expect(fs.existsSync(path.join(root, 'files-team', 'workflows', 'solo', 'prompts'))).toBe(false);
  });
});

describe('the manifest', () => {
  let own: ProfileSource;
  beforeEach(() => {
    createProfile(root, profiles(), { id: 'manifest-team', name: 'Manifest team', from: 'godlion' });
    own = profiles().get('manifest-team')!;
  });

  it('is saved as YAML that reads back the same, with the id first', () => {
    const saved = writeProfileManifest(own, {
      id: 'manifest-team',
      name: 'Renamed',
      description: 'Changed',
      extends: 'godlion',
      schema: { designSystemPreset: 'MyGlass', auditFields: ['ceo'] },
      ui: { icon: 'rocket' },
      presets: [{ title: 'A task', description: 'Do it.', isHighImpact: false }],
    });
    const text = fs.readFileSync(path.join(root, 'manifest-team', 'profile.yaml'), 'utf8');
    expect(text.split('\n').filter((l) => !l.startsWith('#'))[0]).toBe('version: 1');
    expect(readRawManifest(path.join(root, 'manifest-team'))).toEqual({ ...saved, version: 1 });
    expect(formatManifest(saved)).toBe(text);
  });

  it.each([
    ['another id', { id: 'someone-else', name: 'x', extends: 'godlion' }],
    ['extending itself', { id: 'manifest-team', name: 'x', extends: 'manifest-team' }],
    ['an unknown key', { id: 'manifest-team', name: 'x', flavour: 'mint' }],
    ['a bad env prefix', { id: 'manifest-team', name: 'x', envPrefix: 'not valid!' }],
    ['a bad audit field', { id: 'manifest-team', name: 'x', schema: { auditFields: ['not-an-identifier'] } }],
    ['nothing', null],
  ])('refuses %s, and keeps the manifest it had', (_label, manifest) => {
    const before = fs.readFileSync(path.join(root, 'manifest-team', 'profile.yaml'), 'utf8');
    expect(statusOf(() => writeProfileManifest(own, manifest))).toBe(400);
    expect(fs.readFileSync(path.join(root, 'manifest-team', 'profile.yaml'), 'utf8')).toBe(before);
  });
});

describe('deleting a profile', () => {
  it('removes its folder and nothing else', () => {
    createProfile(root, profiles(), { id: 'doomed', name: 'Doomed', from: 'godlion' });
    createProfile(root, profiles(), { id: 'survivor', name: 'Survivor', from: 'godlion' });
    deleteProfileFolder(root, profiles().get('doomed')!);
    expect(fs.readdirSync(root)).toEqual(['survivor']);
  });

  it('refuses a built-in profile, and a folder that is not directly inside the profiles folder', () => {
    expect(statusOf(() => deleteProfileFolder(root, profiles().get('godlion')!))).toBe(403);
    expect(fs.existsSync(path.join(BUILTIN_PROFILES_DIR, 'godlion', 'profile.yaml'))).toBe(true);
    const elsewhere: ProfileSource = { id: 'elsewhere', dir: path.join(os.tmpdir()), builtin: false };
    expect(statusOf(() => deleteProfileFolder(root, elsewhere))).toBe(403);
    const same: ProfileSource = { id: 'root', dir: root, builtin: false };
    expect(statusOf(() => deleteProfileFolder(root, same))).toBe(403);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('finds the profiles that extend it', () => {
    createProfile(root, profiles(), { id: 'parent-team', name: 'Parent', from: 'godlion' });
    createProfile(root, profiles(), { id: 'child-team', name: 'Child', from: 'parent-team' });
    createProfile(root, profiles(), { id: 'other-team', name: 'Other', from: 'godlion' });
    expect(dependentsOf('parent-team', profiles())).toEqual(['child-team']);
    expect(dependentsOf('godlion', profiles()).sort()).toEqual(['other-team', 'parent-team']);
    expect(dependentsOf('child-team', profiles())).toEqual([]);
  });
});

describe('the agent file format', () => {
  const def = {
    name: 'reviewer',
    description: 'Reviews diffs carefully.',
    tools: ['read_file', 'graphify_query'],
    model: 'inherit',
    persona: 'CISO',
    instruction: '## Role\n\nYou review.\n\n---\n\nA rule above this line is not a frontmatter end.',
  };

  it('is read back as written, including an instruction that contains ---', () => {
    expect(parseAgentDefinition(formatAgentDefinition(def), 'x.md')).toEqual(def);
    const plain = { ...def, persona: undefined, model: 'gemini-x' };
    expect(parseAgentDefinition(formatAgentDefinition(plain), 'x.md')).toEqual(plain);
  });

  it('keeps every field on one line, so a line break in the description cannot add a field', () => {
    const text = formatAgentDefinition({ ...def, description: 'line one\nmodel: evil\ntools: write_file' });
    const back = parseAgentDefinition(text, 'x.md');
    expect(back.description).toBe('line one model: evil tools: write_file');
    expect(back.model).toBe('inherit');
    expect(back.tools).toEqual(['read_file', 'graphify_query']);
  });

  it('writes what the loader in the repository already reads', () => {
    const real = fs.readFileSync(path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'dev-ops.md'), 'utf8');
    const parsed = parseAgentDefinition(real, 'dev-ops.md');
    expect(parseAgentDefinition(formatAgentDefinition(parsed), 'dev-ops.md')).toEqual(parsed);
  });
});
