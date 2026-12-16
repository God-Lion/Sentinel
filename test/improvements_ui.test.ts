import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR, SELF_IMPROVEMENT_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { createServer } from '../src/core/server/index.js';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService, useImprovementService } from '../src/core/improvement/service.js';
import { buildToolPatch } from '../src/core/improvement/tools.js';
import { DECISION_TEXT, classifyDiffLine, describeRuns, levelLabel, readRunOutcome, reflectTarget, statusLabel, trend } from '../src/ui/data/improvements.js';
import { useImprovementStore } from '../src/ui/hooks/useImprovementStore.js';
import { ApiError } from '../src/ui/services/apiClient.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { ImprovementBridge } from '../src/ui/services/improvementApi.js';

describe('what the Improvements screen shows', () => {
  it('colors a diff by what each line does', () => {
    expect(['@@ -1,2 +1,3 @@', '+added', '-removed', ' kept', ''].map(classifyDiffLine)).toEqual(['hunk', 'add', 'remove', 'context', 'context']);
  });

  it('does not color a patch\'s file headers as added and removed lines', () => {
    const headers = ['diff --git a/src/x.ts b/src/x.ts', 'new file mode 100644', '--- /dev/null', '+++ b/src/x.ts', '--- a/src/x.ts'];
    expect(headers.map(classifyDiffLine)).toEqual(['hunk', 'hunk', 'hunk', 'hunk', 'hunk']);
    expect(['+++ added text', '--- removed text'].map(classifyDiffLine)).toEqual(['add', 'remove']);
    expect(DECISION_TEXT.applied.detail).toMatch(/Nothing is applied here/);
  });

  it('names every status and says what each decision does', () => {
    for (const status of ['pending', 'applied', 'rejected', 'invalid', 'stale', 'rolled_back'] as const) expect(statusLabel(status).label).toBeTruthy();
    expect(statusLabel('pending')).toMatchObject({ label: 'Waiting for review', color: 'warning' });
    expect(DECISION_TEXT.approve.detail).toMatch(/rolled back/);
    expect(DECISION_TEXT.reject.detail).toMatch(/does not propose the same thing again/);
  });

  it('names the target of an improvement request', () => {
    expect(reflectTarget('prompt', 'mine', 'triage')).toBe('mine/triage');
    expect(reflectTarget('routing', 'mine', 'devlopement')).toBe('mine/workflows/devlopement');
    expect(reflectTarget('tools', 'mine', 'ignored')).toBe('mine/tools');
  });

  it('reads how a run ended from its event stream', () => {
    const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    expect(readRunOutcome(sse('log', { message: 'x' }) + sse('result', { status: 'EXECUTED_SUCCESSFULLY', summary: 'Proposal 3 is waiting for review.' }))).toEqual({ ok: true, summary: 'Proposal 3 is waiting for review.' });
    expect(readRunOutcome(sse('result', { status: 'FAILED_EXECUTION', summary: 'Profile godlion is built in.' }))).toEqual({ ok: false, message: 'Profile godlion is built in.' });
    expect(readRunOutcome(sse('error', { message: 'boom' }))).toEqual({ ok: false, message: 'boom' });
    expect(readRunOutcome('')).toMatchObject({ ok: false });
  });

  it('says what a proposal changes', () => {
    expect([1, 2, 3].map((level) => levelLabel(level as 1 | 2 | 3))).toEqual(['Prompt', 'Routing', 'Engine tool']);
  });

  it('describes how runs went and whether they improved', () => {
    const before = { runs: 10, failed: 4, retried: 5, averageAttempts: 2.1 };
    const better = { runs: 10, failed: 1, retried: 2, averageAttempts: 1.3 };
    expect(describeRuns(before)).toBe('4 of 10 runs failed, 5 retried, 2.1 attempts on average');
    expect(describeRuns({ runs: 1, failed: 0, retried: 0, averageAttempts: 1 })).toBe('0 of 1 run failed, 0 retried, 1 attempt on average');
    expect(describeRuns({ runs: 0, failed: 0, retried: 0 })).toBe('no runs');
    expect(trend(before, better)).toBe('better');
    expect(trend(better, before)).toBe('worse');
    expect(trend(before, { ...before })).toBe('same');
    expect(trend(before, { runs: 0, failed: 0, retried: 0 })).toBe('unknown');
  });
});

describe('the Improvements screen against a server', () => {
  let dir: string;
  let manager: ProfileManager;
  let store: ImprovementStore;
  let service: ImprovementService;
  let server: ReturnType<typeof createServer> | undefined;

  const serve = async (improvements?: ImprovementService) => {
    server = createServer(manager, { improvements });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    setApiBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvements-ui-'));
    const userDir = path.join(dir, 'profiles');
    fs.mkdirSync(userDir);
    manager = new ProfileManager({
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: userDir, builtin: false },
      ],
      refreshMs: 60_000,
    });
    manager.profiles.create({ id: 'mine', name: 'Mine', from: 'godlion' });
    store = new ImprovementStore();
    service = new ImprovementService(manager.profiles, () => store);
    useImprovementStore.setState({ proposals: [], details: {}, filter: 'pending', status: 'idle', error: null });
  });
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const propose = () => {
    const base = manager.profiles.readFile('mine', 'agents/triage.md').content;
    return service.proposePrompt({ profile: 'mine', target: 'agents/triage.md', newContent: `${base.trimEnd()}\nName the files you looked at.\n`, rationale: 'Be specific.' });
  };

  it('treats a server with self-improvement off as a setting, not a fault', async () => {
    await serve(undefined);
    await ImprovementBridge.load();
    expect(useImprovementStore.getState()).toMatchObject({ status: 'off', error: null, proposals: [] });
  });

  it('lists what is waiting, opens one with its diff, and follows a decision', async () => {
    await serve(service);
    const proposal = propose();

    await ImprovementBridge.load('pending');
    expect(useImprovementStore.getState().status).toBe('ready');
    expect(useImprovementStore.getState().proposals.map((p) => p.id)).toEqual([proposal.id]);
    expect((useImprovementStore.getState().proposals[0] as any).newContent).toBeUndefined();

    const detail = await ImprovementBridge.open(proposal.id);
    expect(detail.diff).toContain('+Name the files you looked at.');
    expect(useImprovementStore.getState().details[proposal.id]).toBe(detail);
    expect(detail.effect).toBeNull();

    const applied = await ImprovementBridge.decide(proposal.id, 'approve', 'looks right');
    expect(applied).toMatchObject({ status: 'applied', note: 'looks right' });
    expect((applied as any).newContent).toBeUndefined();
    // The decision replaced the card's data, and what was read of it is read again
    expect(useImprovementStore.getState().proposals[0].status).toBe('applied');
    expect(useImprovementStore.getState().details[proposal.id]).toBeUndefined();
    expect((await ImprovementBridge.open(proposal.id)).effect).toMatchObject({ before: { runs: 0 }, after: { runs: 0 } });

    await ImprovementBridge.load('pending');
    expect(useImprovementStore.getState().proposals).toEqual([]);
    await ImprovementBridge.load('all');
    expect(useImprovementStore.getState().proposals.map((p) => p.status)).toEqual(['applied']);
  });

  it('downloads an engine tool patch and records that it was applied by hand', async () => {
    await serve(service);
    const patch = buildToolPatch('count_words', 'export const operations = { count_words: () => 1 };\n', "import { operations } from '../src/core/app/ops/count_words.js';\n", fs.readFileSync(path.join(__dirname, '../src/core/app/host.ts'), 'utf8')).patch;
    const kept = store.addProposal({ level: 3, profile: 'mine', target: 'src/core/app/ops/count_words.ts', baseHash: 'h', baseOwn: false, newContent: patch, rationale: 'x', status: 'pending', large: true, changedLines: 20, findings: [] });
    const invalid = store.addProposal({ level: 3, profile: 'mine', target: 'src/core/app/ops/bad.ts', baseHash: 'h', baseOwn: false, newContent: '// bad', rationale: 'x', status: 'invalid', large: true, changedLines: 1, findings: ['no'] });

    const downloaded = await ImprovementBridge.patch(kept.id);
    expect(downloaded).toEqual({ name: 'count_words.patch', text: patch });
    const err = await ImprovementBridge.patch(invalid.id).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);

    expect(await ImprovementBridge.decide(kept.id, 'applied', 'git apply')).toMatchObject({ status: 'applied', note: 'git apply' });
    const detail = await ImprovementBridge.open(kept.id);
    expect(detail.diff).toContain('+++ b/src/core/app/ops/count_words.ts');
    expect(detail.added).toBeGreaterThan(0);
  });

  it('lists the agents and workflows of a profile to choose a target from', async () => {
    await serve(service);
    const found = await ImprovementBridge.targets('mine');
    expect(found.agents).toContain('triage');
    expect(found.workflows.length).toBeGreaterThan(0);
  });

  it('asks the improver and reports what it did, without needing a model when there are no runs yet', async () => {
    const improver = new ProfileManager({
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true },
        { dir: path.join(dir, 'profiles'), builtin: false },
      ],
      refreshMs: 60_000,
    });
    manager = improver;
    useImprovementService(new ImprovementService(improver.profiles, () => store));
    try {
      await serve(service);
      const outcome = await ImprovementBridge.reflect('mine/triage');
      expect(outcome).toMatchObject({ ok: true });
      expect((outcome as { summary: string }).summary).toMatch(/No runs of mine have been recorded/);
    } finally {
      useImprovementService(undefined);
    }
  });

  it('shows the server\'s reason when a decision is refused', async () => {
    await serve(service);
    const proposal = propose();
    await ImprovementBridge.decide(proposal.id, 'reject', '');

    const err = await ImprovementBridge.decide(proposal.id, 'approve', '').then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/only a pending one/);
    expect(useImprovementStore.getState().proposals.find((p) => p.id === proposal.id)?.status).not.toBe('applied');
  });
});
