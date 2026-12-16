import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { useWebAdapter } from '../src/core/channels/adapters/web.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import { mnemoryClient } from '../src/core/memory/mnemory/client.js';

/** Attaching an Agent Artifacts & Deliverables Hub deliverable as context for a web chat message. */
describe('POST /api/chat: artifact context', () => {
  let store: ChatStore;
  let webAdapter: WebAdapter;
  let gateway: ChannelGateway;
  const asked: string[] = [];

  beforeEach(async () => {
    vi.restoreAllMocks();
    asked.length = 0;
    mnemoryClient.clearAll();
    store = new ChatStore(':memory:');
    useChatStore(store);
    webAdapter = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [webAdapter], board: { snapshot: () => ({ tasks: [] }) } as any, defaultApp: 'default' });
    await gateway.start();
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      asked.push(ctx.text ?? '');
      return `re: ${ctx.text}`;
    });
    await mnemoryClient.storeArtifact({
      artifactId: 'prd-break-glass',
      title: 'PRD: Break Glass Access',
      content: 'Emergency access must expire after 300 seconds and page the on-call engineer.',
      tags: ['prd'],
      agentId: 'product-manager',
    });
  });

  afterEach(async () => {
    useChatStore(undefined);
    useWebAdapter(undefined);
    await gateway.stop();
  });

  const post = async (body: Record<string, unknown>) => {
    const out: { status?: number; body?: any } = {};
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: {} },
      res: { writeHead: vi.fn() },
      services: { channels: gateway },
      readJson: async () => body,
      sendJson: (_r: unknown, status: number, b: unknown) => Object.assign(out, { status, body: b }),
    } as any);
    return out;
  };

  it('puts the attached artifact in front of the model prompt, but keeps the stored/displayed text as typed', async () => {
    const res = await post({ message: 'What should I build next?', conversationId: 'c1', referenceArtifactIds: ['prd-break-glass'] });

    expect(res.status).toBe(200);
    expect(asked[0]).toContain('PRD: Break Glass Access');
    expect(asked[0]).toContain('Emergency access must expire after 300 seconds');
    expect(asked[0]).toContain('What should I build next?');

    const stored = store.messages('c1').messages;
    expect(stored[0].content).toBe('What should I build next?');
    expect(stored[0].referenceArtifactIds).toEqual(['prd-break-glass']);
  });

  it('goes on without a block when the referenced artifact no longer exists', async () => {
    const res = await post({ message: 'hi', conversationId: 'c2', referenceArtifactIds: ['no-such-artifact'] });

    expect(res.status).toBe(200);
    expect(asked[0]).toBe('hi');
  });

  it('reuses the original question\'s attachments when the answer is regenerated', async () => {
    const first = (await post({ message: 'one', conversationId: 'c3', referenceArtifactIds: ['prd-break-glass'] })).body;
    asked.length = 0;
    const again = await post({ conversationId: 'c3', regenerateMessageId: first.assistantMessageId });

    expect(again.status).toBe(200);
    expect(asked[0]).toContain('PRD: Break Glass Access');
  });

  it('does not carry references over to an unrelated later message in the same chat', async () => {
    await post({ message: 'one', conversationId: 'c4', referenceArtifactIds: ['prd-break-glass'] });
    asked.length = 0;
    await post({ message: 'two', conversationId: 'c4' });

    expect(asked[0]).toBe('two');
  });
});
