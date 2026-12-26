import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseLogEntries,
  extractRecentCrashLogs,
  inferImprovementTarget,
  renderCrashLogEvidence,
} from '../src/core/improvement/log_analyzer.js';
import {
  triggerAutoHealAfterCrash,
  isAutoHealEnabled,
  resetAutoHealCooldownForTesting,
} from '../src/core/improvement/auto_heal.js';
import { handlePriorCrashRecovery } from '../src/core/server/index.js';
import type { AppDirectory, HostedApp } from '../src/core/server/app_directory.js';
import { DailyLogWriter } from '../src/core/server/log_writer.js';

const TEST_LOG_DIR = path.resolve('test-scratch-logs');

describe('Crash and Error Log Analyzer', () => {
  beforeEach(() => {
    fs.rmSync(TEST_LOG_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_LOG_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_LOG_DIR, { recursive: true, force: true });
  });

  it('parses structured daily log lines and multiline stack traces correctly', () => {
    const raw = `
2026-10-03T10:00:00.000Z INFO    [run:run123][Scheduler] this server now fires schedules
2026-10-03T10:01:00.000Z ERROR   [run:run123][triage] node triage failed: Unhandled rejection
    at Object.execute (src/core/pipelines/engine.ts:150:12)
    at runWorkflow (src/core/pipelines/engine.ts:85:9)
2026-10-03T10:02:00.000Z WARN    [run:run123][Server] run failed: Unhandled rejection
`;
    const entries = parseLogEntries(raw);
    expect(entries.length).toBe(3);
    expect(entries[0].level).toBe('INFO');
    expect(entries[0].component).toBe('Scheduler');
    expect(entries[1].level).toBe('ERROR');
    expect(entries[1].component).toBe('triage');
    expect(entries[1].message).toContain('node triage failed: Unhandled rejection');
    expect(entries[1].message).toContain('at Object.execute');
  });

  it('extracts recent crash logs from daily log files in directory', () => {
    const logFile = path.join(TEST_LOG_DIR, 'agent-pipeline-2026-10-03.log');
    const content = `
2026-10-03T12:00:00.000Z INFO    [run:abc1][Server] scheduled Add feature
2026-10-03T12:00:05.000Z ERROR   [run:abc1][triage] node triage failed: Schema validation error
    at validate (src/core/pipelines/validate.ts:25:7)
2026-10-03T12:00:06.000Z ERROR   [run:abc1][Server] run failed: FAILED_EXECUTION
`;
    fs.writeFileSync(logFile, content, 'utf8');

    const diag = extractRecentCrashLogs({ dir: TEST_LOG_DIR, maxLines: 100 });
    expect(diag.errorEntries.length).toBe(2);
    expect(diag.failedComponent).toBe('triage');
    expect(diag.failedNode).toBe('triage');
    expect(diag.stackTrace.length).toBeGreaterThan(0);
    expect(diag.summary).toContain('Schema validation error');

    const rendered = renderCrashLogEvidence(diag);
    expect(rendered).toContain('Crash & Error Log Analysis from logs/');
    expect(rendered).toContain('Failed component: `triage`');
    expect(rendered).toContain('Schema validation error');
  });

  it('infers proper improvement target based on error diagnostics', () => {
    // 1. Specific agent node failure
    const diagNode = {
      totalLinesAnalyzed: 10,
      errorEntries: [],
      summary: 'Syntax error in agent prompt',
      errorMessages: ['node triage failed: unexpected token'],
      stackTrace: [],
      failedNode: 'triage',
      rawSnippet: '',
    };
    expect(inferImprovementTarget(diagNode, { profile: 'custom-team' })).toBe('custom-team/triage');

    // 1b. PascalCase with Agent suffix normalizes to kebab-case
    const diagAgent = {
      totalLinesAnalyzed: 10,
      errorEntries: [],
      summary: 'Coordinator timeout',
      errorMessages: ['CoordinatorAgent failed: returned no text'],
      stackTrace: [],
      failedComponent: 'CoordinatorAgent',
      rawSnippet: '',
    };
    expect(inferImprovementTarget(diagAgent, { profile: 'assistant' })).toBe('assistant/coordinator');

    // 2. Missing tool / operation failure
    const diagTool = {
      totalLinesAnalyzed: 10,
      errorEntries: [],
      summary: 'Operation not found: git_clone',
      errorMessages: ['unknown operation: git_clone'],
      stackTrace: [],
      failedTool: 'git_clone',
      rawSnippet: '',
    };
    expect(inferImprovementTarget(diagTool, { profile: 'developer' })).toBe('developer/tools');

    // 3. Server route error
    const diagRoute = {
      totalLinesAnalyzed: 10,
      errorEntries: [],
      summary: 'Route not responding',
      errorMessages: ['Endpoint /api/analytics crashed with 500'],
      stackTrace: [],
      rawSnippet: '',
    };
    expect(inferImprovementTarget(diagRoute)).toBe('server/routes/analytics');

    // 4. Server process crash
    const diagServer = {
      totalLinesAnalyzed: 10,
      errorEntries: [],
      summary: 'Fatal crash',
      errorMessages: ['FATAL EXCEPTION'],
      stackTrace: ['at bootServer (src/core/server/index.ts:120:5)'],
      rawSnippet: '',
    };
    expect(inferImprovementTarget(diagServer, { source: 'server_crash' })).toBe('src/core/server/index.ts');
  });

  it('ignores AutoHeal/Console/CrashRecovery noise and attributes ERROR agent over earlier WARN tool retry', () => {
    const logFile = path.join(TEST_LOG_DIR, 'agent-pipeline-2026-12-17.log');
    const content = `
2026-12-17T23:08:00.000Z ERROR   [Console] ◇ injected env (0) from .env
2026-12-17T23:09:24.042Z WARN    [run:31b795cd][ProductManagerAgent] tool mnemory_store_artifact FAILED in 3ms: Invalid input
2026-12-17T23:10:10.758Z WARN    [LLM] FAILED SystemArchitectAgent -> local/gemma4:12b after 51ms
2026-12-17T23:10:10.760Z ERROR   [run:31b795cd][SystemArchitectAgent] agent failed: SystemArchitectAgent failed: some defect
2026-12-17T23:10:10.760Z ERROR   [run:31b795cd][LeadArchitectNode] node failed: SystemArchitectAgent failed: some defect
2026-12-17T23:10:10.763Z ERROR   [run:31b795cd][Server] run failed: SystemArchitectAgent failed: some defect
2026-12-17T23:10:10.861Z INFO    [AutoHeal] Triggering improver agents for target "godlion-extended/product-manager". Reason: run failed
`;
    fs.writeFileSync(logFile, content, 'utf8');

    const diag = extractRecentCrashLogs({ dir: TEST_LOG_DIR, maxLines: 100 });
    expect(diag.failedComponent).toBe('SystemArchitectAgent');
    expect(diag.failedNode).toBeUndefined();
    expect(inferImprovementTarget(diag, { profile: 'godlion' })).toBe('godlion/system-architect');
  });
});

describe('Autonomous Auto-Healing Subsystem', () => {
  beforeEach(() => {
    fs.rmSync(TEST_LOG_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_LOG_DIR, { recursive: true });
    process.env.PIPELINE_SELF_IMPROVEMENT = '1';
    process.env.PIPELINE_AUTO_HEAL = '1';
    resetAutoHealCooldownForTesting();
  });

  afterEach(() => {
    fs.rmSync(TEST_LOG_DIR, { recursive: true, force: true });
  });

  it('respects auto-heal configuration flags', () => {
    expect(isAutoHealEnabled({ PIPELINE_SELF_IMPROVEMENT: '1' })).toBe(true);
    expect(isAutoHealEnabled({ PIPELINE_SELF_IMPROVEMENT: '0' })).toBe(false);
    expect(isAutoHealEnabled({ PIPELINE_SELF_IMPROVEMENT: '1', PIPELINE_AUTO_HEAL: '0' })).toBe(false);
    expect(isAutoHealEnabled({ PIPELINE_SELF_IMPROVEMENT: '1', PIPELINE_AUTO_HEAL: 'false' })).toBe(false);
  });

  it('prevents recursive auto-heal loops when improver itself fails', async () => {
    const mockDirectory: AppDirectory = {
      names: () => ['improver', 'assistant'],
      defaultName: () => 'assistant',
      get: vi.fn(),
      holding: vi.fn(),
      runningCount: () => 0,
    };

    // Case A: profile is 'improver'
    const result1 = await triggerAutoHealAfterCrash(mockDirectory, {
      initiativeId: 'some-task',
      profile: 'improver',
      error: new Error('Improver internal error'),
    });
    expect(result1.triggered).toBe(false);
    expect(result1.reason).toContain('Recursive');

    // Case B: initiativeId starts with 'auto-heal-'
    const result2 = await triggerAutoHealAfterCrash(mockDirectory, {
      initiativeId: 'auto-heal-12345',
      profile: 'assistant',
      error: new Error('Secondary error'),
    });
    expect(result2.triggered).toBe(false);
    expect(result2.reason).toContain('Recursive');

    // Case C: initiativeId starts with 'reflect-'
    const result3 = await triggerAutoHealAfterCrash(mockDirectory, {
      initiativeId: 'reflect-abc',
      profile: 'assistant',
      error: new Error('Reflection error'),
    });
    expect(result3.triggered).toBe(false);
    expect(result3.reason).toContain('Recursive');

    expect(mockDirectory.get).not.toHaveBeenCalled();
  });

  it('triggers improver profile service, extracts logs, and applies the proposal', async () => {
    // Write a mock failure log into the log writer
    const writer = new DailyLogWriter({ dir: TEST_LOG_DIR });
    writer.write({
      level: 'error',
      component: 'coder',
      message: 'node coder failed: TypeError: Cannot read properties of undefined\n    at generateCode (src/core/pipelines/coder.ts:42:15)',
      runId: 'crash-run-1',
    });
    await writer.flush();

    let submittedPayload: any = null;
    const mockImproverService = {
      submit: vi.fn().mockImplementation(async (payload: any) => {
        submittedPayload = payload;
        return {
          status: 'EXECUTED_SUCCESSFULLY',
          proposal: { id: 42, status: 'applied', level: 1 },
          summary: 'Proposal 42 for agents/coder.md was applied and verified by Quality Gate.',
        };
      }),
    };

    const mockApp: HostedApp = {
      service: mockImproverService as any,
    };

    const mockDirectory: AppDirectory = {
      names: () => ['improver', 'assistant'],
      defaultName: () => 'assistant',
      get: (name: string) => {
        if (name === 'improver') return mockApp;
        throw new Error(`Unknown app ${name}`);
      },
      holding: () => undefined,
      runningCount: () => 0,
    };

    // Override resolveLogDir environment
    process.env.PIPELINE_LOG_DIR = TEST_LOG_DIR;

    const result = await triggerAutoHealAfterCrash(
      mockDirectory,
      {
        initiativeId: 'task-crash-999',
        profile: 'assistant',
        title: 'Generate microservice',
        runId: 'crash-run-1',
        error: new Error('TypeError: Cannot read properties of undefined'),
      },
      writer
    );
    await writer.flush();

    expect(result.triggered).toBe(true);
    expect(mockImproverService.submit).toHaveBeenCalled();
    expect(submittedPayload).toBeDefined();
    expect(submittedPayload.targetDirectory).toBe('assistant/coder');
    expect(submittedPayload.autoApply).toBe(false);
    expect(submittedPayload.description).toContain('Cannot read properties of undefined');
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.summary).toContain('Proposal 42');
  });

  it('opts in to autoApply when PIPELINE_AUTO_APPLY_CRASH_FIX=1 is explicitly set', async () => {
    const prev = process.env.PIPELINE_AUTO_APPLY_CRASH_FIX;
    process.env.PIPELINE_AUTO_APPLY_CRASH_FIX = '1';
    try {
      let submittedPayload: any = null;
      const mockApp: HostedApp = {
        service: {
          submit: vi.fn().mockImplementation(async (payload: any) => {
            submittedPayload = payload;
            return { status: 'EXECUTED_SUCCESSFULLY', summary: 'Applied.' };
          }),
        } as any,
      };
      const mockDirectory: AppDirectory = {
        names: () => ['improver', 'assistant'],
        defaultName: () => 'assistant',
        get: (name: string) => {
          if (name === 'improver') return mockApp;
          throw new Error(`Unknown app ${name}`);
        },
        holding: () => undefined,
        runningCount: () => 0,
      };
      await triggerAutoHealAfterCrash(mockDirectory, {
        initiativeId: 'task-crash-opt-in',
        profile: 'assistant',
        error: new Error('TypeError: boom'),
      });
      expect(submittedPayload.autoApply).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PIPELINE_AUTO_APPLY_CRASH_FIX;
      else process.env.PIPELINE_AUTO_APPLY_CRASH_FIX = prev;
    }
  });

  it('triggers auto-heal targeting src/core/server/index.ts upon recovering from process crash', async () => {
    let submittedPayload: any = null;
    const mockImproverService = {
      submit: vi.fn().mockImplementation(async (payload: any) => {
        submittedPayload = payload;
        return {
          status: 'EXECUTED_SUCCESSFULLY',
          proposal: { id: 99, status: 'applied', level: 4 },
          summary: 'Proposal 99 for src/core/server/index.ts was applied and verified by Quality Gate.',
        };
      }),
    };

    const mockApp: HostedApp = {
      service: mockImproverService as any,
    };

    const mockDirectory: AppDirectory = {
      names: () => ['improver', 'assistant'],
      defaultName: () => 'assistant',
      get: (name: string) => {
        if (name === 'improver') return mockApp;
        throw new Error(`Unknown app ${name}`);
      },
      holding: () => undefined,
      runningCount: () => 0,
    };

    const result = await triggerAutoHealAfterCrash(mockDirectory, {
      source: 'server_crash',
      exitCode: 1,
    });

    expect(result.triggered).toBe(true);
    expect(mockImproverService.submit).toHaveBeenCalled();
    expect(submittedPayload).toBeDefined();
    expect(submittedPayload.targetDirectory).toBe('src/core/server/index.ts');
    expect(submittedPayload.autoApply).toBe(false);
    expect(submittedPayload.autoRestart).toBe(false);
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('skips AutoHeal on Local LLM 400 context-length errors', async () => {
    const mockImproverService = { submit: vi.fn() };
    const mockDirectory: AppDirectory = {
      names: () => ['improver', 'godlion'],
      defaultName: () => 'godlion',
      get: () => ({ service: mockImproverService as any }),
      holding: () => undefined,
      runningCount: () => 0,
    };

    const result = await triggerAutoHealAfterCrash(mockDirectory, {
      initiativeId: 'task-ctx-400',
      profile: 'godlion',
      error: new Error('SystemArchitectAgent failed: UNKNOWN_ERROR Local LLM API 400: {"error":{"message":"the prompt is longer than the context length currently available to the model"}}'),
    });

    expect(result.triggered).toBe(false);
    expect(result.reason).toContain('context-length');
    expect(mockImproverService.submit).not.toHaveBeenCalled();
  });

  it('skips crash auto-heal in handlePriorCrashRecovery when process exited via SIGTERM / null exitCode', async () => {
    const writer = new DailyLogWriter({ dir: TEST_LOG_DIR });
    const mockImproverService = { submit: vi.fn() };
    const mockDirectory: AppDirectory = {
      names: () => ['improver', 'assistant'],
      defaultName: () => 'assistant',
      get: () => ({ service: mockImproverService as any }),
      holding: () => undefined,
      runningCount: () => 0,
    };
    const crashFile = path.join(TEST_LOG_DIR, 'last_crash.json');
    fs.writeFileSync(crashFile, JSON.stringify({ exitCode: null, signal: 'SIGTERM', timestamp: Date.now() }));

    handlePriorCrashRecovery(crashFile, mockDirectory, writer);
    await writer.flush();

    expect(fs.existsSync(crashFile)).toBe(false);
    expect(mockImproverService.submit).not.toHaveBeenCalled();
  });
});
