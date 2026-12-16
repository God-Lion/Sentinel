/**
 * Unified types for the Multi-Tier & Frontier LLM Subsystem.
 */
import type { DeepSeekLlm } from '../utils/deepseek_llm.js';
import type { AnthropicLlm } from '../utils/anthropic_llm.js';

/**
 * Operational Model Tiers:
 * - 'local': On-machine SLMs (Llama 3.2 1B on Ollama, Gemma 4 E2B on LM Studio). Free, zero network egress.
 * - 'frontier': Cloud frontier models (Gemini Flash/Pro, DeepSeek Chat/Reasoner, Claude Sonnet, Groq 70B, etc.).
 *
 * Formal 4-Tier Hierarchy aliases:
 * - 'tier1' / 'reflex': Ultra-fast edge classification (Llama 3.2 1B)
 * - 'tier2' / 'worker': Local drafting & coding (Gemma 4 E2B, Qwen 2.5 Coder)
 * - 'tier3' / 'cloud': High-throughput cloud execution (Gemini Flash, DeepSeek-V3, Groq 70B)
 * - 'tier4' / 'frontier': Deep cognitive reasoning (Claude 3.7 Sonnet, Gemini Pro, DeepSeek R1)
 */
export type ModelTier = 'local' | 'frontier' | 'tier1' | 'tier2' | 'tier3' | 'tier4' | 'reflex' | 'worker' | 'cloud';

export type FourTierCategory = 'tier1_reflex' | 'tier2_worker' | 'tier3_cloud' | 'tier4_frontier';

export type Provider =
  | 'gemini'
  | 'deepseek'
  | 'anthropic'
  | 'groq'
  | 'openrouter'
  | 'huggingface'
  | 'cerebras'
  | 'mistral'
  | 'cloudflare'
  | 'local';

export interface FallbackModel {
  provider: Provider;
  modelName: string;
  model: string | DeepSeekLlm | AnthropicLlm;
}

export interface RoutingDecision {
  tier: 'local' | 'frontier';
  provider: Provider;
  reason: string;
  /** Formal 4-tier classification */
  fourTier?: FourTierCategory;
}

export interface ModelTurnOptions {
  prompt: string;
  agentRole?: string;
  archetype?: string;
}

export interface LocalStreamBudgets {
  firstTokenMs: number;
  stallMs: number;
  maxTurnMs: number;
}

export interface TaskRoutingInput {
  archetype?: string;
  title: string;
  description: string;
  filesTargeted?: number;
  /** True when nobody is waiting on this run right now (Autopilot/schedule-started). */
  background?: boolean;
}
