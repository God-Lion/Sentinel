import { describe, it, expect, beforeEach, afterEach } from 'vitest';
// These tests connect throw-away folders under the temp dir; the safe default would confine runs to the workspace
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { BUILTIN_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { SuspendedRunDB, deserializeRunStore, serializeRunStore, suspendedRunsFromEnv, type SuspendedRuns } from '../src/core/server/suspended_runs.js';
import type { RunStore, ServerEvent } from '../src/core/server/context.js';
import { serafort } from './support/apps.js';

/** The runs that wait for a decision belong to a profile with a Human Approval gate: serafort. godlion works without one. */
const createInitiativeService = serafort.createInitiativeService;
import { replyFor } from './support/replies.js';

const SUSPENDED = 'SUSPENDED_AWAITING_CO_CEO_DECISION';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'suspended-ws-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const initiative = (initiativeId: string, overrides: Record<string, unknown> = {}) => ({
  initiativeId,
  title: 'Build a widget registry',
  description: 'Build a widget registry',
  requestedBy: 'tester',
  isHighImpact: true,
  targetDirectory: 'src',
  workspaceRoot: workspace,
  ...overrides,
});

/** A model that answers every agent, in the shape its stage asks for, and remembers who was asked. */
function model() {
  const asked: string[] = [];
  let writes = 0;
  return {
    asked,
    runAgent: async (agent: { name: string }) => {
      asked.push(agent.name);
      if (agent.name === 'SoftwareEngineerAgent') await writeWorkspaceFile(`src/generated-${++writes}.ts`, `export const generated = ${writes};\n`);
      return replyFor(agent.name, `[${agent.name}] ok`);
    },
  };
}

describe('serializing a run', () => {
  it('keeps the initiative, the gate state, the memoized agent outputs and the age', () => {
    const store: RunStore = {
      initiative: { initiativeId: 'a', nested: { list: [1, 2] } },
      state: new Map<string, unknown>([['user:co_ceo_brief:a', { title: 'T' }], ['user:initiative_state:a', SUSPENDED]]),
      memo: new Map([['ProductManagerAgent\u0000prompt', 'the PRD']]),
      createdAt: 1234,
    };
    const back = deserializeRunStore(serializeRunStore(store));
    expect(back.initiative).toEqual(store.initiative);
    expect([...back.state]).toEqual([...store.state]);
    expect([...back.memo]).toEqual([...store.memo]);
    expect(back.createdAt).toBe(1234);
  });
});

describe('the database', () => {
  it('keeps runs apart by application and answers which application holds a run', () => {
    const db = new SuspendedRunDB(':memory:');
    const store: RunStore = { initiative: {}, state: new Map(), memo: new Map(), createdAt: Date.now() };
    db.scoped('godlion').save('r-1', store);
    db.scoped('serafort').save('r-2', store);

    expect(db.scoped('godlion').load().map((r) => r.id)).toEqual(['r-1']);
    expect(db.namespaceOf('r-2')).toBe('serafort');
    expect(db.namespaceOf('nobody')).toBeUndefined();

    db.scoped('godlion').remove('r-1');
    expect(db.scoped('godlion').load()).toEqual([]);
    db.close();
  });

  it('is off when PIPELINE_RUN_DB says so, and opened lazily otherwise', () => {
    expect(suspendedRunsFromEnv({ PIPELINE_RUN_DB: 'off' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(suspendedRunsFromEnv({ PIPELINE_RUN_DB: 'FALSE' } as NodeJS.ProcessEnv)).toBeUndefined();
    const db = suspendedRunsFromEnv({ PIPELINE_RUN_DB: path.join(workspace, 'never-opened.db') } as NodeJS.ProcessEnv);
    expect(db).toBeInstanceOf(SuspendedRunDB);
    expect(fs.existsSync(path.join(workspace, 'never-opened.db'))).toBe(false);
  });
});

describe('a run waiting for the Co-CEO across a restart', () => {
  it('is saved when it suspends, taken back by a new service, and finished there without re-asking anyone', async () => {
    const db = new SuspendedRunDB(':memory:');
    const before = model();
    const first = createInitiativeService({ runAgent: before.runAgent, suspendedRuns: db.scoped('serafort') });

    const suspended = await first.submit(initiative('init-restart'), () => {});
    expect(suspended.status).toBe(SUSPENDED);
    expect(before.asked).toEqual([]);
    expect(db.scoped('serafort').load().map((r) => r.id)).toEqual(['init-restart']);

    // "Restart": a new service, which knows nothing until it restores
    const after = model();
    const second = createInitiativeService({ runAgent: after.runAgent, suspendedRuns: db.scoped('serafort') });
    expect(second.has('init-restart')).toBe(false);
    expect(second.restore()).toBe(1);
    expect(second.has('init-restart')).toBe(true);

    const done = await second.decide('init-restart', { decision: 'APPROVED', decidedBy: 'Co-CEO' }, () => {});
    expect(done.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(after.asked).toContain('SoftwareEngineerAgent');
    // Finished runs do not come back
    expect(db.scoped('serafort').load()).toEqual([]);
    expect(second.has('init-restart')).toBe(false);
  });

  it('is removed from disk when the Co-CEO rejects it', async () => {
    const db = new SuspendedRunDB(':memory:');
    const service = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') });
    await service.submit(initiative('init-reject'), () => {});
    expect(db.scoped('serafort').load()).toHaveLength(1);

    const rejected = await service.decide('init-reject', { decision: 'REJECTED', justification: 'no' }, () => {});
    expect(rejected.status).toBe('REJECTED');
    expect(db.scoped('serafort').load()).toEqual([]);
  });

  it('is forgotten once it has waited longer than the limit, on disk as well', async () => {
    const db = new SuspendedRunDB(':memory:');
    const first = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') });
    await first.submit(initiative('init-old'), () => {});

    await new Promise((r) => setTimeout(r, 15));
    const second = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort'), suspendedTtlMs: 5 });
    expect(second.restore()).toBe(0);
    expect(db.scoped('serafort').load()).toEqual([]);
  });

  it('waits a day by default', async () => {
    const db = new SuspendedRunDB(':memory:');
    const service = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') });
    await service.submit(initiative('init-day'), () => {});
    const [{ store }] = db.scoped('serafort').load();
    // Waited 23 hours: still there for a new service to take back
    db.scoped('serafort').save('init-day', { ...store, createdAt: Date.now() - 23 * 60 * 60 * 1000 });
    expect(createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') }).restore()).toBe(1);
    // Waited 25 hours: gone
    db.scoped('serafort').save('init-day', { ...store, createdAt: Date.now() - 25 * 60 * 60 * 1000 });
    expect(createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') }).restore()).toBe(0);
  });

  it('still suspends, and says so, when the copy on disk cannot be written', async () => {
    const broken: SuspendedRuns = {
      load: () => [],
      save: () => {
        throw new Error('disk full');
      },
      remove: () => {},
    };
    const events: ServerEvent[] = [];
    const service = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: broken });

    const report = await service.submit(initiative('init-nodisk'), (e) => events.push(e));
    expect(report.status).toBe(SUSPENDED);
    expect(service.has('init-nodisk')).toBe(true);
    expect(events.find((e) => e.type === 'log' && e.level === 'warn' && /disk full/.test(e.message))).toBeDefined();
  });

  it('does not restore what another service already holds', async () => {
    const db = new SuspendedRunDB(':memory:');
    const service = createInitiativeService({ runAgent: model().runAgent, suspendedRuns: db.scoped('serafort') });
    await service.submit(initiative('init-held'), () => {});
    expect(service.restore()).toBe(0);
    expect(service.has('init-held')).toBe(true);
  });
});

describe('a profile manager after a restart', () => {
  const managerOver = (db: SuspendedRunDB) =>
    new ProfileManager({
      roots: [{ dir: BUILTIN_PROFILES_DIR, builtin: true }],
      only: ['serafort'],
      runAgent: model().runAgent,
      refreshMs: 0,
      suspendedRuns: db,
    });

  it('finds the run by id before its profile has been loaded, and lets the Co-CEO decide it', async () => {
    const db = new SuspendedRunDB(':memory:');
    const before = managerOver(db);
    const suspended = await before.get('serafort').service.submit(initiative('init-mgr', { title: 'Charter', description: 'A server-run initiative that runs through the real pipeline' }), () => {});
    expect(suspended.status).toBe(SUSPENDED);

    const after = managerOver(db);
    const holder = after.holding('init-mgr');
    expect(holder).toBeDefined();
    const decided = await holder!.service.decide('init-mgr', { decision: 'REJECTED', justification: 'not now' }, () => {});
    expect(decided.status).toBe('REJECTED');
    expect(after.holding('init-mgr')).toBeUndefined();
  });

  it('says nothing is held for an id that was never suspended', () => {
    expect(managerOver(new SuspendedRunDB(':memory:')).holding('never-seen')).toBeUndefined();
  });
});
