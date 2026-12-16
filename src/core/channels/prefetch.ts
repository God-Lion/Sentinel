/**
 * Speculative context prefetching.
 *
 * Runs hippocampus context assembly concurrently with intent classification to minimize perceived chat latency.
 */
import { hippocampus, selectLobesForQuery, type CognitiveContext } from '../memory/hippocampus.js';

/** Memory-related lobe names — skipped for voice small-talk where latency matters most and memory adds nothing. */
const MEMORY_LOBES = new Set(['memory', 'notes', 'semantic']);

/** True when the text has no memory-relevant keywords and no task mention (so the memory lobe costs latency without value). */
function isSmallTalk(text: string): boolean {
  return !/\b(?:remember|memor(?:y|ies)|notes?|prefer\w*|knows?|recall|told you|artifact|lesson|directive|TASK-)\b/i.test(text);
}

/**
 * Speculatively starts hippocampus context assembly while intent classification is in flight.
 * Uses the same lobe-selection heuristic as `readTurn` so the prefetched result is ready to use directly.
 *
 * @param deadlineAt - Optional epoch ms deadline; the timeout is capped so the fetch finishes before it.
 * @param voice      - When true and the text is small-talk, memory lobes are skipped to hit the voice latency target.
 */
export function speculativePrefetch(text: string, deadlineAt?: number, voice = false): Promise<CognitiveContext | undefined> {
  const taskId = text.match(/\b(TASK-[A-Z0-9]+)\b/i)?.[1];
  let lobes = selectLobesForQuery(text, { taskId });
  // Voice small-talk: the memory lobe costs ~200 ms that the voice latency budget cannot afford, and greetings / status
  // questions have nothing to recall anyway. Skip it; readTurn can still do a targeted fetch if classification says otherwise.
  if (voice && !taskId && isSmallTalk(text)) {
    lobes = lobes.filter((l) => !MEMORY_LOBES.has(l));
  }
  const timeoutMs = deadlineAt
    ? Math.min(800, Math.max(100, deadlineAt - Date.now()))
    : 800;
  return hippocampus
    .assembleContext({ text, lobes, ...(taskId && { taskId }), timeoutMs })
    .catch(() => undefined);
}
