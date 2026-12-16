/**
 * Deciding by a word: the owner says (or types) "approve", "reject" or "extend", and what waits for them is settled.
 *
 * The phrases are matched by rules, before any model sees the message, and they are strict on purpose: they must be the whole message
 * ("yes, go ahead"; "extend 5"), the sender must be the owner (`owner.ts`), and something must actually be waiting. If nothing waits the
 * words were not about this, and the message goes on as any other: a "go ahead" in an ordinary conversation is not an approval.
 * A spoken decision settles at most what a voice may settle (see `owner.ts`); anything riskier is handed back to the app.
 */
import { isOwner, routeOf, type Sender } from './owner.js';
import type { TrustService } from './service.js';

const LEAD = String.raw`(?:(?:ok(?:ay)?|yes|yeah|yep|sure|please|alright)[\s,]+)*`;
const THAT = String.raw`(?:\s+(?:it|that|this|the (?:task|run|request|one)))?`;
const TAIL = String.raw`(?:[\s,]+(?:please|now|thanks|thank you))?[\s.!]*$`;

const APPROVE = new RegExp(`^${LEAD}(?:approve(?:d)?|go ahead|do it|sign off|confirm|go for it)${THAT}${TAIL}`, 'i');
const REJECT = new RegExp(String.raw`^${LEAD}(?:no[\s,]+)?(?:reject|deny|decline|veto|don'?t (?:do it|approve|go ahead)|do not (?:do it|approve)|stop it)${THAT}${TAIL}`, 'i');
const EXTEND = new RegExp(String.raw`^${LEAD}extend(?:\s+(?:the|today'?s))*(?:\s+budget)?(?:\s+by)?(?:\s+\$?(\d+(?:\.\d+)?))?(?:\s*(?:dollars?|usd|bucks))?${TAIL}`, 'i');

export interface TrustMessage extends Sender {
  text: string;
  /** The message was spoken. */
  voice?: boolean;
}

/** What to say back when `text` is the owner settling something that waits, or undefined when the message is for someone else. */
export function handleTrustMessage(trust: TrustService | undefined, message: TrustMessage, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!trust || !isOwner(message, env)) return undefined;
  const text = message.text.trim();
  if (!text || text.length > 80 || text.startsWith('/')) return undefined;
  const route = routeOf(message);

  if (APPROVE.test(text)) {
    const result = trust.decideQuick('APPROVED', route);
    return result.handled ? result.message : undefined;
  }
  if (REJECT.test(text)) {
    const result = trust.decideQuick('REJECTED', route);
    return result.handled ? result.message : undefined;
  }
  const extend = EXTEND.exec(text);
  if (extend) return trust.extendBudget(extend[1] ? Number(extend[1]) : undefined, route).message;
  return undefined;
}

/** `/trust`: what waits, and what is in force, in a few lines. */
export function describeTrust(trust: TrustService): string {
  const pending = trust.pending();
  const lines: string[] = [];
  if (pending.gates.length === 0 && !pending.budget) lines.push('Nothing is waiting for you.');
  for (const gate of pending.gates) lines.push(`Waiting: ${gate.id} "${gate.title}" (${gate.app}, ${gate.risk} risk). /approve ${gate.id} or /reject ${gate.id}`);
  if (pending.budget) lines.push(`Waiting: more budget for today (+$${pending.budget.amountUsd}). /extend ${pending.budget.amountUsd}`);
  const active = trust.grants().filter((g) => g.active);
  if (active.length === 0) lines.push('No standing permissions are in force. They are made in the app.');
  for (const g of active) {
    lines.push(`In force: ${g.id} ${g.profile}${g.keywords.length ? ` (${g.keywords.join(', ')})` : ''}, up to ${g.maxRisk} risk, $${g.remainingUsd} of $${g.dailyBudgetUsd} left today, until ${new Date(g.expiresAt).toLocaleDateString()}.`);
  }
  return lines.join('\n');
}
