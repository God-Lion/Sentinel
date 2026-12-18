import { describe, it, expect, beforeEach } from 'vitest';
import { parseExecutionRequest, handleExecutionRequest, clearThreadTasks } from '../src/core/channels/execution_commands.js';
import { assertBashCommandAllowed } from '../src/core/runtime/bash.js';
import { gateBashCommand, gateFileRead, invalidateFileRead, recordDeniedWrite, resetRunGuards } from '../src/core/runtime/run_guards.js';
import { isPolicyOrElevationBlocked } from '../src/core/board/env_probe.js';
import { outcomeOf } from '../src/core/board/outcome.js';

describe('Wave 1 reliability & autonomy guards', () => {
  beforeEach(() => {
    clearThreadTasks();
    resetRunGuards();
  });

  it('routes contextual "Do it." and "start the next one" without hijacking casual chat', () => {
    expect(parseExecutionRequest('Do it.')).toBeUndefined();
    expect(parseExecutionRequest('Do it.', { hasRecentTask: true })).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('Do it.', { lastAssistant: 'Say `run TASK-ABC123` or `auto-pick`.' })).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('start the next one')).toEqual({ kind: 'auto_pick' });
    expect(parseExecutionRequest('run top backlog item')).toEqual({ kind: 'run_backlog', pickFirst: true });
  });

  it('resolves TASK-ID from lastAssistant on handleExecutionRequest(execute_latest)', async () => {
    const launched: string[] = [];
    const replies: string[] = [];
    const task = { id: 'TASK-ABC123', title: 'Fix TS', status: 'backlog', app: 'godlion' } as any;
    const board = {
      get: (id: string) => {
        if (id === task.id) return task;
        throw new Error('not found');
      },
      snapshot: () => ({ tasks: [task] }),
      run: (id: string) => {
        launched.push(id);
        return { initiativeId: 'init-1' };
      },
    } as any;

    const res = await handleExecutionRequest({
      req: { kind: 'execute_latest' },
      board,
      threadKey: 'web:t1',
      lastAssistant: 'Recommended: run TASK-ABC123 to start.',
      reply: async (text) => {
        replies.push(text);
      },
    });
    expect(res.launched).toBe(true);
    expect(launched).toEqual(['TASK-ABC123']);
  });

  it('allows read-only bash on write-protected source files while blocking mutations and secrets', () => {
    expect(() => assertBashCommandAllowed('grep -n "customRoutesPath" src/core/server/index.ts')).not.toThrow();
    expect(() => assertBashCommandAllowed('cat src/core/models/types.ts')).not.toThrow();
    expect(() => assertBashCommandAllowed('sed -i "s/a/b/" src/core/server/index.ts')).toThrow(/Command refused/i);
    expect(() => assertBashCommandAllowed('echo x >> src/core/models/types.ts')).toThrow(/Command refused/i);
    expect(() => assertBashCommandAllowed('cat .ssh/id_rsa')).toThrow(/Command refused/i);
  });

  it('caps repeated bash commands, broad exploration, duplicate file reads, and repeated denied writes', () => {
    expect(gateBashCommand('ls src/core/models')).toBeNull();
    expect(gateBashCommand('ls src/core/models')).toBeNull();
    expect(gateBashCommand('ls src/core/models')).toMatch(/already ran/i);

    for (let i = 0; i < 8; i++) {
      expect(gateBashCommand(`find src -name "*file${i}*"`)).toBeNull();
    }
    expect(gateBashCommand('find src -name "*file9*"')).toMatch(/exploration limit/i);

    expect(gateFileRead('src/foo.ts', 0)).toBeNull();
    expect(gateFileRead('src/foo.ts', 0)).toBeNull();
    expect(gateFileRead('src/foo.ts', 0)).toMatch(/Read refused/i);
    invalidateFileRead('src/foo.ts');
    expect(gateFileRead('src/foo.ts', 0)).toBeNull();

    expect(recordDeniedWrite('src/core/models/types.ts')).toBeNull();
    expect(recordDeniedWrite('src/core/models/types.ts')).toMatch(/circuit breaker/i);
  });

  it('classifies Zero-Trust elevation rejections as needs_human_elevation without masking code failures', () => {
    const elevationReport = {
      status: 'FAILED_EXECUTION',
      summary: 'File tsconfig.json failed Zero-Trust risk check (REQUIRE_ELEVATION)',
      qualityGateResult: { findings: ['TypeScript compiler configuration changes require human elevation'] },
    } as any;
    expect(isPolicyOrElevationBlocked(undefined, elevationReport).blocked).toBe(true);

    const outcome = outcomeOf({ id: 'TASK-1', assignee: { kind: 'team' } } as any, { report: elevationReport, events: [] }, 0, 100, false);
    expect(outcome.status).toBe('needs_human_elevation');
    expect(outcome.policyBlocked).toBe(true);

    const codeFailReport = {
      status: 'FAILED_EXECUTION',
      summary: 'Verification failed: pnpm run typecheck FAILED; File tsconfig.json failed Zero-Trust risk check',
    } as any;
    expect(isPolicyOrElevationBlocked(undefined, codeFailReport).blocked).toBe(false);
  });
});
