/**
 * Cross-Channel Interactive Primitives (`chan:interactive`): Polls & Live Canvas.
 *
 * Extends `InteractiveApprovalCard` with structured, stateful interactive surfaces
 * that render cleanly across Slack (Block Kit), Teams (Adaptive Cards), Discord
 * (Embeds + ActionRows), Telegram (Inline Keyboards), and plain-text/Markdown
 * fallbacks for Web, Email, WhatsApp, and Webhook channels.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ChannelId, OutboundMessage } from '../types.js';
import { SqliteInteractiveStore } from './store.js';

export { SqliteInteractiveStore } from './store.js';

// ----------------------------------------------------------------------------------------------------------------------
// Schemas & Types
// ----------------------------------------------------------------------------------------------------------------------

export const PollOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
});
export type PollOption = z.infer<typeof PollOptionSchema>;

export const CreatePollInputSchema = z.object({
  pollId: z.string().min(1).max(64).optional(),
  question: z.string().min(1).max(300),
  options: z.array(PollOptionSchema).min(2).max(10),
  multiSelect: z.boolean().default(false),
  anonymous: z.boolean().default(false),
  expiresInMs: z.number().int().positive().max(30 * 24 * 60 * 60 * 1000).optional(),
  channel: z.string().optional(),
  threadId: z.string().optional(),
  createdBy: z.string().optional(),
});
export type CreatePollInput = z.input<typeof CreatePollInputSchema>;

export interface PollRecord {
  pollId: string;
  question: string;
  options: PollOption[];
  multiSelect: boolean;
  anonymous: boolean;
  status: 'open' | 'closed';
  createdAt: number;
  expiresAt?: number;
  closedAt?: number;
  channel?: string;
  threadId?: string;
  createdBy?: string;
  /** Internal map: userId -> selected option IDs. */
  votes: Map<string, Set<string>>;
}

export interface PollOptionTally {
  id: string;
  label: string;
  count: number;
  percentage: number;
  voters?: string[];
}

export interface PollResults {
  pollId: string;
  question: string;
  status: 'open' | 'closed';
  anonymous: boolean;
  multiSelect: boolean;
  totalVoters: number;
  totalVotes: number;
  tallies: PollOptionTally[];
}

export const CanvasBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('heading'),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
    text: z.string().min(1).max(240),
  }),
  z.object({
    type: z.literal('markdown'),
    text: z.string().min(1).max(4000),
  }),
  z.object({
    type: z.literal('kv'),
    items: z
      .array(z.object({ key: z.string().min(1).max(80), value: z.string().max(400) }))
      .min(1)
      .max(20),
  }),
  z.object({
    type: z.literal('table'),
    headers: z.array(z.string().min(1).max(80)).min(1).max(8),
    rows: z.array(z.array(z.string().max(200)).max(8)).max(50),
  }),
  z.object({
    type: z.literal('checklist'),
    items: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          label: z.string().min(1).max(240),
          checked: z.boolean().default(false),
        })
      )
      .min(1)
      .max(30),
  }),
  z.object({
    type: z.literal('actions'),
    buttons: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          label: z.string().min(1).max(80),
          style: z.enum(['primary', 'danger', 'default']).default('default'),
          value: z.string().max(200).optional(),
        })
      )
      .min(1)
      .max(5),
  }),
  z.object({
    type: z.literal('divider'),
  }),
]);
export type CanvasBlock = z.infer<typeof CanvasBlockSchema>;

export const CreateCanvasInputSchema = z.object({
  canvasId: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(200),
  blocks: z.array(CanvasBlockSchema).max(50).default([]),
  channel: z.string().optional(),
  threadId: z.string().optional(),
  createdBy: z.string().optional(),
});
export type CreateCanvasInput = z.input<typeof CreateCanvasInputSchema>;

export interface CanvasDocument {
  canvasId: string;
  title: string;
  version: number;
  status: 'active' | 'archived';
  blocks: CanvasBlock[];
  createdAt: number;
  updatedAt: number;
  channel?: string;
  threadId?: string;
  createdBy?: string;
}

export interface CanvasPatch {
  title?: string;
  replaceBlocks?: CanvasBlock[];
  appendBlocks?: CanvasBlock[];
  toggleChecklistItem?: { itemId: string; checked?: boolean };
  expectedVersion?: number;
}

export interface RenderedInteractiveMessage extends OutboundMessage {
  /** Platform-specific interactive payload (Slack blocks, Teams Adaptive Card, Discord embed/components, Telegram keyboard). */
  platformPayload?: Record<string, unknown>;
}

export interface InteractiveSurfaceManagerOptions {
  /** Optional SQLite database file path (or `:memory:`). When set, polls, votes, and canvases persist across restarts. */
  dbPath?: string;
  maxPolls?: number;
  maxCanvases?: number;
  maxBlocksPerCanvas?: number;
  now?: () => number;
}

function cleanLine(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
}

// ----------------------------------------------------------------------------------------------------------------------
// Cross-Channel Renderers
// ----------------------------------------------------------------------------------------------------------------------

/** Renders a poll into a channel-appropriate OutboundMessage + optional platform-native payload. */
export function renderPollOutbound(
  poll: PollRecord,
  channel: ChannelId | string = 'web'
): RenderedInteractiveMessage {
  const tallyMap = new Map<string, number>();
  for (const opt of poll.options) tallyMap.set(opt.id, 0);
  for (const selected of poll.votes.values()) {
    for (const id of selected) {
      if (tallyMap.has(id)) tallyMap.set(id, (tallyMap.get(id) ?? 0) + 1);
    }
  }
  const totalVotes = [...tallyMap.values()].reduce((a, b) => a + b, 0);

  const optionLines = poll.options.map((opt, idx) => {
    const count = tallyMap.get(opt.id) ?? 0;
    const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    return `${idx + 1}. ${cleanLine(opt.label)} (${count} vote${count === 1 ? '' : 's'}, ${pct}%)`;
  });

  const statusTag = poll.status === 'closed' ? ' [CLOSED]' : '';
  const hint =
    poll.status === 'open'
      ? `Reply /vote ${poll.pollId} <option-number>${poll.multiSelect ? ' (multiple allowed)' : ''}`
      : 'Voting is closed.';

  const text = `Poll${statusTag}: ${cleanLine(poll.question)}\n${optionLines.join('\n')}\n${hint}`;
  const markdown = `**Poll${statusTag}: ${cleanLine(poll.question)}**\n${optionLines.map((l) => `- ${l}`).join('\n')}\n\n_${hint}_`;

  let platformPayload: Record<string, unknown> | undefined;

  if (channel === 'slack') {
    platformPayload = {
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: `Poll${statusTag}: ${cleanLine(poll.question)}`.slice(0, 150) } },
        { type: 'section', text: { type: 'mrkdwn', text: optionLines.join('\n') } },
        ...(poll.status === 'open'
          ? [
              {
                type: 'actions',
                elements: poll.options.slice(0, 5).map((opt) => ({
                  type: 'button',
                  text: { type: 'plain_text', text: cleanLine(opt.label).slice(0, 75) },
                  action_id: `poll_vote:${poll.pollId}:${opt.id}`,
                  value: opt.id,
                })),
              },
            ]
          : []),
      ],
    };
  } else if (channel === 'teams') {
    platformPayload = {
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        { type: 'TextBlock', text: `Poll${statusTag}: ${cleanLine(poll.question)}`, weight: 'Bolder', size: 'Medium', wrap: true },
        ...optionLines.map((line) => ({ type: 'TextBlock', text: line, wrap: true })),
      ],
      actions:
        poll.status === 'open'
          ? poll.options.slice(0, 6).map((opt) => ({
              type: 'Action.Submit',
              title: cleanLine(opt.label).slice(0, 75),
              data: { kind: 'poll_vote', pollId: poll.pollId, optionId: opt.id },
            }))
          : [],
    };
  } else if (channel === 'telegram') {
    platformPayload = {
      reply_markup: {
        inline_keyboard:
          poll.status === 'open'
            ? poll.options.map((opt) => [
                {
                  text: cleanLine(opt.label).slice(0, 64),
                  callback_data: `poll:${poll.pollId}:${opt.id}`.slice(0, 64),
                },
              ])
            : [],
      },
    };
  } else if (channel === 'discord') {
    platformPayload = {
      embeds: [
        {
          title: `Poll${statusTag}: ${cleanLine(poll.question)}`.slice(0, 256),
          description: optionLines.join('\n'),
          footer: { text: `Poll ID: ${poll.pollId} • ${poll.votes.size} voter(s)` },
        },
      ],
      components:
        poll.status === 'open'
          ? [
              {
                type: 1,
                components: poll.options.slice(0, 5).map((opt) => ({
                  type: 2,
                  style: 1,
                  label: cleanLine(opt.label).slice(0, 80),
                  custom_id: `poll:${poll.pollId}:${opt.id}`.slice(0, 100),
                })),
              },
            ]
          : [],
    };
  }

  return { text, markdown, ...(platformPayload ? { platformPayload } : {}) };
}

function renderCanvasBlockText(block: CanvasBlock): string {
  switch (block.type) {
    case 'heading':
      return `${'#'.repeat(block.level)} ${cleanLine(block.text)}`;
    case 'markdown':
      return cleanLine(block.text);
    case 'kv':
      return block.items.map((it) => `${cleanLine(it.key)}: ${cleanLine(it.value)}`).join('\n');
    case 'table': {
      const header = `| ${block.headers.map(cleanLine).join(' | ')} |`;
      const sep = `| ${block.headers.map(() => '---').join(' | ')} |`;
      const rows = block.rows.map((r) => `| ${r.map(cleanLine).join(' | ')} |`);
      return [header, sep, ...rows].join('\n');
    }
    case 'checklist':
      return block.items.map((it) => `- [${it.checked ? 'x' : ' '}] ${cleanLine(it.label)}`).join('\n');
    case 'actions':
      return `Actions: ${block.buttons.map((b) => `[${cleanLine(b.label)}]`).join(' ')}`;
    case 'divider':
      return '---';
  }
}

/** Renders a CanvasDocument into a channel-ready OutboundMessage + platform-native payload. */
export function renderCanvasOutbound(
  canvas: CanvasDocument,
  channel: ChannelId | string = 'web'
): RenderedInteractiveMessage {
  const header = `${cleanLine(canvas.title)} (v${canvas.version}${canvas.status === 'archived' ? ', archived' : ''})`;
  const renderedBlocks = canvas.blocks.map(renderCanvasBlockText).filter(Boolean);
  const body = renderedBlocks.join('\n\n');
  const text = body ? `${header}\n\n${body}` : header;
  const markdown = body ? `## ${header}\n\n${body}` : `## ${header}`;

  const allButtons = canvas.blocks.flatMap((b) => (b.type === 'actions' ? b.buttons : []));
  let platformPayload: Record<string, unknown> | undefined;

  if (channel === 'slack') {
    const slackBlocks: Array<Record<string, unknown>> = [
      { type: 'header', text: { type: 'plain_text', text: header.slice(0, 150) } },
    ];
    for (const b of canvas.blocks) {
      if (b.type === 'divider') {
        slackBlocks.push({ type: 'divider' });
      } else if (b.type === 'actions') {
        slackBlocks.push({
          type: 'actions',
          elements: b.buttons.map((btn) => ({
            type: 'button',
            text: { type: 'plain_text', text: cleanLine(btn.label).slice(0, 75) },
            action_id: `canvas_action:${canvas.canvasId}:${btn.id}`,
            ...(btn.value ? { value: btn.value } : {}),
            ...(btn.style === 'primary' ? { style: 'primary' } : btn.style === 'danger' ? { style: 'danger' } : {}),
          })),
        });
      } else {
        slackBlocks.push({
          type: 'section',
          text: { type: 'mrkdwn', text: renderCanvasBlockText(b).slice(0, 2900) },
        });
      }
    }
    platformPayload = { blocks: slackBlocks };
  } else if (channel === 'teams') {
    platformPayload = {
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        { type: 'TextBlock', text: header, weight: 'Bolder', size: 'Medium', wrap: true },
        ...renderedBlocks.map((chunk) => ({ type: 'TextBlock', text: chunk, wrap: true })),
      ],
      actions: allButtons.slice(0, 6).map((btn) => ({
        type: 'Action.Submit',
        title: cleanLine(btn.label).slice(0, 75),
        data: { kind: 'canvas_action', canvasId: canvas.canvasId, actionId: btn.id, value: btn.value },
      })),
    };
  } else if (channel === 'discord') {
    platformPayload = {
      embeds: [
        {
          title: header.slice(0, 256),
          description: body.slice(0, 4000),
          footer: { text: `Canvas: ${canvas.canvasId} • v${canvas.version}` },
        },
      ],
      ...(allButtons.length > 0
        ? {
            components: [
              {
                type: 1,
                components: allButtons.slice(0, 5).map((btn) => ({
                  type: 2,
                  style: btn.style === 'danger' ? 4 : btn.style === 'primary' ? 1 : 2,
                  label: cleanLine(btn.label).slice(0, 80),
                  custom_id: `canvas:${canvas.canvasId}:${btn.id}`.slice(0, 100),
                })),
              },
            ],
          }
        : {}),
    };
  } else if (channel === 'telegram' && allButtons.length > 0) {
    platformPayload = {
      reply_markup: {
        inline_keyboard: allButtons.map((btn) => [
          {
            text: cleanLine(btn.label).slice(0, 64),
            callback_data: `canvas:${canvas.canvasId}:${btn.id}`.slice(0, 64),
          },
        ]),
      },
    };
  }

  return { text, markdown, ...(platformPayload ? { platformPayload } : {}) };
}

// ----------------------------------------------------------------------------------------------------------------------
// Stateful Interactive Surface Manager
// ----------------------------------------------------------------------------------------------------------------------

export class InteractiveSurfaceManager {
  private readonly polls = new Map<string, PollRecord>();
  private readonly canvases = new Map<string, CanvasDocument>();
  private readonly store?: SqliteInteractiveStore;
  private readonly maxPolls: number;
  private readonly maxCanvases: number;
  private readonly maxBlocksPerCanvas: number;
  private readonly now: () => number;

  constructor(options: InteractiveSurfaceManagerOptions = {}) {
    this.maxPolls = Math.max(1, options.maxPolls ?? 200);
    this.maxCanvases = Math.max(1, options.maxCanvases ?? 200);
    this.maxBlocksPerCanvas = Math.max(1, options.maxBlocksPerCanvas ?? 50);
    this.now = options.now ?? Date.now;
    if (options.dbPath) {
      this.store = new SqliteInteractiveStore(options.dbPath);
      for (const poll of this.store.loadAllPolls()) {
        this.polls.set(poll.pollId, poll);
      }
      for (const canvas of this.store.loadAllCanvases()) {
        this.canvases.set(canvas.canvasId, canvas);
      }
    }
  }

  // ---- Polls ----

  createPoll(input: CreatePollInput): PollRecord {
    const parsed = CreatePollInputSchema.parse(input);
    const optionIds = new Set(parsed.options.map((o) => o.id));
    if (optionIds.size !== parsed.options.length) {
      throw new Error('Poll options must have unique IDs');
    }

    const pollId = parsed.pollId ?? `poll_${randomUUID().slice(0, 8)}`;
    const nowMs = this.now();
    const record: PollRecord = {
      pollId,
      question: cleanLine(parsed.question),
      options: parsed.options.map((o) => ({ id: o.id, label: cleanLine(o.label) })),
      multiSelect: parsed.multiSelect,
      anonymous: parsed.anonymous,
      status: 'open',
      createdAt: nowMs,
      ...(parsed.expiresInMs ? { expiresAt: nowMs + parsed.expiresInMs } : {}),
      ...(parsed.channel ? { channel: parsed.channel } : {}),
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
      votes: new Map(),
    };

    if (this.polls.size >= this.maxPolls && !this.polls.has(pollId)) {
      const oldest = this.polls.keys().next().value;
      if (oldest !== undefined) {
        this.polls.delete(oldest);
        this.store?.deletePoll(oldest);
      }
    }
    this.polls.set(pollId, record);
    this.store?.savePoll(record);
    return record;
  }

  getPoll(pollId: string): PollRecord | undefined {
    const poll = this.polls.get(pollId);
    if (!poll) return undefined;
    if (poll.status === 'open' && poll.expiresAt !== undefined && this.now() >= poll.expiresAt) {
      poll.status = 'closed';
      poll.closedAt = poll.expiresAt;
      this.store?.updatePollStatus(poll.pollId, 'closed', poll.closedAt);
    }
    return poll;
  }

  castVote(pollId: string, userId: string, optionIds: string | string[]): PollResults {
    const poll = this.getPoll(pollId);
    if (!poll) throw new Error(`Poll "${pollId}" not found`);
    if (poll.status !== 'open') throw new Error(`Poll "${pollId}" is closed`);
    if (!userId.trim()) throw new Error('userId is required to vote');

    const requested = Array.isArray(optionIds) ? optionIds : [optionIds];
    const unique = [...new Set(requested)];
    if (unique.length === 0) throw new Error('At least one optionId is required');
    if (!poll.multiSelect && unique.length > 1) {
      throw new Error(`Poll "${pollId}" only allows a single selection`);
    }

    const validIds = new Set(poll.options.map((o) => o.id));
    for (const id of unique) {
      if (!validIds.has(id)) throw new Error(`Unknown option "${id}" for poll "${pollId}"`);
    }

    poll.votes.set(userId, new Set(unique));
    this.store?.saveVote(pollId, userId, unique, this.now());
    return this.getPollResults(pollId);
  }

  closePoll(pollId: string): PollResults {
    const poll = this.getPoll(pollId);
    if (!poll) throw new Error(`Poll "${pollId}" not found`);
    if (poll.status !== 'closed') {
      poll.status = 'closed';
      poll.closedAt = this.now();
      this.store?.updatePollStatus(poll.pollId, 'closed', poll.closedAt);
    }
    return this.getPollResults(pollId);
  }

  getPollResults(pollId: string): PollResults {
    const poll = this.getPoll(pollId);
    if (!poll) throw new Error(`Poll "${pollId}" not found`);

    const votersByOption = new Map<string, string[]>();
    for (const opt of poll.options) votersByOption.set(opt.id, []);

    let totalVotes = 0;
    for (const [uid, selected] of poll.votes.entries()) {
      for (const optId of selected) {
        const list = votersByOption.get(optId);
        if (list) {
          list.push(uid);
          totalVotes++;
        }
      }
    }

    const tallies: PollOptionTally[] = poll.options.map((opt) => {
      const voters = votersByOption.get(opt.id) ?? [];
      const count = voters.length;
      return {
        id: opt.id,
        label: opt.label,
        count,
        percentage: totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0,
        ...(poll.anonymous ? {} : { voters }),
      };
    });

    return {
      pollId: poll.pollId,
      question: poll.question,
      status: poll.status,
      anonymous: poll.anonymous,
      multiSelect: poll.multiSelect,
      totalVoters: poll.votes.size,
      totalVotes,
      tallies,
    };
  }

  // ---- Canvas ----

  createCanvas(input: CreateCanvasInput): CanvasDocument {
    const parsed = CreateCanvasInputSchema.parse(input);
    if (parsed.blocks.length > this.maxBlocksPerCanvas) {
      throw new Error(`Canvas exceeds maxBlocksPerCanvas (${this.maxBlocksPerCanvas})`);
    }

    const canvasId = parsed.canvasId ?? `canvas_${randomUUID().slice(0, 8)}`;
    const nowMs = this.now();
    const doc: CanvasDocument = {
      canvasId,
      title: cleanLine(parsed.title),
      version: 1,
      status: 'active',
      blocks: parsed.blocks,
      createdAt: nowMs,
      updatedAt: nowMs,
      ...(parsed.channel ? { channel: parsed.channel } : {}),
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
    };

    if (this.canvases.size >= this.maxCanvases && !this.canvases.has(canvasId)) {
      const oldest = this.canvases.keys().next().value;
      if (oldest !== undefined) {
        this.canvases.delete(oldest);
        this.store?.deleteCanvas(oldest);
      }
    }
    this.canvases.set(canvasId, doc);
    this.store?.saveCanvas(doc);
    return doc;
  }

  getCanvas(canvasId: string): CanvasDocument | undefined {
    return this.canvases.get(canvasId);
  }

  updateCanvas(canvasId: string, patch: CanvasPatch): CanvasDocument {
    const doc = this.canvases.get(canvasId);
    if (!doc) throw new Error(`Canvas "${canvasId}" not found`);
    if (doc.status !== 'active') throw new Error(`Canvas "${canvasId}" is archived`);
    if (patch.expectedVersion !== undefined && doc.version !== patch.expectedVersion) {
      throw new Error(`Canvas version conflict: expected v${patch.expectedVersion}, actual v${doc.version}`);
    }

    let nextBlocks = doc.blocks.map((b) =>
      b.type === 'checklist' ? { ...b, items: b.items.map((it) => ({ ...it })) } : b
    );

    if (patch.replaceBlocks) {
      const validated = z.array(CanvasBlockSchema).parse(patch.replaceBlocks);
      nextBlocks = validated;
    }

    if (patch.appendBlocks) {
      const validated = z.array(CanvasBlockSchema).parse(patch.appendBlocks);
      nextBlocks = [...nextBlocks, ...validated];
    }

    if (nextBlocks.length > this.maxBlocksPerCanvas) {
      throw new Error(`Canvas exceeds maxBlocksPerCanvas (${this.maxBlocksPerCanvas})`);
    }

    if (patch.toggleChecklistItem) {
      let found = false;
      for (const block of nextBlocks) {
        if (block.type !== 'checklist') continue;
        for (const item of block.items) {
          if (item.id === patch.toggleChecklistItem.itemId) {
            item.checked = patch.toggleChecklistItem.checked ?? !item.checked;
            found = true;
          }
        }
      }
      if (!found) {
        throw new Error(`Checklist item "${patch.toggleChecklistItem.itemId}" not found in canvas "${canvasId}"`);
      }
    }

    doc.title = patch.title ? cleanLine(patch.title) : doc.title;
    doc.blocks = nextBlocks;
    doc.version += 1;
    doc.updatedAt = this.now();
    this.store?.saveCanvas(doc);
    return doc;
  }

  archiveCanvas(canvasId: string): CanvasDocument {
    const doc = this.canvases.get(canvasId);
    if (!doc) throw new Error(`Canvas "${canvasId}" not found`);
    doc.status = 'archived';
    doc.updatedAt = this.now();
    this.store?.saveCanvas(doc);
    return doc;
  }

  stats(): { polls: number; canvases: number } {
    return { polls: this.polls.size, canvases: this.canvases.size };
  }

  clear(): void {
    this.polls.clear();
    this.canvases.clear();
    this.store?.clearAll();
  }

  close(): void {
    this.store?.close();
  }
}
