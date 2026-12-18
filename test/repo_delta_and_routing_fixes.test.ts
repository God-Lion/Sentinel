import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { setWorkspaceRoot } from '../src/core/runtime/tools.js';
import {
  ChannelGateway,
  WebAdapter,
  classifyByRules,
  guardInitiative,
  isCommitCompareOrExplainQuery,
  isGraphifyQuery,
  parseIntent,
  readCommitCompareBrief,
  readGraphifyStatsBrief,
} from '../src/core/channels/index.js';
import { isStateLookup } from '../src/core/channels/data_first.js';
import { isExplainOnlyTurn } from '../src/core/channels/patterns.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

describe('Git diff/commit-explain, Graphify grounding, and Explain-only chat routing', () => {
  let repo: string;
  let firstSha: string;
  let secondSha: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'routing-fixes-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 'owner@godlion.local');
    await git(repo, 'config', 'user.name', 'God-Lion Owner');

    await fs.writeFile(path.join(repo, 'README.md'), '# hello\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'chore: initial scaffold');
    firstSha = await git(repo, 'rev-parse', '--short', 'HEAD');

    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src', 'feature.ts'), 'export const value = 42;\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'feat: add grounded graphify reader', '-m', 'Reads graphify-out/graph.json directly.');
    secondSha = await git(repo, 'rev-parse', '--short', 'HEAD');

    setWorkspaceRoot(repo);
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('reads graphify-out/graph.json stats when present and reports honestly when missing', async () => {
    expect(isGraphifyQuery('What was about your graphify seed your graphify chart?')).toBe(true);
    expect(isStateLookup('What was about your graphify seed your graphify chart?', ['board'])).toBe(false);

    // 1. Missing graph.json
    const missing = await readGraphifyStatsBrief({ root: repo });
    expect(missing.exists).toBe(false);
    expect(missing.text).toMatch(/not generated yet/i);
    expect(missing.text).toContain('pnpm graphify:extract');

    // 2. Present graph.json built at firstSha (1 commit behind HEAD)
    await fs.mkdir(path.join(repo, 'graphify-out'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'graphify-out', 'graph.json'),
      JSON.stringify({
        built_at_commit: firstSha,
        nodes: [
          { id: 'n1', label: 'gateway.ts', community: 1 },
          { id: 'n2', label: 'repo_delta_reader.ts', community: 1 },
          { id: 'n3', label: 'grounded_answers.ts', community: 2 },
        ],
        links: [
          { source: 'n1', target: 'n2' },
          { source: 'n1', target: 'n3' },
        ],
        hyperedges: [{ id: 'h1', nodes: ['n1', 'n2', 'n3'] }],
      })
    );

    const present = await readGraphifyStatsBrief({ root: repo });
    expect(present.exists).toBe(true);
    expect(present.nodes).toBe(3);
    expect(present.edges).toBe(2);
    expect(present.communities).toBe(2);
    expect(present.commitsBehind).toBe(1);
    expect(present.text).toContain('3 nodes');
    expect(present.text).toContain('2 edges');
    expect(present.text).toContain('gateway.ts (2)');
    expect(present.text).toContain(`1 commit(s) behind ${secondSha}`);
  });

  it('runs real git show --stat and git log <base>..HEAD --stat for compare and commit-explain turns', async () => {
    expect(isCommitCompareOrExplainQuery('what was updated since the last update on your main codebase?')).toBe(true);
    expect(
      isCommitCompareOrExplainQuery(
        'Could you go deeper in your codebase and tell me what was about that? Just the call meet message, but explain through?'
      )
    ).toBe(true);
    expect(isStateLookup('what was updated since the last update on your main codebase?', ['board'])).toBe(false);

    // 1. Latest commit explain with body + diff stat
    const latest = await readCommitCompareBrief({
      text: 'Could you go deeper in your codebase and tell me what was about that? Just the call meet message, but explain through?',
      root: repo,
    });
    expect(latest.mode).toBe('commit');
    expect(latest.ref).toBe(secondSha);
    expect(latest.subject).toBe('feat: add grounded graphify reader');
    expect(latest.body).toContain('Reads graphify-out/graph.json directly.');
    expect(latest.statLines.some((l) => l.includes('src/feature.ts'))).toBe(true);

    // 2. Range diff since explicit SHA
    const range = await readCommitCompareBrief({
      text: `what changed since ${firstSha}?`,
      root: repo,
    });
    expect(range.mode).toBe('range');
    expect(range.ref).toBe(`${firstSha}..HEAD`);
    expect(range.text).toContain('feat: add grounded graphify reader');
    expect(range.text).toContain('src/feature.ts');
  });

  it('keeps "go deeper / explain through / just the commit message" turns in chat unless explicitly queued', () => {
    const explainTurn =
      'Could you go deeper in your codebase and tell me what was about that? Just the call meet message, but explain through?';
    expect(isExplainOnlyTurn(explainTurn)).toBe(true);
    expect(classifyByRules(explainTurn)).toEqual({ intent: 'chat', via: 'rules' });
    expect(guardInitiative(explainTurn, { intent: 'initiative' })).toEqual({ intent: 'chat' });
    expect(parseIntent({ channel: 'web', threadId: 't1', sender: 'owner', text: explainTurn }).action.kind).toBe('reply');

    // Explicit task-creation phrasing is NOT blocked
    const explicitQueue = 'Could you go deeper in the codebase and create a task for the routing fix?';
    expect(isExplainOnlyTurn(explicitQueue)).toBe(false);
    expect(guardInitiative(explicitQueue, { intent: 'initiative' })).toEqual({ intent: 'initiative' });
  });

  it('handles graphify and commit-explain end-to-end in ChannelGateway without creating board tasks', async () => {
    const boardStore = new BoardStore(':memory:');
    const launcher = new FakeLauncher();
    const board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher, defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    try {
      const graphReply = await web.dispatch('What was about your graphify seed your graphify chart?', 'owner', { threadId: 't-fix-1' });
      expect(graphReply.text).toMatch(/Not generated yet/i);

      const explainReply = await web.dispatch(
        'Could you go deeper in your codebase and tell me what was about that? Just the call meet message, but explain through?',
        'owner',
        { threadId: 't-fix-1' }
      );
      expect(explainReply.text).toContain('feat: add grounded graphify reader');
      expect(explainReply.text).toContain('src/feature.ts');
      expect(board.snapshot().tasks).toHaveLength(0);
    } finally {
      await gateway.stop();
      useBoardService(undefined);
      boardStore.close();
    }
  });
});
