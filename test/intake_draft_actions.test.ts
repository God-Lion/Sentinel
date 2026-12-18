import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import {
  ChannelGateway,
  WebAdapter,
  parseDraftAction,
  type IntentClassifier,
} from '../src/core/channels/index.js';
import { useA2ARuntime } from '../src/core/a2a/state.js';
import { BUILTIN_PROFILES_DIR, REPO_ROOT } from '../src/core/app/profile.js';
import { loadRegistry, SemanticRouter, LexicalScorer } from '../src/core/a2a/index.js';
import { FakeLauncher } from './support/fake_launcher.js';

describe('Intake Draft UX: preview, re-target profile, rename, and merge', () => {
  let boardStore: BoardStore;
  let chatStore: ChatStore;
  let board: BoardService;
  let launcher: FakeLauncher;

  beforeEach(() => {
    boardStore = new BoardStore(':memory:');
    chatStore = new ChatStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    useChatStore(chatStore);

    const repoProfiles = join(REPO_ROOT, 'profiles');
    const { registry } = loadRegistry({
      file: join(repoProfiles, 'registry.yaml'),
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: repoProfiles, builtin: false },
      ],
    });
    const router = new SemanticRouter(() => registry, new LexicalScorer());
    useA2ARuntime({ registry: () => registry, router, contextFor: () => ({ trace_id: 'trace-draft-ux' }) } as any);
  });

  afterEach(() => {
    useA2ARuntime(undefined);
    useChatStore(undefined);
    useBoardService(undefined);
    boardStore.close();
    chatStore.close();
  });

  it('parses preview, retarget, rename, and merge commands', () => {
    const profiles = ['godlion', 'serafort', 'software-engineering'];
    expect(parseDraftAction('preview', profiles)).toEqual({ kind: 'preview' });
    expect(parseDraftAction('show the draft', profiles)).toEqual({ kind: 'preview' });
    expect(parseDraftAction('switch profile to serafort', profiles)).toEqual({ kind: 'retarget', targetProfile: 'serafort' });
    expect(parseDraftAction('use @godlion instead', profiles)).toEqual({ kind: 'retarget', targetProfile: 'godlion' });
    expect(parseDraftAction('merge that with TASK-ABC123', profiles)).toEqual({ kind: 'merge', taskId: 'TASK-ABC123' });
    expect(parseDraftAction('rename draft to Harden JWT refresh flow', profiles)).toEqual({ kind: 'rename', title: 'Harden JWT refresh flow' });
    expect(parseDraftAction('also check src/core/auth.ts', profiles)).toBeUndefined();
  });

  it('supports preview, profile re-target, rename, and merging into an existing board task without duplicating rows', async () => {
    const existing = board.create('godlion', {
      title: 'Auth middleware hardening',
      description: 'Audit JWT validation in src/core/channels/auth.ts',
      targetDirectory: 'src',
      highImpact: false,
      referenceArtifactIds: ['art-existing-1'],
    });

    const classifier: IntentClassifier = {
      classify: async () => ({ intent: 'initiative', domain: 'engineering' }),
    };
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'assistant',
      intentClassifier: classifier,
      log: () => {},
    });
    await gateway.start();

    // 1. Vague request -> creates pending draft, zero new board tasks
    await web.dispatch('fix the auth bug', 'owner', { threadId: 't-draft-ux' });
    expect(boardStore.list()).toHaveLength(1);
    expect(chatStore.getIntakeDraft('web:t-draft-ux')).toBeDefined();

    // 2. Preview -> shows current draft details, zero new board tasks
    const preview = await web.dispatch('preview', 'owner', { threadId: 't-draft-ux' });
    expect(preview.text).toContain('Pending draft preview');
    expect(preview.text).toContain('fix the auth bug');
    expect(boardStore.list()).toHaveLength(1);

    // 3. Re-target profile -> switches to serafort, updates highImpact, zero new board tasks
    const retarget = await web.dispatch('switch profile to serafort', 'owner', { threadId: 't-draft-ux' });
    expect(retarget.text).toContain('serafort');
    const storedAfterRetarget = JSON.parse(chatStore.getIntakeDraft('web:t-draft-ux')!.payload);
    expect(storedAfterRetarget.targetProfile).toBe('serafort');
    expect(boardStore.list()).toHaveLength(1);

    // 4. Rename -> updates draft title
    const renamed = await web.dispatch('rename draft to Tighten JWT expiry check', 'owner', { threadId: 't-draft-ux' });
    expect(renamed.text).toContain('Tighten JWT expiry check');
    const storedAfterRename = JSON.parse(chatStore.getIntakeDraft('web:t-draft-ux')!.payload);
    expect(storedAfterRename.title).toBe('Tighten JWT expiry check');

    // 5. Merge into existing board task -> updates existing task, clears draft, still 1 total task on board
    const merged = await web.dispatch(`merge that with ${existing.id}`, 'owner', { threadId: 't-draft-ux' });
    expect(merged.text).toContain(`Merged draft`);
    expect(merged.text).toContain(existing.id);
    expect(merged.text).toContain('No duplicate board task was created');
    expect(boardStore.list()).toHaveLength(1);
    expect(chatStore.getIntakeDraft('web:t-draft-ux')).toBeUndefined();

    const updatedTask = board.get(existing.id);
    expect(updatedTask.description).toContain('Tighten JWT expiry check');
    expect(updatedTask.highImpact).toBe(true);
    expect(updatedTask.referenceArtifactIds).toContain('art-existing-1');

    await gateway.stop();
  });
});
