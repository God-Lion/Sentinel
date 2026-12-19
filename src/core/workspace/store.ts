/**
 * Where workspaces are kept: a registry of which folders have been connected (and the identity each was given), and one
 * SQLite file per workspace holding its ledger (the hash chain, see `identity.ts`) and what has been learned about what
 * its people choose. A workspace's own file can be copied, archived or deleted without touching any other.
 *
 * Files are opened on first use (importing this module creates nothing) and live under `db/`, which is git-ignored.
 */
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase, getDbDir } from '../utils/sqlite_file.js';
import { ServiceError } from '../server/initiative_service.js';
import { blockHash, canonicalJson, genesisBlock, rootKey, verifyChain, ZERO_HASH } from './identity.js';
import type { ChainBlock, ChainKind, ChainVerification, FeedbackAction, SuggestionKind, WorkspaceIdentity } from './types.js';

/** How often a person was offered, picked and turned down one suggestion. */
export interface FeedbackRow {
  kind: SuggestionKind;
  key: string;
  category: string;
  shown: number;
  used: number;
  dismissed: number;
  lastUsedAt: number;
  lastDismissedAt: number;
}

interface RegistryRow {
  id: string;
  root_key: string;
  root: string;
  name: string;
  created_at: number;
  last_connected_at: number;
  connections: number;
  genesis_hash: string;
}

interface ChainRow {
  seq: number;
  at: number;
  kind: ChainKind;
  ref: string;
  data: string;
  prev_hash: string;
  hash: string;
}

const toBlock = (row: ChainRow): ChainBlock => ({
  seq: row.seq,
  at: new Date(row.at).toISOString(),
  kind: row.kind,
  ref: row.ref,
  data: JSON.parse(row.data) as Record<string, unknown>,
  prevHash: row.prev_hash,
  hash: row.hash,
});

/** A block's payload is kept small: this bounds what one event may add to a ledger that is only ever appended to. */
const MAX_DATA_CHARS = 8000;

export class WorkspaceStore {
  private registryConn: Database.Database | null = null;
  private readonly ledgers = new Map<string, Database.Database>();

  /** A folder for the files, or `:memory:` to keep everything in the process. */
  constructor(
    private readonly dir: string = ':memory:',
    private readonly now: () => number = Date.now
  ) {}

  private get registry(): Database.Database {
    if (!this.registryConn) {
      this.registryConn = openDatabase(this.dir === ':memory:' ? ':memory:' : join(this.dir, 'registry.db'));
      this.registryConn.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          root_key TEXT NOT NULL UNIQUE,
          root TEXT NOT NULL,
          name TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_connected_at INTEGER NOT NULL,
          connections INTEGER NOT NULL DEFAULT 0,
          genesis_hash TEXT NOT NULL
        );
      `);
    }
    return this.registryConn;
  }

  /** The workspace's own database: its ledger and what it has learned. */
  private ledger(id: string): Database.Database {
    let db = this.ledgers.get(id);
    if (!db) {
      db = openDatabase(this.dir === ':memory:' ? ':memory:' : join(this.dir, `${id}.db`));
      db.exec(`
        CREATE TABLE IF NOT EXISTS chain (
          seq INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          ref TEXT NOT NULL,
          data TEXT NOT NULL,
          prev_hash TEXT NOT NULL,
          hash TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chain_by_kind ON chain (kind, seq);
        CREATE TABLE IF NOT EXISTS suggestion_feedback (
          kind TEXT NOT NULL,
          key TEXT NOT NULL,
          category TEXT NOT NULL,
          shown INTEGER NOT NULL DEFAULT 0,
          used INTEGER NOT NULL DEFAULT 0,
          dismissed INTEGER NOT NULL DEFAULT 0,
          last_used_at INTEGER NOT NULL DEFAULT 0,
          last_dismissed_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, key)
        );
      `);
      this.ledgers.set(id, db);
    }
    return db;
  }

  private identityOf(row: RegistryRow): WorkspaceIdentity {
    const db = this.ledger(row.id);
    const head = db.prepare('SELECT hash FROM chain ORDER BY seq DESC LIMIT 1').get() as { hash: string } | undefined;
    const blocks = (db.prepare('SELECT COUNT(*) AS n FROM chain').get() as { n: number }).n;
    return {
      id: row.id,
      name: row.name,
      root: row.root,
      createdAt: new Date(row.created_at).toISOString(),
      lastConnectedAt: new Date(row.last_connected_at).toISOString(),
      connections: row.connections,
      genesisHash: row.genesis_hash,
      headHash: head?.hash ?? ZERO_HASH,
      blocks,
    };
  }

  /** The workspace of a folder, if it has one. A folder is one workspace however its path is spelled. */
  find(root: string): WorkspaceIdentity | undefined {
    const row = this.registry.prepare('SELECT * FROM workspaces WHERE root_key = ?').get(rootKey(root)) as RegistryRow | undefined;
    return row ? this.identityOf(row) : undefined;
  }

  get(id: string): WorkspaceIdentity | undefined {
    const row = this.registry.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as RegistryRow | undefined;
    return row ? this.identityOf(row) : undefined;
  }

  require(id: string): WorkspaceIdentity {
    const found = this.get(id);
    if (!found) throw new ServiceError(404, `Unknown workspace '${id.slice(0, 64)}'`);
    return found;
  }

  list(): WorkspaceIdentity[] {
    return (this.registry.prepare('SELECT * FROM workspaces ORDER BY last_connected_at DESC').all() as RegistryRow[]).map((row) => this.identityOf(row));
  }

  /**
   * The identity of a folder, made (with the first block of its ledger) the first time the folder is seen and the same ever
   * after. `connected` says a person has just connected it: that is written to the ledger.
   */
  open(input: { root: string; name: string; connected?: boolean }): { identity: WorkspaceIdentity; created: boolean } {
    const key = rootKey(input.root);
    const existing = this.registry.prepare('SELECT * FROM workspaces WHERE root_key = ?').get(key) as RegistryRow | undefined;
    if (existing) {
      if (input.connected) {
        this.registry.prepare('UPDATE workspaces SET last_connected_at = ?, connections = connections + 1, name = ? WHERE id = ?').run(this.now(), input.name, existing.id);
      }
      return { identity: this.identityOf(this.registry.prepare('SELECT * FROM workspaces WHERE id = ?').get(existing.id) as RegistryRow), created: false };
    }

    const at = this.now();
    const genesis = genesisBlock({ root: input.root, name: input.name, at });
    const db = this.ledger(genesis.id);
    db.prepare('INSERT INTO chain (seq, at, kind, ref, data, prev_hash, hash) VALUES (0, ?, ?, ?, ?, ?, ?)').run(at, genesis.kind, genesis.ref, canonicalJson(genesis.data), genesis.prevHash, genesis.hash);
    this.registry
      .prepare('INSERT INTO workspaces (id, root_key, root, name, created_at, last_connected_at, connections, genesis_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(genesis.id, key, input.root, input.name, at, at, input.connected ? 1 : 0, genesis.hash);
    return { identity: this.require(genesis.id), created: true };
  }

  /** Adds a block to a workspace's ledger. Atomic: two events at once cannot take the same place in the chain. */
  append(id: string, kind: ChainKind, ref: string, data: Record<string, unknown> = {}): ChainBlock {
    this.require(id);
    const db = this.ledger(id);
    const text = canonicalJson(data);
    // An oversized payload is replaced by a note, not cut: a cut payload would be a different fact
    const payload = text.length > MAX_DATA_CHARS ? { truncated: true, size: text.length } : data;
    const write = db.transaction((): ChainBlock => {
      const last = db.prepare('SELECT seq, hash FROM chain ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string };
      const fields = { seq: last.seq + 1, at: this.now(), kind, ref: ref.slice(0, 200), data: JSON.parse(canonicalJson(payload)) as Record<string, unknown>, prevHash: last.hash };
      const hash = blockHash(fields);
      db.prepare('INSERT INTO chain (seq, at, kind, ref, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)').run(fields.seq, fields.at, fields.kind, fields.ref, canonicalJson(fields.data), fields.prevHash, hash);
      return toBlock({ seq: fields.seq, at: fields.at, kind, ref: fields.ref, data: canonicalJson(fields.data), prev_hash: fields.prevHash, hash });
    });
    return write.immediate();
  }

  /** The newest blocks first; `before` is a block number, to page back from. */
  chain(id: string, options: { limit?: number; before?: number; kind?: ChainKind } = {}): ChainBlock[] {
    this.require(id);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 500);
    const rows = this.ledger(id)
      .prepare(`SELECT * FROM chain WHERE seq < @before ${options.kind ? 'AND kind = @kind' : ''} ORDER BY seq DESC LIMIT @limit`)
      .all({ before: options.before ?? Number.MAX_SAFE_INTEGER, kind: options.kind ?? null, limit }) as ChainRow[];
    return rows.map(toBlock);
  }

  verify(id: string): ChainVerification {
    this.require(id);
    const rows = this.ledger(id).prepare('SELECT * FROM chain ORDER BY seq ASC').all() as ChainRow[];
    return verifyChain(rows.map(toBlock), id);
  }

  // ---- what a workspace's people choose ----

  feedback(id: string, kind: SuggestionKind): FeedbackRow[] {
    this.require(id);
    return (this.ledger(id).prepare('SELECT * FROM suggestion_feedback WHERE kind = ?').all(kind) as Array<Record<string, any>>).map((r) => ({
      kind: r.kind,
      key: r.key,
      category: r.category,
      shown: r.shown,
      used: r.used,
      dismissed: r.dismissed,
      lastUsedAt: r.last_used_at,
      lastDismissedAt: r.last_dismissed_at,
    }));
  }

  /** Counts that a suggestion was offered, so the ones nobody ever picks can be told from the ones that are new. */
  noteShown(id: string, kind: SuggestionKind, items: Array<{ key: string; category: string }>): void {
    if (items.length === 0) return;
    const db = this.ledger(id);
    const upsert = db.prepare(
      `INSERT INTO suggestion_feedback (kind, key, category, shown) VALUES (@kind, @key, @category, 1)
       ON CONFLICT(kind, key) DO UPDATE SET shown = shown + 1`
    );
    db.transaction(() => items.forEach((item) => upsert.run({ kind, ...item })))();
  }

  record(id: string, kind: SuggestionKind, key: string, category: string, action: FeedbackAction): void {
    this.require(id);
    const column = action === 'used' ? 'used' : 'dismissed';
    const stamp = action === 'used' ? 'last_used_at' : 'last_dismissed_at';
    this.ledger(id)
      .prepare(
        `INSERT INTO suggestion_feedback (kind, key, category, ${column}, ${stamp}) VALUES (@kind, @key, @category, 1, @now)
         ON CONFLICT(kind, key) DO UPDATE SET ${column} = ${column} + 1, ${stamp} = @now`
      )
      .run({ kind, key: key.slice(0, 200), category: category.slice(0, 80), now: this.now() });
  }

  /** Forgets what a workspace has learned about its people's choices. The ledger is not touched: it is a record, not a preference. */
  resetFeedback(id: string): void {
    this.require(id);
    this.ledger(id).prepare('DELETE FROM suggestion_feedback').run();
  }

  close(): void {
    for (const db of this.ledgers.values()) db.close();
    this.ledgers.clear();
    this.registryConn?.close();
    this.registryConn = null;
  }
}

/**
 * The store the server uses, from `PIPELINE_WORKSPACE_DB` (a folder; default `db/workspaces`). `off`, `0`, `false` or `no` keeps
 * workspaces in the process only: they still get an identity and a ledger, which are gone when the server stops.
 */
export function workspaceStoreFromEnv(env: NodeJS.ProcessEnv = process.env): WorkspaceStore {
  const setting = env.PIPELINE_WORKSPACE_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new WorkspaceStore(':memory:');
  return new WorkspaceStore(setting || join(getDbDir(env), 'workspaces'));
}
