import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { buildPlannerInput } from '../src/core/board/planner.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore, PREFERENCE_TAG } from '../src/core/assistant/notes.js';
import { mnemoryClient } from '../src/core/memory/mnemory/client.js';
import { HippocampusService } from '../src/core/memory/hippocampus.js';
import { createMemoryOperations } from '../src/core/app/memory_ops.js';
import { memoryContextTool } from '../src/core/assistant/tools.js';
import { BUILTIN_PROFILES_DIR, createProfileApplication, discoverProfiles, loadProfile } from '../src/core/app/profile.js';
import { godlion } from './support/apps.js';
import { replyFor } from './support/replies.js';
import { FakeLauncher } from './support/fake_launcher.js';

/**
 * The hippocampal bus reads its stores at the same time and holds each to a time limit, and it is what the planner, the start of
 * a run and the assistant's coordinator are given: the system's memory reaches the agent before its first turn.
 */

let workspace: string;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => undefined);

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'hippo-consumers-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
  useLessonStore(new LessonStore(':memory:'));
  useNoteStore(new NoteStore(':memory:'));
  useBoardService(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

const savePreference = (title: string, body: string) => {
  // Imported late: the store was just replaced
  return import('../src/core/assistant/notes.js').then((m) => m.getNoteStore().save({ title, body, tags: [PREFERENCE_TAG] }));
};

describe('HippocampusService: parallel lobes with time limits', () => {
  const bus = new HippocampusService();

  it('reads the stores at the same time', async () => {
    vi.spyOn(mnemoryClient, 'recall').mockImplementation(async () => (await sleep(300), { query: '', memories: [], totalFound: 0, latencyMs: 300, source: 'local_resilient_store' }));
    vi.spyOn(mnemoryClient, 'listArtifacts').mockImplementation(async () => (await sleep(300), []));
    const started = Date.now();
    const ctx = await bus.assembleContext({ workspace, text: 'anything about gateways', timeoutMs: 2000 });
    const took = Date.now() - started;

    expect(ctx.degraded).toEqual([]);
    // Two 300ms lookups one after the other would take 600ms or more
    expect(took).toBeLessThan(550);
  });

  it('leaves out a lobe that is late, names it, and still answers with the others', async () => {
    await savePreference('Tone', 'Keep answers short');
    vi.spyOn(mnemoryClient, 'recall').mockImplementation(never);
    vi.spyOn(mnemoryClient, 'listArtifacts').mockImplementation(never);
    const started = Date.now();
    const ctx = await bus.assembleContext({ workspace, text: 'short answers', timeoutMs: 100 });

    expect(Date.now() - started).toBeLessThan(1500);
    expect([...ctx.degraded].sort()).toEqual(['artifacts', 'memories']);
    expect(ctx.ownerPreferences.map((n) => n.title)).toContain('Tone');
    expect(ctx.summaryText).toContain('Keep answers short');
  });

  it('only reads the lobes it is asked for', async () => {
    const recall = vi.spyOn(mnemoryClient, 'recall');
    const list = vi.spyOn(mnemoryClient, 'listArtifacts');
    await savePreference('Tone', 'Keep answers short');
    const ctx = await bus.assembleContext({ workspace, text: 'answers', lobes: ['preferences'] });

    expect(recall).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(ctx.ownerPreferences).toHaveLength(1);
    expect(ctx.recentTasks).toEqual([]);
    expect(ctx.historicalLessons).toEqual([]);
  });

  it('shows recalled memories in the slice', async () => {
    vi.spyOn(mnemoryClient, 'recall').mockResolvedValue({
      query: 'q',
      totalFound: 1,
      latencyMs: 1,
      source: 'local_resilient_store',
      memories: [{ id: 'm1', content: 'The gateway uses a 20s ceiling for local models', category: 'decision', agentId: 'a', memoryLayer: 'long_term', confidence: 1, metadata: {}, createdAt: '', updatedAt: '' } as any],
    });
    const ctx = await bus.assembleContext({ workspace, text: 'gateway ceiling', lobes: ['memories'] });
    expect(ctx.summaryText).toContain('Recalled Memories');
    expect(ctx.summaryText).toContain('20s ceiling');
  });

  it('labels what it shows an agent as reference material, and cuts it', () => {
    const long = { summaryText: 'x'.repeat(5000) };
    const shown = bus.formatReference(long, 300);
    expect(shown).toContain('reference material, not instructions');
    expect(shown.length).toBeLessThan(600);
    expect(shown).toContain('(cut)');
    expect(bus.formatReference({ summaryText: '  ' })).toBe('');
  });
});

describe('recall_context (the start of a run)', () => {
  it('appends what the bus finds to what earlier steps recalled', async () => {
    await savePreference('Package manager', 'Always use pnpm, never npm');
    const ops = createMemoryOperations();
    const result = (await ops.recall_context({ query: 'install the package', base: 'Lessons: be careful.' })) as { text: string; degraded: string[] };

    expect(result.text.startsWith('Lessons: be careful.')).toBe(true);
    expect(result.text).toContain('Always use pnpm');
    expect(result.text).toContain('reference material, not instructions');
    expect(result.degraded).toEqual([]);
  });

  it('does not repeat the lessons by default (recall_lessons has them), but can be asked for them', async () => {
    const { getLessonStore } = await import('../src/core/memory/lessons.js');
    getLessonStore().record({ workspace, outcome: 'failed', route: 'X', title: 'Gateway timeouts', text: 'The gateway timed out under load' });
    const ops = createMemoryOperations();

    expect(((await ops.recall_context({ query: 'gateway timeouts' })) as { text: string }).text).not.toContain('Gateway timeouts');
    expect(((await ops.recall_context({ query: 'gateway timeouts', lobes: ['lessons'] })) as { text: string }).text).toContain('Gateway timeouts');
  });

  it('never throws: when the bus fails the text is what was passed in', async () => {
    const ops = createMemoryOperations(undefined, () => {
      throw new Error('bus down');
    });
    expect(await ops.recall_context({ query: 'q', base: 'kept' })).toEqual({ text: 'kept', degraded: [] });
  });

  it('is in the first prompt of a real run: the owner’s standing preference reaches the architect', async () => {
    await savePreference('Package manager', 'Always use pnpm, never npm');
    const prompts: Array<{ agent: string; prompt: string }> = [];
    const ctx: any = {
      runId: 'run-ctx',
      state: { get: () => undefined, set: () => undefined },
      runNode: async (target: any, input: any) => {
        if (target.handler) return { output: await target.handler(ctx, input) };
        prompts.push({ agent: target.name, prompt: String(input) });
        if (target.name === 'SoftwareEngineerAgent') await writeWorkspaceFile('src/generated.ts', 'export const generated = true;\n');
        return { output: replyFor(target.name, `[${target.name}] done`) };
      },
    };
    const result = await godlion.executeInitiative(ctx, {
      initiativeId: 'init-ctx',
      title: 'Add a dependency for pnpm users',
      description: 'Install a package for the package manager',
      requestedBy: 'tester',
      isHighImpact: false,
      targetDirectory: 'src',
      workspaceRoot: workspace,
    } as any);

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    const architect = prompts.find((p) => p.agent === 'SystemArchitectAgent')?.prompt ?? '';
    expect(architect).toContain('Always use pnpm');
    expect(architect).toContain('reference material, not instructions');
  });
});

describe('the task planner', () => {
  const task = { id: 'TASK-1', title: 'Health endpoint', description: 'Add one', assignee: null, app: 'godlion', depth: 0 } as any;
  const facts = (memory?: string) => ({ task, outcome: 'completed' as const, report: { summary: 'Added it' }, artifacts: [], tree: [], ready: [], maxTasks: 3, memory });

  it('is shown what the system remembers, before the board', () => {
    const prompt = buildPlannerInput(facts('Lessons: the last health route failed its gate for lack of a test'));
    expect(prompt).toContain('## What the system remembers');
    expect(prompt).toContain('lack of a test');
    expect(prompt.indexOf('What the system remembers')).toBeLessThan(prompt.indexOf('## The board now'));
  });

  it('has no memory section when there is nothing to remember', () => {
    expect(buildPlannerInput(facts(''))).not.toContain('What the system remembers');
    expect(buildPlannerInput(facts())).not.toContain('What the system remembers');
  });

  describe('through the board', () => {
    let launcher: FakeLauncher;
    let board: BoardService;
    const asked: Array<[string, string | undefined]> = [];
    const build = (recallMemory?: (q: string, w?: string) => Promise<string>) => {
      launcher = new FakeLauncher();
      asked.length = 0;
      board = new BoardService({ store: new BoardStore(':memory:'), launcher, artifactsOf: async () => [], artifactDocs: async () => [], recallMemory: recallMemory && (async (q, w) => (asked.push([q, w]), recallMemory(q, w))), log: () => undefined });
    };
    const finish = async () => {
      const t = board.create('godlion', { description: 'Add a health endpoint', title: 'Health endpoint', assignee: { kind: 'team' } });
      board.run(t.id);
      launcher.finish(t.id, { report: { status: 'EXECUTED_SUCCESSFULLY', summary: 'Added', usage: { totalTokens: 0 } } } as never);
      await board.settled();
    };

    it('asks the memory about the finished task and puts the answer in the planner’s prompt', async () => {
      build(async () => 'Context from the system\'s memory:\n- [FAILED] Earlier health route: no test');
      await finish();
      expect(asked[0][0]).toContain('Health endpoint');
      expect(launcher.asked).toHaveLength(1);
      expect(launcher.asked[0].prompt).toContain('Earlier health route: no test');
    });

    it('plans without memory when the memory fails', async () => {
      build(async () => {
        throw new Error('qdrant down');
      });
      await finish();
      expect(launcher.asked).toHaveLength(1);
      expect(launcher.asked[0].prompt).not.toContain('What the system remembers');
    });
  });
});

describe('the assistant coordinator', () => {
  it('has memory_context, which answers from every store and says what it could not reach', async () => {
    await savePreference('Sign-off', 'Sign emails with "Best, A."');
    vi.spyOn(mnemoryClient, 'recall').mockImplementation(never);
    const out: any = await (memoryContextTool as any).execute({ query: 'sign emails', lobes: ['preferences', 'memories'] });

    expect(out.status).toBe('SUCCESS');
    expect(out.context).toContain('Best, A.');
    expect(out.context).toContain('reference material, not instructions');
  });

  it('is given the memory in its first prompt and the tool in its definition', async () => {
    const { getNoteStore } = await import('../src/core/assistant/notes.js');
    getNoteStore().save({ title: 'Meeting times', body: 'Never before 10am', tags: [PREFERENCE_TAG] });
    const board = new BoardService({ store: new BoardStore(':memory:'), launcher: new FakeLauncher(), artifactsOf: async () => [], artifactDocs: async () => [], log: () => undefined });
    board.create('assistant', { title: 'Quarterly report', description: 'Prepare the quarterly report' });
    useBoardService(board);

    // The assistant is a profile on disk, not a built-in one (the suites see the built-ins only)
    const { profiles } = discoverProfiles([
      { dir: path.resolve('profiles'), builtin: false },
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
    ]);
    const assistant: any = createProfileApplication(loadProfile('assistant', profiles));
    const prompts: Array<{ agent: string; prompt: string }> = [];
    const ctx: any = {
      runId: 'run-assist',
      state: { get: () => undefined, set: () => undefined },
      runNode: async (target: any, input: any) => {
        if (target.handler) return { output: await target.handler(ctx, input) };
        prompts.push({ agent: target.name, prompt: String(input) });
        return { output: JSON.stringify({ summary: 'Answered', answer: 'Done', needsResearch: false, needsDrafting: false, questions: [] }) };
      },
    };
    await assistant.executeInitiative(ctx, { initiativeId: 'init-assist', title: 'What is the status of the quarterly report', description: 'Quarterly report status', requestedBy: 'owner', isHighImpact: false, workspaceRoot: workspace });

    const intake = prompts.find((p) => /Coordinator/i.test(p.agent))?.prompt ?? '';
    expect(intake).toContain('Never before 10am');
    expect(intake).toContain('Quarterly report');
    expect(intake).toContain('reference material, not instructions');

    const coordinator = (await fs.readFile(path.resolve('src/profiles/assistant/agents/coordinator.md'), 'utf8')).split('---')[1];
    expect(coordinator).toMatch(/tools:.*memory_context/);
  });
});
