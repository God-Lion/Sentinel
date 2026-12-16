/**
 * Where a task made on Seraph's behalf belongs: the specialist profile its router picks, so a task made from chat or from Seraph's board
 * lands with the team that can do it instead of on the assistant profile (which has no engineering team).
 *
 *   `@godlion Fix the login page`  the owner names the profile: it is used as said
 *   a clear fit                    the router's choice
 *   two profiles fit about as well the owner is asked (nothing is created until they choose)
 *   no profile fits / no router    the caller keeps its own default profile
 */
import type { A2ARuntime } from './runtime.js';
import { getA2ARuntime } from './state.js';

export type Placement =
  /** `text` is the request without a leading `@profile`. `explicit`: the owner named the profile. */
  | { kind: 'placed'; app: string; text: string; explicit: boolean; reason: string }
  | { kind: 'ask'; question: string; candidates: string[] }
  | { kind: 'none'; text: string; reason: string };

const MENTION = /^@([a-z0-9][a-z0-9_-]*)[\s:,]+([\s\S]+)$/i;

/** A leading `@profile` naming one of `known`: the profile and the request without it. */
export function parseProfileMention(text: string, known: readonly string[]): { profile?: string; rest: string } {
  const match = MENTION.exec(text.trim());
  if (!match) return { rest: text.trim() };
  const profile = known.find((id) => id.toLowerCase() === match[1].toLowerCase());
  return profile ? { profile, rest: match[2].trim() } : { rest: text.trim() };
}

export async function placeTask(text: string, runtime: A2ARuntime | undefined = getA2ARuntime()): Promise<Placement> {
  const request = text.trim();
  if (!runtime) return { kind: 'none', text: request, reason: 'Delegation to other profiles is not available in this process.' };

  const known = runtime.registry().list().map((entry) => entry.id);
  const { profile, rest } = parseProfileMention(request, known);
  if (profile) return { kind: 'placed', app: profile, text: rest, explicit: true, reason: `You asked for ${profile}.` };

  try {
    const decision = await runtime.router.route(request, runtime.contextFor(undefined).trace_id);
    if (decision.outcome === 'route' && decision.chosen) return { kind: 'placed', app: decision.chosen.profile, text: request, explicit: false, reason: decision.reason };
    if (decision.outcome === 'ask_owner') return { kind: 'ask', question: decision.question ?? decision.reason, candidates: decision.candidates.map((c) => c.profile) };
    return { kind: 'none', text: request, reason: decision.reason };
  } catch (err) {
    // A router that fails must not stop a task being made: it stays on the caller's default profile
    return { kind: 'none', text: request, reason: `Routing failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
