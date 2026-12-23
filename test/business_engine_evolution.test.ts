import { describe, expect, it, vi } from 'vitest';
import { resolve, join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import {
  BalanceSheetValidationSchema,
  ReconciliationLedgerSchema,
  SpreadsheetAuditReportSchema,
  RaciMatrixSchema,
  SprintMilestoneBreakdownSchema,
  ResourceAllocationSchema,
  RiskRegisterSchema,
  C4ArchitectureModelSchema,
  InfrastructureCostProjectionSchema,
  ComplianceChecklistSchema,
  TicketResolutionSummarySchema,
  AccessApprovalBriefSchema,
  AssetProvisioningBriefSchema,
} from '../src/core/app/schemas.js';
import { handoffSchemas } from '../src/core/app/handoffs.js';
import {
  discoverProfiles,
  loadProfile,
  createProfileApplication,
  BUILTIN_PROFILES_DIR,
} from '../src/core/app/profile.js';
import { CloudWorkspaceHelper } from '../connectors/cloud-workspace/cloud_workspace.js';
import { SlackAdapter } from '../src/core/channels/adapters/slack.js';
import { TeamsAdapter } from '../src/core/channels/adapters/teams.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';

describe('Modular Artifact-Driven Business Engine Evolution', () => {
  const workspaceProfilesDir = resolve(process.cwd(), 'profiles');
  const roots = [
    { dir: BUILTIN_PROFILES_DIR, builtin: true },
    { dir: workspaceProfilesDir, builtin: false },
  ];

  describe('1. Abstract Deliverables Away From Code Repositories (Core Schema Layer)', () => {
    it('validates Accounting & Finance deliverables (Balance Sheet, Reconciliation, Spreadsheet Audit)', () => {
      const balanceSheet = BalanceSheetValidationSchema.parse({
        initiativeId: 'init-fin-001',
        period: 'Q3 2026',
        totalAssets: 1500000,
        totalLiabilities: 800000,
        totalEquity: 700000,
        balanced: true,
        variance: 0,
        summary: 'Quarterly balance sheet verified with zero unadjusted variance.',
      });
      expect(balanceSheet.balanced).toBe(true);

      const reconciliation = ReconciliationLedgerSchema.parse({
        initiativeId: 'init-fin-002',
        account: 'Operating Bank Account #4881',
        statementBalance: 245000,
        ledgerBalance: 245000,
        difference: 0,
        status: 'reconciled',
        summary: 'All 152 bank entries reconciled with general ledger.',
      });
      expect(reconciliation.status).toBe('reconciled');

      const audit = SpreadsheetAuditReportSchema.parse({
        initiativeId: 'init-fin-003',
        targetSheet: 'FY26_Forecast_Model.xlsx',
        formulasChecked: 450,
        passed: true,
        summary: 'All formulas syntactically valid with no circular references.',
      });
      expect(audit.passed).toBe(true);
    });

    it('validates Project Management deliverables (RACI, Milestones, Capacity, Risks)', () => {
      const raci = RaciMatrixSchema.parse({
        initiativeId: 'init-pm-001',
        roles: ['Project Sponsor', 'Tech Lead', 'Scrum Master'],
        activities: [
          {
            activity: 'Architecture Approval',
            responsible: ['Tech Lead'],
            accountable: 'Project Sponsor',
            consulted: ['Scrum Master'],
            informed: [],
          },
        ],
        summary: 'Governance matrix established for Phase 1 delivery.',
      });
      expect(raci.activities[0].accountable).toBe('Project Sponsor');

      const milestones = SprintMilestoneBreakdownSchema.parse({
        initiativeId: 'init-pm-002',
        sprintName: 'Sprint 14 - Foundation',
        milestones: [
          {
            id: 'm-1',
            name: 'API Schema Freeze',
            dueDate: '2026-10-15',
            status: 'completed',
          },
        ],
        summary: 'Sprint velocity and milestones mapped.',
      });
      expect(milestones.milestones[0].status).toBe('completed');

      const riskRegister = RiskRegisterSchema.parse({
        initiativeId: 'init-pm-003',
        risks: [
          {
            id: 'risk-1',
            risk: 'Third-party ERP webhook latency',
            category: 'Vendor Integration',
            probability: 'medium',
            impact: 'high',
            mitigationStrategy: 'Implement dead-letter queuing with exponential backoff',
            owner: 'Integration Lead',
          },
        ],
        overallRiskLevel: 'medium',
        summary: 'Identified single critical vendor latency risk with clear fallback.',
      });
      expect(riskRegister.overallRiskLevel).toBe('medium');
    });

    it('validates Enterprise & Cloud Architecture deliverables (C4, Cost Projection, Compliance)', () => {
      const c4 = C4ArchitectureModelSchema.parse({
        initiativeId: 'init-arch-001',
        systemName: 'Multi-Tenant Payment Hub',
        context: 'Context diagram describing client portals, banking rails, and payment gateways',
        containers: [
          { name: 'API Gateway', technology: 'Kong', description: 'Reverse proxy and rate limiter' },
          { name: 'Ledger Engine', technology: 'Node.js', description: 'Double-entry transaction ledger' },
        ],
        summary: 'High availability C4 container specification.',
      });
      expect(c4.containers.length).toBe(2);

      const finops = InfrastructureCostProjectionSchema.parse({
        initiativeId: 'init-arch-002',
        currency: 'USD',
        monthlyEstimatedTotal: 3450,
        breakdown: [
          { service: 'Cloud Run', tier: 'High-Mem', unitCost: 45, estimatedQuantity: 20, monthlyCost: 900 },
          { service: 'Cloud SQL Postgres', tier: 'db-custom-8-32', unitCost: 350, estimatedQuantity: 2, monthlyCost: 700 },
        ],
        costOptimizationRecommendations: ['Use committed use discounts for Cloud SQL'],
        summary: 'Monthly AWS/GCP projection within allocated budget.',
      });
      expect(finops.monthlyEstimatedTotal).toBe(3450);

      const compliance = ComplianceChecklistSchema.parse({
        initiativeId: 'init-arch-003',
        framework: 'SOC2 Type II',
        controls: [
          { controlId: 'CC6.1', description: 'Logical access security', status: 'compliant', evidence: 'Okta MFA enforced' },
        ],
        passed: true,
        summary: 'Audit checklist confirms control compliance.',
      });
      expect(compliance.passed).toBe(true);
    });

    it('validates General IT & Operations deliverables (Incident, Access Approval, Asset)', () => {
      const ticket = TicketResolutionSummarySchema.parse({
        initiativeId: 'init-it-001',
        ticketId: 'INC-9941',
        category: 'Identity & Access',
        rootCause: 'Expired SSL certificate on SSO redirect endpoint',
        resolutionSteps: ['Renewed Let’s Encrypt certificate', 'Reloaded Envoy proxy'],
        downtimeMinutes: 14,
        summary: 'Full recovery confirmed after certificate renewal.',
      });
      expect(ticket.downtimeMinutes).toBe(14);

      const access = AccessApprovalBriefSchema.parse({
        initiativeId: 'init-it-002',
        requester: 'jane.smith@example.com',
        targetSystem: 'Production GCP IAM',
        roleRequested: 'roles/cloudsql.client',
        justification: 'Database emergency patching',
        riskAssessment: 'medium',
        mfaVerified: true,
        recommendedDecision: 'approve',
        summary: 'Time-bound read access recommended for authorized engineer.',
      });
      expect(access.recommendedDecision).toBe('approve');

      const asset = AssetProvisioningBriefSchema.parse({
        initiativeId: 'init-it-003',
        assetType: 'hardware',
        assignedUser: 'alex.chen@example.com',
        specifications: { ram: 64, storage: '1TB SSD', model: 'MacBook Pro 16"' },
        estimatedCost: 3200,
        summary: 'Engineering laptop provisioned under standard corporate asset cycle.',
      });
      expect(asset.estimatedCost).toBe(3200);
    });

    it('ensures all business handoff schemas are registered in handoffSchemas registry', () => {
      expect(handoffSchemas.balance_sheet).toBeDefined();
      expect(handoffSchemas.reconciliation).toBeDefined();
      expect(handoffSchemas.spreadsheet_audit).toBeDefined();
      expect(handoffSchemas.raci_matrix).toBeDefined();
      expect(handoffSchemas.milestone_breakdown).toBeDefined();
      expect(handoffSchemas.resource_allocation).toBeDefined();
      expect(handoffSchemas.risk_register).toBeDefined();
      expect(handoffSchemas.c4_model).toBeDefined();
      expect(handoffSchemas.cost_projection).toBeDefined();
      expect(handoffSchemas.compliance_checklist).toBeDefined();
      expect(handoffSchemas.ticket_resolution).toBeDefined();
      expect(handoffSchemas.access_approval).toBeDefined();
      expect(handoffSchemas.asset_provisioning).toBeDefined();
    });
  });

  describe('2. Role-Specific Domain Profiles (Profile Studio Layer)', () => {
    it('discovers accounting, project-management, architecture, and general-it profiles', () => {
      const { profiles } = discoverProfiles(roots);
      expect(profiles.has('accounting')).toBe(true);
      expect(profiles.has('project-management')).toBe(true);
      expect(profiles.has('architecture')).toBe(true);
      expect(profiles.has('general-it')).toBe(true);
    });

    it('configures proper business approver roles for each domain profile', () => {
      const { profiles } = discoverProfiles(roots);
      expect(loadProfile('accounting', profiles).manifest.approverRole).toBe('controller');
      expect(loadProfile('project-management', profiles).manifest.approverRole).toBe('owner');
      expect(loadProfile('architecture', profiles).manifest.approverRole).toBe('chief-architect');
      expect(loadProfile('general-it', profiles).manifest.approverRole).toBe('it-director');
    });

    it('builds runnable Applications with respective specialized agents for each domain', () => {
      const { profiles } = discoverProfiles(roots);

      const accApp = createProfileApplication(loadProfile('accounting', profiles));
      expect(accApp.workflows.has('reconciliation')).toBe(true);
      expect(accApp.agents.has('tax-analyst')).toBe(true);
      expect(accApp.agents.has('reconciler')).toBe(true);
      expect(accApp.agents.has('financial-auditor')).toBe(true);

      const pmApp = createProfileApplication(loadProfile('project-management', profiles));
      expect(pmApp.workflows.has('pm-cycle')).toBe(true);
      expect(pmApp.agents.has('scrum-master')).toBe(true);
      expect(pmApp.agents.has('risk-officer')).toBe(true);

      const archApp = createProfileApplication(loadProfile('architecture', profiles));
      expect(archApp.workflows.has('architecture-review')).toBe(true);
      expect(archApp.agents.has('systems-architect')).toBe(true);
      expect(archApp.agents.has('security-reviewer')).toBe(true);
      expect(archApp.agents.has('cost-estimator')).toBe(true);

      const itApp = createProfileApplication(loadProfile('general-it', profiles));
      expect(itApp.workflows.has('it-service')).toBe(true);
      expect(itApp.agents.has('support-engineer')).toBe(true);
      expect(itApp.agents.has('access-manager')).toBe(true);
      expect(itApp.agents.has('asset-officer')).toBe(true);
    });

    it('contains non-technical one-click preset tasks in each profile presets.json', () => {
      const accPresets = JSON.parse(readFileSync(join(workspaceProfilesDir, 'accounting', 'presets.json'), 'utf-8'));
      expect(accPresets.some((p: any) => p.title.includes('Reconcile Q3 Expenses'))).toBe(true);

      const pmPresets = JSON.parse(readFileSync(join(workspaceProfilesDir, 'project-management', 'presets.json'), 'utf-8'));
      expect(pmPresets.some((p: any) => p.title.includes('Quarterly Roadmap Scope Analysis'))).toBe(true);

      const archPresets = JSON.parse(readFileSync(join(workspaceProfilesDir, 'architecture', 'presets.json'), 'utf-8'));
      expect(archPresets.some((p: any) => p.title.includes('Draft Cloud Migration Risk Matrix'))).toBe(true);

      const itPresets = JSON.parse(readFileSync(join(workspaceProfilesDir, 'general-it', 'presets.json'), 'utf-8'));
      expect(itPresets.some((p: any) => p.title.includes('Review Elevated Cloud IAM Role Request'))).toBe(true);
    });
  });

  describe('3. Cloud SaaS Connectors & MCP Integration', () => {
    it('verifies CloudWorkspaceHelper executes read and write operations in mock mode', async () => {
      const helper = new CloudWorkspaceHelper({ mockMode: true });

      const doc = await helper.readCloudFile('doc-101', 'google_drive');
      expect(doc.id).toBe('doc-101');

      const writeRes = await helper.writeCloudFile('Q3 Balance Sheet Report', '# Balance Sheet\nAssets: $1.5M', 'sheet', 'google_workspace');
      expect(writeRes.success).toBe(true);
      expect(writeRes.fileId).toBeDefined();
    });

    it('queries accounting and project management SaaS platforms via CloudWorkspaceHelper', async () => {
      const helper = new CloudWorkspaceHelper({ mockMode: true });

      const qbData = await helper.queryAccounting('quickbooks', 'balance_sheet', { period: 'Q3-2026' });
      expect(qbData).toBeDefined();

      const jiraData = await helper.syncProjectManagement('jira', 'create', { summary: 'Implement Reconciliation Gate' });
      expect(jiraData).toBeDefined();
    });

    it('verifies .mcp.json contains SaaS connectors for accounting, PM, and cloud drives', () => {
      const mcpConfig = JSON.parse(readFileSync(resolve(process.cwd(), '.mcp.json'), 'utf-8'));
      const servers = mcpConfig.mcpServers || {};

      expect(servers.composio).toBeDefined();
      expect(servers.quickbooks).toBeDefined();
      expect(servers.xero).toBeDefined();
      expect(servers.stripe).toBeDefined();
      expect(servers.jira).toBeDefined();
      expect(servers.linear).toBeDefined();
      expect(servers.asana).toBeDefined();
      expect(servers['google-workspace']).toBeDefined();
      expect(servers['microsoft-365']).toBeDefined();
    });
  });

  describe('4. Chat-First Interaction & Interactive Approval Cards', () => {
    it('formats Slack Block Kit interactive card with Approve and Reject buttons', () => {
      const card = {
        initiativeId: 'init-slack-100',
        title: 'Reconcile Q3 Expenses',
        summary: 'Identified $4,500 unadjusted variance between general ledger and bank feed.',
        impact: 'high' as const,
        approverRole: 'Finance Controller',
        budgetImpact: '$0.02 USD',
        actions: [
          { id: 'approve', label: 'Approve & Post', style: 'primary' as const, initiativeId: 'init-slack-100' },
          { id: 'reject', label: 'Reject Adjustment', style: 'danger' as const, initiativeId: 'init-slack-100' },
        ],
      };

      const blocks = SlackAdapter.formatBlockKitCard(card, 'Approval notice');
      expect(blocks.length).toBe(4);
      expect(blocks[0].type).toBe('header');
      expect(blocks[3].type).toBe('actions');

      const actionBlock = blocks[3] as any;
      expect(actionBlock.elements.length).toBe(2);
      expect(actionBlock.elements[0].text.text).toBe('Approve & Post');
      expect(actionBlock.elements[1].text.text).toBe('Reject Adjustment');
    });

    it('formats Microsoft Teams Adaptive Card with Action.Submit buttons', () => {
      const card = {
        initiativeId: 'init-teams-200',
        title: 'Elevate Cloud IAM Role',
        summary: 'Request for temporary cluster admin access for production failover.',
        impact: 'critical' as const,
        approverRole: 'IT Director',
        budgetImpact: 'Nominal',
        actions: [
          { id: 'approve', label: 'Authorize Entitlement', style: 'primary' as const, initiativeId: 'init-teams-200' },
          { id: 'reject', label: 'Deny Request', style: 'danger' as const, initiativeId: 'init-teams-200' },
        ],
      };

      const adaptiveCard = TeamsAdapter.formatAdaptiveCard(card, 'Teams notice') as any;
      expect(adaptiveCard.type).toBe('AdaptiveCard');
      expect(adaptiveCard.actions.length).toBe(2);
      expect(adaptiveCard.actions[0].type).toBe('Action.Submit');
      expect(adaptiveCard.actions[0].title).toBe('Authorize Entitlement');
      expect(adaptiveCard.actions[0].data.action).toBe('approve');
      expect(adaptiveCard.actions[1].data.action).toBe('reject');
    });

    it('processes interactive Slack button click in SlackAdapter', async () => {
      const adapter = new SlackAdapter();
      let receivedCommand = '';

      adapter.onMessage = (msg) => {
        receivedCommand = msg.text || '';
      };

      const buttonPayload = {
        type: 'block_actions',
        user: { id: 'U12345', name: 'controller_jane' },
        channel: { id: 'C_FINANCE' },
        actions: [
          {
            action_id: 'approve_initiative_init-fin-99',
            value: JSON.stringify({ initiativeId: 'init-fin-99', action: 'approve' }),
          },
        ],
      };

      await adapter.handlePayload(buttonPayload);
      expect(receivedCommand).toContain('/approve init-fin-99');
      expect(receivedCommand).toContain('controller_jane');
    });

    it('processes interactive Teams card Action.Submit in TeamsAdapter', async () => {
      const adapter = new TeamsAdapter();
      let receivedCommand = '';

      adapter.onMessage = (msg) => {
        receivedCommand = msg.text || '';
      };

      const teamsPayload = {
        from: { id: 'T9876', name: 'director_bob' },
        conversation: { id: 'conv-123' },
        value: {
          action: 'reject',
          initiativeId: 'init-sec-01',
        },
      };

      await adapter.handlePayload(teamsPayload);
      expect(receivedCommand).toContain('/reject init-sec-01');
      expect(receivedCommand).toContain('director_bob');
    });

    it('sends approval cards via ChannelGateway.sendApprovalCard', async () => {
      const adapter = new SlackAdapter();
      const gateway = new ChannelGateway({ adapters: [adapter] });

      await gateway.sendApprovalCard('slack', 'channel-general', {
        initiativeId: 'init-card-001',
        title: 'Sprint Release Authorization',
        summary: 'All 8 user stories verified. Ready for deployment.',
        impact: 'medium',
        approverRole: 'PMO Director',
      });

      expect(adapter.sentHistory.length).toBe(1);
      expect(adapter.sentHistory[0].message.card).toBeDefined();
      expect(adapter.sentHistory[0].message.card?.title).toBe('Sprint Release Authorization');
    });

    it('supports natural language goal triggering via chat channels', async () => {
      let createdGoalTitle = '';
      const mockBoard = {
        snapshot: () => ({ tasks: [] }),
        create: () => ({ id: 'task-1', title: 'Task' }),
        createGoal: (_app: string, raw: any) => {
          createdGoalTitle = raw.title;
          return { id: 'goal-101', title: raw.title };
        },
      };

      const adapter = new SlackAdapter();
      const gateway = new ChannelGateway({
        adapters: [adapter],
        board: mockBoard as any,
      });

      let replyReceived = '';
      await adapter.handlePayload({
        event: {
          type: 'message',
          text: 'Goal: Reconcile Q3 Expenses and identify unadjusted variances',
          channel: 'fin-channel',
          user: 'cfo_user',
        },
      });

      // handlePayload acks the webhook immediately; the gateway processes the message
      // (ChannelGateway wires adapter.onMessage to a `void`-fired handleInbound) on its own tick.
      await vi.waitFor(() => {
        expect(createdGoalTitle).toBe('Reconcile Q3 Expenses and identify unadjusted variances');
      });
    });
  });
});
