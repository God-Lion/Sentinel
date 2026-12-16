/**
 * What Seraph says first when a hands-free conversation starts, so that the person is not the one who has to break the silence.
 *
 * Said from the system's own data, with no model: it must begin within a second of the microphone opening, and a small local model
 * invents good mornings and facts. A greeting, "I'm listening", then only what is worth telling: what happened since the person last
 * spoke (the presence layer's scored events, at most two) and how many tasks wait for their approval. When nothing needs them, it is
 * the greeting alone.
 *
 * `PIPELINE_VOICE_GREET=0` keeps Seraph quiet until it is spoken to.
 */
import type { BoardService } from '../board/service.js';
import type { Scored } from '../presence/situation.js';

const OFF = /^(0|off|false|no|none|disabled?)$/i;
const MAX_NEWS = 2;

export const greetingEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !OFF.test(env.PIPELINE_VOICE_GREET?.trim() ?? '');

export function salutation(hour: number): string {
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  if (hour >= 18 && hour < 23) return 'Good evening';
  return 'Hello';
}

export interface GreetingParts {
  /** Hour of the day, 0-23. */
  hour: number;
  /** What is new since the person last spoke, one short line each, most important first. */
  news: readonly string[];
  /** Tasks waiting for the person's approval. */
  approvals: number;
}

const sentence = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  return line ? `${line}.` : '';
};

export function composeGreeting(parts: GreetingParts): string {
  const out = [`${salutation(parts.hour)}. I'm listening.`];
  const news = parts.news.map(sentence).filter(Boolean).slice(0, MAX_NEWS);
  if (news.length) out.push(`Since we last spoke: ${news.join(' ')}`);
  if (parts.approvals > 0) out.push(`${parts.approvals === 1 ? 'One task is' : `${parts.approvals} tasks are`} waiting for your approval.`);
  return out.join(' ');
}

export interface GreetingSources {
  /** The presence layer's picture of what happened since the person last spoke. */
  situation?: { unseen(): Scored[] };
  /** From what salience an event is worth saying aloud (the notifier's threshold). */
  notableFrom?: number;
  board?: Pick<BoardService, 'tasksWithStatus'>;
}

const guarded = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/** The greeting for right now, read from the live system. */
export function greetingFor(sources: GreetingSources, now: Date = new Date()): string {
  const from = sources.notableFrom ?? 0.6;
  const news = (guarded(() => sources.situation?.unseen()) ?? []).filter((s) => s.salience >= from).map((s) => s.line);
  const approvals = guarded(() => sources.board?.tasksWithStatus('awaiting_approval').length) ?? 0;
  return composeGreeting({ hour: now.getHours(), news, approvals });
}
