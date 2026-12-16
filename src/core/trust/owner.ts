/**
 * Who counts as the owner, and how much a decision made one way or another may settle.
 *
 * Only the owner lifts a gate. The web app and its chat are the owner by construction: the server only answers the machine it runs
 * on, and only with its token. The generic webhook is the owner's too: it is an integration the owner wired up, and the caller has to
 * hold its secret. A message from Telegram, Slack or any other messaging account is the owner only when its sender id is one the owner
 * named (`PIPELINE_OWNER_IDS=telegram:123456,slack:U0ABC`); a bot answers anybody who finds it, and the secret a platform signs its
 * requests with says the platform sent them, not who in the chat wrote the words. Until an owner is named, no such message may decide a gate.
 *
 * Routes differ in how sure the system can be that the owner meant it. A tap in the app, an API call with the token, a typed chat
 * message and a button on a verified messaging account are the owner's. A spoken "yes" is the weakest: anyone in earshot, or a video
 * playing in the room, can say it. So a decision by voice settles at most a `medium` risk; `high` waits for a tap or a typed command.
 */
import type { DecisionRoute } from './store.js';
import type { RiskLevel } from './risk.js';

const CEILING: Record<DecisionRoute, RiskLevel> = { ui: 'high', api: 'high', chat: 'high', channel: 'high', voice: 'medium' };

/** The highest risk a decision made this way may settle. */
export const ceilingFor = (route: DecisionRoute): RiskLevel => CEILING[route];

/** The sender ids the owner named: `channel:id`, lower-cased. A private Telegram alert chat (its id is the owner's user id) counts too. */
export function ownerIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ids = new Set<string>();
  for (const part of (env.PIPELINE_OWNER_IDS ?? '').split(',')) {
    const id = part.trim().toLowerCase();
    if (/^[a-z]+:\S+$/.test(id)) ids.add(id);
  }
  const alertChat = env.TELEGRAM_ALERT_CHAT_ID?.trim();
  // A group's id is negative and says nothing about who is speaking in it
  if (alertChat && /^\d+$/.test(alertChat)) ids.add(`telegram:${alertChat}`);
  return ids;
}

export interface Sender {
  channel: string;
  userId?: string;
}

/** Whether a message from this sender is the owner's. */
export function isOwner(sender: Sender, env: NodeJS.ProcessEnv = process.env): boolean {
  if (sender.channel === 'web' || sender.channel === 'webhook') return true;
  if (!sender.userId) return false;
  return ownerIds(env).has(`${sender.channel}:${sender.userId}`.toLowerCase());
}

/** The route a chat message arrived by: spoken, typed in the app, or from a messaging account. */
export function routeOf(sender: Sender & { voice?: boolean }): DecisionRoute {
  if (sender.voice) return 'voice';
  return sender.channel === 'web' || sender.channel === 'webhook' ? 'chat' : 'channel';
}
