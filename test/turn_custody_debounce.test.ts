import { describe, expect, it } from 'vitest';
import { InboundBurstDebouncer } from '../src/core/channels/outbound_hygiene.js';
import {
  custodyLeaseKey,
  ThreadAbortCustody,
  ThreadReplyQueue,
  TurnDispatcherCustody,
} from '../src/core/channels/turn_custody.js';
import { AsyncHandoffBus } from '../src/core/chat/handoff_bus.js';
import type { InboundMessage } from '../src/core/channels/types.js';

function makeMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    channel: 'slack',
    threadId: 'C100',
    userId: 'U1',
    profile: 'godlion',
    text: 'hello',
    kind: 'text',
    raw: {},
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('Phase 2 — Custody, Debounce & Abort Determinism', () => {
  describe('InboundBurstDebouncer bounded tracking, cancelKey & drain', () => {
    it('coalesces rapid bursts and enforces maxTrackedKeys by flushing the oldest key', async () => {
      const flushed: InboundMessage[] = [];
      const debouncer = new InboundBurstDebouncer(
        (m) => {
          flushed.push(m);
        },
        { windowMs: 500, maxWaitMs: 2000, maxTrackedKeys: 2 }
      );

      debouncer.push(makeMsg({ threadId: 'T1', text: 'part 1' }));
      debouncer.push(makeMsg({ threadId: 'T1', text: 'part 2' }));
      debouncer.push(makeMsg({ threadId: 'T2', text: 'second thread' }));
      expect(debouncer.trackedKeyCount).toBe(2);

      // Pushing a 3rd distinct key evicts & flushes T1 deterministically
      debouncer.push(makeMsg({ threadId: 'T3', text: 'third thread' }));
      expect(debouncer.trackedKeyCount).toBe(2);

      const drainRes = await debouncer.drain(500);
      expect(drainRes.settled).toBe(true);
      expect(drainRes.timedOut).toBe(false);
      expect(flushed.map((m) => m.text)).toEqual(['part 1\npart 2', 'second thread', 'third thread']);
    });

    it('drops queued burst atomically on /stop without dropping later arrivals', async () => {
      const flushed: InboundMessage[] = [];
      const debouncer = new InboundBurstDebouncer(
        (m) => {
          flushed.push(m);
        },
        { windowMs: 500, maxWaitMs: 2000 }
      );

      // Burst queued for C100
      debouncer.push(makeMsg({ threadId: 'C100', text: 'stale msg 1' }));
      debouncer.push(makeMsg({ threadId: 'C100', text: 'stale msg 2' }));
      expect(debouncer.trackedKeyCount).toBe(1);

      // /stop bypasses debounce and atomically cancels queued burst on the same lease
      debouncer.push(makeMsg({ threadId: 'C100', text: '/stop', kind: 'command' }));
      expect(debouncer.trackedKeyCount).toBe(0);

      // Post-stop arrival is accepted and flushed normally
      debouncer.push(makeMsg({ threadId: 'C100', text: 'fresh after stop' }));
      await debouncer.drain(500);

      expect(flushed.map((m) => m.text)).toEqual(['/stop', 'fresh after stop']);
    });

    it('surfaces timedOut=true from drain() when an in-flight flush handler hangs', async () => {
      let release!: () => void;
      const blocker = new Promise<void>((r) => {
        release = r;
      });
      const debouncer = new InboundBurstDebouncer(
        async () => {
          await blocker;
        },
        { windowMs: 500 }
      );

      debouncer.push(makeMsg({ text: 'slow' }));
      const res = await debouncer.drain(30);
      expect(res.settled).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.pendingInFlight).toBe(1);

      release();
      const res2 = await debouncer.drain(500);
      expect(res2.settled).toBe(true);
      expect(res2.pendingInFlight).toBe(0);
    });
  });

  describe('TurnDispatcherCustody & ThreadReplyQueue FIFO + atomic abort', () => {
    it('enforces per-(channel, account, thread) FIFO ordering and cancels queued follow-ups without dropping later arrivals', async () => {
      const queue = new ThreadReplyQueue();
      const abortCustody = new ThreadAbortCustody();
      const custody = new TurnDispatcherCustody(abortCustody, queue);
      const lease = custodyLeaseKey({ channel: 'slack', accountId: 'godlion', threadId: 'C1' });

      const executed: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });

      const p1 = queue.enqueue(lease, async () => {
        executed.push('turn-1-start');
        await firstGate;
        executed.push('turn-1-end');
      });
      const p2 = queue.enqueue(lease, async () => {
        executed.push('turn-2-should-cancel');
      });
      const p3 = queue.enqueue(lease, async () => {
        executed.push('turn-3-should-cancel');
      });

      // Let turn-1 acquire the lease
      await Promise.resolve();
      expect(queue.queuedCount(lease)).toBe(2);

      // Atomic /stop clears queued follow-ups (turn-2, turn-3)
      const receipt = await custody.abortLease(lease, { cutoffTimestamp: Date.now() });
      expect(receipt.cancelledQueued).toBe(2);
      expect(receipt.epoch).toBe(1);

      // Enqueue a post-stop arrival — must NOT be dropped!
      const p4 = queue.enqueue(lease, async () => {
        executed.push('turn-4-post-stop');
      });

      releaseFirst();
      await Promise.all([p1, p2, p3, p4]);
      expect(executed).toEqual(['turn-1-start', 'turn-1-end', 'turn-4-post-stop']);
    });

    it('surfaces partial/timed-out cleanup state when an active turn does not settle within drainTimeoutMs', async () => {
      const custody = new TurnDispatcherCustody();
      const lease = custodyLeaseKey({ channel: 'teams', accountId: 'serafort', threadId: 'T9' });

      const turn = custody.beginTurn({ turnId: 'turn-hung', leaseKey: lease });
      expect(custody.activeTurnCount).toBe(1);

      // Abort with short drain timeout while the turn intentionally does not call markComplete()
      const stopReceipt = await custody.abortLease(lease, { drainTimeoutMs: 25 });
      expect(turn.signal.aborted).toBe(true);
      expect(stopReceipt.abortedActive).toBe(1);
      expect(stopReceipt.timedOut).toBe(true);
      expect(stopReceipt.partial).toBe(true);

      const idleCheck = await custody.waitForIdle(25);
      expect(idleCheck.idle).toBe(false);
      expect(idleCheck.timedOut).toBe(true);
      expect(idleCheck.activeRemaining).toBe(1);

      // Once the turn finally retires, receipt records 'cancelled' and waitForIdle succeeds
      const turnReceipt = turn.markComplete();
      expect(turnReceipt.state).toBe('cancelled');
      const idleAfter = await custody.waitForIdle(100);
      expect(idleAfter.idle).toBe(true);
      expect(idleAfter.activeRemaining).toBe(0);
    });
  });

  describe('AsyncHandoffBus explicit settlement & drain', () => {
    it('supports markComplete, waitForIdle, and cancelAndDrain deterministically', async () => {
      const bus = new AsyncHandoffBus();
      const job1 = bus.enqueueJob({ title: 'Build report', conversationId: 'conv-a', channel: 'slack' });

      // Still active -> short waitForIdle times out cleanly
      const busy = await bus.waitForIdle(20, 'conv-a');
      expect(busy.idle).toBe(false);
      expect(busy.timedOut).toBe(true);
      expect(busy.activeJobs).toBe(1);

      // markComplete settles immediately
      expect(bus.markComplete(job1.jobId, 'Done!')).toBe(true);
      const settled = await bus.waitForIdle(100, 'conv-a');
      expect(settled.idle).toBe(true);
      expect(settled.activeJobs).toBe(0);

      // cancelAndDrain retires active jobs and bumps epoch
      const job2 = bus.enqueueJob({ title: 'Long job', conversationId: 'conv-b', channel: 'webhook' });
      const retired = await bus.cancelAndDrain('conv-b', 100);
      expect(retired.cancelled).toBe(1);
      expect(retired.epoch).toBe(1);
      expect(retired.settled).toBe(true);
      expect(job2.signal.aborted).toBe(true);
      expect(bus.markComplete(job2.jobId, 'late ghost')).toBe(false);
    });
  });
});
