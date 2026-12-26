/**
 * Intent routing: which profile (and, when one agent is clearly the right one, which agent) fits a request, judged on meaning
 * and not on a keyword list. The router compares the request with what each registry entry says it can do (summary,
 * capabilities, example requests) through a `RouteScorer`, turns the similarities into a confidence, and decides:
 *
 *   route      one profile is clearly the best fit (confident, and no other profile close behind): send it there
 *   ask_owner  the fit is uncertain (too close to call, or too weak): put a question to the owner instead of guessing, or, when the
 *              request has several parts, split it and route each part
 *   no_match   nothing in the registry resembles the request: the assistant handles it itself, or says so
 *
 * The confidence is the share the best profile gets when the similarities are turned into a probability (a softmax), so it
 * falls when two profiles are close and when the best one is barely related, whatever scale the scorer works on. `calibration`
 * holds each scorer's own numbers; the defaults suit TF-IDF and a typical embedding model and are meant to be tuned.
 *
 * The router decides nothing about *how* to carry out the request: a request that spans profiles (write the report, then make
 * the visuals) comes back with the near-ties in `candidates`, and the coordinator splits it into tasks.
 */
import type { AuditSink } from './audit.js';
import type { CapabilityRegistry, RegistryEntry } from './registry.js';
import type { RouteScorer } from './scorer.js';
import { isLayaShadowEnabled, scheduleLayaShadow } from '../laya/shadow.js';

export interface RouteCandidate {
  profile: string;
  score: number;
  /** The agent that matched best, when it matched clearly better than the profile as a whole. */
  agent?: string;
  /** The capabilities of the profile that the request shares words or meaning with, for the reason. */
  capabilities: string[];
}

export type RouteOutcome = 'route' | 'ask_owner' | 'no_match';

export interface RoutingDecision {
  outcome: RouteOutcome;
  /** The best candidate, present for `route` and `ask_owner`. */
  chosen?: RouteCandidate;
  /** Share of the probability the best profile gets, 0 to 1. */
  confidence: number;
  /** Best first; only profiles whose score is within `nearTieRatio` of the best, plus the best itself. */
  candidates: RouteCandidate[];
  /** More than one profile fits about as well: the request may span profiles. */
  ambiguous: boolean;
  scorer: string;
  /** The preferred scorer failed and a weaker one was used. */
  degraded: boolean;
  /** What to tell the owner or the log, in words. */
  reason: string;
  /** Only for `ask_owner`: the question to put to the owner. */
  question?: string;
}

export interface ScorerCalibration {
  /** Below this best similarity nothing is considered related. */
  minScore: number;
  /** Softmax temperature: smaller makes the best profile's lead count for more. */
  temperature: number;
}

export interface RouterOptions {
  /** Confidence needed to route without asking. Default 0.5. */
  threshold?: number;
  /** A candidate within this fraction of the best score counts as a near tie. Default 0.8. */
  nearTieRatio?: number;
  maxCandidates?: number;
  calibration?: Record<string, ScorerCalibration>;
  audit?: AuditSink;
}

export const DEFAULT_CALIBRATION: Record<string, ScorerCalibration> = {
  lexical: { minScore: 0.08, temperature: 0.1 },
  embedding: { minScore: 0.3, temperature: 0.05 },
};
const FALLBACK_CALIBRATION: ScorerCalibration = DEFAULT_CALIBRATION.lexical;

/** What the scorer reads for one registry entry. */
function profileText(entry: RegistryEntry): string {
  return [entry.summary, entry.capabilities.join(' ').replaceAll('-', ' '), ...entry.examples].join('. ');
}

function agentText(agent: RegistryEntry['agents'][number]): string {
  return `${agent.name.replaceAll('-', ' ')}. ${agent.capabilities.join(' ').replaceAll('-', ' ')}`;
}

export class SemanticRouter {
  private readonly threshold: number;
  private readonly nearTieRatio: number;
  private readonly maxCandidates: number;
  private readonly calibration: Record<string, ScorerCalibration>;

  constructor(
    private readonly registry: () => CapabilityRegistry,
    private readonly scorer: RouteScorer,
    private readonly options: RouterOptions = {},
  ) {
    this.threshold = options.threshold ?? 0.5;
    this.nearTieRatio = options.nearTieRatio ?? 0.8;
    this.maxCandidates = options.maxCandidates ?? 4;
    this.calibration = { ...DEFAULT_CALIBRATION, ...options.calibration };
  }

  /** `traceId` ties the decision to the owner request in the audit log. */
  async route(request: string, traceId?: string): Promise<RoutingDecision> {
    const decision = await this.decide(request.trim());
    try {
      if (isLayaShadowEnabled(process.env)) {
        scheduleLayaShadow({
          system: 'semantic_router',
          schemaName: 'routing_recommendation',
          text: request.trim(),
          production: {
            value: decision.chosen?.profile ?? decision.outcome,
            confidence: decision.confidence,
          },
          ...(traceId ? { traceId } : {}),
        });
      }
    } catch {
      // Shadow mode never affects routing.
    }
    if (traceId) {
      this.options.audit?.record({
        trace_id: traceId,
        kind: 'routing_decision',
        actor: 'assistant',
        ...(decision.chosen && { target: decision.chosen.profile }),
        reason: decision.reason,
        detail: {
          outcome: decision.outcome,
          confidence: Number(decision.confidence.toFixed(3)),
          scorer: decision.scorer,
          degraded: decision.degraded,
          ambiguous: decision.ambiguous,
          candidates: decision.candidates.map((c) => ({ profile: c.profile, agent: c.agent, score: Number(c.score.toFixed(3)) })),
        },
      });
    }
    return decision;
  }

  private async decide(request: string): Promise<RoutingDecision> {
    const entries = this.registry().list();
    if (request === '' || entries.length === 0) {
      return this.noMatch('none', false, entries.length === 0 ? 'The registry has no profiles to route to.' : 'The request is empty.');
    }

    // One document per profile, then one per agent: a profile is as good as its own text or its best agent
    const documents: string[] = [];
    const owners: Array<{ entry: RegistryEntry; agent?: RegistryEntry['agents'][number] }> = [];
    for (const entry of entries) {
      documents.push(profileText(entry));
      owners.push({ entry });
      for (const agent of entry.agents) {
        documents.push(agentText(agent));
        owners.push({ entry, agent });
      }
    }

    const result = await this.scorer.score(request, documents);
    // `result.scorer` is the scorer that actually answered (a fallback after a failure), and these are its numbers
    const actual = this.calibration[result.scorer] ?? FALLBACK_CALIBRATION;

    // A profile is as good as its own text or its best agent; the agent is named only when it is clearly the better match
    const best = new Map<string, RouteCandidate>();
    const profileScores = new Map<string, number>();
    const agentBest = new Map<string, { agent: string; score: number; capabilities: string[] }>();
    result.scores.forEach((score, i) => {
      const { entry, agent } = owners[i];
      if (!agent) {
        profileScores.set(entry.id, score);
      } else if (score > (agentBest.get(entry.id)?.score ?? -1)) {
        agentBest.set(entry.id, { agent: agent.name, score, capabilities: agent.capabilities });
      }
    });
    for (const entry of entries) {
      const own = profileScores.get(entry.id) ?? 0;
      const agent = agentBest.get(entry.id);
      const candidate: RouteCandidate = { profile: entry.id, score: Math.max(own, agent?.score ?? 0), capabilities: [] };
      if (agent && agent.score >= actual.minScore && agent.score >= own * 1.15) {
        candidate.agent = agent.agent;
        candidate.capabilities = agent.capabilities;
      }
      best.set(entry.id, candidate);
    }

    const ranked = [...best.values()].sort((a, b) => b.score - a.score || a.profile.localeCompare(b.profile));
    const top = ranked[0];
    if (top.score < actual.minScore) {
      return this.noMatch(result.scorer, result.degraded, `Nothing in the registry resembles this request (best similarity ${top.score.toFixed(2)}, needs ${actual.minScore}).`);
    }

    const total = ranked.reduce((sum, c) => sum + Math.exp((c.score - top.score) / actual.temperature), 0);
    const confidence = 1 / total;
    const candidates = ranked.filter((c, i) => i === 0 || (c.score >= top.score * this.nearTieRatio && c.score >= actual.minScore)).slice(0, this.maxCandidates);
    for (const c of candidates) {
      if (c.capabilities.length === 0) c.capabilities = this.registry().get(c.profile)?.capabilities.slice(0, 3) ?? [];
    }
    const ambiguous = candidates.length > 1;
    const base = { chosen: top, confidence, candidates, ambiguous, scorer: result.scorer, degraded: result.degraded };

    // A near tie is never routed on confidence alone: the request may span profiles (the coordinator splits it) or be unclear (the owner is asked)
    if (confidence >= this.threshold && !ambiguous) {
      return { ...base, outcome: 'route', reason: `${top.profile} fits best (confidence ${confidence.toFixed(2)})${top.agent ? `, and ${top.agent} in particular` : ''}.` };
    }
    const names = candidates.map((c) => c.profile);
    const question =
      names.length > 1
        ? `This could be handled by ${names.join(' or ')}. Which did you mean, or can you say more about what you need?`
        : `I'm not sure ${top.profile} is the right fit. Can you say more about what you need?`;
    return { ...base, outcome: 'ask_owner', reason: `Confidence ${confidence.toFixed(2)} is below ${this.threshold}: ${names.join(', ')} are too close to call or too weakly related.`, question };
  }

  private noMatch(scorer: string, degraded: boolean, reason: string): RoutingDecision {
    return { outcome: 'no_match', confidence: 0, candidates: [], ambiguous: false, scorer, degraded, reason };
  }
}
