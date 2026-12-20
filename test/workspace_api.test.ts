import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { statSync } from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { createServer } from '../src/core/server/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { WorkspaceStore } from '../src/core/workspace/store.js';
import { serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

describe('/api/workspaces', () => {
  let workspace: string;
  let outside: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let board: BoardStore;
  let workspaces: WorkspaceStore;

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const listen = async (services: { board?: boolean; workspaces?: boolean } = { board: true, workspaces: true }, allowedRoots: string[] = []) => {
    const runAgent = async (agent: LlmAgent) => {
      if (agent.name === 'SoftwareEngineerAgent') {
        await writeWorkspaceFile('src/generated.ts', 'export const generated = true;\n');
      }
      return replyFor(agent.name, `[${agent.name}] ok`);
    };
    board = new BoardStore(':memory:');
    board.saveSettings({ autoDerive: false });
    workspaces = new WorkspaceStore(':memory:');
    server = createServer(serafort.createInitiativeService({ runAgent, allowedRoots }), {
      ...(services.board && { board: { store: board } }),
      ...(services.workspaces && { workspaces: { store: workspaces } }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const connect = async (folder = workspace) => {
    const { status, body } = await call('POST', '/api/connect', { folder });
    expect(status).toBe(200);
    return body;
  };
  const chain = async (id: string, query = '') => (await call('GET', `/api/workspaces/${id}/chain?limit=100${query}`)).body.chain as any[];
  /** Waits until the ledger has a block of a kind, since the board writes its blocks just after the run settles. */
  const waitForBlock = async (id: string, kind: string) => {
    for (let i = 0; i < 400; i++) {
      const found = (await chain(id)).find((b) => b.kind === kind);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no ${kind} block was written`);
  };

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-api-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-outside-'));
    await fs.mkdir(path.join(workspace, 'src'));
    await fs.writeFile(path.join(workspace, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node .' }, dependencies: { express: '4' } }));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    board.close();
    workspaces.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await fs.rm(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('answers 404, and connects as before, when the server keeps no workspaces', async () => {
    await listen({ board: true, workspaces: false });
    expect((await call('GET', '/api/workspaces')).status).toBe(404);
    const connected = await connect();
    expect(connected.projectName).toBe(path.basename(workspace));
    expect(connected.workspace).toBeUndefined();
  });

  it('gives a connected folder a crypto id, the same one every time, and a ledger that says it was connected', async () => {
    await listen();
    const first = await connect();
    expect(first.workspace).toMatchObject({ id: expect.stringMatching(/^ws-[0-9a-f]{24}$/), name: path.basename(workspace), connections: 1, blocks: 2 });

    const second = await connect(workspace + path.sep);
    expect(second.workspace.id).toBe(first.workspace.id);
    expect(second.workspace.genesisHash).toBe(first.workspace.genesisHash);
    expect(second.workspace).toMatchObject({ connections: 2, blocks: 3 });

    const blocks = await chain(first.workspace.id);
    expect(blocks.map((b) => b.kind)).toEqual(['workspace.connected', 'workspace.connected', 'workspace.created']);
    expect(blocks[0]).toMatchObject({ data: { node: true, git: false } });
    expect((await call('GET', `/api/workspaces/${first.workspace.id}/verify`)).body.verification).toMatchObject({ ok: true, blocks: 3, head: blocks[0].hash });
    expect((await call('GET', '/api/workspaces')).body.workspaces).toHaveLength(1);
    expect((await call('GET', `/api/workspaces/${first.workspace.id}`)).body.workspace.headHash).toBe(blocks[0].hash);
  });

  it('opens the server\'s own workspace without connecting, and refuses a folder runs may not use', async () => {
    await listen({ board: true, workspaces: true }, [workspace]);
    const own = (await call('POST', '/api/workspaces/open', {})).body.workspace;
    expect(own).toMatchObject({ name: path.basename(workspace), connections: 0, blocks: 1 });
    expect((await call('POST', '/api/workspaces/open', { folder: outside })).status).toBe(403);
    // Connecting the same folder later keeps the identity that opening gave it
    expect((await connect()).workspace.id).toBe(own.id);
  });

  it('answers 404 for a workspace it has never seen and 400 for a kind it does not know', async () => {
    await listen();
    expect((await call('GET', '/api/workspaces/ws-000000000000000000000000/suggestions?kind=prompts')).status).toBe(404);
    const { workspace: ws } = await connect();
    expect((await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=poems`)).status).toBe(400);
  });

  it('suggests what this folder lacks, as prompts and as missions, with a note from the companion', async () => {
    await listen();
    const { workspace: ws } = await connect();

    const prompts = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=prompts`)).body;
    expect(prompts.workspace).toEqual({ id: ws.id, name: ws.name });
    expect(prompts.companion).toMatchObject({ mood: 'new', headline: expect.stringContaining(ws.name) });
    const keys = prompts.suggestions.map((s: any) => s.key);
    expect(keys).toEqual(expect.arrayContaining(['gap:tests', 'gap:ci', 'gap:api-hardening']));
    expect(prompts.suggestions[0]).toMatchObject({ title: expect.any(String), description: expect.any(String), reason: expect.any(String), isHighImpact: expect.any(Boolean), targetDirectory: expect.any(String) });
    // The ready-made tasks of the profile are only offered where their folder exists here
    expect(prompts.suggestions.every((s: any) => s.source !== 'preset' || s.targetDirectory === '.' || fsHas(workspace, s.targetDirectory))).toBe(true);

    const missions = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=missions`)).body;
    expect(missions.suggestions.length).toBeGreaterThan(0);
    expect(missions.suggestions[0]).toMatchObject({ requestedBy: 'Workspace companion', allocatedBudgetUsd: expect.any(Number) });
  });

  it('remembers what was picked and turned down, writes it to the ledger, and can forget it', async () => {
    await listen();
    const { workspace: ws } = await connect();
    const before = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=prompts`)).body.suggestions.map((s: any) => s.key);
    expect(before).toContain('gap:tests');
    expect(before).toContain('gap:ci');

    expect((await call('POST', `/api/workspaces/${ws.id}/feedback`, { kind: 'prompts', key: 'gap:tests', action: 'used', category: 'tests', title: 'Add a test suite' })).status).toBe(200);
    expect((await call('POST', `/api/workspaces/${ws.id}/feedback`, { kind: 'prompts', key: 'gap:ci', action: 'dismissed' })).status).toBe(200);

    const after = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=prompts`)).body.suggestions.map((s: any) => s.key);
    expect(after).not.toContain('gap:tests');
    expect(after).not.toContain('gap:ci');

    const kinds = (await chain(ws.id)).map((b) => b.kind);
    expect(kinds).toEqual(expect.arrayContaining(['prompt.used', 'suggestion.dismissed']));
    expect((await chain(ws.id)).find((b) => b.kind === 'prompt.used')).toMatchObject({ ref: 'gap:tests', data: { kind: 'prompts', category: 'tests', title: 'Add a test suite' } });

    // A mission pick is a different kind of block; a dismissal of a prompt does not hide the mission
    await call('POST', `/api/workspaces/${ws.id}/feedback`, { kind: 'missions', key: 'gap:tests', action: 'used' });
    expect((await chain(ws.id)).map((b) => b.kind)).toContain('mission.used');
    expect((await call('GET', `/api/workspaces/${ws.id}/verify`)).body.verification.ok).toBe(true);

    expect((await call('DELETE', `/api/workspaces/${ws.id}/feedback`)).status).toBe(200);
    const reset = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=prompts`)).body.suggestions.map((s: any) => s.key);
    expect(reset).toEqual(expect.arrayContaining(['gap:tests', 'gap:ci']));
  });

  it('rejects feedback it cannot use', async () => {
    await listen();
    const { workspace: ws } = await connect();
    const post = (body: unknown) => call('POST', `/api/workspaces/${ws.id}/feedback`, body);
    expect((await post({ kind: 'poems', key: 'k', action: 'used' })).status).toBe(400);
    expect((await post({ kind: 'prompts', key: 'k', action: 'loved' })).status).toBe(400);
    expect((await post({ kind: 'prompts', key: '', action: 'used' })).status).toBe(400);
    expect((await chain(ws.id)).every((b) => b.kind === 'workspace.created' || b.kind === 'workspace.connected')).toBe(true);
  });

  it('writes a task made and a task finished in a workspace to its ledger, and then suggests from that history', async () => {
    await listen();
    const { workspace: ws } = await connect();

    const created = (await call('POST', '/api/board/tasks', { description: 'Add a health endpoint', targetDirectory: 'src', workspaceRoot: workspace })).body;
    const createdBlock = await waitForBlock(ws.id, 'task.created');
    expect(createdBlock).toMatchObject({ ref: created.id, data: { origin: 'human', createdBy: 'operator', prompt: { preview: 'Add a health endpoint', sha256: expect.stringMatching(/^[0-9a-f]{16}$/) } } });

    expect((await call('POST', `/api/board/tasks/${created.id}/run`)).status).toBe(202);
    const settled = await waitForBlock(ws.id, 'task.settled');
    expect(settled).toMatchObject({ ref: created.id, data: { outcome: 'completed', status: 'done', trigger: 'human', transient: false } });
    expect(typeof settled.data.tokens).toBe('number');

    expect((await call('GET', `/api/workspaces/${ws.id}/verify`)).body.verification.ok).toBe(true);
    // The history now shows: a finished run, so the companion is no longer greeting a stranger
    const next = (await call('GET', `/api/workspaces/${ws.id}/suggestions?kind=prompts`)).body;
    expect(next.companion.mood).not.toBe('new');
    expect(next.companion.facts).toContain('1 finished');
  });

  it('does not write the ledger for a task of a folder that was never connected', async () => {
    await listen();
    const { workspace: ws } = await connect();
    await call('POST', '/api/board/tasks', { description: 'Elsewhere', workspaceRoot: outside });
    await call('POST', '/api/board/tasks', { description: 'No folder named' });
    await new Promise((r) => setTimeout(r, 100));
    expect((await chain(ws.id)).some((b) => b.kind === 'task.created')).toBe(false);
    expect((await call('GET', '/api/workspaces')).body.workspaces).toHaveLength(1);
  });
});

const fsHas = (root: string, relative: string): boolean => {
  try {
    statSync(path.join(root, relative));
    return true;
  } catch {
    return false;
  }
};
