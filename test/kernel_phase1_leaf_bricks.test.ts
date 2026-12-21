import * as http from 'node:http';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  ALL_LEAF_BRICKS,
  composeLeafKernel,
  loadAgentpProfile,
} from '../src/core/kernel/index.js';
import type { ChannelAdapter } from '../src/core/channels/types.js';
import type { AcpReplayLedger } from '../src/core/acp/ledger.js';

describe('Microkernel Phase 1: Lazy Leaf Bricks', () => {
  it('registers only lean-colab leaf bricks, keeps all lazy bricks deferred at boot, and excludes voice/discord/acp', async () => {
    const profile = loadAgentpProfile(resolve(process.cwd(), 'agentp.profile.json'), {
      AGENTP_KIT: 'lean-colab',
    });
    const { kernel, registered } = composeLeafKernel(profile.bricks);

    expect(registered).toContain('chan:adapter-web');
    expect(registered).toContain('proto:lsp');
    expect(registered).not.toContain('voice:duplex');
    expect(registered).not.toContain('chan:adapter-discord');
    expect(registered).not.toContain('proto:acp');

    const boot = await kernel.boot();
    expect(boot.mounted).toEqual([]);
    expect(boot.deferred).toEqual(expect.arrayContaining(['chan:adapter-web', 'proto:lsp']));
    expect(kernel.isMounted('chan:adapter-web')).toBe(false);

    // Lazily activate web adapter on demand
    const web = await kernel.getCapability<ChannelAdapter>('channel:web');
    expect(web.id).toBe('web');
    expect(web.connected).toBe(true);
    expect(kernel.isMounted('chan:adapter-web')).toBe(true);

    await kernel.shutdown();
    expect(web.connected).toBe(false);
  });

  it('lazily activates Discord, WhatsApp, MCP server, and ACP ledger in distributed kit and disposes on server close', async () => {
    const server = http.createServer();
    const profile = loadAgentpProfile(resolve(process.cwd(), 'agentp.profile.json'), {
      AGENTP_KIT: 'distributed',
    });
    const { kernel } = composeLeafKernel(profile.bricks, { server });
    await kernel.boot();

    const discord = await kernel.getCapability<ChannelAdapter>('channel:discord');
    expect(discord.id).toBe('discord');
    expect(discord.connected).toBe(true);

    const whatsapp = await kernel.getCapability<ChannelAdapter>('channel:whatsapp');
    expect(whatsapp.id).toBe('whatsapp');
    expect(whatsapp.connected).toBe(true);

    const acp = await kernel.getCapability<AcpReplayLedger>('proto:acp');
    const ev = acp.append({ runId: 'r-leaf', kind: 'turn.started', actor: 'test', payload: { ok: true } });
    expect(ev.seq).toBe(1);
    expect(acp.verifyChain('r-leaf').ok).toBe(true);

    const mcp = await kernel.getCapability<any>('proto:mcp-server');
    expect(mcp).toBeDefined();

    const health = await kernel.health();
    expect(health['chan:adapter-discord'].status).toBe('ok');
    expect(health['proto:acp'].status).toBe('ok');

    // Closing the server triggers kernel.shutdown() via single-owner SubsystemRegistry
    expect(server.listenerCount('close')).toBe(1);
    server.emit('close');
    await new Promise((r) => setTimeout(r, 30));
    expect(discord.connected).toBe(false);
    expect(whatsapp.connected).toBe(false);
  });

  it('catalogs all leaf bricks with lazy activation and valid metadata', () => {
    expect(ALL_LEAF_BRICKS.length).toBeGreaterThanOrEqual(16);
    for (const brick of ALL_LEAF_BRICKS) {
      expect(brick.activation).toBe('lazy');
      expect(brick.provides?.length).toBeGreaterThanOrEqual(1);
    }
  });
});
