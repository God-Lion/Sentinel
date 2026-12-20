import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyProfilePolicyToScope,
  formatChannelSummary,
  loadProfileAccessMetaFromRegistry,
  redactSensitivePii,
  resolveProfilePolicyOverlay,
  validateAppendOnlyLedger,
} from '../src/core/runtime/profile_policy.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { writeWorkspaceFileTool } from '../src/core/runtime/tools.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import type { ChannelAdapter, OutboundMessage } from '../src/core/channels/types.js';

describe('Profile Policy Overlays (Gap 3)', () => {
  let tmpDir: string;
  let bundleDir: string;

  beforeEach(async () => {
    resetRunGuards();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-policy-'));
    bundleDir = path.join(tmpDir, '.repro_bundles');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('loads real profiles/registry.yaml access metadata and resolves domain overlays', async () => {
    const registryPath = path.resolve('profiles/registry.yaml');
    const accountingMeta = await loadProfileAccessMetaFromRegistry(registryPath, 'accounting');
    expect(accountingMeta?.sensitive).toBe(true);
    expect(accountingMeta?.classification).toBe('confidential');

    const acc = resolveProfilePolicyOverlay('accounting', accountingMeta);
    expect(acc.domain).toBe('accounting');
    expect(acc.requireIdempotencyKey).toBe(true);
    expect(acc.channelDeliveryMode).toBe('ephemeral_redacted');

    const eng = resolveProfilePolicyOverlay('software-engineering');
    expect(eng.domain).toBe('engineering');
    expect(eng.channelDeliveryMode).toBe('full');
    expect(eng.preGateRollback).toBeTruthy();

    const gen = resolveProfilePolicyOverlay('assistant');
    expect(gen.domain).toBe('general');
    expect(gen.requireIdempotencyKey).toBe(false);
    expect(gen.preGateRollback).toBe(false);
  });

  it('rolls back unbalanced accounting journal writes via pre-gate validator', async () => {
    const scope = applyProfilePolicyToScope(
      { workspaceRoot: tmpDir },
      'accounting',
      { classification: 'confidential', sensitive: true },
      { bundleDir }
    );

    await runInScope(scope, async () => {
      const bad = await writeWorkspaceFileTool({
        filePath: 'ledger/march_journal.json',
        content: JSON.stringify({
          id: 'JE-001',
          lines: [
            { account: 'Cash', debit: 1000, credit: 0 },
            { account: 'Revenue', debit: 0, credit: 900 },
          ],
        }),
      });
      expect(bad.status).toBe('ROLLED_BACK');
      expect(bad.reason).toBe('VALIDATOR_FAILED');
      expect(bad.diagnostics[0].code).toBe('ACCOUNTING_IMBALANCE');
      await expect(fs.stat(path.join(tmpDir, 'ledger/march_journal.json'))).rejects.toThrow();

      const ok = await writeWorkspaceFileTool({
        filePath: 'ledger/march_journal.json',
        content: JSON.stringify({
          id: 'JE-001',
          lines: [
            { account: 'Cash', debit: 1000, credit: 0 },
            { account: 'Revenue', debit: 0, credit: 1000 },
          ],
        }),
      });
      expect(ok.status).toBe('SUCCESS');
    });
  });

  it('enforces append-only ledger invariant', () => {
    const prev = '{"id":"JE-1","amount":100}\n';
    expect(validateAppendOnlyLedger(prev, `${prev}{"id":"JE-2","amount":-100}\n`)).toEqual([]);
    const violation = validateAppendOnlyLedger(prev, '{"id":"JE-1","amount":200}\n');
    expect(violation.length).toBe(1);
    expect(violation[0].code).toBe('ACCOUNTING_IMMUTABILITY_VIOLATION');
  });

  it('blocks unredacted HR PII writes outside vault and redacts channel summaries', async () => {
    const scope = applyProfilePolicyToScope({ workspaceRoot: tmpDir }, 'hr', undefined, { bundleDir });

    await runInScope(scope, async () => {
      const blocked = await writeWorkspaceFileTool({
        filePath: 'notes/employee.md',
        content: 'Employee SSN: 123-45-6789\n',
      });
      expect(blocked.status).toBe('ROLLED_BACK');
      expect(blocked.diagnostics[0].code).toBe('HR_PII_LEAK');
    });

    const hrOverlay = resolveProfilePolicyOverlay('hr');
    const summary = formatChannelSummary(
      hrOverlay,
      'Review complete: salary=185000, SSN 123-45-6789, IBAN DE89370400440532013000',
      { approvalRef: 'APR-77' }
    );
    expect(summary.ephemeral).toBe(true);
    expect(summary.redacted).toBe(true);
    expect(summary.outOfBandApprovalRequired).toBe(true);
    expect(summary.text).not.toContain('185000');
    expect(summary.text).not.toContain('123-45-6789');
    expect(summary.text).not.toContain('DE89370400440532013000');
    expect(summary.text).toContain('APR-77');
    expect(redactSensitivePii('salary: 200000')).toContain('[REDACTED_PII]');
  });

  it('enforces accounting/hr PII redaction, ephemeral flag, and automatic idempotency in ChannelGateway.sendWithReceipt', async () => {
    const sent: Array<{ threadId: string; message: OutboundMessage }> = [];
    const mockAdapter: ChannelAdapter = {
      id: 'slack',
      name: 'Mock Slack',
      connected: true,
      start: async () => {},
      stop: async () => {},
      onMessage: () => {},
      send: async (threadId, message) => {
        sent.push({ threadId, message });
      },
    };

    const gateway = new ChannelGateway({ adapters: [mockAdapter] });

    // Send an HR outbound message WITHOUT an explicit idempotencyKey
    const first = await gateway.sendWithReceipt('slack', 'C-HR-1', {
      profileId: 'hr',
      turnId: 'turn-1',
      text: 'Payroll updated: salary=185000, SSN 123-45-6789',
    });
    expect(first.delivered).toBe(true);
    expect(first.idempotencyKey).toMatch(/^policy:hr:/);
    expect(sent.length).toBe(1);
    expect(sent[0].message.ephemeral).toBe(true);
    expect(sent[0].message.text).not.toContain('185000');
    expect(sent[0].message.text).not.toContain('123-45-6789');

    // Re-sending the identical HR message is suppressed automatically by the derived idempotency key
    const dup = await gateway.sendWithReceipt('slack', 'C-HR-1', {
      profileId: 'hr',
      turnId: 'turn-1',
      text: 'Payroll updated: salary=185000, SSN 123-45-6789',
    });
    expect(dup.delivered).toBe(false);
    expect(dup.suppressed).toBe(true);
    expect(dup.suppressionReason).toBe('duplicate_idempotency_key');
    expect(sent.length).toBe(1);

    // Also works implicitly when called inside an accounting RunScope
    const accScope = applyProfilePolicyToScope({ workspaceRoot: tmpDir }, 'accounting');
    await runInScope(accScope, async () => {
      const r = await gateway.sendWithReceipt('slack', 'C-FIN-1', {
        runId: 'run-acc-1',
        text: 'Wire IBAN DE89370400440532013000 reconciled',
      });
      expect(r.delivered).toBe(true);
      expect(sent[1].message.ephemeral).toBe(true);
      expect(sent[1].message.text).not.toContain('DE89370400440532013000');
    });
  });
});
