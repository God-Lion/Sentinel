/**
 * The workflow that runs when a board task is assigned to one agent instead of the whole team.
 *
 * It is made in code, from the agents a profile has, so no profile's `pipeline.yaml` is edited and a profile built later (or
 * edited while the server runs) gets it with its next build. It goes through the same parser as every other workflow, so a
 * stage that names an agent, a prompt or an expression that does not resolve stops the build, not a run.
 *
 * What it keeps from the team's pipeline, because these are what make an unattended agent safe to run:
 *   - the change journal: whatever the agent writes can be rolled back, and nothing it did before a sign-off survives;
 *   - the human approval gate for a high-impact request, when the profile has one (`humanApproval` is not `none`). The gate is
 *     decided before the agent's first turn, so nothing runs ahead of a sign-off, and a run re-entered after a decision
 *     honours it whatever the agent would say this time;
 *   - the zero-standing-privilege session around the agent's turn, the sandbox and the change policy (they live in the
 *     tools, not the workflow);
 *   - the quality gate, which judges the whole change (policy, size, credentials) and, when the request has build or test
 *     commands, what the verification found. A failed gate rolls the changes back.
 *
 * It has no escalations and no retry loop: an agent on its own makes one pass, and a failure ends the run.
 */
import type { LlmAgent } from '@google/adk';
import { stringify } from 'yaml';
import { parseWorkflow, type WorkflowDefinition } from '../pipelines/workflows.js';

/** Id the assigned workflow is registered under. */
export const ASSIGNED_WORKFLOW_ID = 'assigned';

/** Agents that exist for the board's own machinery, not as someone a person can hand a task to. */
const NOT_ASSIGNABLE = new Set(['task-planner', 'goal-planner']);

const STAGE_ID = /^[a-z][a-z0-9_]*$/;

/** The stage that runs one agent's turn. */
export const assignedStageId = (agentName: string): string => `agent_${agentName.replace(/-/g, '_')}`;

const ASSIGNED_TURN_PROMPT = [
  'You have been assigned this task on the board. Do it yourself, with your own tools; you are not part of a larger team run.',
  '',
  'Title: {{title}}',
  'Target directory: {{targetDirectory}}',
  '',
  'Task:',
  '{{description}}',
  '',
  '{{#if checks}}',
  'These commands are run after your turn to check the result, so make them pass:',
  '{{checks}}',
  '',
  '{{/if}}',
  '- Stay inside the target directory unless the task clearly needs more.',
  '- KV CACHE OPTIMIZATION: Always use `virtualize_workspace_context` first to get a skeleton summary of large files. Only read full files if absolutely necessary for the task.',
  '- SEMANTIC TOOL FILTERING: Before taking action, semantically narrow the tools you plan to use based on the AST scope of your task to reduce context size and avoid hallucinations.',
  '- If you change files, say which ones. If you only read and report, say what you found and where.',
  '- Finish with a short summary of what you did or found: it is what the board keeps as the outcome, and what follow-up work is derived from.',
].join('\n');

const ASSIGNED_VERIFICATION_PROMPT = [
  'An agent was assigned this task and has finished its turn. The commands below are run after this review.',
  'Title: {{title}}',
  'Target directory: {{targetDirectory}}',
  '',
  'Check that the build and test setup of the project can run them, and say briefly what you found.',
].join('\n');

const PROMPTS: Record<string, string> = {
  'assigned-turn': ASSIGNED_TURN_PROMPT,
  'assigned-verification': ASSIGNED_VERIFICATION_PROMPT,
};

export interface AssignedWorkflowOptions {
  /** `none`: the profile's team is declared to work without a human checkpoint, so the workflow has no gate either. */
  humanApproval?: 'required' | 'none';
  /** Role of the required reviewer (e.g. 'admin' | 'reviewer' | 'owner'). Defaults to 'reviewer' or profile's role. */
  approverRole?: 'admin' | 'reviewer' | 'owner' | string;
  /** Label for the human approver, e.g. 'Human Reviewer' or 'Approver'. */
  approvalName?: string;
}

/** The names of the agents a person may assign a task to, in a stable order. */
export function assignableAgents(agents: ReadonlyMap<string, LlmAgent>): string[] {
  return [...agents.keys()].filter((name) => !NOT_ASSIGNABLE.has(name) && STAGE_ID.test(assignedStageId(name))).sort();
}

const brief = (impact: string, actions: string[], approverRole?: string, approvalLabel?: string) => ({
  initiativeId: '{{ request.initiativeId }}',
  title: '{{ request.title }}',
  summary: '{{ request.description || request.title }}',
  impact,
  requestedBy: '{{ request.requestedBy }}',
  approverRole: approverRole ?? 'reviewer',
  approvalLabel: approvalLabel ?? 'Human Reviewer',
  proposedActions: actions,
  risks: ['Path traversal and symlink validation required', 'Zero Standing Privilege session timeout enforcement'],
  rollbackPlan: 'Revert changed files and immediately revoke session credentials',
});

const approvalEvent = (type: string, payload: Record<string, string>) => ({ type, payload: { initiativeId: '{{ run.id }}', ...payload } });

/** The workflow as a definition document, before it is parsed. Exposed for tests. */
export function assignedWorkflowDocument(agents: ReadonlyMap<string, LlmAgent>, options: AssignedWorkflowOptions = {}): Record<string, unknown> {
  const names = assignableAgents(agents);
  if (names.length === 0) throw new Error('No agent can be assigned a task');
  const gated = options.humanApproval !== 'none';
  // Verification is a turn of the DevOps agent followed by the commands, so it needs one
  const verifies = agents.has('dev-ops');

  const approvalName = options.approvalName ?? options.approverRole ?? 'Human Reviewer';
  const suspendedStatus = 'SUSPENDED_AWAITING_APPROVAL';
  const rejectedStatus = 'REJECTED';
  const suspendedEvent = 'APPROVAL_GATE_SUSPENDED';
  const approvedEvent = 'APPROVAL_GATE_APPROVED';
  const rejectedEvent = 'APPROVAL_GATE_REJECTED';

  const stages: Record<string, unknown> = {};
  const active: Record<string, string | boolean> = {};
  for (const name of names) {
    const id = assignedStageId(name);
    stages[id] = {
      agent: name,
      prompt: 'assigned-turn',
      label: agents.get(name)!.name,
      vars: {
        title: '{{ request.title }}',
        description: '{{ request.description }}',
        targetDirectory: "{{ request.targetDirectory ?? '.' }}",
        checks: '{{ request.verificationCommands | bullets }}',
      },
      output: '{{ reply | text }}',
    };
    active[id] = `assignee == '${name}'`;
  }
  if (verifies) {
    stages.verification = {
      agent: 'dev-ops',
      prompt: 'assigned-verification',
      action: 'verify',
      label: agents.get('dev-ops')!.name,
      args: { initiative: '{{ request }}' },
      vars: { title: '{{ request.title }}', targetDirectory: "{{ request.targetDirectory ?? '.' }}" },
      bypass: {
        initiativeId: '{{ request.initiativeId }}',
        buildPassed: true,
        testsPassed: true,
        verificationSkipped: true,
        verificationResults: [],
        ciPipelineOutput: 'Verification skipped (no build or test commands were given).',
      },
    };
    active.verification = 'hasVerification';
  }
  stages.quality_gate = {
    action: 'quality_gate',
    label: 'QualityGateNode (Quality Gate)',
    args: {
      initiative: '{{ request }}',
      mutatedFiles: '{{ changes }}',
      ...(verifies && { devOpsResult: '{{ stages.verification ?? undefined }}' }),
    },
  };
  active.quality_gate = true;

  const state: Record<string, string> = {
    initiative_state: 'user:initiative_state:{{ run.id }}',
    initiative_id: 'temp:initiative_id',
    brief: 'user:reviewer_brief:{{ run.id }}',
    decision: 'user:reviewer_approval:{{ run.id }}',
    status: 'user:reviewer_status:{{ run.id }}',
    rejection_reason: 'user:reviewer_rejection_reason:{{ run.id }}',
  };

  const gate = {
    when: 'gateRequired',
    approval: {
      name: approvalName,
      label: 'approval brief',
      require_brief: true,
      state: { decision: 'decision', brief: 'brief', status: 'status', id: 'initiative_id' },
      approve: ['APPROVED'],
      reject: ['REJECTED'],
      unknown: 'fail',
      statuses: { suspended: suspendedStatus, approved: 'APPROVED', rejected: 'REJECTED' },
      events: {
        suspended: approvalEvent(suspendedEvent, { brief: '{{ brief }}', status: '{{ status }}' }),
        approved: approvalEvent(approvedEvent, { decision: '{{ decision }}' }),
        rejected: approvalEvent(rejectedEvent, { decision: '{{ decision }}' }),
      },
      on_suspended: [
        { discard_changes: { event: { type: 'PRE_APPROVAL_CHANGES_DISCARDED', payload: { initiativeId: '{{ run.id }}', fileCount: '{{ discarded | count }}' } } } },
        { set: { initiative_state: suspendedStatus } },
        { finish: 'suspended' },
      ],
      on_rejected: [
        { discard_changes: { event: { type: 'PRE_APPROVAL_CHANGES_DISCARDED', payload: { initiativeId: '{{ run.id }}', fileCount: '{{ discarded | count }}' } } } },
        { set: { initiative_state: 'REJECTED' } },
        { finish: 'rejected' },
      ],
    },
  };

  const verifySteps = verifies
    ? [
        {
          verify: {
            stage: 'verification',
            blocked: '[]',
            commands: 'request.verificationCommands',
            sub_directory: 'request.verificationSubDirectory',
          },
        },
        { track_changes: {} },
      ]
    : [];

  const flow = [
    { set: { initiative_state: 'EXECUTIVE_REVIEW', initiative_id: '{{ run.id }}' } },
    { let: { answer: '' } },
    // Decided before the agent's first turn, from what can change the plan, and from a decision already made: a run that is
    // re-entered after a suspension must honour it. Only the operator's own Autonomous Delegation switch lifts the gate.
    {
      let: {
        gateRequired: gated ? '{{ !!state.decision || !!state.status || (!request.autonomousDelegation && !!plan.approval) }}' : '{{ false }}',
        deliberationTokens: '{{ run.tokens ?? 0 }}',
      },
    },
    {
      let: {
        executiveBrief: {
          initiativeId: '{{ request.initiativeId }}',
          title: '{{ request.title }}',
          actionRequired:
            `{{ gateRequired ? '${approvalName} must sign off before the assigned agent starts.' : (request.autonomousDelegation ? 'Autonomous Delegation: the operator waived the human checkpoint for this run.' : 'Assigned to one agent; no sign-off needed for this request.') }}`,
          estimatedTokenCost: '{{ deliberationTokens }}',
          requiresApproval: '{{ gateRequired }}',
          escalations: [],
        },
        standardBrief: brief(
          "{{ request.isHighImpact ? 'high' : 'low' }}",
          ['The assigned agent works on the task and may change files in the workspace.'],
          options.approverRole,
          approvalName
        ),
      },
    },
    { set: { brief: '{{ standardBrief }}' } },
    ...(gated ? [gate] : []),
    { set: { initiative_state: 'APPROVED' } },
    { set: { initiative_state: 'EXECUTING' } },
    {
      guard: {
        session: {
          id: 'zsp-{{ run.id }}-{{ run.now }}',
          user: '{{ request.requestedBy }}',
          task: '{{ run.id }}',
          scopes: ['EXECUTE_TASK', 'MUTATE_WORKSPACE_FILE', 'RUN_CLAUDE_CODE'],
          ttl_ms: 300000,
        },
        on_error: [{ set: { initiative_state: 'FAILED' } }],
        steps: [
          ...names.map((name) => ({ stage: assignedStageId(name), when: `plan.stages.${assignedStageId(name)}`, into: 'answer' })),
          // What the agent wrote is read from the journal, then checked after verification so files written then count too
          { track_changes: {} },
          ...verifySteps,
          { stage: 'quality_gate' },
          {
            if: '!stages.quality_gate.passed',
            then: [
              { rollback: { states: { rolled_back: 'ROLLED_BACK', failed: 'FAILED' } } },
              { track_changes: {} },
              { set: { initiative_state: '{{ rollback.state }}' } },
              { finish: 'failed' },
            ],
          },
          { set: { initiative_state: 'COMPLETED' } },
          { finish: 'success' },
        ],
      },
    },
  ];

  const auditRecord = (decision: string) => ({
    reviewerDecision: decision,
    approvalDecision: decision,
    executedAt: '{{ run.timestamp }}',
  });
  const common = {
    initiativeId: '{{ request.initiativeId }}',
    executiveBrief: '{{ executiveBrief }}',
    brief: '{{ standardBrief }}',
  };
  const decisionOf = "{{ (executiveBrief.requiresApproval) ? 'APPROVED' : (request.autonomousDelegation ? 'AUTO_APPROVED_AUTONOMOUS' : 'AUTO_APPROVED_LOW_IMPACT') }}";

  return {
    version: 1,
    description: 'One agent works on an assigned task on its own, under the same journal, change policy, sandbox and quality gate as the team.',
    request: { id: 'initiativeId' },
    workspace: { root: 'request.workspaceRoot' },
    journal: true,
    audit: { tenant: 'assigned-agent', workflow: 'AssignedAgentWorkflow', actor: 'board:assigned_agent', run_id: 'initiative-{{ run.id }}' },
    state,
    routing: {
      approval_flag: 'requiresApproval',
      features: {
        assignee: "request.assignee.agentId ?? ''",
        hasVerification: 'count(request.verificationCommands) > 0',
        isHighImpact: '!!request.isHighImpact',
      },
      default: { archetype: 'ASSIGNED', reason: 'A task was assigned to one agent; it works on its own under the same safeguards as the team.' },
      archetypes: { ASSIGNED: { approval: 'isHighImpact', stages: active } },
    },
    stages,
    flow,
    results: {
      suspended: {
        value: {
          ...common,
          status: suspendedStatus,
          state: suspendedStatus,
          summary: `Task '{{ request.title }}' requires ${approvalName} review before the assigned agent starts.`,
          mutatedFiles: [],
          auditRecord: auditRecord('PENDING_HUMAN_SIGN_OFF'),
        },
      },
      rejected: {
        value: {
          ...common,
          status: rejectedStatus,
          state: 'REJECTED',
          summary: `Task '{{ request.title }}' was rejected by ${approvalName}: {{ state.rejection_reason || 'Vetoed during review.' }}`,
          mutatedFiles: [],
          auditRecord: auditRecord('REJECTED'),
        },
      },
      failed: {
        audit: true,
        value: {
          ...common,
          status: 'FAILED_EXECUTION',
          state: '{{ rollback.state }}',
          devOpsDeliverable: '{{ stages.verification ?? undefined }}',
          qualityGateResult: '{{ stages.quality_gate ?? undefined }}',
          executionPlan: '{{ plan }}',
          summary: "Task '{{ request.title }}' failed the QualityGate ({{ (stages.quality_gate.findings ?? ['QualityGate produced no result.']) | join('; ') }}). {{ rollback.note }}",
          mutatedFiles: "{{ rollback.state == 'FAILED' ? changes : [] }}",
          rolledBackFiles: '{{ rollback.files }}',
          claudeCodeOutput: null,
          auditRecord: auditRecord(decisionOf),
        },
      },
      success: {
        audit: true,
        value: {
          ...common,
          status: 'EXECUTED_SUCCESSFULLY',
          state: 'COMPLETED',
          devOpsDeliverable: '{{ stages.verification ?? undefined }}',
          qualityGateResult: '{{ stages.quality_gate ?? undefined }}',
          executionPlan: '{{ plan }}',
          summary: "{{ (answer | trim) || 'The agent finished without a summary.' }}",
          mutatedFiles: '{{ changes }}',
          claudeCodeOutput: null,
          auditRecord: auditRecord(decisionOf),
        },
      },
    },
  };
}

/**
 * The assigned workflow for these agents, or undefined when none of them can be assigned a task. It is not part of the
 * application's `workflows`: a profile's own workflow check and the catalog describe the team's pipeline, not this one.
 */
export function createAssignedWorkflow(agents: ReadonlyMap<string, LlmAgent>, options: AssignedWorkflowOptions = {}): WorkflowDefinition | undefined {
  if (assignableAgents(agents).length === 0) return undefined;
  return parseWorkflow(ASSIGNED_WORKFLOW_ID, stringify(assignedWorkflowDocument(agents, options)), {
    agents,
    readPrompt: (name) => {
      const prompt = PROMPTS[name];
      if (prompt === undefined) throw new Error(`No assigned-workflow prompt "${name}"`);
      return prompt;
    },
  });
}
