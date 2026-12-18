import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import { PreferenceStore, usePreferenceStore } from '../src/core/preferences/store.js';
import { setWorkspaceRoot } from '../src/core/runtime/tools.js';
import {
  ChannelGateway,
  WebAdapter,
  clearThreadTasks,
  isAuthorshipQuery,
  isTaskOutcomeQuery,
  parseReplyFooterCommand,
} from '../src/core/channels/index.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

describe('Grounded Task Outcomes, Repo Authorship, and Real Reply Footer Preferences', () => {
  let repo: string;
  let boardStore: BoardStore;
  let chatStore: ChatStore;
  let prefStore: PreferenceStore;
  let board: BoardService;
  let launcher: FakeLauncher;

  beforeEach(async () => {
    clearThreadTasks();
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'grounded-answers-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 'owner@godlion.local');
    await git(repo, 'config', 'user.name', 'God-Lion Owner');
    await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'agent_pipline', author: 'God-Lion Owner' }));
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init repo');
    setWorkspaceRoot(repo);

    boardStore = new BoardStore(':memory:');
    chatStore = new ChatStore(':memory:');
    prefStore = new PreferenceStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    useChatStore(chatStore);
    usePreferenceStore(prefStore);
  });

  afterEach(async () => {
    clearThreadTasks();
    usePreferenceStore(undefined);
    useChatStore(undefined);
    useBoardService(undefined);
    prefStore.close();
    boardStore.close();
    chatStore.close();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('recognizes task-outcome, authorship, and reply-footer queries', () => {
    expect(isTaskOutcomeQuery('summarize what the last task was about')).toBe(true);
    expect(isTaskOutcomeQuery('No, read me the details.')).toBe(true);
    expect(isTaskOutcomeQuery("Yes, that's what I want. So tell me what was about")).toBe(true);
    expect(isAuthorshipQuery('who built you and who is on the git tree?')).toBe(true);
    expect(parseReplyFooterCommand('end every reply with [Self-training check]')).toEqual({
      kind: 'set',
      footer: '[Self-training check]',
    });
    expect(parseReplyFooterCommand('clear reply footer')).toEqual({ kind: 'clear' });
  });

  it('reports "still running" while active and actual summary/artifacts after completion', async () => {
    const task = board.create('godlion', {
      title: 'Synthesize memory roadmap',
      description: 'Read memories and propose roadmap',
      status: 'todo',
    });
    // Mark running in store (simulating an active run)
    boardStore.claim(task.id, 'test-owner', Date.now(), ['todo'], 1);

    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher, defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    const whileRunning = await web.dispatch('what was that task about?', 'owner', { threadId: 't-task-1' });
    expect(whileRunning.text).toContain(task.id);
    expect(whileRunning.text).toMatch(/still running/i);

    // Now finish the task with a real summary and mutated file
    boardStore.update(
      task.id,
      {
        status: 'done',
        finishedAt: Date.now(),
        note: 'Produced 3 concrete roadmap items from memory.',
        result: {
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          summary: 'Produced 3 concrete roadmap items from memory.',
          mutatedFiles: ['docs/roadmap.md'],
        },
        artifactIds: ['art-roadmap-1'],
      },
      Date.now()
    );

    const afterDone = await web.dispatch('No, read me the details.', 'owner', { threadId: 't-task-1' });
    expect(afterDone.text).toContain(task.id);
    expect(afterDone.text).toContain('Produced 3 concrete roadmap items from memory.');
    expect(afterDone.text).toContain('docs/roadmap.md');
    expect(afterDone.text).toContain('art-roadmap-1');

    await gateway.stop();
  });

  it('grounds authorship questions in git log and package.json instead of DeepMind boilerplate', async () => {
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher, defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    const reply = await web.dispatch('who built you and who is on the git tree?', 'owner', { threadId: 't-author' });
    expect(reply.text).toContain('God-Lion Owner');
    expect(reply.text).toContain('agent_pipline');
    expect(reply.text).not.toMatch(/deepmind/i);

    await gateway.stop();
  });

  it('persists and applies a real reply footer preference in PreferenceStore and clears it on request', async () => {
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher, defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    const setReply = await web.dispatch('end every reply with [Self-training check]', 'owner', { threadId: 't-pref' });
    expect(prefStore.all().replyFooter).toBe('[Self-training check]');
    expect(setReply.text).toContain('Saved recurring reply footer');

    // Subsequent grounded reply automatically includes the persisted footer
    const nextReply = await web.dispatch('who is on the git tree?', 'owner', { threadId: 't-pref' });
    expect(nextReply.text).toContain('God-Lion Owner');
    expect(nextReply.text).toContain('[Self-training check]');

    const clearReply = await web.dispatch('clear reply footer', 'owner', { threadId: 't-pref' });
    expect(prefStore.all().replyFooter).toBeUndefined();
    expect(clearReply.text).toMatch(/Cleared/i);

    await gateway.stop();
  });
});
