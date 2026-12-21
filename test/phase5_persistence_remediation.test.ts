import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Alerts } from '../src/core/board/alerts.js';
import { ThreadAbortCustody } from '../src/core/channels/turn_custody.js';
import { ThreadManager } from '../src/core/delegation/conversation.js';
import { AsyncHandoffBus, type HandoffJobUpdateFrame } from '../src/core/chat/handoff_bus.js';

describe('Phase 5: SQLite Persistence for Ephemeral State', () => {
  it('BoardAlerts persists alert records and quiet dedupe keys across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'alerts-persist-'));
    const dbPath = join(dir, 'alerts.db');
    try {
      const a1 = new Alerts({ dbPath, now: () => 1_700_000_000_000, log: () => {} });
      expect(a1.raise({ key: 'budget-1', kind: 'budget_exhausted', severity: 'critical', title: 'Daily budget hit' })).toBe(true);
      a1.close();

      const a2 = new Alerts({ dbPath, now: () => 1_700_000_005_000, log: () => {} });
      expect(a2.recent()).toHaveLength(1);
      expect(a2.recent()[0].title).toBe('Daily budget hit');
      // Still quiet until resolved
      expect(a2.raise({ key: 'budget-1', kind: 'budget_exhausted', severity: 'critical', title: 'Duplicate' })).toBe(false);
      a2.resolve('budget-1');
      expect(a2.recent()[0].resolvedAt).toBe(1_700_000_005_000);
      a2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ThreadAbortCustody persists stop epochs and cutoffs across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-persist-'));
    const dbPath = join(dir, 'custody.db');
    try {
      const c1 = new ThreadAbortCustody(dbPath);
      const cut = c1.recordStop('web:default:t1', 1_700_000_010_000, 'msg-9');
      expect(cut.epoch).toBe(1);
      c1.close();

      const c2 = new ThreadAbortCustody(dbPath);
      expect(c2.currentEpoch('web:default:t1')).toBe(1);
      expect(c2.isSuperseded('web:default:t1', { epoch: 0 })).toBe(true);
      expect(c2.isSuperseded('web:default:t1', { messageId: 'msg-9' })).toBe(true);
      c2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ThreadManager persists delegation threads and messages across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'threads-persist-'));
    const dbPath = join(dir, 'threads.db');
    try {
      const m1 = new ThreadManager(dbPath);
      const th = m1.createThread({ title: 'Audit review', participants: ['planner', 'ciso'] });
      m1.postMessage(th.threadId, { sender: 'planner', recipient: 'ciso', kind: 'request', content: 'Check IAM' });
      m1.close();

      const m2 = new ThreadManager(dbPath);
      const restored = m2.getThread(th.threadId);
      expect(restored).toBeDefined();
      expect(restored!.title).toBe('Audit review');
      expect(restored!.messages).toHaveLength(1);
      expect(restored!.messages[0].content).toBe('Check IAM');
      m2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AsyncHandoffBus persists pending deliveries and conversation epochs across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-persist-'));
    const dbPath = join(dir, 'handoff.db');
    try {
      const bus1 = new AsyncHandoffBus({ dbPath });
      const receipt = bus1.enqueueJob({ title: 'Long build', conversationId: 'conv-1', userId: 'alice' });
      // Complete while nobody is subscribed -> buffered in pendingDelivery + persisted
      expect(bus1.notifyCompleted(receipt.jobId, 'Build passed')).toBe(true);
      bus1.close();

      const bus2 = new AsyncHandoffBus({ dbPath });
      const received: HandoffJobUpdateFrame[] = [];
      bus2.subscribe('conv-1', {
        clientId: 'cli-1',
        userId: 'alice',
        send: (frame) => received.push(frame),
      });
      expect(received).toHaveLength(1);
      expect(received[0].message).toBe('Build passed');
      expect(received[0].replayed).toBe(true);
      bus2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
