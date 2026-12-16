/**
 * Internal Monologue Ring Buffer & Thought Streamer.
 *
 * Keeps a continuous cognitive stream of first-person self-reflections,
 * perceptions, and deliberate actions, distributing them live to WebSocket/SSE streams.
 */
import type * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { ConsciousnessState, Thought, ThoughtTone } from './state.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';

export const MAX_THOUGHTS_BUFFER = 500;

export interface MonologueSubscriber {
  (thought: Thought): void;
}

export class MonologueStream {
  private thoughts: Thought[] = [];
  private readonly listeners = new Set<MonologueSubscriber>();

  /** Records a first-person cognitive thought */
  think(
    text: string,
    options: {
      state?: ConsciousnessState;
      tone?: ThoughtTone;
      context?: Thought['context'];
      now?: number;
    } = {}
  ): Thought {
    const cleanText = String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim();
    if (!cleanText) {
      throw new Error('Thought text cannot be empty');
    }

    const thought: Thought = {
      id: `th-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
      timestamp: options.now ?? Date.now(),
      state: options.state ?? 'AWAKE',
      tone: options.tone ?? 'observing',
      text: cleanText,
      context: options.context ? (sanitizeLogValue(options.context) as Thought['context']) : undefined,
    };

    this.thoughts.push(thought);
    if (this.thoughts.length > MAX_THOUGHTS_BUFFER) {
      this.thoughts.splice(0, this.thoughts.length - MAX_THOUGHTS_BUFFER);
    }

    for (const listener of this.listeners) {
      try {
        listener(thought);
      } catch (err) {
        console.error('[Monologue] Subscriber error:', err);
      }
    }

    return thought;
  }

  /** Gets recent thoughts, newest last */
  recent(limit = 50, afterId?: string): Thought[] {
    let list = this.thoughts;
    if (afterId) {
      const idx = this.thoughts.findIndex((t) => t.id === afterId);
      if (idx !== -1) {
        list = this.thoughts.slice(idx + 1);
      }
    }
    const cap = Math.min(Math.max(limit, 1), MAX_THOUGHTS_BUFFER);
    return list.slice(-cap);
  }

  /** Subscribe an in-process callback */
  onThought(subscriber: MonologueSubscriber): () => void {
    this.listeners.add(subscriber);
    return () => {
      this.listeners.delete(subscriber);
    };
  }

  /** Subscribes an HTTP response as Server-Sent Events (SSE) */
  subscribe(res: http.ServerResponse, afterId?: string): () => void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();

    // Replay previous thoughts if requested
    const backlog = this.recent(30, afterId);
    for (const t of backlog) {
      res.write(`id: ${t.id}\nevent: thought\ndata: ${JSON.stringify(t)}\n\n`);
    }

    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeatTimer);
        return;
      }
      res.write(': heartbeat\n\n');
    }, 15000);

    const unsubscribe = this.onThought((thought) => {
      if (res.writableEnded || res.destroyed) {
        unsubscribe();
        clearInterval(heartbeatTimer);
        return;
      }
      res.write(`id: ${thought.id}\nevent: thought\ndata: ${JSON.stringify(thought)}\n\n`);
    });

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      unsubscribe();
    };

    res.on('close', cleanup);
    res.on('finish', cleanup);
    return cleanup;
  }

  clear(): void {
    this.thoughts = [];
  }
}

export const sharedMonologue = new MonologueStream();
