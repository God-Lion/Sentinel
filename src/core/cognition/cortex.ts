/**
 * Unified Cognitive Routing Cortex.
 *
 * Consolidates System 1 (Reflex / Local SLM) vs System 2 (Frontier Cortical Reasoning)
 * gating, bascule neuromodulation, AST blast radius, episodic memory failures,
 * and CPU saturation into a single source of truth.
 */
import os from 'node:os';
import type { FourTierCategory, Provider } from '../models/types.js';
import { categorizeFourTier } from '../models/config.js';
import { localTierPerformance } from '../improvement/tier_performance.js';
import { calculateEntropyScore, type SynapticTier } from '../config/bascule.js';
import { isLayaShadowEnabled, scheduleLayaShadow } from '../laya/shadow.js';

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

export interface FrontierStatus {
  available: boolean;
  provider: 'gemini' | 'deepseek' | 'anthropic' | null;
  reason?: string;
}

/** Checks if frontier models are permitted and available via configured API keys. */
import { isOfflineLocalOnly } from '../preferences/store.js';

export function frontierStatus(): FrontierStatus {
  if (isOfflineLocalOnly()) {
    return { available: false, provider: null, reason: 'Offline / air-gapped local mode active: all cloud frontier APIs disabled' };
  }
  const explicitOff =
    env('FRONTIER_MODELS_ENABLED') && /^(false|0|off|disabled)$/i.test(env('FRONTIER_MODELS_ENABLED')!);
  const explicitDisable =
    env('DISABLE_FRONTIER_MODELS') && /^(true|1|on)$/i.test(env('DISABLE_FRONTIER_MODELS')!);
  if (explicitOff || explicitDisable) {
    return { available: false, provider: null, reason: 'Frontier models disabled by configuration' };
  }

  if (env('GEMINI_API_KEY') || env('GOOGLE_API_KEY')) {
    return { available: true, provider: 'gemini' };
  }
  if (env('DEEPSEEK_API_KEY')) {
    return { available: true, provider: 'deepseek' };
  }
  if (env('ANTHROPIC_API_KEY')) {
    return { available: true, provider: 'anthropic' };
  }

  return { available: false, provider: null, reason: 'No frontier API keys configured (Gemini, DeepSeek, or Anthropic)' };
}

/** Checks if frontier models are permitted and available via configured API keys. */
export function frontierAvailable(): boolean {
  return frontierStatus().available;
}

/** Resolves active frontier provider with explicit priority order: Gemini -> DeepSeek -> Anthropic. */
export function frontierProvider(): 'gemini' | 'deepseek' | 'anthropic' {
  return frontierStatus().provider ?? 'gemini';
}

export const FRONTIER_ARCHETYPES = new Set([
  'SECURITY_AUDIT',
  'ARCHITECTURE_SPEC',
  'FINANCIAL_AUDIT',
  'REFLECT_PROMPT',
  'STRATEGIC',
  'C4_ARCHITECTURE',
  'ENGINEERING_FEATURE',
  'READ_ONLY_INQUIRY',
]);

/** Approx tokens (~4 chars each) above which a payload is escalated to frontier: a local SLM's KV-cache and quality fall off past this. The eval-driven auto-tuner should own this value in time. */
export const LOCAL_SLM_TOKEN_CEILING = 700;

export const HEAVY_KEYWORDS = [
  'principal devsecops',
  'backend architect',
  'zero-trust',
  'zero-standing privilege',
  'zsp',
  'c4 model',
  'ast blast radius',
  'cryptographic',
  'pci-dss',
  'soc2',
];

export interface RoutingSignals {
  title?: string;
  description?: string;
  archetype?: string;
  text?: string;
  files?: string[];
  background?: boolean;
  workspaceRoot?: string;
  riskTier?: 'low' | 'medium' | 'high' | 'critical';
  entropyScore?: number;
  astBlastRadius?: number;
  historicalFailureRate?: number;
  filesTargeted?: number;
}

export interface TierDecision {
  tier: 'local' | 'frontier';
  provider: Provider;
  reason: string;
  fourTier: FourTierCategory;
  synapticTier: SynapticTier;
  entropyScore?: number;
  astBlastRadius?: number;
}

export {
  currentCpuLoad,
  setCpuLoadForTesting,
  resetCpuMonitorForTesting,
  setExplorationRollForTesting,
  explorationRoll,
  cpuLoadThreshold,
  learningEnabled,
  learningMinSamples,
  learningSuccessFloor,
  explorationRate,
} from './load.js';
import {
  currentCpuLoad,
  cpuLoadThreshold,
  explorationRoll,
  explorationRate,
  learningEnabled,
  learningMinSamples,
  learningSuccessFloor,
} from './load.js';

/**
 * Evaluates whether a cognitive request runs on local SLM or escalates to Frontier.
 * Single source of truth for both task pipeline pre-flight routing and neuromodulation bascule.
 */
function localReflexFallback(signals: RoutingSignals, reason?: string): TierDecision {
  return {
    tier: 'local',
    provider: 'local',
    reason: reason || 'Frontier models disabled or unconfigured; routing through local tier',
    fourTier: 'tier1_reflex',
    synapticTier: 'reflex',
    entropyScore: signals.entropyScore,
    astBlastRadius: signals.astBlastRadius,
  };
}

function evaluateStructuralSignals(signals: RoutingSignals, activeFrontier: 'gemini' | 'deepseek' | 'anthropic'): TierDecision | undefined {
  if (signals.astBlastRadius !== undefined && (signals.astBlastRadius > 15 || signals.riskTier === 'critical')) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: 'High structural blast radius on AST dependency graph',
      fourTier: 'tier4_frontier',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  if (signals.historicalFailureRate !== undefined && signals.historicalFailureRate > 0.4) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: 'High failure density in episodic memory store',
      fourTier: 'tier3_cloud',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  if (
    signals.entropyScore !== undefined &&
    signals.entropyScore < 0.3 &&
    (signals.astBlastRadius ?? 0) <= 2 &&
    !signals.archetype &&
    !signals.title
  ) {
    return {
      tier: 'local',
      provider: 'local',
      reason: 'Routine task within reflex parameters',
      fourTier: 'tier1_reflex',
      synapticTier: 'reflex',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  if (
    signals.astBlastRadius !== undefined &&
    signals.entropyScore !== undefined &&
    !signals.title &&
    !signals.archetype
  ) {
    return {
      tier: 'local',
      provider: 'local',
      reason: 'Standard pipeline tier',
      fourTier: 'tier2_worker',
      synapticTier: 'standard',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  return undefined;
}

function evaluateTextAndRoleSignals(signals: RoutingSignals, activeFrontier: 'gemini' | 'deepseek' | 'anthropic'): TierDecision | undefined {
  if (signals.archetype && FRONTIER_ARCHETYPES.has(signals.archetype)) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: `Task archetype '${signals.archetype}' requires frontier cognitive reasoning`,
      fourTier: 'tier4_frontier',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  const title = signals.title || '';
  const description = signals.description || '';
  const extraText = signals.text || '';
  const fullRawText = `${title} ${description} ${extraText}`.trim();
  const lowerText = fullRawText.toLowerCase();

  const hasHeavyKeyword = HEAVY_KEYWORDS.some((kw) => lowerText.includes(kw));
  const requiresFrontierExpertise =
    hasHeavyKeyword ||
    /\b(principal|architect|ciso|devsecops|vulnerability|cryptograph|audit|ast)\b/i.test(fullRawText);

  if (requiresFrontierExpertise) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: 'Role or directives require principal-level architecture / security synthesis',
      fourTier: 'tier4_frontier',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  // Branch on an estimated token count, not the raw character length: a local SLM's KV-cache and answer quality fall off past a
  // token ceiling, and tokens — not chars — are what fill it (~4 chars/token). The old raw `> 2500 chars` rule escalated ordinary
  // long-but-simple descriptions a little too eagerly.
  const approxTokens = Math.ceil(lowerText.length / 4);
  if (approxTokens > LOCAL_SLM_TOKEN_CEILING) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: `Payload volume (~${approxTokens} tokens, ${lowerText.length} chars) exceeds local SLM KV-cache threshold (${LOCAL_SLM_TOKEN_CEILING} tokens)`,
      fourTier: 'tier3_cloud',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  if (signals.entropyScore !== undefined && signals.entropyScore >= 0.65) {
    return {
      tier: 'frontier',
      provider: activeFrontier,
      reason: `High cognitive entropy score (${signals.entropyScore.toFixed(2)}) indicates complex/ambiguous task requiring frontier tier`,
      fourTier: 'tier4_frontier',
      synapticTier: 'frontier',
      entropyScore: signals.entropyScore,
      astBlastRadius: signals.astBlastRadius,
    };
  }

  return undefined;
}

function evaluateAdaptiveSignals(signals: RoutingSignals, activeFrontier: 'gemini' | 'deepseek' | 'anthropic'): TierDecision | undefined {
  if (learningEnabled() && signals.archetype) {
    const perf = localTierPerformance(signals.archetype);
    if (perf && perf.runs >= learningMinSamples() && perf.successRate < learningSuccessFloor()) {
      const stats = `${Math.round(perf.successRate * 100)}% success rate on '${signals.archetype}' over its last ${perf.runs} run(s) (avg ${Math.round(perf.avgDurationMs)}ms, ${Math.round(perf.avgTokens)} tokens)`;
      if (explorationRoll() < explorationRate()) {
        return {
          tier: 'local',
          provider: 'local',
          reason: `Exploration pass: local has a ${stats} — would escalate, but staying local this time so the data doesn't go stale`,
          fourTier: 'tier2_worker',
          synapticTier: 'standard',
          entropyScore: signals.entropyScore,
          astBlastRadius: signals.astBlastRadius,
        };
      }
      return {
        tier: 'frontier',
        provider: activeFrontier,
        reason: `Local tier has a ${stats} — escalating on the evidence`,
        fourTier: 'tier3_cloud',
        synapticTier: 'frontier',
        entropyScore: signals.entropyScore,
        astBlastRadius: signals.astBlastRadius,
      };
    }
  }

  if (signals.background) {
    const load = currentCpuLoad();
    if (load >= cpuLoadThreshold()) {
      return {
        tier: 'frontier',
        provider: activeFrontier,
        reason: `Local CPU busy (${Math.round(load * 100)}%) — background task deferred off local capacity`,
        fourTier: 'tier3_cloud',
        synapticTier: 'frontier',
        entropyScore: signals.entropyScore,
        astBlastRadius: signals.astBlastRadius,
      };
    }
  }

  return undefined;
}

/**
 * Evaluates whether a cognitive request runs on local SLM or escalates to Frontier.
 * Single source of truth for both task pipeline pre-flight routing and neuromodulation bascule.
 */
function computeTierDecision(signals: RoutingSignals): TierDecision {
  const status = frontierStatus();
  if (!status.available || !status.provider) {
    return localReflexFallback(signals, status.reason);
  }

  const activeFrontier = status.provider;
  const rawText = Array.from(new Set([signals.title, signals.description, signals.text].filter(Boolean))).join(' ').trim();
  const effectiveEntropy = signals.entropyScore ?? (rawText ? calculateEntropyScore(rawText) : undefined);
  const enrichedSignals: RoutingSignals = { ...signals, entropyScore: effectiveEntropy };

  const structural = evaluateStructuralSignals(enrichedSignals, activeFrontier);
  if (structural) return structural;

  const textDecision = evaluateTextAndRoleSignals(enrichedSignals, activeFrontier);
  if (textDecision) return textDecision;

  const adaptive = evaluateAdaptiveSignals(enrichedSignals, activeFrontier);
  if (adaptive) return adaptive;

  return {
    tier: 'local',
    provider: 'local',
    reason: 'Routine triage, classification, or read-only inquiry within local SLM capacity',
    fourTier: categorizeFourTier('local', 'local'),
    synapticTier: 'reflex',
    entropyScore: effectiveEntropy,
    astBlastRadius: signals.astBlastRadius,
  };
}

export function decideTier(signals: RoutingSignals): TierDecision {
  const decision = computeTierDecision(signals);
  try {
    if (isLayaShadowEnabled(process.env)) {
      const text = Array.from(new Set([signals.title, signals.description, signals.text].filter(Boolean))).join(' ').trim();
      scheduleLayaShadow({
        system: 'cortex_decide_tier',
        schemaName: 'escalation_requirement',
        text: text || 'tier decision',
        production: {
          value: decision.tier === 'frontier' ? 'escalate to a reasoning model' : 'proceed to policy validation',
        },
      });
    }
  } catch {
    // Shadow mode never affects tier routing.
  }
  return decision;
}
