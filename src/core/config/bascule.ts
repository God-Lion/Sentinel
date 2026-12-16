/**
 * Neuromodulation & Frontier Model Bascule (Synaptic Signal Gating).
 *
 * Dynamically modulates cognitive energy expenditure:
 * - Reflex Tier (Local SLM / Gemma): Basal ganglia reflexes, triage, routine read queries, syntax parsing.
 * - Standard Tier (Gemini Flash / DeepSeek Chat): Standard tasks, single-agent pipeline routines.
 * - Frontier Bascule (Gemini 1.5 Pro / Claude 3.5 Sonnet / DeepSeek Reasoner): Conscious cortical effort
 *   triggered when cognitive load, AST blast radius, or historical failure density surges.
 */
import { GEMINI_MODEL, DEEPSEEK_MODEL, LOCAL_LLM_MODEL, LOCAL_LLM_BASE_URL, FRONTIER_MODEL, WORKER_SLM_MODEL } from '../models/config.js';
import { areFrontierModelsEnabled } from '../models/ring.js';
import { resolveModel } from '../models/router.js';
import { DeepSeekLlm } from '../utils/deepseek_llm.js';
import type { AnthropicLlm } from '../utils/anthropic_llm.js';
import { getLessonStore } from '../memory/lessons.js';
import { calculateBlastRadius } from '../tools/graphify/synapses.js';
import { getWorkspaceRoot } from '../runtime/tools.js';

export interface CognitiveLoadMetrics {
  /** Ambiguity in input (0.0 to 1.0) */
  entropyScore: number;
  /** Graphify AST node count affected */
  astBlastRadius: number;
  /** Failure rate for similar tasks in episodic memory (0.0 to 1.0) */
  historicalFailureRate: number;
  /** Risk classification of the operation */
  riskTier: 'low' | 'medium' | 'high' | 'critical';
}

export type SynapticTier = 'reflex' | 'standard' | 'frontier';

export interface SynapticDecision {
  targetTier: SynapticTier;
  reason: string;
}

export { decideTier, frontierAvailable, frontierProvider, frontierStatus } from '../cognition/index.js';
import { decideTier, frontierStatus } from '../cognition/index.js';

/**
 * Computes the autonomic synaptic threshold based on structural blast radius,
 * episodic memory recall, and cognitive entropy.
 */
export function computeSynapticThreshold(metrics: CognitiveLoadMetrics): SynapticDecision {
  if (!areFrontierModelsEnabled()) {
    return { targetTier: 'reflex', reason: 'Frontier models disabled; routing through local SLM reflex tier' };
  }
  const decision = decideTier(metrics);
  return {
    targetTier: decision.synapticTier,
    reason: decision.reason,
  };
}

/**
 * Computes the entropy (ambiguity / vagueness / complexity) of input text.
 * Low entropy (<0.3): deterministic, structured, single-target, or simple read queries.
 * Moderate entropy (0.3 - 0.65): standard development instructions.
 * High entropy (>=0.65): vague, multi-faceted, exploratory, or contradictory instructions.
 */
export function calculateEntropyScore(text: string): number {
  const trimmed = (text || '').trim();
  if (!trimmed) return 0.5;

  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length <= 3) {
    // Short exact commands like "status", "list tasks", "read package.json", "do the thing" are low entropy
    if (/^(status|tasks|board|help|schedule|list|cat|read|do|run|check|ping|test|exec)\b/i.test(trimmed)) {
      return 0.15;
    }
  }

  // Signals that lower entropy (precise technical specification)
  let specificityPoints = 0;
  if (/(\.ts|\.js|\.tsx|\.json|\.yaml|\.sql|\.py|\.css)\b/i.test(trimmed)) specificityPoints += 0.25;
  if (/(\bfunction\b|\bclass\b|\binterface\b|\bconst\b|\bexport\b|line\s*\d+)/i.test(trimmed)) specificityPoints += 0.2;
  if (/(fix\s+typo|rename\s+|add\s+test|import\s+|export\s+)/i.test(trimmed)) specificityPoints += 0.15;
  if (/\b(pipeline|query|queries|endpoint|api|schema|benchmark|optimizer|optimization|metric|metrics|database)\b/i.test(trimmed)) specificityPoints += 0.15;

  // Signals that increase entropy (ambiguity, broad scope, uncertain language)
  let vaguenessPoints = 0;
  if (/\b(maybe|perhaps|somehow|whatever|everything|all\s+files|completely|rearchitect|overhaul)\b/i.test(trimmed)) vaguenessPoints += 0.3;
  if (/\b(not\s+working|broken|buggy|slow|investigate|figure\s+out|why\s+is|unknown)\b/i.test(trimmed)) vaguenessPoints += 0.25;
  if (/\b(and\s+also|furthermore|multiple|simultaneously|various)\b/i.test(trimmed)) vaguenessPoints += 0.15;

  // Signals that increase entropy (structural complexity markers: code blocks, JSON schemas, sequential pipelines)
  let structuralComplexity = 0;
  if (/```[\s\S]*?```/.test(trimmed)) structuralComplexity += 0.25;
  if (/\{[\s\S]*?"(?:type|properties|required|schema)"[\s\S]*?\}/i.test(trimmed)) structuralComplexity += 0.25;
  if (/\b(?:first\b.*?\bthen\b|if\b.*?\bthen\b.*?\belse\b|step\s*1\b.*?\bstep\s*2\b|prior\s+to\b.*?\bproceed\s+to\b)/i.test(trimmed)) structuralComplexity += 0.2;

  // Vocabulary diversity (unique word ratio)
  const uniqueWords = new Set(words);
  const diversity = uniqueWords.size / words.length;

  // Base entropy calculation
  let entropy = 0.35 + (diversity * 0.15) + vaguenessPoints + structuralComplexity - specificityPoints;
  return Math.min(Math.max(Number(entropy.toFixed(3)), 0.05), 0.98);
}

/**
 * Calculates historical failure rate from episodic memory (LessonStore)
 * for tasks similar to the query or workspace.
 */
export function calculateHistoricalFailureRate(
  workspace: string,
  query: string
): number {
  try {
    const store = getLessonStore();
    // The routing decision must rest on lessons somebody stands behind, not on the system's own unverified notes about itself
    const relevant = store.recall(workspace, query, 10, { verifiedOnly: true });
    if (relevant.length === 0) {
      // Check recent if recall is empty
      const recent = store.recent(workspace, 10, { verifiedOnly: true });
      if (recent.length === 0) return 0;
      const failed = recent.filter((l) => l.outcome === 'failed').length;
      return failed / recent.length;
    }

    const failed = relevant.filter((l) => l.outcome === 'failed').length;
    return failed / relevant.length;
  } catch {
    return 0;
  }
}

/**
 * Evaluates cognitive load across all three dimensions (entropy, AST blast radius, episodic failures).
 */
export async function evaluateCognitiveLoad(input: {
  text?: string;
  files?: string[];
  workspaceRoot?: string;
  riskTier?: 'low' | 'medium' | 'high' | 'critical';
}): Promise<CognitiveLoadMetrics> {
  const root = input.workspaceRoot ?? getWorkspaceRoot();
  const text = input.text ?? '';
  const entropyScore = calculateEntropyScore(text);

  // Extract symbols or files mentioned in text if files not explicitly given
  const candidateTargets = [...(input.files ?? [])];
  if (candidateTargets.length === 0 && text) {
    const fileMatches = text.match(/[\w/.-]+\.(?:ts|tsx|js|jsx|json|yaml|sql|md)/g);
    if (fileMatches) candidateTargets.push(...fileMatches);
  }

  let astBlastRadius = 0;
  let detectedRiskTier: 'low' | 'medium' | 'high' | 'critical' = input.riskTier ?? 'low';

  if (candidateTargets.length > 0) {
    try {
      const assessment = await calculateBlastRadius(candidateTargets, { root });
      astBlastRadius = assessment.affectedNodeCount;
      if (!input.riskTier) {
        detectedRiskTier = assessment.riskTier;
      }
    } catch {
      astBlastRadius = candidateTargets.length * 2;
    }
  }

  const historicalFailureRate = calculateHistoricalFailureRate(root, text);

  return {
    entropyScore,
    astBlastRadius,
    historicalFailureRate,
    riskTier: detectedRiskTier,
  };
}

/**
 * Resolves the appropriate model for a given synaptic tier.
 */
export function resolveSynapticModel(
  tier: SynapticTier,
  role?: string
): string | DeepSeekLlm | AnthropicLlm {
  switch (tier) {
    case 'reflex': {
      const model = process.env.PRIMARY_SLM_MODEL || process.env.WORKER_SLM_MODEL || LOCAL_LLM_MODEL;
      const baseUrl = process.env.PRIMARY_SLM_BASE_URL || process.env.WORKER_SLM_BASE_URL || LOCAL_LLM_BASE_URL;
      return new DeepSeekLlm({ provider: 'local', model, baseUrl });
    }

    case 'frontier': {
      const status = frontierStatus();
      if (!status.available || !status.provider) {
        const model = process.env.PRIMARY_SLM_MODEL || process.env.WORKER_SLM_MODEL || LOCAL_LLM_MODEL;
        const baseUrl = process.env.PRIMARY_SLM_BASE_URL || process.env.WORKER_SLM_BASE_URL || LOCAL_LLM_BASE_URL;
        return new DeepSeekLlm({ provider: 'local', model, baseUrl });
      }
      if (status.provider === 'deepseek') {
        return new DeepSeekLlm({
          model: 'deepseek-reasoner',
          apiKey: process.env.DEEPSEEK_API_KEY,
          baseUrl: process.env.DEEPSEEK_BASE_URL,
        });
      }
      return FRONTIER_MODEL;
    }

    case 'standard':
    default:
      return resolveModel(role);
  }
}
