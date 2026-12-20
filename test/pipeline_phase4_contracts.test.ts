import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FunctionTool } from '@google/adk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { TeamsAdapter } from '../src/core/channels/adapters/teams.js';
import { WebhookAdapter } from '../src/core/channels/adapters/webhook.js';
import { AsyncHandoffBus, type HandoffJobUpdateFrame } from '../src/core/chat/handoff_bus.js';
import { makeCallableTool } from '../src/core/runtime/tool_wrap.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';
import { CHAT_DIRECTIVE, primarySystem, primarySystemAsSent } from '../src/core/channels/chat_prompt.js';
// @ts-ignore JS script import for complexity budget contract check
import { analyzeSource, DEFAULT_LIMITS } from '../scripts/complexity_budget.mjs';

describe('Phase 4 — End-to-End Message & Reply Pipeline Contracts', () => {
  beforeEach(() => {
    resetRunGuards();
  });

  it('1. Deduplicates duplicate signed webhook deliveries across retries', async () => {
    const secret = 'teams-contract-secret';
    const teams = new TeamsAdapter({ signingSecret: secret });
    const received: string[] = [];
    teams.onMessage = (m) => received.push(m.text ?? '');

    const gateway = new ChannelGateway({ adapters: [teams] });
    // Re-attach spy after gateway registers its own onMessage to verify dedupe at adapter edge
    const inboundSpy = vi.spyOn(gateway, 'handleInbound').mockResolvedValue(undefined);

    const payload = { id: 'teams-msg-99', text: 'deploy staging', conversation: { id: 'C9' }, from: { id: 'U9', name: 'Ops' } };
    const rawBody = JSON.stringify(payload);
    const sig = createHmac('sha256', secret).update(rawBody).digest('base64');
    const headers = { authorization: `HMAC ${sig}`, 'idempotency-key': 'delivery-99' };

    const first = await gateway.handleWebhook('teams', payload, headers, rawBody);
    const retry = await gateway.handleWebhook('teams', payload, headers, rawBody);

    expect(first.ok).toBe(true);
    expect(retry.ok).toBe(true);
    expect((retry as any).deduplicated).toBe(true);
    expect(inboundSpy).toHaveBeenCalledTimes(1);
  });

  it('2. Resolves burst debounce + /stop race atomically without dropping post-stop arrivals', async () => {
    const webhook = new WebhookAdapter({ secret: 'wh-sec' });
    const gateway = new ChannelGateway({
      adapters: [webhook],
      debounce: { windowMs: 300, maxWaitMs: 1500, maxTrackedKeys: 50 },
    });
    const handled: string[] = [];
    vi.spyOn(gateway, 'handleInbound').mockImplementation(async (msg) => {
      handled.push(msg.text ?? '');
    });

    await webhook.handlePayload({ text: 'burst part 1', threadId: 't-race', userId: 'u1' }, { 'x-webhook-secret': 'wh-sec' });
    await webhook.handlePayload({ text: 'burst part 2', threadId: 't-race', userId: 'u1' }, { 'x-webhook-secret': 'wh-sec' });
    // /stop arrives before burst timer fires -> cancels queued burst atomically
    await webhook.handlePayload({ text: '/stop', threadId: 't-race', userId: 'u1' }, { 'x-webhook-secret': 'wh-sec' });
    // Post-stop message arrives -> must be delivered
    await webhook.handlePayload({ text: 'new request after stop', threadId: 't-race', userId: 'u1' }, { 'x-webhook-secret': 'wh-sec' });

    const drain = await gateway.debouncer!.drain(500);
    expect(drain.settled).toBe(true);
    expect(handled).toEqual(['/stop', 'new request after stop']);
  });

  it('3. Enforces truncated tool-call retry cap and recommends failover before burning turns', async () => {
    const executeSpy = vi.fn(async () => ({ status: 'SUCCESS' }));
    const writeTool = makeCallableTool(
      new FunctionTool({
        name: 'write_workspace_file',
        description: 'write file',
        parameters: z.object({ filePath: z.string(), content: z.string() }),
        execute: executeSpy,
      })
    );

    const r1 = await writeTool('{"content": "truncated json without path');
    const r2 = await writeTool({ content: 'still missing filePath' });
    const r3 = await writeTool({ filePath: 'src/valid.ts', content: 'blocked by tripped breaker' });

    expect(r1.status).toBe('ERROR');
    expect(r2.status).toBe('BLOCKED');
    expect(r2.circuitTripped).toBe(true);
    expect(r2.failoverRecommended).toBe(true);
    expect(r3.status).toBe('BLOCKED');
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('4. Replays detached-turn completion on reconnect without duplicating side effects', async () => {
    const bus = new AsyncHandoffBus();

    // Enqueue with idempotencyKey; duplicate enqueue returns same jobId without side effects
    const r1 = bus.enqueueJob({
      title: 'Run overnight audit',
      conversationId: 'conv-detached',
      channel: 'web',
      idempotencyKey: 'audit-idem-1',
    });
    const r2 = bus.enqueueJob({
      title: 'Run overnight audit',
      conversationId: 'conv-detached',
      channel: 'web',
      idempotencyKey: 'audit-idem-1',
    });
    expect(r2.deduplicated).toBe(true);
    expect(r2.jobId).toBe(r1.jobId);

    // Client disconnects (0 subscribers) before job finishes (simulating cloudflared tunnel drop)
    expect(bus.subscriberCount('conv-detached')).toBe(0);
    expect(bus.markComplete(r1.jobId, 'Audit finished: 0 critical findings.')).toBe(true);

    // Client reconnects and subscribes -> buffered completion replays once with replayed: true
    const frames: HandoffJobUpdateFrame[] = [];
    const unsubscribe = bus.subscribe('conv-detached', {
      clientId: 'ws-reconnect-1',
      send: (f) => frames.push(f),
    });

    expect(frames).toHaveLength(1);
    expect(frames[0].replayed).toBe(true);
    expect(frames[0].event).toBe('job.completed');
    expect(frames[0].message).toContain('0 critical findings');

    unsubscribe();
    const idle = await bus.waitForIdle(100, 'conv-detached');
    expect(idle.idle).toBe(true);
  });

  it('5. Keeps system prompt prefix byte-stable to protect Ollama/Colibri SWA KV cache hits', () => {
    const base = { text: '=== SYSTEM SNAPSHOT ===\nboard: 2 tasks\n=== END SNAPSHOT ===', topics: [] } as any;
    const sys1 = primarySystem({ persona: 'You are Seraph.', base });
    const sys2 = primarySystem({ persona: 'You are Seraph.', base });
    const sent1 = primarySystemAsSent(sys1);
    const sent2 = primarySystemAsSent(sys2);

    expect(sent1).toBe(sent2);
    expect(sent1.startsWith(CHAT_DIRECTIVE)).toBe(true);
  });

  it('6. Keeps all Phase 1-4 modules and extracted server files within complexity budget', () => {
    const repoRoot = process.cwd();
    const strictFiles = [
      'src/core/channels/ingress_admission.ts',
      'src/core/channels/webhook_request_auth.ts',
      'src/core/channels/adapters/teams.ts',
      'src/core/channels/outbound_hygiene.ts',
      'src/core/channels/turn_custody.ts',
      'src/core/channels/reply_shaper.ts',
      'src/core/chat/handoff_bus.ts',
      'src/core/runtime/tool_validation.ts',
      'src/core/runtime/tool_wrap.ts',
      'src/core/runtime/run_guards.ts',
      'src/core/server/api/channels.ts',
      'src/core/server/api/system.ts',
      'src/core/server/http_dispatch.ts',
    ];

    for (const rel of strictFiles) {
      const code = readFileSync(join(repoRoot, rel), 'utf8');
      const analyzed = analyzeSource(code, rel);
      expect(analyzed.lines, `${rel} exceeds maxLines (${DEFAULT_LIMITS.maxLines})`).toBeLessThanOrEqual(DEFAULT_LIMITS.maxLines);
      for (const fn of analyzed.functions) {
        expect(fn.cc, `${rel}::${fn.chain} exceeds maxCc (${DEFAULT_LIMITS.maxCc})`).toBeLessThanOrEqual(DEFAULT_LIMITS.maxCc);
      }
    }

    // Verify server/index.ts is now back under the 800-line ceiling after route/dispatch extraction
    const serverCode = readFileSync(join(repoRoot, 'src/core/server/index.ts'), 'utf8');
    const serverAnalyzed = analyzeSource(serverCode, 'src/core/server/index.ts');
    expect(serverAnalyzed.lines).toBeLessThanOrEqual(DEFAULT_LIMITS.maxLines);
  });
});
