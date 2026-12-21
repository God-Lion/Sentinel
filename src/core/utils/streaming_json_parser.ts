/**
 * Single-pass O(n) streaming JSON & tool-call delta parser.
 *
 * Eliminates O(n^2) repeated regex scanning over growing LLM buffers and repairs
 * truncated/malformed local-SLM (gemma4:12b / qwen3:8b) tool-call JSON incrementally
 * using the tracked delimiter stack.
 */

export interface StreamedToolCallDelta {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface CompletedToolCall {
  id?: string;
  function: {
    name: string;
    arguments: string;
  };
  repaired: boolean;
}

const DEFAULT_MAX_ARGS_CHARS = 256 * 1024;

/**
 * Tracks JSON lexical state (string literal, escape, and open `{`/`[` stack) in O(delta) per chunk.
 */
export class IncrementalJsonBuffer {
  private readonly chunks: string[] = [];
  private readonly stack: Array<'{' | '['> = [];
  private totalChars = 0;
  private inString = false;
  private escaped = false;
  private started = false;
  private completed = false;
  private truncated = false;

  constructor(private readonly maxChars: number = DEFAULT_MAX_ARGS_CHARS) {}

  push(delta: string): void {
    if (!delta || this.truncated) return;
    const remaining = this.maxChars - this.totalChars;
    const slice = delta.length > remaining ? delta.slice(0, remaining) : delta;
    if (delta.length > remaining) this.truncated = true;
    if (!slice) return;

    this.chunks.push(slice);
    this.totalChars += slice.length;

    for (let i = 0; i < slice.length; i++) {
      const ch = slice.charCodeAt(i);
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === 0x5c /* \ */) {
          this.escaped = true;
        } else if (ch === 0x22 /* " */) {
          this.inString = false;
        }
        continue;
      }

      if (ch === 0x22 /* " */) {
        this.inString = true;
        this.started = true;
      } else if (ch === 0x7b /* { */) {
        this.stack.push('{');
        this.started = true;
      } else if (ch === 0x5b /* [ */) {
        this.stack.push('[');
        this.started = true;
      } else if (ch === 0x7d /* } */ && this.stack[this.stack.length - 1] === '{') {
        this.stack.pop();
        if (this.stack.length === 0) this.completed = true;
      } else if (ch === 0x5d /* ] */ && this.stack[this.stack.length - 1] === '[') {
        this.stack.pop();
        if (this.stack.length === 0) this.completed = true;
      }
    }
  }

  get isBalanced(): boolean {
    return this.started && !this.inString && this.stack.length === 0;
  }

  get isCompleted(): boolean {
    return this.completed && this.isBalanced;
  }

  raw(): string {
    return this.chunks.join('');
  }

  /**
   * Returns raw JSON if already balanced/valid, or deterministically repairs
   * unclosed strings, trailing commas, and unclosed `{`/`[` using the O(1)-depth stack.
   */
  finalize(): { text: string; repaired: boolean } {
    const raw = this.raw().trim();
    if (!raw) return { text: '{}', repaired: true };
    if (this.isBalanced) {
      try {
        JSON.parse(raw);
        return { text: raw, repaired: false };
      } catch {
        // Fall through to lightweight trailing-comma cleanup
      }
    }

    let repaired = raw;
    if (this.inString) {
      if (this.escaped) repaired = repaired.slice(0, -1);
      repaired += '"';
    }
    // Strip trailing comma or colon left by mid-stream truncation
    repaired = repaired.replace(/[,:]\s*$/, '');
    // Strip trailing commas before closing delimiters
    repaired = repaired.replace(/,\s*([}\]])/g, '$1');

    for (let i = this.stack.length - 1; i >= 0; i--) {
      repaired += this.stack[i] === '{' ? '}' : ']';
    }

    return { text: repaired, repaired: repaired !== raw };
  }
}

/**
 * Single-pass accumulator for OpenAI/Ollama/LM Studio streamed `delta.tool_calls`.
 */
export class StreamingToolCallAccumulator {
  private readonly calls = new Map<number, { id?: string; name: string; args: IncrementalJsonBuffer }>();

  constructor(private readonly maxArgsChars: number = DEFAULT_MAX_ARGS_CHARS) {}

  pushDeltas(deltas: readonly StreamedToolCallDelta[] | undefined): void {
    if (!deltas || deltas.length === 0) return;
    for (const tc of deltas) {
      const idx = tc.index ?? 0;
      let entry = this.calls.get(idx);
      if (!entry) {
        entry = { name: '', args: new IncrementalJsonBuffer(this.maxArgsChars) };
        this.calls.set(idx, entry);
      }
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.args.push(tc.function.arguments);
    }
  }

  finalize(): CompletedToolCall[] {
    return [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => {
        const { text, repaired } = entry.args.finalize();
        return {
          id: entry.id,
          function: {
            name: entry.name,
            arguments: text,
          },
          repaired,
        };
      });
  }
}

/**
 * Single-pass O(n) extractor for inline `<tool_call>...</tool_call>` blocks in streamed text.
 * Never re-scans prior chunks.
 */
export class StreamingDirectiveExtractor {
  private readonly openTag: string;
  private readonly closeTag: string;
  private inBlock = false;
  private carry = '';
  private blockChunks: string[] = [];
  private readonly completed: string[] = [];

  constructor(tagName = 'tool_call') {
    this.openTag = `<${tagName}>`;
    this.closeTag = `</${tagName}>`;
  }

  push(chunk: string): string[] {
    if (!chunk) return [];
    const newlyCompleted: string[] = [];
    let data = this.carry + chunk;
    this.carry = '';

    while (data.length > 0) {
      if (!this.inBlock) {
        const idx = data.indexOf(this.openTag);
        if (idx === -1) {
          const keep = Math.min(data.length, this.openTag.length - 1);
          this.carry = data.slice(data.length - keep);
          break;
        }
        this.inBlock = true;
        this.blockChunks = [];
        data = data.slice(idx + this.openTag.length);
      } else {
        const idx = data.indexOf(this.closeTag);
        if (idx === -1) {
          const keep = Math.min(data.length, this.closeTag.length - 1);
          this.blockChunks.push(data.slice(0, data.length - keep));
          this.carry = data.slice(data.length - keep);
          break;
        }
        this.blockChunks.push(data.slice(0, idx));
        const body = this.blockChunks.join('').trim();
        this.completed.push(body);
        newlyCompleted.push(body);
        this.blockChunks = [];
        this.inBlock = false;
        data = data.slice(idx + this.closeTag.length);
      }
    }

    return newlyCompleted;
  }

  getBlocks(): string[] {
    return [...this.completed];
  }
}
