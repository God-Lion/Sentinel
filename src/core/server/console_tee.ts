/**
 * Mirrors the process console into the daily log file.
 *
 * Much of what the server prints (agent tool calls, provider retries and fallbacks, the SLM dispatcher, the
 * thalamus, model routing, self-improvement) goes straight to `console.*` and never reaches the log writer, so the
 * terminal showed things the file did not. `captureConsole` keeps printing as before and also records each call.
 * A leading `[Tag]` becomes the component (`[Retry] waiting` is `[Retry] waiting`), anything else is `Console`.
 */
import { format } from 'node:util';
import { LOG_WRITE_FAILED_PREFIX, type DailyLogWriter } from './log_writer.js';

type ConsoleMethod = 'log' | 'info' | 'debug' | 'warn' | 'error';

const LEVELS: Record<ConsoleMethod, string> = { log: 'info', info: 'info', debug: 'debug', warn: 'warn', error: 'error' };
const METHODS = Object.keys(LEVELS) as ConsoleMethod[];
const TAG = /^\s*\[([^\]\r\n]{1,40})\]\s*/;

/** Splits `[Retry] waiting 5s` into its component and message; untagged text belongs to `Console`. */
export function splitConsoleLine(text: string): { component: string; message: string } {
  const tagged = TAG.exec(text);
  if (!tagged) return { component: 'Console', message: text.trim() };
  return { component: tagged[1], message: text.slice(tagged[0].length).trim() };
}

/** Starts mirroring; the returned function stops it, leaving any later patch of `console` alone. */
export function captureConsole(writer: DailyLogWriter, target: Console = console): () => void {
  const originals = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  const patched = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  let inside = false;

  for (const method of METHODS) {
    const original = target[method].bind(target) as (...args: unknown[]) => void;
    const wrapper = (...args: unknown[]) => {
      original(...args);
      if (inside) return;
      inside = true;
      try {
        const text = format(...args);
        if (!text.trim() || text.includes(LOG_WRITE_FAILED_PREFIX)) return;
        const { component, message } = splitConsoleLine(text);
        // The code that printed this may have written the same line to the file itself (AutoHeal does)
        if (!message || writer.wasRecentlyWritten(component, message)) return;
        writer.write({ level: LEVELS[method], component, message });
      } catch {
        // mirroring is best effort and must never break the call that logged
      } finally {
        inside = false;
      }
    };
    originals.set(method, target[method] as (...args: unknown[]) => void);
    patched.set(method, wrapper);
    (target as unknown as Record<ConsoleMethod, unknown>)[method] = wrapper;
  }

  return () => {
    for (const method of METHODS) {
      if (target[method] === patched.get(method)) (target as unknown as Record<ConsoleMethod, unknown>)[method] = originals.get(method);
    }
  };
}
