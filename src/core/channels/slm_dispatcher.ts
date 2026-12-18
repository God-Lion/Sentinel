/**
 * Application-Level SLM Dispatcher & Circuit Multiplexer with Self-Healing.
 *
 * Coordinates the dual local SLM architecture:
 * - Primary SLM (LM Studio): gemma-4-e2b-it-qat (intent classification, reasoning, reflection)
 * - Secondary SLM (Ollama): llama_3.2_1b_intruct_tool_calling_v2 (tool calling, parallel intake, active fallback)
 *
 * Implements in-process busy tracking, TTL lease auto-expiration, and fast health probing:
 * 1. If tools are explicitly required -> route directly to Ollama.
 * 2. If Primary SLM is flagged as busy:
 *    - Execute a 500ms non-blocking HTTP health probe against LM Studio (/v1/models).
 *    - If LM Studio answers in <500ms -> auto-reset busy state (self-heal) and use Primary.
 *    - If LM Studio fails probe (>500ms / saturated / down) -> route directly to Ollama.
 * 3. All busy states are governed by an auto-expiring TTL (default 20s) to prevent lock latching.
 * 4. Otherwise -> route to Primary SLM (with automated fallback to Ollama on timeout/error).
 */
import {
  PRIMARY_SLM_MODEL,
  PRIMARY_SLM_BASE_URL,
  SECONDARY_SLM_MODEL,
  SECONDARY_SLM_BASE_URL,
  SECONDARY_SLM_ALIASES,
} from '../config/env.js';
import { getEntity } from '../entity/index.js';
import { currentLane, getSlmScheduler, resetSlmScheduler, sharesLocalSlmOrigin, type SlmLane, type SlmLease } from '../models/slm_lanes.js';
import { getActivitySource, isChannelIdle, pinnedVoiceEngine } from '../models/vram_policy.js';

export const DEFAULT_BUSY_TTL_MS = 20_000;
export const MAX_IN_FLIGHT_CALL_DURATION_MS = 60_000;

let isPrimaryBusy = false;
let primaryBusyExpiresAt = 0;
let inFlightCallSeq = 0;
const activePrimaryCalls = new Map<number, number>();

export interface DispatchOptions {
  /**
   * Who is asking, which decides who gets the model when two want it at once (see `slm_lanes.ts`). Default: the lane the call
   * runs in (`runInLane`), else `decision` (a person is waiting).
   */
  lane?: SlmLane;
  requiresTools?: boolean;
  preferSecondary?: boolean;
  voice?: boolean;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  directResponse?: boolean;
  /** Replaces the default "answer in 1-2 sentences" instruction sent to the primary model; `false` sends none. */
  directive?: string | false;
  /** What the secondary model is sent when the primary cannot answer: it has less room, so it gets a smaller context. */
  secondaryPrompt?: string | Array<{ role: string; content: string }>;
  /** How long the secondary model may take (default: `timeoutMs`). The primary may be given most of a caller's patience, the fallback the rest. */
  secondaryTimeoutMs?: number;
  tools?: unknown[];
  /**
   * Asks the model to stream and receives each piece of its answer as it is written (reasoning tokens are never sent).
   */
  onToken?: (delta: string) => void;
  /** Stops the request (and the fallback that would follow it) when it fires, e.g. the person interrupted. */
  signal?: AbortSignal;
  /**
   * For a streamed answer: how long the model may take to write its first word, apart from `timeoutMs` (the whole answer). A model that
   * has not started by then is loading or reading a long prompt and will not start soon, and someone is listening to the silence.
   */
  firstTokenTimeoutMs?: number;
  /** Reasoning effort for reasoning-capable local models (e.g. Gemma 4, Qwen 3). */
  reasoningEffort?: 'none' | 'low' | 'medium';
}

/** Whether voice turns should route to the primary SLM instead of the secondary Ollama model. */
export function voiceUsesPrimary(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.VOICE_SLM_PROVIDER || '').trim().toLowerCase();
  return v === 'primary' || v === 'lmstudio' || v === 'colibri';
}

export interface DispatchResult {
  content: string;
  model: string;
  provider: 'lmstudio' | 'ollama' | 'fallback';
  routedToSecondary: boolean;
  reason?: 'tools_required' | 'primary_busy' | 'primary_fallback' | 'direct' | 'probed_recovered' | 'voice_preferred';
}

/** Returns true if Primary SLM (LM Studio) is busy executing inference or Orient routine */
export function isPrimarySlmBusy(): boolean {
  const now = Date.now();

  // Auto-expire busy lease if TTL elapsed (prevents state latching / lock leaks)
  if (isPrimaryBusy && now > primaryBusyExpiresAt) {
    isPrimaryBusy = false;
    primaryBusyExpiresAt = 0;
  }

  // Guard against lost promises or stuck in-flight counters per individual call
  if (activePrimaryCalls.size > 0) {
    for (const [id, startedAt] of activePrimaryCalls.entries()) {
      if (now - startedAt > MAX_IN_FLIGHT_CALL_DURATION_MS) {
        activePrimaryCalls.delete(id);
      }
    }
  }

  if (isPrimaryBusy || activePrimaryCalls.size > 0) return true;

  try {
    const entity = getEntity();
    const vitals = entity.getVitals();
    // Only lock during active Orient workspace ontology synthesis
    if (vitals.routines?.orient?.status === 'running') return true;
  } catch {
    // Entity might not be initialized yet
  }
  return false;
}

/** Explicitly mark Primary SLM busy state with an auto-expiring lease (TTL) */
export function setPrimarySlmBusy(busy: boolean, ttlMs: number = DEFAULT_BUSY_TTL_MS): void {
  if (busy) {
    isPrimaryBusy = true;
    primaryBusyExpiresAt = Date.now() + ttlMs;
  } else {
    isPrimaryBusy = false;
    primaryBusyExpiresAt = 0;
  }
}

/** Wrap an async operation so Primary SLM is tracked as busy during execution */
export async function withPrimarySlmBusy<T>(fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const callId = ++inFlightCallSeq;
  isPrimaryBusy = true;
  primaryBusyExpiresAt = now + DEFAULT_BUSY_TTL_MS;
  activePrimaryCalls.set(callId, now);

  try {
    return await fn();
  } finally {
    activePrimaryCalls.delete(callId);
    if (activePrimaryCalls.size === 0) {
      isPrimaryBusy = false;
      primaryBusyExpiresAt = 0;
    }
  }
}

/**
 * Fast non-blocking HTTP probe to check if LM Studio's server is responsive.
 * Used before falling back to Ollama to prevent permanent fallback lockups.
 */
export async function probePrimarySlm(timeoutMs = 500): Promise<boolean> {
  try {
    const baseUrl = (process.env.PRIMARY_SLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ollama rejects a bare `{ name, description, parameters }` tool with HTTP 500 ("Unsupported tool type"), which used to
 * make the whole Secondary fallback fail. Wrap each one in the OpenAI `{ type: 'function', function }` envelope.
 */
function toOpenAiTools(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    const t = tool as { type?: string; name?: string; description?: string; parameters?: unknown };
    return t?.type === 'function'
      ? tool
      : { type: 'function', function: { name: t?.name, description: t?.description, parameters: t?.parameters } };
  });
}

let secondaryModelsCache: { models: Set<string>; checkedAt: number } | undefined;

export async function isSecondaryModelAvailable(): Promise<boolean> {
  const secModelSetting = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  if (!secModelSetting || /^(off|false|0|none)$/i.test(secModelSetting)) return false;
  const now = Date.now();
  if (secondaryModelsCache && now - secondaryModelsCache.checkedAt < 60_000) {
    return secondaryModelsCache.models.size > 0;
  }
  const baseUrl = (process.env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
  try {
    const res = await fetch(`${baseUrl}/models`, { method: 'GET', signal: AbortSignal.timeout(800) });
    if (!res.ok) {
      secondaryModelsCache = { models: new Set(), checkedAt: now };
      return false;
    }
    const data = (await res.json()) as { data?: Array<{ id: string }> };
    const set = new Set((data.data || []).map((m) => String(m.id || '').toLowerCase()));
    secondaryModelsCache = { models: set, checkedAt: now };
    return set.size > 0;
  } catch {
    secondaryModelsCache = { models: new Set(), checkedAt: now };
    return false;
  }
}

/** A request stopped on purpose, or out of time (or never started): trying another name for the same model would end the same way. */
const cannotRetry = (err: unknown, signal?: AbortSignal): boolean => Boolean(signal?.aborted) || (err as Error)?.name === 'TimeoutError';

/** The names the Secondary model may be served under, the configured one first.
 *  Add extra aliases via SECONDARY_SLM_ALIASES (comma-separated) when your Ollama
 *  install tags the model under a different name. */
function secondaryCandidates(): string[] {
  const primary = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  const aliases = (process.env.SECONDARY_SLM_ALIASES || SECONDARY_SLM_ALIASES)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...aliases].filter((m): m is string => Boolean(m && m.trim())))];
}

/** The conversation as chat messages: a ready list as it is, a plain prompt with the system prompt in front. */
function chatMessages(prompt: string | Array<{ role: string; content: string }>, options: DispatchOptions): Array<{ role: string; content: string }> {
  if (Array.isArray(prompt)) return prompt;
  return [...(options.systemPrompt ? [{ role: 'system', content: options.systemPrompt }] : []), { role: 'user', content: prompt }];
}

/** One request to the Secondary server under one model name: the answer, or undefined when the server gave none (the next name may). */
async function askSecondary(baseUrl: string, model: string, messages: Array<{ role: string; content: string }>, options: DispatchOptions, remainingMs: number): Promise<string | undefined> {
  const guard = guardedRequest(options, remainingMs);
  try {
    const isStream = typeof options.onToken === 'function';
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.5,
        max_tokens: options.maxTokens ?? 250,
        ...(options.directResponse !== false && {
          reasoning_effort: 'none',
          enable_thinking: false,
          chat_template_kwargs: { enable_thinking: false },
        }),
        ...(options.tools?.length && { tools: toOpenAiTools(options.tools) }),
        ...(isStream && { stream: true }),
      }),
      signal: guard.signal,
    });
    if (!res.ok) return undefined;
    if (isStream && res.body && guard.onToken) {
      const { content } = await readChatCompletionStream(res.body, guard.onToken, guard.signal, guard.onProgress);
      const cleanContent = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      return cleanContent || undefined;
    }
    const data: any = await res.json();
    const rawContent = data.choices?.[0]?.message?.content?.trim();
    const cleanContent = rawContent ? rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() : undefined;
    return cleanContent || undefined;
  } finally {
    guard.done();
  }
}

/** The lane a request is in: what the caller said, else the lane it runs in, else a person waiting. */
const laneOf = (options: DispatchOptions): SlmLane => options.lane ?? currentLane() ?? 'decision';

/** Calls Secondary SLM (Ollama) with tool schema and fast response capabilities */
export async function callOllama(
  prompt: string | Array<{ role: string; content: string }>,
  options: DispatchOptions = {}
): Promise<string> {
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
  const secModelSetting = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  if (!secModelSetting || /^(off|false|0|none)$/i.test(secModelSetting)) {
    throw new Error('Secondary SLM is disabled or off');
  }
  const baseUrl = (process.env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
  const messages = chatMessages(prompt, options);
  const timeoutMs = options.secondaryTimeoutMs ?? options.timeoutMs ?? Number(process.env.SECONDARY_SLM_TIMEOUT_MS || 8000);

  // A slot on the small model: background work never takes the last one, and a person is never made to queue for long
  const lane = laneOf(options);
  const decisionWaitMs = Math.max(1500, Number(process.env.SECONDARY_SLM_DECISION_WAIT_MS) || 4000);
  const admission = await getSlmScheduler().acquire('secondary', lane, {
    ...(options.signal && { signal: options.signal }),
    maxWaitMs: Math.min(timeoutMs, lane === 'decision' ? decisionWaitMs : timeoutMs),
    queue: true,
  });
  if (!admission.ok) {
    if (admission.reason === 'aborted') throw options.signal?.reason ?? new Error('aborted');
    throw new Error(`Secondary SLM is saturated (${admission.reason})`);
  }
  const { lease } = admission;
  const startedAt = Date.now();
  // A background call is cut off when a person needs the slot
  const call: DispatchOptions = { ...options, signal: options.signal ? AbortSignal.any([options.signal, lease.signal]) : lease.signal };

  try {
    // One budget for all candidate names: a name that is merely missing fails fast, but a slow server must not be
    // given the full timeout again for every alias (that turned a 25 s fallback into minutes).
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    for (const model of secondaryCandidates()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const answer = await askSecondary(baseUrl, model, messages, call, remaining);
        if (answer) return answer;
      } catch (err) {
        lastError = err;
        // Stopped on purpose, or out of time (or never started): the other names would be too
        if (cannotRetry(err, call.signal)) break;
      }
    }

    throw lastError || new Error(`Failed to get response from Secondary SLM (Ollama) at ${baseUrl}`);
  } finally {
    noteColdStart(lease, 'secondary', startedAt);
    lease.release();
  }
}

/**
 * Reads an OpenAI-style `stream: true` response (server-sent events) to the end, handing each piece of the answer to `onToken`.
 * Returns the answer and, separately, the reasoning a thinking model wrote. A stream cut short after some text returns that text.
 */
export async function readChatCompletionStream(
  body: ReadableStream<Uint8Array>,
  onToken: (delta: string) => void,
  signal?: AbortSignal,
  onProgress?: () => void
): Promise<{ content: string; reasoning: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let content = '';
  let reasoning = '';
  let hasEmittedToken = false;

  const take = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return false;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') return true;
    try {
      const delta = JSON.parse(payload)?.choices?.[0]?.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        const toEmit = !hasEmittedToken ? delta.content.trimStart() : delta.content;
        if (toEmit) {
          hasEmittedToken = true;
          try {
            onToken(toEmit);
          } catch {
            // A broken listener must not break the answer
          }
        }
      }
      const rDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rDelta) {
        reasoning += rDelta;
        try {
          onProgress?.();
        } catch {
          // Ignore progress listener errors
        }
      }
    } catch {
      // A keep-alive or partial frame
    }
    return false;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (lines.some(take)) return { content, reasoning };
    }
    if (pending) take(pending);
  } catch (err) {
    if (signal?.aborted) throw err;
    // Cut off (timeout, connection reset) after the model had started answering: what arrived is the answer so far
    if (!content.trim()) throw err;
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return { content, reasoning };
}

/**
 * What a streamed request is run with: its time limit, the caller's signal, and (when asked for) a deadline for the first word.
 * `onToken` is the listener to give the stream (it also stops the deadline); `done` must be called when the request ends.
 */
function guardedRequest(
  options: DispatchOptions,
  totalMs: number
): {
  signal: AbortSignal;
  onToken: ((delta: string) => void) | undefined;
  onProgress: (() => void) | undefined;
  done: () => void;
} {
  const total = within(totalMs, options.signal);
  const wait = options.onToken && options.firstTokenTimeoutMs && options.firstTokenTimeoutMs > 0 ? options.firstTokenTimeoutMs : 0;
  if (!wait) return { signal: total, onToken: options.onToken, onProgress: undefined, done: () => undefined };
  const stalled = new AbortController();
  const arm = () => setTimeout(() => stalled.abort(new DOMException(`No first word within ${wait} ms`, 'TimeoutError')), wait);
  let timer: ReturnType<typeof setTimeout> | undefined = arm();
  const done = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const allowThinkingProgress = Boolean(options.reasoningEffort && options.reasoningEffort !== 'none');
  const onProgress = allowThinkingProgress
    ? () => {
        if (!timer) return;
        clearTimeout(timer);
        timer = arm();
      }
    : undefined;
  return {
    signal: AbortSignal.any([total, stalled.signal]),
    onToken: (delta) => {
      done();
      options.onToken?.(delta);
    },
    onProgress,
    done,
  };
}

/** The time limit of a request, and the caller's own signal if it gave one: either ends it. */
const within = (ms: number, signal?: AbortSignal): AbortSignal => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** Calls Primary SLM (LM Studio) with thinking token handling and direct-response directives */
export async function callLmStudio(
  prompt: string | Array<{ role: string; content: string }>,
  options: DispatchOptions = {}
): Promise<string> {
  const baseUrl = (process.env.PRIMARY_SLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
  const model = process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL;
  // Default sits above the measured ~30 s cold prompt-eval for gemma on a CPU box, so a cold first call is not cut off and
  // silently downgraded to the weaker 1B. Callers that want a tighter bound (chat, voice) pass their own timeoutMs.
  const timeoutMs = options.timeoutMs ?? Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 35000);

  const effort = options.reasoningEffort ?? (options.directResponse !== false ? 'none' : undefined);
  const directive =
    options.directive === false
      ? ''
      : (options.directive ?? (effort === 'none' || options.directResponse !== false
          ? 'Respond directly with no thinking process. Do not output reasoning or thinking tokens. Respond directly in 1-2 sentences.'
          : ''));

  let messages: Array<{ role: string; content: string }>;
  if (Array.isArray(prompt)) {
    messages = [...prompt];
    if (directive && (options.directResponse !== false || typeof options.directive === 'string')) {
      const sysIdx = messages.findIndex((m) => m.role === 'system');
      if (sysIdx >= 0) {
        messages[sysIdx] = { ...messages[sysIdx], content: `${directive}\n${messages[sysIdx].content}` };
      } else {
        messages.unshift({ role: 'system', content: directive });
      }
    }
  } else {
    const sys = [
      options.directResponse !== false || typeof options.directive === 'string' ? directive : '',
      options.systemPrompt,
    ].filter(Boolean).join('\n');

    messages = [
      ...(sys ? [{ role: 'system', content: sys }] : []),
      { role: 'user', content: prompt },
    ];
  }

  const guard = guardedRequest(options, timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local' },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 300,
        // Gemma 4 and GLM / Colibri models: disable thinking process on direct/latency-sensitive calls,
        // or pass requested reasoning_effort ('low' | 'medium') on deeper analytical turns.
        ...(effort === 'none'
          ? {
              reasoning_effort: 'none',
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
            }
          : effort
            ? { reasoning_effort: effort }
            : {}),
        ...(options.onToken && { stream: true }),
      }),
      signal: guard.signal,
    });

    if (!res.ok) {
      throw new Error(`LM Studio returned HTTP ${res.status}: ${res.statusText}`);
    }

    let choice: { content?: string; reasoning_content?: string };
    if (guard.onToken && res.body) {
      const streamed = await readChatCompletionStream(res.body, guard.onToken, guard.signal, guard.onProgress);
      choice = { content: streamed.content, reasoning_content: streamed.reasoning };
    } else {
      const data: any = await res.json();
      const msg = data.choices?.[0]?.message ?? {};
      choice = { content: msg.content, reasoning_content: msg.reasoning_content ?? msg.reasoning };
    }
    // Handle both standard content and thinking content from reasoning models like Gemma and GLM
    let content = (choice.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!content && choice.reasoning_content) {
      const reasoning = String(choice.reasoning_content).trim();
      const lastParagraph = reasoning.split(/\n\s*\n/).filter(Boolean).pop() || reasoning;
      content = lastParagraph.replace(/^Thinking Process:.*$/im, '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim() || reasoning;
    }
    if (!content) {
      throw new Error('LM Studio returned empty response');
    }
    return content;
  } finally {
    guard.done();
  }
}

type Prompt = string | Array<{ role: string; content: string }>;

/** What the small model's answer is reported as. */
async function viaSecondary(prompt: Prompt, options: DispatchOptions, reason: NonNullable<DispatchResult['reason']>): Promise<DispatchResult> {
  const content = await callOllama(options.secondaryPrompt ?? prompt, options);
  return { content, model: process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL, provider: 'ollama', routedToSecondary: true, reason };
}

/**
 * A decision that took its slot from a cut-off background call starts with that model's cache gone; how long it then took is the price
 * of the cut-off, and the only place to read it. Said once the call is over, whether it answered or not.
 */
function noteColdStart(lease: SlmLease, engine: string, startedAt: number): void {
  if (!lease.afterCutOff) return;
  console.log(`[SlmLanes] decision on the ${engine} model took ${Date.now() - startedAt} ms after a background call was cut off for it (waited ${lease.waitedMs} ms for the slot)`);
}

/** Short error tag for SLM telemetry badges (`timeout`, `ctx-400`, `http-500`, `saturated`, `error`). */
export function classifySlmErrorCode(err: unknown): string {
  const name = (err as Error)?.name ?? '';
  const msg = String((err as Error)?.message ?? err ?? '');
  if (name === 'TimeoutError' || /timed? ?out|no first word/i.test(msg)) return 'timeout';
  if (/\b400\b/.test(msg)) return 'ctx-400';
  const http = /HTTP\s+(\d{3})/i.exec(msg);
  if (http) return `http-${http[1]}`;
  if (/saturated/i.test(msg)) return 'saturated';
  return 'error';
}

/** The small model's answer, or undefined when it gave none (a caller that stopped the request still gets the error). */
async function trySecondary(prompt: Prompt, options: DispatchOptions, reason: NonNullable<DispatchResult['reason']>, what: string, failure?: { value: unknown }): Promise<DispatchResult | undefined> {
  try {
    return await viaSecondary(prompt, options, reason);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if (failure) failure.value = err;
    getSlmScheduler().recordEngineOutcome('secondary', { errorCode: classifySlmErrorCode(err) });
    console.warn(`[SLM Dispatcher] ${what}:`, err);
    return undefined;
  }
}

/** The model was reachable but had written nothing when the first-word deadline passed (see `guardedRequest`). */
const isFirstWordStall = (err: unknown): boolean => (err as Error)?.name === 'TimeoutError' && /^No first word/.test((err as Error)?.message ?? '');

/**
 * A busy flag or routine was latched with no call actually in flight: check that LM Studio really is occupied. If it answers a
 * probe the flag is cleared; if not, the small model takes the request.
 */
async function answerWhileFlaggedBusy(prompt: Prompt, options: DispatchOptions, skipSecondary = false): Promise<DispatchResult | undefined> {
  if (activePrimaryCalls.size > 0 || !isPrimarySlmBusy()) return undefined;
  if (await probePrimarySlm(500)) {
    console.log('[SLM Dispatcher] Primary SLM answered probe in <500ms. Self-healing busy flag to false.');
    setPrimarySlmBusy(false);
    return undefined;
  }
  if (skipSecondary || !(await isSecondaryModelAvailable())) return undefined;
  console.log('[SLM Dispatcher] Primary SLM is genuinely busy/unresponsive (>500ms). Multiplexing to Secondary SLM (Ollama)...');
  return trySecondary(prompt, options, 'primary_busy', 'Secondary SLM also failed during busy bypass');
}

/**
 * Takes the primary's slot. Who gets it is decided by lane (see slm_lanes.ts): background work is cut off for a person, a person
 * who cannot have it soon is sent to the small model (returned as the answer), and agent turns queue.
 */
async function admitToPrimary(prompt: Prompt, options: DispatchOptions, skipSecondary = false): Promise<{ lease: SlmLease } | { answer: DispatchResult }> {
  const lane = laneOf(options);
  const scheduler = getSlmScheduler();
  const acquireOptions = { ...(options.signal && { signal: options.signal }), maxWaitMs: options.timeoutMs ?? Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 25000) };
  const stopped = () => options.signal?.reason ?? new Error('aborted');

  let admission = await scheduler.acquire('primary', lane, acquireOptions);
  if (!admission.ok && admission.reason === 'spill' && !skipSecondary) {
    const answer = await trySecondary(prompt, options, 'primary_busy', 'Secondary SLM failed during parallel busy bypass');
    if (answer) {
      scheduler.recordEngineOutcome('secondary', { fallbackFrom: 'primary', lane });
      return { answer };
    }
    // Nowhere else to go: wait for the primary like everyone else
    admission = await scheduler.acquire('primary', lane, { ...acquireOptions, queue: true });
  } else if (!admission.ok && admission.reason === 'spill') {
    admission = await scheduler.acquire('primary', lane, { ...acquireOptions, queue: true });
  }
  if (admission.ok) return { lease: admission.lease };
  if (admission.reason === 'aborted') throw stopped();
  throw new Error(`Primary SLM is saturated for the ${lane} lane (${admission.reason})`);
}

/**
 * Dispatches a prompt: the small model when tools or speed call for it, otherwise the primary under a lane lease
 * (see `admitToPrimary`), with the small model as the fallback if the primary fails.
 */
export async function dispatchPrompt(prompt: Prompt, options: DispatchOptions = {}): Promise<DispatchResult> {
  const lane = laneOf(options);
  const voicePrefersOllama = Boolean(options.voice && !voiceUsesPrimary());
  const secondaryPinnedForVoice = !options.voice && pinnedVoiceEngine() === 'secondary';
  const blockSecondarySpillover =
    !options.voice &&
    !options.requiresTools &&
    (secondaryPinnedForVoice || (lane === 'background' && Boolean(getActivitySource()) && !isChannelIdle()));
  let secondaryFailed = false;

  // 1. Tools are required, or the small model is preferred (e.g. fast voice full-duplex)
  if (
    (options.requiresTools || (options.preferSecondary && !blockSecondarySpillover) || voicePrefersOllama) &&
    (await isSecondaryModelAvailable())
  ) {
    const reason = options.requiresTools ? 'tools_required' : 'voice_preferred';
    const stall = { value: undefined as unknown };
    const answer = await trySecondary(prompt, options, reason, 'Fast Secondary (Ollama) failed, falling back to Primary', stall);
    if (answer) return answer;
    // A model that never said a word was reading a long prompt, and what it had read stays in its cache: asking again costs far less than
    // the first time, while the primary (slower on this machine) would start from nothing. So it gets one more try, with twice the patience
    // — unless Primary and Secondary share the same local Ollama host, where a 2x retry just keeps the shared GPU queue wedged.
    if (isFirstWordStall(stall.value) && !options.signal?.aborted && options.firstTokenTimeoutMs && !sharesLocalSlmOrigin()) {
      const again = await trySecondary(prompt, { ...options, firstTokenTimeoutMs: options.firstTokenTimeoutMs * 2 }, reason, 'Fast Secondary (Ollama) failed twice, falling back to Primary');
      if (again) return again;
    }
    secondaryFailed = true;
  }

  // 2. A latched busy flag with nothing in flight
  const skipSecondary = secondaryFailed || blockSecondarySpillover;
  const flagged = await answerWhileFlaggedBusy(prompt, options, skipSecondary);
  if (flagged) return flagged;

  // 3. The primary's slot
  const admitted = await admitToPrimary(prompt, options, skipSecondary);
  if ('answer' in admitted) return admitted.answer;
  const { lease } = admitted;
  const startedAt = Date.now();

  let content: string | undefined;
  let primaryError: unknown;
  try {
    // The lease's signal ends the call when a person needs the slot and this is background work.
    // When falling back to Primary after Secondary stalled, give Primary enough first-token headroom for prefill.
    const primaryFirstTokenMs =
      secondaryFailed && options.firstTokenTimeoutMs
        ? Math.min(options.timeoutMs ?? Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 35000), Math.max(options.firstTokenTimeoutMs, 15_000))
        : options.firstTokenTimeoutMs;
    const call: DispatchOptions = {
      ...options,
      ...(primaryFirstTokenMs !== undefined && { firstTokenTimeoutMs: primaryFirstTokenMs }),
      signal: options.signal ? AbortSignal.any([options.signal, lease.signal]) : lease.signal,
    };
    content = await withPrimarySlmBusy(() => callLmStudio(prompt, call));
  } catch (err) {
    primaryError = err;
  } finally {
    // Freed before any fallback: the small model's answer must not hold the primary
    noteColdStart(lease, 'primary', startedAt);
    lease.release();
  }
  if (content !== undefined) {
    if (secondaryFailed) {
      getSlmScheduler().recordEngineOutcome('primary', { fallbackFrom: 'secondary', lane: laneOf(options), latencyMs: Date.now() - startedAt });
    }
    return { content, model: process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL, provider: 'lmstudio', routedToSecondary: false, reason: 'direct' };
  }

  // Interrupted on purpose (by the caller, or cut off for a higher lane): not a failure of the primary model, and nothing to fall back for
  if (options.signal?.aborted || lease.signal.aborted) throw primaryError;
  getSlmScheduler().recordEngineOutcome('primary', { errorCode: classifySlmErrorCode(primaryError) });
  if (skipSecondary || !(await isSecondaryModelAvailable())) throw primaryError;
  console.warn(`[SLM Dispatcher] Primary SLM failed (${(primaryError as Error)?.message || primaryError}). Falling back to Secondary SLM (Ollama)...`);
  const fallbackStarted = Date.now();
  const fallbackRes = await viaSecondary(prompt, options, 'primary_fallback');
  getSlmScheduler().recordEngineOutcome('secondary', { fallbackFrom: 'primary', lane: laneOf(options), latencyMs: Date.now() - fallbackStarted });
  return fallbackRes;
}

let healthProbeLastAt = 0;
let healthProbeInFlight: Promise<void> | undefined;
const HEALTH_PROBE_TTL_MS = 10_000;

const modelMatches = (configured: string, candidate: string): boolean => {
  const a = configured.trim().toLowerCase();
  const b = candidate.trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a === `${b}:latest` || `${a}:latest` === b;
};

async function fetchOllamaLoadedModels(baseUrl: string, timeoutMs: number): Promise<Set<string> | undefined> {
  try {
    const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    const res = await fetch(`${root}/api/ps`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string; size_vram?: number }> };
    if (!Array.isArray(data.models)) return undefined;
    const loaded = new Set<string>();
    for (const m of data.models) {
      const id = String(m.name || m.model || '').trim().toLowerCase();
      if (id && (m.size_vram === undefined || m.size_vram > 0)) loaded.add(id);
    }
    return loaded;
  } catch {
    return undefined;
  }
}

async function probeEndpointReachable(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const clean = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${clean}/models`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return true;
  } catch {
    // Try Ollama /api/tags fallback below
  }
  try {
    const root = clean.replace(/\/v1$/i, '');
    const fallbackRes = await fetch(`${root}/api/tags`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return fallbackRes.ok;
  } catch {
    return false;
  }
}

/**
 * Probes Primary & Secondary endpoints (cached for 10 s) to separate Stopped (unreachable),
 * Ready/Warm (reachable / resident in VRAM), and Active (inflight > 0) in `/api/slm-lanes`.
 */
export async function refreshSlmTelemetryHealth(
  env: NodeJS.ProcessEnv = process.env,
  opts: { force?: boolean; timeoutMs?: number } = {}
): Promise<void> {
  const now = Date.now();
  if (!opts.force && now - healthProbeLastAt < HEALTH_PROBE_TTL_MS) return;
  if (healthProbeInFlight) return healthProbeInFlight;

  const timeoutMs = opts.timeoutMs ?? 600;
  const primaryModel = (env.PRIMARY_SLM_MODEL || env.LOCAL_LLM_MODEL || PRIMARY_SLM_MODEL || '').trim();
  const secondaryModel = (env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL || '').trim();
  const primaryBase = (env.PRIMARY_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
  const secondaryBase = (env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
  const isDisabled = (m: string) => !m || /^(off|false|0|none)$/i.test(m);

  healthProbeInFlight = (async () => {
    try {
      const uniqueRoots = new Map<string, Promise<{ reachable: boolean; loaded?: Set<string> }>>();
      const checkRoot = (base: string) => {
        const key = base.replace(/\/+$/, '').toLowerCase();
        let p = uniqueRoots.get(key);
        if (!p) {
          p = Promise.all([probeEndpointReachable(base, timeoutMs), fetchOllamaLoadedModels(base, timeoutMs)]).then(
            ([reachable, loaded]) => ({ reachable, loaded })
          );
          uniqueRoots.set(key, p);
        }
        return p;
      };

      const scheduler = getSlmScheduler();
      const [pRes, sRes] = await Promise.all([
        isDisabled(primaryModel) ? Promise.resolve(undefined) : checkRoot(primaryBase),
        isDisabled(secondaryModel) ? Promise.resolve(undefined) : checkRoot(secondaryBase),
      ]);

      const checkedAt = Date.now();
      if (pRes) {
        const loadedInVram = pRes.loaded !== undefined ? [...pRes.loaded].some((id) => modelMatches(primaryModel, id)) : undefined;
        scheduler.setEngineHealth('primary', { reachable: pRes.reachable, ...(loadedInVram !== undefined ? { loadedInVram } : {}), checkedAt });
      }
      if (sRes) {
        const loadedInVram = sRes.loaded !== undefined ? [...sRes.loaded].some((id) => modelMatches(secondaryModel, id)) : undefined;
        scheduler.setEngineHealth('secondary', { reachable: sRes.reachable, ...(loadedInVram !== undefined ? { loadedInVram } : {}), checkedAt });
      }
      healthProbeLastAt = checkedAt;
    } finally {
      healthProbeInFlight = undefined;
    }
  })();

  return healthProbeInFlight;
}

/**
 * Fast non-blocking HTTP probe to check if Secondary SLM (Ollama) is responsive.
 */
export async function probeSecondarySlm(timeoutMs = 600): Promise<boolean> {
  try {
    const baseUrl = (process.env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return true;
    const fallbackRes = await fetch(`${baseUrl.replace(/\/v1$/, '')}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return fallbackRes.ok;
  } catch {
    return false;
  }
}

/**
 * Queries SLM Dispatcher health across Primary and Secondary providers.
 */
export async function checkSlmHealth(): Promise<string> {
  const [primaryOk, secondaryOk] = await Promise.all([
    probePrimarySlm(600),
    probeSecondarySlm(600),
  ]);

  const primaryModel = process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL;
  const secondaryModel = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  const busy = isPrimarySlmBusy();

  const primaryStatus = primaryOk ? `🟢 Online (${primaryModel})` : `🔴 Offline / Busy`;
  const secondaryStatus = secondaryOk ? `🟢 Online (${secondaryModel})` : `🔴 Offline / Standby`;
  const dispatcherState = busy ? '🟡 Primary Busy (Redirecting to Secondary Ollama)' : '🟢 Idle / Vigilant';

  return [
    '🧠 *SLM Dispatcher Health Report*',
    '',
    `• *Primary (LM Studio)*: ${primaryStatus}`,
    `• *Secondary (Ollama)*: ${secondaryStatus}`,
    `• *Dispatcher Status*: ${dispatcherState}`,
    `• *Lanes*: ${getSlmScheduler().describe()}`,
  ].join('\n');
}

export interface ConversationTurn {
  role: string;
  content: string;
}

export interface SynthesizedTask {
  title: string;
  description: string;
  targetDirectory: string;
  assignee: string;
}

/**
 * Prompts active SLM (Primary LM Studio or Secondary Ollama fallback) with conversation history
 * to extract structured task attributes (title, description, targetDirectory, assignee).
 */
export async function synthesizeTaskFromHistory(
  history: ConversationTurn[],
  hint?: string
): Promise<SynthesizedTask> {
  const historyText = history.length > 0
    ? history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n')
    : hint || 'General engineering discussion';

  const systemPrompt = [
    'You are the coordinator of the Personal Assistant and task synthesis lead.',
    'Analyze the conversation history and extract a structured task for the Task Board.',
    '',
    'From the conversation history below, extract:',
    '1. Title: A concise, imperative task title (< 80 chars, e.g. "Refactor auth middleware to support PKCE" or "Research flight options to Berlin")',
    '2. Description: Background context, scope of changes or investigation, and clear acceptance criteria',
    '3. Target Directory: Relevant folder (e.g. "src", "notes", or specific subfolder) or "src"',
    '4. Assignee: Best suited agent from the assistant profile ("coordinator", "researcher", "communications", or "team", or specialized agents if technical)',
    '',
    'Respond ONLY with valid JSON in this exact structure:',
    '{',
    '  "title": string,',
    '  "description": string,',
    '  "targetDirectory": string,',
    '  "assignee": string',
    '}',
  ].join('\n');

  const slmModel = process.env.PRIMARY_SLM_MODEL || process.env.WORKER_SLM_MODEL;
  const secModel = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  const synthProvider = (process.env.SYNTHESIZE_SLM_PROVIDER || 'auto').trim().toLowerCase();
  const preferSecondary = synthProvider !== 'primary' && Boolean(secModel && !/^(off|false|0|none)$/i.test(secModel));
  const isMocked = (globalThis.fetch as any)?._isMockFunction === true || (globalThis.fetch as any)?.mock !== undefined;
  const shouldCallModel = (!process.env.VITEST || isMocked) && slmModel && !/^(off|false|0|none)$/i.test(slmModel);

  if (shouldCallModel) {
    try {
      const result = await dispatchPrompt(
        `Conversation History:\n${historyText}\n\nTask Extraction Directive:\nExtract the software engineering task as JSON.`,
        {
          lane: 'decision',
          preferSecondary,
          systemPrompt,
          directResponse: true,
          temperature: 0.2,
          maxTokens: 500,
          timeoutMs: process.env.VITEST ? 1500 : 8000,
        }
      );

      const jsonMatch = result.content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.title && parsed.description) {
          return {
            title: String(parsed.title).slice(0, 80).trim(),
            description: String(parsed.description).trim(),
            targetDirectory: String(parsed.targetDirectory || 'src').trim(),
            assignee: String(parsed.assignee || 'software-engineer').trim(),
          };
        }
      }
    } catch (err) {
      console.warn('[SLM Dispatcher] Task synthesis via model failed, falling back to deterministic heuristic synthesis:', err);
    }
  }

  // Fallback to deterministic heuristic synthesis
  return fallbackTaskSynthesis(history, hint);
}

function fallbackTaskSynthesis(
  history: Array<{ role: string; content: string }>,
  hint?: string
): SynthesizedTask {
  const substantive = history.filter(
    (m) => m.role === 'user' && !m.content.trim().startsWith('/') && !/\b(?:transform|convert|turn)\s+.*task\b/i.test(m.content)
  );
  const primaryMsg = substantive[substantive.length - 1]?.content || substantive[0]?.content || hint || 'Engineering task';

  const firstLine = primaryMsg.split('\n')[0].replace(/^(we need to|please|can you|let's)\s+/i, '').trim();
  const rawTitle = firstLine.length > 0 ? firstLine : 'Engineering task from conversation';
  const title = (rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1)).slice(0, 80);

  const backgroundSummary = history.map((m) => `• ${m.role === 'user' ? 'Collaborator' : 'Assistant'}: ${m.content}`).join('\n');

  const dirMatch = primaryMsg.match(/\b(src\/[a-zA-Z0-9_\-\/]+)\b/);
  const targetDirectory = dirMatch ? dirMatch[1] : 'src';

  let assignee = 'coordinator';
  if (/\b(deploy|docker|k8s|cloud|pipeline|ci|cd|infrastructure|infra)\b/i.test(primaryMsg)) {
    assignee = 'dev-ops';
  } else if (/\b(architect|architecture|design|pattern|ontology|domain)\b/i.test(primaryMsg)) {
    assignee = 'lead-architect';
  } else if (/\b(look\s*up|research|find|search|compare|market|pricing|options|sources)\b/i.test(primaryMsg)) {
    assignee = 'researcher';
  } else if (/\b(draft|email|write|mail|message|invite|invitation|calendar|schedule|meeting)\b/i.test(primaryMsg)) {
    assignee = 'communications';
  } else if (/\b(refactor|code|bug|fix|middleware|api|backend|frontend|ts|js|unit\s*test)\b/i.test(primaryMsg)) {
    assignee = 'software-engineer';
  }

  const description = [
    `### Background & Objectives`,
    primaryMsg,
    '',
    `### Discussion Context`,
    backgroundSummary || 'Synthesized directly from conversation turns.',
    '',
    `### Acceptance Criteria`,
    `1. Implement required modifications in ${targetDirectory}.`,
    `2. Validate with automated unit and integration tests.`,
    `3. Ensure pipeline passes without regressions.`,
  ].join('\n');

  return { title, description, targetDirectory, assignee };
}

export function resetSlmDispatcherForTesting(): void {
  isPrimaryBusy = false;
  primaryBusyExpiresAt = 0;
  activePrimaryCalls.clear();
  inFlightCallSeq = 0;
  secondaryModelsCache = undefined;
  healthProbeLastAt = 0;
  healthProbeInFlight = undefined;
  resetSlmScheduler();
}

export function getInFlightPrimaryCallsForTesting(): number {
  return activePrimaryCalls.size;
}
