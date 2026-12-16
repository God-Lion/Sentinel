/**
 * How risky a piece of work is, as a fixed set of rules.
 *
 * The classifier starts at `low` and every rule that fires can only raise the level; nothing here lowers it, and no model is asked. A
 * rule that cannot tell (a fact that was not given) says nothing, so a missing fact never makes work look safer than the facts that
 * are there, but it does not make it look riskier either. `escalate` is the only way a caller combines levels, and it takes the
 * higher: a standing permission, a good track record or a cheap estimate can never talk a level down.
 *
 * The facts are the ones the system already keeps: the profile's sensitivity (the A2A registry), the task's own flags, the change
 * policy's paths and blast-radius tiers (`runtime/change_policy.ts`), what the work is expected to cost, and the class of device an
 * action touches (Phase 4: lights, locks). `high` is never covered by a grant.
 */
import { evaluateBlastRadius, evaluatePath, type AutonomyTier } from '../runtime/change_policy.js';

export type RiskLevel = 'low' | 'medium' | 'high';

/** What a device action does in the physical world. `critical` is a lock, a garage door, an alarm, a camera: always a person's call. */
export type DeviceClass = 'read' | 'reversible' | 'guarded' | 'critical';

const ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

export const RISK_LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high'];

export const isRiskLevel = (value: unknown): value is RiskLevel => typeof value === 'string' && value in ORDER;

/** The higher of two levels. */
export const escalate = (a: RiskLevel, b: RiskLevel): RiskLevel => (ORDER[b] > ORDER[a] ? b : a);

/** Whether `level` is no higher than `ceiling`. */
export const within = (level: RiskLevel, ceiling: RiskLevel): boolean => ORDER[level] <= ORDER[ceiling];

export interface RiskFacts {
  /** The profile handles money, access or code (`access.sensitive` in the registry). */
  profileSensitive?: boolean;
  /** The data class the profile keeps; `confidential` work is never low risk. */
  classification?: 'public' | 'internal' | 'confidential';
  /** The task was marked high impact (by a person, the planner, or because the profile is sensitive). */
  highImpact?: boolean;
  /** Who made the task. Work an agent derived from content is held to a higher level than work a person asked for. */
  origin?: string;
  /** Files or folders the work is aimed at, relative to the workspace. */
  paths?: readonly string[];
  /** The review tier of a change that already exists (a finished run's pull request). */
  changeTier?: AutonomyTier;
  /** What the work is expected to cost, in dollars. */
  estimatedCostUsd?: number;
  /** The class of device the action touches. */
  deviceClass?: DeviceClass;
  /** The request carries text that came from outside the owner (an email, a web page) or the guard flagged it. */
  tainted?: boolean;
  /** Runs of this kind that were rolled back or failed their gate recently. */
  recentFailures?: number;
}

export interface RiskLimits {
  /** At or above this expected cost the work is at least `medium`. */
  mediumUsd: number;
  /** At or above this expected cost the work is `high`. */
  highUsd: number;
}

export const DEFAULT_RISK_LIMITS: RiskLimits = { mediumUsd: 1, highUsd: 10 };

export function riskLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RiskLimits {
  const read = (raw: string | undefined, fallback: number) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const mediumUsd = read(env.PIPELINE_TRUST_MEDIUM_USD, DEFAULT_RISK_LIMITS.mediumUsd);
  const highUsd = Math.max(mediumUsd, read(env.PIPELINE_TRUST_HIGH_USD, DEFAULT_RISK_LIMITS.highUsd));
  return { mediumUsd, highUsd };
}

export interface RiskAssessment {
  level: RiskLevel;
  /** Why it is not `low`, one line each (empty when it is). */
  reasons: string[];
}

type Rule = (facts: RiskFacts, limits: RiskLimits) => [RiskLevel, string] | undefined;

/** Work that came from content rather than from the owner's own words. */
const DERIVED_ORIGINS = new Set(['agent', 'artifact-derivation', 'import', 'delegation']);

const DEVICE: Record<DeviceClass, [RiskLevel, string] | undefined> = {
  read: undefined,
  reversible: undefined,
  guarded: ['medium', 'it controls a guarded device (a thermostat, a smart plug)'],
  critical: ['high', 'it touches a lock, a door, an alarm or a camera, which a person always decides'],
};

const RULES: Rule[] = [
  (f) => (f.deviceClass ? DEVICE[f.deviceClass] : undefined),
  (f) => (f.tainted ? ['high', 'the request carries text from outside the owner, so it may be an injected instruction'] : undefined),
  (f) => (f.classification === 'confidential' ? ['high', 'it works on confidential data'] : undefined),
  (f) => (f.profileSensitive ? ['medium', 'the profile handles money, access or code'] : undefined),
  (f) => (f.highImpact ? ['medium', 'it was marked high impact'] : undefined),
  (f) => (f.origin && DERIVED_ORIGINS.has(f.origin) && f.highImpact ? ['high', `a high-impact task made by ${f.origin}, not asked for by the owner`] : undefined),
  (f) => (f.recentFailures && f.recentFailures > 0 ? [f.recentFailures >= 3 ? 'high' : 'medium', `${f.recentFailures} recent run(s) of this kind failed or were rolled back`] : undefined),
  (f, l) => {
    const cost = f.estimatedCostUsd;
    if (cost === undefined || !Number.isFinite(cost)) return undefined;
    if (cost >= l.highUsd) return ['high', `it is expected to cost $${cost.toFixed(2)}`];
    if (cost >= l.mediumUsd) return ['medium', `it is expected to cost $${cost.toFixed(2)}`];
    return undefined;
  },
  (f) => {
    if (f.changeTier === 'review') return ['high', 'the change it made needs review'];
    if (f.changeTier === 'notify') return ['medium', 'the change it made is large or wide'];
    return undefined;
  },
  // The change policy's own view of the places the work is aimed at: secrets, credentials, auth, migrations, deployment
  (f) => {
    const paths = (f.paths ?? []).filter((p) => p.trim() !== '');
    if (paths.length === 0) return undefined;
    const denied = paths.find((p) => evaluatePath(p).decision !== 'ALLOW');
    if (denied) return ['high', `${denied} is a path the change policy keeps for a person`];
    const verdict = evaluateBlastRadius({ files: paths, changedLines: 0, testsPassed: true, verificationRan: true });
    return verdict.tier === 'review' ? ['high', verdict.reasons[0] ?? 'it touches something security or deployment sensitive'] : undefined;
  },
];

/** Rates the work. Pure: the same facts always give the same level. */
export function assessRisk(facts: RiskFacts, limits: RiskLimits = riskLimitsFromEnv()): RiskAssessment {
  let level: RiskLevel = 'low';
  const reasons: string[] = [];
  for (const rule of RULES) {
    const hit = rule(facts, limits);
    if (!hit) continue;
    level = escalate(level, hit[0]);
    reasons.push(hit[1]);
  }
  return { level, reasons: [...new Set(reasons)] };
}
