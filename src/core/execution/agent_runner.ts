/**
 * Runs one ADK LlmAgent turn against the real configured model (Gemini, DeepSeek, Local, etc.)
 * with token watchdog, streaming supervision, and multi-tier frontier fallback.
 */
import { InMemoryRunner, isFinalResponse, StreamingMode, type LlmAgent } from '@google/adk';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { isQueuedForModel } from '../models/slm_lanes.js';
import {
  resolveFallbackRing,
  resolveProvider,
  resolveModel,
  modelForProvider,
  modelNameOf,
  getExplicitRoleProvider,
  GEMINI_MODEL,
  fallbackDisabled,
  DEFAULT_RETRY_AFTER_CAP_MS,
  isFailoverError,
  retryAfterMsOf,
  resolveFrontierProvider,
  DeepSeekLlm,
  AnthropicLlm,
  type FallbackModel,
  type Provider,
} from '../models/index.js';
import { getRunScope, runInScope } from '../runtime/run_scope.js';
import { recordToolOutcomeForLoopGuard } from '../runtime/run_guards.js';
import { RunCancelledError } from '../pipelines/engine.js';
import { EscalationRequestedError } from '../tools/escalation.js';
import { isOfflineLocalOnly } from '../preferences/store.js';
import type { AgentRunFn, AgentRunHooks, ToolOutcome } from './types.js';
import type { LocalStreamBudgets } from '../models/types.js';
export { type ToolOutcome, type AgentRunHooks, type AgentRunFn } from './types.js';

const DETAIL_CHARS = 160;
const FAILED_STATUS = /^(error|failed|failure|blocked|denied|rejected)/i;

/** Tools report failure as `{ status: 'ERROR' | 'FAILED', error }`; ADK may wrap a value as `{ result }`. */
export function judgeToolResponse(response: unknown): { ok: boolean; detail: string } {
  const body: any =
    response && typeof response === 'object' && Object.keys(response as object).length === 1 && 'result' in (response as any)
      ? (response as any).result
      : response;
  const flat = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, DETAIL_CHARS);

  if (body && typeof body === 'object') {
    const status = typeof body.status === 'string' ? body.status : '';
    if (body.error || FAILED_STATUS.test(status) || body.success === false) {
      return { ok: false, detail: flat(body.error ?? body.message ?? status) || 'failed' };
    }
    return { ok: true, detail: status ? flat(status) : 'ok' };
  }
  return { ok: true, detail: 'ok' };
}

const APP_NAME = 'pipeline-server';
const USER_ID = 'pipeline';
const MAX_ATTEMPTS = 3;
export const DEFAULT_TURN_TIMEOUT_MS = 180_000;
export const WRITER_TURN_TIMEOUT_MS = 600_000;

const positiveMs = (raw: string | undefined): number | undefined => {
  const n = Number(raw?.trim());
  return raw?.trim() && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

export function localStreamBudgets(env: NodeJS.ProcessEnv = process.env): LocalStreamBudgets {
  const stallMs = positiveMs(env.PRIMARY_SLM_STALL_MS) ?? 30_000;
  return {
    stallMs,
    firstTokenMs: Math.max(stallMs, positiveMs(env.PRIMARY_SLM_FIRST_TOKEN_MS) ?? 60_000),
    maxTurnMs: positiveMs(env.PRIMARY_SLM_MAX_TURN_MS) ?? 900_000,
  };
}

export const HARD_CEILING_FACTOR = 4;

export function turnTimeoutMs(
  agent: { name?: string; tools?: ReadonlyArray<{ name?: string } | unknown>; model?: unknown },
  env: NodeJS.ProcessEnv = process.env,
  provider?: Provider,
): number {
  if (agent.name && /planner/i.test(agent.name)) {
    return positiveMs(env.PIPELINE_PLANNER_TIMEOUT_MS) ?? 120_000;
  }
  const isLocal = provider ? provider === 'local' : providerOf((agent as any).model) === 'local' || (agent.name ? resolveProvider(agent.name) === 'local' : false);
  if (isLocal) {
    return positiveMs(env.PRIMARY_SLM_TIMEOUT_MS) ?? 20_000;
  }
  const writes = (agent.tools ?? []).some((t) => /write|claude_code/i.test(String((t as { name?: string })?.name ?? '')));
  return writes
    ? positiveMs(env.PIPELINE_WRITER_TIMEOUT_MS) ?? WRITER_TURN_TIMEOUT_MS
    : positiveMs(env.PIPELINE_AGENT_TIMEOUT_MS) ?? DEFAULT_TURN_TIMEOUT_MS;
}

export const DEFAULT_MAX_LLM_CALLS = 50;
export const WRITER_MAX_LLM_CALLS = 150;
export const LOCAL_WRITER_MAX_LLM_CALLS = 40;

export function maxLlmCalls(
  agent: { name?: string; model?: unknown; tools?: ReadonlyArray<{ name?: string } | unknown> },
  env: NodeJS.ProcessEnv = process.env
): number {
  const override = positiveMs(env.MAX_LLM_CALLS_PER_TURN);
  if (override) return override;
  const writes = (agent.tools ?? []).some((t) => /write|claude_code/i.test(String((t as { name?: string })?.name ?? '')));
  if (!writes) return DEFAULT_MAX_LLM_CALLS;
  const isLocal = providerOf(agent.model) === 'local' || (agent.name ? resolveProvider(agent.name) === 'local' : false);
  if (isLocal) {
    return positiveMs(env.LOCAL_WRITER_MAX_LLM_CALLS) ?? LOCAL_WRITER_MAX_LLM_CALLS;
  }
  return WRITER_MAX_LLM_CALLS;
}

export { LIMIT_ERROR } from '../models/ring.js';
const RETRYABLE = /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|fetch failed|ECONNRESET|ETIMEDOUT/i;

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new RunCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const textOf = (event: any): string =>
  (event?.content?.parts ?? [])
    .filter((p: any) => typeof p?.text === 'string' && !p.thought)
    .map((p: any) => p.text)
    .join('');

let inFlightTurns = 0;

async function runOnce(agent: LlmAgent, prompt: string, hooks?: AgentRunHooks, provider?: Provider): Promise<string> {
  if (/^(0|off|false|no)$/i.test(process.env.PIPELINE_LLM_LOG?.trim() ?? '')) return runTurn(agent, prompt, hooks, provider);

  const used = provider ?? providerOf((agent as any).model);
  const label = `${agent.name} -> ${used}/${modelNameOf(used)}`;
  const started = Date.now();
  inFlightTurns++;
  console.log(`[LLM] start ${label} inflight=${inFlightTurns}`);
  try {
    const answer = await runTurn(agent, prompt, hooks, provider);
    console.log(`[LLM] done  ${label} in ${Date.now() - started}ms inflight=${inFlightTurns - 1}`);
    return answer;
  } catch (err) {
    const reason = String(sanitizeLogValue(messageOf(err))).replace(/\s+/g, ' ').slice(0, DETAIL_CHARS);
    console.warn(`[LLM] FAILED ${label} after ${Date.now() - started}ms inflight=${inFlightTurns - 1}: ${reason}`);
    throw err;
  } finally {
    inFlightTurns--;
  }
}

function computeTurnBudget(agent: LlmAgent, provider: Provider | undefined): { streams: boolean; timeoutMs: number; ceilingMs: number; budgets: LocalStreamBudgets | undefined } {
  const streams = (provider ?? providerOf((agent as any).model)) === 'local';
  const budgets = streams ? localStreamBudgets() : undefined;
  const isLocal = streams || (provider === undefined && (agent.name ? resolveProvider(agent.name) === 'local' : false));
  const timeoutMs = budgets ? budgets.firstTokenMs : turnTimeoutMs(agent as any, process.env, provider);
  const effectiveCeiling = isLocal && !budgets ? 1 : HARD_CEILING_FACTOR;
  const ceilingMs = budgets ? budgets.maxTurnMs : timeoutMs * effectiveCeiling;
  return { streams, timeoutMs, ceilingMs, budgets };
}

function logToolActivity(
  e: any,
  agent: LlmAgent,
  startedAt: Map<string, number>,
  pendingArgs: Map<string, unknown>,
  hooks?: AgentRunHooks
): void {
  for (const part of e?.content?.parts ?? []) {
    if (part?.functionCall) {
      const fnName = part.functionCall.name;
      const key = part.functionCall.id ?? fnName;
      const rawArgs = JSON.stringify(part.functionCall.args ?? {});
      const shortArgs = rawArgs.length > 100 ? `${rawArgs.slice(0, 100)}...` : rawArgs;
      console.log(`[${agent.name}] Tool call: ${fnName}(${shortArgs})`);
      startedAt.set(key, Date.now());
      pendingArgs.set(key, part.functionCall.args ?? {});
      hooks?.onToolCall?.(fnName, shortArgs);
    }
    if (part?.functionResponse) {
      const fnName = part.functionResponse.name;
      const key = part.functionResponse.id ?? fnName;
      const started = startedAt.get(key);
      const args = pendingArgs.get(key);
      startedAt.delete(key);
      pendingArgs.delete(key);
      recordToolOutcomeForLoopGuard(fnName, args, part.functionResponse.response);
      hooks?.onToolResult?.(fnName, {
        ...judgeToolResponse(part.functionResponse.response),
        ms: started === undefined ? 0 : Date.now() - started,
      });
    }
  }
}

async function runTurn(agent: LlmAgent, prompt: string, hooks?: AgentRunHooks, provider?: Provider): Promise<string> {
  const runner = new InMemoryRunner({ agent, appName: APP_NAME });
  const session = await runner.sessionService.createSession({ appName: APP_NAME, userId: USER_ID });

  const abort = new AbortController();
  const stop = getRunScope()?.signal;
  const hookSignal = hooks?.signal;
  if (stop?.aborted || hookSignal?.aborted) throw new RunCancelledError();
  const turnStartedAt = Date.now();
  let abortReason: 'external_stop' | 'idle_timeout' | 'ceiling_timeout' | undefined;
  const onStop = () => {
    abortReason = 'external_stop';
    abort.abort();
  };
  stop?.addEventListener('abort', onStop, { once: true });
  hookSignal?.addEventListener('abort', onStop, { once: true });
  const { streams, timeoutMs, ceilingMs, budgets } = computeTurnBudget(agent, provider);
  const deadline = turnStartedAt + ceilingMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleMs = timeoutMs;
  const arm = (nextIdleMs = timeoutMs) => {
    idleMs = nextIdleMs;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Waiting for the model's turn (another call is using it) is not silence from the model: only the ceiling ends that
      if (isQueuedForModel(abort.signal) && Date.now() < deadline) return arm(nextIdleMs);
      abortReason = Date.now() >= deadline ? 'ceiling_timeout' : 'idle_timeout';
      console.warn(
        `[LLM] abort ${agent.name} reason=${abortReason} elapsedMs=${Date.now() - turnStartedAt} idleMs=${idleMs} ceilingMs=${ceilingMs}`
      );
      abort.abort();
    }, Math.max(0, Math.min(nextIdleMs, deadline - Date.now())));
  };
  arm();

  let finalText = '';
  let lastText = '';
  let error = '';
  const startedAt = new Map<string, number>();
  const pendingArgs = new Map<string, unknown>();
  const parentScope = getRunScope();
  const turnScope = { ...(parentScope ?? {}), signal: abort.signal };

  const timeoutMessage = (discarded = false) =>
    `${agent.name} returned no text (timed out: no progress for ${Math.round(idleMs / 1000)}s, or over the ${Math.round(ceilingMs / 1000)}s ceiling; reason=${abortReason ?? 'timeout'} elapsedMs=${Date.now() - turnStartedAt})${discarded ? ' (truncated partial output discarded)' : ''}`;

  try {
    await runInScope(turnScope, async () => {
      for await (const event of runner.runAsync({
        userId: USER_ID,
        sessionId: session.id,
        newMessage: { role: 'user', parts: [{ text: prompt }] },
        abortSignal: abort.signal,
        runConfig: { maxLlmCalls: maxLlmCalls(agent as any), ...(streams && { streamingMode: StreamingMode.SSE }) },
      })) {
        const e = event as any;
        arm(budgets && e.partial ? budgets.stallMs : undefined);
        if (e.errorMessage) error = `${e.errorCode ?? ''} ${e.errorMessage}`.trim();
        if (e.partial) continue;

        for (const part of e.content?.parts ?? []) {
          if (part.functionCall) {
            // Tool execution started: extend watchdog to allow long-running tool execution
            arm(Math.max(idleMs, 300_000));
          }
        }

        logToolActivity(e, agent, startedAt, pendingArgs, hooks);

        const text = textOf(e);
        if (text) lastText = text;
        if (text && isFinalResponse(e)) finalText += text;
      }
    });
  } catch (err) {
    if (stop?.aborted || hookSignal?.aborted) throw new RunCancelledError();
    if (abort.signal.aborted) {
      throw new Error(timeoutMessage(false));
    }
    throw err;
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', onStop);
    hookSignal?.removeEventListener('abort', onStop);
  }
  if (stop?.aborted || hookSignal?.aborted) throw new RunCancelledError();

  const answer = (finalText || lastText).trim();
  if (error) {
    throw new Error(
      `${agent.name} stream failed after ${Date.now() - turnStartedAt}ms: ${error}${answer ? ' (truncated partial output discarded)' : ''}`
    );
  }
  if (abort.signal.aborted) {
    throw new Error(timeoutMessage(Boolean(answer)));
  }
  if (!answer) {
    throw new Error(`${agent.name} returned no text`);
  }
  return answer;
}

interface RetryPolicy {
  hasFailoverTarget: boolean;
}

const retryAfterCapMs = (): number => positiveMs(process.env.PIPELINE_RETRY_AFTER_MAX_MS) ?? DEFAULT_RETRY_AFTER_CAP_MS;

async function runWithRetries(agent: LlmAgent, prompt: string, hooks?: AgentRunHooks, policy: RetryPolicy = { hasFailoverTarget: false }, provider?: Provider): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await runOnce(agent, prompt, hooks, provider);
    } catch (err) {
      if (err instanceof RunCancelledError || hooks?.signal?.aborted) throw err;
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      const isEscalation =
        err instanceof EscalationRequestedError ||
        (err instanceof Error &&
          (err.name === 'EscalationRequestedError' ||
            message.includes('Escalation to frontier model requested')));
      const isLocalTimeout =
        providerOf((agent as any).model) === 'local' &&
        (message.includes('timed out') ||
          message.includes('returned no text') ||
          message.includes('LOCAL_SLM_TIMEOUT'));
      if (isEscalation || isLocalTimeout || attempt === MAX_ATTEMPTS - 1 || !RETRYABLE.test(message)) break;
      const retrySignal =
        hooks?.signal && getRunScope()?.signal
          ? AbortSignal.any([hooks.signal, getRunScope()!.signal!])
          : hooks?.signal ?? getRunScope()?.signal;
      const waitMs = retryAfterMsOf(err);
      if (waitMs === undefined) {
        await abortableSleep(1000 * 2 ** attempt, retrySignal);
      } else if (policy.hasFailoverTarget || waitMs > retryAfterCapMs()) {
        break;
      } else {
        console.warn(`[Retry] ${(agent as any).name ?? 'agent'}: provider asked for ${Math.round(waitMs / 1000)}s; waiting before attempt ${attempt + 2}`);
        await abortableSleep(waitMs + 250, retrySignal);
      }
    }
  }
  throw lastError;
}

const providerOf = (model: unknown): Provider => {
  if (model instanceof DeepSeekLlm) return model.provider;
  if (model instanceof AnthropicLlm) return model.provider;
  if (model && typeof model === 'object' && 'provider' in (model as any)) {
    const p = String((model as any).provider).toLowerCase();
    const known: Provider[] = ['local', 'deepseek', 'gemini', 'anthropic', 'groq', 'openrouter', 'huggingface', 'cerebras', 'mistral', 'cloudflare'];
    if ((known as string[]).includes(p)) return p as Provider;
  }
  return 'gemini';
};

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function executeAgentTurnWithProvider(
  agent: LlmAgent,
  prompt: string,
  provider: Provider,
  hooks?: AgentRunHooks,
  policy?: RetryPolicy,
): Promise<string> {
  const effectiveProvider = isOfflineLocalOnly() ? 'local' : provider;
  const original = (agent as any).model;
  try {
    const library = (agent as any).library;
    (agent as any).model =
      effectiveProvider === 'gemini' && typeof library?.resolveFrontierModel === 'function'
        ? library.resolveFrontierModel(GEMINI_MODEL)
        : modelForProvider(effectiveProvider);
    return await runWithRetries(agent, prompt, hooks, policy, effectiveProvider);
  } finally {
    (agent as any).model = original;
  }
}

function failoverTargets(current: Provider): FallbackModel[] {
  if (isOfflineLocalOnly() || fallbackDisabled()) return [];
  const ring = resolveFallbackRing(current);
  if (ring.length || current !== 'local') return ring;
  const provider = resolveFrontierProvider();
  return [{ provider, modelName: modelNameOf(provider), model: modelForProvider(provider) }];
}

export const runLlmAgent: AgentRunFn = async (agent, prompt, hooks) => {
  const originalModel = (agent as any).model;
  const isAirGap = isOfflineLocalOnly();
  const scopeOverride = isAirGap ? 'local' : getRunScope()?.providerOverride;
  const envOverride = isAirGap ? 'local' : process.env.LLM_PROVIDER_OVERRIDE;
  const explicitRole = isAirGap ? undefined : getExplicitRoleProvider(agent.name);
  const overrideProvider = isAirGap ? 'local' : (scopeOverride || envOverride || explicitRole);

  if (isAirGap || (overrideProvider && overrideProvider !== providerOf((agent as any).model))) {
    (agent as any).model = resolveModel(agent.name);
  }

  const currentProvider = isAirGap ? 'local' : providerOf((agent as any).model);
  const targets = isAirGap ? [] : failoverTargets(currentProvider);

  try {
    return await runWithRetries(agent, prompt, hooks, { hasFailoverTarget: targets.length > 0 }, currentProvider);
  } catch (err: any) {
    if (err instanceof RunCancelledError) throw err;
    const msg = messageOf(err);
    const isEscalation =
      err instanceof EscalationRequestedError ||
      (err instanceof Error &&
        (err.name === 'EscalationRequestedError' ||
          msg.includes('Escalation to frontier model requested')));
    const isLocalStall =
      currentProvider === 'local' && (msg.includes('LOCAL_SLM_TIMEOUT') || msg.includes('timed out') || msg.includes('returned no text'));

    let failure: unknown = err;
    if (targets.length && (isEscalation || isLocalStall || isFailoverError(err))) {
      let from: string = currentProvider;
      let reason = isEscalation
        ? ((err as { reason?: string }).reason || 'Escalation to frontier model requested')
        : isLocalStall
          ? 'Local SLM timed out / stalled without generating tokens'
          : msg;

      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        console.warn(`[Fallback] ${from} failed on ${agent.name}. Re-routing turn to ${target.provider}... Reason: ${reason}`);
        hooks?.onFallback?.(from, `${target.provider} / ${target.modelName}`, String(sanitizeLogValue(reason)).slice(0, DETAIL_CHARS));
        try {
          return await executeAgentTurnWithProvider(agent, prompt, target.provider, hooks, { hasFailoverTarget: i < targets.length - 1 });
        } catch (fallbackErr) {
          if (fallbackErr instanceof RunCancelledError) throw fallbackErr;
          failure = fallbackErr;
          if (!isFailoverError(fallbackErr)) break;
          from = target.provider;
          reason = messageOf(fallbackErr);
        }
      }
    }
    throw new Error(`${agent.name} failed: ${sanitizeLogValue(messageOf(failure))}`);
  } finally {
    (agent as any).model = originalModel;
  }
};
