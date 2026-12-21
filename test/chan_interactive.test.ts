import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  InteractiveSurfaceManager,
  renderCanvasOutbound,
  renderPollOutbound,
} from '../src/core/channels/interactive/index.js';
import { composeKernel, DEFAULT_LEGO_KITS } from '../src/core/kernel/index.js';

describe('chan:interactive — Cross-Channel Polls & Canvas Primitives', () => {
  describe('Polls lifecycle & voting rules', () => {
    it('supports single-choice vote replacement, multi-select, anonymous voter redaction, and expiry/close enforcement', () => {
      let nowMs = 1_000_000;
      const mgr = new InteractiveSurfaceManager({ now: () => nowMs });

      const poll = mgr.createPoll({
        pollId: 'deploy-window',
        question: 'When should we deploy v2.4?',
        options: [
          { id: 'now', label: 'Immediately' },
          { id: 'tonight', label: 'Tonight 22:00 UTC' },
        ],
        multiSelect: false,
        expiresInMs: 60_000,
      });

      // Single-choice rejects multiple options
      expect(() => mgr.castVote(poll.pollId, 'u1', ['now', 'tonight'])).toThrow(/single selection/i);
      // Invalid option rejected
      expect(() => mgr.castVote(poll.pollId, 'u1', 'invalid')).toThrow(/Unknown option/i);

      // u1 votes 'now', then switches to 'tonight' (no double-counting)
      mgr.castVote(poll.pollId, 'u1', 'now');
      mgr.castVote(poll.pollId, 'u2', 'now');
      const updated = mgr.castVote(poll.pollId, 'u1', 'tonight');
      expect(updated.totalVoters).toBe(2);
      expect(updated.totalVotes).toBe(2);
      expect(updated.tallies.find((t) => t.id === 'now')?.voters).toEqual(['u2']);
      expect(updated.tallies.find((t) => t.id === 'tonight')?.voters).toEqual(['u1']);

      // Expiry auto-closes poll
      nowMs += 60_001;
      expect(() => mgr.castVote(poll.pollId, 'u3', 'now')).toThrow(/closed/i);
      expect(mgr.getPollResults(poll.pollId).status).toBe('closed');

      // Anonymous multi-select poll omits voter IDs
      const anon = mgr.createPoll({
        question: 'Topics for retro?',
        options: [
          { id: 'perf', label: 'Performance' },
          { id: 'dx', label: 'DX' },
          { id: 'docs', label: 'Docs' },
        ],
        multiSelect: true,
        anonymous: true,
      });
      const anonRes = mgr.castVote(anon.pollId, 'alice', ['perf', 'docs']);
      expect(anonRes.totalVoters).toBe(1);
      expect(anonRes.totalVotes).toBe(2);
      expect(anonRes.tallies[0].voters).toBeUndefined();
      expect(mgr.closePoll(anon.pollId).status).toBe('closed');
    });

    it('renders platform-native poll payloads for Slack, Teams, Discord, Telegram, and plain fallback', () => {
      const mgr = new InteractiveSurfaceManager();
      const poll = mgr.createPoll({
        pollId: 'p1',
        question: 'Pick a color',
        options: [
          { id: 'blue', label: 'Blue' },
          { id: 'green', label: 'Green' },
        ],
      });
      mgr.castVote('p1', 'u1', 'blue');

      const slack = renderPollOutbound(poll, 'slack');
      expect((slack.platformPayload as any)?.blocks).toHaveLength(3);
      expect((slack.platformPayload as any)?.blocks[2].elements[0].action_id).toBe('poll_vote:p1:blue');

      const teams = renderPollOutbound(poll, 'teams');
      expect((teams.platformPayload as any)?.type).toBe('AdaptiveCard');
      expect((teams.platformPayload as any)?.actions).toHaveLength(2);

      const discord = renderPollOutbound(poll, 'discord');
      expect((discord.platformPayload as any)?.embeds[0].title).toContain('Pick a color');
      expect((discord.platformPayload as any)?.components[0].components[0].custom_id).toBe('poll:p1:blue');

      const telegram = renderPollOutbound(poll, 'telegram');
      expect((telegram.platformPayload as any)?.reply_markup.inline_keyboard).toHaveLength(2);

      const web = renderPollOutbound(poll, 'web');
      expect(web.platformPayload).toBeUndefined();
      expect(web.text).toContain('/vote p1 <option-number>');
      expect(web.text).toContain('1. Blue (1 vote, 100%)');
    });
  });

  describe('Live Canvas lifecycle & cross-channel rendering', () => {
    it('supports versioned updates, checklist toggling, optimistic concurrency, archive protection, and rendering', () => {
      const mgr = new InteractiveSurfaceManager({ maxBlocksPerCanvas: 10 });

      const doc = mgr.createCanvas({
        canvasId: 'release-plan',
        title: 'Release v2.4 Checklist',
        blocks: [
          { type: 'heading', level: 2, text: 'Preflight' },
          {
            type: 'checklist',
            items: [
              { id: 'tests', label: 'Run CI tests', checked: false },
              { id: 'tag', label: 'Tag release', checked: false },
            ],
          },
          {
            type: 'actions',
            buttons: [{ id: 'ship', label: 'Ship It', style: 'primary', value: 'v2.4' }],
          },
        ],
      });
      expect(doc.version).toBe(1);

      // Toggle checklist item + append KV block
      const v2 = mgr.updateCanvas('release-plan', {
        expectedVersion: 1,
        toggleChecklistItem: { itemId: 'tests', checked: true },
        appendBlocks: [{ type: 'kv', items: [{ key: 'Owner', value: 'Alice' }] }],
      });
      expect(v2.version).toBe(2);

      // Stale expectedVersion rejected
      expect(() =>
        mgr.updateCanvas('release-plan', { expectedVersion: 1, title: 'Stale' })
      ).toThrow(/version conflict/i);

      // Cross-channel rendering
      const slack = renderCanvasOutbound(v2, 'slack');
      expect((slack.platformPayload as any)?.blocks.length).toBeGreaterThanOrEqual(4);
      expect(slack.markdown).toContain('- [x] Run CI tests');
      expect(slack.markdown).toContain('Owner: Alice');

      const teams = renderCanvasOutbound(v2, 'teams');
      expect((teams.platformPayload as any)?.type).toBe('AdaptiveCard');
      expect((teams.platformPayload as any)?.actions[0].title).toBe('Ship It');

      const discord = renderCanvasOutbound(v2, 'discord');
      expect((discord.platformPayload as any)?.components[0].components[0].custom_id).toBe('canvas:release-plan:ship');

      const telegram = renderCanvasOutbound(v2, 'telegram');
      expect((telegram.platformPayload as any)?.reply_markup.inline_keyboard[0][0].callback_data).toBe(
        'canvas:release-plan:ship'
      );

      // Archive blocks further mutations
      mgr.archiveCanvas('release-plan');
      expect(() => mgr.updateCanvas('release-plan', { title: 'After archive' })).toThrow(/archived/i);
    });
  });

  describe('Kernel Lego Brick integration (chan:interactive)', () => {
    it('keeps chan:interactive out of lean-colab and lazily boots tools in strict mode', async () => {
      expect(DEFAULT_LEGO_KITS['lean-colab']).not.toContain('chan:interactive');
      expect(DEFAULT_LEGO_KITS['local-powerstation']).toContain('chan:interactive');
      expect(DEFAULT_LEGO_KITS.distributed).toContain('chan:interactive');

      const { kernel, skipped } = composeKernel(['chan:interactive'], { strict: true });
      expect(skipped).toEqual([]);

      const boot = await kernel.boot();
      expect(boot.deferred).toContain('chan:interactive');

      const cap = await kernel.getCapability<{ manager: InteractiveSurfaceManager }>('chan:interactive');
      expect(cap.manager).toBeInstanceOf(InteractiveSurfaceManager);
      expect(kernel.getTool('chan_poll_create')).toBeDefined();
      expect(kernel.getTool('chan_poll_vote')).toBeDefined();
      expect(kernel.getTool('chan_poll_results')).toBeDefined();
      expect(kernel.getTool('chan_canvas_create')).toBeDefined();
      expect(kernel.getTool('chan_canvas_update')).toBeDefined();

      await kernel.shutdown();
      expect(kernel.getTool('chan_poll_create')).toBeUndefined();
      expect(kernel.getTool('chan_canvas_create')).toBeUndefined();
    });

    it('persists polls, votes, and versioned canvases in SQLite across restarts and kernel reboots', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agentp-interactive-db-'));
      const dbPath = join(dir, 'interactive.sqlite');
      try {
        // Boot #1: create poll, cast vote, create & update canvas, then shutdown
        const first = composeKernel(['chan:interactive'], {
          strict: true,
          configs: { 'chan:interactive': { dbPath } },
        });
        await first.kernel.boot();
        const cap1 = await first.kernel.getCapability<{ manager: InteractiveSurfaceManager }>('chan:interactive');

        cap1.manager.createPoll({
          pollId: 'durable-poll',
          question: 'Ship tonight?',
          options: [
            { id: 'yes', label: 'Yes' },
            { id: 'no', label: 'No' },
          ],
        });
        cap1.manager.castVote('durable-poll', 'alice', 'yes');
        cap1.manager.castVote('durable-poll', 'bob', 'yes');

        cap1.manager.createCanvas({
          canvasId: 'durable-canvas',
          title: 'Launch Checklist',
          blocks: [
            {
              type: 'checklist',
              items: [{ id: 'db', label: 'Verify SQLite durability', checked: false }],
            },
          ],
        });
        cap1.manager.updateCanvas('durable-canvas', {
          expectedVersion: 1,
          toggleChecklistItem: { itemId: 'db', checked: true },
        });

        await first.kernel.shutdown();

        // Boot #2: new kernel instance against the same SQLite file
        const second = composeKernel(['chan:interactive'], {
          strict: true,
          configs: { 'chan:interactive': { dbPath } },
        });
        await second.kernel.boot();
        const cap2 = await second.kernel.getCapability<{ manager: InteractiveSurfaceManager }>('chan:interactive');

        const results = cap2.manager.getPollResults('durable-poll');
        expect(results.totalVoters).toBe(2);
        expect(results.tallies.find((t) => t.id === 'yes')?.count).toBe(2);
        expect(results.tallies.find((t) => t.id === 'yes')?.voters).toEqual(expect.arrayContaining(['alice', 'bob']));

        const restoredCanvas = cap2.manager.getCanvas('durable-canvas');
        expect(restoredCanvas?.version).toBe(2);
        expect(restoredCanvas?.title).toBe('Launch Checklist');
        const checklist = restoredCanvas?.blocks[0];
        expect(checklist?.type === 'checklist' && checklist.items[0].checked).toBe(true);

        await second.kernel.shutdown();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
