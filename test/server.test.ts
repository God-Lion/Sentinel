import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import {
  setWorkspaceRoot,
  setRepoPath,
  connectWorkspaceProject,
  getWorkspaceRoot,
  writeWorkspaceFile,
  recordModelUsage,
  telemetryPipeline,
} from '../src/core/index.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createInitiativeService, serafort } from './support/apps.js';

/** A profile with a Human Approval gate. godlion works without one, so the tests about the gate run on serafort. */
const gatedService = serafort.createInitiativeService;
import { replyFor } from './support/replies.js';
import { createServer } from '../src/core/server/index.js';
import type { ServerEvent } from '../src/core/server/context.js';

/** Stands in for the live model: records who was asked what, answers deterministically. */
function fakeModel() {
  const calls: Array<{ agent: string; prompt: string }> = [];
  const runAgent = async (agent: LlmAgent, prompt: string) => {
    calls.push({ agent: agent.name, prompt });
    return replyFor(agent.name, `[${agent.name}] reviewed`);
  };
  const count = (agent: string) => calls.filter((c) => c.agent === agent).length;
  return { calls, runAgent, count };
}

const initiative = (overrides: Record<string, unknown> = {}) => ({
  initiativeId: 'init-srv-1',
  title: 'Server-run initiative',
  description: 'Runs through the real pipeline with a stubbed model',
  requestedBy: 'tester',
  isHighImpact: false,
  targetDirectory: 'src',
  fileMutations: [{ filePath: 'src/hello.ts', content: 'export const hello = 1;' }],
  ...overrides,
});

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-srv-'));
  setWorkspaceRoot(dir);
  setRepoPath(dir);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('InitiativeService', () => {
  it('a run without a folder of its own works in the connected folder, and never outside what its profile allows', async () => {
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-srv-other-'));
    try {
      // `dir` is the connected folder (beforeEach). A profile that may target it works there...
      const allowed = createInitiativeService({ runAgent: fakeModel().runAgent, allowedRoots: [dir] });
      await allowed.submit(initiative(), () => {});
      expect(await fs.readFile(path.join(dir, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');

      // ...one that may not goes to its own first root instead of the folder another profile connected
      const confined = createInitiativeService({ runAgent: fakeModel().runAgent, allowedRoots: [other] });
      await confined.submit(initiative({ initiativeId: 'init-srv-confined' }), () => {});
      expect(await fs.readFile(path.join(other, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
      expect((await fs.readdir(path.join(dir, 'src'))).sort()).toEqual(['hello.ts']);
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it('runs every tier through the model and writes to the real workspace', async () => {
    const model = fakeModel();
    const events: ServerEvent[] = [];
    const service = createInitiativeService({ runAgent: model.runAgent });

    const report = await service.submit(initiative({ workspaceRoot: dir }), (e) => events.push(e));

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(await fs.readFile(path.join(dir, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
    for (const agent of ['ProductManagerAgent', 'SystemArchitectAgent', 'UxUiDesignerAgent', 'DevOpsAgent']) {
      expect(model.count(agent), agent).toBe(1);
    }
    // The model's answer flows into the deliverables instead of a canned string
    expect((report as any).prd?.executiveSummary).toBe('[ProductManagerAgent] reviewed');
    // Progress is streamed as it happens
    expect(events.some((e) => e.type === 'node' && e.name === 'ProductManagerAgent' && e.status === 'started')).toBe(true);
    expect(events.some((e) => e.type === 'node' && e.name === 'QualityGateNode' && e.status === 'completed')).toBe(true);
    expect(service.runningCount).toBe(0);
  });

  it('holds a high-impact initiative for the Co-CEO and resumes it without re-asking the model', async () => {
    const model = fakeModel();
    const service = gatedService({ runAgent: model.runAgent });
    const input = initiative({ workspaceRoot: dir, isHighImpact: true });

    const suspended = await service.submit(input, () => {});
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);
    expect(await fs.access(path.join(dir, 'src/hello.ts')).then(() => true, () => false)).toBe(false);
    // The executives wrote the brief the Co-CEO is asked about; nobody who builds anything has been asked yet
    expect(model.count('CeoAgent')).toBe(1);
    for (const agent of ['ProductManagerAgent', 'SystemArchitectAgent', 'UxUiDesignerAgent', 'DevOpsAgent']) expect(model.count(agent), agent).toBe(0);

    const done = await service.decide('init-srv-1', { decision: 'APPROVED', decidedBy: 'Co-CEO' }, () => {});
    expect(done.status).toBe('EXECUTED_SUCCESSFULLY');
    // Every tier runs once, after sign-off, and never twice for the same initiative
    for (const agent of ['ProductManagerAgent', 'SystemArchitectAgent', 'UxUiDesignerAgent', 'DevOpsAgent']) {
      expect(model.count(agent), agent).toBe(1);
    }
    // ...and the executives were not asked a second time: the brief that was approved is the one that was shown
    expect(model.count('CeoAgent')).toBe(1);
    expect(await fs.readFile(path.join(dir, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
  });

  it('runs no agent that builds anything and leaves the workspace untouched while the Co-CEO gate is suspended', async () => {
    const model = fakeModel();
    const service = gatedService({
      runAgent: async (agent, prompt) => {
        await writeWorkspaceFile('sneaky-before-approval.txt', 'x');
        return model.runAgent(agent, prompt);
      },
    });

    const suspended = await service.submit(initiative({ workspaceRoot: dir, isHighImpact: true }), () => {});
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);
    expect(model.calls.map((c) => c.agent).filter((a) => !/^(Triage|Ceo|Cto|Ciso|Cfo)Agent$/.test(a))).toEqual([]);
    // what the executives wrote while deliberating is discarded when the run stops at the gate
    expect(await fs.access(path.join(dir, 'sneaky-before-approval.txt')).then(() => true, () => false)).toBe(false);
  });

  it('honours a rejection and never touches the workspace', async () => {
    const service = gatedService({ runAgent: fakeModel().runAgent });
    await service.submit(initiative({ workspaceRoot: dir, isHighImpact: true }), () => {});

    const rejected = await service.decide('init-srv-1', { decision: 'REJECTED', justification: 'too risky' }, () => {});
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.summary).toContain('too risky');
    expect(await fs.access(path.join(dir, 'src/hello.ts')).then(() => true, () => false)).toBe(false);
  });

  it('resumes the initiative that was briefed, so approved work cannot be swapped afterwards', async () => {
    const service = gatedService({ runAgent: fakeModel().runAgent });
    await service.submit(initiative({ workspaceRoot: dir, isHighImpact: true }), () => {});
    // decide() takes an id and a verdict only; there is no way to supply different file mutations
    await service.decide('init-srv-1', { decision: 'APPROVED' }, () => {});
    expect(await fs.readFile(path.join(dir, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
  });

  it('rejects decisions for initiatives that are not waiting, and unknown verdicts', async () => {
    const service = createInitiativeService({ runAgent: fakeModel().runAgent });
    await expect(service.decide('nope', { decision: 'APPROVED' }, () => {})).rejects.toMatchObject({ status: 409 });
    await expect(service.decide('nope', { decision: 'MAYBE' as any }, () => {})).rejects.toMatchObject({ status: 400 });

    await service.submit(initiative({ workspaceRoot: dir }), () => {}); // completes, nothing left to decide
    await expect(service.decide('init-srv-1', { decision: 'APPROVED' }, () => {})).rejects.toMatchObject({ status: 409 });
  });

  it('validates the initiative before doing any work', async () => {
    const model = fakeModel();
    const service = createInitiativeService({ runAgent: model.runAgent });
    await expect(service.submit({ title: 'no id' }, () => {})).rejects.toMatchObject({ status: 400 });
    expect(model.calls).toHaveLength(0);
  });

  it('runs initiatives concurrently in isolated scopes (own workspace, own token count)', async () => {
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-srv-b-'));
    const jobsBefore = telemetryPipeline.auditQueue.jobs.length;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    // The "model" records usage and writes a file the way an agent tool would: through the
    // sandbox, relying on the run's scope to pick the right root.
    const service = createInitiativeService({
      runAgent: async (agent) => {
        if (agent.name === 'ProductManagerAgent') {
          await gate; // hold both runs open so they genuinely overlap
          recordModelUsage({ response: { usageMetadata: { totalTokenCount: 111, promptTokenCount: 100, candidatesTokenCount: 11 } } });
        }
        if (agent.name === 'SystemArchitectAgent') {
          await writeWorkspaceFile('agent-note.txt', `written during ${agent.name}`);
        }
        return replyFor(agent.name, `[${agent.name}]`);
      },
    });

    try {
      const a = service.submit(initiative({ initiativeId: 'run-a', workspaceRoot: dir, fileMutations: [{ filePath: 'src/a.ts', content: 'A' }] }), () => {});
      const b = service.submit(initiative({ initiativeId: 'run-b', workspaceRoot: dirB, fileMutations: [{ filePath: 'src/b.ts', content: 'B' }] }), () => {});
      await new Promise((r) => setTimeout(r, 30));
      expect(service.runningCount).toBe(2);

      release();
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(rb.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(service.runningCount).toBe(0);

      // Each run wrote only into its own workspace
      expect((await fs.readdir(path.join(dir, 'src'))).sort()).toEqual(['a.ts']);
      expect((await fs.readdir(path.join(dirB, 'src'))).sort()).toEqual(['b.ts']);
      expect(await fs.readFile(path.join(dir, 'agent-note.txt'), 'utf-8')).toContain('SystemArchitectAgent');
      expect(await fs.readFile(path.join(dirB, 'agent-note.txt'), 'utf-8')).toContain('SystemArchitectAgent');
      // ...and the tool writes were journaled per run, so they show up in each run's own result
      expect(ra.mutatedFiles?.sort()).toEqual(['agent-note.txt', 'src/a.ts']);
      expect(rb.mutatedFiles?.sort()).toEqual(['agent-note.txt', 'src/b.ts']);

      // Token accounting is per run: each saw exactly its own 111 tokens, not 222
      const jobs = telemetryPipeline.auditQueue.jobs.slice(jobsBefore).filter((j) => j.workflowName === 'DevlopementMatrixWorkflow');
      expect(jobs.map((j) => j.tokenCount)).toEqual([111, 111]);
    } finally {
      release();
      await fs.rm(dirB, { recursive: true, force: true });
    }
  });

  it('rejects starting the same initiative id twice while it is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const service = createInitiativeService({
      runAgent: async (agent) => {
        await gate;
        return replyFor(agent.name, `[${agent.name}]`);
      },
    });

    const first = service.submit(initiative({ workspaceRoot: dir }), () => {});
    await new Promise((r) => setTimeout(r, 20));
    await expect(service.submit(initiative({ workspaceRoot: dir }), () => {})).rejects.toMatchObject({ status: 409 });

    release();
    expect((await first).status).toBe('EXECUTED_SUCCESSFULLY');
    expect(service.runningCount).toBe(0);
  });

  it('keeps one run\'s workspace change from leaking into another (connect does not repoint a running scope)', async () => {
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-srv-other-'));
    try {
      const service = createInitiativeService({ runAgent: fakeModel().runAgent });
      const report = await service.submit(initiative({ workspaceRoot: dir }), () => {});
      expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
      // The default (unscoped) root is untouched by scoped runs
      await connectWorkspaceProject(other);
      expect(getWorkspaceRoot()).toBe(path.resolve(other));
      const again = await service.submit(initiative({ initiativeId: 'init-srv-2', workspaceRoot: dir }), () => {});
      expect(again.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(getWorkspaceRoot()).toBe(path.resolve(other));
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it('surfaces a model failure instead of substituting canned output, and frees the lock', async () => {
    const service = createInitiativeService({
      runAgent: async () => {
        throw new Error('429 RESOURCE_EXHAUSTED');
      },
    });
    await expect(service.submit(initiative({ workspaceRoot: dir }), () => {})).rejects.toThrow('RESOURCE_EXHAUSTED');
    expect(service.runningCount).toBe(0);
  });

  it('enforces allowed workspace roots', async () => {
    const service = createInitiativeService({ runAgent: fakeModel().runAgent, allowedRoots: [dir] });
    await expect(service.connect(path.join(os.tmpdir(), 'elsewhere-not-allowed'))).rejects.toMatchObject({ status: 403 });
    await expect(service.submit(initiative({ workspaceRoot: os.homedir() }), () => {})).rejects.toBeInstanceOf(ServiceError);
    expect((await service.connect(dir)).status).toBe('CONNECTED');
  });

  it('stops an LLM-invoked connect_project_workspace from leaving the run folder', async () => {
    const escaped = path.join(os.tmpdir(), 'godlion-escape-target');
    let outcome = '';
    const service = createInitiativeService({
      runAgent: async (agent) => {
        if (agent.name === 'SystemArchitectAgent') {
          try {
            await connectWorkspaceProject(escaped);
            outcome = 'escaped';
          } catch (err: any) {
            outcome = err.message;
          }
        }
        return replyFor(agent.name, `[${agent.name}]`);
      },
    });

    await service.submit(initiative({ workspaceRoot: dir }), () => {});
    expect(outcome).toMatch(/outside the workspace roots permitted/);
    expect(await fs.access(escaped).then(() => true, () => false)).toBe(false);
  });
});

describe('HTTP API', () => {
  let base: string;
  let server: ReturnType<typeof createServer>;
  const H = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };

  beforeEach(async () => {
    server = createServer(createInitiativeService({ runAgent: fakeModel().runAgent }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const sse = async (res: Response) => {
    const out: Array<{ event: string; data: any }> = [];
    for (const block of (await res.text()).split('\n\n').filter(Boolean)) {
      const event = block.match(/^event: (.+)$/m)![1];
      out.push({ event, data: JSON.parse(block.match(/^data: (.+)$/m)![1]) });
    }
    return out;
  };

  it('reports health without leaking key values', async () => {
    const res = await fetch(`${base}/api/health`, { headers: H });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, running: 0 });
    expect(typeof body.keys.gemini).toBe('boolean');
    expect(JSON.stringify(body)).not.toMatch(/AIza|sk-/);
  });

  it('refuses requests without the client header or from foreign origins', async () => {
    expect((await fetch(`${base}/api/health`)).status).toBe(403);
    expect((await fetch(`${base}/api/health`, { headers: { ...H, origin: 'https://evil.example' } })).status).toBe(403);
    expect((await fetch(`${base}/api/health`, { headers: { ...H, origin: 'http://localhost:5173' } })).status).toBe(200);

    // fetch() cannot override Host, so forge a DNS-rebinding request with a raw socket
    const rebound = await new Promise<number>((resolve, reject) => {
      const port = (server.address() as AddressInfo).port;
      http
        .get({ host: '127.0.0.1', port, path: '/api/health', headers: { ...H, host: 'evil.example' } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on('error', reject);
    });
    expect(rebound).toBe(403);
  });

  it('streams progress then the final report over SSE', async () => {
    const res = await fetch(`${base}/api/initiatives`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ initiative: initiative({ workspaceRoot: dir }) }),
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const events = await sse(res);
    expect(events.filter((e) => e.event === 'node').length).toBeGreaterThan(5);
    const result = events.at(-1)!;
    expect(result.event).toBe('result');
    expect(result.data.status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('runs the suspend then decide flow over HTTP', async () => {
    // a profile with a Human Approval gate
    await new Promise<void>((r) => server.close(() => r()));
    server = createServer(gatedService({ runAgent: fakeModel().runAgent }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const start = await fetch(`${base}/api/initiatives`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ initiative: initiative({ workspaceRoot: dir, isHighImpact: true }) }),
    });
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain((await sse(start)).at(-1)!.data.status);

    const decide = await fetch(`${base}/api/initiatives/init-srv-1/decision`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ decision: 'APPROVED', decidedBy: 'Co-CEO' }),
    });
    expect((await sse(decide)).at(-1)!.data.status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('answers client mistakes with plain JSON errors', async () => {
    const bad = await fetch(`${base}/api/initiatives`, { method: 'POST', headers: H, body: JSON.stringify({ initiative: {} }) });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('Invalid initiative');

    const missing = await fetch(`${base}/api/initiatives/ghost/decision`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ decision: 'APPROVED' }),
    });
    expect(missing.status).toBe(409);

    expect((await fetch(`${base}/api/nope`, { headers: H })).status).toBe(404);
    const notJson = await fetch(`${base}/api/connect`, { method: 'POST', headers: H, body: '{oops' });
    expect(notJson.status).toBe(400);
  });

  it('connects to a folder and lists what the real filesystem holds', async () => {
    await fs.writeFile(path.join(dir, 'package.json'), '{}');
    const res = await fetch(`${base}/api/connect`, { method: 'POST', headers: H, body: JSON.stringify({ folder: dir }) });
    const body = await res.json();
    expect(body.status).toBe('CONNECTED');
    expect(body.isNodeProject).toBe(true);
    expect(body.detectedEntries.map((e: any) => e.name)).toContain('package.json');
  });

  it('manages artifacts with agent attribution over HTTP', async () => {
    // 1. Nothing is predefined, and the old seed endpoint is gone
    expect((await fetch(`${base}/api/mnemory/artifacts/seed`, { method: 'POST', headers: H })).status).toBe(404);

    // 2. Create new artifact as system-architect
    const createRes = await fetch(`${base}/api/mnemory/artifacts`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        artifactId: 'custom-api-spec-v1',
        title: 'Custom API Spec',
        content: '# API Spec\nEndpoints description',
        tags: ['api', 'spec'],
        agentId: 'system-architect',
        changeSummary: 'Initial API definition',
      }),
    });
    const created = await createRes.json();
    expect(created.status).toBe('SUCCESS');
    expect(created.artifact.createdBy).toBe('system-architect');
    expect(created.artifact.version).toBe(1);

    // 3. Edit with software-engineer
    const editRes = await fetch(`${base}/api/mnemory/artifacts`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        artifactId: 'custom-api-spec-v1',
        title: 'Custom API Spec (v2)',
        content: '# API Spec v2\nEndpoints description updated',
        tags: ['api', 'spec', 'v2'],
        agentId: 'software-engineer',
        changeSummary: 'Updated endpoints with auth header',
      }),
    });
    const edited = await editRes.json();
    expect(edited.status).toBe('SUCCESS');
    expect(edited.artifact.createdBy).toBe('system-architect');
    expect(edited.artifact.lastEditedBy).toBe('software-engineer');
    expect(edited.artifact.version).toBe(2);

    // 4. Get by ID
    const getRes = await fetch(`${base}/api/mnemory/artifacts/custom-api-spec-v1`, { headers: H });
    const got = await getRes.json();
    expect(got.artifact.title).toBe('Custom API Spec (v2)');

    // 5. Delete
    const delRes = await fetch(`${base}/api/mnemory/artifacts/custom-api-spec-v1`, { method: 'DELETE', headers: H });
    const del = await delRes.json();
    expect(del.deleted).toBe(true);
  });
});

describe('agent tool boundaries', () => {
  const toolNames = (agent: any): string[] => agent.tools.map((t: any) => t.name);

  it('keeps the planning tier read-only: no writes, Claude Code or raw MCP filesystem access before sign-off', async () => {
    const { godlion } = await import('./support/apps.js');
    const { getAgent } = godlion;
    const planningTier = ['product-manager', 'system-architect', 'ux-ui-designer'];
    for (const id of planningTier) {
      const names = toolNames(getAgent(id));
      expect(names, id).not.toContain('write_workspace_file');
      expect(names, id).not.toContain('run_claude_code');
    }
  });

  it('gives no agent the MCP filesystem write path that bypasses the sandbox and journal', async () => {
    const { godlion } = await import('./support/apps.js');
    const agents = godlion.listAgents();
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) expect(toolNames(agent), agent.name).not.toContain('call_filesystem_mcp');
  });
});
