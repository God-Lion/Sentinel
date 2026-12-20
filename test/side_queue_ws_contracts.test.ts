import { describe, expect, it, vi } from 'vitest';
import { AsyncHandoffBus, type HandoffJobUpdateFrame } from '../src/core/chat/handoff_bus.js';
import { emitBoardTaskHandoffUpdate, evaluateSideQueueIntake } from '../src/core/chat/side_queue.js';

describe('Side-Queue + Keep Talking — WS Origin Binding, Mid-Stream Buffering & Idempotency', () => {
  it('buffers completion frames while user is mid-stream and flushes cleanly once stream ends', () => {
    const bus = new AsyncHandoffBus();
    const received: HandoffJobUpdateFrame[] = [];

    bus.subscribe('conv-stream', {
      clientId: 'ws-1',
      principalSubject: 'alice',
      tenantId: 'tenant-1',
      send: (f) => received.push(f),
    });

    const job = bus.enqueueJob({
      title: 'Generate invoice summary',
      conversationId: 'conv-stream',
      connectionId: 'ws-1',
      principalSubject: 'alice',
      tenantId: 'tenant-1',
    });

    // User is actively streaming another turn -> completion must NOT clobber mid-sentence
    bus.beginStream('conv-stream');
    expect(bus.notifyCompleted(job.jobId, 'Invoice summary is ready.')).toBe(true);
    expect(received).toHaveLength(0);

    // Active stream finishes -> deferred completion flushes cleanly
    const flushed = bus.endStream('conv-stream');
    expect(flushed).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0].event).toBe('job.completed');
    expect(received[0].deferredAfterStream).toBe(true);
    expect(received[0].message).toContain('Invoice summary is ready.');
  });

  it('enforces principal/tenant origin binding so another user socket never receives or drains the job result', () => {
    const bus = new AsyncHandoffBus();
    const bobFrames: HandoffJobUpdateFrame[] = [];
    const aliceFrames: HandoffJobUpdateFrame[] = [];

    // Bob is connected to the same conversationId (or hijacked room), Alice is disconnected
    bus.subscribe('conv-shared', {
      clientId: 'ws-bob',
      principalSubject: 'bob',
      tenantId: 'tenant-2',
      send: (f) => bobFrames.push(f),
    });

    const job = bus.enqueueJob({
      title: 'Sensitive Serafort report',
      conversationId: 'conv-shared',
      profile: 'serafort',
      principalSubject: 'alice',
      tenantId: 'tenant-1',
    });

    expect(bus.notifyCompleted(job.jobId, 'Confidential balance sheet')).toBe(true);
    // Bob must NEVER receive Alice's completion
    expect(bobFrames).toHaveLength(0);

    // Alice reconnects -> buffered completion replays ONLY to Alice
    bus.subscribe('conv-shared', {
      clientId: 'ws-alice-2',
      principalSubject: 'alice',
      tenantId: 'tenant-1',
      send: (f) => aliceFrames.push(f),
    });

    expect(bobFrames).toHaveLength(0);
    expect(aliceFrames).toHaveLength(1);
    expect(aliceFrames[0].replayed).toBe(true);
    expect(aliceFrames[0].message).toBe('Confidential balance sheet');
  });

  it('deduplicates completion receipts by (jobId, attempt, event) across retries and reconnects', () => {
    const appended: string[] = [];
    const fakeStore = {
      get: (id: string) => (id === 'conv-idem' ? { id } : undefined),
      append: (_id: string, msg: { content: string }) => {
        appended.push(msg.content);
        return { id: `m-${appended.length}` };
      },
      bumpEpoch: () => {},
    } as any;

    const bus = new AsyncHandoffBus({ chatStore: () => fakeStore });
    const job = bus.enqueueJob({
      title: 'Refactor auth',
      conversationId: 'conv-idem',
      principalSubject: 'alice',
    });

    // First terminal notification succeeds; duplicate retry for same (jobId, attempt=1, job.completed) is ignored
    expect(bus.notifyCompleted(job.jobId, 'Finished refactor', 1)).toBe(true);
    expect(bus.notifyCompleted(job.jobId, 'Finished refactor', 1)).toBe(false);
    expect(appended).toHaveLength(1);

    // Reconnect replays exactly one completion frame
    const frames: HandoffJobUpdateFrame[] = [];
    bus.subscribe('conv-idem', {
      clientId: 'ws-reconn',
      principalSubject: 'alice',
      send: (f) => frames.push(f),
    });
    expect(frames).toHaveLength(1);
    expect(frames[0].receiptKey).toBe(`${job.jobId}:1:job.completed`);
    expect(frames[0].replayed).toBe(true);
  });

  it('applies intake-vs-queue policy: queues clear low-risk tasks immediately, holds sensitive/ambiguous drafts', () => {
    const lowRisk = evaluateSideQueueIntake({
      title: 'Summarize yesterday logs',
      profile: 'assistant',
    });
    expect(lowRisk.mode).toBe('queue_immediately');
    expect(lowRisk.replyPolicy).toBe('immediate_ack_and_push');
    expect(lowRisk.ackMessage).toContain('queued');

    const sensitive = evaluateSideQueueIntake({
      title: 'Update production billing config',
      profile: 'godlion',
    });
    expect(sensitive.mode).toBe('hold_draft');
    expect(sensitive.replyPolicy).toBe('ask_before_queue');
    expect(sensitive.clarifyingQuestion).toContain('godlion');
  });

  it('bridges BoardTask jobOrigin completions to AsyncHandoffBus and falls back to webhook when no WS is open', async () => {
    const bus = new AsyncHandoffBus();
    const webhookCalls: Array<{ url: string; body: any }> = [];
    const mockFetch = vi.fn(async (url: any, init: any) => {
      webhookCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return { ok: true, status: 200 } as Response;
    });

    const res = await emitBoardTaskHandoffUpdate(
      bus,
      {
        id: 'TASK-77',
        title: 'Deploy staging',
        status: 'awaiting_approval',
        note: 'Ready for human sign-off',
        jobOrigin: {
          conversationId: 'conv-offline',
          principalSubject: 'alice',
          fallbackWebhookUrl: 'https://hooks.example.test/alerts',
        },
      },
      'task.needs_approval',
      { fetch: mockFetch as any }
    );

    expect(res.deliveredToBus).toBe(true);
    expect(res.fallbackWebhookSent).toBe(true);
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0].body.event).toBe('task.needs_approval');
    expect(webhookCalls[0].body.taskId).toBe('TASK-77');

    // When Alice later reconnects over WS, the approval frame also replays cleanly
    const frames: HandoffJobUpdateFrame[] = [];
    bus.subscribe('conv-offline', {
      clientId: 'ws-alice',
      principalSubject: 'alice',
      send: (f) => frames.push(f),
    });
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('job.approval_needed');
    expect(frames[0].replayed).toBe(true);
  });
});
