import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { serafort, DevlopementInitiative } from './support/apps.js';

// The flags asserted here (requiresCeo, requiresHumanCoCeo...) are those of the enterprise workflow
const { executeInitiative, resolveExecutionPlan } = serafort;
import type { NodeContext } from '@google/adk';

describe('Dynamic Intent Router & Conditional Agent Dispatcher', () => {
  let testWorkspaceDir: string;

  beforeEach(async () => {
    testWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-router-test-'));
    setWorkspaceRoot(testWorkspaceDir);
    setRepoPath(testWorkspaceDir);
  });

  afterEach(async () => {
    try {
      await fs.rm(testWorkspaceDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  });

  describe('Prompt Intent Classification', () => {
    it('skips the product tier for standard engineering bugfixes and typos', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-bugfix-1',
        title: 'Fix typo in README documentation',
        description: 'Correct spelling in quickstart guide',
        requestedBy: 'Developer',
        isHighImpact: false,
        targetDirectory: 'docs',
        fileMutations: [{ filePath: 'docs/README.md', content: '# Welcome to Serafort' }],
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('BUGFIX_OR_QUICK_EDIT');
      expect(plan.requiresHumanCoCeo).toBe(false);
      expect(plan.requiresPrd).toBe(false);
      expect(plan.requiresArchitect).toBe(false);
      expect(plan.requiresEngineer).toBe(true);
      expect(plan.requiresQualityGate).toBe(true);
      expect(plan.bypassedAgents).toContain('ProductManagerAgent (PM)');
    });

    it('skips the product tier for feature engineering tasks', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-eng-1',
        title: 'Add pagination to User API endpoints',
        description: 'Implement limit and offset query parameters in user controller',
        requestedBy: 'BackendEngineer',
        isHighImpact: false,
        targetDirectory: 'src/api',
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('ENGINEERING_FEATURE');
      expect(plan.requiresHumanCoCeo).toBe(false);
      expect(plan.requiresArchitect).toBe(true);
      expect(plan.requiresEngineer).toBe(true);
      expect(plan.requiresDevOps).toBe(true);
      expect(plan.bypassedAgents).toContain('UxUiDesignerAgent (UI/UX)');
    });

    it('skips the product tier for UI/UX styling and design token tasks', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-ui-1',
        title: 'Improve button glassmorphism styling and WCAG contrast',
        description: 'Refactor Bento UI components for dark mode accessibility',
        requestedBy: 'Designer',
        isHighImpact: false,
        targetDirectory: 'src/ui/components',
        fileMutations: [{ filePath: 'src/ui/Button.css', content: '.btn { color: white; }' }],
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('UI_UX_DESIGN');
      expect(plan.requiresHumanCoCeo).toBe(false);
      expect(plan.requiresUiUx).toBe(true);
      expect(plan.requiresEngineer).toBe(true);
      expect(plan.bypassedAgents).toContain('ProductManagerAgent (PM)');
    });

    it('skips the product tier for security and vulnerability audits', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-sec-1',
        title: 'Zero-Trust security audit for hardcoded credential leaks',
        description: 'Scan workspace files for leaked tokens and verify ZSP compliance',
        requestedBy: 'SecurityEngineer',
        isHighImpact: false,
        targetDirectory: 'src/security',
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('SECURITY_AUDIT');
      expect(plan.requiresHumanCoCeo).toBe(false);
      expect(plan.requiresArchitect).toBe(true);
      expect(plan.requiresQualityGate).toBe(true);
      expect(plan.bypassedAgents).toContain('ProductManagerAgent (PM)');
    });

    it('matches target directories by path segment, not substring', () => {
      const plan = resolveExecutionPlan({
        initiativeId: 'task-dir-1',
        title: 'Add retry logic to the export service',
        description: 'Retry failed exports with backoff',
        requestedBy: 'Dev',
        isHighImpact: false,
        targetDirectory: 'src/build/guides',
      });
      expect(plan.archetype).toBe('ENGINEERING_FEATURE');
      expect(plan.requiresUiUx).toBe(false);
    });

    it('skips the product tier for DevOps and container setup tasks', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-devops-1',
        title: 'Optimize multi-stage Dockerfile and CI/CD GitHub Actions',
        description: 'Reduce Docker image layer size and add test runner pipeline',
        requestedBy: 'DevOpsEngineer',
        isHighImpact: false,
        targetDirectory: '.github/workflows',
        fileMutations: [{ filePath: 'Dockerfile', content: 'FROM node:22-alpine' }],
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('DEVOPS_INFRA');
      expect(plan.requiresHumanCoCeo).toBe(false);
      expect(plan.requiresDevOps).toBe(true);
      expect(plan.requiresQualityGate).toBe(true);
      expect(plan.bypassedAgents).toContain('ProductManagerAgent (PM)');
    });

    it('runs every tier and asks the Human Reviewer when task is a strategic initiative', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-strategic-1',
        title: 'Corporate Strategic Enterprise Restructuring for Q4',
        description: 'Executive decomposition of cross-department SaaS pricing model overhaul',
        requestedBy: 'BoardOfDirectors',
        isHighImpact: true,
        allocatedBudgetUsd: 5000,
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('STRATEGIC_ENTERPRISE');
      expect(plan.requiresPrd).toBe(true);
      expect(plan.requiresArchitect).toBe(true);
      expect(plan.requiresUiUx).toBe(true);
      expect(plan.requiresDevOps).toBe(true);
      expect(plan.requiresHumanCoCeo).toBe(true);
      expect(plan.activeAgents).toContain('ProductManagerAgent (PM)');
    });

    it('honors explicit executionArchetype override', () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'task-override-1',
        title: 'Any prompt title',
        description: 'Any description',
        requestedBy: 'Tester',
        executionArchetype: 'BUGFIX_OR_QUICK_EDIT',
      };

      const plan = resolveExecutionPlan(initiative);
      expect(plan.archetype).toBe('BUGFIX_OR_QUICK_EDIT');
      expect(plan.requiresPrd).toBe(false);
    });
  });

  describe('Conditional Execution Verification', () => {
    function createTrackingContext(stateInit: Record<string, any> = {}) {
      const invokedNodes: string[] = [];
      const stateMap = new Map<string, any>(Object.entries(stateInit));
      const ctx = {
        runId: `test-router-run-${Date.now()}`,
        invokedNodes,
        state: {
          get: (key: string) => stateMap.get(key),
          set: (key: string, val: any) => stateMap.set(key, val),
        },
        runNode: async (nodeOrAgent: any, input: any) => {
          const name = nodeOrAgent.name ?? 'Unnamed';
          invokedNodes.push(name);
          if (nodeOrAgent.handler) {
            const out = await nodeOrAgent.handler(ctx, input);
            return { output: out };
          }
          return { output: `[${name}] processed successfully` };
        },
      } as any;
      return ctx;
    }

    it('does NOT call the product or architecture tiers for a bug fix task', async () => {
      const ctx = createTrackingContext();
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-bugfix-test',
        title: 'Fix typo in settings error message',
        description: 'Update the validation string in messages.ts',
        requestedBy: 'Developer',
        isHighImpact: false,
        fileMutations: [
          { filePath: 'src/messages.ts', content: 'export const msg = "Valid input required";' },
        ],
      };

      const result = await executeInitiative(ctx, initiative);

      expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
      // The planning tiers were never called!
      expect(ctx.invokedNodes).not.toContain('ProductManagementNode');
      expect(ctx.invokedNodes).not.toContain('LeadArchitectNode');
      // The SoftwareEngineer and QualityGate DID execute!
      expect(ctx.invokedNodes).toContain('SoftwareEngineerNode');
      expect(ctx.invokedNodes).toContain('QualityGateNode');
      // Deliverables and pass-through summaries are cleanly formed
      expect(result.mutatedFiles).toContain('src/messages.ts');
    });

    it('DOES call every tier when the initiative is routed as strategic', async () => {
      const ctx = createTrackingContext();
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-strategic-test',
        title: 'Strategic governance initiative for platform overhaul',
        description: 'Delivery across every tier of the pipeline',
        requestedBy: 'ExecutiveLeadership',
        executionArchetype: 'STRATEGIC_ENTERPRISE',
        isHighImpact: false, // Low impact to auto-complete without suspension
        // The stub's executives do not answer in the shape a verdict needs, which correctly puts a run in front of a human;
        // the operator's own delegation lets this test look at the stages instead
        autonomousDelegation: true,
        fileMutations: [
          { filePath: 'src/strategy.md', content: '# Strategic Charter' },
        ],
      };

      const result = await executeInitiative(ctx, initiative);

      expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
      // In a strategic initiative every tier IS called!
      expect(ctx.invokedNodes).toEqual(
        expect.arrayContaining(['ProductManagementNode', 'LeadArchitectNode', 'SoftwareEngineerNode', 'UxUiDesignNode', 'DevOpsNode', 'QualityGateNode'])
      );
    });
  });
});
