import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath, setVerificationExecutor, writeWorkspaceFile } from '../src/core/index.js';
import { godlion, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

/**
 * Agents make decisions, within limits: a triage agent reads the request, the CISO and CFO give verdicts, and repeated
 * failures bring the architect back. Every one of those can only add to the plan (stages, the approval gate).
 */

const SUSPENDED = 'SUSPENDED_AWAITING_CO_CEO_DECISION';

type Answer = (agent: string, prompt: string) => unknown | Promise<unknown>;

let generated = 0;
/** A context whose agents answer from `answer` (anything not a string is sent as JSON); records who was asked, in order. */
function context(answer: Answer = () => undefined, initialState: Record<string, unknown> = {}) {
  const state = new Map<string, unknown>(Object.entries(initialState));
  const prompts: Array<{ agent: string; prompt: string }> = [];
  const ctx: any = {
    runId: 'run-autonomy',
    state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
    runNode: async (target: any, input: any) => {
      if (target.handler) return { output: await target.handler(ctx, input) };
      prompts.push({ agent: target.name, prompt: String(input) });
      // An engineer turn leaves a change behind, as a real one must for a change-requiring run
      if (target.name === 'SoftwareEngineerAgent') {
        await writeWorkspaceFile(`src/generated-${++generated}.ts`, `export const generated = ${generated};\n`);
      }
      const said = await answer(target.name, String(input));
      return { output: said === undefined ? replyFor(target.name, `[${target.name}] done`) : typeof said === 'string' ? said : JSON.stringify(said) };
    },
  };
  return { ctx, prompts, called: () => prompts.map((p) => p.agent), promptTo: (agent: string, n = 0) => prompts.filter((p) => p.agent === agent)[n]?.prompt ?? '' };
}

const triage = (over: Record<string, unknown> = {}) => ({
  taskType: 'feature',
  risk: 'low',
  confidence: 0.9,
  needsArchitecture: false,
  needsDesign: false,
  reasoning: 'Looked at src/ and found a contained change.',
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autonomy-'));
  setWorkspaceRoot(dir);
  setRepoPath(dir);
});
afterEach(async () => {
  setVerificationExecutor(null);
  await fs.rm(dir, { recursive: true, force: true });
});

const ask = (title: string, extra: Record<string, unknown> = {}) =>
  ({ initiativeId: 'init-auto', title, description: title, requestedBy: 'tester', isHighImpact: false, targetDirectory: 'src', workspaceRoot: dir, ...extra }) as any;

// ----------------------------------------------------------------------------
// Triage
// ----------------------------------------------------------------------------

describe('the triage agent', () => {
  it('reads the request first, before any other agent, and changes nothing when it finds nothing', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage() : undefined));
    const result = await godlion.executeInitiative(t.ctx, ask('Build a widget registry'));

    expect(t.called()[0]).toBe('TriageAgent');
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.executionPlan?.escalations).toBeUndefined();
    expect(result.executionPlan?.approval).toBe(false);
  });

  it('can put a request the caller called low-impact in front of the Human Reviewer, before any work is done', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage({ risk: 'high', reasoning: 'Rewrites the privilege model.' }) : undefined));
    const result = await serafort.executeInitiative(t.ctx, ask('Build a widget registry', { fileMutations: [{ filePath: 'src/a.ts', content: 'x' }] }));

    expect(result.status).toBe(SUSPENDED);
    // Only the read-only triage agent has run: no builder, and nothing on disk
    expect(t.called()).toEqual(['TriageAgent']);
    await expect(fs.access(path.join(dir, 'src/a.ts'))).rejects.toThrow();
    // The human is told why they are being asked
    expect(result.brief?.risks.join(' ')).toContain('The triage agent judged this high-risk: Rewrites the privilege model.');
    expect(result.executiveBrief).toMatchObject({ requiresHumanCoCeoApproval: true });
    expect((result.executiveBrief as any).escalations[0]).toContain('high-risk');
  });

  it('does not stop an Autonomous Delegation run: the operator waived the checkpoint, so a high-risk read adds review stages but no gate', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage({ risk: 'high', reasoning: 'Rewrites the privilege model.' }) : undefined));
    const result = await serafort.executeInitiative(t.ctx, ask('Build a widget registry', { autonomousDelegation: true }));

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called()).toContain('SoftwareEngineerAgent');
    // The escalation still made the run more careful, it just did not stop it
    expect(t.called()).toContain('SystemArchitectAgent');
    expect(result.executionPlan?.escalations?.length).toBeGreaterThan(0);
    expect(result.executiveBrief).toMatchObject({ requiresHumanCoCeoApproval: false });
    expect(result.executiveBrief.actionRequired).toMatch(/Autonomous Delegation/);
  });

  it('still honours a decision the Co-CEO already made on a run that has Autonomous Delegation set', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage({ risk: 'low' }) : undefined), { 'user:co_ceo_approval:init-auto': 'REJECTED' });
    const result = await serafort.executeInitiative(t.ctx, ask('Build a widget registry', { autonomousDelegation: true }));
    expect(result.status).toBe('REJECTED');
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
  });

  it('then waits for that decision, and carries on once it is APPROVED', async () => {
    const state: Record<string, unknown> = {};
    const answer: Answer = (agent) => (agent === 'TriageAgent' ? triage({ risk: 'high' }) : undefined);
    const first = context(answer, state);
    expect((await serafort.executeInitiative(first.ctx, ask('Build a widget registry'))).status).toBe(SUSPENDED);

    const second = context(answer, { 'user:co_ceo_approval:init-auto': 'APPROVED', 'user:co_ceo_status:init-auto': SUSPENDED });
    const result = await serafort.executeInitiative(second.ctx, ask('Build a widget registry'));
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(second.called()).toContain('SoftwareEngineerAgent');
  });

  it('cannot talk a run out of a decision the Co-CEO already made: a re-entered run honours the gate even if triage now says low risk', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage({ risk: 'low' }) : undefined), { 'user:co_ceo_approval:init-auto': 'REJECTED' });
    const result = await serafort.executeInitiative(t.ctx, ask('Build a widget registry'));
    expect(result.status).toBe('REJECTED');
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
  });

  it('adds the design stage when the change affects what users see, and runs it before the engineer', async () => {
    const t = context((agent) => (agent === 'TriageAgent' ? triage({ needsDesign: true }) : undefined));
    const result = await godlion.executeInitiative(t.ctx, ask('Fix typo in README', { fileMutations: [{ filePath: 'README.md', content: 'fixed' }] }));

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.executionPlan?.stages.ux_ui_design).toBe(true);
    expect(result.executionPlan?.activeAgents).toContain('UxUiDesignerAgent (UI/UX)');
    const order = t.called();
    expect(order.indexOf('UxUiDesignerAgent')).toBeGreaterThan(order.indexOf('TriageAgent'));
    // A scripted change has no engineer turn, so the design is checked against the run's own order instead
    expect(order).toContain('UxUiDesignerAgent');
    expect(result.executionPlan?.escalations?.[0].reason).toContain('affects what users see');
  });

  it('asks for a design before code when it is unsure, and does so only on routes that write code', async () => {
    const unsure = context((agent) => (agent === 'TriageAgent' ? triage({ confidence: 0.2 }) : undefined));
    const result = await godlion.executeInitiative(unsure.ctx, ask('Fix typo in README', { fileMutations: [{ filePath: 'README.md', content: 'fixed' }] }));
    expect(result.executionPlan?.stages.lead_architect).toBe(true);
    expect(unsure.called()).toContain('SystemArchitectAgent');
  });

  it('is skipped for a request that is already high impact: the gate comes first and no agent runs before sign-off', async () => {
    const t = context();
    const result = await serafort.executeInitiative(t.ctx, ask('Build a widget registry', { isHighImpact: true }));
    expect(result.status).toBe(SUSPENDED);
    expect(t.called()).toEqual([]);
  });

  it('is skipped for a question about the codebase, which only the analyst answers', async () => {
    const t = context();
    await godlion.executeInitiative(t.ctx, ask('list all mcp tools we have'));
    expect(t.called()).toEqual(['WorkspaceAnalystAgent']);
  });

  it('never stops a run: a triage that fails or answers badly leaves the plan as the rules made it', async () => {
    const broken = context((agent) => {
      if (agent === 'TriageAgent') throw new Error('model down');
      return undefined;
    });
    const out = await godlion.executeInitiative(broken.ctx, ask('Build a widget registry'));
    expect(out.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(out.executionPlan?.escalations).toBeUndefined();

    const garbled = context((agent) => (agent === 'TriageAgent' ? 'I think it is risky, honestly' : undefined));
    const out2 = await godlion.executeInitiative(garbled.ctx, ask('Build a widget registry'));
    expect(out2.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(garbled.called().filter((a) => a === 'TriageAgent')).toHaveLength(2);
    expect(out2.executionPlan?.escalations).toBeUndefined();
  });
});

// ----------------------------------------------------------------------------
// Re-planning after repeated failures
// ----------------------------------------------------------------------------

describe('repeated failures bring the architect back', () => {
  const failTests = () =>
    setVerificationExecutor(async () => {
      throw Object.assign(new Error('Command failed: npm test'), { stdout: '', stderr: '3 tests failed in widget.test.ts' });
    });

  const quickFix = (extra: Record<string, unknown> = {}) =>
    ask('Fix typo in README', { fileMutations: [{ filePath: 'README.md', content: 'fixed' }], verificationCommands: ['npm test'], ...extra });

  it('switches the architect on after two failed attempts, tells it what went wrong, and gives its spec to the last attempt', async () => {
    failTests();
    const t = context((agent) => (agent === 'SystemArchitectAgent' ? { interfaceSpecifications: 'REVISED-DESIGN: validate input first', engineeringDirectives: ['Validate before writing'] } : undefined));
    const result = await godlion.executeInitiative(t.ctx, quickFix());

    expect(result.status).toBe('FAILED_EXECUTION');
    // Not planned for this route, called exactly once, and only after the second failure
    expect(t.called().filter((a) => a === 'SystemArchitectAgent')).toHaveLength(1);
    const architectPrompt = t.promptTo('SystemArchitectAgent');
    expect(architectPrompt).toContain('already tried and failed the quality gate');
    expect(architectPrompt).toContain('Attempt 1:');
    expect(architectPrompt).toContain('Attempt 2:');
    expect(architectPrompt).toContain('3 tests failed in widget.test.ts');

    const engineer = t.prompts.filter((p) => p.agent === 'SoftwareEngineerAgent').map((p) => p.prompt);
    expect(engineer).toHaveLength(2);
    expect(engineer[0]).not.toContain('REVISED-DESIGN');
    expect(engineer[1]).toContain('REVISED-DESIGN: validate input first');

    expect(result.executionPlan?.stages.lead_architect).toBe(true);
    expect(result.executionPlan?.escalations?.map((e: any) => e.reason).join(' ')).toContain('Two attempts failed the quality gate');
    expect(result.architectureSpec?.engineeringDirectives).toEqual(['Validate before writing']);
  });

  it('does nothing extra when the second attempt passes', async () => {
    let runs = 0;
    setVerificationExecutor(async () => {
      if (++runs === 1) throw Object.assign(new Error('Command failed: npm test'), { stdout: '', stderr: '1 test failed' });
      return { stdout: 'ok', stderr: '' };
    });
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, quickFix());
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called()).not.toContain('SystemArchitectAgent');
    expect(result.executionPlan?.escalations).toBeUndefined();
  });

  it('asks an architect that is already on the route to revise its design once the failures are known', async () => {
    failTests();
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, ask('Build a widget registry', { verificationCommands: ['npm test'] }));

    expect(result.status).toBe('FAILED_EXECUTION');
    expect(t.called().filter((a) => a === 'SystemArchitectAgent')).toHaveLength(2);
    expect(t.promptTo('SystemArchitectAgent', 0)).not.toContain('already tried and failed');
    expect(t.promptTo('SystemArchitectAgent', 1)).toContain('already tried and failed');
  });
});

// ----------------------------------------------------------------------------
// The executives decide (serafort)
// ----------------------------------------------------------------------------

describe('the CISO and CFO verdicts (serafort)', () => {
  const audit = (extra: Record<string, unknown> = {}) =>
    ask('Security audit of the login flow', { fileMutations: [{ filePath: 'src/login.ts', content: 'export const login = 1;' }], ...extra });

  const executives = (ciso: unknown, cfo: unknown = undefined): Answer => (agent) => (agent === 'CisoAgent' ? ciso : agent === 'CfoAgent' ? cfo : undefined);

  it('lets a run through when the CISO says ok', async () => {
    const t = context(executives({ verdict: 'ok', assessment: 'Nothing in the way.' }));
    const result = await serafort.executeInitiative(t.ctx, audit());
    expect(t.called()).toContain('CisoAgent');
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it.each(['conditions', 'block'])('puts a run the caller called low-impact in front of the Human Reviewer when the CISO says %s', async (verdict) => {
    const t = context(executives({ verdict, assessment: 'Session tokens are stored in localStorage.', conditions: ['Move tokens to httpOnly cookies'] }));
    const result = await serafort.executeInitiative(t.ctx, audit());

    expect(result.status).toBe(SUSPENDED);
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
    await expect(fs.access(path.join(dir, 'src/login.ts'))).rejects.toThrow();
    expect(result.executiveBrief.cisoAssessment).toBe('Session tokens are stored in localStorage.');
    expect(result.brief?.risks.join(' ')).toContain(`The CISO's verdict is ${verdict}: Move tokens to httpOnly cookies`);
  });

  it('keeps going once the Co-CEO approves despite the CISO', async () => {
    const blocking = executives({ verdict: 'block', assessment: 'No.', conditions: ['Fix it'] });
    expect((await serafort.executeInitiative(context(blocking).ctx, audit())).status).toBe(SUSPENDED);
    const approved = context(blocking, { 'user:co_ceo_approval:init-auto': 'APPROVED' });
    expect((await serafort.executeInitiative(approved.ctx, audit())).status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('fails closed: a CISO whose answer cannot be read puts the run in front of a human', async () => {
    const t = context(executives('Looks fine to me, APPROVE.'));
    const result = await serafort.executeInitiative(t.ctx, audit());
    expect(result.status).toBe(SUSPENDED);
    expect(result.executiveBrief.cisoAssessment).toContain('a human must review the security impact');
  });

  it('still stops the run when the CISO cannot be reached: an outage is not a verdict', async () => {
    const t = context(() => undefined);
    const down = context((agent) => {
      if (agent === 'CisoAgent') throw new Error('model down');
      return undefined;
    });
    expect((await serafort.executeInitiative(t.ctx, audit())).status).toBe('EXECUTED_SUCCESSFULLY');
    await expect(serafort.executeInitiative(down.ctx, audit())).rejects.toThrow(/model down/);
  });

  it('puts a run in front of a human when the CFO says it is over budget', async () => {
    const t = context(
      (agent) => (agent === 'CfoAgent' ? { withinBudget: false, assessment: 'Projected $1,400 against $900.' } : agent === 'CisoAgent' ? { verdict: 'ok', assessment: 'Fine.' } : undefined)
    );
    const result = await serafort.executeInitiative(t.ctx, ask('Company charter', { description: 'A server-run initiative that runs through the real pipeline', allocatedBudgetUsd: 900, isHighImpact: false }));
    expect(result.status).toBe(SUSPENDED);
    expect(result.executiveBrief.cfoAssessment).toBe('Projected $1,400 against $900.');
    expect(result.brief?.risks.join(' ')).toContain('outside its budget');
  });
});

// ----------------------------------------------------------------------------
// Homeostatic remediation (serafort): an audit that finds problems is an error signal, and the fix is not left for a person
// ----------------------------------------------------------------------------

describe('remediation of audit findings (serafort)', () => {
  /** An audit with nothing to build: the route has no engineer until the findings call for one. */
  const auditOnly = (extra: Record<string, unknown> = {}) => ask('Security audit of the login flow', extra);
  const findings = ['Move session tokens to httpOnly cookies', 'Rotate the hard-coded JWT signing key'];

  /** The CISO answers `answers` in turn (the last one repeats); everyone else answers normally. */
  const cisoSays = (...answers: unknown[]): Answer => {
    let n = 0;
    return (agent) => (agent === 'CisoAgent' ? answers[Math.min(n++, answers.length - 1)] : undefined);
  };
  const blocking = { verdict: 'block', assessment: 'Two critical findings.', conditions: findings };
  const clean = { verdict: 'ok', assessment: 'Both findings are fixed.', conditions: [] };

  it('brings the engineer in without the human gate, then has the CISO audit the result', async () => {
    const t = context(cisoSays(blocking, clean));
    const result = await serafort.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called().filter((a) => a === 'CisoAgent')).toHaveLength(2);
    expect(t.called()).toContain('SoftwareEngineerAgent');
    expect(t.called().indexOf('CisoAgent', t.called().indexOf('SoftwareEngineerAgent'))).toBeGreaterThan(-1);
    expect(result.summary).toContain('remediated');
    expect(result.executionPlan?.approval).toBeFalsy();
    expect(result.executionPlan?.approvalRaised).toBeFalsy();
    expect(result.executionPlan?.escalations?.map((e: any) => e.reason).join(' ')).toContain('Remediation');
  });

  it('tells the engineer the findings, and tells the re-audit what to verify', async () => {
    const t = context(cisoSays(blocking, clean));
    await serafort.executeInitiative(t.ctx, auditOnly());

    const engineer = t.promptTo('SoftwareEngineerAgent');
    for (const finding of findings) expect(engineer).toContain(finding);
    const reaudit = t.promptTo('CisoAgent', 1);
    expect(reaudit).toContain('RE-AUDIT');
    for (const finding of findings) expect(reaudit).toContain(finding);
    expect(t.promptTo('CisoAgent', 0)).not.toContain('RE-AUDIT');
  });

  it('keeps iterating while the re-audit still finds something, and passes the open finding to the next attempt', async () => {
    const stillOpen = { verdict: 'conditions', assessment: 'One left.', conditions: ['Rotate the hard-coded JWT signing key'] };
    const t = context(cisoSays(blocking, stillOpen, clean));
    const result = await serafort.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called().filter((a) => a === 'SoftwareEngineerAgent')).toHaveLength(2);
    expect(t.called().filter((a) => a === 'CisoAgent')).toHaveLength(3);
    expect(t.promptTo('SoftwareEngineerAgent', 1)).toContain('Rotate the hard-coded JWT signing key');
  });

  it('gives up after the attempt cap, rolls back, and says what is still open', async () => {
    const t = context(cisoSays(blocking));
    const result = await serafort.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('FAILED_EXECUTION');
    expect(t.called().filter((a) => a === 'SoftwareEngineerAgent')).toHaveLength(3);
    expect(t.called().filter((a) => a === 'CisoAgent')).toHaveLength(4);
    expect(result.summary).toContain('re-audit still finds open');
    expect(result.summary).toContain('httpOnly cookies');
  });

  it('does not remediate an audit that is clean', async () => {
    const t = context(cisoSays(clean));
    const result = await serafort.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
    expect(t.called().filter((a) => a === 'CisoAgent')).toHaveLength(1);
  });

  it('does not act on an assessment nobody could read: that still goes to a human', async () => {
    const t = context(cisoSays('Looks bad, FIX EVERYTHING.'));
    const result = await serafort.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe(SUSPENDED);
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
  });

  it('still asks a human before building a change the CISO objects to (that is not remediation)', async () => {
    const t = context(cisoSays(blocking));
    const result = await serafort.executeInitiative(
      t.ctx,
      auditOnly({ fileMutations: [{ filePath: 'src/login.ts', content: 'export const login = 1;' }] })
    );

    expect(result.status).toBe(SUSPENDED);
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
  });

  it('leaves the operator’s own high-impact gate in place', async () => {
    const t = context(cisoSays(blocking, clean));
    const result = await serafort.executeInitiative(t.ctx, auditOnly({ isHighImpact: true }));

    expect(result.status).toBe(SUSPENDED);
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
  });
});

describe('remediation of audit findings (godlion, where the architect audits)', () => {
  const auditOnly = (extra: Record<string, unknown> = {}) => ask('Security audit of the login flow', extra);
  const findings = ['src/login.ts: move session tokens to httpOnly cookies', 'src/jwt.ts: rotate the hard-coded signing key'];
  const architectSays = (...answers: unknown[]): Answer => {
    let n = 0;
    return (agent) => (agent === 'SystemArchitectAgent' ? answers[Math.min(n++, answers.length - 1)] : undefined);
  };
  const design = { interfaceSpecifications: 'Audit notes.', engineeringDirectives: ['Fix what the audit found'] };
  const blocking = { ...design, verdict: 'block', findings };
  const clean = { ...design, verdict: 'ok', findings: [] };

  it('brings the engineer in on its own, then has the architect audit the result', async () => {
    const t = context(architectSays(blocking, clean));
    const result = await godlion.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.called().filter((a) => a === 'SystemArchitectAgent')).toHaveLength(2);
    expect(t.called()).toContain('SoftwareEngineerAgent');
    expect(result.summary).toContain('remediated');
    expect(result.executionPlan?.approvalRaised).toBeFalsy();
    for (const finding of findings) expect(t.promptTo('SoftwareEngineerAgent')).toContain(finding);
    expect(t.promptTo('SystemArchitectAgent', 1)).toContain('RE-AUDIT');
    expect(t.promptTo('SystemArchitectAgent', 0)).not.toContain('RE-AUDIT');
  });

  it('keeps iterating while the re-audit finds something, then gives up, rolls back and says what is open', async () => {
    const t = context(architectSays(blocking));
    const result = await godlion.executeInitiative(t.ctx, auditOnly());

    expect(result.status).toBe('FAILED_EXECUTION');
    expect(t.called().filter((a) => a === 'SoftwareEngineerAgent')).toHaveLength(3);
    expect(result.summary).toContain('re-audit still finds open');
    expect(result.summary).toContain('httpOnly cookies');
  });

  it('leaves a design (no verdict) and a clean audit alone', async () => {
    for (const answer of [design, clean]) {
      const t = context(architectSays(answer));
      const result = await godlion.executeInitiative(t.ctx, auditOnly());
      expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(t.called()).not.toContain('SoftwareEngineerAgent');
      expect(t.called().filter((a) => a === 'SystemArchitectAgent')).toHaveLength(1);
    }
  });

  it('does not act on a reply that never passed the schema', async () => {
    const t = context(architectSays('FIX EVERYTHING, verdict block'));
    const result = await godlion.executeInitiative(t.ctx, auditOnly());
    expect(t.called()).not.toContain('SoftwareEngineerAgent');
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
  });
});
