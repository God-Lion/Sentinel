/**
 * Memory windowing: what a profile is told of the conversation is the part that bears on its task, not all of it. The history in a
 * Context is cut to the latest few entries plus the older ones that resemble the task; what is left out is folded into one short
 * line so the profile knows there was more, and the variables are capped so one pasted document cannot fill the profile's context.
 *
 * Relevance is judged with the router's scorer (embeddings when available, word overlap otherwise). A `summarize` function can
 * replace the folding line with a model-written summary; without one the line is the opening words of what was left out.
 */
import type { RouteScorer } from './scorer.js';
import { trimHistory, type A2AContext, type A2AHistoryEntry } from './types.js';

export interface WindowOptions {
  /** History entries kept in all. Default 8. */
  maxEntries?: number;
  /** The newest entries always kept, relevant or not. Default 3. */
  keepRecent?: number;
  /** Older entries need at least this similarity to the task to be kept. Default 0.1. */
  minRelevance?: number;
  /** Longest a variable's text may be. Default 1000 characters. */
  maxVariableChars?: number;
  /** Replaces the default one-line fold of the entries left out. */
  summarize?: (dropped: readonly A2AHistoryEntry[]) => Promise<string>;
}

const FOLD_PREFIX = 'Earlier in the conversation (summary): ';
const FOLD_CHARS = 400;

/** The opening words of each entry, joined: a cheap, honest summary that invents nothing. */
export function foldEntries(entries: readonly A2AHistoryEntry[]): string {
  const parts = entries.map((e) => `${e.role === 'agent' ? (e.from ?? 'agent') : e.role}: ${e.content.replace(/\s+/g, ' ').trim().slice(0, 80)}`);
  const text = parts.join(' | ');
  return text.length > FOLD_CHARS ? `${text.slice(0, FOLD_CHARS - 1)}…` : text;
}

const capValue = (value: unknown, max: number): unknown => {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}… [shortened]` : value;
  if (value !== null && typeof value === 'object') {
    const text = JSON.stringify(value);
    return text.length > max ? `${text.slice(0, max)}… [shortened]` : value;
  }
  return value;
};

/** The Context a profile should get for a task with this `instruction`. Never throws: any failure leaves the Context as it was. */
export async function windowContext(context: A2AContext, instruction: string, scorer: RouteScorer, options: WindowOptions = {}): Promise<A2AContext> {
  const maxEntries = options.maxEntries ?? 8;
  const keepRecent = Math.min(options.keepRecent ?? 3, maxEntries);
  const minRelevance = options.minRelevance ?? 0.1;
  const maxVar = options.maxVariableChars ?? 1000;

  const variables = Object.fromEntries(Object.entries(context.variables).map(([k, v]) => [k, capValue(v, maxVar)]));

  const history = context.history;
  if (history.length <= keepRecent) return { ...context, variables };

  try {
    const older = history.slice(0, history.length - keepRecent);
    const recent = history.slice(history.length - keepRecent);
    const { scores } = await scorer.score(instruction, older.map((e) => e.content));
    const budget = Math.max(0, maxEntries - keepRecent - 1); // one slot is kept for the fold
    const ranked = older.map((entry, i) => ({ entry, i, score: scores[i] ?? 0 })).sort((a, b) => b.score - a.score || b.i - a.i);
    const keptIdx = new Set(ranked.filter((r) => r.score >= minRelevance).slice(0, budget).map((r) => r.i));
    const kept = older.filter((_, i) => keptIdx.has(i));
    const dropped = older.filter((_, i) => !keptIdx.has(i));

    const windowed: A2AHistoryEntry[] = [];
    if (dropped.length > 0) {
      let summary: string;
      try {
        summary = options.summarize ? await options.summarize(dropped) : foldEntries(dropped);
      } catch {
        summary = foldEntries(dropped);
      }
      windowed.push({ role: 'assistant', content: `${FOLD_PREFIX}${summary}`, at: dropped[0].at });
    }
    windowed.push(...kept, ...recent);
    return { ...context, variables, history: trimHistory(windowed) };
  } catch {
    return { ...context, variables, history: trimHistory(history, maxEntries) };
  }
}
