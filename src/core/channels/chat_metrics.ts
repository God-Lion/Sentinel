/**
 * Per-stage latency of the chat path, so "chat is slow" can be answered with numbers: which stage (intent classification, snapshot,
 * model call, whole turn), by which route (rules / data / model / fallback), and how long at the median and the tail.
 *
 * In-memory ring per stage (the newest `WINDOW` samples). Nothing here touches message text, only stage names and durations.
 */

const WINDOW = 500;

export interface StageSummary {
  stage: string;
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const samples = new Map<string, number[]>();

/** Records one duration for a stage, e.g. `classify:rules`, `classify:model`, `snapshot`, `reply:data`, `reply:model`, `turn:web`. */
export function recordChatStage(stage: string, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  const ring = samples.get(stage) ?? [];
  ring.push(Math.round(ms));
  if (ring.length > WINDOW) ring.shift();
  samples.set(stage, ring);
}

/** Runs `fn` and records how long it took under `stage`; the stage may depend on the result (`stageOf`). */
export async function timeChatStage<T>(stage: string | ((result: T) => string), fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const result = await fn();
  recordChatStage(typeof stage === 'function' ? stage(result) : stage, performance.now() - started);
  return result;
}

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];

export function chatMetricsSummary(): StageSummary[] {
  return [...samples.entries()]
    .map(([stage, ring]) => {
      const sorted = [...ring].sort((a, b) => a - b);
      return { stage, count: sorted.length, p50Ms: percentile(sorted, 50), p95Ms: percentile(sorted, 95), maxMs: sorted[sorted.length - 1] };
    })
    .sort((a, b) => a.stage.localeCompare(b.stage));
}

const _resetCallbacks: Array<() => void> = [];

/** Register a callback that is called whenever resetChatMetrics() runs (used to tie module-level caches to the test cycle). */
export function onMetricsReset(cb: () => void): void {
  _resetCallbacks.push(cb);
}

export function resetChatMetrics(): void {
  samples.clear();
  chatOutcomes.length = 0;
  tierDecisions.length = 0;
  for (const cb of _resetCallbacks) cb();
}

export interface ChatTurnOutcome {
  escalated: boolean;
  success: boolean;
  durationMs: number;
  tokens?: number;
}

const chatOutcomes: ChatTurnOutcome[] = [];
const CHAT_OUTCOMES_MAX = 200;

export function recordChatOutcome(outcome: ChatTurnOutcome): void {
  chatOutcomes.push(outcome);
  if (chatOutcomes.length > CHAT_OUTCOMES_MAX) chatOutcomes.shift();
}

export function getChatTierPerformance(): { runs: number; successRate: number; avgDurationMs: number; avgTokens: number } | undefined {
  if (chatOutcomes.length === 0) return undefined;
  const localTurns = chatOutcomes.filter((o) => !o.escalated);
  if (localTurns.length === 0) return undefined;
  const succeeded = localTurns.filter((o) => o.success).length;
  const avgDuration = localTurns.reduce((acc, t) => acc + t.durationMs, 0) / localTurns.length;
  const avgTokens = localTurns.reduce((acc, t) => acc + (t.tokens ?? 0), 0) / localTurns.length;
  return {
    runs: localTurns.length,
    successRate: succeeded / localTurns.length,
    avgDurationMs: avgDuration,
    avgTokens: avgTokens,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The three speeds of an answer
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * How quickly the owner gets something back, by kind of turn:
 *   reflex        answered from the system's own data, a rule or a stored phrase, with no model: how long until the whole reply.
 *   conversation  answered by the local model: how long until the first words (the first streamed token; the whole reply when it
 *                 was not streamed).
 *   deliberation  becomes work for the team: how long until the owner is told it was taken on.
 *   voice         spoken to: how long from the end of the owner's last word until the first sound of the answer.
 */
export type ChatTier = 'reflex' | 'conversation' | 'deliberation' | 'voice';

/** Structured per-turn tier decision: which model tier answered, which provider handled it, and why. */
export interface TierDecisionRecord {
  tier: ChatTier;
  /** 'primary' | 'secondary' | 'frontier' | 'reflex' | 'data' */
  provider: string;
  /** Short category: 'rules' | 'data' | 'slm' | 'escalation' | 'fallback' etc. */
  reasonCategory: string;
  ms: number;
  ts: number;
}

const tierDecisions: TierDecisionRecord[] = [];
const TIER_DECISIONS_MAX = 200;

export function recordTierDecision(record: TierDecisionRecord): void {
  tierDecisions.push(record);
  if (tierDecisions.length > TIER_DECISIONS_MAX) tierDecisions.shift();
  // NOTE: does NOT call recordChatStage — callers already call recordChatTier for the ring.
  // Adding it here would double-count tier samples in chatTierSummary().
}

export function getRecentTierDecisions(n = 50): TierDecisionRecord[] {
  return tierDecisions.slice(-n);
}

/** What each tier aims for, in milliseconds (`PIPELINE_CHAT_TARGET_REFLEX_MS`, `_CONVERSATION_MS`, `_DELIBERATION_MS`). */
export function tierTargets(env: NodeJS.ProcessEnv = process.env): Record<ChatTier, number> {
  const pick = (name: string, fallback: number) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    reflex: pick('PIPELINE_CHAT_TARGET_REFLEX_MS', 300),
    // A CPU-only model reads ~60-100 tokens a second; with the prompt's start already cached this is the new tokens of one turn
    conversation: pick('PIPELINE_CHAT_TARGET_CONVERSATION_MS', 8000),
    deliberation: pick('PIPELINE_CHAT_TARGET_DELIBERATION_MS', 2000),
    // The end-of-speech wait is part of it, and a reply from the system's own data is voiced in a fraction of a second
    voice: pick('PIPELINE_CHAT_TARGET_VOICE_MS', 3000),
  };
}

export const tierStage = (tier: ChatTier): string => `tier:${tier}`;

/** Records how long the owner waited for `tier` (see `ChatTier` for what is counted). */
export function recordChatTier(tier: ChatTier, ms: number): void {
  recordChatStage(tierStage(tier), ms);
}

export interface TierSummary {
  tier: ChatTier;
  count: number;
  p50Ms: number;
  p95Ms: number;
  targetMs: number;
  /** The share of turns that met the target, 0..1 (null before the first turn). */
  withinTarget: number | null;
}

export function chatTierSummary(env: NodeJS.ProcessEnv = process.env): TierSummary[] {
  const targets = tierTargets(env);
  return (['reflex', 'conversation', 'deliberation', 'voice'] as const).map((tier) => {
    const ring = samples.get(tierStage(tier)) ?? [];
    const sorted = [...ring].sort((a, b) => a - b);
    const targetMs = targets[tier];
    return {
      tier,
      count: sorted.length,
      p50Ms: sorted.length ? percentile(sorted, 50) : 0,
      p95Ms: sorted.length ? percentile(sorted, 95) : 0,
      targetMs,
      withinTarget: sorted.length ? ring.filter((ms) => ms <= targetMs).length / ring.length : null,
    };
  });
}
