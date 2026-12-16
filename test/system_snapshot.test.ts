import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';
import {
  answerFromSnapshot,
  buildSystemSnapshot,
  detectTopics,
  resetSnapshotSources,
  snapshotBudget,
  toonEnabled,
  useSnapshotSources,
} from '../src/core/channels/system_snapshot.js';
import { historyMessages } from '../src/core/channels/sensory_responder.js';

/**
 * The chat's context: every store the owner might ask about, rendered within a model's budget, with the sections the question is
 * about given in full. Runs against a real in-memory board.
 */

let clock: number;
let store: BoardStore;
let board: BoardService;

const make = (title: string, patch: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  clock += 60_000;
  const task = board.create('serafort', { title, description: `${title} description`, assignee: { kind: 'team' }, status: 'todo', ...extra });
  if (Object.keys(patch).length) store.update(task.id, patch as any, clock);
  return task;
};

// A developer's .env may turn TOON on; these tests say which form they mean
const savedToon = process.env.PIPELINE_TOON;

beforeEach(() => {
  delete process.env.PIPELINE_TOON;
  clock = new Date(2026, 9, 5, 10, 0, 0).getTime();
  store = new BoardStore(':memory:');
  board = new BoardService({ store, launcher: {} as any, now: () => clock, artifactsOf: async () => [], log: () => undefined });
  useBoardService(board);
  useLessonStore(new LessonStore(':memory:'));
  useNoteStore(new NoteStore(':memory:'));
  resetSnapshotSources();
});

afterEach(() => {
  if (savedToon === undefined) delete process.env.PIPELINE_TOON;
  else process.env.PIPELINE_TOON = savedToon;
  useBoardService(undefined);
  resetSnapshotSources();
});

describe('detectTopics', () => {
  it('maps a question to the sections it is about', () => {
    expect(detectTopics('what process or task is running?')).toContain('running');
    expect(detectTopics('what have been done?')).toEqual(expect.arrayContaining(['finished', 'runs']));
    expect(detectTopics('why did it fail?')).toEqual(expect.arrayContaining(['failures', 'lessons']));
    expect(detectTopics('what is scheduled every night?')).toContain('schedules');
    expect(detectTopics('what up seraph ?')).toContain('running');
  });

  it('names nothing for small talk', () => {
    expect(detectTopics('thanks, that looks great!')).toEqual([]);
  });
});

describe('buildSystemSnapshot', () => {
  it('reports counts and what is running, queued, finished and failed, with exact ids', () => {
    const running = make('Refactor login', { status: 'running', startedAt: clock - 120_000 });
    const queued = make('Write release notes');
    const done = make('Fix flaky test', { status: 'done', note: 'merged', finishedAt: clock });
    const failed = make('Migrate database', { status: 'failed', note: 'provider timeout', finishedAt: clock });

    const snap = buildSystemSnapshot({ text: "what's going on?", budgetChars: 12_000, now: () => clock });

    expect(snap.text).toContain('Board: 1 running');
    expect(snap.text).toContain('1 to do');
    expect(snap.text).toContain('1 done, 1 failed');
    expect(snap.text).toContain(`[${running.id}] "Refactor login"`);
    expect(snap.text).toContain(`[${queued.id}] "Write release notes"`);
    expect(snap.text).toContain(`[${done.id}] "Fix flaky test"`);
    expect(snap.text).toContain(`[${failed.id}] "Migrate database"`);
    expect(snap.text).toContain('provider timeout');
  });

  it('says plainly when nothing is running instead of leaving the section out', () => {
    make('Old task', { status: 'done', finishedAt: clock });
    const snap = buildSystemSnapshot({ text: 'what is running?', budgetChars: 12_000, now: () => clock });
    expect(snap.text).toContain('Nothing is running right now.');
  });

  it('lists tasks waiting for approval with the commands to decide them', () => {
    const gated = make('Ship to production', { status: 'awaiting_approval' });
    const snap = buildSystemSnapshot({ text: 'anything waiting for me?', budgetChars: 12_000, now: () => clock });
    expect(snap.text).toContain(`/approve ${gated.id}`);
  });

  it('keeps within the budget, and a smaller reader gets less than a larger one', () => {
    for (let i = 0; i < 40; i++) make(`Completed work item number ${i} with a fairly long descriptive title`, { status: 'done', note: 'finished fine', finishedAt: clock });
    const big = buildSystemSnapshot({ text: 'what have been done?', budgetChars: snapshotBudget('primary'), now: () => clock });
    const small = buildSystemSnapshot({ text: 'what have been done?', budgetChars: 1200, now: () => clock });
    expect(big.text.length).toBeLessThanOrEqual(snapshotBudget('primary'));
    expect(small.text.length).toBeLessThanOrEqual(1200);
    expect(snapshotBudget('secondary')).toBeLessThan(snapshotBudget('primary'));
    // A spoken turn is read by the small model before its first word, so it gets the shortest prompt of all
    expect(snapshotBudget('voice')).toBeLessThan(snapshotBudget('secondary'));
    expect(snapshotBudget('voice', { PIPELINE_CHAT_CONTEXT_CHARS_VOICE: '2500' })).toBe(2500);
    expect(small.text.length).toBeLessThan(big.text.length);
    // Even the small one still opens with the overview, the frame for everything else
    expect(small.sections[0].key).toBe('overview');
  });

  it('gives the sections the question is about in full and the others a line or two', () => {
    for (let i = 0; i < 12; i++) make(`Finished ${i}`, { status: 'done', finishedAt: clock });
    for (let i = 0; i < 12; i++) make(`Failed ${i}`, { status: 'failed', note: `reason ${i}`, finishedAt: clock });
    // A budget that cannot hold everything in full
    const budget = 2200;
    const failures = buildSystemSnapshot({ text: 'why did things fail?', budgetChars: budget, now: () => clock });
    const finished = buildSystemSnapshot({ text: 'what has been completed?', budgetChars: budget, now: () => clock });
    const count = (text: string, word: string) => (text.match(new RegExp(`"${word} \\d+"`, 'g')) ?? []).length;
    expect(count(failures.text, 'Failed')).toBeGreaterThan(count(failures.text, 'Finished'));
    expect(count(finished.text, 'Finished')).toBeGreaterThan(count(finished.text, 'Failed'));
  });

  it('always gives a task the message names, in full', () => {
    const t = make('Audit the API', { status: 'done', note: 'ok', finishedAt: clock });
    const snap = buildSystemSnapshot({ text: `summarize ${t.id}`, budgetChars: 3000, targetTask: board.get(t.id), now: () => clock });
    expect(snap.sections.map((s) => s.key)).toContain('target');
    expect(snap.text).toContain('Task you were asked about');
    expect(snap.text).toContain('Audit the API');
  });

  it('reads schedules, alerts and running initiatives from the sources the gateway registered', () => {
    useSnapshotSources({
      scheduler: {
        list: () =>
          [
            { id: 'SCH-1', name: 'Nightly backup', when: 'every day at 02:00', enabled: true, nextRunAt: '2026-10-06T02:00:00.000Z', lastStatus: 'completed', lastRunAt: '2026-10-05T02:00:00.000Z', runCount: 4, failures: 0, lastError: null },
          ] as any,
      },
      alerts: { recent: () => [{ id: 1, at: clock - 30_000, key: 'k', kind: 'run_failed', severity: 'critical', title: 'Provider is down', detail: 'HTTP 503', resolvedAt: null, delivered: false }] as any },
      directory: { names: () => ['serafort', 'godlion'], defaultName: () => 'serafort', runningInitiatives: () => [{ initiativeId: 'init-9', title: 'Audit deps', app: 'godlion' }] },
      launcher: { activeRuns: () => 1 },
    });

    const snap = buildSystemSnapshot({ text: 'any alerts or schedules?', budgetChars: 12_000, now: () => clock });
    expect(snap.text).toContain('Nightly backup');
    expect(snap.text).toContain('every day at 02:00');
    expect(snap.text).toContain('Provider is down');
    expect(snap.text).toContain('1 unresolved alert');
    expect(snap.text).toContain('init-9');
    expect(snap.text).toContain('Active pipeline runs: 1');
    expect(snap.text).toContain('serafort, godlion');
  });

  it('survives a store that throws, leaving that section out', () => {
    useSnapshotSources({
      scheduler: { list: () => { throw new Error('db locked'); } },
      alerts: { recent: () => { throw new Error('db locked'); } },
    });
    make('Still here', { status: 'running', startedAt: clock });
    const snap = buildSystemSnapshot({ text: 'status', budgetChars: 12_000, now: () => clock });
    expect(snap.text).toContain('Still here');
  });

  it('redacts secrets written into task notes before a model reads them', () => {
    make('Rotate key', { status: 'failed', note: 'failed with api_key=sk-abcdefghijklmnopqrstuvwxyz123456', finishedAt: clock });
    const snap = buildSystemSnapshot({ text: 'what failed?', budgetChars: 12_000, now: () => clock });
    expect(snap.text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
  });

  it('includes lessons, notes and the recalled memory slice when they are asked about', () => {
    useLessonStore(new LessonStore(':memory:'));
    useNoteStore(new NoteStore(':memory:'));
    const snap = buildSystemSnapshot({ text: 'what do you remember?', budgetChars: 12_000, memoryText: '### Recalled Memories\n- [decision] use sqlite for the ledger', now: () => clock });
    expect(snap.text).toContain('use sqlite for the ledger');
  });
});

describe('buildSystemSnapshot as TOON', () => {
  const populate = () => {
    for (let i = 0; i < 8; i++) make(i === 3 ? 'Finished work item 3, with a comma' : `Finished work item ${i}`, { status: 'done', note: 'merged cleanly', finishedAt: clock });
    for (let i = 0; i < 6; i++) make(`Queued item ${i}`);
    make('Migrate database', { status: 'failed', note: 'provider timeout', finishedAt: clock });
    make('Refactor login', { status: 'running', startedAt: clock - 120_000 });
    make('Ship to production', { status: 'awaiting_approval' });
  };

  it('is off unless asked for, and the prose form has no tables', () => {
    populate();
    expect(toonEnabled({})).toBe(false);
    expect(toonEnabled({ PIPELINE_TOON: '1' })).toBe(true);
    const snap = buildSystemSnapshot({ text: 'status', budgetChars: 12_000, now: () => clock });
    expect(snap.text).not.toContain('{id,');
    expect(snap.sections.every((s) => s.plain === undefined)).toBe(true);
  });

  it('writes lists as tables with one legend line, keeping every id and the quoted commas', () => {
    populate();
    const snap = buildSystemSnapshot({ text: 'what have been done?', budgetChars: 12_000, toon: true, now: () => clock });
    expect(snap.text.startsWith('Tables:')).toBe(true);
    expect(snap.text).toContain('finished[8]{id,title,updated}:');
    expect(snap.text).toContain('"Finished work item 3, with a comma"');
    // A lone approval stays a prose line, which carries its own /approve command
    expect(snap.text).toContain('/approve TASK-');
    for (const t of board.snapshot().tasks) expect(snap.text).toContain(t.id);
    // The legend is said once
    expect(snap.text.split('Tables:')).toHaveLength(2);
  });

  it('is smaller than the prose for the same data, and stays within the budget', () => {
    populate();
    const options = { text: 'give me the full picture of what is done, queued and failed', budgetChars: 12_000, now: () => clock };
    const prose = buildSystemSnapshot({ ...options, toon: false });
    const toon = buildSystemSnapshot({ ...options, toon: true });
    expect(toon.text.length).toBeLessThan(prose.text.length);
    expect(toon.text.length).toBeLessThanOrEqual(12_000);
    console.log(`snapshot size: prose ${prose.text.length} chars, TOON ${toon.text.length} chars (${Math.round((1 - toon.text.length / prose.text.length) * 100)}% smaller)`);
  });

  it('answers a person in prose, never in tables', () => {
    const running = make('Refactor login', { status: 'running', startedAt: clock });
    for (let i = 0; i < 5; i++) make(`Parallel job ${i}`, { status: 'running', startedAt: clock });
    const snap = buildSystemSnapshot({ text: 'what task is running?', budgetChars: 12_000, toon: true, now: () => clock });
    expect(snap.text).toContain('running[6]{');
    const reply = answerFromSnapshot(snap) ?? '';
    expect(reply).toContain(`- [${running.id}] "Refactor login"`);
    expect(reply).not.toContain('running[6]{');
    expect(reply).not.toContain('Tables:');
  });

  it('keeps a short list as prose, since a table header would cost more than it saves', () => {
    make('Refactor login', { status: 'running', startedAt: clock });
    const snap = buildSystemSnapshot({ text: 'what task is running?', budgetChars: 12_000, toon: true, now: () => clock });
    expect(snap.text).not.toContain('running[1]');
    expect(snap.text).not.toContain('Tables:');
    expect(snap.text).toBe(buildSystemSnapshot({ text: 'what task is running?', budgetChars: 12_000, toon: false, now: () => clock }).text);
  });

  it('is never longer than the prose it replaces', () => {
    for (const n of [0, 1, 2, 3, 5, 9, 20]) {
      const fresh = new BoardStore(':memory:');
      const b = new BoardService({ store: fresh, launcher: {} as any, now: () => clock, artifactsOf: async () => [], log: () => undefined });
      useBoardService(b);
      for (let i = 0; i < n; i++) b.create('serafort', { title: `Job ${i}`, description: 'd', assignee: { kind: 'team' }, status: 'todo' });
      const o = { text: 'what is queued?', budgetChars: 12_000, now: () => clock };
      expect(buildSystemSnapshot({ ...o, toon: true }).text.length).toBeLessThanOrEqual(buildSystemSnapshot({ ...o, toon: false }).text.length);
    }
  });

  it('says a column that is the same in every row once, above the table', () => {
    populate();
    const snap = buildSystemSnapshot({ text: 'what have been done?', budgetChars: 12_000, toon: true, now: () => clock });
    expect(snap.text).toContain('(every finished row has app=serafort, by=team, outcome=merged cleanly)');
  });

  it('leaves the legend out when no list made it into the prompt', () => {
    const snap = buildSystemSnapshot({ text: 'hello', budgetChars: 12_000, toon: true, now: () => clock });
    expect(snap.text).not.toContain('Tables:');
  });
});

describe('answerFromSnapshot', () => {
  it('answers a status question from live data when no model answers', () => {
    const running = make('Refactor login', { status: 'running', startedAt: clock });
    const snap = buildSystemSnapshot({ text: 'what task is running?', budgetChars: 12_000, now: () => clock });
    const reply = answerFromSnapshot(snap);
    expect(reply).toContain(running.id);
    expect(reply).toContain('Refactor login');
    expect(reply).toContain('Board:');
  });

  it('answers a "what has been done" question with the finished work', () => {
    const done = make('Fix flaky test', { status: 'done', note: 'merged', finishedAt: clock });
    const reply = answerFromSnapshot(buildSystemSnapshot({ text: 'what have been done?', budgetChars: 12_000, now: () => clock }));
    expect(reply).toContain(done.id);
    expect(reply).toContain('merged');
  });
});

describe('historyMessages', () => {
  it('keeps only the newest turns, cut, as chat messages', () => {
    const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(600)}` }));
    const out = historyMessages(history, 3, 100);
    expect(out).toHaveLength(3);
    expect(out[2].content.startsWith('turn 11')).toBe(true);
    expect(out.every((m) => m.content.length <= 101)).toBe(true);
  });

  it('drops empty and unknown-role turns', () => {
    expect(historyMessages([{ role: 'system', content: 'x' }, { role: 'user', content: '  ' }, { role: 'user', content: 'hi' }], 5, 100)).toEqual([{ role: 'user', content: 'hi' }]);
    expect(historyMessages(undefined, 5, 100)).toEqual([]);
  });
});
