/**
 * What the agents that write deliverables must reply with (a stage's `schema:` in `pipeline.yaml`).
 *
 * These are the agent's side of a handoff: the parts only the agent can decide. Facts the pipeline already knows
 * (initiative id, title) are added by the stage's `output:` template, so the agent is never asked to repeat them and
 * cannot get them wrong. The deliverable schemas in `schemas.ts` describe the result after that merge.
 *
 * Why they exist: a stage used to keep only the agent's prose and fill everything else from fixed text in the YAML, so
 * the acceptance criteria the engineer was held to were the same for every initiative.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseLooseJson } from '../utils/loose_json.js';
import type { OutputSchema } from '../pipelines/engine.js';

interface CoercionIssue {
  code?: string;
  expected?: string;
  path?: Array<string | number>;
  values?: unknown[];
}

function coerceText(value: unknown): unknown {
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : String(item))).join('\n');
  return value;
}

function coerceArrayValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      const parsed = parseLooseJson(trimmed);
      if (parsed.ok && Array.isArray(parsed.value)) return parsed.value;
    }
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
    return lines.length > 1 ? lines : [trimmed];
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.values(value);
  return value;
}

function coerceObjectValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const parsed = parseLooseJson(value.trim());
  if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) return parsed.value;
  return value;
}

function coerceScalar(value: unknown, issue: CoercionIssue): unknown {
  if (issue.code === 'invalid_value' && Array.isArray(issue.values) && typeof value === 'string') {
    const match = issue.values.find((v) => typeof v === 'string' && v.toLowerCase() === value.trim().toLowerCase());
    return match ?? value;
  }
  if (issue.code !== 'invalid_type') return value;
  if (issue.expected === 'string') return coerceText(value);
  if (issue.expected === 'number') {
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return value;
  }
  if (issue.expected === 'boolean' && typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === 'yes' || text === '1') return true;
    if (text === 'false' || text === 'no' || text === '0') return false;
    return value;
  }
  if (issue.expected === 'array') return coerceArrayValue(value);
  if (issue.expected === 'object') return coerceObjectValue(value);
  return value;
}

function coerceAtPath(root: unknown, path: Array<string | number>, issue: CoercionIssue): unknown {
  if (path.length === 0) return coerceScalar(root, issue);
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const index = Number(head);
    if (!Number.isInteger(index) || index < 0 || index >= root.length) return root;
    const next = root.slice();
    next[index] = coerceAtPath(root[index], rest, issue);
    return next;
  }
  if (root && typeof root === 'object') {
    const key = String(head);
    if (!(key in root)) return root;
    const record = root as Record<string, unknown>;
    return { ...record, [key]: coerceAtPath(record[key], rest, issue) };
  }
  return root;
}

/** Applies deterministic primitive/collection coercions only where Zod reported a type or enum mismatch. */
function coerceByZodIssues(value: unknown, issues: readonly CoercionIssue[]): unknown {
  let working = value;
  for (const issue of issues) {
    if (issue.code !== 'invalid_type' && issue.code !== 'invalid_value') continue;
    working = coerceAtPath(working, issue.path ?? [], issue);
  }
  return working;
}

/** Turns a Zod schema into what the engine needs: a JSON Schema for the agent and a check for its reply. */
export function defineOutputSchema(schema: z.ZodType): OutputSchema {
  // `input` mode: a field with a default is optional for the agent, which is what the default is for
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return {
    jsonSchema,
    check(value) {
      const first = schema.safeParse(value);
      if (first.success) return { ok: true, value: first.data };
      let issues = first.error.issues as CoercionIssue[];
      let current = value;
      for (let pass = 0; pass < 2; pass++) {
        const coerced = coerceByZodIssues(current, issues);
        if (coerced === current) break;
        current = coerced;
        const parsed = schema.safeParse(current);
        if (parsed.success) return { ok: true, value: parsed.data };
        issues = parsed.error.issues as CoercionIssue[];
      }
      return {
        ok: false,
        issues: issues.map((issue) => {
          const text = (issue as unknown as { message?: string }).message ?? 'invalid';
          const path = issue.path ?? [];
          return `${path.length ? path.join('.') : '(reply)'}: ${text}`;
        }),
      };
    },
  };
}

const text = (what: string) => z.string().trim().min(1).describe(what);
const list = (what: string) => z.array(z.string().trim().min(1)).min(1).describe(what);

export const PrdDraftSchema = z.object({
  executiveSummary: text('The PRD in markdown: goals, scope and non-goals.'),
  targetPersonas: z.array(z.string()).default([]).describe('Who the feature is for.'),
  userStories: list('User stories, each as "As a <persona>, I want <goal> so that <benefit>".'),
  acceptanceCriteria: list('Testable conditions that decide whether the initiative is done. The engineer is held to these.'),
  nonFunctionalRequirements: z.array(z.string()).default([]).describe('Performance, security, accessibility and similar requirements.'),
});

export const ArchitectureDraftSchema = z.object({
  interfaceSpecifications: text('The technical design in markdown: module boundaries and the interfaces between them.'),
  moduleContracts: z.array(z.string()).default([]).describe('One entry per interface contract (types, schemas, signatures).'),
  engineeringDirectives: list('Concrete instructions for the engineer: what to build, where, and what to follow.'),
  riskAndSecurityMitigations: z.string().default('').describe('Risks this design carries and how it contains them.'),
  verdict: z
    .enum(['ok', 'conditions', 'block'])
    .optional()
    .describe('Only when the task asks you to audit existing code or assess its risk: ok (nothing blocks), conditions or block (there are findings to fix). Leave it out for a design.'),
  findings: z
    .array(z.string())
    .default([])
    .describe('With conditions or block: one entry per finding, as an instruction an engineer can act on (what is wrong, in which file, and the fix).'),
});

export const DesignDraftSchema = z.object({
  designSystemPreset: z.string().optional().describe('The design system the tokens belong to, when it is not the application default.'),
  wcagCompliance: z.string().optional().describe('The accessibility level the design meets.'),
  themeTokens: z
    .looseObject({
      spec: text('The design specification in markdown: layout, states and behaviour.'),
      primary: z.string().optional().describe('Primary colour.'),
      contrastRatio: z.number().optional().describe('Lowest text contrast ratio in the design.'),
      borderRadius: z.string().optional().describe('Corner radius, for example "8px".'),
    })
    .describe('Design tokens. Add any token the design needs as further fields.'),
  componentGuidelines: list('Rules for building the components, including accessibility (contrast, aria labels, keyboard).'),
});

/**
 * The triage agent's read of a request: how risky and how big it looks. It is advisory. The workflow turns it into
 * escalations (more stages, the approval gate) and an escalation can only add, so a wrong answer costs time, not safety.
 */
export const TriageDraftSchema = z.object({
  taskType: text('A short label for the kind of work: feature, bugfix, refactor, ui, infrastructure, security, docs.'),
  risk: z
    .enum(['low', 'medium', 'high'])
    .describe('How much could go wrong: high for data loss, security or privilege changes, production infrastructure or many users; low for a contained change.'),
  confidence: z.number().min(0).max(1).describe('How sure you are of this read, from 0 to 1.'),
  needsArchitecture: z.boolean().describe('True when the change crosses module boundaries or needs a design before code.'),
  needsDesign: z.boolean().describe('True when the change alters what users see or how they interact with it.'),
  reasoning: text('Two or three sentences saying why, naming the files you looked at.'),
});

/** The security assessor's decision. `conditions` and `block` both put the run in front of the human approval gate. */
export const SecurityVerdictSchema = z.object({
  verdict: z.enum(['ok', 'conditions', 'block']).describe('ok: nothing in the way. conditions: acceptable only with the listed conditions. block: should not proceed as proposed.'),
  assessment: text('The security assessment in markdown: findings ranked by severity, each with the pillar it violates and the remediation.'),
  conditions: z.array(z.string()).default([]).describe('What must hold for the work to proceed (required for conditions and block).'),
});

/** The budget assessor's decision. A run outside its budget is put in front of the human approval gate. */
export const BudgetVerdictSchema = z.object({
  withinBudget: z.boolean().describe('False when the projected cost exceeds the allocated budget or the unit economics are unfavourable.'),
  estimatedCostUsd: z.number().optional().describe('The projected cost in US dollars, when you can estimate it.'),
  assessment: text('The budget assessment in markdown: projected cost against the allocation, and any flags.'),
});

/**
 * The reviewer's judgment of what a run changed. The quality gate fails the attempt for an unmet criterion, a blocking
 * finding, or a `changes_requested` verdict; `note` findings are advice and never fail it.
 */
export const ReviewVerdictSchema = z.object({
  verdict: z.enum(['approve', 'changes_requested']).describe('changes_requested only for an unmet acceptance criterion or a real defect in the diff; style preferences are notes.'),
  summary: text('One or two sentences on whether the change does what was asked.'),
  criteria: z
    .array(
      z.object({
        criterion: z.string().describe('The acceptance criterion, as given.'),
        met: z.boolean().describe('Whether the diff (and the code around it) satisfies it.'),
        evidence: z.string().describe('The file and what in it shows the criterion is met or not.'),
      })
    )
    .default([])
    .describe('One entry per acceptance criterion you were given.'),
  findings: z
    .array(
      z.object({
        severity: z.enum(['blocking', 'note']).describe('blocking: a bug, a security problem or a broken contract the change introduces. note: anything else.'),
        file: z.string().optional(),
        issue: z.string().describe('What is wrong, specifically enough for the engineer to fix it.'),
      })
    )
    .default([]),
});

/**
 * What the task planner returns after reading a finished task's run: the follow-up work it proposes. A proposal, not an
 * action: the board checks every task against its limits and queues what passes.
 */
export const FOLLOW_UPS_PER_PLAN = 5;

/** One task a planner proposes, whether after a run (`follow_up_plan`) or toward a goal (`goal_plan`). */
const PlannedTaskSchema = z.object({
  title: text('Short title of the task.'),
  description: text('What to do, where in the workspace, and why. Whoever picks it up has not seen the run.'),
  assignee: z.string().default('').describe("'team', an agent's name from the list you were given, or empty when you cannot tell."),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  targetDirectory: z.string().default('').describe('Folder inside the workspace the work is about. Empty: the same as the task you read.'),
  highImpact: z.boolean().default(false).describe('True when a human should sign off before it changes anything.'),
  sourceArtifactIds: z.array(z.string()).default([]).describe('Ids of the artifacts this task is based on.'),
  dedupKey: z.string().default('').describe('A short stable phrase for the work, so asking again in other words is recognised.'),
  rationale: text('Which finding, failed check or artifact section this answers.'),
});

export const FollowUpPlanSchema = z.object({
  reasoning: text('One or two sentences: why follow-up work is needed, or why none is.'),
  tasks: z.array(PlannedTaskSchema).max(FOLLOW_UPS_PER_PLAN).default([]).describe('The follow-up tasks, or an empty list when none is needed.'),
});

export type FollowUpPlan = z.infer<typeof FollowUpPlanSchema>;

/**
 * What the goal planner returns after reading where a goal stands: whether it is met, cannot go on without a person, or what the next
 * tasks toward it are. A proposal: the board applies its own limits (budget, rounds, open tasks, duplicates) to what it takes.
 */
export const GoalPlanSchema = z.object({
  verdict: z
    .enum(['continue', 'complete', 'blocked'])
    .describe("'complete': the success criteria are met, by what the finished tasks show. 'blocked': it cannot go on without a person (say what is needed). 'continue': here are the next tasks."),
  progress: text('Two to four sentences for the person who set the goal: what is done, what is left, and what you are asking for now.'),
  tasks: z.array(PlannedTaskSchema).max(FOLLOW_UPS_PER_PLAN).default([]).describe("The next tasks toward the goal. Empty when the verdict is 'complete' or 'blocked'."),
});

export type GoalPlan = z.infer<typeof GoalPlanSchema>;

/**
 * What the self-critic proposes for one agent's prompt. It is a proposal, not an edit: the improvement service validates it
 * and keeps it for a person to approve, and the profile changes only then.
 */
export const PromptProposalSchema = z.object({
  change: z.boolean().describe('False when the evidence does not justify changing the prompt. Prefer false to a change that is a guess.'),
  newContent: z.string().default('').describe('The complete agent file with your change: the --- frontmatter exactly as given, then the full instruction. Empty when change is false.'),
  rationale: text('Two or three sentences: which pattern in the runs this answers, and how the change addresses it.'),
});

/** What the routing critic proposes for one workflow: its `routing:` block, and only that. Validated and kept for a person to approve. */
export const RoutingProposalSchema = z.object({
  change: z.boolean().describe('False when the evidence does not justify changing the routing. Prefer false to a change that is a guess.'),
  routing: z.string().default('').describe('The complete routing: block exactly as it should read, starting with the "routing:" line and nothing else of the file. Empty when change is false.'),
  rationale: text('Two or three sentences: which pattern in the routed runs this answers, and how the change addresses it.'),
});

/** What the tool proposer returns: one new engine operation and its test. The patch that adds them is built from this, never written by the agent. */
export const ToolProposalSchema = z.object({
  change: z.boolean().describe('False when the runs do not show a missing capability worth a new tool. Prefer false to a tool that is a guess.'),
  name: z.string().default('').describe('The tool name in lower snake case, for example "count_words". It is also the file name, and the name of the operation a workflow calls.'),
  source: z.string().default('').describe('The complete operation file (TypeScript), exporting `operations`. Empty when change is false.'),
  test: z.string().default('').describe('The complete test file (vitest) for the operation. Empty when change is false.'),
  rationale: text('Two or three sentences: which gap in the runs this tool closes, and how a workflow would use it.'),
});

/** What the route proposer returns: a new modular server HTTP route and its test. */
export const RouteProposalSchema = z.object({
  change: z.boolean().describe('False when the runs do not show a missing server route.'),
  name: z.string().default('').describe('The route name in lower snake case, for example "system_metrics".'),
  source: z.string().default('').describe('The complete route file (TypeScript), exporting `route`. Empty when change is false.'),
  test: z.string().default('').describe('The complete test file (vitest) for the route. Empty when change is false.'),
  rationale: text('Two or three sentences: why this server route is needed and how it is called.'),
});

/** What the engine architect returns: a repair, optimization, or upgrade to src/core. */
export const EngineUpgradeProposalSchema = z.object({
  change: z.boolean().describe('False when the engine diagnostics do not justify an upgrade.'),
  target: z.string().default('').describe('The relative path under src/core/ to modify or create.'),
  source: z.string().default('').describe('The complete updated TypeScript code for the target.'),
  test: z.string().optional().describe('Optional Vitest test verifying the upgrade.'),
  rationale: text('Two or three sentences explaining the repair, optimization, or new logic.'),
});

/**
 * The coordinator's read of a personal request. Like the triage read it is advisory: the workflow turns `needsResearch` and
 * `needsDrafting` into escalations (more stages), and an escalation can only add, so a wrong answer costs a missing step the
 * owner can ask for, never an action nobody approved.
 */
export const AssistantPlanSchema = z.object({
  summary: text('One or two sentences: what the owner wants, in your own words.'),
  answer: z.string().default('').describe('When the request needs no lookup and no drafting, the complete answer for the owner. Otherwise empty.'),
  needsResearch: z.boolean().describe('True when the request needs facts you do not have: something to look up on the web, in the owner\'s mail or calendar, or in their notes.'),
  needsDrafting: z.boolean().describe('True when the request means writing something for the owner or changing something in a connected service: a message, an email, a calendar entry, a document.'),
  steps: z.array(z.string()).default([]).describe('The steps, in order, each one line, naming who does it: researcher, communications, or you.'),
  questions: z.array(z.string()).default([]).describe('What you must ask the owner because no reasonable assumption will do. Prefer an assumption, stated in the summary, to a question.'),
});

/** One call to an outside service that reaches other people or cannot be undone, proposed for the owner's approval. */
const OutboundActionSchema = z.object({
  server: z.string().min(1).describe('The MCP server, as listed by mcp_list_tools.'),
  tool: z.string().min(1).describe('The tool of that server.'),
  arguments: z.string().default('{}').describe('The exact arguments as a JSON object written as text. This is what runs once the owner approves, character for character.'),
  summary: text('One line the owner can judge: what this does and to whom, for example "Send the reschedule email to dr.lee@example.com".'),
});

/** What the communications agent returns: the drafts it prepared, and the sends it asks the owner to approve. */
export const AssistantDraftSchema = z.object({
  summary: text('What you prepared, in markdown for the owner to read: each message or entry in full, and where it was saved (draft id, event link).'),
  outbound: z.array(OutboundActionSchema).max(10).default([]).describe('Calls that reach other people or cannot be undone (send, reply, invite, delete). Empty when everything you did is a draft or a note.'),
});

export const BalanceSheetDraftSchema = z.object({
  period: text('Reporting period, for example "Q3 2026".'),
  totalAssets: z.number().describe('Sum of all recognized assets.'),
  totalLiabilities: z.number().describe('Sum of all current and long-term liabilities.'),
  totalEquity: z.number().describe('Owner/shareholder equity.'),
  balanced: z.boolean().describe('True when Assets = Liabilities + Equity within tolerance.'),
  variance: z.number().default(0).describe('Imbalance or discrepancy amount (0 when balanced).'),
  discrepancies: z.array(z.object({
    account: z.string(),
    expected: z.number(),
    actual: z.number(),
    difference: z.number(),
    notes: z.string().optional(),
  })).default([]).describe('Line item variance findings.'),
  summary: text('Accounting summary and reconciler notes in markdown.'),
});

export const ReconciliationDraftSchema = z.object({
  account: text('Account name or identifier being reconciled.'),
  statementBalance: z.number().describe('External statement ending balance.'),
  ledgerBalance: z.number().describe('Internal general ledger ending balance.'),
  difference: z.number().describe('Unadjusted variance.'),
  matchedTransactionsCount: z.number().default(0).describe('Number of verified matched transactions.'),
  unmatchedTransactions: z.array(z.object({
    id: z.string(),
    date: z.string(),
    amount: z.number(),
    description: z.string(),
    suggestedMatch: z.string().optional(),
  })).default([]).describe('Unreconciled transactions requiring investigation.'),
  status: z.enum(['reconciled', 'unreconciled', 'discrepancy']),
  summary: text('Reconciliation statement and audit conclusions.'),
});

export const SpreadsheetAuditDraftSchema = z.object({
  targetSheet: text('Path or identifier of audited workbook/sheet.'),
  formulasChecked: z.number().default(0).describe('Count of formulas parsed and verified.'),
  invalidFormulas: z.array(z.object({
    cell: z.string(),
    formula: z.string(),
    issue: z.string(),
  })).default([]).describe('Syntax, reference or calculation errors.'),
  cellDiffs: z.array(z.object({
    cell: z.string(),
    previousValue: z.string(),
    newValue: z.string(),
  })).default([]).describe('Value mutations or discrepancies between versions.'),
  passed: z.boolean().describe('True when all integrity checks and formulas pass audit rules.'),
  summary: text('Audit findings and integrity assessment.'),
});

export const RaciDraftSchema = z.object({
  roles: list('Project stakeholders or team roles involved.'),
  activities: z.array(z.object({
    activity: z.string().describe('Work breakdown activity or milestone.'),
    responsible: z.array(z.string()).describe('Roles responsible for doing the work.'),
    accountable: z.string().describe('Single role with final sign-off authority.'),
    consulted: z.array(z.string()).default([]).describe('Roles providing input and expertise.'),
    informed: z.array(z.string()).default([]).describe('Roles kept updated on progress.'),
  })).min(1).describe('RACI assignments per activity.'),
  summary: text('Governance structure and accountability narrative.'),
});

export const MilestoneDraftSchema = z.object({
  sprintName: text('Sprint or project phase name.'),
  milestones: z.array(z.object({
    id: z.string(),
    name: z.string(),
    dueDate: z.string(),
    deliverables: z.array(z.string()).default([]),
    status: z.enum(['planned', 'in_progress', 'completed']),
  })).min(1).describe('Key deliverable checkpoints.'),
  totalCapacity: z.number().default(0).describe('Total available team hours or points.'),
  allocatedCapacity: z.number().default(0).describe('Planned hours or points allocated.'),
  summary: text('Milestone timeline and sprint readiness narrative.'),
});

export const ResourceAllocationDraftSchema = z.object({
  allocations: z.array(z.object({
    resourceName: z.string(),
    role: z.string(),
    allocationPercentage: z.number().min(0).max(200),
    tasks: z.array(z.string()).default([]),
  })).min(1).describe('Resource assignments across active initiatives.'),
  overallocationWarnings: z.array(z.string()).default([]).describe('Flags for resources booked above 100%.'),
  summary: text('Workforce utilization and capacity balancing recommendations.'),
});

export const RiskRegisterDraftSchema = z.object({
  risks: z.array(z.object({
    id: z.string(),
    risk: z.string(),
    category: z.string(),
    probability: z.enum(['low', 'medium', 'high']),
    impact: z.enum(['low', 'medium', 'high']),
    mitigationStrategy: z.string(),
    owner: z.string(),
  })).min(1).describe('Catalog of identified risks and mitigations.'),
  overallRiskLevel: z.enum(['low', 'medium', 'high', 'critical']),
  summary: text('Executive risk assessment and contingency posture.'),
});

export const C4ModelDraftSchema = z.object({
  systemName: text('Name of the enterprise system or solution.'),
  context: text('System context description and external actor interactions (in markdown or diagram spec).'),
  containers: z.array(z.object({
    name: z.string(),
    technology: z.string(),
    description: z.string(),
  })).default([]).describe('Applications, datastores, and microservices.'),
  components: z.array(z.object({
    name: z.string(),
    container: z.string(),
    description: z.string(),
  })).default([]).describe('Internal components and subsystems.'),
  relationships: z.array(z.object({
    source: z.string(),
    target: z.string(),
    description: z.string(),
    technology: z.string().optional(),
  })).default([]).describe('Data flow and protocol linkages.'),
  summary: text('Architectural narrative, non-functional trade-offs, and boundary principles.'),
});

export const CostProjectionDraftSchema = z.object({
  currency: z.string().default('USD'),
  monthlyEstimatedTotal: z.number().describe('Projected total monthly operating cost.'),
  breakdown: z.array(z.object({
    service: z.string(),
    tier: z.string(),
    unitCost: z.number(),
    estimatedQuantity: z.number(),
    monthlyCost: z.number(),
  })).min(1).describe('Itemized infrastructure and licensing costs.'),
  costOptimizationRecommendations: z.array(z.string()).default([]).describe('Rightsizing and savings advice.'),
  summary: text('FinOps analysis, unit economics, and payback projection.'),
});

export const ComplianceDraftSchema = z.object({
  framework: text('Target regulatory framework (e.g. SOC2, HIPAA, GDPR, ISO27001).'),
  controls: z.array(z.object({
    controlId: z.string(),
    description: z.string(),
    status: z.enum(['compliant', 'non_compliant', 'not_applicable']),
    evidence: z.string(),
  })).min(1).describe('Evaluated security and governance controls.'),
  passed: z.boolean().describe('True when all required baseline controls are satisfied.'),
  summary: text('Compliance auditor report and remediation requirements.'),
});

export const TicketResolutionDraftSchema = z.object({
  ticketId: text('Service desk incident or ticket key.'),
  category: text('Classification (e.g. Identity, Infrastructure, Database, Network).'),
  rootCause: text('Technical root cause analysis.'),
  resolutionSteps: list('Chronological troubleshooting and remediation steps.'),
  downtimeMinutes: z.number().default(0).describe('Total service disruption duration in minutes.'),
  preventativeMeasures: z.array(z.string()).default([]).describe('Follow-up tasks to prevent recurrence.'),
  summary: text('Executive incident closure brief.'),
});

export const AccessApprovalDraftSchema = z.object({
  requester: text('User or service principal requesting access.'),
  targetSystem: text('Target cloud platform, ERP, or internal tool.'),
  roleRequested: text('Specific role or privilege set requested.'),
  justification: text('Business justification for the entitlement.'),
  riskAssessment: z.enum(['low', 'medium', 'high']).describe('Assessed blast radius of entitlement.'),
  mfaVerified: z.boolean().default(false).describe('Whether strong authentication was validated.'),
  recommendedDecision: z.enum(['approve', 'deny', 'escalate']),
  summary: text('Identity governance recommendation.'),
});

export const AssetProvisioningDraftSchema = z.object({
  assetType: z.enum(['hardware', 'cloud_resource', 'saas_license']),
  assignedUser: text('Target employee, team, or department.'),
  specifications: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  estimatedCost: z.number().default(0),
  depreciationTermMonths: z.number().default(36),
  status: z.enum(['requested', 'approved', 'provisioned']),
  summary: text('Asset lifecycle and procurement record.'),
});

/** The schemas every application's workflows can name in a stage's `schema:`. */
export const handoffSchemas: Record<string, OutputSchema> = {
  assistant_plan: defineOutputSchema(AssistantPlanSchema),
  assistant_draft: defineOutputSchema(AssistantDraftSchema),
  prd_draft: defineOutputSchema(PrdDraftSchema),
  architecture_draft: defineOutputSchema(ArchitectureDraftSchema),
  design_draft: defineOutputSchema(DesignDraftSchema),
  triage_draft: defineOutputSchema(TriageDraftSchema),
  security_verdict: defineOutputSchema(SecurityVerdictSchema),
  budget_verdict: defineOutputSchema(BudgetVerdictSchema),
  review_verdict: defineOutputSchema(ReviewVerdictSchema),
  follow_up_plan: defineOutputSchema(FollowUpPlanSchema),
  goal_plan: defineOutputSchema(GoalPlanSchema),
  prompt_proposal: defineOutputSchema(PromptProposalSchema),
  routing_proposal: defineOutputSchema(RoutingProposalSchema),
  tool_proposal: defineOutputSchema(ToolProposalSchema),
  route_proposal: defineOutputSchema(RouteProposalSchema),
  engine_upgrade_proposal: defineOutputSchema(EngineUpgradeProposalSchema),
  // Cross-Discipline Deliverables
  balance_sheet: defineOutputSchema(BalanceSheetDraftSchema),
  reconciliation: defineOutputSchema(ReconciliationDraftSchema),
  spreadsheet_audit: defineOutputSchema(SpreadsheetAuditDraftSchema),
  raci_matrix: defineOutputSchema(RaciDraftSchema),
  milestone_breakdown: defineOutputSchema(MilestoneDraftSchema),
  resource_allocation: defineOutputSchema(ResourceAllocationDraftSchema),
  risk_register: defineOutputSchema(RiskRegisterDraftSchema),
  c4_model: defineOutputSchema(C4ModelDraftSchema),
  cost_projection: defineOutputSchema(CostProjectionDraftSchema),
  compliance_checklist: defineOutputSchema(ComplianceDraftSchema),
  ticket_resolution: defineOutputSchema(TicketResolutionDraftSchema),
  access_approval: defineOutputSchema(AccessApprovalDraftSchema),
  asset_provisioning: defineOutputSchema(AssetProvisioningDraftSchema),
};

/**
 * Creates or extends a deliverable schemas dictionary with profile-specific domain schemas.
 */
export function createHandoffSchemas(customSchemas: Record<string, OutputSchema | z.ZodType> = {}): Record<string, OutputSchema> {
  const result: Record<string, OutputSchema> = { ...handoffSchemas };
  for (const [key, value] of Object.entries(customSchemas)) {
    if ('jsonSchema' in value && 'check' in value) {
      result[key] = value as OutputSchema;
    } else {
      result[key] = defineOutputSchema(value as z.ZodType);
    }
  }
  return result;
}

/**
 * Dynamically registers a deliverable schema into the handoff registry for workflows.
 */
export function registerHandoffSchema(name: string, schema: z.ZodType | OutputSchema): void {
  if ('jsonSchema' in schema && 'check' in schema) {
    handoffSchemas[name] = schema as OutputSchema;
  } else {
    handoffSchemas[name] = defineOutputSchema(schema as z.ZodType);
  }
}

// ============================================================================
// Prompt Caching: Static Prefix / Dynamic Suffix Splitting & Context Guardrails
// ============================================================================

/** Boundary separating the immutable cacheable prefix from volatile per-run / per-turn state. */
export const HANDOFF_DYNAMIC_DELIMITER = '\n\n<!-- HANDOFF_DYNAMIC_CONTEXT -->\n\n';

const CHARS_PER_TOKEN = 2.8;
const DEFAULT_CONTEXT_TOKENS = 32_768;
const DEFAULT_OUTPUT_RESERVE = 2048;
const DEFAULT_PREFIX_SHARE = 0.45;

function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return normalizeText(value);
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalizeValue(v);
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic serializer: sorts object keys recursively and normalizes line endings and trailing
 * whitespace so retries and parallel branches never bust prompt-cache prefix hashes.
 */
export function canonicalSerialize(value: unknown): string {
  if (typeof value === 'string') return normalizeText(value);
  return JSON.stringify(canonicalizeValue(value));
}

/** Deterministic SHA-256 hex digest of a canonical static prefix + optional tool schema catalog. */
export function computePrefixHash(staticPrefix: string, tools?: unknown): string {
  const payload = canonicalSerialize({
    prefix: normalizeText(staticPrefix),
    tools: tools ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export interface HandoffDynamicContext {
  runId?: string;
  stage?: string;
  variables?: Record<string, unknown>;
  journalDelta?: string;
  recentErrors?: string[];
  conversationState?: string;
}

export interface HandoffPromptInput {
  /** Immutable role identity / system instructions. */
  roleIdentity: string;
  /** Profile or workflow invariants that stay constant across runs. */
  workflowInvariants?: string | Record<string, unknown>;
  /** Static repo/workspace rules (e.g. protected paths, conventions). */
  workspaceRules?: string | Record<string, unknown>;
  /** Tool schemas attached to the request (included in `prefixHash` and budget accounting). */
  toolSchemas?: unknown[];
  /** Volatile per-run / per-turn state placed strictly after the cache breakpoint. */
  dynamicContext?: HandoffDynamicContext;
  /** Override context window in tokens; defaults to LOCAL_LLM_* / OLLAMA_CONTEXT_LENGTH / 32768. */
  maxContextTokens?: number;
  /** Tokens reserved for model output (default 2048). */
  maxOutputTokens?: number;
  /** Fraction of prompt character budget allocated to the static prefix (default 0.45). */
  prefixShare?: number;
}

export interface CacheableHandoffPrompt {
  staticPrefix: string;
  dynamicSuffix: string;
  combined: string;
  prefixHash: string;
  budget: {
    maxContextTokens: number;
    maxPromptChars: number;
    toolsChars: number;
    prefixChars: number;
    suffixChars: number;
    prefixTrimmed: boolean;
    suffixTrimmed: boolean;
  };
}

function clampSection(text: string, maxChars: number, label: string): { text: string; trimmed: boolean } {
  if (text.length <= maxChars) return { text, trimmed: false };
  if (maxChars <= 64) return { text: text.slice(0, Math.max(0, maxChars)), trimmed: true };
  const notice = `\n[...${label} clipped to context budget...]`;
  const keep = Math.max(0, maxChars - notice.length);
  const head = Math.floor(keep * 0.7);
  const tail = keep - head;
  return {
    text: `${text.slice(0, head)}${notice}\n${text.slice(text.length - tail)}`,
    trimmed: true,
  };
}

function formatBlock(heading: string, value: string | Record<string, unknown> | undefined): string | null {
  if (value === undefined) return null;
  const serialized = typeof value === 'string' ? normalizeText(value) : canonicalSerialize(value);
  if (!serialized) return null;
  return `## ${heading}\n${serialized}`;
}

/**
 * Splits a handoff prompt into an immutable cacheable static prefix and a volatile dynamic suffix,
 * enforcing per-tier context-budget guardrails before attaching cacheable blocks.
 */
export function buildCacheableHandoffPrompt(
  input: HandoffPromptInput,
  env: NodeJS.ProcessEnv = process.env
): CacheableHandoffPrompt {
  const maxContextTokens =
    input.maxContextTokens ??
    (Number(env.LOCAL_LLM_MAX_CONTEXT_TOKENS || env.LOCAL_LLM_CONTEXT_LENGTH || env.OLLAMA_CONTEXT_LENGTH) ||
      DEFAULT_CONTEXT_TOKENS);
  const maxOutputTokens = input.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVE;
  const promptTokenBudget = Math.max(1024, maxContextTokens - maxOutputTokens - 512);
  const toolsChars = input.toolSchemas?.length ? canonicalSerialize(input.toolSchemas).length : 0;
  const maxPromptChars = Math.max(1200, Math.floor(promptTokenBudget * CHARS_PER_TOKEN) - toolsChars);

  const prefixShare = Math.min(0.8, Math.max(0.2, input.prefixShare ?? DEFAULT_PREFIX_SHARE));
  const maxPrefixChars = Math.max(400, Math.floor(maxPromptChars * prefixShare));

  const rawPrefixParts = [
    normalizeText(input.roleIdentity),
    formatBlock('Workflow Invariants', input.workflowInvariants),
    formatBlock('Workspace Rules', input.workspaceRules),
  ].filter((part): part is string => Boolean(part));
  const rawPrefix = rawPrefixParts.join('\n\n');
  const clampedPrefix = clampSection(rawPrefix, maxPrefixChars, 'static prefix');

  const dyn = input.dynamicContext;
  const rawSuffixParts: string[] = [];
  if (dyn) {
    if (dyn.runId || dyn.stage) {
      rawSuffixParts.push(
        `## Run Context\n${canonicalSerialize({
          ...(dyn.runId ? { runId: dyn.runId } : {}),
          ...(dyn.stage ? { stage: dyn.stage } : {}),
        })}`
      );
    }
    if (dyn.variables && Object.keys(dyn.variables).length > 0) {
      rawSuffixParts.push(`## Stage Variables\n${canonicalSerialize(dyn.variables)}`);
    }
    if (dyn.journalDelta?.trim()) {
      rawSuffixParts.push(`## Workspace Journal Delta\n${normalizeText(dyn.journalDelta)}`);
    }
    if (dyn.recentErrors?.length) {
      rawSuffixParts.push(`## Recent Errors\n${dyn.recentErrors.map((e) => `- ${normalizeText(e)}`).join('\n')}`);
    }
    if (dyn.conversationState?.trim()) {
      rawSuffixParts.push(`## Conversation State\n${normalizeText(dyn.conversationState)}`);
    }
  }
  const rawSuffix = rawSuffixParts.join('\n\n');
  const remainingForSuffix = Math.max(400, maxPromptChars - clampedPrefix.text.length);
  const clampedSuffix = clampSection(rawSuffix, remainingForSuffix, 'dynamic suffix');

  const combined = clampedSuffix.text
    ? `${clampedPrefix.text}${HANDOFF_DYNAMIC_DELIMITER}${clampedSuffix.text}`
    : clampedPrefix.text;
  const prefixHash = computePrefixHash(clampedPrefix.text, input.toolSchemas);

  return {
    staticPrefix: clampedPrefix.text,
    dynamicSuffix: clampedSuffix.text,
    combined,
    prefixHash,
    budget: {
      maxContextTokens,
      maxPromptChars,
      toolsChars,
      prefixChars: clampedPrefix.text.length,
      suffixChars: clampedSuffix.text.length,
      prefixTrimmed: clampedPrefix.trimmed,
      suffixTrimmed: clampedSuffix.trimmed,
    },
  };
}

/** Splits a system prompt containing `HANDOFF_DYNAMIC_DELIMITER` into its static prefix and dynamic suffix. */
export function splitHandoffSystemPrompt(systemText: string): {
  staticPrefix: string;
  dynamicSuffix: string;
  hasSplit: boolean;
} {
  const idx = systemText.indexOf(HANDOFF_DYNAMIC_DELIMITER);
  if (idx < 0) {
    return { staticPrefix: systemText, dynamicSuffix: '', hasSplit: false };
  }
  return {
    staticPrefix: systemText.slice(0, idx),
    dynamicSuffix: systemText.slice(idx + HANDOFF_DYNAMIC_DELIMITER.length),
    hasSplit: true,
  };
}
