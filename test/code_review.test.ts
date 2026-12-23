import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile, beginWorkspaceJournal, endWorkspaceJournal } from '../src/core/index.js';
import { collectDiff, reviewFindings, reviewNotes } from '../src/core/app/review.js';
import { ReviewVerdictSchema } from '../src/core/app/handoffs.js';
import { godlion, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

// ----------------------------------------------------------------------------
// From a verdict to findings
// ----------------------------------------------------------------------------

describe('what a review obliges the engineer to fix', () => {
  it('fails the attempt for each unmet criterion and each blocking finding, naming the evidence and the file', () => {
    const findings = reviewFindings({
      reviewed: true,
      verdict: 'changes_requested',
      summary: 'Not done.',
      criteria: [
        { criterion: 'Names are unique', met: false, evidence: 'register() in src/registry.ts overwrites' },
        { criterion: 'Widgets can be listed', met: true, evidence: 'list() exists' },
      ],
      findings: [
        { severity: 'blocking', file: 'src/registry.ts', issue: 'register() mutates the shared map without a lock' },
        { severity: 'note', file: 'src/registry.ts', issue: 'Consider a clearer name' },
      ],
    });
    expect(findings).toEqual([
      'Acceptance criterion not met: Names are unique (register() in src/registry.ts overwrites)',
      'Review: src/registry.ts: register() mutates the shared map without a lock',
    ]);
  });

  it('keeps advice out of the findings but hands it on', () => {
    const review = { reviewed: true, verdict: 'approve' as const, findings: [{ severity: 'note', file: 'a.ts', issue: 'Could be shorter' }] };
    expect(reviewFindings(review)).toEqual([]);
    expect(reviewNotes(review)).toEqual(['a.ts: Could be shorter']);
  });

  it('still fails an attempt whose verdict is changes_requested without saying why, using the summary', () => {
    expect(reviewFindings({ reviewed: true, verdict: 'changes_requested', summary: 'The change misses the point.' })).toEqual([
      'Review requested changes: The change misses the point.',
    ]);
  });

  it('fails an attempt with an unmet criterion even when the reviewer says approve: a criterion is a fact, not an opinion', () => {
    expect(reviewFindings({ reviewed: true, verdict: 'approve', criteria: [{ criterion: 'It logs', met: false, evidence: 'no logging' }] })).toHaveLength(1);
  });

  it('has nothing to say about a review that did not happen', () => {
    for (const review of [undefined, null, { reviewed: false, verdict: 'skipped' as const, summary: 'x' }]) {
      expect(reviewFindings(review)).toEqual([]);
      expect(reviewNotes(review)).toEqual([]);
    }
  });

  it('is a schema the reviewer can answer: criteria and findings are optional, severity is constrained', () => {
    expect(ReviewVerdictSchema.safeParse({ verdict: 'approve', summary: 'Fine.' }).success).toBe(true);
    expect(ReviewVerdictSchema.safeParse({ verdict: 'maybe', summary: 'Fine.' }).success).toBe(false);
    expect(ReviewVerdictSchema.safeParse({ verdict: 'approve', summary: 'x', findings: [{ severity: 'loud', issue: 'y' }] }).success).toBe(false);
  });
});

// ----------------------------------------------------------------------------
// The diff the reviewer is given
// ----------------------------------------------------------------------------

describe('the diff handed to the reviewer', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-diff-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('is empty when the run has changed nothing, or there is no journal at all', async () => {
    expect(await collectDiff()).toMatchObject({ empty: true, files: [], text: '' });
    const journal = beginWorkspaceJournal();
    try {
      expect(await collectDiff()).toMatchObject({ empty: true });
    } finally {
      endWorkspaceJournal(journal);
    }
  });

  it('is what the run actually changed, with paths relative to the workspace, and never carries a credential', async () => {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    const journal = beginWorkspaceJournal();
    try {
      await writeWorkspaceFile('src/a.ts', 'export const a = 2;\n');
      await writeWorkspaceFile('src/b.ts', `const key = 'sk-${'a1b2c3d4e5f6g7h8i9j0'}';\n`);

      const diff = await collectDiff();
      expect(diff.empty).toBe(false);
      expect(diff.files).toEqual(['src/a.ts', 'src/b.ts']);
      expect(diff.text).toContain('--- a/src/a.ts');
      expect(diff.text).toContain('-export const a = 1;\n+export const a = 2;');
      expect(diff.text).toContain('--- /dev/null\n+++ b/src/b.ts');
      expect(diff.text).not.toContain('a1b2c3d4e5f6g7h8i9j0');
      expect(diff).toMatchObject({ addedLines: 2, removedLines: 1, truncated: false });
    } finally {
      endWorkspaceJournal(journal);
    }
  });

  it('is cut to a size a prompt can hold, and says so', async () => {
    const journal = beginWorkspaceJournal();
    try {
      for (let i = 0; i < 8; i++) await writeWorkspaceFile(`src/big${i}.ts`, Array.from({ length: 400 }, (_, n) => `export const v${n} = ${n};`).join('\n'));
      const diff = await collectDiff(20_000);
      expect(diff.truncated).toBe(true);
      expect(diff.text.length).toBeLessThan(25_000);
      expect(diff.files).toHaveLength(8);
    } finally {
      endWorkspaceJournal(journal);
    }
  });
});

// ----------------------------------------------------------------------------
// In the pipeline
// ----------------------------------------------------------------------------

const PASSING_BUT_FOR = { criterion: 'Widgets are registered by name', met: false, evidence: 'src/widget.ts registers nothing' };

describe('the reviewer in the godlion pipeline', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-run-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  type Answer = (agent: string, prompt: string, nth: number) => unknown | Promise<unknown>;

  /** Each engineer pass writes different bytes, so a second run in the same folder is not an accidental no-op. */
  let writeSeq = 0;
  /** Agents answer from `answer` (JSON for objects); the engineer, when asked, writes `engineerWrites[nth]`. */
  function context(answer: Answer = () => undefined, engineerWrites: string[] = ['export const widgets = {};\n']) {
    const state = new Map<string, unknown>();
    const prompts: Array<{ agent: string; prompt: string }> = [];
    const seen = new Map<string, number>();
    const ctx: any = {
      runId: 'run-review',
      state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
      runNode: async (target: any, input: any) => {
        if (target.handler) return { output: await target.handler(ctx, input) };
        const name: string = target.name;
        const nth = seen.get(name) ?? 0;
        seen.set(name, nth + 1);
        prompts.push({ agent: name, prompt: String(input) });
        if (name === 'SoftwareEngineerAgent' && engineerWrites.length > 0) {
          const content = `${engineerWrites[Math.min(nth, engineerWrites.length - 1)]}// write ${++writeSeq}\n`;
          await writeWorkspaceFile('src/widget.ts', content);
        }
        const said = await answer(name, String(input), nth);
        return { output: said === undefined ? replyFor(name, `[${name}] done`) : typeof said === 'string' ? said : JSON.stringify(said) };
      },
    };
    return { ctx, prompts, count: (agent: string) => prompts.filter((p) => p.agent === agent).length, promptTo: (agent: string, n = 0) => prompts.filter((p) => p.agent === agent)[n]?.prompt ?? '' };
  }

  const prd = { executiveSummary: 'A registry.', userStories: ['As a dev I register widgets'], acceptanceCriteria: ['Widgets are registered by name'] };
  const ask = (title = 'Build a widget registry', extra: Record<string, unknown> = {}) =>
    ({ initiativeId: 'init-review', title, description: title, requestedBy: 'tester', isHighImpact: false, targetDirectory: 'src', workspaceRoot: dir, ...extra }) as any;

  it('reads the real diff against the criteria the PM wrote, and lets an approved change through', async () => {
    const t = context((agent) => (agent === 'ProductManagerAgent' ? prd : undefined));
    const result = await godlion.executeInitiative(t.ctx, ask());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    const prompt = t.promptTo('CodeReviewerAgent');
    expect(prompt).toContain('- Widgets are registered by name');
    expect(prompt).toContain('+++ b/src/widget.ts');
    expect(prompt).toContain('+export const widgets = {};');
    expect(prompt).toContain('Files changed: src/widget.ts');
    expect(result.qualityGateResult).toMatchObject({ reviewVerdict: 'approve', passed: true });
  });

  it('sends the engineer back with the unmet criterion, and lets the run through once it is met', async () => {
    const t = context(
      (agent, _prompt, nth) => {
        if (agent === 'ProductManagerAgent') return prd;
        if (agent === 'CodeReviewerAgent') {
          return nth === 0
            ? { verdict: 'changes_requested', summary: 'Nothing is registered.', criteria: [PASSING_BUT_FOR], findings: [] }
            : { verdict: 'approve', summary: 'Now it registers.', criteria: [{ criterion: 'Widgets are registered by name', met: true, evidence: 'register() in src/widget.ts' }], findings: [] };
        }
        return undefined;
      },
      ['export const widgets = {};\n', 'export const widgets = {};\nexport const register = (n: string) => n;\n']
    );
    const result = await godlion.executeInitiative(t.ctx, ask());

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.count('CodeReviewerAgent')).toBe(2);
    // The second engineer pass is told what the reviewer found, and the reviewer then sees the improved file
    expect(t.promptTo('SoftwareEngineerAgent', 1)).toContain('Acceptance criterion not met: Widgets are registered by name (src/widget.ts registers nothing)');
    expect(t.promptTo('CodeReviewerAgent', 1)).toContain('+export const register = (n: string) => n;');
    expect(await fs.readFile(path.join(dir, 'src/widget.ts'), 'utf-8')).toContain('register');
  });

  it('fails the run, and rolls it back, when the reviewer will not approve it after the attempts are used', async () => {
    const t = context((agent) =>
      agent === 'CodeReviewerAgent'
        ? { verdict: 'changes_requested', summary: 'No.', findings: [{ severity: 'blocking', file: 'src/widget.ts', issue: 'registry ignores duplicate names' }] }
        : undefined
    );
    const result = await godlion.executeInitiative(t.ctx, ask());

    expect(result.status).toBe('FAILED_EXECUTION');
    expect(t.count('CodeReviewerAgent')).toBe(2);
    expect(result.qualityGateResult?.findings.join(' ')).toContain('Review: src/widget.ts: registry ignores duplicate names');
    expect(result.qualityGateResult).toMatchObject({ reviewVerdict: 'changes_requested', passed: false });
    await expect(fs.access(path.join(dir, 'src/widget.ts'))).rejects.toThrow();
  });

  it('does not fail a run over advice: notes are reported, not enforced', async () => {
    const t = context((agent) =>
      agent === 'CodeReviewerAgent' ? { verdict: 'approve', summary: 'Fine.', findings: [{ severity: 'note', file: 'src/widget.ts', issue: 'The name could be clearer' }] } : undefined
    );
    const result = await godlion.executeInitiative(t.ctx, ask());
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.qualityGateResult?.reviewNotes).toEqual(['src/widget.ts: The name could be clearer']);
  });

  it('judges the attempt without it when the reviewer fails or cannot give a valid review', async () => {
    const down = context((agent) => {
      if (agent === 'CodeReviewerAgent') throw new Error('model down');
      return undefined;
    });
    const out = await godlion.executeInitiative(down.ctx, ask());
    expect(out.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(out.qualityGateResult?.reviewVerdict).toBe('skipped');

    const garbled = context((agent) => (agent === 'CodeReviewerAgent' ? 'Looks great to me!' : undefined));
    const out2 = await godlion.executeInitiative(garbled.ctx, ask());
    expect(out2.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(out2.qualityGateResult?.reviewVerdict).toBe('skipped');
  });

  it('is not asked when the engineer changed nothing; the empty-diff gate fails the run instead', async () => {
    const t = context(() => undefined, []);
    const result = await godlion.executeInitiative(t.ctx, ask());
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(result.qualityGateResult?.findings.join(' ')).toContain('No files were changed');
    expect(t.count('CodeReviewerAgent')).toBe(0);
    expect(result.qualityGateResult?.reviewVerdict).toBe('skipped');
  });

  it('is not asked when the change was refused by policy before anything was written', async () => {
    const t = context();
    const result = await godlion.executeInitiative(t.ctx, ask('Build a widget registry', { fileMutations: [{ filePath: 'certs/server.pem', content: 'x' }] }));
    expect(result.status).toBe('FAILED_EXECUTION');
    expect(t.count('CodeReviewerAgent')).toBe(0);
  });

  it('is left out of a quick fix, and brought in when triage sees more than low risk', async () => {
    const quick = ask('Fix typo in README', { fileMutations: [{ filePath: 'README.md', content: 'fixed' }] });
    const plain = context();
    const out = await godlion.executeInitiative(plain.ctx, quick);
    expect(out.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(plain.count('CodeReviewerAgent')).toBe(0);

    const risky = context((agent) =>
      agent === 'TriageAgent' ? { taskType: 'bugfix', risk: 'medium', confidence: 0.9, needsArchitecture: false, needsDesign: false, reasoning: 'Touches shared docs tooling.' } : undefined
    );
    // Different bytes: rewriting identical content changes nothing, and there would be nothing to review
    const out2 = await godlion.executeInitiative(risky.ctx, ask('Fix typo in README', { fileMutations: [{ filePath: 'README.md', content: 'fixed properly' }] }));
    expect(out2.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(risky.count('CodeReviewerAgent')).toBe(1);
    expect(out2.executionPlan?.stages.code_review).toBe(true);
    expect(out2.executionPlan?.escalations?.map((e: any) => e.reason).join(' ')).toContain('is reviewed against the request');
  });

  it('is part of the serafort pipeline too', async () => {
    const t = context();
    const result = await serafort.executeInitiative(t.ctx, ask());
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(t.count('CodeReviewerAgent')).toBe(1);
    expect(t.promptTo('CodeReviewerAgent')).toContain('+++ b/src/widget.ts');
  });
});
