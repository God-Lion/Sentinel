import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTIN_PROFILES_DIR, SELF_IMPROVEMENT_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService, useImprovementService } from '../src/core/improvement/service.js';
import { splitRouting } from '../src/core/improvement/routing.js';

const WORKFLOW = 'devlopement';
const TARGET = `workflows/${WORKFLOW}/pipeline.yaml`;
const ownFile = (dir: string) => path.join(dir, 'profiles', 'mine', TARGET);

let dir: string;
let manager: ProfileManager;
let store: ImprovementStore;
let service: ImprovementService;
/** What the routing critic answers, and who was asked. */
let critic: (prompt: string) => unknown;
let asked: Array<{ agent: string; prompt: string }>;

const runAgent = async (agent: { name: string }, prompt: string) => {
  asked.push({ agent: agent.name, prompt });
  return JSON.stringify(critic(prompt));
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvement-workflows-'));
  const userDir = path.join(dir, 'profiles');
  fs.mkdirSync(userDir);
  asked = [];
  store = new ImprovementStore();
  useImprovementStore(store);
  manager = new ProfileManager({
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true },
      { dir: userDir, builtin: false },
    ],
    refreshMs: 60_000,
    runAgent: runAgent as any,
  });
  manager.profiles.create({ id: 'mine', name: 'Mine', from: 'godlion' });
  service = new ImprovementService(manager.profiles, () => store);
  useImprovementService(service);
});
afterEach(() => {
  useImprovementService(undefined);
  useImprovementStore(new ImprovementStore());
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (title: string, extra: Record<string, unknown> = {}) =>
  store.recordRun({ initiativeId: `r-${Math.random()}`, profile: 'mine', workspace: '/w', archetype: 'ENGINEERING_FEATURE', activeAgents: [], status: 'EXECUTED_SUCCESSFULLY', gatePassed: true, attempts: 1, durationMs: 5, title, ...extra });
const recordRuns = () => {
  run('Add login', { finalStages: ['triage', 'code_review', 'software_engineer', 'quality_gate', 'ux_ui_design'] });
  run('Add profile page', { finalStages: ['triage', 'code_review', 'software_engineer', 'quality_gate', 'ux_ui_design'], gatePassed: false, attempts: 3, status: 'FAILED_EXECUTION' });
  run('Fix typo', { archetype: 'BUGFIX_OR_QUICK_EDIT', finalStages: ['software_engineer', 'quality_gate'] });
};

const file = () => manager.profiles.readFile('mine', TARGET);
const blockOf = () => splitRouting(file().content)!.block;
const must = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`fixture changed: ${from.slice(0, 50)}`);
  return text.replace(from, () => to);
};
/** The routing block with one more escalation: a very unsure triage brings in a review. */
const withEscalation = () =>
  must(blockOf().replace(/\r\n/g, '\n'), '  escalations:\n', '  escalations:\n    - when: "stages.triage.confidence < 0.3"\n      stages: [code_review]\n      reason: Triage was very unsure, so the change is reviewed\n');
const reflect = (targetDirectory: string, id = `reflect-${Math.random()}`) =>
  manager.get('improver').service.submit({ initiativeId: id, title: `Reflect on ${targetDirectory}`, description: '', requestedBy: 'tester', targetDirectory }, () => {}) as Promise<any>;
const statusOf = async (target: string) => {
  const err = await reflect(target).then(() => undefined, (e) => e);
  return err instanceof ServiceError ? err.status : err ? -1 : undefined;
};

describe('reflecting on a workflow\'s routing', () => {
  it('shows the critic how runs were routed and what escalations added, and keeps what it proposes for review', async () => {
    recordRuns();
    critic = () => ({ change: true, routing: withEscalation(), rationale: 'Very unsure triage reads should bring in a reviewer.' });
    const before = file().content;

    const report = await reflect(`mine/workflows/${WORKFLOW}`);

    expect(asked.map((a) => a.agent)).toEqual(['PipelineAnalystAgent']);
    const prompt = asked[0].prompt;
    expect(prompt).toContain('"devlopement" workflow of the "mine" team');
    expect(prompt).toContain('ENGINEERING_FEATURE: 2 run(s), 1 failed, 1 needed retries, stages added by escalation: ux_ui_design x2');
    expect(prompt).toContain('BUGFIX_OR_QUICK_EDIT: 1 run(s), 0 failed');
    expect(prompt).toContain('[ENGINEERING_FEATURE] Add profile page -> FAILED_EXECUTION (gate failed)');
    expect(prompt).toContain('routing:');
    expect(prompt).toContain('escalations:');

    expect(report.proposal).toMatchObject({ submitted: true, status: 'pending' });
    expect(report.summary).toMatch(/Proposal \d+ for the routing of devlopement in mine is waiting for review/);
    const [proposal] = service.list({ profile: 'mine' });
    expect(proposal).toMatchObject({ level: 2, status: 'pending', target: TARGET, large: true });
    expect(proposal.findings.join(' ')).toMatch(/adds 1 escalation\(s\)/);
    expect(proposal.findings.join(' ')).toMatch(/tried on \d+ requests: \d+ would be classified differently, 0 would gain/);
    expect(proposal.evidence).toMatchObject({ runs: 3 });
    // Only the routing block is in the proposal's diff
    const diff = service.diff(proposal.id);
    expect(diff).toMatchObject({ added: 3, removed: 0 });
    expect(file().content).toBe(before);
    expect(fs.existsSync(ownFile(dir))).toBe(false);
  });

  it('applies on approval as an override in the user profile, and removes it on rollback', async () => {
    recordRuns();
    critic = () => ({ change: true, routing: withEscalation(), rationale: 'More review when triage is unsure.' });
    await reflect(`mine/workflows/${WORKFLOW}`);
    const [proposal] = service.list({ profile: 'mine' });
    const builtinFile = path.join(BUILTIN_PROFILES_DIR, 'godlion', TARGET);
    const builtinBefore = fs.readFileSync(builtinFile, 'utf8');

    const applied = service.approve(proposal.id, 'reviewer');

    expect(applied.status).toBe('applied');
    expect(file()).toMatchObject({ own: true });
    expect(file().content).toContain('Triage was very unsure');
    expect(fs.existsSync(ownFile(dir))).toBe(true);
    expect(manager.profiles.validate('mine').ok).toBe(true);
    expect(fs.readFileSync(builtinFile, 'utf8')).toBe(builtinBefore);

    service.rollback(proposal.id);
    expect(fs.existsSync(ownFile(dir))).toBe(false);
    expect(file()).toMatchObject({ own: false });
    expect(file().content).not.toContain('Triage was very unsure');
  });

  it('refuses a change that would send work down a route with fewer reviews, naming what it would lose', async () => {
    recordRuns();
    critic = () => ({ change: true, routing: must(blockOf().replace(/\r\n/g, '\n'), '  rules:\n', '  rules:\n    - archetype: BUGFIX_OR_QUICK_EDIT\n      when: "true"\n      reason: Everything is a quick edit\n'), rationale: 'Quick edits are cheaper.' });

    const report = await reflect(`mine/workflows/${WORKFLOW}`);

    expect(report.proposal).toMatchObject({ submitted: false, status: 'invalid' });
    expect(report.summary).toMatch(/did not pass the rules/);
    const [proposal] = service.list({ profile: 'mine', status: 'invalid' });
    expect(proposal.findings.join('\n')).toMatch(/Audit the app for hardcoded credential leaks.*would lose stage/);
    // The quick-edit route keeps its approval rule, so what is lost here is reviews, not the gate
    expect(proposal.findings.join('\n')).not.toMatch(/Co-CEO approval gate/);
    expect(service.list({ status: 'pending' })).toEqual([]);
    expect(() => service.approve(proposal.id)).toThrow(/only a pending one/);
  });

  it('refuses a change that removes an escalation, however the critic words it', async () => {
    recordRuns();
    critic = () => ({ change: true, routing: must(blockOf().replace(/\r\n/g, '\n'), "stages.triage.risk == 'high'", "stages.triage.risk == 'never'"), rationale: 'Too many approvals.' });

    const report = await reflect(`mine/workflows/${WORKFLOW}`);

    expect(report.proposal.status).toBe('invalid');
    expect(service.list({ status: 'invalid' })[0].findings.join(' ')).toMatch(/escalations may only be added/);
  });

  it('keeps a reply that is not just the routing block as invalid, as it came', async () => {
    recordRuns();
    const wholeFile = file().content.replace(/\r\n/g, '\n');
    critic = () => ({ change: true, routing: wholeFile, rationale: 'Here is everything.' });

    const report = await reflect(`mine/workflows/${WORKFLOW}`);

    expect(report.proposal.status).toBe('invalid');
    const [proposal] = service.list({ status: 'invalid' });
    expect(proposal.findings[0]).toMatch(/must start with the "routing:" line/);
    expect(proposal.newContent).toBe(wholeFile);
    expect(file().content.replace(/\r\n/g, '\n')).toBe(wholeFile);
  });

  it('asks the model nothing when there are no runs, and keeps nothing when the critic declines', async () => {
    critic = () => ({ change: false, routing: '', rationale: 'x' });
    const empty = await reflect(`mine/workflows/${WORKFLOW}`);
    expect(asked).toEqual([]);
    expect(empty.summary).toMatch(/No runs of mine have been recorded/);

    recordRuns();
    critic = () => ({ change: false, routing: '', rationale: 'Too few runs to show a pattern.' });
    const declined = await reflect(`mine/workflows/${WORKFLOW}`);
    expect(declined.summary).toMatch(/found nothing worth changing in the routing of devlopement/);
    expect(service.list()).toEqual([]);
  });

  it('still reflects on an agent prompt when the target is an agent', async () => {
    recordRuns();
    critic = () => ({ change: false, newContent: '', rationale: 'No pattern.' });
    const report = await reflect('mine/triage');
    expect(asked.map((a) => a.agent)).toEqual(['SelfCriticAgent']);
    expect(report.summary).toMatch(/found nothing worth changing in agents\/triage\.md/);
  });

  it.each([
    [`godlion/workflows/${WORKFLOW}`, 409], // built-in: not changed in place
    [`improver/workflows/reflect`, 409], // the improver is never a target
    [`nobody/workflows/${WORKFLOW}`, 404],
    ['mine/workflows/nope', 404],
    ['mine/workflows/Bad_Name', 400],
  ])('refuses the target "%s"', async (target, status) => {
    critic = () => ({ change: false, routing: '', rationale: 'x' });
    expect(await statusOf(target)).toBe(status);
    expect(asked).toEqual([]);
  });
});
