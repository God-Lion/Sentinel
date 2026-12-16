/**
 * The arithmetic of a two-round debate, kept apart from the protocol so it can be read and tested on its own.
 *
 * Each party answers the other's position with a stance and how sure it is; the arbiter ends with a verdict and how sure it is. Those
 * statements are evidence about one question: which position should be followed. Starting from an even prior, every statement multiplies
 * the odds (a Bayesian update):
 *
 *   hold      "I am c sure I am right"            my position x c, every other x (1 - c)
 *   revise    the same, but half as strongly      c moves halfway toward 0.5
 *   concede   "I am c sure the other is right"    my position x (1 - c), every other x c
 *   verdict   the arbiter names a position        that position x c, every other x (1 - c), counted twice (it is the one party with no stake)
 *
 * A reply that does not say how sure it is carries no evidence, so an answer in free text neither helps nor hurts any position. The
 * scores are advice about how settled the matter is, not a decision: a narrow margin sends the matter to the owner.
 */

export type Stance = 'hold' | 'revise' | 'concede';

export interface Rebuttal {
  profile: string;
  stance: Stance;
  /** 0.05 to 0.95. */
  confidence: number;
  /** False when the reply did not state a stance and a confidence; it is then read as a neutral `hold`. */
  structured: boolean;
  /** The reasons, without the stance and confidence lines. */
  text: string;
}

export interface Verdict {
  /** The profile the arbiter sided with, or undefined when it reconciled, declined to pick, or named nobody. */
  choice?: string;
  confidence: number;
  structured: boolean;
  /** The recommendation, without the verdict and confidence lines. */
  text: string;
}

export interface PositionScore {
  profile: string;
  /** The share of belief, 0 to 1; the scores of one dispute add up to 1. */
  posterior: number;
}

export interface DebateScore {
  scores: PositionScore[];
  /** How many statements carried evidence. */
  evidence: number;
  /** The leader's posterior minus the runner-up's. */
  margin: number;
  /** Evidence was given and it did not separate the positions clearly. */
  contested: boolean;
}

export const CONTESTED_MARGIN = 0.2;
const MIN_CONFIDENCE = 0.05;
const MAX_CONFIDENCE = 0.95;
const MAX_REBUTTAL_CHARS = 800;

const clampConfidence = (value: number): number => Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, value));

/** "80", "80%", "0.8" and "high-ish 80/100" are all 0.8; anything unreadable is undefined. */
function readConfidence(line: string | undefined): number | undefined {
  const match = line?.match(/(\d+(?:\.\d+)?)\s*(%|\/\s*100)?/);
  if (!match) return undefined;
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return undefined;
  return clampConfidence(match[2] || n > 1 ? n / 100 : n);
}

const lineValue = (text: string, key: string): string | undefined => text.match(new RegExp(`^[ \\t>*_#-]*${key}[ \\t*_]*:[ \\t*_]*(.+)$`, 'im'))?.[1]?.trim();
const withoutHeaders = (text: string, keys: string[]): string =>
  text
    .split('\n')
    .filter((line) => !keys.some((key) => new RegExp(`^[ \\t>*_#-]*${key}[ \\t*_]*:`, 'i').test(line)))
    .join('\n')
    .trim();

/** Reads a party's answer to the other side's position. Never throws: a reply in free text is a neutral hold. */
export function parseRebuttal(profile: string, raw: string): Rebuttal {
  const stanceWord = lineValue(raw, 'STANCE')?.toLowerCase().match(/hold|revise|concede/)?.[0] as Stance | undefined;
  const confidence = readConfidence(lineValue(raw, 'CONFIDENCE'));
  const structured = stanceWord !== undefined && confidence !== undefined;
  return {
    profile,
    stance: stanceWord ?? 'hold',
    confidence: confidence ?? 0.5,
    structured,
    text: withoutHeaders(raw, ['STANCE', 'CONFIDENCE']).slice(0, MAX_REBUTTAL_CHARS),
  };
}

/** Reads the arbiter's closing lines. `parties` are the profile ids it may side with. */
export function parseVerdict(raw: string, parties: readonly string[]): Verdict {
  const named = lineValue(raw, 'VERDICT')?.toLowerCase();
  const choice = named === undefined ? undefined : parties.find((p) => named.includes(p.toLowerCase()));
  const confidence = readConfidence(lineValue(raw, 'CONFIDENCE'));
  return {
    choice,
    confidence: confidence ?? 0.5,
    structured: named !== undefined && confidence !== undefined,
    text: withoutHeaders(raw, ['VERDICT', 'CONFIDENCE']),
  };
}

/** Weighs the positions of one dispute. `parties` are the profile ids, one position each. */
export function scorePositions(parties: readonly string[], rebuttals: readonly Rebuttal[], verdict?: Verdict): DebateScore {
  const belief = new Map(parties.map((p) => [p, 1 / parties.length]));
  let evidence = 0;
  // `favoured` is believed with weight `c`, every other position with `1 - c`; `power` counts a statement more than once
  const update = (favoured: string, c: number, power = 1) => {
    evidence++;
    for (const [profile, value] of belief) belief.set(profile, value * Math.pow(profile === favoured ? c : 1 - c, power));
  };

  for (const r of rebuttals) {
    if (!r.structured || !belief.has(r.profile)) continue;
    if (r.stance === 'concede') {
      // Sure that the others are right: each other position gains, this one loses
      evidence++;
      for (const [profile, value] of belief) belief.set(profile, value * (profile === r.profile ? 1 - r.confidence : r.confidence));
    } else {
      update(r.profile, r.stance === 'revise' ? 0.5 + (r.confidence - 0.5) / 2 : r.confidence);
    }
  }
  if (verdict?.structured && verdict.choice && belief.has(verdict.choice)) update(verdict.choice, verdict.confidence, 2);

  const total = [...belief.values()].reduce((a, b) => a + b, 0);
  const scores = [...belief].map(([profile, value]) => ({ profile, posterior: Number((value / total).toFixed(4)) })).sort((a, b) => b.posterior - a.posterior);
  const margin = Number(((scores[0]?.posterior ?? 0) - (scores[1]?.posterior ?? 0)).toFixed(4));
  return { scores, evidence, margin, contested: evidence > 0 && margin < CONTESTED_MARGIN };
}
