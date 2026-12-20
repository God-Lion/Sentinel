import { describe, expect, it } from 'vitest';
import {
  SANDBOX_INTEGRATION_BRANCH,
  SANDBOX_NAMESPACE,
  branchWriteViolation,
  extractTaskIdFromBranch,
  formatSandboxBranch,
  isProtectedIntegrationBranch,
  isSandboxBranch,
  isSandboxRunBranch,
  isScopedAgentBranch,
} from '../src/core/execution/git_attribution.js';

describe('the sandbox namespace', () => {
  it('formats run branches under dev/agents/sandbox, keeping the task id case', () => {
    expect(formatSandboxBranch({ taskId: 'TASK-MXUYBCA96B19' })).toBe('dev/agents/sandbox/TASK-MXUYBCA96B19');
    expect(formatSandboxBranch({ taskId: 'TASK-MXUYBCA96B19', runId: 'run:cd3eb198' })).toBe(
      'dev/agents/sandbox/TASK-MXUYBCA96B19-run-cd3eb198'
    );
    expect(formatSandboxBranch({ taskId: '  ' })).toBe('dev/agents/sandbox/task');
  });

  it('recognises everything inside the namespace, and nothing that merely looks like it', () => {
    expect(SANDBOX_NAMESPACE).toBe('dev/agents/sandbox');
    expect(SANDBOX_INTEGRATION_BRANCH).toBe('dev/agents/sandbox/integration');
    // The namespace root itself cannot be a branch: git refs are files or directories, never both.
    expect(isSandboxBranch('dev/agents/sandbox')).toBe(false);
    expect(isSandboxBranch('dev/agents/sandbox/integration')).toBe(true);
    expect(isSandboxBranch('dev/agents/sandbox/TASK-1')).toBe(true);
    expect(isSandboxBranch('dev/agents/sandboxx/TASK-1')).toBe(false);
    expect(isSandboxBranch('agent/task-1')).toBe(false);
    expect(isSandboxBranch(undefined)).toBe(false);
    expect(isSandboxRunBranch('dev/agents/sandbox/integration')).toBe(false);
    expect(isSandboxRunBranch('dev/agents/sandbox/TASK-1')).toBe(true);
  });

  it('is a scoped agent branch only as a run branch, never the integration branch', () => {
    expect(isScopedAgentBranch('dev/agents/sandbox/TASK-1')).toBe(true);
    expect(isScopedAgentBranch(SANDBOX_INTEGRATION_BRANCH)).toBe(false);
    expect(isScopedAgentBranch('dev/agents/sandbox/probe-builtin-probe-1')).toBe(false);
  });

  it('extracts the task id from a sandbox run branch, run suffix or not', () => {
    expect(extractTaskIdFromBranch('dev/agents/sandbox/TASK-ABC123')).toBe('TASK-ABC123');
    expect(extractTaskIdFromBranch('dev/agents/sandbox/TASK-ABC123-run-deadbee')).toBe('TASK-ABC123');
    expect(extractTaskIdFromBranch('dev/agents/sandbox/some-idea')).toBe('some-idea');
  });
});

describe('branch write policy', () => {
  it('protects main, master, trunk, release and hotfix branches', () => {
    for (const branch of ['main', 'master', 'trunk', 'release/1.2', 'hotfix/urgent']) {
      expect(isProtectedIntegrationBranch(branch)).toBe(true);
      expect(branchWriteViolation(branch, 'merge')).toContain('protected branch');
    }
    expect(isProtectedIntegrationBranch('dev/agents/sandbox')).toBe(false);
  });

  it('allows the sandbox namespace and ephemeral probes, and refuses everything else', () => {
    expect(branchWriteViolation('dev/agents/sandbox/integration')).toBeUndefined();
    expect(branchWriteViolation('dev/agents/sandbox/TASK-1', 'push')).toBeUndefined();
    expect(branchWriteViolation('probe/probe-1')).toBeUndefined();
    expect(branchWriteViolation('feature/random')).toContain('agent branches live under');
    expect(branchWriteViolation('agent/task-legacy')).toContain('agent branches live under');
    expect(branchWriteViolation('  ')).toContain('empty');
  });
});
