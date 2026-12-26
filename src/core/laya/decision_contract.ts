/**
 * Central Laya decision contract registry (Phase 3).
 *
 * Every decision sent to Laya must name a registered schema + version from this file.
 * The contract is *advisory only*: responses always carry `authoritative: false` and
 * `authorized: false`. A model answer is never an authorization to act.
 *
 * Core categories mirror new_master.md §6 (lines 970-1026). `prebus_event_screening`
 * is a narrow screening schema used by the existing pre-bus event adapter.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const DECISION_SCHEMA_VERSION = '1.0.0' as const;

export type DecisionScalar = string | number;

export type DecisionSchemaName =
  | 'task_classification'
  | 'task_urgency'
  | 'execution_complexity'
  | 'routing_recommendation'
  | 'escalation_requirement'
  | 'prebus_event_screening';

export interface DecisionSchemaDefinition {
  readonly name: DecisionSchemaName;
  readonly version: typeof DECISION_SCHEMA_VERSION;
  readonly category: string;
  readonly purpose: string;
  readonly allowedValues: readonly DecisionScalar[];
  /** When true a non-empty predictionSet is required for the response to be valid. */
  readonly requiredPredictionSet: boolean;
  /** When true every accepted response must include a probability for the selected decision. */
  readonly requiresProbabilityDistribution: boolean;
  readonly authoritative: false;
  readonly authorized: false;
}

const TASK_CLASSIFICATION_VALUES = [
  'reasoning',
  'coding',
  'research',
  'monitoring',
  'maintenance',
  'communication',
  'background processing',
  'human review',
] as const;

const TASK_URGENCY_VALUES = [0, 1, 2, 3, 4] as const;

export const TASK_URGENCY_MEANINGS: Readonly<Record<number, string>> = {
  0: 'No urgency',
  1: 'Normal',
  2: 'Important',
  3: 'High priority',
  4: 'Critical',
};

const EXECUTION_COMPLEXITY_VALUES = ['simple', 'moderate', 'complex', 'unknown'] as const;

const ROUTING_RECOMMENDATION_VALUES = [
  'deterministic handler',
  'Laya-assisted workflow',
  'Gemma',
  'Qwen',
  'multi-agent workflow',
  'human review',
] as const;

const ESCALATION_REQUIREMENT_VALUES = [
  'proceed to policy validation',
  'request more information',
  'escalate to a reasoning model',
  'request human review',
] as const;

const PREBUS_EVENT_SCREENING_VALUES = ['screen_pass', 'defer'] as const;

function defineSchema(
  def: Omit<DecisionSchemaDefinition, 'version' | 'authoritative' | 'authorized'>
): DecisionSchemaDefinition {
  return {
    ...def,
    version: DECISION_SCHEMA_VERSION,
    authoritative: false,
    authorized: false,
  };
}

export const DECISION_SCHEMAS: Readonly<Record<DecisionSchemaName, DecisionSchemaDefinition>> = {
  task_classification: defineSchema({
    name: 'task_classification',
    category: 'A. Task classification',
    purpose: 'Classify an incoming task or message into a coarse work category.',
    allowedValues: TASK_CLASSIFICATION_VALUES,
    requiredPredictionSet: false,
    requiresProbabilityDistribution: false,
  }),
  task_urgency: defineSchema({
    name: 'task_urgency',
    category: 'B. Task urgency',
    purpose: 'Score task urgency on the defined 0-4 ordinal scale.',
    allowedValues: TASK_URGENCY_VALUES,
    requiredPredictionSet: false,
    requiresProbabilityDistribution: false,
  }),
  execution_complexity: defineSchema({
    name: 'execution_complexity',
    category: 'C. Execution complexity',
    purpose: 'Estimate whether a task is simple, moderate, complex or unknown.',
    allowedValues: EXECUTION_COMPLEXITY_VALUES,
    requiredPredictionSet: false,
    requiresProbabilityDistribution: false,
  }),
  routing_recommendation: defineSchema({
    name: 'routing_recommendation',
    category: 'D. Routing recommendation',
    purpose: 'Recommend which handler or model family should receive a task.',
    allowedValues: ROUTING_RECOMMENDATION_VALUES,
    requiredPredictionSet: false,
    requiresProbabilityDistribution: false,
  }),
  escalation_requirement: defineSchema({
    name: 'escalation_requirement',
    category: 'E. Escalation requirement',
    purpose: 'Recommend whether to proceed, ask for information, escalate, or seek human review.',
    allowedValues: ESCALATION_REQUIREMENT_VALUES,
    requiredPredictionSet: false,
    requiresProbabilityDistribution: false,
  }),
  prebus_event_screening: defineSchema({
    name: 'prebus_event_screening',
    category: 'Pre-bus event screening',
    purpose: 'Recommend whether an outbox-bound event may proceed past the fail-closed pre-bus filter.',
    allowedValues: PREBUS_EVENT_SCREENING_VALUES,
    requiredPredictionSet: true,
    requiresProbabilityDistribution: true,
  }),
};

export const DECISION_SCHEMA_NAMES = Object.keys(DECISION_SCHEMAS) as DecisionSchemaName[];

export function listDecisionSchemas(): DecisionSchemaDefinition[] {
  return DECISION_SCHEMA_NAMES.map((name) => DECISION_SCHEMAS[name]);
}

export function getDecisionSchema(name: string | undefined | null): DecisionSchemaDefinition | undefined {
  if (!name) return undefined;
  return (DECISION_SCHEMAS as Record<string, DecisionSchemaDefinition | undefined>)[name];
}

export function isValidDecisionValue(schemaName: DecisionSchemaName, value: unknown): value is DecisionScalar {
  const schema = DECISION_SCHEMAS[schemaName];
  if (!schema) return false;
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  return schema.allowedValues.some((allowed) => allowed === value);
}

const decisionValueSchema = z.union([z.string(), z.number()]);

const requestBaseSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    taskId: z.string().min(1).max(200),
    schemaName: z.string().min(1).max(100),
    schemaVersion: z.string().min(1).max(40),
    text: z.string().max(16_000),
    payload: z.record(z.string(), z.unknown()).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    correlationId: z.string().min(1).max(200).optional(),
    traceId: z.string().min(1).max(200).optional(),
    timestamp: z.string().max(64).optional(),
  })
  .strict();

export type LayaDecisionRequest = z.infer<typeof requestBaseSchema>;

const checkpointSchema = z
  .object({
    modelId: z.string().min(1).max(200),
    revision: z.string().min(1).max(120),
    packageVersion: z.string().min(1).max(80).optional(),
  })
  .strict();

const abstentionSchema = z
  .object({
    abstained: z.boolean(),
    reason: z.string().max(500).optional(),
  })
  .strict();

const ambiguitySchema = z
  .object({
    ambiguous: z.boolean(),
    reason: z.string().max(500).optional(),
  })
  .strict();

const responseBaseSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    taskId: z.string().min(1).max(200),
    schemaName: z.string().min(1).max(100),
    schemaVersion: z.string().min(1).max(40),
    selectedDecision: decisionValueSchema.nullable(),
    probabilities: z.record(z.string(), z.number().min(0).max(1)).nullable(),
    abstention: abstentionSchema,
    predictionSet: z.array(decisionValueSchema).nullable(),
    checkpoint: checkpointSchema,
    inferenceDurationMs: z.number().min(0).max(600_000),
    timestamp: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => Number.isFinite(Date.parse(value)), { message: 'timestamp must be ISO-8601 parseable' }),
    validationStatus: z.enum(['valid', 'abstained', 'ambiguous', 'invalid']),
    authoritative: z.literal(false),
    authorized: z.literal(false),
    traceId: z.string().min(1).max(200).optional(),
    ambiguity: ambiguitySchema.optional(),
  })
  .strict();

export type LayaDecisionResponse = z.infer<typeof responseBaseSchema> & {
  selectedDecision: DecisionScalar | null;
  predictionSet: DecisionScalar[] | null;
};

export type DecisionContractErrorCode =
  | 'malformed_request'
  | 'invalid_schema'
  | 'unsupported_input'
  | 'unknown_category'
  | 'invalid_output';

export type DecisionRequestValidation =
  | { ok: true; request: LayaDecisionRequest; schema: DecisionSchemaDefinition }
  | { ok: false; code: DecisionContractErrorCode; error: string; issues: string[] };

export type DecisionResponseValidation =
  | { ok: true; response: LayaDecisionResponse; schema: DecisionSchemaDefinition }
  | { ok: false; code: DecisionContractErrorCode; error: string; issues: string[] };

export function formatIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string[] {
  return issues.map((issue) => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`);
}

function normalizeInputObject(raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Decision request must be a JSON object' };
  }
  return { ok: true, value: { ...(raw as Record<string, unknown>) } };
}

function normalizeRequestText(value: unknown): { ok: true; text: string } | { ok: false; code: DecisionContractErrorCode; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, code: 'malformed_request', error: 'Decision request field "text" must be a string' };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: 'unsupported_input', error: 'Decision request text is empty' };
  }
  if (trimmed.length > 16_000) {
    return { ok: false, code: 'unsupported_input', error: 'Decision request text exceeds 16000 characters' };
  }
  return { ok: true, text: trimmed };
}

/** Validates an inbound decision request against the registry and schema version. */
export function validateDecisionRequest(raw: unknown): DecisionRequestValidation {
  const object = normalizeInputObject(raw);
  if (!object.ok) {
    return { ok: false, code: 'malformed_request', error: object.error, issues: [] };
  }
  const normalized = { ...object.value };
  if (typeof normalized.text === 'string') {
    normalized.text = normalized.text.trim();
  }
  const text = normalizeRequestText(normalized.text);
  if (!text.ok) {
    return { ok: false, code: text.code, error: text.error, issues: [] };
  }

  const parsed = requestBaseSchema.safeParse(normalized);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'malformed_request',
      error: 'Decision request failed schema validation',
      issues: formatIssues(parsed.error.issues),
    };
  }

  const schema = getDecisionSchema(parsed.data.schemaName);
  if (!schema) {
    return {
      ok: false,
      code: 'invalid_schema',
      error: `Unknown decision schema "${parsed.data.schemaName}"`,
      issues: [`schemaName: allowed values are ${DECISION_SCHEMA_NAMES.join(', ')}`],
    };
  }
  if (parsed.data.schemaVersion !== schema.version) {
    return {
      ok: false,
      code: 'invalid_schema',
      error: `Unsupported schema version "${parsed.data.schemaVersion}" for ${schema.name} (expected ${schema.version})`,
      issues: [`schemaVersion: expected ${schema.version}`],
    };
  }
  return { ok: true, request: parsed.data, schema };
}

function checkDecisionValue(
  schema: DecisionSchemaDefinition,
  value: unknown,
  field: string
): { ok: true; value: DecisionScalar } | { ok: false; code: DecisionContractErrorCode; error: string } {
  if (!isValidDecisionValue(schema.name, value)) {
    return {
      ok: false,
      code: 'unknown_category',
      error: `Unknown decision value ${JSON.stringify(value)} for ${schema.name} (${field})`,
    };
  }
  return { ok: true, value };
}

function validateProbabilities(
  schema: DecisionSchemaDefinition,
  probabilities: Record<string, number> | null,
  selectedDecision: DecisionScalar | null
): { ok: true } | { ok: false; code: DecisionContractErrorCode; error: string } {
  if (probabilities === null) {
    if (schema.requiresProbabilityDistribution && selectedDecision !== null) {
      return { ok: false, code: 'invalid_output', error: `${schema.name} requires a probability distribution` };
    }
    return { ok: true };
  }
  const allowedKeys = new Set(schema.allowedValues.map(String));
  for (const key of Object.keys(probabilities)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, code: 'unknown_category', error: `Unknown probability label ${JSON.stringify(key)} for ${schema.name}` };
    }
  }
  if (selectedDecision !== null && !(String(selectedDecision) in probabilities)) {
    return { ok: false, code: 'invalid_output', error: 'Probability distribution does not include the selected decision' };
  }
  return { ok: true };
}

function validatePredictionSet(
  schema: DecisionSchemaDefinition,
  predictionSet: DecisionScalar[] | null,
  selectedDecision: DecisionScalar | null
): { ok: true } | { ok: false; code: DecisionContractErrorCode; error: string } {
  if (predictionSet === null || predictionSet.length === 0) {
    if (schema.requiredPredictionSet) {
      return { ok: false, code: 'invalid_output', error: `${schema.name} requires a non-empty predictionSet` };
    }
    return { ok: true };
  }
  for (const value of predictionSet) {
    const checked = checkDecisionValue(schema, value, 'predictionSet');
    if (!checked.ok) return checked;
  }
  if (selectedDecision !== null && !predictionSet.some((value) => value === selectedDecision)) {
    return { ok: false, code: 'invalid_output', error: 'predictionSet does not contain the selected decision' };
  }
  return { ok: true };
}

function validateSelection(
  schema: DecisionSchemaDefinition,
  response: LayaDecisionResponse
): { ok: true; selectedDecision: DecisionScalar | null } | { ok: false; code: DecisionContractErrorCode; error: string } {
  if (response.selectedDecision === null) {
    if (!response.abstention.abstained) {
      return { ok: false, code: 'invalid_output', error: 'selectedDecision is null but abstention.abstained is false' };
    }
    return { ok: true, selectedDecision: null };
  }
  const checked = checkDecisionValue(schema, response.selectedDecision, 'selectedDecision');
  if (!checked.ok) return checked;
  return { ok: true, selectedDecision: checked.value };
}

export interface DecisionResponseValidationOptions {
  expectedRequestId?: string;
  expectedTaskId?: string;
}

/** Strictly validates a Laya contract response against the expected schema and optional request linkage. */
export function validateDecisionResponse(
  expectedSchemaName: string,
  raw: unknown,
  options: DecisionResponseValidationOptions = {}
): DecisionResponseValidation {
  const schema = getDecisionSchema(expectedSchemaName);
  if (!schema) {
    return { ok: false, code: 'invalid_schema', error: `Unknown decision schema "${expectedSchemaName}"`, issues: [] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_output', error: 'Decision response must be a JSON object', issues: [] };
  }
  const parsed = responseBaseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_output',
      error: 'Decision response failed contract validation',
      issues: formatIssues(parsed.error.issues),
    };
  }
  const response = parsed.data as LayaDecisionResponse;
  if (response.validationStatus === 'invalid') {
    return { ok: false, code: 'invalid_output', error: 'Decision response has validationStatus "invalid"', issues: [] };
  }
  if (response.schemaName !== schema.name || response.schemaVersion !== schema.version) {
    return {
      ok: false,
      code: 'invalid_schema',
      error: `Response schema ${response.schemaName}@${response.schemaVersion} does not match expected ${schema.name}@${schema.version}`,
      issues: [],
    };
  }
  if (options.expectedRequestId !== undefined && response.requestId !== options.expectedRequestId) {
    return { ok: false, code: 'invalid_output', error: 'Response requestId does not match request', issues: [] };
  }
  if (options.expectedTaskId !== undefined && response.taskId !== options.expectedTaskId) {
    return { ok: false, code: 'invalid_output', error: 'Response taskId does not match request', issues: [] };
  }

  const selection = validateSelection(schema, response);
  if (!selection.ok) return { ok: false, code: selection.code, error: selection.error, issues: [] };
  const probabilities = validateProbabilities(schema, response.probabilities, selection.selectedDecision);
  if (!probabilities.ok) return { ok: false, code: probabilities.code, error: probabilities.error, issues: [] };
  const predictionSet = validatePredictionSet(schema, response.predictionSet, selection.selectedDecision);
  if (!predictionSet.ok) return { ok: false, code: predictionSet.code, error: predictionSet.error, issues: [] };

  return { ok: true, response, schema };
}

/** True when the model explicitly abstained. */
export function isAbstention(response: Pick<LayaDecisionResponse, 'abstention' | 'validationStatus'>): boolean {
  return response.abstention.abstained === true || response.validationStatus === 'abstained';
}

/**
 * Ambiguity when the model says so, when the prediction set has more than one candidate,
 * or when the top-two probability margin is below `marginThreshold`.
 */
export function isAmbiguous(
  response: Pick<LayaDecisionResponse, 'ambiguity' | 'validationStatus' | 'predictionSet' | 'probabilities'>,
  options: { marginThreshold?: number } = {}
): boolean {
  if (response.ambiguity?.ambiguous === true || response.validationStatus === 'ambiguous') return true;
  if (response.predictionSet && response.predictionSet.length > 1) return true;
  if (!response.probabilities) return false;
  const sorted = Object.values(response.probabilities).sort((a, b) => b - a);
  if (sorted.length < 2) return false;
  const marginThreshold = options.marginThreshold ?? 0.05;
  return sorted[0]! - sorted[1]! < marginThreshold;
}

/** Probability assigned to the selected decision, when a distribution is present. */
export function getDecisionConfidence(response: Pick<LayaDecisionResponse, 'probabilities' | 'selectedDecision'>): number | undefined {
  if (response.selectedDecision === null || !response.probabilities) return undefined;
  const value = response.probabilities[String(response.selectedDecision)];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface BuildDecisionRequestInput {
  schemaName: DecisionSchemaName;
  taskId: string;
  text: string;
  requestId?: string;
  traceId?: string;
  correlationId?: string;
  payload?: Record<string, unknown>;
  context?: Record<string, unknown>;
  timestamp?: string;
}

/** Builds a normalized, versioned request using the current schema version. */
export function buildDecisionRequest(input: BuildDecisionRequestInput): LayaDecisionRequest {
  const schema = DECISION_SCHEMAS[input.schemaName];
  if (!schema) throw new Error(`Unknown decision schema "${String(input.schemaName)}"`);
  const request: LayaDecisionRequest = {
    requestId: input.requestId ?? randomUUID(),
    taskId: input.taskId,
    schemaName: schema.name,
    schemaVersion: schema.version,
    text: input.text.trim(),
    ...(input.payload !== undefined ? { payload: input.payload } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  return request;
}

/** Extracts the schema definition from a validated response's schemaName, if registered. */
export function resolveResponseSchema(response: { schemaName?: string }): DecisionSchemaDefinition | undefined {
  return getDecisionSchema(response.schemaName);
}
