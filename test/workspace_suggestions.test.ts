import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { analyzeWorkspace, type WorkspaceProfile } from '../src/core/workspace/analyze.js';
import { companionOf, emptyHistory, suggest, type TaskDigest, type WorkspaceHistory } from '../src/core/workspace/suggestions.js';
import type { FeedbackRow } from '../src/core/workspace/store.js';
import type { CatalogPreset } from '../src/core/server/catalog.js';

const NOW = Date.parse('2026-10-01T12:00:00Z');
const DAY = 86_400_000;

const profile = (over: Partial<WorkspaceProfile> = {}): WorkspaceProfile => ({
  root: '/w/app',
  name: 'app',
  dirs: ['src', 'test'],
  entries: ['src', 'test', 'package.json'],
  nested: [],
  language: 'typescript',
  packageManager: 'pnpm',
  scripts: ['test', 'build'],
  frameworks: [],
  sourceDir: 'src',
  testDir: 'test',
  has: { git: true, tests: true, ci: true, docker: false, readme: true, lint: true, typecheck: true, env: false, envExample: false, docs: true },
  empty: false,
  ...over,
  ...(over.has && { has: { git: true, tests: true, ci: true, docker: false, readme: true, lint: true, typecheck: true, env: false, envExample: false, docs: true, ...over.has } }),
});

const task = (over: Partial<TaskDigest> & { id: string }): TaskDigest => ({
  title: `Task ${over.id}`,
  description: '',
  status: 'done',
  at: NOW - DAY,
  createdAt: NOW - 2 * DAY,
  files: [],
  referenceArtifactIds: [],
  ...over,
});

const history = (over: Partial<WorkspaceHistory> = {}): WorkspaceHistory => ({ ...emptyHistory(), ...over });
const row = (over: Partial<FeedbackRow> & { key: string }): FeedbackRow => ({ kind: 'prompts', category: over.key.split(':')[0], shown: 0, used: 0, dismissed: 0, lastUsedAt: 0, lastDismissedAt: 0, ...over });
const keys = (p: WorkspaceProfile, h = history(), extra: Partial<Parameters<typeof suggest>[0]> = {}) =>
  suggest({ kind: 'prompts', profile: p, history: h, feedback: [], presets: [], now: NOW, ...extra }).suggestions.map((s) => s.key);

describe('analyzeWorkspace', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-analyze-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('calls a folder with nothing in it empty', async () => {
    expect((await analyzeWorkspace(dir)).empty).toBe(true);
    expect((await analyzeWorkspace(path.join(dir, 'missing'))).empty).toBe(true);
  });

  it('reads the language, package manager, frameworks and what is missing from a Node project', async () => {
    await fs.mkdir(path.join(dir, 'src', 'api'), { recursive: true });
    await fs.mkdir(path.join(dir, 'node_modules'));
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run', start: 'node .' }, dependencies: { react: '1', express: '4' }, devDependencies: { typescript: '5' } }));
    await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), '');
    await fs.writeFile(path.join(dir, '.env'), 'A=1');

    const p = await analyzeWorkspace(dir);
    expect(p).toMatchObject({ language: 'typescript', packageManager: 'pnpm', sourceDir: 'src', empty: false });
    expect(p.frameworks).toEqual(expect.arrayContaining(['react', 'express']));
    expect(p.dirs).toEqual(['src']);
    expect(p.nested).toEqual(['src/api']);
    expect(p.has).toMatchObject({ tests: true, ci: false, readme: false, docker: false, env: true, envExample: false, lint: false });
  });

  it('sees tests in a test folder and CI in .github/workflows, and ignores a package.json it cannot parse', async () => {
    await fs.mkdir(path.join(dir, 'tests'));
    await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), '{ not json');
    await fs.writeFile(path.join(dir, 'README.md'), '# hi');
    const p = await analyzeWorkspace(dir);
    expect(p.has).toMatchObject({ tests: true, ci: true, readme: true });
    expect(p.language).toBe('unknown');
  });
});

describe('suggest: what the folder calls for', () => {
  it('offers to scaffold an empty folder, as a mission only', () => {
    expect(keys(profile({ empty: true, entries: [], dirs: [] }))).toEqual([]);
    const missions = suggest({ kind: 'missions', profile: profile({ empty: true, entries: [], dirs: [] }), history: history(), feedback: [], presets: [], now: NOW });
    expect(missions.suggestions.map((s) => s.key)).toEqual(['gap:scaffold']);
    expect(missions.companion.mood).toBe('new');
  });

  it('offers tests, CI and a README to a project that has none of them, and the most urgent first', () => {
    const bare = profile({ has: { tests: false, ci: false, readme: false } as WorkspaceProfile['has'], scripts: [], testDir: null });
    const found = keys(bare);
    expect(found.slice(0, 3)).toEqual(['gap:tests', 'gap:ci', 'gap:readme']);
  });

  it('offers something else to a project that already has them', () => {
    const found = keys(profile());
    expect(found).not.toContain('gap:tests');
    expect(found).toContain('gap:coverage');
    expect(found).not.toContain('gap:ci');
    expect(found).not.toContain('gap:readme');
  });

  it('fits the offers to the stack: an API gets hardening, a UI an accessibility pass', () => {
    expect(keys(profile({ frameworks: ['express'] }))).toContain('gap:api-hardening');
    expect(keys(profile({ frameworks: ['react'] }), history(), { limit: 20 })).toContain('gap:accessibility');
    expect(keys(profile(), history(), { limit: 20 })).not.toContain('gap:accessibility');
  });

  it('puts the project\'s own test command in the ask, not a guess', () => {
    const [coverage] = suggest({ kind: 'prompts', profile: profile({ packageManager: 'yarn' }), history: history(), feedback: [], presets: [], now: NOW, limit: 20 }).suggestions.filter((s) => s.key === 'gap:coverage');
    expect(coverage.description).toContain('`yarn test`');
  });

  it('leaves the bigger offers to missions', () => {
    const containerize = profile({ scripts: ['start', 'test'], has: { docker: false } as WorkspaceProfile['has'] });
    expect(keys(containerize, history(), { limit: 30 })).not.toContain('gap:containerize');
    const missions = suggest({ kind: 'missions', profile: containerize, history: history(), feedback: [], presets: [], now: NOW, limit: 30 }).suggestions;
    expect(missions.map((s) => s.key)).toContain('gap:containerize');
  });

  it('shapes a mission like a ready-made preset, and a prompt without the mission fields', () => {
    const p = profile({ has: { tests: false } as WorkspaceProfile['has'], scripts: [], testDir: null });
    const mission = suggest({ kind: 'missions', profile: p, history: history(), feedback: [], presets: [], now: NOW }).suggestions[0];
    expect(mission).toMatchObject({ title: expect.any(String), description: expect.any(String), isHighImpact: false, requestedBy: 'Workspace companion', allocatedBudgetUsd: 2000, targetDirectory: '.' });
    const prompt = suggest({ kind: 'prompts', profile: p, history: history(), feedback: [], presets: [], now: NOW }).suggestions[0];
    expect(prompt.requestedBy).toBeUndefined();
    expect(prompt.allocatedBudgetUsd).toBeUndefined();
    expect(mission.description.length).toBeGreaterThanOrEqual(prompt.description.length);
  });

  it('does not offer what finished work has just taken care of', () => {
    const bare = profile({ has: { tests: false } as WorkspaceProfile['has'], scripts: [], testDir: null });
    const done = history({ tasks: [task({ id: 't', title: 'Add a test suite for the parser', at: NOW - DAY })] });
    expect(keys(bare, done)).not.toContain('gap:tests');
    // ...but a few days on, a workspace that still has no tests is offered them again
    const old = history({ tasks: [task({ id: 't', title: 'Add a test suite for the parser', at: NOW - 6 * DAY })] });
    expect(keys(bare, old)).toContain('gap:tests');
  });
});

describe('suggest: ready-made presets', () => {
  const presets: CatalogPreset[] = [
    { title: 'Health endpoint', description: 'Add GET /health', targetDirectory: 'src', isHighImpact: false, allocatedBudgetUsd: 500 },
    { title: 'Harden telemetry logging', description: 'Audit logs', targetDirectory: 'src/telemetry', isHighImpact: true },
    { title: 'Serve the docs site', description: 'Publish docs', targetDirectory: 'website', isHighImpact: false },
    { title: 'Containerize', description: 'Add a Dockerfile', targetDirectory: '.', isHighImpact: true },
  ];

  it('keeps the ones that fit this workspace and drops the ones about folders it does not have', () => {
    const here = profile({ nested: ['src/api'] });
    const found = suggest({ kind: 'missions', profile: here, history: history(), feedback: [], presets, now: NOW, limit: 30 }).suggestions.filter((s) => s.source === 'preset');
    // src/telemetry and website are not here; two of a family are shown at most
    expect(found.map((s) => s.title)).not.toContain('Harden telemetry logging');
    expect(found.map((s) => s.title)).not.toContain('Serve the docs site');
    expect(found.map((s) => s.title).sort()).toEqual(['Containerize', 'Health endpoint']);
    expect(found.find((s) => s.title === 'Containerize')).toMatchObject({ isHighImpact: true });
  });

  it('matches a preset on the folder it names, one level inside the source folder', () => {
    const withTelemetry = profile({ nested: ['src/telemetry'] });
    const found = suggest({ kind: 'missions', profile: withTelemetry, history: history(), feedback: [], presets: [presets[1]], now: NOW, limit: 30 }).suggestions.filter((s) => s.source === 'preset');
    expect(found.map((s) => s.title)).toEqual(['Harden telemetry logging']);
  });

  it('offers no ready-made task to an empty folder', () => {
    const none = suggest({ kind: 'missions', profile: profile({ empty: true, dirs: [] }), history: history(), feedback: [], presets, now: NOW, limit: 30 }).suggestions;
    expect(none.map((s) => s.source)).toEqual(['workspace']);
  });
});

describe('suggest: what has happened here', () => {
  it('offers a failed task again as a narrower step, with what the last run said', () => {
    const failed = history({ tasks: [task({ id: 'f', title: 'Migrate the config loader', status: 'failed', note: 'Quality gate: tests failed (2)', at: NOW - 2 * 3_600_000 })] });
    const first = suggest({ kind: 'prompts', profile: profile(), history: failed, feedback: [], presets: [], now: NOW }).suggestions[0];
    expect(first).toMatchObject({ key: 'retry:migrate-the-config-loader', category: 'retry', source: 'history' });
    expect(first.description).toContain('Quality gate: tests failed (2)');
    expect(first.reason).toContain('2 hours ago');
  });

  it('stops offering a failure once the same work has finished or been queued again', () => {
    const base = task({ id: 'f', title: 'Migrate the config loader', status: 'failed', at: NOW - DAY });
    const fixed = history({ tasks: [base, task({ id: 'g', title: 'Migrate the config loader', status: 'done', createdAt: NOW - DAY / 2, at: NOW - 3_600_000 })] });
    expect(keys(profile(), fixed)).not.toContain('retry:migrate-the-config-loader');
    const queued = history({ tasks: [base, task({ id: 'h', title: 'Migrate the config loader', status: 'todo', createdAt: NOW - DAY / 2 })] });
    expect(keys(profile(), queued)).not.toContain('retry:migrate-the-config-loader');
  });

  it('forgets a failure after two weeks', () => {
    const stale = history({ tasks: [task({ id: 'f', title: 'Old failure', status: 'failed', at: NOW - 20 * DAY })] });
    expect(keys(profile(), stale).some((k) => k.startsWith('retry:'))).toBe(false);
  });

  it('offers a review of what finished and changed files, naming them', () => {
    const built = history({ tasks: [task({ id: 'd', title: 'Add rate limiting', files: ['src/limit.ts', 'src/app.ts'], at: NOW - 3_600_000 })] });
    const review = suggest({ kind: 'prompts', profile: profile(), history: built, feedback: [], presets: [], now: NOW, limit: 20 }).suggestions.find((s) => s.key === 'followup:d')!;
    expect(review.description).toContain('src/limit.ts, src/app.ts');
    expect(review.title).toContain('Add rate limiting');
  });

  it('offers a saved deliverable as the thing to build from, until a task has used it', () => {
    const saved = history({ artifacts: [{ artifactId: 'art-1', title: 'PRD: rate limits', at: NOW - DAY }] });
    const offer = suggest({ kind: 'missions', profile: profile(), history: saved, feedback: [], presets: [], now: NOW, limit: 20 }).suggestions.find((s) => s.key === 'artifact:art-1')!;
    expect(offer.referenceArtifactIds).toEqual(['art-1']);
    const used = history({ ...saved, tasks: [task({ id: 'u', referenceArtifactIds: ['art-1'] })] });
    expect(keys(profile(), used, { limit: 20 })).not.toContain('artifact:art-1');
  });

  it('turns a lesson and a recorded decision into checks', () => {
    const learned = history({
      lessons: [{ title: 'Config path was relative', text: 'Resolve paths against the workspace root', outcome: 'failed', at: NOW - 2 * DAY }],
      memories: [
        { content: 'All handlers validate input with the shared schema', category: 'codebase_convention', at: NOW - DAY },
        { content: 'Prefers tabs', category: 'user_preference', at: NOW - DAY },
      ],
    });
    const found = keys(profile(), learned, { limit: 30 });
    expect(found).toContain('lesson:config-path-was-relative');
    expect(found.some((k) => k.startsWith('memory:all-handlers-validate-input'))).toBe(true);
    expect(found.some((k) => k.includes('prefers-tabs'))).toBe(false);
  });
});

describe('suggest: learning from what people pick', () => {
  const bare = profile({ has: { tests: false, ci: false, readme: false } as WorkspaceProfile['has'], scripts: [], testDir: null });

  it('does not offer again what was just picked, but does after a day', () => {
    const picked = [row({ key: 'gap:tests', used: 1, lastUsedAt: NOW - 3_600_000 })];
    expect(keys(bare, history(), { feedback: picked })).not.toContain('gap:tests');
    const later = [row({ key: 'gap:tests', used: 1, lastUsedAt: NOW - 2 * DAY })];
    expect(keys(bare, history(), { feedback: later })).toContain('gap:tests');
  });

  it('drops what was turned down for a week, and for good after three times', () => {
    const once = [row({ key: 'gap:tests', dismissed: 1, lastDismissedAt: NOW - 2 * DAY })];
    expect(keys(bare, history(), { feedback: once })).not.toContain('gap:tests');
    const later = [row({ key: 'gap:tests', dismissed: 1, lastDismissedAt: NOW - 8 * DAY })];
    expect(keys(bare, history(), { feedback: later })).toContain('gap:tests');
    const thrice = [row({ key: 'gap:tests', dismissed: 3, lastDismissedAt: NOW - 30 * DAY })];
    expect(keys(bare, history(), { feedback: thrice })).not.toContain('gap:tests');
  });

  it('offers more of the family a person keeps picking, and less of the one they keep turning down', () => {
    const baseOrder = keys(bare, history(), { limit: 20 });
    expect(baseOrder.indexOf('gap:readme')).toBeGreaterThan(baseOrder.indexOf('gap:ci'));
    // Docs keep being picked (other keys of the family), so the README now outranks CI
    const likesDocs = [row({ key: 'gap:architecture-doc', category: 'docs', used: 5, lastUsedAt: NOW - 10 * DAY })];
    const liked = keys(bare, history(), { feedback: likesDocs, limit: 20 });
    expect(liked.indexOf('gap:readme')).toBeLessThan(liked.indexOf('gap:ci'));
    const dislikesCi = [row({ key: 'gap:docker-review', category: 'ci', dismissed: 5, lastDismissedAt: NOW - 30 * DAY })];
    const disliked = keys(bare, history(), { feedback: dislikesCi, limit: 20 });
    expect(disliked.indexOf('gap:ci')).toBeGreaterThan(baseOrder.indexOf('gap:ci'));
  });

  it('carries taste from prompts over to missions, but not a dismissal of one key', () => {
    const dismissedAsPrompt = [row({ key: 'gap:tests', kind: 'prompts', dismissed: 1, lastDismissedAt: NOW - DAY })];
    const missions = suggest({ kind: 'missions', profile: bare, history: history(), feedback: dismissedAsPrompt, presets: [], now: NOW }).suggestions.map((s) => s.key);
    expect(missions).toContain('gap:tests');
  });

  it('shows a few of each family, not ten of the same', () => {
    const p = profile({ has: { tests: false, ci: false, readme: false, lint: false, typecheck: false, env: true, envExample: false, docs: false } as WorkspaceProfile['has'], scripts: [], testDir: null });
    const found = suggest({ kind: 'prompts', profile: p, history: history(), feedback: [], presets: [], now: NOW, limit: 30 }).suggestions;
    const docs = found.filter((s) => s.category === 'docs');
    expect(docs.length).toBeLessThanOrEqual(2);
  });
});

describe('companionOf: how it has been going', () => {
  const note = (tasks: TaskDigest[], lessons = 0) => companionOf(profile(), history({ tasks, lessons: Array.from({ length: lessons }, () => ({ title: 'l', text: 't', outcome: 'failed' as const, at: NOW })) }), NOW);

  it('greets a workspace it has never seen work in', () => {
    expect(note([])).toMatchObject({ mood: 'new' });
  });

  it('notices two failures in a row and steers to a smaller step', () => {
    const n = note([task({ id: 'a', status: 'failed', at: NOW - 3_600_000, note: 'Timed out' }), task({ id: 'b', status: 'failed', at: NOW - 2 * 3_600_000 }), task({ id: 'c', status: 'done', at: NOW - 3 * 3_600_000 })]);
    expect(n.mood).toBe('struggling');
    expect(n.message).toContain('Timed out');
    expect(n.facts).toEqual(expect.arrayContaining(['1 finished', '2 failed']));
  });

  it('notices a run of three that finished', () => {
    const n = note(['a', 'b', 'c'].map((id, i) => task({ id, status: 'done', at: NOW - (i + 1) * 3_600_000 })));
    expect(n.mood).toBe('momentum');
    expect(n.headline).toContain('3 runs in a row');
  });

  it('welcomes someone back after a few days away, and says what is waiting on them', () => {
    const n = note([task({ id: 'a', title: 'Ship the thing', status: 'done', at: NOW - 6 * DAY, createdAt: NOW - 7 * DAY }), task({ id: 'p', status: 'awaiting_approval', at: NOW - 6 * DAY, createdAt: NOW - 6 * DAY })]);
    expect(n.mood).toBe('returning');
    expect(n.message).toContain('6 days');
    expect(n.message).toContain('waiting for your approval');
  });

  it('leads with the failed work when things are going badly, and puts follow-ups after it', () => {
    const bad = history({
      tasks: [
        task({ id: 'ok', title: 'Built it', status: 'done', files: ['src/a.ts'], at: NOW - 5 * 3_600_000 }),
        task({ id: 'x', title: 'Wire the queue', status: 'failed', note: 'boom', at: NOW - 2 * 3_600_000 }),
        task({ id: 'y', title: 'Wire the cache', status: 'failed', note: 'boom', at: NOW - 3_600_000 }),
      ],
    });
    const out = suggest({ kind: 'prompts', profile: profile(), history: bad, feedback: [], presets: [], now: NOW, limit: 20 });
    expect(out.companion.mood).toBe('struggling');
    expect(out.suggestions[0].category).toBe('retry');
    expect(out.suggestions[0].reason).toContain('Starting small');
  });
});
