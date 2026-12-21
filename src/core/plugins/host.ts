/**
 * Isolated Plugin Host (`ext:plugins`).
 *
 * Runs untrusted plugins inside isolated Node `worker_threads` Workers with:
 * - Zero `process.env` exposure (`env: {}`)
 * - Capability manifest mapped directly to `createScopedFetch` (`guard.ts`)
 * - Scoped SQLite KV store (`plugin_state` keyed by `(plugin_id, namespace, key)`) with quota cap
 * - Hard wall-clock timeout and `AbortController` worker teardown
 */
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';
import { createScopedFetch, type EgressDenyEvent } from '../kernel/guard.js';
import type { BrickPermission } from '../kernel/contracts.js';
import {
  validatePluginManifest,
  type PluginManifest,
} from './manifest.js';

const DEFAULT_KV_QUOTA_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export class PluginKvStore {
  private readonly db: Database.Database;

  constructor(dbPath = ':memory:') {
    this.db = openDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_state (
        plugin_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        byte_len INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, namespace, key)
      )
    `);
  }

  get(pluginId: string, namespace: string, key: string): unknown {
    const row = this.db
      .prepare('SELECT value_json FROM plugin_state WHERE plugin_id = ? AND namespace = ? AND key = ?')
      .get(pluginId, namespace, key) as { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) : undefined;
  }

  set(pluginId: string, namespace: string, key: string, value: unknown, quotaBytes = DEFAULT_KV_QUOTA_BYTES): void {
    const serialized = JSON.stringify(value ?? null);
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    const current = this.db
      .prepare(
        'SELECT COALESCE(SUM(byte_len), 0) AS total FROM plugin_state WHERE plugin_id = ? AND NOT (namespace = ? AND key = ?)'
      )
      .get(pluginId, namespace, key) as { total: number };
    if (current.total + byteLen > quotaBytes) {
      throw new Error(`Plugin "${pluginId}" exceeded KV quota (${current.total + byteLen} > ${quotaBytes} bytes)`);
    }
    this.db
      .prepare(
        `INSERT INTO plugin_state (plugin_id, namespace, key, value_json, byte_len, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id, namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           byte_len = excluded.byte_len,
           updated_at = excluded.updated_at`
      )
      .run(pluginId, namespace, key, serialized, byteLen, Date.now());
  }

  delete(pluginId: string, namespace: string, key: string): void {
    this.db
      .prepare('DELETE FROM plugin_state WHERE plugin_id = ? AND namespace = ? AND key = ?')
      .run(pluginId, namespace, key);
  }

  close(): void {
    this.db.close();
  }
}

export interface RegisteredPlugin {
  manifest: PluginManifest;
  source: string;
}

export interface PluginHostOptions {
  dbPath?: string;
  upstreamFetch?: typeof globalThis.fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  onEgressDeny?: (event: EgressDenyEvent) => void;
}

const WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

// Scrub network/process globals in the worker thread before executing untrusted code
const blockedNetwork = () => {
  throw new Error('Direct network access is blocked inside plugin sandbox; use api.fetch()');
};
try { Object.defineProperty(globalThis, 'fetch', { value: blockedNetwork, writable: false, configurable: false }); } catch {}
try { Object.defineProperty(globalThis, 'WebSocket', { value: blockedNetwork, writable: false, configurable: false }); } catch {}
try { Object.defineProperty(globalThis, 'XMLHttpRequest', { value: blockedNetwork, writable: false, configurable: false }); } catch {}

const pending = new Map();
let nextReqId = 1;

function rpc(op, payload) {
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: 'rpc', id, op, payload });
  });
}

parentPort.on('message', (msg) => {
  if (msg && msg.type === 'rpc_res') {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(msg.error || 'RPC failed'));
  }
});

const api = Object.freeze({
  kv: Object.freeze({
    get: (namespace, key) => rpc('kv.get', { namespace, key }),
    set: (namespace, key, value) => rpc('kv.set', { namespace, key, value }),
    delete: (namespace, key) => rpc('kv.delete', { namespace, key }),
  }),
  fetch: (url, init) => rpc('fetch', { url, init }),
});

const sandbox = vm.createContext({
  input: workerData.input,
  api,
  process: Object.freeze({ env: Object.freeze({}) }),
  fetch: blockedNetwork,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  setTimeout,
  clearTimeout,
  console: Object.freeze({ log: () => {}, warn: () => {}, error: () => {} }),
}, { codeGeneration: { strings: false, wasm: false } });

(async () => {
  try {
    const script = new vm.Script('(async () => { ' + workerData.source + ' })()');
    const result = await script.runInContext(sandbox);
    parentPort.postMessage({ type: 'done', ok: true, value: result });
  } catch (err) {
    parentPort.postMessage({ type: 'done', ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

export class PluginHost {
  private readonly plugins = new Map<string, RegisteredPlugin>();
  private readonly activeWorkers = new Set<Worker>();
  readonly kv: PluginKvStore;
  private readonly upstreamFetch?: typeof globalThis.fetch;
  private readonly resolveHost?: (hostname: string) => Promise<string[]>;
  private readonly onEgressDeny?: (event: EgressDenyEvent) => void;

  constructor(options: PluginHostOptions = {}) {
    this.kv = new PluginKvStore(options.dbPath ?? ':memory:');
    this.upstreamFetch = options.upstreamFetch;
    this.resolveHost = options.resolveHost;
    this.onEgressDeny = options.onEgressDeny;
  }

  register(rawManifest: unknown, source: string): PluginManifest {
    const validation = validatePluginManifest(rawManifest);
    if (!validation.valid || !validation.manifest) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join('; ')}`);
    }
    const manifest = validation.manifest;
    if (this.plugins.has(manifest.id)) {
      throw new Error(`Plugin "${manifest.id}" is already registered`);
    }
    this.plugins.set(manifest.id, { manifest, source });
    return manifest;
  }

  list(): string[] {
    return [...this.plugins.keys()];
  }

  async execute<TResult = unknown>(
    pluginId: string,
    input: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<TResult> {
    const entry = this.plugins.get(pluginId);
    if (!entry) throw new Error(`Unknown plugin "${pluginId}"`);

    const { manifest, source } = entry;
    const timeoutMs = options.timeoutMs ?? manifest.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const quotaBytes = manifest.capabilities.kvQuotaBytes ?? DEFAULT_KV_QUOTA_BYTES;

    const permissions: BrickPermission[] = [];
    if (manifest.capabilities.egressHosts?.length) {
      permissions.push({
        kind: 'egress',
        hosts: manifest.capabilities.egressHosts,
        allowLoopback: manifest.capabilities.allowLoopback === true,
      });
    }

    const scopedFetch = createScopedFetch({
      brickId: `plugin:${manifest.id}`,
      permissions,
      upstreamFetch: this.upstreamFetch,
      resolveHost: this.resolveHost,
      onDeny: this.onEgressDeny,
    });

    return new Promise<TResult>((resolve, reject) => {
      let settled = false;
      const worker = new Worker(WORKER_BOOTSTRAP, {
        eval: true,
        env: {},
        workerData: { source, input },
      });
      this.activeWorkers.add(worker);

      const finish = (err: Error | null, value?: TResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.activeWorkers.delete(worker);
        void worker.terminate();
        if (err) reject(err);
        else resolve(value as TResult);
      };

      const onAbort = () => finish(new Error(`Plugin "${pluginId}" aborted`));
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(new Error(`Plugin "${pluginId}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      worker.on('message', async (msg: any) => {
        if (settled) return;
        if (msg?.type === 'done') {
          if (msg.ok) finish(null, msg.value as TResult);
          else finish(new Error(msg.error ?? `Plugin "${pluginId}" failed`));
          return;
        }
        if (msg?.type === 'rpc') {
          try {
            let value: unknown;
            if (msg.op === 'kv.get') {
              value = this.kv.get(manifest.id, String(msg.payload.namespace), String(msg.payload.key));
            } else if (msg.op === 'kv.set') {
              this.kv.set(
                manifest.id,
                String(msg.payload.namespace),
                String(msg.payload.key),
                msg.payload.value,
                quotaBytes
              );
              value = true;
            } else if (msg.op === 'kv.delete') {
              this.kv.delete(manifest.id, String(msg.payload.namespace), String(msg.payload.key));
              value = true;
            } else if (msg.op === 'fetch') {
              const res = await scopedFetch(String(msg.payload.url), msg.payload.init);
              const headers: Record<string, string> = {};
              res.headers.forEach((v, k) => {
                headers[k] = v;
              });
              value = { status: res.status, ok: res.ok, headers, text: await res.text() };
            } else {
              throw new Error(`Unsupported plugin RPC op "${msg.op}"`);
            }
            worker.postMessage({ type: 'rpc_res', id: msg.id, ok: true, value });
          } catch (err: any) {
            worker.postMessage({ type: 'rpc_res', id: msg.id, ok: false, error: err?.message ?? String(err) });
          }
        }
      });

      worker.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          finish(new Error(`Plugin "${pluginId}" worker exited with code ${code}`));
        }
      });
    });
  }

  async shutdown(): Promise<void> {
    const workers = [...this.activeWorkers];
    this.activeWorkers.clear();
    await Promise.all(workers.map((w) => w.terminate()));
    this.kv.close();
  }
}
