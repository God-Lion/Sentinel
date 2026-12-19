import { describe, expect, it } from 'vitest';
import {
  ApprovalBriefSchema,
  CoreExecutionResultSchema,
  ReviewerDecisionSchema,
  StateSchema,
  ExecutionStatusSchema,
} from '../src/core/app/schemas.js';
import {
  createHandoffSchemas,
  registerHandoffSchema,
  handoffSchemas,
} from '../src/core/app/handoffs.js';
import {
  HumanApprovalGate,
  ExecutiveStateEngine,
  InitiativeContext,
  computeDecisionSignature,
  approvalSigningSecretFromEnv,
} from '../src/core/security/executiveStateEngine.js';

const DAG_SIGNING_SECRET = 'dag-test-secret-12345';

beforeEach(() => {
  process.env.PIPELINE_APPROVAL_SIGNING_SECRET = DAG_SIGNING_SECRET;
});
import {
  createWorkflowHost,
  HostOverrides,
} from '../src/core/app/host.js';
import {
  genericVerifyAction,
  genericValidationAction,
  engineeringActions,
} from '../src/core/app/engineering.js';
import {
  BUILTIN_PROFILES_DIR,
  REPO_ROOT,
  discoverProfiles,
  loadProfile,
  createProfileApplication,
  RawManifestSchema,
} from '../src/core/app/profile.js';
import { toInitiative } from '../src/core/board/service.js';
import { resolve, join } from 'node:path';
import { z } from 'zod';
import {
  ProductRequirementsDocumentSchema,
  CSuiteExecutiveBriefSchema,
} from '../src/core/domain/index.js';

describe('Domain-Agnostic Architecture Decoupling', () => {
  describe('1. State Transitions & Generic HumanApprovalGate', () => {
    it('supports generic reviewer approval gate with custom approverRole', () => {
      const initialCtx: InitiativeContext = {
        id: 'init-101',
        title: 'Publish Investigative Article',
        isHighImpact: true,
        proposer: 'senior-writer',
        state: 'DRAFT',
        approverRole: 'editor',
        payload: { wordCount: 4200, category: 'investigative' },
        auditTrail: [],
      };

      // Transition DRAFT -> EXECUTIVE_REVIEW
      let ctx = HumanApprovalGate.transition(initialCtx, {
        type: 'SUBMIT_REVIEW',
        actor: 'senior-writer',
      });
      expect(ctx.state).toBe('EXECUTIVE_REVIEW');

      // Escalate to generic approval gate -> SUSPENDED_AWAITING_APPROVAL
      ctx = HumanApprovalGate.transition(ctx, {
        type: 'ESCALATE_TO_APPROVAL',
        actor: 'managing-editor',
      });
      expect(ctx.state).toBe('SUSPENDED_AWAITING_APPROVAL');

      // Approve decision by authorized editor
      ctx = HumanApprovalGate.transition(ctx, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'editor',
        approverRole: 'editor',
        signature: computeDecisionSignature('init-101', 'APPROVAL_DECISION', true, 'editor', DAG_SIGNING_SECRET, 'editor'),
      });

      expect(ctx.state).toBe('EXECUTING');
      expect(ctx.reviewerDecision?.approved).toBe(true);
      expect(ctx.reviewerDecision?.approverRole).toBe('editor');
      expect(ctx.reviewerDecision?.reviewer).toBe('editor');
    });

    it('rejects approval decision when reviewer does not match required approverRole', () => {
      const initialCtx: InitiativeContext = {
        id: 'init-102',
        title: 'Publish Investigative Article',
        isHighImpact: true,
        proposer: 'senior-writer',
        state: 'SUSPENDED_AWAITING_APPROVAL',
        approverRole: 'compliance-officer',
        payload: {},
        auditTrail: [],
      };

      const result = HumanApprovalGate.transition(initialCtx, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'intern',
        approverRole: 'intern',
        signature: computeDecisionSignature('init-102', 'APPROVAL_DECISION', true, 'intern', DAG_SIGNING_SECRET, 'intern'),
      });

      // Fail-closed invariant aborts execution
      expect(result.state).toBe('ABORTED');
      expect(result.reviewerDecision?.approved).toBe(false);
      expect(result.reviewerDecision?.reason).toContain('Unauthorized reviewer');
    });

    it('supports reviewer rejection and produces REJECTED status', () => {
      const initialCtx: InitiativeContext = {
        id: 'init-103',
        title: 'Deploy Unchecked Model',
        isHighImpact: false,
        proposer: 'ml-engineer',
        state: 'SUSPENDED_AWAITING_APPROVAL',
        approverRole: 'reviewer',
        payload: {},
        auditTrail: [],
      };

      const result = HumanApprovalGate.transition(initialCtx, {
        type: 'APPROVAL_DECISION',
        approved: false,
        reviewer: 'reviewer',
        approverRole: 'reviewer',
        signature: computeDecisionSignature('init-103', 'APPROVAL_DECISION', false, 'reviewer', DAG_SIGNING_SECRET, 'reviewer'),
        reason: 'Missing safety evaluation benchmarks.',
      });

      expect(result.state).toBe('REJECTED');
      expect(result.reviewerDecision?.approved).toBe(false);
      expect(result.reviewerDecision?.reason).toBe('Missing safety evaluation benchmarks.');
    });

    it('maintains backwards compatibility with ExecutiveStateEngine and co-ceo role', () => {
      const baseContext: InitiativeContext = {
        id: 'corp-200',
        title: 'M&A Acquisition Due Diligence',
        isHighImpact: true,
        proposer: 'cfo',
        state: 'DRAFT',
        payload: { targetCompany: 'Logistics Inc' },
        auditTrail: [],
      };

      let ctx = ExecutiveStateEngine.transition(baseContext, {
        type: 'SUBMIT_REVIEW',
        actor: 'cfo',
      });
      expect(ctx.state).toBe('EXECUTIVE_REVIEW');

      ctx = ExecutiveStateEngine.transition(ctx, {
        type: 'ESCALATE_TO_APPROVAL',
        actor: 'reviewer',
      });
      expect(ctx.state).toBe('SUSPENDED_AWAITING_APPROVAL');

      ctx = ExecutiveStateEngine.transition(ctx, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'human-approver',
        signature: computeDecisionSignature('corp-200', 'APPROVAL_DECISION', true, 'human-approver', DAG_SIGNING_SECRET),
      });

      expect(ctx.state).toBe('EXECUTING');
      expect(ctx.reviewerDecision?.approved).toBe(true);
    });
  });

  describe('2. Polymorphic Schemas and Envelopes', () => {
    it('validates generic non-software ApprovalBriefSchema', () => {
      const genericBrief = {
        initiativeId: 'research-42',
        title: 'Q3 Market Analysis Report',
        summary: 'Synthesis of user interviews and survey data.',
        impact: 'medium' as const,
        requestedBy: 'researcher-agent',
        proposedActions: ['distribute-to-stakeholders', 'post-to-slack'],
        risks: ['sample size variance'],
        context: {
          wordCount: 3500,
          chartsGenerated: 12,
          topic: 'Fintech Trends 2026',
        },
      };

      const parsed = ApprovalBriefSchema.safeParse(genericBrief);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.context).toEqual({
          wordCount: 3500,
          chartsGenerated: 12,
          topic: 'Fintech Trends 2026',
        });
      }
    });

    it('validates CoreExecutionResultSchema without requiring C-Suite fields', () => {
      const result = {
        initiativeId: 'media-88',
        status: 'EXECUTED_SUCCESSFULLY' as const,
        summary: 'Podcast episode audio cleaned and transcript exported.',
        artifacts: {
          transcriptPath: 'output/ep12-transcript.txt',
          durationSeconds: 1845,
          normalizedLufs: -14.2,
        },
        auditRecord: {
          reviewerDecision: 'approved',
          reviewerRole: 'audio-lead',
          reviewerId: 'lead-dan',
          executedAt: new Date().toISOString(),
        },
      };

      const parsed = CoreExecutionResultSchema.safeParse(result);
      expect(parsed.success).toBe(true);
    });

    it('allows domain-specific schemas to be imported independently', () => {
      // Test godlion PRD schema
      const prd = {
        initiativeId: 'godlion-001',
        title: 'Autonomous Router',
        executiveSummary: 'Engine was tightly coupled to corporate schemas; now decoupled.',
        targetPersonas: ['Engineers', 'Workflow Designers'],
        userStories: ['As a developer, I want generic stages so that I can run media pipelines.'],
        acceptanceCriteria: ['All tests pass.'],
        nonFunctionalRequirements: ['Zero regression'],
      };
      expect(ProductRequirementsDocumentSchema.safeParse(prd).success).toBe(true);

      // Test serafort C-Suite brief schema
      const csuite = {
        initiativeId: 'corp-101',
        title: 'Decoupling Architecture',
        ceoAssessment: 'Strategically aligned for multi-domain orchestration.',
        ctoAssessment: 'Decoupled domain schemas from core runtime.',
        cisoAssessment: 'Maintains zero-trust human-in-the-loop gate.',
        cfoAssessment: 'Reduces integration overhead.',
        actionRequired: 'Ratify architecture decoupling.',
        requiresHumanCoCeoApproval: true,
      };
      expect(CSuiteExecutiveBriefSchema.safeParse(csuite).success).toBe(true);
    });
  });

  describe('3. Pluggable Host Actions and Generic Verifiers', () => {
    it('creates host with custom domain actions and operations', async () => {
      let customActionRun = false;
      const customOverrides: any = {
        actions: {
          'render-video': async (run: any) => {
            customActionRun = true;
            return { rendered: true, args: run.args };
          },
        },
        operations: {
          'cms-publish': (target: any) => {
            return { published: true, target };
          },
        },
      };

      const host = createWorkflowHost(customOverrides);
      expect((host.actions as Record<string, any>)['render-video']).toBeDefined();
      expect(host.operations['cms-publish']).toBeDefined();

      const actionResult = await (host.actions as Record<string, any>)['render-video']({ args: { filename: 'video.mp4' } } as any);
      expect(actionResult).toEqual({ rendered: true, args: { filename: 'video.mp4' } });
      expect(customActionRun).toBe(true);

      const opResult = (host.operations['cms-publish'] as any)('blog/post-1');
      expect(opResult).toEqual({ published: true, target: 'blog/post-1' });
    });

    it('provides generic verification actions that do not assume code compilation', async () => {
      const mockRun: any = {
        scope: {
          request: {
            initiativeId: 'init-media-10',
            title: 'Verify Audio Quality',
          },
        },
        args: {
          commands: [],
          commandsOnly: true,
        },
        askAgent: async () => 'Audio passes loudness check.',
      };

      const verifySuccess = await genericVerifyAction(mockRun);
      expect((verifySuccess as any).passed).toBe(true);
      expect((verifySuccess as any).initiativeId).toBe('init-media-10');

      const validationSuccess = await genericValidationAction(mockRun);
      expect((validationSuccess as any).passed).toBe(true);
      expect((validationSuccess as any).summary).toContain('passed');
    });

    it('preserves engineeringActions for software pipelines', () => {
      expect(engineeringActions.implement).toBeDefined();
      expect(engineeringActions.verify).toBeDefined();
      expect(engineeringActions.quality_gate).toBeDefined();
      expect(engineeringActions.generic_verify).toBeDefined();
      expect(engineeringActions.generic_validation).toBeDefined();
    });
  });

  describe('4. Dynamic Handoff Schemas', () => {
    it('allows dynamic registration of domain-specific handoff deliverable schemas', () => {
      const ArticleDraftSchema = z.object({
        headline: z.string(),
        body: z.string(),
        sources: z.array(z.string()),
      });

      registerHandoffSchema('article-draft', ArticleDraftSchema);
      const retrieved = handoffSchemas['article-draft'];
      expect(retrieved).toBeDefined();

      const validDraft = {
        headline: 'AI Architecture Decoupled',
        body: 'The engine now runs any autonomous pipeline.',
        sources: ['https://example.com/spec'],
      };
      const checkRes = retrieved.check(validDraft);
      expect(checkRes.ok).toBe(true);
    });

    it('creates custom handoff schema map with createHandoffSchemas', () => {
      const MediaScriptSchema = z.object({
        scenes: z.array(z.object({ sceneNumber: z.number(), visual: z.string(), audio: z.string() })),
      });

      const map = createHandoffSchemas({
        'media-script': MediaScriptSchema,
      });

      expect(map['media-script']).toBeDefined();
      expect(map['prd_draft']).toBeDefined(); // Base schemas preserved
    });
  });

  describe('5. Multi-Domain Profile Starters Discovery', () => {
    const workspaceProfilesDir = resolve(REPO_ROOT, 'profiles');
    const roots = [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: workspaceProfilesDir, builtin: false },
    ];

    it('discovers software, corporate-governance, research-and-writing, and media-production profiles', () => {
      const { profiles } = discoverProfiles(roots);
      const profileIds = Array.from(profiles.keys());

      expect(profileIds).toContain('software-engineering');
      expect(profileIds).toContain('corporate-governance');
      expect(profileIds).toContain('research-and-writing');
      expect(profileIds).toContain('media-production');
      expect(profileIds).toContain('accounting');
      expect(profileIds).toContain('project-management');
      expect(profileIds).toContain('architecture');
      expect(profileIds).toContain('general-it');
    });

    it('configures domain-specific approverRoles on non-software profiles', () => {
      const { profiles } = discoverProfiles(roots);
      const researchProfile = loadProfile('research-and-writing', profiles);
      const mediaProfile = loadProfile('media-production', profiles);
      const corpProfile = loadProfile('corporate-governance', profiles);
      const accProfile = loadProfile('accounting', profiles);
      const pmProfile = loadProfile('project-management', profiles);
      const archProfile = loadProfile('architecture', profiles);
      const itProfile = loadProfile('general-it', profiles);

      expect(researchProfile.manifest.approverRole).toBe('editor');
      expect(mediaProfile.manifest.approverRole).toBe('creative-director');
      expect(corpProfile.manifest.approverRole).toBe('co-ceo');
      expect(accProfile.manifest.approverRole).toBe('controller');
      expect(pmProfile.manifest.approverRole).toBe('owner');
      expect(archProfile.manifest.approverRole).toBe('chief-architect');
      expect(itProfile.manifest.approverRole).toBe('it-director');
    });

    it('builds full runnable Applications for accounting, project management, architecture, and IT', () => {
      const { profiles } = discoverProfiles(roots);

      const accProfile = loadProfile('accounting', profiles);
      const accApp = createProfileApplication(accProfile);
      expect(accApp.name).toBe('Accounting & Finance');
      expect(accApp.workflows.has('reconciliation')).toBe(true);
      expect(Array.from(accApp.agents.keys()).sort()).toEqual(['financial-auditor', 'reconciler', 'tax-analyst'].sort());

      const pmProfile = loadProfile('project-management', profiles);
      const pmApp = createProfileApplication(pmProfile);
      expect(pmApp.name).toBe('Project Management Studio');
      expect(pmApp.workflows.has('pm-cycle')).toBe(true);
      expect(Array.from(pmApp.agents.keys()).sort()).toEqual(['risk-officer', 'scrum-master'].sort());

      const archProfile = loadProfile('architecture', profiles);
      const archApp = createProfileApplication(archProfile);
      expect(archApp.name).toBe('Enterprise & Cloud Architecture');
      expect(archApp.workflows.has('architecture-review')).toBe(true);
      expect(Array.from(archApp.agents.keys()).sort()).toEqual(['cost-estimator', 'security-reviewer', 'systems-architect'].sort());

      const itProfile = loadProfile('general-it', profiles);
      const itApp = createProfileApplication(itProfile);
      expect(itApp.name).toBe('General IT & Operations');
      expect(itApp.workflows.has('it-service')).toBe(true);
      expect(Array.from(itApp.agents.keys()).sort()).toEqual(['access-manager', 'asset-officer', 'support-engineer'].sort());
    });

    it('builds full runnable Applications for media-production and research-and-writing', () => {
      const { profiles } = discoverProfiles(roots);
      
      const mediaProfile = loadProfile('media-production', profiles);
      const mediaApp = createProfileApplication(mediaProfile);
      expect(mediaApp.name).toBe('Media Production');
      expect(mediaProfile.manifest.workflow).toBe('media');
      expect(mediaApp.workflows.has('media')).toBe(true);
      expect(mediaApp.agents.size).toBe(4);
      expect(Array.from(mediaApp.agents.keys())).toEqual([
        'asset-coordinator',
        'creative-director',
        'scriptwriter',
        'storyboard-artist',
      ]);

      const researchProfile = loadProfile('research-and-writing', profiles);
      const researchApp = createProfileApplication(researchProfile);
      expect(researchApp.name).toBe('Research & Writing');
      expect(researchProfile.manifest.workflow).toBe('research');
      expect(researchApp.workflows.has('research')).toBe(true);
      expect(researchApp.agents.size).toBe(3);
      expect(Array.from(researchApp.agents.keys())).toEqual([
        'content-writer',
        'editor',
        'lead-researcher',
      ]);
    });
  });

  describe('6. Configurable Profile Governance & Dynamic Gate Orchestration', () => {
    it('validates RawManifestSchema with declarative governance mode and custom approverRole', () => {
      const manifest = {
        id: 'enterprise-engineering',
        name: 'Enterprise Engineering Studio',
        workflow: 'engineering_pipeline',
        pack: 'app',
        governance: {
          mode: 'dual' as const,
          approverRole: 'lead-engineer',
          approvalLabel: 'Lead Reviewer Sign-Off',
        },
      };

      const parsed = RawManifestSchema.safeParse(manifest);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.governance?.mode).toBe('dual');
        expect(parsed.data.governance?.approverRole).toBe('lead-engineer');
        expect(parsed.data.governance?.approvalLabel).toBe('Lead Reviewer Sign-Off');
      }
    });

    it('validates autonomous governance mode in manifest', () => {
      const manifest = {
        id: 'ci-bot',
        name: 'Autonomous CI Bot',
        workflow: 'ci_pipeline',
        governance: {
          mode: 'autonomous' as const,
          approverRole: 'none',
          approvalLabel: 'Auto Approved',
        },
      };

      const parsed = RawManifestSchema.safeParse(manifest);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.governance?.mode).toBe('autonomous');
      }
    });

    it('resolves governance preferences and validates generic states', () => {
      const modernManifest = {
        id: 'data-ops',
        workflow: 'pipeline',
        pack: 'app',
        governance: {
          mode: 'dual' as const,
          approverRole: 'data-architect',
          approvalLabel: 'Data Architect Sign-Off',
        },
        schema: { designSystemPreset: 'Default' },
      };

      const parsed = RawManifestSchema.parse(modernManifest);
      expect(parsed.governance?.approverRole).toBe('data-architect');

      // Test StateSchema and ExecutionStatusSchema generic states
      expect(StateSchema.safeParse('EVALUATION').success).toBe(true);
      expect(StateSchema.safeParse('AWAITING_APPROVAL').success).toBe(true);
      expect(ExecutionStatusSchema.safeParse('AWAITING_APPROVAL').success).toBe(true);
      expect(ExecutionStatusSchema.safeParse('REJECTED_BY_APPROVER').success).toBe(true);
      expect(ExecutionStatusSchema.safeParse('GATE_REJECTED').success).toBe(true);
    });

    it('enforces approverRole on ApprovalBriefSchema and supports dynamic board initiatives', () => {
      const brief = {
        initiativeId: 'task-77',
        title: 'Production Migration',
        summary: 'Migrate DB cluster',
        impact: 'critical' as const,
        requestedBy: 'operator',
        approverRole: 'ciso',
        approvalLabel: 'Security Office Sign-Off',
        proposedActions: ['Drain traffic', 'Switch DNS'],
        risks: ['Brief downtime'],
      };

      const parsedBrief = ApprovalBriefSchema.parse(brief);
      expect(parsedBrief.approverRole).toBe('ciso');
      expect(parsedBrief.approvalLabel).toBe('Security Office Sign-Off');

      // Board task toInitiative handles autonomous governance mode
      const autonomousTask: any = {
        id: 'TASK-100',
        title: 'Auto task',
        description: 'Run automated checks',
        origin: 'human',
        highImpact: false,
        budgetUsd: 10,
        targetDirectory: 'src',
        governanceMode: 'autonomous',
      };
      const initiative = toInitiative(autonomousTask);
      expect(initiative.autonomousDelegation).toBe(true);
    });
  });
});

