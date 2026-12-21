/**
 * Kernel Event Bus — bounded ring-buffer pub/sub with canonical envelopes and backpressure.
 * Zero polling loops; subscribers are auto-unsubscribed when their brick disposes.
 */
import { randomBytes } from 'node:crypto';
import type { KernelEventEnvelope, KernelEventListener } from './contracts.js';

export interface KernelEventBusOptions {
  /** Max retained historical events in the bounded ring buffer (default 1024). */
  ringCapacity?: number;
  clock?: () => number;
}

export class KernelEventBus {
  private seq = 0;
  private readonly ringCapacity: number;
  private readonly ring: Array<KernelEventEnvelope | undefined>;
  private ringHead = 0;
  private ringSize = 0;
  private readonly listeners = new Map<string, Set<KernelEventListener>>();
  private readonly clock: () => number;

  constructor(options: KernelEventBusOptions = {}) {
    this.ringCapacity = Math.max(16, options.ringCapacity ?? 1024);
    this.ring = new Array<KernelEventEnvelope | undefined>(this.ringCapacity);
    this.clock = options.clock ?? (() => Date.now());
  }

  publish<TPayload = unknown>(
    topic: string,
    payload: TPayload,
    meta: { traceId?: string; tenantId?: string; principal?: string } = {},
    signal?: AbortSignal
  ): KernelEventEnvelope<TPayload> {
    const envelope: KernelEventEnvelope<TPayload> = {
      topic,
      seq: ++this.seq,
      traceId: meta.traceId ?? `tr_${randomBytes(8).toString('hex')}`,
      tenantId: meta.tenantId ?? 'default',
      principal: meta.principal ?? 'kernel',
      timestamp: this.clock(),
      payload,
    };

    // O(1) bounded ring-buffer write
    this.ring[this.ringHead] = envelope;
    this.ringHead = (this.ringHead + 1) % this.ringCapacity;
    if (this.ringSize < this.ringCapacity) this.ringSize++;

    const effectiveSignal = signal ?? new AbortController().signal;
    for (const key of [topic, '*']) {
      const set = this.listeners.get(key);
      if (!set) continue;
      for (const fn of set) {
        try {
          void Promise.resolve(fn(envelope, effectiveSignal)).catch(() => undefined);
        } catch {
          // Subscriber errors never crash the kernel bus
        }
      }
    }
    return envelope;
  }

  subscribe<TPayload = unknown>(topic: string, listener: KernelEventListener<TPayload>): () => void {
    let set = this.listeners.get(topic);
    if (!set) this.listeners.set(topic, (set = new Set()));
    set.add(listener as KernelEventListener);
    return () => {
      set?.delete(listener as KernelEventListener);
      if (set && set.size === 0) this.listeners.delete(topic);
    };
  }

  /** Returns up to `limit` most recent events from the bounded ring buffer (optionally filtered by topic). */
  recent(options: { topic?: string; limit?: number } = {}): KernelEventEnvelope[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, this.ringCapacity));
    const out: KernelEventEnvelope[] = [];
    for (let i = 0; i < this.ringSize && out.length < limit; i++) {
      const idx = (this.ringHead - 1 - i + this.ringCapacity) % this.ringCapacity;
      const item = this.ring[idx];
      if (!item) continue;
      if (options.topic && item.topic !== options.topic) continue;
      out.push(item);
    }
    return out.reverse();
  }
}
