/**
 * LLM client wrapper for mnemory-ts.
 *
 * Provides an OpenAI-compatible chat completions client with
 * structured output support (json_schema) and automatic fallback to JSON mode.
 */

import { OpenAI } from 'openai';
import type { LLMConfig } from './config.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export function cleanResponse(text: string): string {
  // Remove <think>...</think> blocks
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '');

  cleaned = cleaned.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```\w*\n?/, '');
    cleaned = cleaned.replace(/\n?```$/, '');
  }

  return cleaned.trim();
}

export function parseJsonResponse<T = any>(text: string): T {
  const cleaned = cleanResponse(text);

  try {
    return JSON.parse(cleaned) as T;
  } catch (err) { recordMnemoryStorageError('llm', 'parse_json', err); }

  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]) as T;
    } catch (err) { recordMnemoryStorageError('llm', 'parse_json', err); }
  }

  throw new Error(`Could not parse JSON from LLM response: ${text.slice(0, 200)}`);
}

export interface GenerateOptions {
  json_schema?: Record<string, any>;
  temperature?: number;
  max_tokens?: number;
  reasoning_effort?: string | null;
  operation?: string;
}

export class LLMClient {
  private client: OpenAI;
  private model: string;
  private temperature: number;
  private reasoningEffort: string | null;
  private supportsStructured: boolean | null = null;
  private paramFixes = new Map<string, string>();

  constructor(config: LLMConfig) {
    this.client = new OpenAI({
      apiKey: config.api_key || 'not-set',
      baseURL: config.base_url,
    });
    this.model = config.model;
    this.temperature = config.temperature;
    this.reasoningEffort = config.reasoning_effort;
  }

  async generate(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    options: GenerateOptions = {}
  ): Promise<string> {
    const {
      json_schema,
      temperature,
      max_tokens = 16384,
      reasoning_effort,
      operation = 'unknown',
    } = options;

    const temp = temperature !== undefined ? temperature : this.temperature;

    if (json_schema && this.supportsStructured !== false) {
      try {
        const result = await this.call(
          messages,
          {
            type: 'json_schema',
            json_schema: json_schema as any,
          },
          temp,
          max_tokens,
          reasoning_effort
        );
        this.supportsStructured = true;
        return result;
      } catch (err: any) {
        if (this.supportsStructured === null) {
          this.supportsStructured = false;
        } else {
          throw err;
        }
      }
    }

    const responseFormat = json_schema ? { type: 'json_object' as const } : undefined;
    return await this.call(messages, responseFormat, temp, max_tokens, reasoning_effort);
  }

  async createStructuredCompletion<T = any>(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    jsonSchema?: Record<string, any>,
    options: GenerateOptions = {}
  ): Promise<T> {
    const raw = await this.generate(messages, { ...options, json_schema: jsonSchema });
    return parseJsonResponse<T>(raw);
  }

  private buildParams(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    responseFormat: any,
    temperature: number,
    maxTokens: number,
    reasoningEffort?: string | null
  ): Record<string, any> {
    const params: Record<string, any> = {
      model: this.model,
      messages,
    };

    if (!this.paramFixes.has('temperature')) {
      params.temperature = temperature;
    }

    if (this.paramFixes.has('max_tokens')) {
      params.max_completion_tokens = maxTokens;
    } else {
      params.max_tokens = maxTokens;
    }

    if (responseFormat) {
      params.response_format = responseFormat;
    }

    const effectiveEffort = reasoningEffort || this.reasoningEffort;
    if (effectiveEffort && !this.paramFixes.has('reasoning_effort')) {
      params.reasoning_effort = effectiveEffort;
    }

    return params;
  }

  private tryFixParams(error: any, params: Record<string, any>, maxTokens: number): boolean {
    const errorBody = error?.error || error?.body;
    if (!errorBody || typeof errorBody !== 'object') {
      return false;
    }

    const param = errorBody.param || '';
    const code = errorBody.code || '';

    if (!param || !['unsupported_parameter', 'unsupported_value'].includes(code)) {
      return false;
    }

    if (this.paramFixes.has(param)) {
      return false;
    }

    if (param === 'max_tokens') {
      this.paramFixes.set('max_tokens', 'use_max_completion_tokens');
      delete params.max_tokens;
      params.max_completion_tokens = maxTokens;
      return true;
    }

    if (param === 'temperature') {
      this.paramFixes.set('temperature', 'omit');
      delete params.temperature;
      return true;
    }

    if (param in params) {
      this.paramFixes.set(param, 'omit');
      delete params[param];
      return true;
    }

    return false;
  }

  private async call(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    responseFormat: any,
    temperature: number,
    maxTokens: number,
    reasoningEffort?: string | null
  ): Promise<string> {
    const params = this.buildParams(
      messages,
      responseFormat,
      temperature,
      maxTokens,
      reasoningEffort
    );

    const maxRetries = 3;
    let response: any = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        response = await this.client.chat.completions.create(params as any);
        break;
      } catch (err: any) {
        if (attempt < maxRetries && this.tryFixParams(err, params, maxTokens)) {
          continue;
        }
        throw err;
      }
    }

    if (!response) {
      throw new Error('No response received from LLM client');
    }

    const contentRetries = 2;
    for (let retry = 0; retry < contentRetries; retry++) {
      const choice = response.choices[0];
      const content = choice?.message?.content || '';

      if (content.trim()) {
        return cleanResponse(content);
      }

      response = await this.client.chat.completions.create(params as any);
    }

    const finalChoice = response.choices[0];
    const finalContent = finalChoice?.message?.content || '';
    return cleanResponse(finalContent);
  }
}

