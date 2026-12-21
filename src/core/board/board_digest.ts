import type { Alerts } from './alerts.js';
import {
  buildDigest,
  clipForChat,
  digestWindow,
  renderDigest,
  renderDigestSlack,
  type Digest,
  type DigestTime,
} from './digest.js';
import { messageOf } from './helpers.js';
import { MS_PER_MINUTE } from './limits.js';
import type { BoardStore } from './store.js';

export const DIGEST_SENT_META = 'digest_sent_at';

export const digestMessage = (digest: Digest) => ({
  kind: 'daily_digest',
  title: 'Overnight digest',
  text: clipForChat(renderDigest(digest)),
  slack: renderDigestSlack(digest),
});

export function buildBoardDigestBetween(
  store: BoardStore,
  alerts: Alerts | undefined,
  from: number,
  to: number
): Digest {
  return buildDigest({
    from,
    to,
    finished: store.tasksFinishedSince(from),
    running: store.running(),
    awaiting: store.awaitingApproval(),
    todoCount: store.nextTodo().length,
    runs: store.runsSince(from),
    external: store.externalRunsSince(from),
    alerts: alerts?.recent(),
  });
}

export interface BoardDigestState {
  inFlight: boolean;
  retryAt: number;
}

export async function sendBoardDigestIfDue(deps: {
  store: BoardStore;
  alerts?: Alerts;
  digestAt?: DigestTime;
  state: BoardDigestState;
  clock: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
}): Promise<boolean> {
  if (!deps.digestAt || !deps.alerts?.webhook || deps.state.inFlight) return false;
  const now = deps.clock();
  if (now < deps.state.retryAt) return false;
  const window = digestWindow(now, deps.store.getMeta(DIGEST_SENT_META), deps.digestAt);
  if (!window.due) return false;
  deps.state.inFlight = true;
  try {
    const sent = await deps.alerts.push(digestMessage(buildBoardDigestBetween(deps.store, deps.alerts, window.since, now)));
    if (sent) {
      deps.store.setMeta(DIGEST_SENT_META, now);
      deps.log('info', 'the overnight digest was sent to the webhook');
    } else {
      deps.state.retryAt = now + 10 * MS_PER_MINUTE;
    }
    return sent;
  } catch (err) {
    deps.state.retryAt = now + 10 * MS_PER_MINUTE;
    deps.log('warn', `the overnight digest could not be sent: ${messageOf(err)}`);
    return false;
  } finally {
    deps.state.inFlight = false;
  }
}
