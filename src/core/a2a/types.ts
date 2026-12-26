/**
 * SERAPH A2A wire format: the one message shape the assistant and the profiles it delegates to exchange.
 *
 * Every message carries `sender`, `recipient`, `task_id`, `payload` and `status`, and a `Context` that travels with the
 * task so a profile never has to ask again what the owner already said. The shapes are Zod schemas: a message that does
 * not parse is refused at the boundary, and `parseA2AMessage` reports why so the sender can be asked to correct it.
 *
 * Names are snake_case on the wire (`task_id`, `trace_id`): this is a JSON contract between agents, not an internal API.
 *
 * A `task_id` is `<trace_id>:<span>`. The trace id is minted once per owner request and every sub-task keeps it, so the
 * audit log can follow one request through every profile it touched (`traceIdOf`).
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const A2A_PROTOCOL_VERSION = 1;

/** `pending`: dispatched and not answered yet. `pending_input`: the recipient needs the owner to clarify before it can go on. */
export const A2AStatusSchema = z.enum(['pending', 'success', 'failure', 'pending_input']);
export type A2AStatus = z.infer<typeof A2AStatusSchema>;

export const DataClassificationSchema = z.enum(['public', 'internal', 'confidential']);
export type DataClassification = z.infer<typeof DataClassificationSchema>;

export const A2ACapabilityTierSchema = z.enum(['tier-0', 'tier-1', 'tier-2', 'tier-3']);
export type A2ACapabilityTier = z.infer<typeof A2ACapabilityTierSchema>;

export const A2AActorIdentitySchema = z.enum(['observer', 'operator']);
export type A2AActorIdentity = z.infer<typeof A2AActorIdentitySchema>;

/** Who is asking. The roles and attributes are what the authorization check (RBAC/ABAC) reads; the assistant fills them in, an agent never does. */
export const A2APrincipalSchema = z
  .object({
    id: z.string().min(1),
    roles: z.array(z.string().min(1)).default([]),
    attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  })
  .strict();
export type A2APrincipal = z.infer<typeof A2APrincipalSchema>;

const HistoryEntrySchema = z
  .object({
    role: z.enum(['owner', 'assistant', 'agent']),
    /** The profile or agent that spoke, for role `agent`. */
    from: z.string().min(1).optional(),
    content: z.string(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type A2AHistoryEntry = z.infer<typeof HistoryEntrySchema>;

/** Limits that keep a handed-off Context small: a profile gets the recent, relevant part of the conversation, not all of it. */
export const MAX_HISTORY_ENTRIES = 20;
export const MAX_HISTORY_CHARS = 8000;

/** What the recipient must not do, whatever the task says. Carried by the Context so every hop sees the same limits. */
export const A2AConstraintsSchema = z
  .object({
    classification: DataClassificationSchema.default('internal'),
    /** Actions the recipient may not take (for example `send_email`, `delete`). */
    forbidden_actions: z.array(z.string().min(1)).default([]),
    /** When set, anything that changes the world waits for the owner, whatever the recipient's own gate says. */
    require_approval: z.boolean().default(false),
    /** Optional capability tier requested for this delegation (Observer: tier-0/1, Operator: tier-2/3). */
    requested_tier: A2ACapabilityTierSchema.optional(),
    /** Epoch ms after which the result is no longer wanted. */
    deadline_at: z.number().int().positive().optional(),
  })
  .strict();
export type A2AConstraints = z.infer<typeof A2AConstraintsSchema>;

export const A2AContextSchema = z
  .object({
  trace_id: z.string().min(1),
  /** The tenant this context is bound to, for cross-tenant replay protection. */
  tenant_id: z.string().optional(),
  principal: A2APrincipalSchema,
  /** How many A2A dispatches this context has survived. Starts at 0; fail-closed at `MAX_A2A_HOPS`. */
  hop_index: z.number().int().nonnegative().default(0),
  /** Idempotency key for mutating calls: deduplicates retries of the same logical delegation. */
  idempotency_key: z.string().optional(),
  /** The recent conversation, oldest first, bounded by `appendHistory`. */
  history: z.array(HistoryEntrySchema).max(MAX_HISTORY_ENTRIES).default([]),
  /** What the owner has already told the assistant (names, dates, preferences), so it is not asked twice. */
  variables: z.record(z.string(), z.unknown()).default({}),
  constraints: A2AConstraintsSchema.default(() => A2AConstraintsSchema.parse({})),
  /** Proof that `trace_id`, `tenant_id`, `hop_index`, `principal` and `constraints` were set by the assistant and not changed on the way (see `seal.ts`). */
  seal: z.string().optional(),
})
  .strict();
export type A2AContext = z.infer<typeof A2AContextSchema>;

/** How a task reaches its recipient: through the profile's workflow (the usual way), or straight to one of its agents. */
export const A2ATargetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('workflow'), workflow: z.string().min(1).optional() }).strict(),
  z.object({ mode: z.literal('agent'), agent: z.string().min(1) }).strict(),
]);
export type A2ATarget = z.infer<typeof A2ATargetSchema>;

export const A2A_ERROR_CODES = [
  'unavailable', // the recipient is down, overloaded or timed out: retrying may help
  'invalid_message', // the recipient could not read the message, or the sender could not read the reply
  'denied', // the principal may not ask for this, or the recipient refused it
  'unknown_recipient', // no such profile or agent in the registry
  'internal', // the recipient failed while working
  'cancelled', // the owner stopped the task: not the profile's fault, and not to be retried
] as const;
export const A2AErrorCodeSchema = z.enum(A2A_ERROR_CODES);
export type A2AErrorCode = z.infer<typeof A2AErrorCodeSchema>;

const TaskPayload = z
  .object({
    instruction: z.string().min(1),
    target: A2ATargetSchema.default({ mode: 'workflow' }),
    input: z.record(z.string(), z.unknown()).default({}),
    /** What a good answer looks like, in words. */
    expected_output: z.string().optional(),
  })
  .strict();
const ResultPayload = z
  .object({
    output: z.unknown(),
    summary: z.string().optional(),
  })
  .strict();
const ClarificationPayload = z
  .object({
    questions: z.array(z.string().min(1)).min(1),
    /** The facts the recipient lacked, by name, so the assistant can store the owner's answer in `Context.variables`. */
    missing: z.array(z.string().min(1)).default([]),
    /** Set when the recipient is not missing facts but a decision: its run is parked at an approval gate and a person must settle it there. */
    awaiting: z.object({ type: z.literal('approval'), profile: z.string().min(1), initiative_id: z.string().min(1) }).strict().optional(),
  })
  .strict();
const ErrorPayload = z
  .object({
    code: A2AErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean().default(false),
  })
  .strict();

const messageBase = {
  /** Required on the wire: an unversioned message is refused instead of being read as v1. */
  version: z.literal(A2A_PROTOCOL_VERSION),
  message_id: z.string().min(1),
  sender: z.string().min(1),
  recipient: z.string().min(1),
  task_id: z.string().min(1),
  trace_id: z.string().min(1),
  /** The task this one was split from, when the assistant breaks a request into sub-tasks. */
  parent_task_id: z.string().min(1).optional(),
  context: A2AContextSchema,
  /** Optional HMAC binding sender, recipient, payload, and context.seal (see `seal.ts`). */
  envelope_seal: z.string().optional(),
  status: A2AStatusSchema,
  created_at: z.number().int().nonnegative(),
};

/** The status each kind of message may carry: a task is pending, a result succeeded, a clarification waits on input, an error failed. */
const STATUS_OF_KIND = {
  task: 'pending',
  result: 'success',
  clarification: 'pending_input',
  error: 'failure',
} as const satisfies Record<string, A2AStatus>;

export const A2AMessageSchema = z
  .discriminatedUnion('kind', [
    z.object({ ...messageBase, kind: z.literal('task'), payload: TaskPayload }).strict(),
    z.object({ ...messageBase, kind: z.literal('result'), payload: ResultPayload }).strict(),
    z.object({ ...messageBase, kind: z.literal('clarification'), payload: ClarificationPayload }).strict(),
    z.object({ ...messageBase, kind: z.literal('error'), payload: ErrorPayload }).strict(),
  ])
  .check((ctx) => {
    const msg = ctx.value;
    if (msg.status !== STATUS_OF_KIND[msg.kind]) {
      ctx.issues.push({
        code: 'custom',
        input: msg,
        path: ['status'],
        message: `a ${msg.kind} message must have status "${STATUS_OF_KIND[msg.kind]}", not "${msg.status}"`,
      });
    }
    if (traceIdOf(msg.task_id) !== msg.trace_id) {
      ctx.issues.push({ code: 'custom', input: msg, path: ['task_id'], message: `task_id "${msg.task_id}" must start with the trace_id "${msg.trace_id}:"` });
    }
    if (msg.context.trace_id !== msg.trace_id) {
      ctx.issues.push({ code: 'custom', input: msg, path: ['context', 'trace_id'], message: 'context.trace_id must equal trace_id' });
    }
  });
export type A2AMessage = z.infer<typeof A2AMessageSchema>;
export type A2ATaskMessage = Extract<A2AMessage, { kind: 'task' }>;
export type A2AResultMessage = Extract<A2AMessage, { kind: 'result' }>;
export type A2AClarificationMessage = Extract<A2AMessage, { kind: 'clarification' }>;
export type A2AErrorMessage = Extract<A2AMessage, { kind: 'error' }>;

// ---- ids ----

const shortId = (bytes: number): string => randomUUID().replaceAll('-', '').slice(0, bytes);

/** One per owner request. */
export function newTraceId(): string {
  return `tr_${shortId(16)}`;
}

/** A task inside a trace: the trace id, a colon, and a span that is unique within it. */
export function newTaskId(traceId: string): string {
  return `${traceId}:${shortId(8)}`;
}

/** The trace a task belongs to (everything before the last colon of the task id). */
export function traceIdOf(taskId: string): string {
  const cut = taskId.lastIndexOf(':');
  return cut > 0 ? taskId.slice(0, cut) : taskId;
}

// ---- context ----

export interface NewContextInput {
  principal: A2APrincipal | { id: string; roles?: string[]; attributes?: A2APrincipal['attributes'] };
  trace_id?: string;
  tenant_id?: string;
  hop_index?: number;
  idempotency_key?: string;
  history?: A2AHistoryEntry[];
  variables?: Record<string, unknown>;
  constraints?: Partial<A2AConstraints>;
}

/** Builds a Context, minting a trace id when the request is new. History is trimmed to the limits. */
export function createContext(input: NewContextInput): A2AContext {
  return A2AContextSchema.parse({
    trace_id: input.trace_id ?? newTraceId(),
    tenant_id: input.tenant_id,
    hop_index: input.hop_index ?? 0,
    idempotency_key: input.idempotency_key,
    principal: input.principal,
    history: trimHistory(input.history ?? []),
    variables: input.variables ?? {},
    constraints: input.constraints ?? {},
  });
}

/** Keeps the newest entries within `MAX_HISTORY_ENTRIES` and `MAX_HISTORY_CHARS`; an entry is never cut in half, the oldest ones go. */
export function trimHistory(history: readonly A2AHistoryEntry[], maxEntries = MAX_HISTORY_ENTRIES, maxChars = MAX_HISTORY_CHARS): A2AHistoryEntry[] {
  const kept: A2AHistoryEntry[] = [];
  let chars = 0;
  for (let i = history.length - 1; i >= 0 && kept.length < maxEntries; i--) {
    chars += history[i].content.length;
    // The newest entry always stays, even when it alone is over the limit
    if (chars > maxChars && kept.length > 0) break;
    kept.unshift(history[i]);
  }
  return kept;
}

/** A copy of the Context with one more history entry. */
export function appendHistory(context: A2AContext, entry: A2AHistoryEntry): A2AContext {
  return { ...context, history: trimHistory([...context.history, entry]) };
}

/** A copy of the Context with the owner's answers stored, so the next recipient need not ask for them. */
export function withVariables(context: A2AContext, variables: Record<string, unknown>): A2AContext {
  return { ...context, variables: { ...context.variables, ...variables } };
}

// ---- builders ----

export interface TaskInput {
  sender: string;
  recipient: string;
  instruction: string;
  context: A2AContext;
  target?: A2ATarget;
  input?: Record<string, unknown>;
  expected_output?: string;
  /** Makes this a sub-task: it joins the parent's trace and records which task it came from. */
  parent?: Pick<A2AMessage, 'task_id' | 'trace_id'>;
  now?: number;
}

/** A new task for a profile. A sub-task (`parent`) keeps the parent's trace id. */
export function createTask(input: TaskInput): A2ATaskMessage {
  const trace_id = input.parent?.trace_id ?? input.context.trace_id;
  return A2AMessageSchema.parse({
    kind: 'task',
    version: A2A_PROTOCOL_VERSION,
    message_id: `msg_${shortId(12)}`,
    sender: input.sender,
    recipient: input.recipient,
    task_id: newTaskId(trace_id),
    trace_id,
    ...(input.parent && { parent_task_id: input.parent.task_id }),
    context: { ...input.context, trace_id },
    status: 'pending',
    created_at: input.now ?? Date.now(),
    payload: {
      instruction: input.instruction,
      target: input.target ?? { mode: 'workflow' },
      input: input.input ?? {},
      ...(input.expected_output && { expected_output: input.expected_output }),
    },
  }) as A2ATaskMessage;
}

/** A reply to `task`: from its recipient back to its sender, same task and trace. */
function reply<K extends 'result' | 'clarification' | 'error'>(task: A2AMessage, kind: K, payload: unknown, now?: number): Extract<A2AMessage, { kind: K }> {
  return A2AMessageSchema.parse({
    kind,
    version: A2A_PROTOCOL_VERSION,
    message_id: `msg_${shortId(12)}`,
    sender: task.recipient,
    recipient: task.sender,
    task_id: task.task_id,
    trace_id: task.trace_id,
    ...(task.parent_task_id && { parent_task_id: task.parent_task_id }),
    context: task.context,
    status: STATUS_OF_KIND[kind],
    created_at: now ?? Date.now(),
    payload,
  }) as Extract<A2AMessage, { kind: K }>;
}

export const replySuccess = (task: A2AMessage, output: unknown, summary?: string, now?: number): A2AResultMessage =>
  reply(task, 'result', { output, ...(summary && { summary }) }, now);

/** The recipient cannot go on without the owner: `questions` are for the owner, `missing` names the facts. */
export const replyPendingInput = (
  task: A2AMessage,
  questions: string[],
  missing: string[] = [],
  now?: number,
  awaiting?: A2AClarificationMessage['payload']['awaiting'],
): A2AClarificationMessage => reply(task, 'clarification', { questions, missing, ...(awaiting && { awaiting }) }, now);

export const replyFailure = (task: A2AMessage, code: A2AErrorCode, message: string, retryable = false, now?: number): A2AErrorMessage =>
  reply(task, 'error', { code, message, retryable }, now);

// ---- parsing ----

export type ParsedA2AMessage = { ok: true; message: A2AMessage } | { ok: false; issues: string[] };

/**
 * Reads a message from anything (a model's JSON, a remote reply). Never throws: `issues` is what to tell the sender so it can send a
 * corrected message.
 */
export function parseA2AMessage(raw: unknown): ParsedA2AMessage {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch (err) {
      return { ok: false, issues: [`(message): not valid JSON: ${(err as Error).message}`] };
    }
  }
  const parsed = A2AMessageSchema.safeParse(value);
  if (parsed.success) return { ok: true, message: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.length ? i.path.join('.') : '(message)'}: ${i.message}`) };
}
