/**
 * Has the small model read the start of a spoken prompt before the first question is asked.
 *
 * Llama 1B reads about 80 tokens a second, so the persona, the rules and the base snapshot cost several seconds before its first word,
 * unless its server already holds them (see `chat_prompt.ts`). A spoken question's prompt starts with exactly that text, so sending it
 * once when a voice session opens (asking for one token back) means the first question of the session is answered from the cache like
 * the following ones, and the model is loaded into memory by the time anyone speaks. Never throws: a model that is not there is left alone.
 */
import { createHash } from 'node:crypto';
import { SECONDARY_SLM_MODEL } from '../config/env.js';
import { buildBaseSnapshot, voiceSecondarySystem } from './chat_prompt.js';
import { recordChatStage } from './chat_metrics.js';
import { getAssistantProfileContext } from './identity.js';
import { SYSTEM_PROMPT as CLASSIFIER_PROMPT } from './intent_classifier.js';
import { callOllama, isSecondaryModelAvailable, voiceUsesPrimary } from './slm_dispatcher.js';
import { snapshotBudget } from './system_snapshot.js';

/** Whether spoken questions go to the small local model first (the only one this primes). */
export function voicePrimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|off|false|no)$/i.test(env.PIPELINE_VOICE_PRIME?.trim() ?? '')) return false;
  if (voiceUsesPrimary(env)) return false;
  if ((env.VOICE_SLM_PROVIDER ?? 'ollama') !== 'ollama') return false;
  const model = env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  return Boolean(model) && !/^(off|false|0|none)$/i.test(model);
}

/** The system message a spoken question will begin with. */
export function voiceSystemMessage(): string {
  return voiceSecondarySystem({ persona: getAssistantProfileContext(), base: buildBaseSnapshot({ budgetChars: snapshotBudget('voice') }) });
}

/** What the model last read, and when: the server drops a model that nobody has asked anything for five minutes. */
let lastPrimed: { hash: string; at: number } | undefined;
let priming = false;
const REPRIME_AFTER_MS = 3 * 60_000;

/** Forgets what was read (for tests, and a model server that was restarted). */
export function resetVoicePrimer(): void {
  lastPrimed = undefined;
  priming = false;
}

/**
 * Sends it. Resolves to whether the model read it. With `ifChanged` (after a spoken turn) nothing is sent when the model already holds this
 * very prompt: when a task was made or the board moved, the snapshot at the end of the system message is new, and the next question would
 * otherwise wait for the model to read it (past the first-word deadline, on a busy CPU).
 */
export async function primeVoiceModel(signal?: AbortSignal, options: { ifChanged?: boolean } = {}): Promise<boolean> {
  if (!voicePrimingEnabled()) return false;
  if (priming) return false;
  const started = performance.now();
  const system = voiceSystemMessage();
  const hash = createHash('sha1').update(system).digest('hex');
  if (options.ifChanged && lastPrimed?.hash === hash && Date.now() - lastPrimed.at < REPRIME_AFTER_MS) return false;
  priming = true;
  try {
    if (!(await isSecondaryModelAvailable())) return false;
    await callOllama(
      [
        { role: 'system', content: system },
        { role: 'user', content: 'Ready?' },
      ],
      { lane: 'background', maxTokens: 1, temperature: 0, timeoutMs: 120_000, ...(signal && { signal }) }
    );
    // And the classifier's: it runs on the same model before every spoken message that no rule settles
    await callOllama(
      [
        { role: 'system', content: CLASSIFIER_PROMPT },
        { role: 'user', content: 'Message:\n"""\nhello\n"""' },
      ],
      { lane: 'background', maxTokens: 1, temperature: 0, timeoutMs: 120_000, ...(signal && { signal }) }
    );
    recordChatStage('voice:prime', performance.now() - started);
    lastPrimed = { hash, at: Date.now() };
    return true;
  } catch {
    return false;
  } finally {
    priming = false;
  }
}
