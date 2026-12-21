import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { parseMcpConfig } from '../src/core/tools/mcp/bridge.js';
import { ContextSynthesisGenerator } from '../src/core/context_synthesis/generator.js';
import { DelegationManager } from '../src/core/delegation/delegation_protocol.js';
import { EmailPoller } from '../src/core/daemon/email_poller.js';
import { GitHubListener } from '../src/core/daemon/github_listener.js';
import { IdeationManagerImpl } from '../src/core/ideation/manager.js';

describe('Phase 0 Integrity & No-Silent-Mocks', () => {
  it('assistant.mcp.example.json exists and validates against McpServerEntrySchema', () => {
    const raw = JSON.parse(readFileSync(resolve(process.cwd(), 'assistant.mcp.example.json'), 'utf8'));
    const parsed = parseMcpConfig(raw, {});
    expect(parsed.problems).toEqual([]);
    expect(parsed.servers.length).toBeGreaterThanOrEqual(1);
    expect(parsed.servers.every((s) => s.disabled)).toBe(true);
  });

  it('ContextSynthesisGenerator produces a real bounded Markdown overview without placeholder text', async () => {
    const gen = new ContextSynthesisGenerator();
    const report = await gen.generateReport(process.cwd(), { maxDepth: 1, maxFiles: 50 });
    expect(report).toContain('# Project Overview:');
    expect(report).toContain('agent_pipline');
    expect(report).not.toContain('placeholder');
  });

  it('DelegationManager fails loudly with NOT_CONFIGURED when no agentExecutor is provided', async () => {
    const manager = new DelegationManager();
    const res = await manager.delegateTask({
      fromAgent: 'lead',
      toAgent: 'worker',
      task: 'Run audit',
    });
    expect(res.success).toBe(false);
    expect(res.error).toContain('NOT_CONFIGURED');
  });

  it('EmailPoller and GitHubListener report NOT_CONFIGURED when polled without configuration', async () => {
    const email = new EmailPoller();
    const emailRes = await email.runPoll();
    expect(emailRes.errors?.[0]).toContain('NOT_CONFIGURED');

    const gh = new GitHubListener();
    const ghRes = await gh.runPoll();
    expect(ghRes.errors?.[0]).toContain('NOT_CONFIGURED');
  });

  it('IdeationManagerImpl enforces non-empty userId and blocks self-approval', async () => {
    const mgr = new IdeationManagerImpl();
    const proposal = await mgr.submitProposal({
      title: 'Zero-Trust Upgrade',
      content: 'Adopt Ed25519 DPoP device identity across all RPC endpoints.',
      submittedBy: 'alice',
    });
    try {
      await expect(mgr.updateProposalStatus(proposal.id, 'APPROVED', '')).rejects.toThrow(/Unauthorized/i);
      await expect(mgr.updateProposalStatus(proposal.id, 'APPROVED', 'alice')).rejects.toThrow(/cannot self-approve/i);
      const approved = await mgr.updateProposalStatus(proposal.id, 'APPROVED', 'bob');
      expect(approved.status).toBe('APPROVED');
      expect(approved.metadata?.lastUpdatedBy).toBe('bob');
    } finally {
      await mgr.bulkDeleteProposals([proposal.id], 'alice');
    }
  });
});
