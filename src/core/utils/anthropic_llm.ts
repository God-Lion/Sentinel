/**
 * Anthropic adapter for ADK (the Messages API, with tool use). Plain `fetch`, like the DeepSeek adapter, so Claude
 * joins the failover ring without another dependency.
 */
import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk';
import { ProviderHttpError, parseRetryAfterHeader } from '../config/model_ring.js';
import { toOpenAiTools } from './deepseek_llm.js';

export interface AnthropicOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

const API_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const JSON_ONLY = 'Respond with a single valid JSON object and nothing else: no prose, no code fences.';

/** Anthropic accepts tool-call ids made of letters, digits, `_` and `-` only. */
const safeId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_');

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: any[];
}

/** ADK contents to Anthropic messages: tool calls become `tool_use` blocks, their answers `tool_result` blocks, same-role turns merge. */
export function toAnthropicMessages(req: LlmRequest): { system: string; messages: AnthropicMessage[] } {
  const sys = (req.config as any)?.systemInstruction;
  const system = typeof sys === 'string' ? sys : (sys?.parts ?? []).map((p: any) => p.text ?? '').join('\n');

  const messages: AnthropicMessage[] = [];
  /** Ids handed to calls that had none, oldest first per tool name, so the answer finds its call. */
  const pending = new Map<string, string[]>();
  let n = 0;
  const push = (role: AnthropicMessage['role'], blocks: any[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };

  for (const c of req.contents ?? []) {
    const parts: any[] = c.parts ?? [];
    const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    if (c.role === 'model') {
      const blocks: any[] = [];
      if (text) blocks.push({ type: 'text', text });
      for (const p of parts) {
        if (!p.functionCall) continue;
        const id = safeId(p.functionCall.id ?? `toolu_${p.functionCall.name}_${n++}`);
        if (!p.functionCall.id) pending.set(p.functionCall.name, [...(pending.get(p.functionCall.name) ?? []), id]);
        blocks.push({ type: 'tool_use', id, name: p.functionCall.name, input: p.functionCall.args ?? {} });
      }
      push('assistant', blocks);
    } else {
      // tool_result blocks must lead the user turn that answers a tool_use
      const blocks: any[] = [];
      for (const p of parts) {
        if (!p.functionResponse) continue;
        const given = p.functionResponse.id as string | undefined;
        const id = safeId(given ?? pending.get(p.functionResponse.name)?.shift() ?? `toolu_${p.functionResponse.name}_${n}`);
        blocks.push({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(p.functionResponse.response ?? {}) });
      }
      if (text) blocks.push({ type: 'text', text });
      push('user', blocks);
    }
  }
  // The API wants the conversation to open with the user
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  return { system, messages };
}

export function toAnthropicTools(req: LlmRequest): any[] | undefined {
  return toOpenAiTools(req)?.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters?.type === 'object' ? t.function.parameters : { type: 'object', properties: {} },
  }));
}

export class AnthropicLlm extends BaseLlm {
  static override readonly supportedModels = [/^claude-.*/];
  private apiKey?: string;
  private baseUrl: string;
  readonly provider = 'anthropic' as const;

  constructor(opts: AnthropicOptions = {}) {
    super({ model: opts.model ?? 'claude-sonnet-5-5' });
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
  }

  async *generateContentAsync(
    req: LlmRequest,
    _stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const key = this.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('ANTHROPIC_API_KEY is not set');
    const cfg: any = req.config ?? {};

    const { system, messages } = toAnthropicMessages(req);
    const jsonOnly = cfg.responseMimeType === 'application/json';
    const body: any = {
      model: this.model,
      max_tokens: cfg.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      messages,
      tools: toAnthropicTools(req),
      temperature: cfg.temperature,
    };
    const systemText = jsonOnly ? [system, JSON_ONLY].filter(Boolean).join('\n\n') : system;
    if (systemText) body.system = systemText;

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION },
      body: JSON.stringify(body),
      signal: abortSignal,
    });
    if (!res.ok) {
      throw new ProviderHttpError(
        `Anthropic API ${res.status}: ${(await res.text()).slice(0, 500)}`,
        res.status,
        parseRetryAfterHeader(res.headers.get('retry-after')),
      );
    }

    const data: any = await res.json();
    const parts: any[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) parts.push({ text: block.text });
      else if (block.type === 'tool_use') parts.push({ functionCall: { id: block.id, name: block.name, args: block.input ?? {} } });
    }
    const usage = data.usage;
    yield {
      content: { role: 'model', parts },
      customMetadata: { provider: 'anthropic' },
      usageMetadata: usage && {
        promptTokenCount: usage.input_tokens,
        candidatesTokenCount: usage.output_tokens,
        totalTokenCount: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
      },
    } as LlmResponse;
  }

  async connect(_req: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('AnthropicLlm does not support live connections');
  }
}
