/**
 * Settling a disagreement between profiles. When two profiles give conflicting answers to the same question (software engineering says
 * ship it, architecture says the design is not ready), the assistant does not pick one by itself, and does not pass both on as if they
 * agreed. It follows a protocol:
 *
 *   1. the positions are checked (at least two, from different registered profiles, nothing in them that looks like an attack),
 *   2. a third profile that is marked `can_arbitrate` and is not a party (corporate governance, by default) is found,
 *   3. round two, the rebuttal: each party is shown the other positions and says whether it holds, revises or concedes, and how sure it is,
 *   4. the arbiter is shown the positions AND the rebuttals, and weighs them,
 *   5. the stances, the confidences and the arbiter's verdict are weighed together (see debate.ts) into a score per position, and its
 *      recommendation comes back WITH both positions and the scores, never instead of them. It is advice: when the matter is sensitive,
 *      when the scores are too close to call, or when the arbiter cannot be reached or declines, a person decides.
 *
 * Round two is best effort: a party that cannot be reached, that asks for an approval, or whose reply looks like an attack simply has
 * no rebuttal, and its first position stands. `rounds: 1` skips it (the single-shot protocol).
 *
 * Whenever a person is needed, that is written to the audit log as a human-in-the-loop event, with who disagreed and why.
 */
import type { AuditSink } from './audit.js';
import { parseRebuttal, parseVerdict, scorePositions, type PositionScore, type Rebuttal } from './debate.js';
import type { A2ADispatcher } from './dispatcher.js';
import { screenText, screenAll } from './guard.js';
import type { CapabilityRegistry, RegistryEntry } from './registry.js';
import { createTask, type A2AContext, type A2AMessage } from './types.js';

export interface Position {
  profile: string;
  /** What the profile concluded, in its own words. */
  position: string;
}

export interface ArbitrationRequest {
  /** The question both profiles were asked, or the decision that depends on them. */
  question: string;
  positions: readonly Position[];
  context: A2AContext;
  /** A particular arbiter, instead of the first available one. It still may not be a party. */
  arbiter?: string;
  /** 2 (the default) lets each party answer the others before the arbiter weighs in; 1 goes straight to the arbiter. */
  rounds?: 1 | 2;
}

export type ArbitrationOutcome =
  /** A third profile weighed in. `requires_owner_confirmation` says whether a person must still agree. */
  | {
      outcome: 'recommendation';
      arbiter: string;
      recommendation: string;
      requires_owner_confirmation: boolean;
      positions: Position[];
      side_by_side: string;
      /** The rounds that were run: 2 only when at least one party actually answered. */
      rounds: 1 | 2;
      /** What each party said back, in round two. */
      debate: Rebuttal[];
      /** How much each position is believed after the debate, strongest first. Empty when nobody said how sure they were. */
      scores: PositionScore[];
      /** The evidence did not separate the positions clearly, so the owner is asked to confirm. */
      contested: boolean;
    }
  /** A person has to decide: why, and both positions laid out. */
  | { outcome: 'human'; reason: string; positions: Position[]; side_by_side: string; debate: Rebuttal[]; scores: PositionScore[] }
  /** The request itself was refused. */
  | { outcome: 'refused'; reason: string };

export interface ArbitratorOptions {
  dispatcher: Pick<A2ADispatcher, 'send' | 'circuitState'>;
  registry: () => CapabilityRegistry;
  audit?: AuditSink;
  /** Rounds when a request does not say: 2. */
  rounds?: 1 | 2;
}

const MAX_POSITION_CHARS = 1500;

export function sideBySide(positions: readonly Position[]): string {
  return positions.map((p) => `**${p.profile}** says:\n${p.position}`).join('\n\n---\n\n');
}

const MAX_REPLY_CHARS = 4000;

/**
 * What a profile said, in full. The reply's `summary` is the dispatcher's one-line, 300-character digest (line breaks gone, so a trailing
 * STANCE or VERDICT line would not survive it); the profile's whole text is `output.summary`.
 */
const textOf = (reply: Extract<A2AMessage, { kind: 'result' }>): string => {
  const output = reply.payload.output as { summary?: unknown } | string | null | undefined;
  const full = typeof output === 'object' && output !== null && typeof output.summary === 'string' ? output.summary : undefined;
  const text = full ?? reply.payload.summary ?? (typeof output === 'string' ? output : JSON.stringify(output));
  return text.slice(0, MAX_REPLY_CHARS);
};

export class Arbitrator {
  constructor(private readonly options: ArbitratorOptions) {}

  private note(request: ArbitrationRequest, kind: 'arbitration' | 'hitl', reason: string, detail: Record<string, unknown>, target?: string): void {
    this.options.audit?.record({ trace_id: request.context.trace_id, kind, actor: 'assistant', target, reason, detail });
  }

  /** Round two: every party answers the other positions. A party that cannot is left out, and its first position stands. */
  private async rebuttals(request: ArbitrationRequest, positions: readonly Position[], skipped: string[]): Promise<Rebuttal[]> {
    // Pre-screen all initial positions with screenAll before spinning up rebuttal tasks to avoid wasting token bandwidth
    const eligiblePositions = positions.filter((own) => {
      const screen = screenAll([own.position]);
      if (screen.verdict !== 'clean') {
        skipped.push(`${own.profile}: initial position was flagged (${screen.verdict}) as prompt injection / instructional text; disqualified from rebuttals`);
        return false;
      }
      return true;
    });

    if (eligiblePositions.length < 2) {
      return [];
    }

    const answers = await Promise.all(
      eligiblePositions.map(async (own): Promise<Rebuttal | undefined> => {
        const others = eligiblePositions.filter((p) => p.profile !== own.profile);
        const task = createTask({
          sender: 'assistant',
          recipient: own.profile,
          context: request.context,
          instruction: [
            'Another profile disagrees with your answer to the same question. Read its position and say whether you still hold yours. Begin your reply with exactly these two lines:',
            'STANCE: hold | revise | concede\nCONFIDENCE: <0-100, how sure you are that the position you end up with is the right one to follow>',
            'Then give your reasons in at most 120 words. Concede only if the other position is better; do not split the difference to be agreeable.',
            `Question: ${request.question}`,
            `Your position: ${own.position}`,
            ...others.map((p) => `Position of ${p.profile}: ${p.position}`),
          ].join('\n\n'),
          expected_output: 'STANCE and CONFIDENCE lines, then at most 120 words of reasons.',
        });
        let reply: A2AMessage;
        try {
          reply = await this.options.dispatcher.send(task);
        } catch (error) {
          skipped.push(`${own.profile}: ${error instanceof Error ? error.message : 'failed'}`);
          return undefined;
        }
        if (reply.kind !== 'result') {
          skipped.push(`${own.profile}: ${reply.kind === 'error' ? reply.payload.message : 'needs an answer from the owner first'}`);
          return undefined;
        }
        const text = textOf(reply);
        if (screenText(text).verdict === 'blocked') {
          skipped.push(`${own.profile}: its reply looked like an attempt to give instructions, so it was dropped`);
          return undefined;
        }
        return parseRebuttal(own.profile, text);
      }),
    );
    return answers.filter((a): a is Rebuttal => a !== undefined);
  }

  async resolve(request: ArbitrationRequest): Promise<ArbitrationOutcome> {
    const registry = this.options.registry();
    const parties = [...new Set(request.positions.map((p) => p.profile))];
    const positions: Position[] = request.positions.map((p) => ({ profile: p.profile, position: p.position.trim().slice(0, MAX_POSITION_CHARS) }));
    const refuse = (reason: string): ArbitrationOutcome => {
      this.note(request, 'arbitration', reason, { outcome: 'refused', parties });
      return { outcome: 'refused', reason };
    };

    // ---- 1. the request ----
    if (parties.length < 2) return refuse('Arbitration needs positions from at least two different profiles.');
    const unknown = parties.filter((p) => !registry.has(p));
    if (unknown.length > 0) return refuse(`Not registered profiles: ${unknown.join(', ')}.`);
    if (positions.some((p) => p.position === '')) return refuse('Every position needs its text.');
    if (screenAll([request.question, ...positions.map((p) => p.position)]).verdict === 'blocked') {
      return refuse('The question or a position contains text that looks like an attempt to give instructions to the agents, so it was not passed on.');
    }

    const partyEntries = parties.map((p) => registry.get(p) as RegistryEntry);
    const sensitive = partyEntries.some((e) => e.access.sensitive) || request.context.constraints.classification === 'confidential';
    let debate: Rebuttal[] = [];
    let scores: PositionScore[] = [];
    const human = (reason: string): ArbitrationOutcome => {
      this.note(request, 'hitl', reason, { parties, sensitive });
      this.note(request, 'arbitration', reason, { outcome: 'human', parties, scores });
      return { outcome: 'human', reason, positions, side_by_side: sideBySide(positions), debate, scores };
    };

    // ---- 2. the arbiter ----
    let arbiter: RegistryEntry | undefined;
    if (request.arbiter) {
      arbiter = registry.get(request.arbiter);
      if (!arbiter) return refuse(`The arbiter "${request.arbiter}" is not a registered profile.`);
      if (parties.includes(arbiter.id)) return refuse('A profile cannot arbitrate its own disagreement.');
    } else {
      arbiter = registry.list().find((e) => e.can_arbitrate && !parties.includes(e.id) && this.options.dispatcher.circuitState(e.id) === 'closed');
    }
    // Nobody to weigh them, so no point spending a round on rebuttals
    if (!arbiter) return human('No third profile is available to arbitrate, so the owner has to decide.');

    // ---- 3. round two: the rebuttals ----
    const skipped: string[] = [];
    if ((request.rounds ?? this.options.rounds ?? 2) === 2) debate = await this.rebuttals(request, positions, skipped);
    const rounds: 1 | 2 = debate.length > 0 ? 2 : 1;
    const first = scorePositions(parties, debate);
    scores = first.evidence > 0 ? first.scores : [];

    // ---- 4. the arbiter weighs positions and rebuttals ----
    const task = createTask({
      sender: 'assistant',
      recipient: arbiter.id,
      context: request.context,
      instruction: [
        'Two profiles reached conflicting positions on the same question. Weigh them and recommend which to follow, or a way to reconcile them. Say what each gets right, what would change your mind, and what you could not judge.',
        `Question: ${request.question}`,
        ...positions.map((p, i) => `Position ${i + 1} (${p.profile}): ${p.position}`),
        ...debate.map((r) => `Rebuttal from ${r.profile} (${r.structured ? `${r.stance}, ${Math.round(r.confidence * 100)}% sure` : 'no stance stated'}): ${r.text}`),
        `End your reply with exactly these two lines: VERDICT: <${parties.join(' | ')} | reconcile>\nCONFIDENCE: <0-100>`,
      ].join('\n\n'),
      expected_output: 'A recommendation with reasons, the conditions under which the other position would be right, then the VERDICT and CONFIDENCE lines.',
    });
    const reply = await this.options.dispatcher.send(task);

    // ---- 5. what came back ----
    if (reply.kind === 'result') {
      const verdict = parseVerdict(textOf(reply), parties);
      const score = scorePositions(parties, debate, verdict);
      scores = score.evidence > 0 ? score.scores : [];
      const requiresOwner = sensitive || score.contested;
      const recommendation = verdict.text || textOf(reply);
      this.note(request, 'arbitration', `${arbiter.id} recommended`, { outcome: 'recommendation', arbiter: arbiter.id, parties, requires_owner_confirmation: requiresOwner, rounds, scores, contested: score.contested, skipped }, arbiter.id);
      if (sensitive) this.note(request, 'hitl', 'sensitive matter: the owner confirms the arbiter\'s recommendation', { parties, arbiter: arbiter.id });
      else if (score.contested) this.note(request, 'hitl', 'the debate did not settle the question: the owner confirms the arbiter\'s recommendation', { parties, arbiter: arbiter.id, scores });
      return { outcome: 'recommendation', arbiter: arbiter.id, recommendation, requires_owner_confirmation: requiresOwner, positions, side_by_side: sideBySide(positions), rounds, debate, scores, contested: score.contested };
    }
    if (reply.kind === 'clarification') return human(`${arbiter.id} could not decide without more input or an approval: ${reply.payload.questions.join(' ')}`);
    return human(`${arbiter.id} could not be reached or declined (${reply.kind === 'error' ? reply.payload.message : 'no answer'}), so the owner has to decide.`);
  }
}
