import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { setWorkspaceRoot, getWorkspaceRoot, sanitizePath, readWorkspaceFile, writeWorkspaceFile, listWorkspaceDir, readWorkspaceFileTool, writeWorkspaceFileTool, listWorkspaceDirTool, runClaudeCode, runClaudeCodeTool, connectWorkspaceProject, connectProjectWorkspaceTool, runTestOrBuildTool, evaluateZeroTrustPolicyTool, finOpsBudgetAssessmentTool } from '../src/core/index.js';
import { godlion, serafort, executeInitiative, DevlopementInitiative } from './support/apps.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';

const { getAgent } = godlion;
const productManagerAgent = getAgent('product-manager');
const systemArchitectAgent = getAgent('system-architect');
const softwareEngineerAgent = getAgent('software-engineer');
const devOpsAgent = getAgent('dev-ops');

describe('Devlopement Matrix & Human-in-the-Loop Orchestrator', () => {
  let testWorkspaceDir: string;

  beforeAll(async () => {
    testWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-test-'));
    setWorkspaceRoot(testWorkspaceDir);
  });

  afterAll(async () => {
    try {
      await fs.rm(testWorkspaceDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('Sandboxed Filesystem Tools & Path-Traversal Guardrails', () => {
    it('writes and reads files safely within the sandboxed workspace', async () => {
      const relativePath = 'src/components/PasskeyButton.tsx';
      const fileContent = 'export const PasskeyButton = () => <button>Authenticate</button>;';

      const writeResult = await writeWorkspaceFile(relativePath, fileContent);
      expect(writeResult.filePath).toContain('PasskeyButton.tsx');
      expect(writeResult.bytesWritten).toBeGreaterThan(0);

      const readContent = await readWorkspaceFile(relativePath);
      expect(readContent).toBe(fileContent);
    });

    it('lists directory contents accurately', async () => {
      await writeWorkspaceFile('docs/architecture.md', '# Serafort Architecture');
      await writeWorkspaceFile('docs/ciso-brief.md', '# Zero-Trust Brief');

      const entries = await listWorkspaceDir('docs');
      const names = entries.map(e => e.name);
      expect(names).toContain('architecture.md');
      expect(names).toContain('ciso-brief.md');
    });

    it('blocks path traversal attacks attempting to escape workspace', () => {
      expect(() => {
        sanitizePath('../../../etc/passwd');
      }).toThrow(/Security Violation/);

      expect(() => {
        sanitizePath('..\\..\\Windows\\System32\\cmd.exe');
      }).toThrow(/Security Violation/);
    });

    it('executes read, write, and list tools via ADK FunctionTool interface', async () => {
      const writeRes = await invokeTool(writeWorkspaceFileTool, {
        filePath: 'config/app.json',
        content: JSON.stringify({ app: 'serafort', version: '2.0.0' }),
      });
      expect(writeRes.status).toBe('SUCCESS');

      const readRes = await invokeTool(readWorkspaceFileTool, {
        filePath: 'config/app.json',
      });
      expect(readRes.status).toBe('SUCCESS');
      expect(JSON.parse(readRes.content).app).toBe('serafort');

      const listRes = await invokeTool(listWorkspaceDirTool, {
        dirPath: 'config',
      });
      expect(listRes.status).toBe('SUCCESS');
      expect(listRes.entries.length).toBeGreaterThan(0);
    });
  });

  describe('Sub-AI Delegation Tool (Headless Claude Code)', () => {
    it('fails closed as BLOCKED when Claude Code is unavailable in tests', async () => {
      const result = await runClaudeCode({
        prompt: 'Refactor passkey registration flow to enforce WebAuthn Level 3',
        workingDir: '.',
        maxTurns: 3,
        allowedTools: 'Bash,Read,Edit',
      });

      expect(result.status).toBe('BLOCKED');
      expect(result.simulated).toBe(true);
      expect(result.output).toBeNull();
      expect(result.error).toMatch(/Claude Code is unavailable/);
    });

    it('executes runClaudeCodeTool through ADK FunctionTool wrapper and reports the blocked result', async () => {
      const res = await invokeTool(runClaudeCodeTool, {
        prompt: 'Verify MFA bypass resistance',
        workingDir: '.',
        allowedTools: 'Read',
        maxTurns: 1,
      });

      expect(res.status).toBe('BLOCKED');
      expect(res.error).toMatch(/Claude Code is unavailable/);
    });
  });

  describe('Zero-Trust Governance & FinOps Tools', () => {
    it('evaluates normal operational resources as ALLOW', async () => {
      const res = await invokeTool(evaluateZeroTrustPolicyTool, {
        tenantId: 'serafort-core',
        action: 'READ_DOC',
        resource: 'docs/readme.md',
      });

      expect(res.decision).toBe('ALLOW');
      expect(res.riskScore).toBeLessThan(0.5);
      expect(res.standingPrivilegeRevocationScheduled).toBe(true);
    });

    it('flags sensitive credential or secret files as REQUIRE_ELEVATION', async () => {
      const res = await invokeTool(evaluateZeroTrustPolicyTool, {
        tenantId: 'serafort-core',
        action: 'ACCESS_VAULT_KEYS',
        resource: 'config/credentials.secret.env',
      });

      expect(res.decision).toBe('REQUIRE_ELEVATION');
      expect(res.riskScore).toBeGreaterThan(0.5);
    });

    it('evaluates FinOps budget envelope', async () => {
      const res = await invokeTool(finOpsBudgetAssessmentTool, {
        initiativeId: 'init-finops-101',
        estimatedTokens: 25000,
        maxBudgetUsd: 50,
      });

      expect(res.withinBudget).toBe(true);
      expect(res.status).toBe('APPROVED_BY_BUDGET');
    });
  });

  describe('Agents Initializations', () => {
    it('initializes the pipeline agents with appropriate tools and names', () => {
      expect(productManagerAgent.name).toBe('ProductManagerAgent');
      expect(systemArchitectAgent.name).toBe('SystemArchitectAgent');
      expect(softwareEngineerAgent.name).toBe('SoftwareEngineerAgent');
      expect(devOpsAgent.name).toBe('DevOpsAgent');

      expect(softwareEngineerAgent.tools.length).toBeGreaterThanOrEqual(4);
      expect(devOpsAgent.tools.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('Co-CEO Human-in-the-Loop Orchestration', () => {
    function createMockContext(initialState: Record<string, any> = {}) {
      const stateMap = new Map<string, any>(Object.entries(initialState));
      return {
        runId: 'test-run-serafort-001',
        state: {
          get: (key: string) => stateMap.get(key),
          set: (key: string, val: any) => stateMap.set(key, val),
        },
        runNode: async (nodeOrAgent: any, input: any) => {
          if (nodeOrAgent.handler) {
            const out = await nodeOrAgent.handler(createMockContext(Object.fromEntries(stateMap)), input);
            return { output: out };
          }
          return { output: `Processed by ${nodeOrAgent.name ?? 'Agent'}` };
        },
      } as any;
    }

    it('executes low-impact initiatives automatically without suspension', async () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-docs-001',
        title: 'Update Developer Documentation',
        description: 'Refresh API endpoints documentation in docs folder',
        requestedBy: 'TechnicalWriter',
        isHighImpact: false,
        targetDirectory: 'docs',
        allocatedBudgetUsd: 20,
        fileMutations: [
          { filePath: 'docs/api_reference.md', content: '# API Reference v2' },
        ],
      };

      const ctx = createMockContext();
      const result = await serafort.executeInitiative(ctx, initiative);

      expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(result.mutatedFiles).toContain('docs/api_reference.md');

      // Verify file was written to disk
      const content = await readWorkspaceFile('docs/api_reference.md');
      expect(content).toBe('# API Reference v2');
    });

    it('halts and suspends high-impact initiatives awaiting Human Reviewer decision', async () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-prod-migration-002',
        title: 'Core Authentication Engine Overhaul',
        description: 'Rewrite production session validator and rotate master JWT keys',
        requestedBy: 'EngineeringLead',
        isHighImpact: true,
        targetDirectory: 'src/auth',
        allocatedBudgetUsd: 500,
        fileMutations: [
          { filePath: 'src/auth/session.ts', content: 'export const session = true;' },
        ],
        claudeCodeTask: {
          prompt: 'Refactor session middleware to enforce ZSP',
          workingDir: 'src/auth',
          maxTurns: 5,
        },
      };

      const ctx = createMockContext();
      const result = await serafort.executeInitiative(ctx, initiative);

      expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
      expect(result.executiveBrief.requiresHumanCoCeoApproval).toBe(true);
      expect(result.mutatedFiles.length).toBe(0);
    });

    it('handles Human Reviewer rejection cleanly', async () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-unapproved-spend-003',
        title: 'Spin up unbudgeted GPU cluster',
        description: 'Deploy 8x H100 GPUs for experimental fine-tuning',
        requestedBy: 'R&D',
        isHighImpact: true,
        allocatedBudgetUsd: 10000,
      };

      const ctx = createMockContext({
        'user:co_ceo_approval:init-unapproved-spend-003': 'REJECTED',
        'user:co_ceo_rejection_reason:init-unapproved-spend-003': 'Exceeds quarterly R&D budget envelope.',
      });

      const result = await serafort.executeInitiative(ctx, initiative);
      expect(result.status).toBe('REJECTED');
      expect(result.summary).toContain('Exceeds quarterly R&D budget envelope.');
    });

    it('resumes and executes successfully once Human Reviewer signs off', async () => {
      const initiative: DevlopementInitiative = {
        initiativeId: 'init-approved-feature-004',
        title: 'Deploy Zero-Trust Gateway Connector',
        description: 'Create zero-trust gateway service in src/gateway',
        requestedBy: 'SecOpsArchitect',
        isHighImpact: true,
        allocatedBudgetUsd: 150,
        fileMutations: [
          { filePath: 'src/gateway/connector.ts', content: 'export const gatewayReady = true;' },
        ],
        claudeCodeTask: {
          prompt: 'Generate unit tests for gateway connector',
          workingDir: 'src/gateway',
          maxTurns: 2,
        },
      };

      // Simulating the checkpoint resumption when Co-CEO sets approval
      const ctx = createMockContext({
        'user:co_ceo_approval:init-approved-feature-004': 'APPROVED',
      });

      const result = await serafort.executeInitiative(ctx, initiative);
      expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(result.mutatedFiles).toContain('src/gateway/connector.ts');

      // Verify file was written
      const content = await readWorkspaceFile('src/gateway/connector.ts');
      expect(content).toBe('export const gatewayReady = true;');

      // Verify Tier 2 & Tier 3 deliverables attached to execution result
      expect(result.prd).toBeDefined();
      expect(result.prd?.title).toBe(initiative.title);
      expect(result.prd?.userStories.length).toBeGreaterThan(0);
      expect(result.prd?.acceptanceCriteria.length).toBeGreaterThan(0);

      expect(result.architectureSpec).toBeDefined();
      expect(result.architectureSpec?.subsystemsImpacted).toContain('src/gateway');
      expect(result.architectureSpec?.moduleContracts.length).toBeGreaterThan(0);

      expect(result.uiUxDeliverable).toBeDefined();
      expect(result.uiUxDeliverable?.wcagCompliance).toBe('WCAG 2.1 AA Compliant');

      expect(result.devOpsDeliverable).toBeDefined();
      expect(result.devOpsDeliverable?.buildPassed).toBe(true);

      expect(result.qualityGateResult).toBeDefined();
      expect(result.qualityGateResult?.passed).toBe(true);
      expect(result.qualityGateResult?.zeroTrustAuditPassed).toBe(true);
    });
  });

  describe('3-Tier Pyramidal Enterprise Nodes & QualityGate Isolation', () => {
    function createMockContext(initialState: Record<string, any> = {}) {
      const stateMap = new Map<string, any>(Object.entries(initialState));
      return {
        runId: 'test-run-tier-nodes-001',
        state: {
          get: (key: string) => stateMap.get(key),
          set: (key: string, val: any) => stateMap.set(key, val),
        },
        runNode: async (nodeOrAgent: any, input: any) => {
          if (nodeOrAgent.handler) {
            const out = await nodeOrAgent.handler(createMockContext(Object.fromEntries(stateMap)), input);
            return { output: out };
          }
          return { output: `Processed by ${nodeOrAgent.name ?? 'Agent'}` };
        },
      } as any;
    }

    const testInitiative: DevlopementInitiative = {
      initiativeId: 'init-pyramid-001',
      title: 'Passkey Biometric WebAuthn Layer',
      description: 'Implement FIDO2 WebAuthn authentication with Level 3 biometric authenticators',
      requestedBy: 'ProductExecutive',
      isHighImpact: false,
      targetDirectory: 'src/auth',
    };

    it('generates structured PRD through ProductManagementNode', async () => {
      const { productManagementNode } = await import('./support/apps.js');
      const ctx = createMockContext();
      const prdRes = await ctx.runNode(productManagementNode, { initiative: testInitiative });
      const prd = prdRes.output;

      expect(prd.initiativeId).toBe('init-pyramid-001');
      expect(prd.targetPersonas).toContain('IAM_ADMINISTRATOR');
      expect(prd.userStories.length).toBeGreaterThan(0);
      expect(prd.acceptanceCriteria.length).toBeGreaterThan(0);
      expect(prd.nonFunctionalRequirements).toContain('Sub-180ms continuous verification latency');
    });

    it('generates modular architecture specifications through LeadArchitectNode', async () => {
      const { leadArchitectNode } = await import('./support/apps.js');
      const ctx = createMockContext();
      const archRes = await ctx.runNode(leadArchitectNode, { initiative: testInitiative });
      const spec = archRes.output;

      expect(spec.initiativeId).toBe('init-pyramid-001');
      expect(spec.subsystemsImpacted).toContain('src/auth');
      expect(spec.moduleContracts.length).toBeGreaterThan(0);
      expect(spec.engineeringDirectives.length).toBeGreaterThan(0);
    });

    it('enforces QualityGate detection and flags high-risk files', async () => {
      const { qualityGateNode } = await import('./support/apps.js');
      const ctx = createMockContext();

      // Normal safe file
      const safeGate = await ctx.runNode(qualityGateNode, {
        initiative: testInitiative,
        mutatedFiles: ['src/auth/provider.ts'],
        devOpsResult: { initiativeId: 'init-pyramid-001', buildPassed: true, testsPassed: true, containerChecksPassed: true },
      });
      expect(safeGate.output.passed).toBe(true);
      expect(safeGate.output.zeroTrustAuditPassed).toBe(true);

      // Sensitive credential file violating Zero-Trust policy
      const blockedGate = await ctx.runNode(qualityGateNode, {
        initiative: testInitiative,
        mutatedFiles: ['config/master_credentials.secret.env'],
        devOpsResult: { initiativeId: 'init-pyramid-001', buildPassed: true, testsPassed: true, containerChecksPassed: true },
      });
      expect(blockedGate.output.passed).toBe(false);
      expect(blockedGate.output.zeroTrustAuditPassed).toBe(false);
      expect(blockedGate.output.findings.length).toBeGreaterThan(0);
    });
  });

  describe('Dynamic Codebase & Arbitrary Project Connection', () => {
    let customProjectDir: string;

    beforeAll(async () => {
      customProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'arbitrary-project-'));
      // Create typical project structure
      await fs.mkdir(path.join(customProjectDir, 'src', 'modules'), { recursive: true });
      await fs.writeFile(
        path.join(customProjectDir, 'package.json'),
        JSON.stringify({ name: 'arbitrary-microservice', version: '1.0.0' }, null, 2)
      );
      await fs.writeFile(
        path.join(customProjectDir, 'src', 'index.ts'),
        'export const APP_NAME = "ArbitraryMicroservice";\n'
      );
    });

    afterAll(async () => {
      try {
        await fs.rm(customProjectDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup
      }
    });

    it('connects to any codebase folder dynamically via connectWorkspaceProject', async () => {
      const result = await connectWorkspaceProject(customProjectDir);

      expect(result.status).toBe('CONNECTED');
      expect(result.isNodeProject).toBe(true);
      expect(result.projectName).toBe(path.basename(customProjectDir));
      expect(getWorkspaceRoot()).toBe(path.resolve(customProjectDir));

      const entries = await listWorkspaceDir('.');
      const names = entries.map((e) => e.name);
      expect(names).toContain('package.json');
      expect(names).toContain('src');
    });

    it('invokes connectProjectWorkspaceTool via ADK FunctionTool interface', async () => {
      const toolRes = await invokeTool<any, any>(connectProjectWorkspaceTool, {
        projectPath: customProjectDir,
      });

      expect(toolRes.status).toBe('CONNECTED');
      expect(toolRes.isNodeProject).toBe(true);
      expect(toolRes.projectPath).toBe(path.resolve(customProjectDir));
    });

    it('executes an enterprise initiative targeted at the custom connected codebase', async () => {
      const customInitiative: DevlopementInitiative = {
        initiativeId: 'init-custom-codebase-99',
        title: 'Refactor Custom Microservice Module',
        description: 'Applies automated TypeScript refactor inside pointed project directory.',
        requestedBy: 'Executive Operator',
        workspaceRoot: customProjectDir,
        targetDirectory: 'src/modules',
        isHighImpact: false,
        fileMutations: [
          {
            filePath: 'src/modules/health.ts',
            content: 'export const healthCheck = () => ({ status: "OK", timestamp: Date.now() });\n',
          },
        ],
      };

      const stateStore = new Map<string, any>();
      const mockCtx = {
        state: {
          get: (key: string) => stateStore.get(key),
          set: (key: string, val: any) => stateStore.set(key, val),
        },
        runNode: async (node: any, payload: any) => {
          if (node.name === 'CeoDecompositionNode') {
            return { output: { executiveStrategy: 'Strategy for custom project' } };
          }
          if (node.name === 'CtoPlanningNode') {
            return { output: { technicalPlan: 'CTO plan for custom project' } };
          }
          if (node.name === 'CisoAuditNode') {
            return { output: { securityAudit: 'Zero-Trust verified for custom project' } };
          }
          if (node.name === 'CfoBudgetNode') {
            return { output: { financialAssessment: 'Within budget envelope' } };
          }
          if (node.name === 'ProductManagementNode') {
            return { output: { initiativeId: payload.initiative.initiativeId, title: payload.initiative.title } };
          }
          if (node.name === 'LeadArchitectNode') {
            return {
              output: {
                initiativeId: payload.initiative.initiativeId,
                subsystemsImpacted: ['src/modules'],
                moduleContracts: [],
                interfaceSpecifications: 'Strict typed interface',
              },
            };
          }
          if (node.name === 'SoftwareEngineerNode') {
            // Apply mutations inside pointed workspace
            const written = await writeWorkspaceFile('src/modules/health.ts', 'export const healthCheck = () => ({ status: "OK" });');
            return { output: { initiativeId: payload.initiative.initiativeId, mutatedFiles: [written.filePath] } };
          }
          if (node.name === 'UxUiDesignNode') {
            return { output: { wcagCompliance: 'WCAG 2.1 AA Compliant' } };
          }
          if (node.name === 'DevOpsNode') {
            return { output: { buildPassed: true, testsPassed: true, containerChecksPassed: true } };
          }
          if (node.name === 'QualityGateNode') {
            return { output: { passed: true, zeroTrustAuditPassed: true, testValidationPassed: true, findings: [] } };
          }
          return { output: {} };
        },
      } as any;

      const execResult = await executeInitiative(mockCtx, customInitiative);
      expect(execResult.status).toBe('EXECUTED_SUCCESSFULLY');
      expect(getWorkspaceRoot()).toBe(path.resolve(customProjectDir));

      // Verify the file was written to the custom codebase folder on disk
      const createdFileContent = await fs.readFile(path.join(customProjectDir, 'src', 'modules', 'health.ts'), 'utf-8');
      expect(createdFileContent).toContain('healthCheck');
    });

    it('runs test and build tool inside custom subDirectory of connected project', async () => {
      const buildRes = await invokeTool<any, any>(runTestOrBuildTool, {
        subDirectory: 'src',
        command: 'npm test',
      });

      expect(buildRes.status).toBe('SUCCESS');
      expect(buildRes.simulated).toBe(true);
      expect(buildRes.subDirectory).toBe('src');
    });
  });
});

