import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { createServer, APP_HEADER } from '../src/core/server/index.js';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { godlion } from './support/apps.js';
import { serafort } from './support/apps.js';

// One HTTP server, two applications. Only the LLM is stubbed, so the suite stays offline.
let server: ReturnType<typeof createServer>;
let base: string;
let workspace: string;
let writes = 0;
const runAgent = async (agent: { name: string }) => {
  if (agent.name === 'SoftwareEngineerAgent') await writeWorkspaceFile(`src/generated-${++writes}.ts`, `export const generated = ${writes};\n`);
  return `[${agent.name}] ok`;
};
const godlionService = godlion.createInitiativeService({ runAgent });
const serafortService = serafort.createInitiativeService({ runAgent });

const call = (route: string, init: { method?: string; body?: unknown; app?: string } = {}) =>
  fetch(`${base}${route}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json', ...(init.app ? { [APP_HEADER]: init.app } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

/** Reads a run's SSE stream to its end and returns the payload of the final `result` event. */
async function result(res: Response): Promise<any> {
  const text = await res.text();
  const block = text.split('\n\n').find((b) => /^(id: \d+\n)?event: result$/m.test(b));
  if (!block) throw new Error(`no result event (HTTP ${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(block.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'multi-app-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
  server = createServer({
    apps: {
      godlion: { service: godlionService, catalog: () => godlion.catalog() },
      serafort: { service: serafortService, catalog: () => serafort.catalog() },
    },
    default: 'godlion',
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('one server hosting both applications', () => {
  it('lists them and names the default', async () => {
    expect(await (await call('/apps')).json()).toEqual({ default: 'godlion', apps: ['godlion', 'serafort'] });
    expect((await call('/health')).status).toBe(200);
  });

  it('publishes the catalog of the application a request names, and the default one otherwise', async () => {
    const agents = async (res: Response) => ((await res.json()) as any).agents.map((a: any) => a.definition).sort();
    expect(await agents(await call('/catalog'))).toEqual([...godlion.agents.keys()].sort());
    expect(await agents(await call('/catalog?app=serafort'))).toEqual([...serafort.agents.keys()].sort());
    expect(await agents(await call('/catalog', { app: 'serafort' }))).toEqual([...serafort.agents.keys()].sort());
    expect(await agents(await call('/catalog?app=godlion'))).toEqual([...godlion.agents.keys()].sort());
  });

  it('rejects an application it does not host, and names the ones it does', async () => {
    const res = await call('/catalog?app=nope');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toMatch(/Unknown application 'nope'.*godlion, serafort/);
  });

  it('runs an initiative on the application named, and sends its decision back to the run that owns it', async () => {
    const initiative = {
      initiativeId: 'multi-1',
      title: 'Charter',
      description: 'A server-run initiative that runs through the real pipeline',
      requestedBy: 'tester',
      isHighImpact: true,
      workspaceRoot: workspace,
    };
    const suspended = await result(await call('/initiatives', { body: { initiative }, app: 'serafort' }));
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);
    expect(serafortService.has('multi-1')).toBe(true);
    expect(godlionService.has('multi-1')).toBe(false);

    // No application named: the decision still reaches serafort, because that is where the initiative is suspended.
    const decided = await result(await call('/initiatives/multi-1/decision', { body: { decision: 'REJECTED', justification: 'no' } }));
    expect(decided.status).toBe('REJECTED');
  });

  it('runs an initiative without a name on the default application', async () => {
    const report = await result(
      await call('/initiatives', {
        body: { initiative: { initiativeId: 'multi-2', title: 'Fix typo', description: 'Fix a typo in the readme', requestedBy: 'tester', workspaceRoot: workspace } },
      })
    );
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(godlionService.has('multi-2')).toBe(false); // finished, not suspended
    expect(report.auditRecord.ceo).toBeUndefined(); // godlion's audit record has no C-suite fields
  });
});
