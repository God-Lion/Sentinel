import { describe, it, expect, beforeEach, vi } from 'vitest';
import { guardInitiative } from '../src/core/channels/intent_classifier.js';
import { hasActionableWorkSignal, FOLLOWUP_IMPERATIVE_REGEX } from '../src/core/channels/patterns.js';
import { handleSlashCommand } from '../src/core/channels/commands.js';
import { getBoardService, useBoardService } from '../src/core/board/service.js';
import type { BoardService } from '../src/core/board/service.js';

describe('Follow-up Imperative Routing (PR-3)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('recognizes short follow-up imperatives as actionable work signals', () => {
    expect(hasActionableWorkSignal('do it')).toBe(true);
    expect(hasActionableWorkSignal('go ahead')).toBe(true);
    expect(hasActionableWorkSignal('run it')).toBe(true);
    expect(hasActionableWorkSignal('i say do it')).toBe(true);
    expect(hasActionableWorkSignal('confirm')).toBe(true);
    expect(hasActionableWorkSignal('get to it')).toBe(true);
    expect(hasActionableWorkSignal('start it')).toBe(true);
    expect(hasActionableWorkSignal('begin')).toBe(true);
    expect(hasActionableWorkSignal('Do it.')).toBe(true);
    expect(hasActionableWorkSignal('ok, go ahead')).toBe(true);
    expect(FOLLOWUP_IMPERATIVE_REGEX.test('do it')).toBe(true);
    expect(FOLLOWUP_IMPERATIVE_REGEX.test('go ahead')).toBe(true);
  });

  it('does not match longer sentences as follow-up imperatives', () => {
    expect(FOLLOWUP_IMPERATIVE_REGEX.test('please do it later tomorrow')).toBe(false);
    expect(FOLLOWUP_IMPERATIVE_REGEX.test('can you do it for me?')).toBe(false);
    expect(FOLLOWUP_IMPERATIVE_REGEX.test('do it now please wait')).toBe(false);
  });

  it('promotes chat → initiative for follow-up imperatives even without model result', () => {
    // No model result (undefined): follow-up imperative still becomes initiative
    expect(guardInitiative('do it', undefined)).toEqual({ intent: 'initiative' });
    expect(guardInitiative('go ahead', undefined)).toEqual({ intent: 'initiative' });
    expect(guardInitiative('run it', undefined)).toEqual({ intent: 'initiative' });
    expect(guardInitiative('i say do it', undefined)).toEqual({ intent: 'initiative' });
  });

  it('does not promote casual acknowledgments that are not follow-up imperatives', () => {
    expect(guardInitiative('ok', undefined)).toBeUndefined();
    expect(guardInitiative('sure', undefined)).toBeUndefined();
    expect(guardInitiative('thanks', undefined)).toBeUndefined();
    expect(guardInitiative('hello', undefined)).toBeUndefined();
    expect(guardInitiative('what is running?', undefined)).toBeUndefined();
  });

  it('preserves existing initiative classification when model already said initiative', () => {
    const result = guardInitiative('analyze the codebase', { intent: 'initiative' });
    expect(result?.intent).toBe('initiative');
  });

  it('strips initiative when model said initiative but no work signal', () => {
    const result = guardInitiative('thanks', { intent: 'initiative' });
    expect(result?.intent).toBe('chat');
  });
});

describe('/improve and /audit slash commands', () => {
  let board: BoardService;
  let createdTasks: any[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    createdTasks = [];

    const mockBoard = {
      snapshot: vi.fn(() => ({ tasks: [] })),
      settings: vi.fn(() => ({ autopilotEnabled: false, dailyBudgetUsd: 10 })),
      get: vi.fn(),
      create: vi.fn((app: string, input: any) => {
        const task = { id: `task-${createdTasks.length + 1}`, app, ...input };
        createdTasks.push(task);
        return task;
      }),
      cancel: vi.fn(),
      run: vi.fn(),
      decide: vi.fn(),
    } as unknown as BoardService;
    board = mockBoard;
    useBoardService(mockBoard);
  });

  it('/improve creates a high-impact improver board task', async () => {
    const reply = await handleSlashCommand('improve', { text: 'audit the pipeline' });
    expect(reply).toContain('Created Improvement Task');
    expect(reply).toContain('improver');
    expect(reply).toContain('high impact');
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0].isHighImpact).toBe(true);
    expect(createdTasks[0].assignee).toEqual({ kind: 'agent', agentId: 'improver' });
    expect(createdTasks[0].title).toBe('audit the pipeline');
  });

  it('/improve with no title uses default', async () => {
    const reply = await handleSlashCommand('improve', {});
    expect(reply).toContain('Created Improvement Task');
    expect(createdTasks[0].title).toBe('Pipeline self-improvement audit');
  });

  it('/audit creates a high-impact improver board task', async () => {
    const reply = await handleSlashCommand('audit', { text: 'review security policies' });
    expect(reply).toContain('Created Audit Task');
    expect(reply).toContain('improver');
    expect(reply).toContain('high impact');
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0].isHighImpact).toBe(true);
    expect(createdTasks[0].assignee).toEqual({ kind: 'agent', agentId: 'improver' });
    expect(createdTasks[0].title).toBe('review security policies');
  });

  it('/audit with no title uses default', async () => {
    const reply = await handleSlashCommand('audit', {});
    expect(reply).toContain('Created Audit Task');
    expect(createdTasks[0].title).toBe('Pipeline audit');
  });

  it('/improve returns error when board is unavailable', async () => {
    useBoardService(undefined as any);
    const reply = await handleSlashCommand('improve', { text: 'test' });
    expect(reply).toContain('not enabled or available');
  });
});
