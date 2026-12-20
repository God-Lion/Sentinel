/**
 * Bounded `worker_threads` offload pool for CPU-heavy log sanitization (`log_sanitizer.ts`) and SHA-256 hashing.
 *
 * Design choices:
 * - Lazy-spawns up to `PIPELINE_OFFLOAD_WORKERS` (default 2, max 4) workers, `.unref()`'d so they never hold the process open.
 * - Uses an inline `{ eval: true }` JS worker so it works identically under `tsx`, `vitest`, and compiled `node` without loader flags.
 * - Small payloads (< `PIPELINE_OFFLOAD_MIN_BYTES`, default 8 KB) run synchronously in-process to avoid structured-clone overhead.
 * - Queue depth is bounded (`PIPELINE_OFFLOAD_MAX_QUEUE`, default 128); when saturated, jobs degrade cleanly to in-process execution.
 */
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import {
  getDynamicSecretsSnapshot,
  redactCwe532Secrets,
  type SanitizationOptions,
} from '../../profiles/shared/log_sanitizer.js';

const DEFAULT_MIN_OFFLOAD_BYTES = 8 * 1024;
const DEFAULT_MAX_WORKERS = 2;
const MAX_WORKERS_CEILING = 4;
const DEFAULT_MAX_QUEUE = 128;

const INLINE_WORKER_SCRIPT = `
'use strict';
const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const vm = require('node:vm');

const REDACTED_MARKER = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /authorization|bearer|token|password|secret|credential|api_?key|private_?key|jwt|connection_?string|passphrase/i;
const METRIC_KEY_PATTERN = /token.*(count|cost|usage|limit|budget|total|s\\b)|(count|cost|usage|limit|budget|total|prompt|completion|candidates).*token/i;
const JWT_REGEX = /eyJ[a-zA-Z0-9_-]{5,}\\.eyJ[a-zA-Z0-9_-]{5,}(\\.[a-zA-Z0-9_-]{5,})?/g;
const SECRET_VALUE_PATTERNS = [
  { regex: /\\bsk-[A-Za-z0-9_-]{16,}/g, replacement: 'sk-[REDACTED_KEY]' },
  { regex: /\\bAIza[0-9A-Za-z_-]{30,}/g, replacement: 'AIza[REDACTED_KEY]' },
  { regex: /\\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: 'gh_[REDACTED_KEY]' },
  { regex: /\\bAKIA[0-9A-Z]{16}\\b/g, replacement: 'AKIA[REDACTED_KEY]' },
  { regex: /\\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replacement: 'xox-[REDACTED_KEY]' },
  { regex: /(postgres|mysql|mongodb|redis|amqp|mssql):\\/\\/([^:]+):([^@]+)@/gi, replacement: '$1://$2:[REDACTED_PASSWORD]@' },
  { regex: /-----BEGIN\\s+[A-Z\\s]+PRIVATE\\s+KEY-----[\\s\\S]*?-----END\\s+[A-Z\\s]+PRIVATE\\s+KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
];

function redact(payload, options, dynamicSecrets, seen = new WeakSet()) {
  const marker = (options && options.redactionMarker) || REDACTED_MARKER;
  const preserveMetrics = options && options.preserveMetrics !== undefined ? options.preserveMetrics : true;
  if (payload === null || payload === undefined) return payload;
  if (typeof payload === 'string') {
    let s = payload;
    for (const secret of dynamicSecrets) {
      if (secret && s.includes(secret)) s = s.split(secret).join('[REDACTED_SECRET]');
    }
    s = s.replace(JWT_REGEX, 'eyJ...[REDACTED_JWT]');
    s = s.replace(/Bearer\\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]');
    s = s.replace(/Basic\\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED_BASIC_AUTH]');
    for (const p of SECRET_VALUE_PATTERNS) s = s.replace(p.regex, p.replacement);
    return s;
  }
  if (typeof payload === 'object') {
    if (seen.has(payload)) return '[CIRCULAR]';
    seen.add(payload);
    if (Array.isArray(payload)) return payload.map((item) => redact(item, options, dynamicSecrets, seen));
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
      if (preserveMetrics && typeof v === 'number' && METRIC_KEY_PATTERN.test(k)) out[k] = v;
      else if (SENSITIVE_KEY_PATTERN.test(k)) out[k] = marker;
      else out[k] = redact(v, options, dynamicSecrets, seen);
    }
    return out;
  }
  return payload;
}

parentPort.on('message', (job) => {
  try {
    if (job.op === 'hash') {
      const digest = createHash('sha256').update(job.data).digest('hex');
      parentPort.postMessage({ id: job.id, ok: true, result: digest });
      return;
    }
    if (job.op === 'sanitize') {
      const result = redact(job.payload, job.options, job.dynamicSecrets || []);
      parentPort.postMessage({ id: job.id, ok: true, result });
      return;
    }
    if (job.op === 'validate_script') {
      try {
        new vm.Script(String(job.source || ''), { filename: String(job.filename || 'widget.js') });
        parentPort.postMessage({ id: job.id, ok: true, result: { valid: true } });
      } catch (syntaxErr) {
        parentPort.postMessage({
          id: job.id,
          ok: true,
          result: { valid: false, error: syntaxErr && syntaxErr.message ? syntaxErr.message : String(syntaxErr) },
        });
      }
      return;
    }
    parentPort.postMessage({ id: job.id, ok: false, error: 'Unknown worker op: ' + job.op });
  } catch (err) {
    parentPort.postMessage({ id: job.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
`;

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJobId?: number;
}

interface PendingJob {
  id: number;
  message: Record<string, unknown>;
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function estimateBytes(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

class BoundedWorkerPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingJob[] = [];
  private readonly inflight = new Map<number, PendingJob>();
  private nextId = 1;
  private completedCount = 0;
  private inlineFallbackCount = 0;

  private get maxWorkers(): number {
    return intEnv('PIPELINE_OFFLOAD_WORKERS', DEFAULT_MAX_WORKERS, 1, MAX_WORKERS_CEILING);
  }

  private get maxQueue(): number {
    return intEnv('PIPELINE_OFFLOAD_MAX_QUEUE', DEFAULT_MAX_QUEUE, 8, 1024);
  }

  private get minBytes(): number {
    return intEnv('PIPELINE_OFFLOAD_MIN_BYTES', DEFAULT_MIN_OFFLOAD_BYTES, 0, 1024 * 1024);
  }

  stats() {
    return {
      activeWorkers: this.slots.length,
      maxWorkers: this.maxWorkers,
      queued: this.queue.length,
      completed: this.completedCount,
      inlineFallbacks: this.inlineFallbackCount,
    };
  }

  noteInlineFallback(): void {
    this.inlineFallbackCount++;
  }

  shouldOffload(byteEstimate: number, forceWorker?: boolean): boolean {
    if (forceWorker) return true;
    if (/^(off|false|0|no)$/i.test(process.env.PIPELINE_OFFLOAD_ENABLED?.trim() ?? '')) return false;
    return byteEstimate >= this.minBytes;
  }

  canEnqueue(): boolean {
    return this.queue.length < this.maxQueue;
  }

  submit<T>(message: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const job: PendingJob = { id, message: { ...message, id }, resolve, reject };
      const free = this.slots.find((s) => !s.busy);
      if (free) {
        this.dispatch(free, job);
      } else if (this.slots.length < this.maxWorkers) {
        const slot = this.spawnSlot();
        this.dispatch(slot, job);
      } else {
        this.queue.push(job);
      }
    });
  }

  private spawnSlot(): WorkerSlot {
    const worker = new Worker(INLINE_WORKER_SCRIPT, { eval: true });
    worker.unref();
    const slot: WorkerSlot = { worker, busy: false };
    worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      slot.busy = false;
      slot.currentJobId = undefined;
      const pending = this.inflight.get(msg.id);
      if (pending) {
        this.inflight.delete(msg.id);
        this.completedCount++;
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || 'Worker offload failed'));
      }
      this.pump(slot);
    });
    worker.on('error', (err: unknown) => {
      this.dropSlot(slot, err instanceof Error ? err : new Error(String(err)));
    });
    worker.on('exit', (code) => {
      if (slot.currentJobId !== undefined) {
        this.dropSlot(slot, new Error(`Offload worker exited unexpectedly (code ${code})`));
      } else {
        const idx = this.slots.indexOf(slot);
        if (idx >= 0) this.slots.splice(idx, 1);
      }
    });
    this.slots.push(slot);
    return slot;
  }

  private dropSlot(slot: WorkerSlot, err: Error): void {
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);
    if (slot.currentJobId !== undefined) {
      const pending = this.inflight.get(slot.currentJobId);
      if (pending) {
        this.inflight.delete(slot.currentJobId);
        pending.reject(err);
      }
      slot.currentJobId = undefined;
    }
    if (this.queue.length > 0 && this.slots.length < this.maxWorkers) {
      const next = this.queue.shift()!;
      this.dispatch(this.spawnSlot(), next);
    }
  }

  private dispatch(slot: WorkerSlot, job: PendingJob): void {
    slot.busy = true;
    slot.currentJobId = job.id;
    this.inflight.set(job.id, job);
    slot.worker.postMessage(job.message);
  }

  private pump(slot: WorkerSlot): void {
    if (slot.busy || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    this.dispatch(slot, next);
  }

  async shutdown(): Promise<void> {
    const workers = this.slots.splice(0, this.slots.length);
    for (const pending of this.queue.splice(0, this.queue.length)) {
      pending.reject(new Error('Worker offload pool shut down'));
    }
    for (const [id, pending] of this.inflight.entries()) {
      this.inflight.delete(id);
      pending.reject(new Error('Worker offload pool shut down'));
    }
    await Promise.all(workers.map((s) => s.worker.terminate().catch(() => undefined)));
  }
}

const pool = new BoundedWorkerPool();

/**
 * Offloads CWE-532 secret redaction to a bounded worker thread for large payloads (>= 8 KB by default),
 * falling back cleanly to synchronous in-process redaction for small payloads or when the queue is full.
 */
export async function sanitizePayloadAsync<T>(
  payload: T,
  options?: SanitizationOptions & { dynamicSecrets?: string[]; forceWorker?: boolean }
): Promise<T> {
  const bytes = estimateBytes(payload);
  if (!pool.shouldOffload(bytes, options?.forceWorker) || !pool.canEnqueue()) {
    pool.noteInlineFallback();
    return redactCwe532Secrets(payload, options);
  }
  const dynamicSecrets = options?.dynamicSecrets ?? getDynamicSecretsSnapshot();
  try {
    return await pool.submit<T>({
      op: 'sanitize',
      payload,
      options: {
        ...(options?.redactionMarker !== undefined && { redactionMarker: options.redactionMarker }),
        ...(options?.preserveMetrics !== undefined && { preserveMetrics: options.preserveMetrics }),
      },
      dynamicSecrets,
    });
  } catch {
    pool.noteInlineFallback();
    return redactCwe532Secrets(payload, options);
  }
}

/**
 * Computes a SHA-256 hex digest, offloading large buffers/strings (>= 8 KB by default) to the bounded worker pool.
 */
export async function hashSha256Async(
  data: string | Uint8Array,
  options?: { forceWorker?: boolean }
): Promise<string> {
  const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
  if (!pool.shouldOffload(bytes, options?.forceWorker) || !pool.canEnqueue()) {
    pool.noteInlineFallback();
    return createHash('sha256').update(data).digest('hex');
  }
  try {
    return await pool.submit<string>({ op: 'hash', data });
  } catch {
    pool.noteInlineFallback();
    return createHash('sha256').update(data).digest('hex');
  }
}

export interface ScriptValidationResult {
  valid: boolean;
  error?: string;
  offloaded: boolean;
}

function validateScriptInline(source: string, filename: string): ScriptValidationResult {
  try {
    new vm.Script(source, { filename });
    return { valid: true, offloaded: false };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err), offloaded: false };
  }
}

/**
 * Validates JavaScript syntax without executing code, offloading large scripts
 * (>= `PIPELINE_OFFLOAD_MIN_BYTES`) to the bounded worker pool.
 */
export async function validateScriptSyntaxAsync(
  source: string,
  options?: { filename?: string; forceWorker?: boolean }
): Promise<ScriptValidationResult> {
  const filename = options?.filename ?? 'widget.js';
  const bytes = Buffer.byteLength(source, 'utf8');
  if (!pool.shouldOffload(bytes, options?.forceWorker) || !pool.canEnqueue()) {
    pool.noteInlineFallback();
    return validateScriptInline(source, filename);
  }
  try {
    const res = await pool.submit<{ valid: boolean; error?: string }>({
      op: 'validate_script',
      source,
      filename,
    });
    return { ...res, offloaded: true };
  } catch {
    pool.noteInlineFallback();
    return validateScriptInline(source, filename);
  }
}

export const getWorkerOffloadStats = () => pool.stats();
export const shutdownWorkerOffload = () => pool.shutdown();
