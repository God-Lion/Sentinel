import type { ChannelIdempotencyLedger } from './idempotency.js';
import { admitInboundTurn } from './ingress_admission.js';
import { isCommandInterpretationSuppressed } from './normalizer.js';
import {
  custodyLeaseKey,
  isActiveRunSafeCommand,
  type ThreadAbortCustody,
  type TurnDispatcherCustody,
} from './turn_custody.js';
import type { InboundMessage } from './types.js';

export interface InboundCustodyResult {
  proceed: boolean;
  custodyKey: string;
  turnEpoch: number;
  bypassQueue: boolean;
}

export async function admitAndClaimInbound(
  msg: InboundMessage,
  deps: {
    voice?: boolean;
    defaultApp?: string;
    idempotency: ChannelIdempotencyLedger;
    custody: TurnDispatcherCustody;
    abortCustody: ThreadAbortCustody;
    clock: () => number;
    log: (level: 'info' | 'warn' | 'error', message: string) => void;
  }
): Promise<InboundCustodyResult> {
  const verdict = admitInboundTurn(msg, { voice: deps.voice, profile: msg.profile ?? deps.defaultApp });
  if (!verdict.admitted) {
    deps.log('warn', `Rejected inbound message from ${msg.channel}/${msg.threadId}: ${verdict.reason ?? 'not admitted'}`);
    return { proceed: false, custodyKey: '', turnEpoch: 0, bypassQueue: false };
  }

  const explicitIdemKey = msg.idempotencyKey?.trim();
  if (explicitIdemKey) {
    const claim = deps.idempotency.claim('inbound', `${msg.channel}:${msg.threadId}:${explicitIdemKey}`);
    if (!claim.claimed) {
      deps.log('info', `Suppressed duplicate inbound message (${claim.status}) for ${msg.channel}/${msg.threadId} key=${explicitIdemKey}`);
      return { proceed: false, custodyKey: '', turnEpoch: 0, bypassQueue: false };
    }
  }

  const custodyKey = custodyLeaseKey({ channel: msg.channel, accountId: msg.profile, threadId: msg.threadId });
  const trimmedRaw = (msg.text ?? '').trim();
  const suppressCommands = isCommandInterpretationSuppressed(msg);
  const isStopCmd = !suppressCommands && /^\/(?:stop|cancel)\b/i.test(trimmedRaw);
  const bypassQueue = !suppressCommands && isActiveRunSafeCommand(trimmedRaw);

  if (isStopCmd) {
    await deps.custody.abortLease(custodyKey, {
      cutoffTimestamp: msg.timestamp || deps.clock(),
      cutoffMessageId: msg.replyTo,
    });
  } else if (deps.abortCustody.isSuperseded(custodyKey, { timestamp: msg.timestamp, messageId: msg.replyTo })) {
    return { proceed: false, custodyKey, turnEpoch: 0, bypassQueue };
  }

  return {
    proceed: true,
    custodyKey,
    turnEpoch: deps.abortCustody.currentEpoch(custodyKey),
    bypassQueue,
  };
}
