import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { AsyncHandoffBus, formatHandoffAck, type HandoffJobUpdateFrame } from '../src/core/chat/handoff_bus.js';
import { ChatStore } from '../src/core/chat/store.js';
import { attachChatSocket, CHAT_WS_PATH } from '../src/core/chat/ws.js';
import { A2ADispatcher } from '../src/core/a2a/dispatcher.js';
import { CapabilityRegistry } from '../src/core/a2a/registry.js';
import type { A2ATaskMessage } from '../src/core/a2a/types.js';

describe('Session-Bound Async Handoff & Completion Bus', () => {
  it('returns immediate admission receipt, formats 2-part ack, and deduplicates by idempotencyKey', () => {
    const bus = new AsyncHandoffBus();
    const r1 = bus.enqueueJob({
      title: 'Put plate on table',
      conversationId: 'conv-1',
      idempotencyKey: 'idem-plate-1',
      clarifyingQuestion: 'Left or right side of the table?',
    });
    expect(r1.status).toBe('queued');
    expect(r1.deduplicated).toBe(false);
    expect(r1.binding.conversationId).toBe('conv-1');
    expect(r1.ackMessage).toContain('Put plate on table');
    expect(r1.ackMessage).toContain('Quick question first: Left or right side of the table?');

    const r2 = bus.enqueueJob({
      title: 'Put plate on table',
      conversationId: 'conv-1',
      idempotencyKey: 'idem-plate-1',
    });
    expect(r2.deduplicated).toBe(true);
    expect(r2.jobId).toBe(r1.jobId);

    expect(formatHandoffAck({ jobId: 'job-1', title: 'Sync', replyPolicy: 'silent_until_done' })).toBe('NO_REPLY');
  });

  it('persists completions to ChatStore, buffers offline pending_delivery, and replays once on reconnect', () => {
    const store = new ChatStore(':memory:');
    const conv = store.create('u1', { title: 'Kitchen' });
    const bus = new AsyncHandoffBus({ chatStore: () => store });

    const receipt = bus.enqueueJob({ title: 'Run sync', conversationId: conv.id });

    // No WS subscriber connected yet -> buffers into pending_delivery AND persists in ChatStore
    expect(bus.notifyCompleted(receipt.jobId, 'Sync completed cleanly (42 rows).')).toBe(true);
    const history = store.messages(conv.id).messages;
    expect(history).toHaveLength(1);
    expect(history[0]?.content).toBe('Sync completed cleanly (42 rows).');

    // Reconnecting subscriber receives the buffered frame once with replayed: true
    const frames: HandoffJobUpdateFrame[] = [];
    const unsub1 = bus.subscribe(conv.id, { clientId: 'c1', send: (f) => frames.push(f) });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.replayed).toBe(true);
    expect(frames[0]?.event).toBe('job.completed');
    unsub1();

    // Subsequent subscriber does not get duplicate replay
    const frames2: HandoffJobUpdateFrame[] = [];
    const unsub2 = bus.subscribe(conv.id, { clientId: 'c2', send: (f) => frames2.push(f) });
    expect(frames2).toHaveLength(0);
    unsub2();
    store.close();
  });

  it('cancels child AbortSignal on conversation stop and suppresses stale ghost completions', () => {
    const bus = new AsyncHandoffBus();
    const frames: HandoffJobUpdateFrame[] = [];
    bus.subscribe('conv-stop', { clientId: 'c1', send: (f) => frames.push(f) });

    const receipt = bus.enqueueJob({ title: 'Long build', conversationId: 'conv-stop' });
    expect(receipt.signal.aborted).toBe(false);

    const cancelled = bus.cancelConversationJobs('conv-stop');
    expect(cancelled).toBe(1);
    expect(receipt.signal.aborted).toBe(true);

    // Late completion from cancelled job must be suppressed
    expect(bus.notifyCompleted(receipt.jobId, 'Ghost done')).toBe(false);
    expect(frames).toHaveLength(0);
  });

  it('flags voiceDeferred when voice is actively speaking during background completion', () => {
    const bus = new AsyncHandoffBus({ isVoiceActive: (id) => id === 'conv-voice' });
    const frames: HandoffJobUpdateFrame[] = [];
    bus.subscribe('conv-voice', { clientId: 'c1', send: (f) => frames.push(f) });

    const receipt = bus.enqueueJob({ title: 'Export logs', conversationId: 'conv-voice' });
    bus.notifyNeedsInput(receipt.jobId, 'Include raw ollama logs?');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.voiceDeferred).toBe(true);
    expect(frames[0]?.question).toBe('Include raw ollama logs?');
  });

  it('delivers live job_update frames over /api/chat/ws to subscribed conversation clients', async () => {
    const bus = new AsyncHandoffBus();
    const server = http.createServer();
    const chatWs = attachChatSocket(server, { handoffBus: bus });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${CHAT_WS_PATH}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      const received: any[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on('error', reject);
        ws.on('message', (data) => {
          const msg = JSON.parse(String(data));
          received.push(msg);
          if (msg.type === 'hello') {
            ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'conv-ws-live' }));
          } else if (msg.type === 'subscribed') {
            const job = bus.enqueueJob({ title: 'Deploy staging', conversationId: 'conv-ws-live' });
            bus.notifyCompleted(job.jobId, 'Staging deploy succeeded.');
          } else if (msg.type === 'job_update') {
            resolve();
          }
        });
      });

      const update = received.find((m) => m.type === 'job_update');
      expect(update).toMatchObject({
        type: 'job_update',
        event: 'job.completed',
        conversationId: 'conv-ws-live',
        message: 'Staging deploy succeeded.',
      });
      ws.close();
    } finally {
      chatWs.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('A2ADispatcher publishes completion to AsyncHandoffBus and reconnect replay creates no duplicate ChatStore entries', async () => {
    const store = new ChatStore(':memory:');
    const conv = store.create('u1', { title: 'A2A Delegation' });
    const bus = new AsyncHandoffBus({ chatStore: () => store });

    const registry = new CapabilityRegistry([
      {
        id: 'accounting',
        description: 'Accounting profile',
        workflow: 'reconciliation',
        agents: [{ name: 'reconciler', description: 'Reconciles ledgers' }],
        capabilities: ['reconcile'],
        sla: { max_seconds: 30 },
        access: { classification: 'internal', sensitive: false, required_roles: [], required_attributes: {}, require_approval: false },
      } as any,
    ]);

    const dispatcher = new A2ADispatcher({
      directory: {
        get: () => ({
          service: {
            humanApproval: 'none',
            submit: async () => ({ status: 'EXECUTED_SUCCESSFULLY', summary: 'Ledger reconciled (0 discrepancies).' }),
            cancel: () => {},
          },
        }),
      },
      registry: () => registry,
      authorize: () => ({ allowed: true, classification: 'internal', requireApproval: false }),
      handoffBus: bus,
    });

    const task: A2ATaskMessage = {
      version: '1.0',
      kind: 'task',
      task_id: 'trace-1:reconcile-1',
      trace_id: 'trace-1',
      sender: 'assistant',
      recipient: 'accounting',
      created_at: Date.now(),
      context: {
        trace_id: 'trace-1',
        principal: { id: 'owner', roles: ['owner'], attributes: {} },
        variables: {},
        history: [],
        constraints: { classification: 'internal', forbidden_actions: [], require_approval: false },
        hop_index: 0,
      },
      payload: {
        instruction: 'Reconcile Q4 ledger',
        input: {},
        target: { mode: 'workflow' },
      },
    } as A2ATaskMessage;

    // Run while NO WS client is connected -> completion is persisted once to ChatStore and buffered for replay
    const reply = await dispatcher.send(task, { conversationId: conv.id });
    expect(reply.kind).toBe('result');

    // Client connects, receives replayed frame, disconnects, and reconnects again
    const firstFrames: HandoffJobUpdateFrame[] = [];
    const unsub1 = bus.subscribe(conv.id, { clientId: 'tab-1', send: (f) => firstFrames.push(f) });
    expect(firstFrames).toHaveLength(1);
    expect(firstFrames[0]?.replayed).toBe(true);
    expect(firstFrames[0]?.message).toBe('Ledger reconciled (0 discrepancies).');
    unsub1();

    const secondFrames: HandoffJobUpdateFrame[] = [];
    const unsub2 = bus.subscribe(conv.id, { clientId: 'tab-2', send: (f) => secondFrames.push(f) });
    expect(secondFrames).toHaveLength(0);
    unsub2();

    // Assert ChatStore has exactly ONE assistant entry — zero duplicates across disconnect/reconnect/replay
    const stored = store.messages(conv.id).messages;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.role).toBe('assistant');
    expect(stored[0]?.content).toBe('Ledger reconciled (0 discrepancies).');
    store.close();
  });
});
