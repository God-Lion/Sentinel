import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { resolveExecutionPlan, isReadOnlyQuestion } from './support/apps.js';
import { describeRollback } from '../src/core/server/initiative_service.js';
import { createInitiativeService } from './support/apps.js';
import { replyFor } from './support/replies.js';
import { describeRequest } from '../src/core/server/index.js';
import { judgeToolResponse } from '../src/core/server/agent_runner.js';
import { DailyLogWriter, dailyLogName } from '../src/core/server/log_writer.js';
import type { ServerEvent } from '../src/core/server/context.js';

const base = {
  initiativeId: 'init-ro-1',
  requestedBy: 'tester',
  isHighImpact: false,
  targetDirectory: 'src',
};
const ask = (title: string, extra: Record<string, unknown> = {}) => ({ ...base, title, description: title, ...extra }) as any;

describe('read-only question routing', () => {
  it('sends a plain question to the analyst alone', () => {
    const plan = resolveExecutionPlan(ask('list all mcp tools we have'));
    expect(plan.archetype).toBe('READ_ONLY_INQUIRY');
    expect(plan.activeAgents).toEqual(['WorkspaceAnalystAgent (Analyst)']);
    for (const flag of ['requiresPrd', 'requiresArchitect', 'requiresEngineer', 'requiresUiUx', 'requiresDevOps', 'requiresQualityGate'] as const) {
      expect(plan[flag], flag).toBe(false);
    }
  });

  it.each([
    'What does the CEO agent do?',
    'Explain how the intent router picks an archetype',
    'Show me which tests cover the server',
    'Can you list all files under src/ui?',
    'How many agents does the pipeline have',
    'Summarize the telemetry module',
    'Could you analyse your own codebase',
    'Analyze the intake gate',
  ])('treats "%s" as read-only', (q) => {
    expect(resolveExecutionPlan(ask(q)).archetype).toBe('READ_ONLY_INQUIRY');
  });

  it.each([
    'list all mcp tools and add a catalog endpoint',
    'How do I add pagination to the users API',
    'Show the navbar in a darker theme and update the tokens',
    'Fix typo in README',
    'Implement a tool discovery service',
  ])('does not treat "%s" as read-only', (q) => {
    expect(resolveExecutionPlan(ask(q)).archetype).not.toBe('READ_ONLY_INQUIRY');
  });

  it('never treats a request that carries work as read-only', () => {
    const q = 'list all mcp tools we have';
    expect(resolveExecutionPlan(ask(q, { fileMutations: [{ filePath: 'a.ts', content: 'x' }] })).archetype).not.toBe('READ_ONLY_INQUIRY');
    expect(resolveExecutionPlan(ask(q, { isHighImpact: true })).archetype).not.toBe('READ_ONLY_INQUIRY');
    expect(resolveExecutionPlan(ask(q, { requireChanges: true })).archetype).not.toBe('READ_ONLY_INQUIRY');
    expect(resolveExecutionPlan(ask(q, { verificationCommands: ['pnpm test'] })).archetype).not.toBe('READ_ONLY_INQUIRY');
    expect(resolveExecutionPlan(ask(q, { claudeCodeTask: { prompt: 'x', workingDir: '.' } })).archetype).not.toBe('READ_ONLY_INQUIRY');
  });

  it('keeps security questions on the security path and honours an explicit archetype', () => {
    expect(resolveExecutionPlan(ask('List all hardcoded credential leaks')).archetype).toBe('SECURITY_AUDIT');
    expect(resolveExecutionPlan(ask('list all mcp tools', { executionArchetype: 'ENGINEERING_FEATURE' })).archetype).toBe('ENGINEERING_FEATURE');
  });

  it('exposes the classifier for reuse', () => {
    expect(isReadOnlyQuestion('what is this', '')).toBe(true);
    expect(isReadOnlyQuestion('what is this', 'and then delete it')).toBe(false);
  });
});

describe('orchestration of read-only and bypassed stages', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-ro-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  const recorder = (behave: (agent: LlmAgent) => Promise<string> | string = (a) => `[${a.name}] answer`) => {
    const called: string[] = [];
    return {
      called,
      runAgent: async (agent: LlmAgent) => {
        called.push(agent.name);
        return behave(agent);
      },
    };
  };
  const exists = (p: string) => fs.access(p).then(() => true, () => false);

  it('answers a question with one read-only agent and no other tier', async () => {
    const model = recorder();
    const service = createInitiativeService({ runAgent: model.runAgent });
    const events: ServerEvent[] = [];

    const report = await service.submit(ask('list all mcp tools we have', { workspaceRoot: dir }), (e) => events.push(e));

    expect(model.called).toEqual(['WorkspaceAnalystAgent']);
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.summary).toBe('[WorkspaceAnalystAgent] answer');
    expect(report.mutatedFiles).toEqual([]);
    expect(report.qualityGateResult).toBeUndefined();
    expect(events.some((e) => e.type === 'node' && e.name === 'WorkspaceInquiryNode' && e.status === 'completed')).toBe(true);
  });

  it('discards anything the analyst manages to write', async () => {
    const model = recorder(async (agent) => {
      await writeWorkspaceFile('should-not-survive.txt', 'x');
      return `[${agent.name}] answer`;
    });
    const service = createInitiativeService({ runAgent: model.runAgent });

    const report = await service.submit(ask('what does this repo contain', { workspaceRoot: dir }), () => {});
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(await exists(path.join(dir, 'should-not-survive.txt'))).toBe(false);
  });

  it('skips the DevOps tier when the plan bypasses it', async () => {
    const model = recorder();
    const service = createInitiativeService({ runAgent: model.runAgent });

    const report = await service.submit(
      ask('Fix typo in README', { workspaceRoot: dir, fileMutations: [{ filePath: 'README.md', content: 'fixed' }] }),
      () => {}
    );
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(model.called).not.toContain('SerafortDevOpsAgent');
    expect(report.devOpsDeliverable?.verificationSkipped).toBe(true);
  });

  it('reports what a failed run rolled back', async () => {
    const model = recorder(async (agent) => {
      if (agent.name === 'SoftwareEngineerAgent') {
        await writeWorkspaceFile('src/half-done.ts', 'partial');
        throw new Error('SoftwareEngineerAgent returned no text (timed out)');
      }
      return replyFor(agent.name, `[${agent.name}] ok`);
    });
    const service = createInitiativeService({ runAgent: model.runAgent });
    const events: ServerEvent[] = [];

    await expect(
      service.submit(ask('Build a widget registry', { workspaceRoot: dir }), (e) => events.push(e))
    ).rejects.toThrow(/timed out/);

    expect(await exists(path.join(dir, 'src/half-done.ts'))).toBe(false);
    const rollback = events.find((e) => e.type === 'log' && e.component === 'Rollback');
    expect(rollback).toMatchObject({ level: 'warn', message: 'reverted 1 file(s): src/half-done.ts' });
  });

  it('says so when a failed run had nothing to revert', async () => {
    const model = recorder(async (agent) => {
      if (agent.name === 'ProductManagerAgent') throw new Error('model down');
      return 'ok';
    });
    const events: ServerEvent[] = [];
    await expect(
      createInitiativeService({ runAgent: model.runAgent }).submit(ask('Build a widget registry', { workspaceRoot: dir }), (e) => events.push(e))
    ).rejects.toThrow();
    expect(events.find((e) => e.type === 'log' && e.component === 'Rollback')).toMatchObject({
      level: 'info',
      message: 'nothing to revert, the run had not changed any files',
    });
  });
});

describe('rollback and request descriptions', () => {
  it('describes a rollback, a truncated list and a failed rollback', () => {
    expect(describeRollback({ files: ['a.ts', 'b.ts'] })).toMatchObject({ level: 'warn', message: 'reverted 2 file(s): a.ts, b.ts' });

    const many = Array.from({ length: 11 }, (_, i) => `f${i}.ts`);
    const msg = (describeRollback({ files: many }) as any).message as string;
    expect(msg).toContain('reverted 11 file(s)');
    expect(msg).toContain(', +3 more');
    expect(msg).not.toContain('f10.ts');

    expect(describeRollback({ files: ['a.ts'], failure: 'EPERM' })).toMatchObject({
      level: 'error',
      message: 'ROLLBACK FAILED, the workspace may be dirty: EPERM (changed: a.ts)',
    });
  });

  it('names the initiative in the request line, flattening and bounding the title', () => {
    expect(describeRequest({ initiativeId: 'TASK-1', title: 'list all\nmcp tools' })).toBe('initiative run requested: TASK-1 - "list all mcp tools"');
    expect(describeRequest({ title: 'only a title' })).toBe('initiative run requested - "only a title"');
    expect(describeRequest(undefined)).toBe('initiative run requested');
    expect(describeRequest({ initiativeId: 'x', title: 'y'.repeat(500) }).length).toBeLessThan(260);
  });
});

describe('tool results in the log', () => {
  it('judges tool responses by their status and error fields', () => {
    expect(judgeToolResponse({ status: 'SUCCESS', filePath: 'a' })).toEqual({ ok: true, detail: 'SUCCESS' });
    expect(judgeToolResponse({ status: 'ERROR', error: 'path escapes workspace' })).toEqual({ ok: false, detail: 'path escapes workspace' });
    expect(judgeToolResponse({ status: 'FAILED', stderr: 'x' })).toEqual({ ok: false, detail: 'FAILED' });
    expect(judgeToolResponse({ result: { status: 'ERROR', error: 'wrapped' } })).toEqual({ ok: false, detail: 'wrapped' });
    expect(judgeToolResponse({ success: false, message: 'nope' })).toEqual({ ok: false, detail: 'nope' });
    expect(judgeToolResponse('plain text')).toEqual({ ok: true, detail: 'ok' });
    expect(judgeToolResponse(undefined)).toEqual({ ok: true, detail: 'ok' });
    expect(judgeToolResponse({ error: 'x'.repeat(400) }).detail).toHaveLength(160);
  });

  it('writes success quietly and failures as warnings with the reason', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-toollog-'));
    try {
      const now = Date.UTC(2026, 8, 29, 12);
      const writer = new DailyLogWriter({ dir, now: () => now });
      writer.writeEvent({ type: 'tool_result', agent: 'EngineerAgent', tool: 'read_workspace_file', ok: true, ms: 12, detail: 'SUCCESS' });
      writer.writeEvent({ type: 'tool_result', agent: 'EngineerAgent', tool: 'run_claude_code', ok: true, ms: 70123, detail: 'exit 0, 14 tests' });
      writer.writeEvent({ type: 'tool_result', agent: 'EngineerAgent', tool: 'write_workspace_file', ok: false, ms: 3, detail: 'path escapes workspace' });
      await writer.flush();

      const lines = (await fs.readFile(path.join(dir, dailyLogName(now)), 'utf-8')).trimEnd().split('\n');
      expect(lines[0]).toMatch(/INFO    \[EngineerAgent\] tool read_workspace_file ok in 12ms$/);
      expect(lines[1]).toMatch(/INFO    \[EngineerAgent\] tool run_claude_code ok in 70123ms: exit 0, 14 tests$/);
      expect(lines[2]).toMatch(/WARN    \[EngineerAgent\] tool write_workspace_file FAILED in 3ms: path escapes workspace$/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
