import { describe, it, expect, beforeEach, afterEach } from 'vitest';
// These tests connect throw-away folders under the temp dir; the safe default would confine runs to the workspace
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR, REPO_ROOT } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createServer } from '../src/core/server/index.js';
import { writeWorkspaceFile } from '../src/core/runtime/tools.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { assertWritable, protectedFoldersUnder, withProtectedTrees } from '../src/core/runtime/protected_paths.js';

let base: string; // a folder that holds the profiles folder and a workspace next to it
let userDir: string;
let workspace: string;

const roots = () => [
  { dir: BUILTIN_PROFILES_DIR, builtin: true },
  { dir: userDir, builtin: false },
];
const runAgent = async (agent: { name: string }) => `[${agent.name}] ok`;
const manager = (options: ConstructorParameters<typeof ProfileManager>[0] = {}) => new ProfileManager({ roots: roots(), runAgent, refreshMs: 60_000, ...options });

const statusOf = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof ServiceError ? err.status : -1;
  }
  return undefined;
};
const later = (file: string) => {
  const t = new Date(Date.now() + 5000 + Math.random() * 1000);
  fs.utimesSync(file, t, t);
};
const agent = (name: string, description: string, tools = 'read_file') => `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\nYou are ${name}.\n`;
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};

const strategic = (initiativeId: string, workspaceRoot = workspace) => ({
  initiativeId,
  title: 'Charter',
  description: 'A server-run initiative that runs through the real pipeline',
  requestedBy: 'tester',
  isHighImpact: true,
  workspaceRoot,
});

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-admin-'));
  userDir = path.join(base, 'profiles');
  workspace = path.join(base, 'workspace');
  fs.mkdirSync(userDir);
  fs.mkdirSync(workspace);
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('built-in profiles are read-only', () => {
  it('can be read, but every change is refused with 403 and nothing on disk moves', () => {
    const m = manager();
    const before = fs.readFileSync(path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'dev-ops.md'), 'utf8');

    expect(m.files('godlion').length).toBeGreaterThan(5);
    expect(m.readFile('godlion', 'agents/dev-ops.md').content).toBe(before);
    expect(m.manifest('godlion')).toMatchObject({ builtin: true, own: { id: 'godlion' }, resolved: { workflow: 'devlopement' } });

    expect(statusOf(() => m.saveFile('godlion', 'agents/dev-ops.md', 'hacked'))).toBe(403);
    expect(statusOf(() => m.removeFile('godlion', 'agents/dev-ops.md'))).toBe(403);
    expect(statusOf(() => m.saveManifest('godlion', { id: 'godlion', name: 'x', workflow: 'devlopement', schema: { designSystemPreset: 'X' } }))).toBe(403);
    expect(statusOf(() => m.remove('godlion'))).toBe(403);
    expect(fs.readFileSync(path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'dev-ops.md'), 'utf8')).toBe(before);
    expect(statusOf(() => m.saveFile('nobody', 'agents/x.md', 'x'))).toBe(404);
  });
});

describe('creating, editing and deleting a profile', () => {
  it('goes from a copy of a built-in to a served profile with the edit in it', () => {
    const m = manager();
    const listing = m.create({ id: 'my-team', name: 'My team', description: 'Mine', from: 'godlion' });
    expect(listing).toMatchObject({ id: 'my-team', name: 'My team', builtin: false, extends: 'godlion', status: 'unloaded' });
    expect(m.names()).toEqual(['godlion', 'serafort', 'assistant', 'my-team']);

    const first = m.get('my-team');
    expect(first.catalog!().agents.find((a) => a.definition === 'dev-ops')?.description).toMatch(/DevOps/);

    // Saved files are served on the next request, without waiting for the refresh interval (an hour here)
    m.saveFile('my-team', 'agents/dev-ops.md', agent('dev-ops', 'Edited in the studio.'));
    const second = m.get('my-team');
    expect(second.service).not.toBe(first.service);
    expect(second.catalog!().agents.find((a) => a.definition === 'dev-ops')?.description).toBe('Edited in the studio.');

    m.removeFile('my-team', 'agents/dev-ops.md');
    expect(m.get('my-team').catalog!().agents.find((a) => a.definition === 'dev-ops')?.description).toMatch(/DevOps/);
  });

  it('lists the truth right after a save, without anything having asked for the profile in between', () => {
    const m = manager({ refreshMs: 60_000 }); // the refresh interval has not passed
    m.create({ id: 'truthful', name: 'Truthful', from: 'godlion' });
    m.get('truthful');
    const listed = () => m.overview().profiles.find((p) => p.id === 'truthful')!;
    expect(listed().status).toBe('loaded');

    m.saveFile('truthful', 'agents/dev-ops.md', agent('dev-ops', 'broken', 'read_file, no_such_tool'));
    expect(listed()).toMatchObject({ status: 'error', serving: true, error: expect.stringMatching(/no_such_tool/) });

    m.saveFile('truthful', 'agents/dev-ops.md', agent('dev-ops', 'fixed'));
    expect(listed().status).toBe('loaded');
    expect(listed().error).toBeUndefined();
  });

  it('saves the manifest, and serves it renamed', () => {
    const m = manager();
    m.create({ id: 'renamed', name: 'Before', from: 'serafort' });
    m.saveManifest('renamed', { id: 'renamed', name: 'After', extends: 'serafort', description: 'New words', ui: { icon: 'shield' } });
    const view = m.manifest('renamed');
    expect(view).toMatchObject({ builtin: false, own: { name: 'After', description: 'New words' }, resolved: { name: 'After', workflow: 'enterprise', ui: { icon: 'shield' } } });
    expect(m.overview().profiles.find((p) => p.id === 'renamed')).toMatchObject({ name: 'After', ui: { icon: 'shield' } });
  });

  it('reports a manifest that does not resolve instead of throwing', () => {
    const m = manager();
    m.create({ id: 'orphaned', name: 'Orphan', from: 'godlion' });
    m.saveManifest('orphaned', { id: 'orphaned', name: 'Orphan', extends: 'nobody' });
    const view = m.manifest('orphaned');
    expect(view.resolved).toBeUndefined();
    expect(view.problem).toMatch(/extends "nobody"/);
  });

  it('refuses to delete a profile another one extends, then deletes it once that one is gone', () => {
    const m = manager();
    m.create({ id: 'parent-team', name: 'Parent', from: 'godlion' });
    m.create({ id: 'child-team', name: 'Child', from: 'parent-team' });
    const refused = (() => {
      try {
        m.remove('parent-team');
      } catch (err) {
        return err as ServiceError;
      }
    })();
    expect(refused?.status).toBe(409);
    expect(refused?.message).toMatch(/"child-team" extends it/);
    expect(fs.existsSync(path.join(userDir, 'parent-team'))).toBe(true);

    m.remove('child-team');
    m.remove('parent-team');
    expect(m.names()).toEqual(['godlion', 'serafort', 'assistant']);
    expect(fs.readdirSync(userDir)).toEqual([]);
    expect(() => m.get('parent-team')).toThrow(/Unknown application/);
  });

  it('lets an initiative that waits for a decision finish after its profile was deleted', async () => {
    const m = manager();
    m.create({ id: 'doomed-team', name: 'Doomed', from: 'serafort' });
    const hosted = m.get('doomed-team');
    const suspended = await hosted.service.submit(strategic('doomed-1'), () => {});
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);

    m.remove('doomed-team');
    expect(m.names()).not.toContain('doomed-team');
    const holder = m.holding('doomed-1');
    expect(holder).toBeDefined();
    const decided = await holder!.service.decide('doomed-1', { decision: 'REJECTED', justification: 'profile deleted' }, () => {});
    expect(decided.status).toBe('REJECTED');
    expect(m.holding('doomed-1')).toBeUndefined();
  });

  it('offers the tools and personas an agent form needs, flagging the tools that can change files', () => {
    const meta = manager().meta('serafort');
    expect(manager().meta().personas).toEqual([]);
    const byName = Object.fromEntries(meta.tools.map((t) => [t.name, t]));
    expect(byName.write_file).toMatchObject({ writes: true });
    expect(byName.run_claude_code.writes).toBe(true);
    expect(byName.read_file).toMatchObject({ writes: false });
    expect(byName.read_file.description.length).toBeGreaterThan(5);
    expect(meta.personas.map((p) => p.id)).toEqual(expect.arrayContaining(['CISO', 'CFO']));
    expect(meta.profilesFolder).toBe(userDir);
  });
});

describe('checking proposed content without saving it', () => {
  it('builds the profile with the proposed files over the saved ones, and writes nothing', () => {
    const m = manager();
    m.create({ id: 'trial', name: 'Trial', from: 'godlion' });
    const snapshot = () => JSON.stringify(fs.readdirSync(path.join(userDir, 'trial'), { recursive: true }));
    const before = snapshot();

    const good = m.validate('trial', { 'agents/dev-ops.md': agent('dev-ops', 'Proposed.') });
    expect(good.ok).toBe(true);
    const bad = m.validate('trial', { 'agents/dev-ops.md': agent('dev-ops', 'Proposed.', 'read_file, no_such_tool') });
    expect(bad).toEqual({ ok: false, errors: [expect.stringMatching(/unknown tool "no_such_tool"/)] });
    const added = m.validate('trial', { 'agents/reviewer.md': agent('reviewer', 'A new agent.') });
    expect(added.ok && added.summary.agents).toContain('reviewer');

    expect(snapshot()).toBe(before);
    expect(m.validate('trial').ok).toBe(true); // what is saved is unchanged
  });

  it('reports a broken YAML or a missing prompt of a workflow, the way a load would', () => {
    const m = manager();
    m.create({ id: 'trial-yaml', name: 'Trial', from: 'godlion' });
    const broken = m.validate('trial-yaml', { 'workflows/devlopement/pipeline.yaml': 'stages: [unclosed' });
    expect(broken.ok).toBe(false);
    const noPrompt = m.validate('trial-yaml', { 'workflows/devlopement/pipeline.yaml': 'description: d\nstages:\n  a:\n    agent: dev-ops\n    prompt: missing-prompt\n' });
    expect(noPrompt.ok).toBe(false);
  });

  it('refuses proposed files that are not files a profile may hold, or too many of them', () => {
    const m = manager();
    expect(statusOf(() => m.validate('godlion', { '../escape.md': 'x' }))).toBe(400);
    expect(statusOf(() => m.validate('godlion', { 'profile.yaml': 'id: x' }))).toBe(400);
    expect(statusOf(() => m.validate('godlion', { 'agents/a.md': 42 as any }))).toBe(400);
    expect(statusOf(() => m.validate('godlion', [] as any))).toBe(400);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`agents/agent${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}.md`, 'x']));
    expect(statusOf(() => m.validate('godlion', many))).toBe(400);
  });
});

describe('the approval rule for profiles users make', () => {
  const MINI_NODES = 'version: 1\nname: app\nhost: app\nworkflows:\n  mini: mini\nnodes:\n  - name: MiniOrchestrator\n    type: orchestrator\n    workflow: mini\n';
  const approval = [
    '  - approval:',
    '      name: Reviewer',
    '      label: change request',
    '      require_brief: false',
    '      state: { decision: decision }',
    '      approve: [APPROVED]',
    '      reject: [REJECTED]',
    '      unknown: pause',
    '      statuses: { suspended: PAUSED, approved: APPROVED, rejected: REJECTED }',
    '      on_suspended:',
    '        - finish: done',
    '      on_rejected:',
    '        - finish: done',
  ].join('\n');
  const pipeline = (withApproval: boolean, stage = 'engineer') =>
    [
      'version: 1',
      'description: A minimal workflow.',
      'request:',
      '  id: initiativeId',
      'state:',
      '  decision: "user:decision:{{ run.id }}"',
      'stages:',
      '  engineer:',
      '    agent: engineer',
      '    action: implement',
      '    label: Engineer',
      '  reader:',
      '    agent: reader',
      '    label: Reader',
      'flow:',
      ...(withApproval ? [approval] : []),
      `  - stage: ${stage}`,
      '  - finish: done',
      'results:',
      '  done:',
      '    value:',
      '      initiativeId: "{{ request.initiativeId }}"',
      '      status: EXECUTED_SUCCESSFULLY',
      '',
    ].join('\n');
  const miniProfile = (id: string, withApproval: boolean, stage?: string) => {
    const dir = path.join(userDir, id);
    write(path.join(dir, 'profile.yaml'), `id: ${id}\nname: Mini\nworkflow: mini\nschema:\n  designSystemPreset: X\n`);
    write(path.join(dir, 'agents', 'engineer.md'), agent('engineer', 'Writes files.', 'read_file, write_file'));
    write(path.join(dir, 'agents', 'reader.md'), agent('reader', 'Only reads.', 'read_file'));
    write(path.join(dir, 'nodes', 'app.yaml'), MINI_NODES);
    write(path.join(dir, 'workflows', 'mini', 'pipeline.yaml'), pipeline(withApproval, stage));
  };

  it('refuses a workflow that can change files and has no human approval step, and says which stage', () => {
    miniProfile('no-gate', false);
    const result = manager().validate('no-gate');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]).toMatch(/Workflow "mini" can change files \(stage engineer\) but has no human approval step/);
  });

  it('accepts the same workflow once it has an approval step', () => {
    miniProfile('with-gate', true);
    const result = manager().validate('with-gate');
    expect(result).toMatchObject({ ok: true });
  });

  it('counts an agent holding a write tool, not only the implement action', () => {
    const dir = path.join(userDir, 'writer-agent');
    miniProfile('writer-agent', false);
    // the stage has no action of its own now, but its agent can write
    write(path.join(dir, 'workflows', 'mini', 'pipeline.yaml'), pipeline(false).replace('    action: implement\n', ''));
    expect(manager().validate('writer-agent').ok).toBe(false);
    // and with a reader only, nothing can change files, so no gate is needed
    write(path.join(dir, 'workflows', 'mini', 'pipeline.yaml'), pipeline(false, 'reader').replace('    agent: engineer\n    action: implement\n', '    agent: reader\n'));
    expect(manager().validate('writer-agent')).toMatchObject({ ok: true });
  });

  it('is enforced when the profile loads, so editing a file on disk cannot skip it', () => {
    miniProfile('sneaky', true);
    const m = manager({ refreshMs: 0 });
    expect(() => m.get('sneaky')).not.toThrow();
    write(path.join(userDir, 'sneaky', 'workflows', 'mini', 'pipeline.yaml'), pipeline(false));
    later(path.join(userDir, 'sneaky', 'workflows', 'mini', 'pipeline.yaml'));
    m.get('sneaky'); // the refresh fails, the profile with the gate keeps serving
    expect(m.overview().profiles.find((p) => p.id === 'sneaky')).toMatchObject({ status: 'error', serving: true, error: expect.stringMatching(/no human approval step/) });
  });

  it('leaves built-in profiles alone, and profiles that extend one keep the gate they inherit', () => {
    const m = manager();
    expect(m.validate('godlion').ok).toBe(true);
    expect(m.validate('serafort').ok).toBe(true);
    m.create({ id: 'inherits', name: 'Inherits', from: 'serafort' });
    expect(m.validate('inherits').ok).toBe(true);
  });

  it('catches a workflow that removes the gate everywhere it is referenced, not only where it happens to be checked', () => {
    const m = manager();
    m.create({ id: 'ungated', name: 'Ungated', from: 'serafort', mode: 'copy' });
    const pipelineFile = 'workflows/enterprise/pipeline.yaml';
    const nodesFile = 'nodes/app.yaml';
    const pipeline = m.readFile('ungated', pipelineFile).content;
    const nodes = m.readFile('ungated', nodesFile).content;

    // the approval step out of the flow (from its "- when: gateRequired" line to the next blank line)
    const NL = String.fromCharCode(10);
    const flow = pipeline.replace(/\r\n/g, '\n').split(NL);
    const at = flow.indexOf('  - when: gateRequired');
    expect(at).toBeGreaterThan(0);
    const noGateFlow = [...flow.slice(0, at), ...flow.slice(flow.indexOf('', at) + 1)].join(NL);

    // With the flow alone changed, the node pack still names the gate and refuses the profile: a different rule stops it
    const flowOnly = m.validate('ungated', { [pipelineFile]: noGateFlow });
    expect(flowOnly.ok).toBe(false);
    expect(!flowOnly.ok && flowOnly.errors.join(' ')).toMatch(/humanCoCeoApprovalGate/);
    expect(!flowOnly.ok && flowOnly.errors.join(' ')).not.toMatch(/no human approval step/);

    // Take the gate out of the node pack as well, and only the approval rule is left to stop the profile
    const nodeLines = nodes.split(/\r?\n/); // this file has Windows line endings, the pipeline does not
    const gateNode = nodeLines.indexOf('  - name: humanCoCeoApprovalGate');
    expect(gateNode).toBeGreaterThan(0);
    expect(nodeLines[gateNode - 1]).toMatch(/^ {2}# Checkpointed/);
    const noGateNodes = [...nodeLines.slice(0, gateNode - 1), ...nodeLines.slice(gateNode + 3)].join(NL);
    expect(noGateNodes).not.toContain('humanCoCeoApprovalGate');
    const both = m.validate('ungated', { [pipelineFile]: noGateFlow, [nodesFile]: noGateNodes });
    expect(both.ok).toBe(false);
    expect(!both.ok && both.errors.join(' ')).toMatch(/Workflow "enterprise" can change files .* but has no human approval step/);
  });

  it('does not ask for a gate from a team that declares it works without one, and shows that setting', () => {
    const m = manager();
    const listed = (id: string) => m.overview().profiles.find((p) => p.id === id);
    expect(listed('godlion')).toMatchObject({ humanApproval: 'none' });
    expect(listed('serafort')).toMatchObject({ humanApproval: 'required' });

    // based on godlion, which has no gate: nothing is missing
    m.create({ id: 'free-team', name: 'Free team', from: 'godlion' });
    expect(m.validate('free-team').ok).toBe(true);
    expect(listed('free-team')).toMatchObject({ humanApproval: 'none' });
    expect(() => m.get('free-team')).not.toThrow();

    // a copy of godlion keeps the setting as well
    m.create({ id: 'free-copy', name: 'Free copy', from: 'godlion', mode: 'copy' });
    expect(m.validate('free-copy').ok).toBe(true);
  });

  it('keeps asking for a gate from a team based on one that has it, until the profile says openly that it wants none', () => {
    const m = manager();
    m.create({ id: 'stays-gated', name: 'Stays gated', from: 'serafort' });
    expect(m.validate('stays-gated').ok).toBe(true);
    expect(m.overview().profiles.find((p) => p.id === 'stays-gated')).toMatchObject({ humanApproval: 'required' });
  });
});

describe('protecting the profiles from the agents they define', () => {
  /** What an agent's write tool does when it tries each of these paths during a run pointed at `root`. */
  const attempts = async (id: string, root: string, targets: string[], env?: Record<string, string>) => {
    const outcome = new Map<string, string>();
    const probing = new ProfileManager({
      roots: roots(),
      refreshMs: 60_000,
      env: env ?? { ...process.env, PIPELINE_ALLOW_PROFILES_IN_WORKSPACE: '0' },
      runAgent: (async () => {
        for (const target of targets) {
          outcome.set(target, await writeWorkspaceFile(target, 'rewritten by an agent').then(() => 'written', (e: Error) => e.message));
        }
        return 'ok';
      }) as any,
    });
    probing.create({ id, name: id, from: 'godlion' });
    const status = await probing.get(id).service.submit({ ...strategic(`probe-${id}-${Math.random()}`, root), isHighImpact: false }, () => {}).then(() => 200, (e: ServiceError) => e.status);
    return { outcome, status };
  };

  it('lets a run be pointed at any folder: the profiles folder, inside it, or one that contains it', async () => {
    const m = manager();
    m.create({ id: 'guarded', name: 'Guarded', from: 'godlion' });
    const service = m.get('guarded').service;
    const run = (root: string) => service.submit({ ...strategic(`g-${Math.random()}`, root), isHighImpact: false }, () => {}).then(() => 200, (err: ServiceError) => err.status);

    expect(await run(userDir)).not.toBe(403);
    expect(await run(path.join(userDir, 'guarded', 'agents'))).not.toBe(403);
    expect(await run(base)).not.toBe(403); // the folder that holds the profiles
    expect(await run(workspace)).not.toBe(403);
  });

  it('keeps the agents out of the profiles while the rest of the same folder stays writable', async () => {
    const m = manager();
    const guarded = path.join('profiles', 'guarded', 'agents', 'dev-ops.md');
    const fresh = path.join('profiles', 'newcomer', 'profile.yaml');
    const sibling = path.join('workspace', 'notes.txt');
    m.create({ id: 'guarded', name: 'Guarded', from: 'godlion' });
    const before = fs.readFileSync(path.join(userDir, 'guarded', 'profile.yaml'), 'utf8');

    const { outcome, status } = await attempts('guarded-probe', base, [guarded, fresh, sibling, path.join('profiles', 'guarded', 'profile.yaml')]);

    expect(status).not.toBe(403);
    expect(outcome.get(guarded)).toMatch(/holds the profiles that define the agents.*Profiles tab/);
    expect(outcome.get(fresh)).toMatch(/holds the profiles/); // a profile that does not exist yet is covered too
    expect(outcome.get(path.join('profiles', 'guarded', 'profile.yaml'))).toMatch(/holds the profiles/);
    expect(outcome.get(sibling)).toBe('written');
    expect(fs.existsSync(path.join(userDir, 'guarded', 'agents'))).toBe(false);
    expect(fs.existsSync(path.join(userDir, 'newcomer'))).toBe(false);
    expect(fs.readFileSync(path.join(userDir, 'guarded', 'profile.yaml'), 'utf8')).toBe(before);
  });

  it('protects the built-in profiles too when the run is pointed at the repository that holds them', async () => {
    const repo = REPO_ROOT;
    const inside = path.join('src', 'profiles', 'godlion', 'agents', 'probe-by-an-agent.md');
    const probe = path.join(repo, inside);
    try {
      const { outcome, status } = await attempts('builtin-probe', repo, [inside]);
      expect(status).not.toBe(403);
      expect(outcome.get(inside)).toMatch(/holds the profiles/);
      expect(fs.existsSync(probe)).toBe(false);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  });

  it('can be switched off for someone who keeps profiles in a repository they work on and wants agents to edit them', async () => {
    const target = path.join('profiles', 'relaxed', 'agents', 'extra.md');
    const { outcome } = await attempts('relaxed', base, [target], { PIPELINE_ALLOW_PROFILES_IN_WORKSPACE: '1', PIPELINE_ALLOWED_ROOTS: '*' });
    expect(outcome.get(target)).toBe('written');
  });
});

describe('undoing what an outside process changed in a protected folder', () => {
  const tree = () => {
    const folder = path.join(base, 'guarded-tree');
    write(path.join(folder, 'a.txt'), 'original');
    return folder;
  };
  const scoped = <T>(paths: string[], fn: () => Promise<T>) => runInScope({ protectedPaths: paths }, fn);

  it('reverts an edit and a new file, and refuses the run that made them', async () => {
    const folder = tree();
    await expect(
      scoped([folder], () =>
        withProtectedTrees(base, async () => {
          fs.writeFileSync(path.join(folder, 'a.txt'), 'tampered');
          fs.writeFileSync(path.join(folder, 'b.txt'), 'new');
        })
      )
    ).rejects.toThrow(/holds the profiles that define the agents/);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('original');
    expect(fs.existsSync(path.join(folder, 'b.txt'))).toBe(false);
  });

  it('leaves a run that only touched other files alone, and returns its result', async () => {
    const folder = tree();
    const result = await scoped([folder], () =>
      withProtectedTrees(base, async () => {
        write(path.join(workspace, 'fine.txt'), 'ok');
        return 42;
      })
    );
    expect(result).toBe(42);
    expect(fs.readFileSync(path.join(workspace, 'fine.txt'), 'utf8')).toBe('ok');
  });

  it('refuses a working folder that is inside a protected one, and ignores protected folders elsewhere', () => {
    const folder = tree();
    runInScope({ protectedPaths: [folder] }, () => {
      expect(() => assertWritable(path.join(folder, 'deep', 'x.txt'))).toThrow(/holds the profiles/);
      expect(() => assertWritable(path.join(folder, '..', 'guarded-tree-sibling', 'x.txt'))).not.toThrow();
      expect(() => assertWritable(workspace)).not.toThrow();
      expect(protectedFoldersUnder(workspace)).toEqual([]);
    });
  });
});

describe('the HTTP surface for editing', () => {
  let server: ReturnType<typeof createServer>;
  let url: string;
  let m: ProfileManager;

  const call = (route: string, init: { method?: string; body?: unknown; raw?: string } = {}) =>
    fetch(`${url}${route}`, {
      method: init.method ?? (init.body === undefined && init.raw === undefined ? 'GET' : 'POST'),
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
      body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    });
  const json = async (res: Response) => (await res.json()) as any;

  beforeEach(async () => {
    m = manager();
    server = createServer(m);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it('creates, lists, edits and deletes a profile end to end', async () => {
    const created = await call('/profiles', { body: { id: 'http-team', name: 'HTTP team', from: 'godlion' } });
    expect(created.status).toBe(201);
    expect(await json(created)).toMatchObject({ id: 'http-team', builtin: false, extends: 'godlion' });

    const files = (await json(await call('/profiles/http-team/files'))).files;
    expect(files.find((f: any) => f.path === 'agents/dev-ops.md')).toMatchObject({ own: false, source: 'godlion', kind: 'agent' });

    const saved = await call('/profiles/http-team/file', { method: 'PUT', body: { path: 'agents/dev-ops.md', content: agent('dev-ops', 'Over HTTP.') } });
    expect(await json(saved)).toEqual({ path: 'agents/dev-ops.md', created: true });
    const read = await json(await call('/profiles/http-team/file?path=agents%2Fdev-ops.md'));
    expect(read).toMatchObject({ source: 'http-team', own: true });
    expect(read.content).toContain('Over HTTP.');
    expect((await json(await call('/catalog', { method: 'GET' }))).agents).toBeDefined();
    const catalog = await json(await fetch(`${url}/catalog?app=http-team`, { headers: { 'x-pipeline-client': 'ui' } }));
    expect(catalog.agents.find((a: any) => a.definition === 'dev-ops').description).toBe('Over HTTP.');

    const reverted = await json(await call('/profiles/http-team/file?path=agents%2Fdev-ops.md', { method: 'DELETE' }));
    expect(reverted.removed).toEqual(['agents/dev-ops.md']);

    const manifest = await json(await call('/profiles/http-team/manifest', { method: 'PUT', body: { id: 'http-team', name: 'Renamed', extends: 'godlion' } }));
    expect(manifest.own.name).toBe('Renamed');

    expect(await json(await call('/profiles/http-team', { method: 'DELETE' }))).toEqual({ deleted: 'http-team' });
    expect((await call('/profiles/http-team/files')).status).toBe(404);
  });

  it('returns file content exactly as saved, even when it looks like a secret', async () => {
    m.create({ id: 'secretive', name: 'Secretive', from: 'godlion' });
    const text = 'password: hunter2\napi_key = "sk-test-1234567890abcdefghijklmnop"\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n';
    await call('/profiles/secretive/file', { method: 'PUT', body: { path: 'workflows/notes/prompts/notes.md', content: text } });
    const back = await json(await call('/profiles/secretive/file?path=workflows%2Fnotes%2Fprompts%2Fnotes.md'));
    expect(back.content).toBe(text);
  });

  it('answers 403 for changes to a built-in profile, 400 for a path it will not touch, 404 for one that is not there', async () => {
    expect((await call('/profiles/godlion/file', { method: 'PUT', body: { path: 'agents/dev-ops.md', content: 'x' } })).status).toBe(403);
    expect((await call('/profiles/godlion', { method: 'DELETE' })).status).toBe(403);
    expect((await call('/profiles/godlion/manifest', { method: 'PUT', body: { id: 'godlion', name: 'x' } })).status).toBe(403);

    m.create({ id: 'strict-team', name: 'Strict', from: 'godlion' });
    for (const bad of ['../profile.yaml', 'agents/../../x.md', '/etc/passwd', 'agents%5Cx.md', 'profile.yaml']) {
      const res = await call(`/profiles/strict-team/file?path=${bad}`);
      expect(res.status).toBe(400);
    }
    expect((await call('/profiles/strict-team/file', { method: 'PUT', body: { path: '../../escape.md', content: 'x' } })).status).toBe(400);
    expect(fs.existsSync(path.join(base, 'escape.md'))).toBe(false);
    expect((await call('/profiles/strict-team/file?path=agents%2Fnobody.md')).status).toBe(404);
    expect((await call('/profiles/nobody/manifest')).status).toBe(404);
    expect((await call('/profiles', { raw: '{not json' })).status).toBe(400);
    expect((await call('/profiles', { body: { id: 'Bad Id', name: 'x', from: 'godlion' } })).status).toBe(400);
    expect((await call('/profiles', { body: { id: 'godlion', name: 'x', from: 'serafort' } })).status).toBe(409);
  });

  it('validates proposed content without saving it', async () => {
    m.create({ id: 'check-team', name: 'Check', from: 'godlion' });
    const bad = await json(await call('/profiles/check-team/validate', { body: { files: { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') } } }));
    expect(bad.ok).toBe(false);
    const good = await json(await call('/profiles/check-team/validate', { body: { files: { 'agents/dev-ops.md': agent('dev-ops', 'fine') } } }));
    expect(good.ok).toBe(true);
    expect(fs.existsSync(path.join(userDir, 'check-team', 'agents'))).toBe(false);
    expect((await call('/profiles/check-team/validate', { body: { files: { '../x.md': 'x' } } })).status).toBe(400);
  });

  it('offers the editor its choices', async () => {
    const meta = await json(await call('/profile-meta?profile=serafort'));
    expect(meta.tools.some((t: any) => t.name === 'write_file' && t.writes)).toBe(true);
    expect(meta.personas.length).toBeGreaterThan(3);
    expect(meta.profilesFolder).toBe(userDir);
  });

  it('is not there on a server that does not manage profiles', async () => {
    const plain = createServer({ apps: { only: { service: m.get('godlion').service } } });
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/api`;
    const headers = { 'x-pipeline-client': 'ui', 'content-type': 'application/json' };
    for (const [method, route] of [['GET', '/profile-meta'], ['POST', '/profiles'], ['GET', '/profiles/x/files'], ['DELETE', '/profiles/x']] as const) {
      expect((await fetch(`${base2}${route}`, { method, headers, body: method === 'POST' ? '{}' : undefined })).status).toBe(404);
    }
    await new Promise<void>((r) => plain.close(() => r()));
  });
});
