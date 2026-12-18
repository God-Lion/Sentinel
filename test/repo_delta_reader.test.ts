import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import { setWorkspaceRoot } from '../src/core/runtime/tools.js';
import { isStateLookup } from '../src/core/channels/data_first.js';
import {
  ChannelGateway,
  WebAdapter,
  isCodebaseContinuation,
  isCodebaseUpdateQuery,
  isMemorySynthesisQuery,
  readCodebaseUpdateBrief,
} from '../src/core/channels/index.js';
import { isBacklogReadQuery, isCommitCompareOrExplainQuery } from '../src/core/channels/repo_delta_reader.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

describe('Grounded Repo Delta Reader & Read-First Memory Synthesis', () => {
  let repo: string;
  let boardStore: BoardStore;
  let chatStore: ChatStore;
  let board: BoardService;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-delta-reader-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 't');
    await fs.writeFile(path.join(repo, 'README.md'), 'init\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'feat: add grounded changelog reader');
    setWorkspaceRoot(repo);

    boardStore = new BoardStore(':memory:');
    chatStore = new ChatStore(':memory:');
    board = new BoardService({ store: boardStore, launcher: new FakeLauncher(), artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    useChatStore(chatStore);
  });

  afterEach(async () => {
    useChatStore(undefined);
    useBoardService(undefined);
    boardStore.close();
    chatStore.close();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('distinguishes codebase update queries from board-vitals status lookups', () => {
    for (const q of [
      'what updates have been in your code?',
      'what was about your last update?',
      'I mean wha do you have an update from your codebase?',
      'what changed in the repo recently?',
      "Could you tell me what's the new update you received?",
      "No, you've been receiving an update. Could you tell me what was about?",
    ]) {
      expect(isCodebaseUpdateQuery(q), q).toBe(true);
      expect(isStateLookup(q, ['overview', 'recent']), q).toBe(false);
    }
    expect(isCodebaseContinuation('On your codebase.', 'Which area did you want an update on?')).toBe(true);
    expect(isCommitCompareOrExplainQuery('What was?', '**Recent Codebase Updates (`main`)**\n- `5e69b50` (2026-12-18): feat: repo delta')).toBe(true);
    expect(isBacklogReadQuery("So Watson's in the backlog?")).toBe(true);
    expect(isBacklogReadQuery("What's in the backlog?")).toBe(true);
    expect(isBacklogReadQuery('run the backlog')).toBe(false);
    for (const mq of [
      'Analyze my history and memory and bring daily-help ideas',
      'What is in your memory?',
      "What could you recommend me, Buzz, on your history? Buzz, on your what's in your memory?",
    ]) {
      expect(isMemorySynthesisQuery(mq), mq).toBe(true);
    }
  });

  it('answers codebase update queries with real git SHAs and files instead of board counts or boilerplate', async () => {
    const headSha = (await git(repo, 'rev-parse', '--short', 'HEAD')).trim();
    const brief = await readCodebaseUpdateBrief({ root: repo });
    expect(brief.branch).toBe('main');
    expect(brief.commits[0]?.sha).toBe(headSha);
    expect(brief.text).toContain(headSha);
    expect(brief.text).toContain('feat: add grounded changelog reader');
    expect(brief.text).toContain('README.md');

    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher: new FakeLauncher(), defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    const reply = await web.dispatch('I mean wha do you have an update from your codebase?', 'owner', { threadId: 't-changelog' });
    expect(reply.text).toContain(headSha);
    expect(reply.text).toContain('feat: add grounded changelog reader');
    expect(reply.text).not.toMatch(/modular domains/i);
    expect(boardStore.list()).toHaveLength(0);

    await gateway.stop();
  });

  it('answers short continuation "On your codebase." against prior assistant question with real git log', async () => {
    const headSha = (await git(repo, 'rev-parse', '--short', 'HEAD')).trim();
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher: new FakeLauncher(), defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    web.seedSession('t-cont', [
      { role: 'user', content: 'do you have an update recently?' },
      { role: 'assistant', content: 'Which area would you like an update on?' },
    ]);

    const reply = await web.dispatch('On your codebase.', 'owner', { threadId: 't-cont' });
    expect(reply.text).toContain(headSha);
    expect(boardStore.list()).toHaveLength(0);

    await gateway.stop();
  });

  it('runs read-first memory/history synthesis inline without spawning duplicate godlion board tasks', async () => {
    const existing = board.create('godlion', {
      title: 'Inspect src/core/channels routing',
      description: 'Review chat routing',
      status: 'backlog',
    });

    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher: new FakeLauncher(), defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    const reply = await web.dispatch('Analyze my history and memory and bring daily-help ideas', 'owner', { threadId: 't-synth' });
    expect(reply.text).toContain('Grounded Memory & History Synthesis');
    expect(reply.text).toContain(existing.id);
    expect(reply.text).toContain('No board task was created yet');
    expect(boardStore.list()).toHaveLength(1);

    await gateway.stop();
  });
});
