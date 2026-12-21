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
import { currentTraceId, runTraceCollector } from '../telemetry/trace_store.js';
import { chooseExecutionRoute, recordAdaptiveRouteDecision } from '../telemetry/adaptive_orchestrator.js';
import { promptFingerprint } from './chat_prompt.js';
import { getActivitySource, getVramSnapshot, isChannelIdle, pinnedVoiceEngine } from '../models/vram_policy.js';
import {
  DEFAULT_BUSY_TTL_MS,
  MAX_IN_FLIGHT_CALL_DURATION_MS,
  getActivePrimaryCallCount,
  hasPrimarySlmBusyLease,
  resetPrimarySlmBusyForTesting,
  setPrimarySlmBusy,
  withPrimarySlmBusy,
} from '../models/slm_busy.js';
import {
  formatSlmHealthReport,
  probePrimarySlm,
  probeSecondarySlm,
  refreshSlmTelemetryHealth,
  resetSlmHealthProbeForTesting,
} from './slm_health.js';
import {
  synthesizeTaskWithDispatcher,
  type ConversationTurn,
  type SynthesizedTask,
} from './slm_task_synthesis.js';

export { DEFAULT_BUSY_TTL_MS, MAX_IN_FLIGHT_CALL_DURATION_MS, setPrimarySlmBusy, withPrimarySlmBusy };
export { probePrimarySlm, probeSecondarySlm, refreshSlmTelemetryHealth };
export type { ConversationTurn, SynthesizedTask };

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
  if (hasPrimarySlmBusyLease()) return true;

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
  const activeTrace = currentTraceId();
  if (activeTrace) {
    runTraceCollector.recordSpan(activeTrace, {
      name: `lane:secondary:${lane}`,
      kind: 'queue',
      startMs: startedAt - lease.waitedMs,
      endMs: startedAt,
      durationMs: Math.max(0, lease.waitedMs),
      queueWaitMs: Math.max(0, lease.waitedMs),
      computeMs: 0,
      status: 'completed',
      attributes: { engine: 'secondary', lane, queueWaitMs: Math.max(0, lease.waitedMs), afterCutOff: lease.afterCutOff },
    });
  }
  let ttftMs: number | undefined;
  const origOnToken = options.onToken;
  const wrappedOnToken = origOnToken
    ? (delta: string) => {
        if (ttftMs === undefined) ttftMs = Math.max(0, Date.now() - startedAt);
        origOnToken(delta);
      }
    : undefined;
  // A background call is cut off when a person needs the slot
  const call: DispatchOptions = {
    ...options,
    ...(wrappedOnToken && { onToken: wrappedOnToken }),
    signal: options.signal ? AbortSignal.any([options.signal, lease.signal]) : lease.signal,
  };

  let actualModel = secondaryCandidates()[0] ?? (process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL);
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
        if (answer) {
          actualModel = model;
          return answer;
        }
      } catch (err) {
        lastError = err;
        // Stopped on purpose, or out of time (or never started): the other names would be too
        if (cannotRetry(err, call.signal)) break;
      }
    }

    throw lastError || new Error(`Failed to get response from Secondary SLM (Ollama) at ${baseUrl}`);
  } finally {
    const finishedAt = Date.now();
    if (activeTrace) {
      const totalMs = Math.max(0, finishedAt - startedAt);
      const computeMs = ttftMs ?? totalMs;
      const generationMs = ttftMs !== undefined ? Math.max(0, totalMs - ttftMs) : undefined;
      const fingerprint = promptFingerprint(messages);
      const vram = getVramSnapshot();
      runTraceCollector.recordSpan(activeTrace, {
        name: 'slm:secondary:ttft',
        kind: 'agent',
        startMs: startedAt,
        endMs: startedAt + totalMs,
        durationMs: totalMs,
        queueWaitMs: Math.max(0, lease.waitedMs),
        computeMs,
        status: 'completed',
        attributes: {
          engine: 'secondary',
          model: actualModel,
          lane,
          queueWaitMs: Math.max(0, lease.waitedMs),
          promptFingerprint: fingerprint,
          totalMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(generationMs !== undefined ? { generationMs } : {}),
          ...(vram.sampledAt > 0 ? { vramMb: Math.round(vram.totalVramMb), vramPressure: vram.pressure } : {}),
        },
      });
    }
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

function buildLmStudioMessages(
  prompt: Prompt,
  options: DispatchOptions,
  directive: string
): Array<{ role: string; content: string }> {
  const applyDirective = options.directResponse !== false || typeof options.directive === 'string';
  if (Array.isArray(prompt)) {
    const messages = [...prompt];
    if (directive && applyDirective) {
      const sysIdx = messages.findIndex((m) => m.role === 'system');
      if (sysIdx >= 0) {
        messages[sysIdx] = { ...messages[sysIdx], content: `${directive}\n${messages[sysIdx].content}` };
      } else {
        messages.unshift({ role: 'system', content: directive });
      }
    }
    return messages;
  }
  const sys = [applyDirective ? directive : '', options.systemPrompt].filter(Boolean).join('\n');
  return [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: prompt }];
}

function buildLmStudioEffortFields(effort: DispatchOptions['reasoningEffort']): Record<string, unknown> {
  if (effort === 'none') {
    return {
      reasoning_effort: 'none',
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  return effort ? { reasoning_effort: effort } : {};
}

function extractLmStudioContent(choice: { content?: string; reasoning_content?: string }): string {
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
}

/** Calls Primary SLM (LM Studio) with thinking token handling and direct-response directives */
export async function callLmStudio(
  prompt: string | Array<{ role: string; content: string }>,
  options: DispatchOptions = {}
): Promise<string> {
  const baseUrl = (process.env.PRIMARY_SLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
  const model = process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL;
  const timeoutMs = options.timeoutMs ?? Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 35000);
  const effort = options.reasoningEffort ?? (options.directResponse !== false ? 'none' : undefined);
  const directive =
    options.directive === false
      ? ''
      : (options.directive ?? (effort === 'none' || options.directResponse !== false
          ? 'Respond directly with no thinking process. Do not output reasoning or thinking tokens. Respond directly in 1-2 sentences.'
          : ''));
  const messages = buildLmStudioMessages(prompt, options, directive);

  const startedAt = Date.now();
  const activeTrace = currentTraceId();
  let ttftMs: number | undefined;
  const origOnToken = options.onToken;
  const wrappedOptions: DispatchOptions = origOnToken
    ? {
        ...options,
        onToken: (delta: string) => {
          if (ttftMs === undefined) ttftMs = Math.max(0, Date.now() - startedAt);
          origOnToken(delta);
        },
      }
    : options;

  const guard = guardedRequest(wrappedOptions, timeoutMs);
  let spanStatus: 'completed' | 'failed' = 'failed';
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local' },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 300,
        ...buildLmStudioEffortFields(effort),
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
    spanStatus = 'completed';
    return extractLmStudioContent(choice);
  } finally {
    const finishedAt = Date.now();
    if (activeTrace) {
      const totalMs = Math.max(0, finishedAt - startedAt);
      const computeMs = ttftMs ?? totalMs;
      const generationMs = ttftMs !== undefined ? Math.max(0, totalMs - ttftMs) : undefined;
      const fingerprint = promptFingerprint(messages);
      const vram = getVramSnapshot();
      runTraceCollector.recordSpan(activeTrace, {
        name: 'slm:primary:ttft',
        kind: 'agent',
        startMs: startedAt,
        endMs: startedAt + totalMs,
        durationMs: totalMs,
        computeMs,
        status: spanStatus,
        attributes: {
          engine: 'primary',
          model,
          lane: currentLane() ?? 'agent',
          promptFingerprint: fingerprint,
          totalMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(generationMs !== undefined ? { generationMs } : {}),
          ...(vram.sampledAt > 0 ? { vramMb: Math.round(vram.totalVramMb), vramPressure: vram.pressure } : {}),
        },
      });
    }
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
  if (getActivePrimaryCallCount() > 0 || !isPrimarySlmBusy()) return undefined;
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
  if (admission.ok) {
    const activeTrace = currentTraceId();
    if (activeTrace) {
      const now = Date.now();
      runTraceCollector.recordSpan(activeTrace, {
        name: `lane:primary:${lane}`,
        kind: 'queue',
        startMs: now - admission.lease.waitedMs,
        endMs: now,
        durationMs: Math.max(0, admission.lease.waitedMs),
        queueWaitMs: Math.max(0, admission.lease.waitedMs),
        computeMs: 0,
        status: 'completed',
        attributes: { engine: 'primary', lane, queueWaitMs: Math.max(0, admission.lease.waitedMs), afterCutOff: admission.lease.afterCutOff },
      });
    }
    return { lease: admission.lease };
  }
  if (admission.reason === 'aborted') throw stopped();
  throw new Error(`Primary SLM is saturated for the ${lane} lane (${admission.reason})`);
}

async function tryPreferredSecondary(
  prompt: Prompt,
  options: DispatchOptions,
  blockSecondarySpillover: boolean
): Promise<{ answer?: DispatchResult; failed: boolean }> {
  const voicePrefersOllama = Boolean(options.voice && !voiceUsesPrimary());
  const wantsSecondary = options.requiresTools || (options.preferSecondary && !blockSecondarySpillover) || voicePrefersOllama;
  if (!wantsSecondary || !(await isSecondaryModelAvailable())) {
    return { failed: false };
  }
  const reason = options.requiresTools ? 'tools_required' : 'voice_preferred';
  const stall = { value: undefined as unknown };
  const answer = await trySecondary(prompt, options, reason, 'Fast Secondary (Ollama) failed, falling back to Primary', stall);
  if (answer) return { answer, failed: false };
  if (isFirstWordStall(stall.value) && !options.signal?.aborted && options.firstTokenTimeoutMs && !sharesLocalSlmOrigin()) {
    const again = await trySecondary(prompt, { ...options, firstTokenTimeoutMs: options.firstTokenTimeoutMs * 2 }, reason, 'Fast Secondary (Ollama) failed twice, falling back to Primary');
    if (again) return { answer: again, failed: false };
  }
  return { failed: true };
}

function primaryCallOptions(options: DispatchOptions, lease: SlmLease, secondaryFailed: boolean): DispatchOptions {
  const primaryFirstTokenMs =
    secondaryFailed && options.firstTokenTimeoutMs
      ? Math.min(options.timeoutMs ?? Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 35000), Math.max(options.firstTokenTimeoutMs, 15_000))
      : options.firstTokenTimeoutMs;
  return {
    ...options,
    ...(primaryFirstTokenMs !== undefined && { firstTokenTimeoutMs: primaryFirstTokenMs }),
    signal: options.signal ? AbortSignal.any([options.signal, lease.signal]) : lease.signal,
  };
}

/**
 * Dispatches a prompt: the small model when tools or speed call for it, otherwise the primary under a lane lease
 * (see `admitToPrimary`), with the small model as the fallback if the primary fails.
 */
export async function dispatchPrompt(prompt: Prompt, options: DispatchOptions = {}): Promise<DispatchResult> {
  const lane = laneOf(options);
  const taskComplexity = lane === 'decision' ? 'simple' : options.requiresTools ? 'complex' : 'moderate';
  const requiresVoice = Boolean(options.voice);
  const activeTrace = currentTraceId();
  let shadowRoute: ReturnType<typeof chooseExecutionRoute> | undefined;
  if (activeTrace) {
    try {
      shadowRoute = chooseExecutionRoute({
        taskComplexity,
        requiresVoice,
        vram: getVramSnapshot(),
        slmLanes: Object.values(getSlmScheduler().modelTelemetry().models),
      });
    } catch {
      // Shadow telemetry must never affect dispatch
    }
  }
  const recordShadow = (result: DispatchResult): DispatchResult => {
    if (activeTrace && shadowRoute) {
      try {
        recordAdaptiveRouteDecision(activeTrace, shadowRoute, {
          shadow: true,
          taskComplexity,
          requiresVoice,
          actualEngine: result.routedToSecondary ? 'secondary' : 'primary',
          actualLane: lane,
        });
      } catch {
        // Shadow telemetry must never affect dispatch
      }
    }
    return result;
  };
  const secondaryPinnedForVoice = !options.voice && pinnedVoiceEngine() === 'secondary';
  const blockSecondarySpillover =
    !options.voice &&
    !options.requiresTools &&
    (secondaryPinnedForVoice || (lane === 'background' && Boolean(getActivitySource()) && !isChannelIdle()));

  // 1. Tools are required, or the small model is preferred (e.g. fast voice full-duplex)
  const preferred = await tryPreferredSecondary(prompt, options, blockSecondarySpillover);
  if (preferred.answer) return recordShadow(preferred.answer);
  const secondaryFailed = preferred.failed;

  // 2. A latched busy flag with nothing in flight
  const skipSecondary = secondaryFailed || blockSecondarySpillover;
  const flagged = await answerWhileFlaggedBusy(prompt, options, skipSecondary);
  if (flagged) return recordShadow(flagged);

  // 3. The primary's slot
  const admitted = await admitToPrimary(prompt, options, skipSecondary);
  if ('answer' in admitted) return recordShadow(admitted.answer);
  const { lease } = admitted;
  const startedAt = Date.now();

  let content: string | undefined;
  let primaryError: unknown;
  try {
    content = await withPrimarySlmBusy(() => callLmStudio(prompt, primaryCallOptions(options, lease, secondaryFailed)));
  } catch (err) {
    primaryError = err;
  } finally {
    noteColdStart(lease, 'primary', startedAt);
    lease.release();
  }
  if (content !== undefined) {
    if (secondaryFailed) {
      getSlmScheduler().recordEngineOutcome('primary', { fallbackFrom: 'secondary', lane, latencyMs: Date.now() - startedAt });
    }
    return recordShadow({ content, model: process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL, provider: 'lmstudio', routedToSecondary: false, reason: 'direct' });
  }

  if (options.signal?.aborted || lease.signal.aborted) throw primaryError;
  getSlmScheduler().recordEngineOutcome('primary', { errorCode: classifySlmErrorCode(primaryError) });
  if (skipSecondary || !(await isSecondaryModelAvailable())) throw primaryError;
  console.warn(`[SLM Dispatcher] Primary SLM failed (${(primaryError as Error)?.message || primaryError}). Falling back to Secondary SLM (Ollama)...`);
  const fallbackStarted = Date.now();
  const fallbackRes = await viaSecondary(prompt, options, 'primary_fallback');
  getSlmScheduler().recordEngineOutcome('secondary', { fallbackFrom: 'primary', lane, latencyMs: Date.now() - fallbackStarted });
  return recordShadow(fallbackRes);
}

export async function checkSlmHealth(): Promise<string> {
  return formatSlmHealthReport(isPrimarySlmBusy);
}

export async function synthesizeTaskFromHistory(
  history: ConversationTurn[],
  hint?: string
): Promise<SynthesizedTask> {
  return synthesizeTaskWithDispatcher(dispatchPrompt, history, hint);
}

export function resetSlmDispatcherForTesting(): void {
  resetPrimarySlmBusyForTesting();
  secondaryModelsCache = undefined;
  resetSlmHealthProbeForTesting();
  resetSlmScheduler();
}

export function getInFlightPrimaryCallsForTesting(): number {
  return getActivePrimaryCallCount();
}
