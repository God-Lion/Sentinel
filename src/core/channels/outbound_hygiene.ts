/**
 * Outbound delivery hygiene and inbound burst coalescing for external chat channels:
 * - `NO_REPLY` / `isRenderablePayload` silent-reply suppression
 * - Per-`(channel, threadId, senderId)` inbound burst debouncer with `maxWaitMs`
 * - Fence-aware markdown chunking for length-limited external adapters (Telegram, Slack, Discord, WhatsApp, Teams)
 */
import type { ChannelId, InboundMessage } from './types.js';

export const SILENT_NO_REPLY_TOKEN = 'NO_REPLY';

const SILENT_TOKEN_RE = /^\s*(?:\[\s*)?(?:NO_REPLY|SILENT_NOOP)(?:\s*\])?\s*$/i;

/**
 * Returns false when an outbound payload is empty or carries an explicit silent-suppression token
 * (`NO_REPLY`, `[NO_REPLY]`, `SILENT_NOOP`), preventing heartbeat/no-op noise in `chat.db` or channels.
 */
export function isRenderablePayload(text?: string, markdown?: string, silent?: boolean): boolean {
  if (silent === true) return false;
  const t = (text ?? '').trim();
  const m = (markdown ?? '').trim();
  if (!t && !m) return false;
  if (SILENT_TOKEN_RE.test(t) && (!m || SILENT_TOKEN_RE.test(m))) return false;
  return true;
}

/** Per-channel safe character limits for external adapters (web & voice are never chunked). */
export const CHANNEL_MAX_CHARS: Partial<Record<ChannelId, number>> = {
  discord: 2000,
  slack: 3800,
  teams: 4000,
  telegram: 4096,
  whatsapp: 4096,
};

/**
 * Splits `text` into chunks of at most `maxChars` characters while keeping fenced code blocks
 * (```` ```lang ... ``` ````) syntactically balanced across chunk boundaries.
 */
export function chunkMarkdownFenceAware(text: string, maxChars: number): string[] {
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return [text];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLen = 0;
  let openFence: string | null = null; // e.g. "```ts"

  const fenceLineMatch = (line: string): string | null => {
    const m = /^(\s*```[^\n]*)$/.exec(line);
    return m ? m[1].trim() : null;
  };

  const flush = () => {
    if (currentLines.length === 0) return;
    if (openFence) {
      currentLines.push('```');
    }
    chunks.push(currentLines.join('\n'));
    currentLines = openFence ? [openFence] : [];
    currentLen = openFence ? openFence.length : 0;
  };

  for (const rawLine of lines) {
    // Reserve space for closing ``` if inside a code block
    const reserve = openFence ? 4 : 0;
    const effectiveLimit = Math.max(32, limit - reserve);

    // Handle a single line longer than effectiveLimit by hard-slicing it
    if (rawLine.length > effectiveLimit) {
      if (currentLines.length > (openFence ? 1 : 0)) flush();
      let rest = rawLine;
      while (rest.length > effectiveLimit) {
        currentLines.push(rest.slice(0, effectiveLimit));
        currentLen += effectiveLimit + 1;
        rest = rest.slice(effectiveLimit);
        flush();
      }
      if (rest.length > 0) {
        currentLines.push(rest);
        currentLen += rest.length + 1;
      }
      continue;
    }

    const addedLen = (currentLines.length > 0 ? 1 : 0) + rawLine.length;
    if (currentLen + addedLen > effectiveLimit && currentLines.length > (openFence ? 1 : 0)) {
      flush();
    }

    currentLines.push(rawLine);
    currentLen += (currentLines.length > 1 ? 1 : 0) + rawLine.length;

    const fence = fenceLineMatch(rawLine);
    if (fence) {
      if (openFence === null) {
        openFence = fence;
      } else if (fence === '```') {
        openFence = null;
      }
    }
  }

  if (currentLines.length > 0) {
    // Avoid emitting an orphan fence-only tail chunk
    const hasContent = !(openFence && currentLines.length === 1 && currentLines[0] === openFence);
    if (hasContent) {
      chunks.push(currentLines.join('\n'));
    }
  }
  return chunks.length > 0 ? chunks : [text.slice(0, limit)];
}

export interface DebouncerOptions {
  /** Quiet window before flushing a burst (default 600ms). */
  windowMs?: number;
  /** Maximum delay from the first message in a burst before forcing flush (default 2500ms). */
  maxWaitMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

interface PendingBurst {
  messages: InboundMessage[];
  firstAt: number;
  timer: NodeJS.Timeout;
  maxTimer: NodeJS.Timeout;
}

/**
 * Coalesces rapid-fire messages from the same `(channel, threadId, userId)` into a single
 * newline-joined `InboundMessage` turn. Slash commands, voice notes, and attachments bypass
 * debouncing and flush immediately.
 */
export class InboundBurstDebouncer {
  private readonly windowMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingBurst>();

  constructor(
    private readonly onFlush: (merged: InboundMessage) => void | Promise<void>,
    options: DebouncerOptions = {}
  ) {
    this.windowMs = Math.max(0, options.windowMs ?? 600);
    this.maxWaitMs = Math.max(this.windowMs, options.maxWaitMs ?? 2500);
    this.now = options.now ?? Date.now;
  }

  private keyOf(msg: InboundMessage): string {
    return `${msg.channel}:${msg.threadId}:${msg.userId}`;
  }

  private shouldBypass(msg: InboundMessage): boolean {
    if (this.windowMs === 0) return true;
    if (msg.channel === 'web') return true;
    if (msg.kind === 'command' || msg.kind === 'voice' || msg.kind === 'image' || msg.kind === 'file') return true;
    if (msg.attachments && msg.attachments.length > 0) return true;
    const text = (msg.text ?? '').trim();
    if (!msg.commandInterpretationSuppressed && text.startsWith('/')) return true;
    return false;
  }

  push(msg: InboundMessage): void {
    const key = this.keyOf(msg);
    if (this.shouldBypass(msg)) {
      this.flushKey(key);
      void this.onFlush(msg);
      return;
    }

    const existing = this.pending.get(key);
    if (existing) {
      existing.messages.push(msg);
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => this.flushKey(key), this.windowMs);
      existing.timer.unref?.();
      return;
    }

    const timer = setTimeout(() => this.flushKey(key), this.windowMs);
    const maxTimer = setTimeout(() => this.flushKey(key), this.maxWaitMs);
    timer.unref?.();
    maxTimer.unref?.();
    this.pending.set(key, {
      messages: [msg],
      firstAt: this.now(),
      timer,
      maxTimer,
    });
  }

  flushKey(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    clearTimeout(entry.maxTimer);

    const last = entry.messages[entry.messages.length - 1]!;
    if (entry.messages.length === 1) {
      void this.onFlush(last);
      return;
    }

    const mergedText = entry.messages
      .map((m) => (m.text ?? '').trim())
      .filter(Boolean)
      .join('\n');
    const merged: InboundMessage = {
      ...last,
      text: mergedText,
      timestamp: last.timestamp,
      raw: entry.messages.map((m) => m.raw),
    };
    void this.onFlush(merged);
  }

  flushAll(): void {
    for (const key of [...this.pending.keys()]) {
      this.flushKey(key);
    }
  }

  stop(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      clearTimeout(entry.maxTimer);
    }
    this.pending.clear();
  }
}
