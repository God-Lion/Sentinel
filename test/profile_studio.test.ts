import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR, PROFILE_ID_PATTERN } from '../src/core/app/profile.js';
import { classifyProfileFile } from '../src/core/app/profile_editor.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { createServer } from '../src/core/server/index.js';
import { parseAgentDefinition } from '../src/profiles/shared/agent_format.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { useProfileStore } from '../src/ui/hooks/useProfileStore.js';
import {
  AGENT_NAME_RULE,
  PROFILE_ID_RULE,
  PROMPT_NAME_RULE,
  agentPath,
  contentOf,
  dirtyPaths,
  isNewFile,
  kindOfPath,
  newAgentTemplate,
  promptPath,
  useProfileEditorStore,
  visibleFiles,
  workflowIdOf,
} from '../src/ui/hooks/useProfileEditorStore.js';
import { getActiveProfile, setActiveProfile } from '../src/ui/services/apiClient.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { ProfileBridge } from '../src/ui/services/profileApi.js';
import { ProfileEditor, readAgentForm } from '../src/ui/services/profileEditor.js';

let base: string;
let userDir: string;
let api: http.Server;
let requests: string[] = [];

const state = () => useProfileEditorStore.getState();
const agents = () => (useAgentPipelineStore.getState().catalog?.agents ?? []).map((a) => `${a.definition}: ${a.description}`);
const onDisk = (id: string, file: string) => fs.readFileSync(path.join(userDir, id, ...file.split('/')), 'utf8');
const exists = (id: string, file: string) => fs.existsSync(path.join(userDir, id, ...file.split('/')));
const agentText = (name: string, description: string, tools = 'read_file') => `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\nYou are ${name}.\n`;

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-studio-'));
  userDir = path.join(base, 'profiles');
  fs.mkdirSync(userDir);
  const manager = new ProfileManager({
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: userDir, builtin: false },
    ],
    runAgent: (async (agent: { name: string }) => `[${agent.name}] ok`) as any,
    refreshMs: 0,
  });
  api = createServer(manager);
  // Records which routes the studio calls, to show what it does not ask the server for
  const inner = api.listeners('request')[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
  api.removeAllListeners('request');
  api.on('request', (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    inner(req, res);
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  setApiBase(`http://127.0.0.1:${(api.address() as AddressInfo).port}/api`);
});

afterAll(async () => {
  await new Promise<void>((r) => api.close(() => r()));
  fs.rmSync(base, { recursive: true, force: true });
});

beforeEach(async () => {
  requests = [];
  for (const entry of fs.readdirSync(userDir)) fs.rmSync(path.join(userDir, entry), { recursive: true, force: true });
  setActiveProfile(null);
  useProfileEditorStore.getState().reset();
  useProfileEditorStore.setState({ meta: null });
  useProfileStore.setState({ overview: null, status: 'idle', error: null, active: null });
  useAgentPipelineStore.setState({ catalog: null, catalogStatus: 'idle', catalogError: null, executionState: 'idle' });
  await ProfileBridge.loadProfiles();
  requests = [];
});

describe('the rules the browser repeats from the server', () => {
  it('accept and refuse the same profile ids, agent names and file shapes', () => {
    expect(PROFILE_ID_RULE.source).toBe(PROFILE_ID_PATTERN.source);
    for (const id of ['ab', 'my-team', 'a1', 'x'.repeat(40), 'x', 'X', 'a b', 'a_b', '-a', '1a', 'x'.repeat(41), '../x', '']) {
      expect(PROFILE_ID_RULE.test(id)).toBe(PROFILE_ID_PATTERN.test(id));
    }
    // a path built from an accepted name is a path the server accepts
    for (const name of ['dev-ops', 'a', '_draft', 'x'.repeat(40)]) {
      expect(AGENT_NAME_RULE.test(name)).toBe(true);
      expect(classifyProfileFile(agentPath(name))).toBe('agent');
    }
    for (const name of ['Dev', 'a b', 'a/b', '', 'x'.repeat(41), '-x']) {
      expect(AGENT_NAME_RULE.test(name)).toBe(false);
      expect(classifyProfileFile(agentPath(name))).toBeNull();
    }
    for (const name of ['intro', 'cto-plan', 'a_b', '_x']) {
      expect(PROMPT_NAME_RULE.test(name)).toBe(true);
      expect(classifyProfileFile(promptPath('enterprise', name))).toBe('prompt');
    }
    for (const name of ['Intro', 'a b', 'a/b', '']) expect(PROMPT_NAME_RULE.test(name)).toBe(false);
  });

  it('name the kind of every path the way the server does', () => {
    for (const p of ['agents/dev-ops.md', 'workflows/enterprise/pipeline.yaml', 'workflows/enterprise/prompts/ceo.md', 'nodes/app.yaml', 'presets.json']) {
      expect(kindOfPath(p)).toBe(classifyProfileFile(p));
    }
    expect(workflowIdOf('workflows/enterprise/prompts/ceo.md')).toBe('enterprise');
    expect(workflowIdOf('agents/x.md')).toBeNull();
  });

  it('write a new agent that the loader accepts as it stands', () => {
    const def = parseAgentDefinition(newAgentTemplate('reviewer'), 'reviewer.md');
    expect(def).toMatchObject({ name: 'reviewer', model: 'inherit', tools: ['read_file', 'list_workspace_directory'] });
    expect(readAgentForm(newAgentTemplate('reviewer'))?.name).toBe('reviewer');
    expect(readAgentForm('no frontmatter here')).toBeNull();
  });
});

describe('opening a profile', () => {
  it('shows a built-in profile, marked read-only, and refuses to save it without asking the server', async () => {
    expect(await ProfileEditor.open('godlion')).toBe(true);
    expect(state()).toMatchObject({ profileId: 'godlion', builtin: true, status: 'idle', error: null });
    expect(state().files.map((f) => f.path)).toContain('agents/dev-ops.md');
    expect(state().manifest?.resolved?.workflow).toBe('devlopement');

    await ProfileEditor.openFile('agents/dev-ops.md');
    ProfileEditor.edit('agents/dev-ops.md', 'changed');
    requests = [];
    expect(await ProfileEditor.save('agents/dev-ops.md')).toBe(false);
    expect(await ProfileEditor.removeOwn('agents/dev-ops.md')).toBe(false);
    expect(await ProfileEditor.saveManifest({ id: 'godlion', name: 'x' })).toBe(false);
    expect(requests).toEqual([]);
  });

  it('reports a profile the server does not know, and leaves the editor empty', async () => {
    expect(await ProfileEditor.open('nobody')).toBe(false);
    expect(state().error).toMatch(/Unknown application 'nobody'/);
    expect(state().files).toEqual([]);
  });

  it('loads what an agent form offers: the tools once, the personas of the profile asked about', async () => {
    await ProfileEditor.loadMeta();
    const meta = state().meta!;
    expect(meta.tools.find((t) => t.name === 'write_file')).toMatchObject({ writes: true });
    expect(meta.personas).toEqual([]);
    requests = [];
    await ProfileEditor.loadMeta();
    expect(requests).toEqual([]);

    await ProfileEditor.loadMeta('serafort');
    expect(state().meta!.personas.map((p) => p.id)).toEqual(expect.arrayContaining(['CISO', 'CFO', 'CEO']));
    expect(state().meta!.tools.length).toBeGreaterThan(5);
  });

  it('asks for the personas of a profile when it is opened', async () => {
    await ProfileEditor.open('godlion');
    expect(state().meta!.personas.map((p) => p.id)).toEqual(['CISO']);
    await ProfileEditor.open('serafort');
    expect(state().meta!.personas.length).toBeGreaterThan(10);
  });
});

describe('making and changing a profile', () => {
  const make = async (id = 'studio-team', from = 'godlion', mode: 'extend' | 'copy' = 'extend') =>
    ProfileEditor.create({ id, name: 'Studio team', from, mode });

  it('creating a profile opens it and lists it, without switching the Studio to it', async () => {
    expect(await make()).toBe(true);
    expect(state()).toMatchObject({ profileId: 'studio-team', builtin: false });
    expect(useProfileStore.getState().overview?.profiles.map((p) => p.id)).toContain('studio-team');
    expect(getActiveProfile()).toBe('godlion');
    expect(state().files.every((f) => !f.own)).toBe(true); // it inherits everything
  });

  it('reports a profile that cannot be made (name taken, bad id) and keeps what was open', async () => {
    await ProfileEditor.open('serafort');
    expect(await ProfileEditor.create({ id: 'godlion', name: 'x', from: 'serafort' })).toBe(false);
    expect(state().error).toMatch(/already exists/);
    expect(state().profileId).toBe('serafort');
    expect(await ProfileEditor.create({ id: 'Bad Id', name: 'x', from: 'serafort' })).toBe(false);
    expect(state().error).toMatch(/kebab-case/);
  });

  it('edits keep a draft, put back to the original they drop it, and nothing reaches the server until saved', async () => {
    await make();
    await ProfileEditor.openFile('agents/dev-ops.md');
    const original = contentOf(state(), 'agents/dev-ops.md');
    requests = [];

    ProfileEditor.edit('agents/dev-ops.md', original + '\nMore.');
    expect(dirtyPaths(state())).toEqual(['agents/dev-ops.md']);
    expect(contentOf(state(), 'agents/dev-ops.md')).toBe(original + '\nMore.');
    ProfileEditor.edit('agents/dev-ops.md', original);
    expect(dirtyPaths(state())).toEqual([]);
    ProfileEditor.edit('agents/dev-ops.md', original + '\nMore.');
    ProfileEditor.discard('agents/dev-ops.md');
    expect(dirtyPaths(state())).toEqual([]);
    expect(contentOf(state(), 'agents/dev-ops.md')).toBe(original);
    expect(requests).toEqual([]);
    expect(exists('studio-team', 'agents/dev-ops.md')).toBe(false);
  });

  it('saving writes the profile\'s own copy, clears the draft, refreshes the list and the team on screen', async () => {
    await make();
    await ProfileBridge.select('studio-team'); // the Studio uses this profile now
    await ProfileEditor.openFile('agents/dev-ops.md');
    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Saved from the studio.'));

    expect(await ProfileEditor.save('agents/dev-ops.md')).toBe(true);
    expect(onDisk('studio-team', 'agents/dev-ops.md')).toContain('Saved from the studio.');
    expect(dirtyPaths(state())).toEqual([]);
    expect(state().loaded['agents/dev-ops.md']).toMatchObject({ own: true, source: 'studio-team' });
    expect(state().files.find((f) => f.path === 'agents/dev-ops.md')).toMatchObject({ own: true, overrides: 'godlion' });
    expect(state().notice).toMatch(/Saved agents\/dev-ops.md/);
    expect(agents()).toContain('dev-ops: Saved from the studio.'); // the roster shows it without a reload
  });

  it('checking builds the profile with the unsaved edits, says what is wrong, and saves nothing', async () => {
    await make();
    await ProfileEditor.openFile('agents/dev-ops.md');
    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Broken.', 'read_file, no_such_tool'));

    expect(await ProfileEditor.check()).toBe(true);
    expect(state().validation).toMatchObject({ ok: false, errors: [expect.stringMatching(/unknown tool "no_such_tool"/)] });
    expect(exists('studio-team', 'agents/dev-ops.md')).toBe(false);

    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Fixed.'));
    expect(state().validation).toBeNull(); // an edit makes the last finding stale
    await ProfileEditor.check();
    expect(state().validation?.ok).toBe(true);
    expect(exists('studio-team', 'agents/dev-ops.md')).toBe(false);
  });

  it('a saved broken file is reported by the check, and the profile in use keeps its last good version', async () => {
    await make();
    await ProfileBridge.select('studio-team');
    await ProfileEditor.openFile('agents/dev-ops.md');
    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Good.'));
    await ProfileEditor.save('agents/dev-ops.md');

    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Bad.', 'no_such_tool'));
    await ProfileEditor.save('agents/dev-ops.md');
    const listing = useProfileStore.getState().overview!.profiles.find((p) => p.id === 'studio-team')!;
    expect(listing).toMatchObject({ status: 'error', serving: true });
    expect(agents()).toContain('dev-ops: Good.');
    await ProfileEditor.check();
    expect(state().validation?.ok).toBe(false);
  });

  it('a new agent is a draft until saved, then a file of the profile', async () => {
    await make();
    await ProfileEditor.loadMeta();
    expect(ProfileEditor.startFile(agentPath('reviewer'), newAgentTemplate('reviewer'))).toBe(true);
    expect(isNewFile(state(), 'agents/reviewer.md')).toBe(true);
    expect(visibleFiles(state()).find((f) => f.path === 'agents/reviewer.md')).toMatchObject({ own: true, kind: 'agent' });
    expect(exists('studio-team', 'agents/reviewer.md')).toBe(false);

    await ProfileEditor.check();
    expect(state().validation).toMatchObject({ ok: true });
    expect((state().validation as any).summary.agents).toContain('reviewer');

    expect(await ProfileEditor.save('agents/reviewer.md')).toBe(true);
    expect(exists('studio-team', 'agents/reviewer.md')).toBe(true);
    expect(isNewFile(state(), 'agents/reviewer.md')).toBe(false);
    expect(ProfileEditor.startFile(agentPath('reviewer'), 'again')).toBe(false); // already a file: opened, not replaced
    expect(contentOf(state(), 'agents/reviewer.md')).toContain('reviewer');
  });

  it('a file the server refuses stays as an unsaved draft, with the reason', async () => {
    await make();
    ProfileEditor.startFile('agents/Bad Name.md', 'x');
    expect(await ProfileEditor.save('agents/Bad Name.md')).toBe(false);
    expect(state().error).toMatch(/not a file a profile may hold/);
    expect(dirtyPaths(state())).toEqual(['agents/Bad Name.md']);
    ProfileEditor.discard('agents/Bad Name.md');
    expect(state().openPath).toBeNull();
  });

  it('reverting an override brings back the inherited file; deleting an added file removes it', async () => {
    await make();
    await ProfileEditor.openFile('agents/dev-ops.md');
    const inherited = contentOf(state(), 'agents/dev-ops.md');
    ProfileEditor.edit('agents/dev-ops.md', agentText('dev-ops', 'Override.'));
    await ProfileEditor.save('agents/dev-ops.md');

    expect(await ProfileEditor.removeOwn('agents/dev-ops.md')).toBe(true);
    expect(exists('studio-team', 'agents/dev-ops.md')).toBe(false);
    expect(state().files.find((f) => f.path === 'agents/dev-ops.md')).toMatchObject({ own: false, source: 'godlion' });
    expect(state().openPath).toBe('agents/dev-ops.md');
    expect(contentOf(state(), 'agents/dev-ops.md')).toBe(inherited);

    ProfileEditor.startFile('agents/extra.md', agentText('extra', 'Extra.'));
    await ProfileEditor.save('agents/extra.md');
    expect(await ProfileEditor.removeOwn('agents/extra.md')).toBe(true);
    expect(state().files.some((f) => f.path === 'agents/extra.md')).toBe(false);
    expect(state().openPath).toBeNull();
  });

  it('saves the profile settings, and the list shows the new name', async () => {
    await make();
    const own = state().manifest!.own;
    expect(await ProfileEditor.saveManifest({ ...own, name: 'Renamed in studio', description: 'New words', ui: { icon: 'rocket' } })).toBe(true);
    expect(state().manifest?.own).toMatchObject({ name: 'Renamed in studio' });
    expect(useProfileStore.getState().overview?.profiles.find((p) => p.id === 'studio-team')).toMatchObject({ name: 'Renamed in studio', ui: { icon: 'rocket' } });
    expect(await ProfileEditor.saveManifest({ ...own, id: 'someone-else' })).toBe(false);
    expect(state().error).toMatch(/id cannot be changed/);
  });

  it('deleting the profile in use falls back to the default profile', async () => {
    await make();
    await ProfileBridge.select('studio-team');
    expect(getActiveProfile()).toBe('studio-team');
    expect(await ProfileEditor.remove('studio-team')).toBe(true);
    expect(state().profileId).toBeNull();
    expect(getActiveProfile()).toBe('godlion');
    expect(useProfileStore.getState().overview?.profiles.map((p) => p.id)).toEqual(['godlion', 'serafort', 'assistant']);
    expect(fs.readdirSync(userDir)).toEqual([]);
  });

  it('refuses to delete a profile that another extends, saying which', async () => {
    await make('parent-team');
    await make('child-team', 'parent-team');
    expect(await ProfileEditor.remove('parent-team')).toBe(false);
    expect(state().error).toMatch(/"child-team" extends it/);
    expect(exists('parent-team', 'profile.yaml')).toBe(true);
  });

  it('a full copy holds its own files and can be changed without touching the original', async () => {
    await make('copy-team', 'serafort', 'copy');
    expect(state().files.every((f) => f.own)).toBe(true);
    await ProfileEditor.openFile('agents/ceo.md');
    ProfileEditor.edit('agents/ceo.md', agentText('ceo', 'Copy CEO.', 'read_workspace_file'));
    expect(await ProfileEditor.save('agents/ceo.md')).toBe(true);
    await ProfileEditor.open('serafort');
    await ProfileEditor.openFile('agents/ceo.md');
    expect(contentOf(state(), 'agents/ceo.md')).not.toContain('Copy CEO.');
  });
});
