import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PresenceBus, type Happening } from '../src/core/presence/bus.js';
import { SituationModel } from '../src/core/presence/situation.js';
import {
  CodebaseWatcher,
  computeDelta,
  formatCodebaseDelta,
  isCodebasePath,
  resetCodebaseDeltas,
  subsystemOf,
  type CodebaseStore,
  type GitRunner,
} from '../src/core/presence/codebase_watch.js';
import { presenceSettings } from '../src/core/presence/runtime.js';
import { assembleIntakeContext } from '../src/core/channels/intake_context.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

async function commitFiles(repo: string, files: Record<string, string>, message: string, force = false): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await fs.writeFile(path.join(repo, name), content);
  }
  await git(repo, 'add', ...(force ? ['-f'] : []), '-A');
  await git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

const memoryStore = (): CodebaseStore & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    put: (ns, key, value) => void data.set(`${ns}/${key}`, JSON.parse(JSON.stringify(value))),
    get: <T>(ns: string, key: string) => data.get(`${ns}/${key}`) as T | undefined,
  };
};

describe('passive codebase update awareness', () => {
  let repo: string;
  beforeEach(async () => {
    resetCodebaseDeltas();
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'codebase-watch-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 't');
    await commitFiles(repo, { 'README.md': 'one\n' }, 'init');
  });
  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('knows which paths are worth telling and where they belong', () => {
    for (const p of ['src/core/a.ts', 'README.md', '.env.example', 'profiles/registry.yaml']) expect(isCodebasePath(p), p).toBe(true);
    for (const p of ['node_modules/x/index.js', 'dist/a.js', 'db/board.db', '.env', '.env.mnemory', 'keys/server.pem', 'logs/a.log', 'graphify-out/graph.json', '.git/HEAD', 'assistant.mcp.json']) {
      expect(isCodebasePath(p), p).toBe(false);
    }
    expect(subsystemOf('src/core/channels/intake.ts')).toBe('src/core/channels');
    expect(subsystemOf('src/profiles/godlion/workflows/x.yaml')).toBe('profiles/godlion');
    expect(subsystemOf('test/a.test.ts')).toBe('test');
    expect(subsystemOf('package.json')).toBe('.');
  });

  it('builds one bounded digest from a git range and leaves node_modules, dist, db and .env out', async () => {
    const base = await git(repo, 'rev-parse', 'HEAD');
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/core/channels/f${i}.ts`, `${i}\n`]));
    const head = await commitFiles(
      repo,
      { ...many, 'node_modules/dep/index.js': 'x\n', 'dist/out.js': 'x\n', 'db/board.db': 'x\n', '.env': 'SECRET=1\n', 'test/a.test.ts': 'x\n' },
      'big change',
      true
    );
    const delta = await computeDelta(repo, base, head);
    expect(delta).toMatchObject({ branch: 'main', commits: 1, files: 31, added: 31, deleted: 0 });
    expect(delta!.changedFiles.length).toBeLessThanOrEqual(8);
    expect(delta!.changedFiles.join()).not.toMatch(/node_modules|dist|db\/|\.env/);
    expect(delta!.subsystems).toEqual(['src/core/channels', 'test']);
    expect(formatCodebaseDelta(delta!).length).toBeLessThanOrEqual(360);
    // A change that is only noise is no news
    const noise = await commitFiles(repo, { 'dist/more.js': 'y\n' }, 'noise', true);
    expect(await computeDelta(repo, head, noise)).toBeUndefined();
  });

  it('turns several commits into one digest, announced once, and never touches the board', async () => {
    const bus = new PresenceBus();
    const seen: Happening[] = [];
    bus.subscribe((e) => void seen.push(e));
    const store = memoryStore();
    const watcher = new CodebaseWatcher({ bus, roots: () => [repo], store, debounceMs: 25, cooldownMs: 0, log: () => undefined });
    expect(await watcher.start()).toBe(1);
    const base = await git(repo, 'rev-parse', 'HEAD');

    await commitFiles(repo, { 'src/a.ts': '1\n' }, 'one');
    await commitFiles(repo, { 'src/b.ts': '2\n' }, 'two');
    await commitFiles(repo, { 'node_modules/x.js': '3\n', 'src/c.ts': '3\n' }, 'three', true);
    await watcher.poll(path.resolve(repo));
    await watcher.poll(path.resolve(repo));
    await vi.waitFor(() => expect(seen.filter((e) => e.kind === 'codebase.updated')).toHaveLength(1), { timeout: 3000 });

    const event = seen.find((e) => e.kind === 'codebase.updated') as Extract<Happening, { kind: 'codebase.updated' }>;
    expect(event).toMatchObject({ branch: 'main', baseSha: base, commits: 3, files: 3 });
    expect(event.subsystems).toEqual(['src']);
    expect(store.data.get(`codebase/seen:${path.resolve(repo)}`)).toBe(event.headSha);
    watcher.stop();
  });

  it('holds changes back during the cooldown and tells them together', async () => {
    vi.useFakeTimers();
    const heads = ['aaa1111', 'bbb2222', 'ccc3333'];
    let current = 0;
    const fake: GitRunner = async (_root, args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return heads[current];
      if (args[0] === 'rev-parse') return 'main';
      if (args[0] === 'diff') return ['M', `src/f${current}.ts`].join('\0') + '\0';
      return '1';
    };
    const bus = new PresenceBus();
    const events: Happening[] = [];
    bus.subscribe((e) => void events.push(e));
    const watcher = new CodebaseWatcher({ bus, roots: () => ['/repo'], git: fake, debounceMs: 1000, cooldownMs: 60_000, log: () => undefined });
    await watcher.start();
    const root = watcher.watching[0];

    current = 1;
    await watcher.poll(root);
    await vi.advanceTimersByTimeAsync(1100);
    expect(events.filter((e) => e.kind === 'codebase.updated')).toHaveLength(1);

    current = 2;
    await watcher.poll(root);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events.filter((e) => e.kind === 'codebase.updated')).toHaveLength(1); // still cooling down
    await vi.advanceTimersByTimeAsync(60_000);
    const all = events.filter((e) => e.kind === 'codebase.updated') as Array<Extract<Happening, { kind: 'codebase.updated' }>>;
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ baseSha: 'bbb2222', headSha: 'ccc3333' });
    watcher.stop();
  });

  it('tells a pull made while the server was down at the next start', async () => {
    const store = memoryStore();
    const first = new CodebaseWatcher({ bus: new PresenceBus(), roots: () => [repo], store, log: () => undefined });
    await first.start();
    first.stop();

    await commitFiles(repo, { 'src/pulled.ts': 'x\n' }, 'pulled while stopped');
    const bus = new PresenceBus();
    const seen: Happening[] = [];
    bus.subscribe((e) => void seen.push(e));
    const second = new CodebaseWatcher({ bus, roots: () => [repo], store, debounceMs: 10, cooldownMs: 0, log: () => undefined });
    await second.start();
    await vi.waitFor(() => expect(seen.some((e) => e.kind === 'codebase.updated')).toBe(true), { timeout: 3000 });
    second.stop();
  });

  it('shows up in the chat picture and the intake packet after an update, with no board task', async () => {
    const bus = new PresenceBus();
    const situation = new SituationModel({ bus }).start();
    const watcher = new CodebaseWatcher({ bus, roots: () => [repo], debounceMs: 0, cooldownMs: 0, log: () => undefined });
    await watcher.start();
    await commitFiles(repo, { 'src/core/channels/intake.ts': 'x\n', 'src/core/channels/gate.ts': 'y\n' }, 'push');
    const delta = await watcher.flush(path.resolve(repo));
    expect(delta).toBeDefined();
    watcher.stop();

    expect(situation.lines('brief').join('\n')).toMatch(/was updated on main.*2 file\(s\).*src\/core\/channels/);

    const board = new BoardService({ store: new BoardStore(':memory:'), launcher: new FakeLauncher(), artifactsOf: async () => [], log: () => undefined });
    const packet = await assembleIntakeContext({ queryText: 'did you see what I just pushed?', workspaceRoot: repo, board, timeoutMs: 100 });
    expect(packet.codebaseChanges).toContain('2 file(s)');
    expect(packet.summary).toContain('Recent codebase changes');
    expect(packet.summary).toContain('src/core/channels');
    expect(board.snapshot().tasks).toHaveLength(0);
  });

  it('is on by default, configurable, and can be turned off', () => {
    expect(presenceSettings({}).codebaseWatch).toBe(true);
    expect(presenceSettings({ PIPELINE_CODEBASE_WATCH: '0' }).codebaseWatch).toBe(false);
    expect(presenceSettings({ PIPELINE_CODEBASE_WATCH_ROOTS: '/a, /b' }).codebaseRoots).toEqual(['/a', '/b']);
    expect(presenceSettings({ PIPELINE_CODEBASE_WATCH_COOLDOWN_MS: '5000' }).codebaseCooldownMs).toBe(5000);
  });

  it('does not watch a folder that is not a git checkout', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'codebase-plain-'));
    const watcher = new CodebaseWatcher({ bus: new PresenceBus(), roots: () => [plain], log: () => undefined });
    expect(await watcher.start()).toBe(0);
    await fs.rm(plain, { recursive: true, force: true });
  });
});
