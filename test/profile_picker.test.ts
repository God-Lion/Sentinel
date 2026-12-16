import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
// These tests connect throw-away folders under the temp dir; the safe default would confine runs to the workspace
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs/promises';
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/core/server/index.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import type { ProfileListing, ProfileOverview } from '../src/core/server/app_directory.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { canServe, describeProfile, resolveActiveProfile, tidyProfileError, useProfileStore } from '../src/ui/hooks/useProfileStore.js';
import { apiHeaders, getActiveProfile, setActiveProfile, PROFILE_HEADER } from '../src/ui/services/apiClient.js';
import { AgentPipelineBridge, setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { ProfileBridge } from '../src/ui/services/profileApi.js';
import { createInitiativeService } from './support/apps.js';

const listing = (over: Partial<ProfileListing> & { id: string }): ProfileListing => ({
  name: over.id,
  builtin: true,
  status: 'unloaded',
  runs: 0,
  ...over,
});
const overviewOf = (profiles: ProfileListing[], def = profiles[0]?.id ?? ''): ProfileOverview => ({ default: def, profiles, problems: [] });

describe('which profile a request is for', () => {
  beforeEach(() => setActiveProfile(null));

  it('names none until one is chosen, then names it on every request', () => {
    expect(apiHeaders('/catalog')[PROFILE_HEADER]).toBeUndefined();
    setActiveProfile('serafort');
    expect(apiHeaders('/catalog')[PROFILE_HEADER]).toBe('serafort');
    expect(apiHeaders('/initiatives')[PROFILE_HEADER]).toBe('serafort');
    expect(apiHeaders('/connect')[PROFILE_HEADER]).toBe('serafort');
    expect(apiHeaders('/catalog')['x-pipeline-client']).toBe('ui');
  });

  it('leaves it out for a decision or a re-attach: the server sends those to the profile holding the run', () => {
    setActiveProfile('godlion');
    expect(apiHeaders('/initiatives/i-1/decision')[PROFILE_HEADER]).toBeUndefined();
    expect(apiHeaders('/initiatives/i-1/events?after=3')[PROFILE_HEADER]).toBeUndefined();
    expect(apiHeaders('/initiatives/a%2Fb/events')[PROFILE_HEADER]).toBeUndefined();
    // a submit is for the chosen profile, even though it is under the same prefix
    expect(apiHeaders('/initiatives')[PROFILE_HEADER]).toBe('godlion');
  });
});

describe('load errors as a person reads them', () => {
  const registered = '(registered: read_workspace_file, write_workspace_file, read_file, graphify_query)';

  it('drops the repeated profile name and the list of registered tools', () => {
    const raw = `Profile 'bad-edit' cannot be loaded: Agent definition dev-ops.md lists unknown tool "no_such_tool" ${registered}`;
    expect(tidyProfileError(raw)).toBe('Agent definition dev-ops.md lists unknown tool "no_such_tool"');
    expect(tidyProfileError(`Profile 'x' cannot be loaded, the previous version keeps serving: boom ${registered}`)).toBe('boom');
    expect(tidyProfileError('plain message')).toBe('plain message');
  });

  it('is what a menu caption shows', () => {
    const caption = describeProfile(listing({ id: 'b', status: 'error', serving: false, error: `Profile 'b' cannot be loaded: bad tool ${registered}` })).caption;
    expect(caption).toBe('Cannot be loaded: bad tool');
  });
});

describe('choosing the profile to use', () => {
  const ok = listing({ id: 'alpha' });
  const beta = listing({ id: 'beta' });
  const broken = listing({ id: 'broken', status: 'error', error: 'bad tool', serving: false });
  const degraded = listing({ id: 'degraded', status: 'error', error: 'bad edit', serving: true });

  it('keeps the saved choice while it is listed and usable', () => {
    expect(resolveActiveProfile('beta', overviewOf([ok, beta]))).toBe('beta');
    expect(resolveActiveProfile('degraded', overviewOf([ok, degraded]))).toBe('degraded'); // the old version still serves
  });

  it('falls back to the server default, then to the first usable one', () => {
    expect(resolveActiveProfile('gone', overviewOf([ok, beta], 'beta'))).toBe('beta');
    expect(resolveActiveProfile(null, overviewOf([ok, beta], 'beta'))).toBe('beta');
    expect(resolveActiveProfile('broken', overviewOf([ok, broken], 'broken'))).toBe('alpha');
    expect(resolveActiveProfile('broken', overviewOf([broken]))).toBeNull();
  });

  it('has nothing to choose for a backend without profiles', () => {
    expect(resolveActiveProfile('alpha', null)).toBeNull();
    expect(resolveActiveProfile('alpha', overviewOf([]))).toBeNull();
  });

  it('says why a profile cannot be picked, and flags one running on its previous version', () => {
    expect(canServe(broken)).toBe(false);
    expect(canServe(degraded)).toBe(true);
    expect(describeProfile(broken)).toMatchObject({ selectable: false, problem: true, caption: 'Cannot be loaded: bad tool' });
    expect(describeProfile(degraded)).toMatchObject({ selectable: true, problem: true });
    expect(describeProfile(degraded).caption).toMatch(/previous version is in use: bad edit/);
    expect(describeProfile(listing({ id: 'x', description: 'A team.' }))).toEqual({ selectable: true, problem: false, caption: 'A team.' });
    expect(describeProfile(listing({ id: 'x', extends: 'godlion' })).caption).toBe('Based on godlion');
  });
});

// ---- the picker against a real server hosting real profiles ----

const listen = (server: http.Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server) => new Promise<void>((r) => server.close(() => r()));

let workspace: string;
let api: http.Server;
/** Sits in front of the API and can hold back a catalog answer, to make a slow backend. */
let front: http.Server;
let frontPort: number;
let catalogDelayMs = 0;
let catalogRequests: Array<string | undefined> = [];

const agents = () => (useAgentPipelineStore.getState().catalog?.agents ?? []).map((a) => a.definition);
const initiative = (id: string) => ({
  initiativeId: id,
  title: 'Charter',
  description: 'A server-run initiative that runs through the real pipeline',
  requestedBy: 'tester',
  isHighImpact: true,
  workspaceRoot: workspace,
});

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-picker-'));
  const manager = new ProfileManager({ runAgent: (async (agent: { name: string }) => `[${agent.name}] ok`) as any, refreshMs: 0 });
  api = createServer(manager);
  const apiPort = await listen(api);

  front = http.createServer((req, res) => {
    const isCatalog = req.method === 'GET' && req.url?.startsWith('/api/catalog');
    if (isCatalog) catalogRequests.push(req.headers['x-pipeline-app'] as string | undefined);
    const forward = () => {
      const upstream = http.request(
        { host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        }
      );
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    };
    // Only the answer for the profile that was being used when the request was made is held back
    if (isCatalog && catalogDelayMs > 0 && (req.headers['x-pipeline-app'] ?? 'godlion') === 'godlion') setTimeout(forward, catalogDelayMs);
    else forward();
  });
  frontPort = await listen(front);
});

afterAll(async () => {
  await close(front);
  await close(api);
  await fs.rm(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  setApiBase(`http://127.0.0.1:${frontPort}/api`);
  setActiveProfile(null);
  catalogDelayMs = 0;
  catalogRequests = [];
  useProfileStore.setState({ overview: null, status: 'idle', error: null, active: null });
  useAgentPipelineStore.setState({ catalog: null, catalogStatus: 'idle', catalogError: null, executionState: 'idle', connectedProjectFolder: workspace, logs: [] });
});

describe('ProfileBridge against a server hosting profiles', () => {
  it('lists the profiles, settles on the default, and loads that profile\'s team', async () => {
    await ProfileBridge.loadProfiles();
    const { overview, active, status } = useProfileStore.getState();
    expect(status).toBe('ready');
    expect(overview?.profiles.map((p) => p.id)).toEqual(['godlion', 'serafort', 'assistant', 'improver']);
    expect(active).toBe('godlion');
    expect(getActiveProfile()).toBe('godlion');
    expect(agents()).toContain('software-engineer');
    expect(agents()).not.toContain('ceo');
  });

  it('switches the roster and the pipeline lanes to the chosen profile', async () => {
    await ProfileBridge.loadProfiles();
    expect(await ProfileBridge.select('serafort')).toBe(true);
    expect(useProfileStore.getState().active).toBe('serafort');
    expect(getActiveProfile()).toBe('serafort');
    expect(agents()).toEqual(expect.arrayContaining(['ceo', 'cfo', 'cto', 'ciso']));
    const lanes = useAgentPipelineStore.getState().stepIndex;
    const gate = useAgentPipelineStore.getState().dagNodes.find((n) => n.kind === 'approval')!;
    expect(lanes.CeoAgent).toBeDefined(); // the executive stages are steps of this profile's pipeline
    expect(lanes.humanCoCeoApprovalGate).toBe(gate.id);
    const serafortSteps = useAgentPipelineStore.getState().dagNodes.length;

    expect(await ProfileBridge.select('godlion')).toBe(true);
    expect(agents()).not.toContain('ceo');
    expect(useAgentPipelineStore.getState().stepIndex.CeoAgent).toBeUndefined();
    // the other profile has another pipeline, so the view shows other steps
    expect(useAgentPipelineStore.getState().dagNodes.some((n) => n.kind === 'approval')).toBe(false);
    expect(useAgentPipelineStore.getState().dagNodes.length).not.toBe(serafortSteps);
  });

  it('keeps a saved choice across a reload of the page, and drops it once the profile is gone', async () => {
    useProfileStore.setState({ active: 'serafort' }); // what the persisted store restores
    await ProfileBridge.loadProfiles();
    expect(getActiveProfile()).toBe('serafort');
    expect(agents()).toContain('ceo');

    useProfileStore.setState({ active: 'deleted-long-ago' });
    await ProfileBridge.loadProfiles();
    expect(useProfileStore.getState().active).toBe('godlion');
    expect(getActiveProfile()).toBe('godlion');
    expect(agents()).not.toContain('ceo');
  });

  it('refuses to switch while a run is executing, to a profile that is not listed, and to one that cannot load', async () => {
    await ProfileBridge.loadProfiles();
    useAgentPipelineStore.setState({ executionState: 'running' });
    expect(await ProfileBridge.select('serafort')).toBe(false);
    expect(getActiveProfile()).toBe('godlion');

    useAgentPipelineStore.setState({ executionState: 'idle' });
    expect(await ProfileBridge.select('nobody')).toBe(false);

    const { overview } = useProfileStore.getState();
    useProfileStore.setState({
      overview: { ...overview!, profiles: [...overview!.profiles, listing({ id: 'broken', builtin: false, status: 'error', error: 'bad', serving: false })] },
    });
    expect(await ProfileBridge.select('broken')).toBe(false);
    expect(getActiveProfile()).toBe('godlion');
  });

  it('never shows one profile\'s team under another: an answer that arrives late is dropped', async () => {
    await ProfileBridge.loadProfiles(); // godlion is active
    catalogDelayMs = 200;
    const slow = AgentPipelineBridge.loadCatalog(true); // asks for godlion's catalog, which is held back
    expect(await ProfileBridge.select('serafort')).toBe(true); // asks for serafort's, which is not
    await slow;
    await new Promise((r) => setTimeout(r, 300));

    expect(agents()).toContain('ceo');
    expect(useAgentPipelineStore.getState().catalogStatus).toBe('ready');
    expect(catalogRequests).toEqual(expect.arrayContaining(['godlion', 'serafort']));
  });

  it('sends a decision to the profile the run started on, even after the user switched profile', async () => {
    await ProfileBridge.loadProfiles();
    await ProfileBridge.select('serafort');
    const run = initiative('pinned-run');
    const suspended = await AgentPipelineBridge.runEnterpriseInitiative(run as any);
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);
    expect(useAgentPipelineStore.getState().executionState).toBe('paused_approval');
    expect(useAgentPipelineStore.getState().logs.some((l) => l.message.includes('with profile "serafort"'))).toBe(true);

    // a waiting run does not block switching, and the switch must not misroute its decision
    expect(await ProfileBridge.select('godlion')).toBe(true);
    const decided = await AgentPipelineBridge.runEnterpriseInitiative(run as any, {
      initiativeId: 'pinned-run',
      decision: 'REJECTED',
      decidedBy: 'tester',
      justification: 'not now',
    });
    expect(decided.status).toBe('REJECTED');
  });

  it('keeps the profile in use and the list shown when the list cannot be fetched', async () => {
    await ProfileBridge.loadProfiles();
    await ProfileBridge.select('serafort');
    setApiBase('http://127.0.0.1:1/api'); // nothing listens here
    await ProfileBridge.loadProfiles();

    expect(getActiveProfile()).toBe('serafort');
    expect(useProfileStore.getState().active).toBe('serafort');
    expect(useProfileStore.getState().overview?.profiles).toHaveLength(4);
    expect(useProfileStore.getState().status).toBe('ready');
    expect(useProfileStore.getState().error).toMatch(/not reachable/);
  });

  it('reload asks the server to rebuild, then refreshes the list', async () => {
    await ProfileBridge.loadProfiles();
    await ProfileBridge.reload('godlion');
    const godlion = useProfileStore.getState().overview!.profiles.find((p) => p.id === 'godlion')!;
    expect(godlion.status).toBe('loaded');
    expect(agents()).toContain('software-engineer');
  });
});

describe('ProfileBridge against a backend that has no profiles', () => {
  let plain: http.Server;

  beforeAll(async () => {
    plain = createServer(createInitiativeService({ runAgent: (async () => 'ok') as any }), { catalog: () => ({ agents: [], workflows: [], presets: [] }) as any });
  });
  afterAll(() => close(plain));

  it('is not an error: nothing to pick, no profile header, and the catalog loads as before', async () => {
    const port = await listen(plain);
    setApiBase(`http://127.0.0.1:${port}/api`);
    await ProfileBridge.loadProfiles();

    const state = useProfileStore.getState();
    expect(state.overview).toBeNull();
    expect(state.status).toBe('ready');
    expect(state.active).toBeNull();
    expect(getActiveProfile()).toBeNull();
    expect(useAgentPipelineStore.getState().catalogStatus).toBe('ready');
  });
});
