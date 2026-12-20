import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { readWorkspaceFileTool, writeWorkspaceFileTool } from '../src/core/runtime/tools.js';
import { groundGitClaims } from '../src/core/channels/status_receipt.js';
import { assessIntakeReadiness, detectSttGarble } from '../src/core/channels/intake_assessment.js';
import { extractCompilerErrorDigest } from '../src/core/app/engineering.js';
import { loadApplication } from '../src/core/apps.js';
import { LocalSlmClassifier } from '../src/core/channels/intent_classifier.js';

describe('Priority 2: Workspace file tool guards (EISDIR, OOB offset, missing filePath)', () => {
  it('returns actionable hints for EISDIR and out-of-bounds offset in read_workspace_file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'p2-tools-'));
    mkdirSync(path.join(dir, 'subdir'), { recursive: true });
    writeFileSync(path.join(dir, 'small.txt'), 'hello world', 'utf8');
    try {
      await runInScope({ workspaceRoot: dir }, async () => {
        const dirRes = await readWorkspaceFileTool({ filePath: 'subdir' });
        expect(dirRes.status).toBe('ERROR');
        expect(dirRes.error).toContain('is a directory');
        expect(dirRes.error).toContain('list_workspace_directory');

        const oobRes = await readWorkspaceFileTool({ filePath: 'small.txt', offset: 350_000 });
        expect(oobRes.status).toBe('ERROR');
        expect(oobRes.error).toContain('past end of file');
        expect(oobRes.error).toContain('11 bytes');
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns actionable truncation hint when write_workspace_file misses filePath', async () => {
    const res = await writeWorkspaceFileTool({ content: 'const x = 1;' } as any);
    expect(res.status).toBe('ERROR');
    expect(res.error).toContain('Missing required "filePath"');
    expect(res.error).toContain('FIRST');
  });
});

describe('Priority 3: Policy-aware Architect prompts & GitHub push capability grounding', () => {
  it('grounds unauthenticated and policy-restricted GitHub push promises in chat replies', async () => {
    const unauth = await groundGitClaims("I'll generate the test code and push it to GitHub.", {
      ghAuthenticated: false,
    });
    expect(unauth).toContain('not authenticated');
    expect(unauth).toContain('git push');

    const authed = await groundGitClaims("I'll push it to GitHub right away.", {
      ghAuthenticated: true,
    });
    expect(authed).toContain('cannot run `git push` directly');
  });

  it('embeds runtime policy constraints in godlion and serafort SystemArchitect prompts', () => {
    for (const rel of [
      'src/profiles/godlion/agents/system-architect.md',
      'src/profiles/serafort/agents/system-architect.md',
    ]) {
      const text = readFileSync(path.resolve(rel), 'utf8');
      expect(text).toContain('Runtime Policy Constraints');
      expect(text).toContain('pnpm install');
      expect(text).toContain('git push');
    }
  });
});

describe('Priority 1: Pre-queue STT clarity gate & SMOKE_TEST archetype routing', () => {
  it('flags garbled STT transcripts as not ready so they ask for confirmation instead of queueing verbatim', () => {
    const transcript = 'So make a test, a brief test without need a quality git and push it on good github.';
    expect(detectSttGarble(transcript).garbled).toBe(true);

    const assessment = assessIntakeReadiness({
      text: transcript,
      title: transcript,
      description: transcript,
      placement: { kind: 'place', profile: 'godlion', confidence: 0.9, reason: 'default' } as any,
      source: 'initiative',
    });
    expect(assessment.ready).toBe(false);
    expect(assessment.missing.length).toBeGreaterThan(0);
  });

  it('routes brief smoke test requests to SMOKE_TEST bypassing PM, Architect, UX/UI, and DevOps', async () => {
    const app = await loadApplication('godlion');
    const plan = app.resolveExecutionPlan({
      initiativeId: 'init-smoke-1',
      title: 'Write a brief smoke test for memory client',
      description: 'Add a minimal unit smoke test verifying basic put/get.',
      targetDirectory: 'test',
    });
    expect(plan.archetype).toBe('SMOKE_TEST');
    expect(plan.stages.software_engineer).toBe(true);
    expect(plan.stages.quality_gate).toBe(true);
    expect(plan.stages.product_management).toBeFalsy();
    expect(plan.stages.lead_architect).toBeFalsy();
    expect(plan.stages.ux_ui_design).toBeFalsy();
    expect(plan.stages.devops_review).toBeFalsy();
  });
});

describe('Priority 4: Compiler-error retry digest & IntentClassifier warmup grace', () => {
  it('extracts exact TS/syntax error lines into a structured retry digest', () => {
    const feedback = [
      'Verification failed:',
      'src/core/memory/mnemory/client.ts(42,10): error TS1005: \',\' expected.',
      'src/core/memory/mnemory/client.ts(43,5): error TS1005: \':\' expected.',
      'Exited with code 2',
    ].join('\n');
    const digest = extractCompilerErrorDigest(feedback);
    expect(digest).toContain('Compiler / Syntax Error Digest');
    expect(digest).toContain("error TS1005: ',' expected.");
    expect(digest).toContain("error TS1005: ':' expected.");
    expect(digest).toContain('non-empty');
  });

  it('does not trip the secondary circuit breaker during startupGraceMs warmup window', () => {
    const logs: string[] = [];
    const clf = new LocalSlmClassifier({
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gemma4:12b',
      breakerMs: 60_000,
      startupGraceMs: 60_000,
      log: (_lvl, msg) => logs.push(msg),
    });
    // Simulate 4 failures during boot warmup
    for (let i = 0; i < 4; i++) {
      (clf as any).noteSecondaryFailure();
    }
    expect(logs.some((l) => l.includes('skipping it'))).toBe(false);
    expect((clf as any).secondaryHealthy()).toBe(true);
  });
});
