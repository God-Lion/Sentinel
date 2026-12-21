import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { createInitiativeService } from './support/apps.js';
import { loadPresets } from './support/apps.js';
import { createServer } from '../src/core/server/index.js';
import { KnowledgeService } from '../src/core/server/knowledge_service.js';
import type { Catalog } from '../src/core/server/catalog.js';
import { godlion } from './support/apps.js';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import { parseVerificationCommand } from '../src/core/runtime/tools.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { describeVerificationPolicy, isPermittedVerification, verifySuggestions } from '../src/ui/data/verification.js';

const store = () => useAgentPipelineStore.getState();
const empty = { mnemories: [], mnemorySearchResults: [], mnemoryError: null, mnemoryConnected: false, mnemoryLatencyMs: null, artifacts: [], artifactsError: null, selectedArtifact: null };

/** Every command the two sides are compared on, permitted or not. */
const VERIFY_COMMANDS = [
  'pnpm test',
  'npm run build',
  'yarn lint',
  'pnpm typecheck',
  'npm t',
  'npm run',
  'npm run test:unit',
  'npm install',
  'rm -rf /',
  'pnpm test; rm -rf /',
  'pnpm test && echo hi',
  'npx vitest',
  'test',
  '',
];

const serverAllows = (command: string) => {
  try {
    parseVerificationCommand(command);
    return true;
  } catch {
    return false;
  }
};

describe('verification rules published by the backend', () => {
  const policy = godlion.catalog().verification;

  it('agree with the server for every command, permitted or not', () => {
    for (const command of VERIFY_COMMANDS) {
      expect(isPermittedVerification(policy, command), `"${command}"`).toBe(serverAllows(command));
    }
  });

  it('offer suggestions and an error message built from the same rules', () => {
    expect(verifySuggestions(policy)).toEqual(expect.arrayContaining(['test', 'run build', 'run lint', 'run typecheck']));
    expect(verifySuggestions(policy)).not.toContain('run run');
    expect(describeVerificationPolicy(policy)).toBe('<npm|pnpm|yarn|vitest> test | build | lint | typecheck | run <script>');
    expect(verifySuggestions(undefined)).toEqual([]);
  });
});

describe('ready-made tasks', () => {
  it('load from presets.json and are all usable as they are', () => {
    const presets = loadPresets();
    expect(presets.length).toBeGreaterThan(0);
    for (const p of presets) {
      expect(p.title.trim()).not.toBe('');
      expect(p.description.trim()).not.toBe('');
      expect(typeof p.isHighImpact).toBe('boolean');
    }
  });

  it('offer nothing, rather than break, when the file is missing or malformed', () => {
    expect(loadPresets(path.join(os.tmpdir(), 'does-not-exist-presets.json'))).toEqual([]);
  });
});

describe('data loaded through the backend API', () => {
  let server: ReturnType<typeof createServer>;
  let base: string;

  beforeAll(async () => {
    // A private memory store that cannot reach a Mnemory service, so nothing here depends on the machine
    const knowledge = new KnowledgeService({ mnemory: new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' }) });
    const service = createInitiativeService({ runAgent: async () => 'ok' });
    server = createServer(service, {
      knowledge,
      catalog: () => godlion.catalog({ presets: loadPresets(), allowedRoots: ['/srv/a'] }),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    setApiBase(base);
    useAgentPipelineStore.setState({ ...empty, catalog: null, connectedProjectFolder: '', connectedProjectName: '' });
  });

  it('publishes ready-made tasks, verification rules and folders in the catalog', async () => {
    const res = await fetch(`${base}/catalog`, { headers: { 'x-pipeline-client': 'ui' } });
    const catalog = (await res.json()) as Catalog;
    expect(catalog.presets.length).toBeGreaterThan(0);
    expect(catalog.verification.packageManagers).toContain('pnpm');

    // The policy must survive the trip intact: the server redacts anything that looks like a secret on its way out
    expect(JSON.stringify(catalog.verification)).not.toContain('REDACTED');
    for (const command of VERIFY_COMMANDS) {
      expect(isPermittedVerification(catalog.verification, command), `"${command}" as delivered`).toBe(serverAllows(command));
    }
    expect(catalog.allowedRoots).toEqual(['/srv/a']);
    expect(catalog.workspaceRoot).toBeTruthy();
  });

  it('names the server workspace when no folder is connected, and keeps a connected one', () => {
    const catalog = godlion.catalog();
    store().setCatalog(catalog);
    expect(store().connectedProjectFolder).toBe('');
    expect(store().connectedProjectName).toBe(path.basename(catalog.workspaceRoot));

    store().setConnectedProjectInfo({ folder: '/work/app', name: 'app', files: ['package.json'], dirs: ['src'], isValid: true });
    store().setCatalog(catalog);
    expect(store().connectedProjectName).toBe('app');
    expect(store().connectedProjectDirs).toEqual(['src']);
  });

  it('starts with nothing connected and no invented latency', () => {
    expect(store().mnemoryLatencyMs).toBeNull();
    expect(store().mnemories).toEqual([]);
  });

  it('loads memories from the backend, with the connection state it measured', async () => {
    // Nothing is predefined, so put one on the server and forget it in the page
    expect(await store().storeMnemory('Releases are cut from the main branch only.', 'codebase_convention', 'dev-ops')).toBe(true);
    useAgentPipelineStore.setState({ mnemories: [] });
    await store().refreshMnemories();
    expect(store().mnemoryError).toBeNull();
    expect(store().mnemories.length).toBeGreaterThan(0);
    expect(store().mnemoryConnected).toBe(true); // in-process vector engine connected
    expect(store().mnemoryEndpoint).toBe('in-process');
    expect(typeof store().mnemoryLatencyMs).toBe('number');
  });

  it('stores a memory on the backend and shows the list it answers with', async () => {
    const before = (await (await fetch(`${base}/mnemory/status`, { headers: { 'x-pipeline-client': 'ui' } })).json()).memories.length;
    expect(await store().storeMnemory('Releases are cut from the main branch only.', 'codebase_convention', 'product-manager')).toBe(true);
    expect(store().mnemories.length).toBe(before + 1);
    expect(store().mnemories.some((m) => m.content.includes('cut from the main branch') && m.agentId === 'product-manager')).toBe(true);

    // ...and it is really on the server, not just in this page
    await store().refreshMnemories();
    expect(store().mnemories.some((m) => m.content.includes('cut from the main branch'))).toBe(true);
  });

  it('refuses to store an empty fact and says so', async () => {
    expect(await store().storeMnemory('   ', 'general', 'dev-ops')).toBe(false);
    expect(store().mnemoryError).toMatch(/content is required/);
  });

  it('recalls by query, and asks nothing for an empty query', async () => {
    await store().storeMnemory('Deployments use blue green rollout.', 'architectural_decision', 'dev-ops');
    await store().searchMnemories('blue green rollout');
    expect(store().mnemorySearchResults.some((m) => m.content.includes('blue green'))).toBe(true);

    await store().searchMnemories('   ');
    expect(store().mnemorySearchResults).toEqual([]);
    expect(store().isMnemorySearching).toBe(false);
  });

  it('runs the consistency check on the backend', async () => {
    const result = await store().runMnemoryHealthCheck();
    expect(result).toMatchObject({ passed: expect.any(Boolean), totalMemories: expect.any(Number) });
  });

  it('loads, saves, edits and deletes artifacts on the backend', async () => {
    await store().refreshArtifacts();
    expect(store().artifactsError).toBeNull();
    const start = store().artifacts.length;

    const created = await store().saveArtifact({ title: 'Runbook', content: '# Steps', tags: ['ops'], agentId: 'dev-ops', changeSummary: 'first draft' });
    expect(created.createdBy ?? created.agentId).toBe('dev-ops');
    expect(store().artifacts.length).toBe(start + 1);
    expect(store().selectedArtifact?.artifactId).toBe(created.artifactId);

    const edited = await store().saveArtifact({ artifactId: created.artifactId, title: 'Runbook', content: '# Steps\n1. Restart', agentId: 'system-architect', changeSummary: 'added restart' });
    expect(edited.version).toBe(2);
    expect(edited.lastEditedBy).toBe('system-architect');
    expect(edited.editHistory?.length).toBeGreaterThan(0);

    await store().deleteArtifact(created.artifactId);
    expect(store().artifacts.some((a) => a.artifactId === created.artifactId)).toBe(false);
    expect(store().selectedArtifact).toBeNull();

    // the server agrees
    await store().refreshArtifacts();
    expect(store().artifacts.length).toBe(start);
  });

  it('lets a failed save reach the caller instead of swallowing it', async () => {
    await expect(store().saveArtifact({ title: '', content: 'x', agentId: 'dev-ops' })).rejects.toThrow(/title is required/);
  });
});

describe('when the backend cannot be reached', () => {
  beforeEach(() => {
    setApiBase('http://127.0.0.1:1/api');
    useAgentPipelineStore.setState({ ...empty });
  });

  it('shows an error and no invented memories', async () => {
    await store().refreshMnemories();
    expect(store().mnemoryError).toMatch(/not reachable/i);
    expect(store().mnemories).toEqual([]);
    expect(store().isLoadingMnemories).toBe(false);
    expect(store().mnemoryLatencyMs).toBeNull();
  });

  it('shows an error and no invented artifacts', async () => {
    await store().refreshArtifacts();
    expect(store().artifactsError).toMatch(/not reachable/i);
    expect(store().artifacts).toEqual([]);
    expect(store().isLoadingArtifacts).toBe(false);
  });

  it('keeps what was on screen when a refresh fails, and reports the failure', async () => {
    const shown = [{ id: 'm1', content: 'x', category: 'general', agentId: 'a', memoryLayer: 'raw', confidence: 1, metadata: {}, createdAt: '', updatedAt: '' }] as const;
    useAgentPipelineStore.setState({ mnemories: [...shown] });
    await store().refreshMnemories();
    expect(store().mnemories).toHaveLength(1);
    expect(store().mnemoryError).toBeTruthy();
  });

  it('reports a failed action instead of pretending it worked', async () => {
    expect(await store().storeMnemory('fact', 'general', 'dev-ops')).toBe(false);
    expect(await store().runMnemoryHealthCheck()).toBeNull();
    await store().deleteArtifact('anything');
    expect(store().artifactsError).toMatch(/not reachable/i);
    await expect(store().saveArtifact({ title: 't', content: 'c', agentId: 'dev-ops' })).rejects.toThrow(/not reachable/i);
  });
});
