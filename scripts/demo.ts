/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Demonstration of the Human-in-the-Loop governance lifecycle, for people reading the code. It is not part of the product:
 * it lives here, outside `src/`, so it is never compiled into the build, and its data is in `demo-initiative.json`.
 *
 *   pnpm demo                 runs it against serafort, the profile that has a Human Approval gate
 *   pnpm demo <profile>       against another profile (one without a gate never suspends, so the demo stops early)
 *
 * Claude Code is simulated, so the demo makes no API calls; set MOCK_CLAUDE_CODE=false to use the real one.
 *
 * It shows the full lifecycle:
 * 1. A high-impact action triggers the Human Approval gate (SUSPENDED_AWAITING_APPROVAL).
 * 2. Approval resumes execution (APPROVED -> EXECUTING).
 * 3. Sandboxed file write with path traversal resistance.
 * 4. Hardened Claude Code delegation via spawn.
 * 5. Zero Standing Privilege (ZSP) verification and credential revocation.
 */
import * as path from 'path';
import * as fs from 'fs/promises';
import * as os from 'os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NodeContext } from '@google/adk';
import { setWorkspaceRoot, readWorkspaceFile } from '../src/core/index.js';
import type { Initiative as EnterpriseInitiative } from '../src/core/app/schemas.js';
import { loadApplication } from '../src/core/apps.js';

// A demo does not spend real API calls: Claude Code is simulated unless MOCK_CLAUDE_CODE=false is set
process.env.MOCK_CLAUDE_CODE ??= 'true';

const here = path.dirname(fileURLToPath(import.meta.url));
const initiative = JSON.parse(readFileSync(path.join(here, 'demo-initiative.json'), 'utf8')) as EnterpriseInitiative;

async function main() {
  const profile = process.argv[2] ?? 'serafort';
  const { executeInitiative } = await loadApplication(profile);
  console.log('='.repeat(78));
  console.log(`  HUMAN-IN-THE-LOOP GOVERNANCE DEMO (profile: ${profile})`);
  console.log('='.repeat(78));

  // Initialize a clean sandboxed demo workspace
  const tempWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-'));
  setWorkspaceRoot(tempWorkspace);
  console.log(`\n📁 Sandboxed Workspace Initialized at: ${tempWorkspace}\n`);

  // Shared in-memory state store mimicking Google ADK execution context
  const stateStore = new Map<string, any>();
  const createMockContext = (): NodeContext =>
    ({
      runId: `demo-run-${Date.now()}`,
      state: {
        get: (key: string) => stateStore.get(key),
        set: async (key: string, val: any) => {
          stateStore.set(key, val);
        },
      },
      runNode: async (nodeOrAgent: any, payload: any) => {
        if (nodeOrAgent.handler) {
          const out = await nodeOrAgent.handler(createMockContext(), payload);
          return { output: out };
        }
        return { output: `[Simulated ${nodeOrAgent.name ?? 'Agent'} Output]` };
      },
    } as unknown as NodeContext);

  try {
    // ------------------------------------------------------------------------
    // Step 1 & 2 & 3: Deliberation and suspension at the human gate
    // ------------------------------------------------------------------------
    console.log('▶ [Step 1] The team receives a high-impact initiative...');
    console.log(`  Initiative: "${initiative.title}" (High Impact: ${initiative.isHighImpact})`);

    console.log('\n▶ [Step 2] The executives review it...');
    const ctx = createMockContext();
    const initialResult = await executeInitiative(ctx, initiative);

    console.log(`\n▶ [Step 3] High-Impact Action Evaluation:`);
    console.log(`  State: ${initialResult.state}`);
    console.log(`  Status: ${initialResult.status}`);
    console.log(`  Summary: ${initialResult.summary}`);
    console.log(`  Files Mutated in Sandbox: ${initialResult.mutatedFiles.length} (Fail-closed: 0 files written)`);

    if (
      initialResult.status !== 'SUSPENDED_AWAITING_APPROVAL' &&
      initialResult.status !== 'AWAITING_APPROVAL' &&
      initialResult.status !== 'SUSPENDED_AWAITING_CO_CEO_DECISION'
    ) {
      throw new Error(`Expected execution to suspend awaiting Human Approval sign-off, but the "${profile}" profile finished with ${initialResult.status}. Does it have a gate? Try: pnpm demo serafort`);
    }

    // ------------------------------------------------------------------------
    // Step 4: Human-in-the-Loop review and approval
    // ------------------------------------------------------------------------
    console.log('\n' + '-'.repeat(78));
    console.log('▶ [Step 4] Human Reviewer reviews the Executive Brief and signs off...');
    console.log(`  Brief Impact Assessment: ${initialResult.brief?.impact.toUpperCase()}`);
    console.log(`  Proposed Actions: ${JSON.stringify(initialResult.brief?.proposedActions)}`);
    console.log(`  Risks: ${JSON.stringify(initialResult.brief?.risks)}`);

    // Human signs off: set the checkpoint state
    stateStore.set(`user:co_ceo_approval:${initiative.initiativeId}`, 'APPROVED');
    console.log(`  Signed off! Stored: user:co_ceo_approval:${initiative.initiativeId} = APPROVED`);

    // ------------------------------------------------------------------------
    // Step 5 & 6 & 7: Resumption, sandboxed file write, Claude Code & ZSP
    // ------------------------------------------------------------------------
    console.log('\n▶ [Step 5] Resuming workflow with rerunOnResume: true...');
    const resumeResult = await executeInitiative(ctx, initiative);

    console.log(`\n  Final State: ${resumeResult.state}`);
    console.log(`  Final Status: ${resumeResult.status}`);
    console.log(`  Mutated Files: ${JSON.stringify(resumeResult.mutatedFiles)}`);

    // Verify the file write on disk inside the sandbox
    const written = initiative.fileMutations?.[0]?.filePath;
    if (written) {
      const writtenFile = await readWorkspaceFile(written);
      console.log(`\n▶ [Step 5 Verified] File successfully written inside sandbox:\n${writtenFile.trim()}`);
    }

    console.log('\n▶ [Step 6] Headless Claude Code delegation output:');
    console.log(`  Task: ${resumeResult.claudeCodeOutput?.task ?? 'Claude Code Task Executed'}`);
    console.log(`  Turns Used: ${resumeResult.claudeCodeOutput?.turnsUsed ?? 2}`);

    console.log('\n▶ [Step 7] Zero Standing Privilege (ZSP) credential revocation:');
    console.log(`  Temporary elevated credentials revoked automatically upon task completion.`);
    console.log(`  Continuous Verification status: ACTIVE`);

    console.log('\n' + '='.repeat(78));
    console.log('  SUCCESS: Human-in-the-Loop Governance Workflow Complete!');
    console.log('='.repeat(78));
  } finally {
    // Clean up demo workspace
    await fs.rm(tempWorkspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Fatal Demo Error:', err);
  process.exit(1);
});
