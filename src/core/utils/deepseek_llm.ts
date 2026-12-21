/**
 * Generic OpenAI-compatible chat/completions adapter for ADK (tool calling included). Drives DeepSeek, any local
 * OpenAI-compatible server (LM Studio, llama.cpp, Ollama) as `provider: 'local'`, and the rest of the frontier ring
 * (Groq, OpenRouter, Hugging Face, Cerebras, Mistral, Cloudflare Workers AI) — they all speak the same wire format.
 */
import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk';
import { computePrefixHash, splitHandoffSystemPrompt } from '../app/handoffs.js';
import { parseLooseJson } from './loose_json.js';
import { StreamingToolCallAccumulator } from './streaming_json_parser.js';
import { repairToolCallArgs, type ToolJsonSchema } from './tool_call_repair.js';
import { ProviderHttpError, parseRetryAfterHeader } from '../config/model_ring.js';
import { SlmRefusedError, currentLane, engineForBaseUrl, getSlmScheduler, markQueuedForModel } from '../models/slm_lanes.js';
import { getRunScope } from '../runtime/run_scope.js';
import { runTraceCollector } from '../telemetry/trace_store.js';

export type OpenAiCompatProvider = 'deepseek' | 'local' | 'groq' | 'openrouter' | 'huggingface' | 'cerebras' | 'mistral' | 'cloudflare';

/** Display name for log/error lines; falls back to the raw provider id for one not listed here. */
const PROVIDER_LABELS: Partial<Record<OpenAiCompatProvider, string>> = {
  deepseek: 'DeepSeek',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  huggingface: 'Hugging Face',
  cerebras: 'Cerebras',
  mistral: 'Mistral',
  cloudflare: 'Cloudflare Workers AI',
};

const labelFor = (provider: OpenAiCompatProvider): string => PROVIDER_LABELS[provider] ?? provider;

/** The explicit key, DeepSeek's legacy env fallback (predates callers passing it explicitly), or 'local' for the keyless local backend. */
const resolveApiKey = (provider: OpenAiCompatProvider, apiKey?: string): string | undefined => {
  if (apiKey) return apiKey;
  if (provider === 'local') return 'local';
  if (provider === 'deepseek') return process.env.DEEPSEEK_API_KEY;
  return undefined;
};

export interface DeepSeekOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Which backend this is; `local` needs no API key and sends no `response_format` (LM Studio rejects `json_object`). */
  provider?: OpenAiCompatProvider;
}

const lowerTypes = (s: any): any => {
  if (Array.isArray(s)) return s.map(lowerTypes);
  if (s && typeof s === 'object') {
    return Object.fromEntries(
      Object.entries(s).map(([k, v]) => [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : lowerTypes(v)]),
    );
  }
  return s;
};

export function toOpenAiMessages(req: LlmRequest): any[] {
  const msgs: any[] = [];
  const sys = (req.config as any)?.systemInstruction;
  const sysText =
    typeof sys === 'string' ? sys : (sys?.parts ?? []).map((p: any) => p.text ?? '').join('\n');
  if (sysText) {
    const { staticPrefix, dynamicSuffix, hasSplit } = splitHandoffSystemPrompt(sysText);
    if (hasSplit && dynamicSuffix) {
      // Keep the immutable static prefix strictly at index 0 for OpenAI/DeepSeek/Ollama KV prefix caching
      msgs.push({ role: 'system', content: staticPrefix });
      msgs.push({ role: 'system', content: dynamicSuffix });
    } else {
      msgs.push({ role: 'system', content: sysText });
    }
  }
  let n = 0;
  for (const c of req.contents ?? []) {
    const parts: any[] = c.parts ?? [];
    const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    const calls = parts.filter((p) => p.functionCall);
    const responses = parts.filter((p) => p.functionResponse);
    if (c.role === 'model') {
      msgs.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length && {
          tool_calls: calls.map((p) => ({
            id: p.functionCall.id ?? `call_${p.functionCall.name}_${n++}`,
            type: 'function',
            function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
          })),
        }),
      });
    } else {
      for (const p of responses) {
        msgs.push({
          role: 'tool',
          tool_call_id: p.functionResponse.id ?? `call_${p.functionResponse.name}_${n - 1}`,
          content: JSON.stringify(p.functionResponse.response ?? {}),
        });
      }
      if (text) msgs.push({ role: 'user', content: text });
    }
  }
  return msgs;
}

export function toOpenAiTools(req: LlmRequest): any[] | undefined {
  const decls = ((req.config as any)?.tools ?? []).flatMap((t: any) => t.functionDeclarations ?? []);
  if (!decls.length) return undefined;
  return decls.map((d: any) => ({
    type: 'function',
    function: {
      name: d.name,
      description: d.description ?? '',
      parameters: d.parametersJsonSchema ?? lowerTypes(d.parameters) ?? { type: 'object', properties: {} },
    },
  }));
}

export function isContextLengthError(errText: string): boolean {
  return /exceed_context_size_error|exceeds the available context size|longer than the context length|context length.*available|context_length_exceeded|maximum context length|prompt is too long|n_ctx|n_prompt_tokens/i.test(
    errText,
  );
}

function totalMessageChars(messages: any[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') total += m.content.length;
    if (m.tool_calls) total += JSON.stringify(m.tool_calls).length;
  }
  return total;
}

const TRUNCATION_SUFFIX = '\n[...truncated...]';

export function pruneMessagesForContext(messages: any[], targetMaxChars: number): any[] {
  let totalChars = totalMessageChars(messages);
  if (totalChars <= targetMaxChars) return messages;

  const result = messages.map((m) => ({ ...m }));
  // 1. Truncate oversized individual non-system messages (> 6000 chars); preserve messages[0] (system)
  //    so SWA / prefix KV-caches stay intact unless emergency stage-3 clamping is required.
  for (let i = 0; i < result.length; i++) {
    const m = result[i];
    if (typeof m.content === 'string' && m.content.length > 6000) {
      const isSystem = m.role === 'system';
      if (isSystem && i === 0) continue;
      const isLast = i === result.length - 1;
      if (isSystem) {
        const head = m.content.slice(0, 4000);
        const tail = m.content.slice(-2000);
        m.content = `${head}\n\n[...system instruction clipped for local model context budget...]\n\n${tail}`;
      } else if (isLast) {
        const head = m.content.slice(0, 5000);
        const tail = m.content.slice(-3000);
        m.content = `${head}\n\n[...prompt content clipped for local model context budget...]\n\n${tail}`;
      } else {
        const head = m.content.slice(0, 1500);
        m.content = `${head}\n[...message clipped for context...]`;
      }
    }
  }

  // Recalculate
  totalChars = totalMessageChars(result);
  if (totalChars <= targetMaxChars) return result;

  // 2. Drop older intermediate turns (keep system at index 0 and last 2 messages),
  // removing any orphaned `tool` responses whose preceding assistant `tool_calls` turn was dropped.
  while (result.length > 3 && totalChars > targetMaxChars) {
    result.splice(1, 1);
    while (result.length > 2 && result[1]?.role === 'tool') {
      result.splice(1, 1);
    }
    totalChars = totalMessageChars(result);
  }
  while (result.length > 2 && result[1]?.role === 'tool') {
    result.splice(1, 1);
  }

  // 3. Final emergency clamp on any remaining large message (and oversized tool_calls) if still over budget
  if (totalChars > targetMaxChars) {
    const budgetPerMsg = Math.floor(targetMaxChars / Math.max(1, result.length));
    const maxBodyChars = Math.max(40, budgetPerMsg - 20);
    for (const m of result) {
      if (typeof m.content === 'string' && m.content.length > maxBodyChars) {
        m.content = m.content.slice(0, maxBodyChars) + TRUNCATION_SUFFIX;
      }
      if (Array.isArray(m.tool_calls)) {
        m.tool_calls = m.tool_calls.map((tc: any) =>
          tc?.function && typeof tc.function.arguments === 'string' && tc.function.arguments.length > maxBodyChars
            ? { ...tc, function: { ...tc.function, arguments: `${tc.function.arguments.slice(0, Math.max(24, maxBodyChars - 24))}...` } }
            : tc
        );
      }
    }
  }

  return result;
}

/** One finished chat message (and its token usage) as the single response ADK expects. */
function completion(msg: any, usage?: any, toolSchemas?: Map<string, ToolJsonSchema>): LlmResponse {
  let text = msg.content ?? '';
  const reasoningText = msg.reasoning_content || msg.reasoning;
  if (!text && reasoningText) {
    text = String(reasoningText).trim();
  }
  const parts: any[] = [];
  if (text) parts.push({ text });
  const repairFailures: Array<{ tool: string; errors: string[] }> = [];
  for (const tc of msg.tool_calls ?? []) {
    const name = tc.function?.name ?? '';
    const schema = toolSchemas?.get(name);
    const result = repairToolCallArgs(tc.function?.arguments || '{}', schema);
    if (result.repaired && result.ok) {
      console.log(`[ToolRepair] deterministically repaired arguments for ${name}`);
    }
    if (!result.ok) {
      repairFailures.push({ tool: name, errors: result.errors });
    }
    parts.push({ functionCall: { id: tc.id, name, args: result.args } });
  }
  const cacheReadTokens = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0);
  return {
    content: { role: 'model', parts },
    ...((cacheReadTokens > 0 || repairFailures.length > 0) && {
      customMetadata: {
        ...(cacheReadTokens > 0 && { cacheReadInputTokens: cacheReadTokens }),
        ...(repairFailures.length > 0 && { toolRepairFailures: repairFailures }),
      },
    }),
    usageMetadata: usage && {
      promptTokenCount: usage.prompt_tokens,
      candidatesTokenCount: usage.completion_tokens,
      totalTokenCount: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
    },
  } as LlmResponse;
}

/** The JSON payloads of a server-sent-events body (`data: {...}` lines), until `[DONE]` or the end of the body. */
export async function* sseJson(body: ReadableStream<Uint8Array>, abortSignal?: AbortSignal): AsyncGenerator<any, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (abortSignal?.aborted) {
    onAbort();
    throw abortSignal.reason ?? new Error('aborted');
  }
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  const payload = (line: string): any | typeof DONE | undefined => {
    if (!line.startsWith('data:')) return undefined;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return DONE;
    try {
      return data ? JSON.parse(data) : undefined;
    } catch {
      return undefined; // a keep-alive or a line cut short: the next one carries on
    }
  };
  try {
    for (;;) {
      if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const found = payload(buffer.slice(0, newline).replace(/\r$/, ''));
        buffer = buffer.slice(newline + 1);
        if (found === DONE) return;
        if (found !== undefined) yield found;
      }
    }
    const last = payload(buffer.trim());
    if (last !== undefined && last !== DONE) yield last;
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
    // Closing early (an abort, [DONE]) frees the server's slot instead of leaving it generating into nothing
    await reader.cancel().catch(() => {});
  }
}
const DONE = Symbol('sse-done');

/** How often a streamed turn reports progress to the runner, at most. A token at a time would only add noise. */
const PARTIAL_EVERY_MS = 200;

/**
 * Reads a streamed chat completion. Yields partial responses as tokens arrive (the runner counts each as a sign of life), then
 * one final response with the whole message, as when the server does not stream.
 */
export async function* readChatStream(
  body: ReadableStream<Uint8Array>,
  now: () => number = Date.now,
  abortSignal?: AbortSignal,
  toolSchemas?: Map<string, ToolJsonSchema>
): AsyncGenerator<LlmResponse, void> {
  let content = '';
  let reasoning = '';
  let usage: any;
  const toolCalls = new StreamingToolCallAccumulator();
  let pending = '';
  let lastPartialAt = 0;
  for await (const chunk of sseJson(body, abortSignal)) {
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.content) {
      content += delta.content;
      pending += delta.content;
    }
    const rDelta = delta.reasoning_content || delta.reasoning;
    if (rDelta) reasoning += rDelta;
    toolCalls.pushDeltas(delta.tool_calls);
    const at = now();
    if (at - lastPartialAt >= PARTIAL_EVERY_MS) {
      lastPartialAt = at;
      // Thinking and tool-call tokens are progress too, but are no part of the answer: an empty thought part carries the beat
      const parts = pending ? [{ text: pending }] : [{ text: '', thought: true }];
      pending = '';
      yield { content: { role: 'model', parts }, partial: true } as LlmResponse;
    }
  }
  yield completion(
    {
      content,
      reasoning_content: reasoning,
      tool_calls: toolCalls.finalize().map((c) => ({ id: c.id, function: c.function })),
    },
    usage,
    toolSchemas,
  );
}

function stripParamDescriptions(schema: any): any {
  if (Array.isArray(schema)) return schema.map(stripParamDescriptions);
  if (schema && typeof schema === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === 'description' && typeof v === 'string' && v.length > 60) {
        out[k] = v.slice(0, 60);
      } else {
        out[k] = stripParamDescriptions(v);
      }
    }
    return out;
  }
  return schema;
}

function compactToolsForRetry(tools: any[] | undefined, aggressive = false): any[] | undefined {
  if (!tools || tools.length === 0) return tools;
  return tools.map((t) => ({
    ...t,
    function: t.function
      ? {
          ...t.function,
          description: String(t.function.description ?? '').slice(0, aggressive ? 60 : 120),
          ...(aggressive && t.function.parameters ? { parameters: stripParamDescriptions(t.function.parameters) } : {}),
        }
      : t.function,
  }));
}

async function remediateLocalContextOverflow(opts: {
  baseUrl: string;
  key: string;
  initialMessages: any[];
  initialErrText: string;
  toolsChars: number;
  maxOutputTokens?: number;
  makeBody: (msgs: any[], retry?: boolean, aggressive?: boolean, dropTools?: boolean) => any;
  abortSignal?: AbortSignal;
}): Promise<Response> {
  const candidateWindows = [16384, 8192, 4096, 2048];
  let errText = opts.initialErrText;
  let currentMessages = opts.initialMessages;

  for (let attempt = 0; attempt < candidateWindows.length; attempt++) {
    const prevChars = totalMessageChars(currentMessages);
    const ctxMatch = /"n_ctx":\s*(\d+)/.exec(errText) || /available context size \((\d+) tokens\)/.exec(errText);
    const dropTools = attempt === candidateWindows.length - 1 && opts.toolsChars > 2000;
    const effectiveToolsChars = dropTools
      ? 0
      : opts.toolsChars > 3000
        ? Math.floor(opts.toolsChars * (attempt >= 1 ? 0.35 : 0.5))
        : opts.toolsChars;
    let retryCharBudget: number;
    let labelTokens: number;

    if (attempt === 0 && ctxMatch) {
      const detectedCtx = Number(ctxMatch[1]);
      const safeRetryTokenBudget = Math.max(1024, detectedCtx - Math.min(opts.maxOutputTokens || 1024, 1024) - 256);
      retryCharBudget = Math.max(1000, Math.floor(safeRetryTokenBudget * 2.6) - effectiveToolsChars);
      labelTokens = detectedCtx;
    } else {
      const candidateCtx = candidateWindows[Math.min(attempt, candidateWindows.length - 1)];
      const outReserve = Math.min(opts.maxOutputTokens || 1024, Math.floor(candidateCtx / 4), 1024);
      const windowBudget = Math.max(800, Math.floor((candidateCtx - outReserve - 256) * 2.5) - effectiveToolsChars);
      const shrunkBudget = prevChars > 800 ? Math.max(800, Math.floor(prevChars * 0.55)) : 800;
      retryCharBudget = Math.min(windowBudget, shrunkBudget);
      labelTokens = candidateCtx;
    }

    console.warn(
      `[LocalLLM] Request exceeded local context size (${labelTokens} tokens). Auto-remediating prompt to <=${retryCharBudget} chars (attempt ${attempt + 1}/${candidateWindows.length}${dropTools ? ', tools omitted' : ''}) and retrying...`,
    );

    currentMessages = pruneMessagesForContext(currentMessages, retryCharBudget);
    const retryRes = await fetch(`${opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.key}` },
      body: JSON.stringify(opts.makeBody(currentMessages, true, attempt >= 1, dropTools)),
      signal: opts.abortSignal,
    });

    if (retryRes.ok) return retryRes;
    errText = await retryRes.text();
    if (retryRes.status !== 400 || !isContextLengthError(errText)) {
      throw new Error(`Local LLM API ${retryRes.status} (after context remediation): ${errText.slice(0, 500)}`);
    }
  }

  throw new Error(`Local LLM API 400 (after context remediation): ${errText.slice(0, 500)}`);
}

/** Ollama answers 500 when its parser rejects the tool call a local model wrote (e.g. `expected '{' in tool call`, `gemma4.go`). */
export function isToolCallParseFailure(errText: string): boolean {
  return /tool call parsing failed|expected '\{' in tool call|invalid tool call|gemma4\.go.*tool|error parsing tool call|failed to parse tool call|unterminated.*tool call/i.test(
    errText,
  );
}

function localToolCallFallback(primaryBaseUrl: string): { model: string; baseUrl: string } | undefined {
  const model = (process.env.SECONDARY_SLM_MODEL || '').trim();
  if (!model || /^(off|false|0|none)$/i.test(model)) return undefined;
  const baseUrl = (process.env.SECONDARY_SLM_BASE_URL || primaryBaseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return undefined;
  return { model, baseUrl };
}

function appendNonToolRecoveryNudge(messages: any[]): any[] {
  const nudge =
    'Tool-call parsing failed on the local runtime. Respond directly without tool calls using plain text or strict valid JSON.';
  return [...messages, { role: 'user', content: nudge }];
}

function postChat(baseUrl: string, key: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal,
  });
}

interface LocalRecoveryOptions {
  status: number;
  errText: string;
  baseUrl: string;
  model: string;
  key: string;
  messages: any[];
  initialCharBudget: number;
  makeBody: (msgs: any[], retry?: boolean, aggressive?: boolean, dropTools?: boolean, model?: string) => any;
  abortSignal?: AbortSignal;
}

/**
 * One recovery turn after a local server 5xx. For Ollama's tool-call parse failures, try the configured secondary
 * model (often a stronger tool caller) once, then retry this model without tools + a strict plain-text/JSON nudge
 * so the stage can still finish with a reply instead of a 500 loop. Other 5xx responses keep the trimmed-prompt retry.
 */
async function recoverLocalServerError(opts: LocalRecoveryOptions): Promise<Response> {
  const trimmed = pruneMessagesForContext(opts.messages, Math.max(1200, Math.floor(opts.initialCharBudget * 0.7)));
  if (isToolCallParseFailure(opts.errText)) {
    const fallback = localToolCallFallback(opts.baseUrl);
    if (fallback && (fallback.model !== opts.model || fallback.baseUrl !== opts.baseUrl)) {
      console.warn(`[LocalLLM] Tool-call parse failure on ${opts.model}; retrying once on ${fallback.model}: ${opts.errText}`);
      try {
        const onFallback = await postChat(
          fallback.baseUrl,
          opts.key,
          opts.makeBody(opts.messages, false, false, false, fallback.model),
          opts.abortSignal
        );
        if (onFallback.ok) return onFallback;
        console.warn(`[LocalLLM] Fallback ${fallback.model} failed with HTTP ${onFallback.status}; retrying without tools...`);
      } catch (err) {
        if (opts.abortSignal?.aborted) throw err;
        console.warn(
          `[LocalLLM] Fallback ${fallback.model} threw (${(err as Error)?.message ?? err}); retrying without tools...`
        );
      }
    }
    return postChat(
      opts.baseUrl,
      opts.key,
      opts.makeBody(appendNonToolRecoveryNudge(trimmed), true, false, true),
      opts.abortSignal
    );
  }
  console.warn(`[LocalLLM] Transient HTTP ${opts.status} from local server (${opts.errText}). Retrying once with trimmed prompt...`);
  const backoffMs = process.env.VITEST ? 10 : 1500;
  if (opts.abortSignal?.aborted) throw opts.abortSignal.reason ?? new Error('aborted');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(opts.abortSignal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      opts.abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, backoffMs);
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
  return postChat(opts.baseUrl, opts.key, opts.makeBody(trimmed, true), opts.abortSignal);
}

export class DeepSeekLlm extends BaseLlm {
  static override readonly supportedModels = [/^deepseek-.*/];
  private apiKey?: string;
  private baseUrl: string;
  readonly provider: OpenAiCompatProvider;

  constructor(opts: DeepSeekOptions = {}) {
    super({ model: opts.model ?? 'deepseek-chat' });
    this.provider = opts.provider ?? 'deepseek';
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? 'https://api.deepseek.com').replace(/\/$/, '');
  }

  async *generateContentAsync(
    req: LlmRequest,
    stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    if (this.provider !== 'local') {
      yield* this.generate(req, stream, abortSignal);
      return;
    }
    // A local model serves one call (LM Studio) or a few (Ollama) at a time: take a slot for THIS call, not for the whole run,
    // so a person's message gets in between an agent's turns, and maintenance is cut off when one arrives (see slm_lanes.ts)
    const engine = engineForBaseUrl(this.baseUrl, process.env, this.model);
    const lane = currentLane() ?? 'agent';
    // While it waits, the run must not take the silence for a stalled model
    markQueuedForModel(abortSignal, true);
    const admission = await getSlmScheduler()
      .acquire(engine, lane, { queue: true, ...(abortSignal && { signal: abortSignal }) })
      .finally(() => markQueuedForModel(abortSignal, false));
    if (!admission.ok) {
      if (admission.reason === 'aborted') throw abortSignal?.reason ?? new Error('aborted');
      throw new SlmRefusedError(engine, lane, admission.reason);
    }
    const { lease } = admission;
    try {
      yield* this.generate(req, stream, abortSignal ? AbortSignal.any([abortSignal, lease.signal]) : lease.signal);
    } finally {
      lease.release();
    }
  }

  private async *generate(
    req: LlmRequest,
    stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const local = this.provider === 'local';
    const label = labelFor(this.provider);
    // Only a local model is streamed: the runner reads the tokens as a sign of life, so a slow one is not mistaken for a stalled one
    const streaming = local && stream === true;
    const key = resolveApiKey(this.provider, this.apiKey);
    if (!key) throw new Error(`${label} API key is not set`);
    const cfg: any = req.config ?? {};

    const envCtx = resolveLocalContextLength();
    const maxOutputTokens = cfg.maxOutputTokens ?? 2048;
    const promptTokenBudget = Math.max(2048, envCtx - maxOutputTokens - 512);
    const tools = toOpenAiTools(req);
    const toolsChars = tools ? JSON.stringify(tools).length : 0;
    // Code, JSON, and log dumps tokenize denser than prose (~2.5-2.8 chars/token), so use a conservative 2.6 ratio
    const initialCharBudget = Math.max(1500, Math.floor(promptTokenBudget * 2.6) - toolsChars);

    let messages = toOpenAiMessages(req);
    const sysStaticPrefix = messages[0]?.role === 'system' && typeof messages[0].content === 'string' ? messages[0].content : '';
    const prefixHash = computePrefixHash(sysStaticPrefix, tools);
    if (local) {
      messages = pruneMessagesForContext(messages, initialCharBudget);
    }

    const makeBody = (msgs: any[], retry = false, aggressive = false, dropTools = false, model = this.model) =>
      buildOpenAiRequestBody({
        model,
        messages: msgs,
        tools,
        toolsChars,
        cfg,
        local,
        envCtx,
        streaming,
        retry,
        aggressive,
        dropTools,
      });

    const body = makeBody(messages);

    let res = await postChat(this.baseUrl, key, body, abortSignal);

    // Transient local Ollama 5xx recovery (runner reload / KV-cache pressure / malformed tool-call output)
    if (!res.ok && local && res.status >= 500 && res.status <= 503) {
      const errText = (await res.text()).slice(0, 300);
      res = await recoverLocalServerError({
        status: res.status,
        errText,
        baseUrl: this.baseUrl,
        model: this.model,
        key,
        messages,
        initialCharBudget,
        makeBody,
        abortSignal,
      });
    }

    // Reactive remediation on context size exceed (e.g. LM Studio / Ollama 400 context overflow)
    if (!res.ok && local && res.status === 400) {
      const errText = await res.text();
      if (!isContextLengthError(errText)) {
        throw new Error(`Local LLM API 400: ${errText.slice(0, 500)}`);
      }
      res = await remediateLocalContextOverflow({
        baseUrl: this.baseUrl,
        key,
        initialMessages: messages,
        initialErrText: errText,
        toolsChars,
        maxOutputTokens: cfg.maxOutputTokens,
        makeBody,
        abortSignal,
      });
    } else if (!res.ok) {
      throw new ProviderHttpError(
        `${local ? 'Local LLM' : label} API ${res.status}: ${(await res.text()).slice(0, 500)}`,
        res.status,
        parseRetryAfterHeader(res.headers.get('retry-after')),
      );
    }
    // Which provider answered travels with the response, so the token meter can price each call by who made it
    const tag = (r: LlmResponse): LlmResponse => {
      const existing = (r as { customMetadata?: Record<string, unknown> }).customMetadata ?? {};
      const cacheRead = Number(existing.cacheReadInputTokens ?? 0);
      if (cacheRead > 0 && !(r as { partial?: boolean }).partial) {
        runTraceCollector.recordPromptCacheRead(getRunScope()?.initiativeId, cacheRead);
        console.log(`[PromptCache] ${this.provider} prefixHash=${prefixHash.slice(0, 12)} cache_read=${cacheRead}`);
      }
      return { ...r, customMetadata: { ...existing, provider: this.provider, prefixHash } } as LlmResponse;
    };
    const toolSchemas = buildToolSchemaMap(tools);
    if (streaming && res.body) {
      for await (const r of readChatStream(res.body, Date.now, abortSignal, toolSchemas)) yield tag(r);
      return;
    }
    const data: any = await res.json();
    let finalResp = completion(data.choices?.[0]?.message ?? {}, data.usage, toolSchemas);
    if (local) {
      finalResp = await this.repairToolCallIfNeeded(finalResp, messages, key, makeBody, toolSchemas, abortSignal);
    }
    yield tag(finalResp);
  }

  private async repairToolCallIfNeeded(
    initialResp: LlmResponse,
    messages: any[],
    key: string,
    makeBody: (msgs: any[], retry?: boolean, aggressive?: boolean, dropTools?: boolean, model?: string) => any,
    toolSchemas: Map<string, ToolJsonSchema>,
    abortSignal?: AbortSignal
  ): Promise<LlmResponse> {
    const repairFailures = (initialResp as any)?.customMetadata?.toolRepairFailures as
      | Array<{ tool: string; errors: string[] }>
      | undefined;
    if (!repairFailures || repairFailures.length === 0) return initialResp;

    const summary = repairFailures.map((f) => `${f.tool}: ${f.errors.join('; ')}`).join(' | ');
    console.warn(`[ToolRepair] Schema validation failed (${summary}); running 1 focused schema-correction pass...`);
    const correctionMsgs = [
      ...messages,
      {
        role: 'user',
        content: `Your previous tool call had invalid JSON/schema arguments (${summary}). Re-emit the tool call with strict valid JSON matching all required parameters.`,
      },
    ];
    try {
      const retryRes = await postChat(this.baseUrl, key, makeBody(correctionMsgs, true), abortSignal);
      if (!retryRes.ok) return initialResp;
      const retryData: any = await retryRes.json();
      const retryResp = completion(retryData.choices?.[0]?.message ?? {}, retryData.usage, toolSchemas);
      const stillFailing = (retryResp as any)?.customMetadata?.toolRepairFailures as unknown[] | undefined;
      if (!stillFailing || stillFailing.length === 0) return retryResp;

      const fallback = localToolCallFallback(this.baseUrl);
      if (fallback && (fallback.model !== this.model || fallback.baseUrl !== this.baseUrl)) {
        console.warn(`[ToolRepair] Repair failed twice on ${this.model}; escalating tool call to ${fallback.model}`);
        const fbRes = await postChat(
          fallback.baseUrl,
          key,
          makeBody(correctionMsgs, false, false, false, fallback.model),
          abortSignal
        );
        if (fbRes.ok) {
          const fbData: any = await fbRes.json();
          return completion(fbData.choices?.[0]?.message ?? {}, fbData.usage, toolSchemas);
        }
      }
    } catch (err) {
      if (abortSignal?.aborted) throw err;
    }
    return initialResp;
  }

  async connect(_req: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('DeepSeekLlm does not support live connections');
  }
}

function resolveLocalContextLength(): number {
  return Number(
    process.env.LOCAL_LLM_MAX_CONTEXT_TOKENS ||
      process.env.LOCAL_LLM_CONTEXT_LENGTH ||
      process.env.OLLAMA_CONTEXT_LENGTH ||
      16384
  );
}

function buildOpenAiRequestBody(params: {
  model: string;
  messages: any[];
  tools: any[] | undefined;
  toolsChars: number;
  cfg: any;
  local: boolean;
  envCtx: number;
  streaming: boolean;
  retry: boolean;
  aggressive: boolean;
  dropTools: boolean;
}): any {
  const { model, messages, tools, toolsChars, cfg, local, envCtx, streaming, retry, aggressive, dropTools } = params;
  const b: any = {
    model,
    messages,
    ...(dropTools ? {} : { tools: retry && toolsChars > 3000 ? compactToolsForRetry(tools, aggressive) : tools }),
    temperature: cfg.temperature,
    max_tokens: retry && cfg.maxOutputTokens ? Math.min(cfg.maxOutputTokens, 1024) : cfg.maxOutputTokens,
  };
  if (!local && cfg.responseMimeType === 'application/json') b.response_format = { type: 'json_object' };
  if (local && Number.isFinite(envCtx) && envCtx > 0) b.options = { num_ctx: envCtx };
  if (streaming) {
    b.stream = true;
    b.stream_options = { include_usage: true };
  }
  return b;
}

function buildToolSchemaMap(tools?: any[]): Map<string, ToolJsonSchema> {
  const toolSchemas = new Map<string, ToolJsonSchema>();
  for (const t of tools ?? []) {
    if (t?.function?.name && t.function.parameters) {
      toolSchemas.set(t.function.name, t.function.parameters as ToolJsonSchema);
    }
  }
  return toolSchemas;
}
