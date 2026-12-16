/**
 * What a stand-in model says for the agents whose stages name a `schema` (PRD, architecture, design, triage, the
 * CISO and CFO verdicts, the code review): JSON of the
 * shape the pipeline asks for, so a test can use a fake model that answers in prose everywhere else.
 */
const prd = (text: string) => ({
  executiveSummary: text,
  userStories: [`As a user, I want ${text}`],
  acceptanceCriteria: [`${text} is done`],
});

const architecture = (text: string) => ({
  interfaceSpecifications: text,
  engineeringDirectives: [`Follow ${text}`],
});

const design = (text: string) => ({
  themeTokens: { spec: text },
  componentGuidelines: [`Follow ${text}`],
});

/** A harmless triage read: nothing to escalate. */
const triage = (text: string) => ({
  taskType: 'feature',
  risk: 'low',
  confidence: 0.9,
  needsArchitecture: false,
  needsDesign: false,
  reasoning: text,
});

/** Executives who find nothing in the way. */
const security = (text: string) => ({ verdict: 'ok', assessment: text, conditions: [] });
const budget = (text: string) => ({ withinBudget: true, assessment: text });

/** A reviewer that is satisfied. */
const review = (text: string) => ({ verdict: 'approve', summary: text, criteria: [], findings: [] });

const SHAPES: Record<string, (text: string) => object> = {
  ProductManagerAgent: prd,
  SystemArchitectAgent: architecture,
  UxUiDesignerAgent: design,
  TriageAgent: triage,
  CisoAgent: security,
  CfoAgent: budget,
  CodeReviewerAgent: review,
};

/** `text`, in the shape `agentName`'s stage asks for; unchanged for an agent whose reply is prose. */
export function replyFor(agentName: string, text: string): string {
  const shape = SHAPES[agentName];
  return shape ? JSON.stringify(shape(text)) : text;
}
