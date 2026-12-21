/**
 * In-process vector store: the subset of the Qdrant client that `VectorStore` uses, kept in memory and written through to a
 * SQLite file. It is what `VectorStore` talks to when no `QDRANT_HOST` is configured, so Mnemory runs with no server at all.
 *
 * Search is exact (cosine over dense vectors, dot product over sparse BM25 vectors, reciprocal-rank fusion for hybrid), which
 * is plenty for the thousands of memories one workspace holds.
 *
 * Hardware optimization (32 GB RAM + NVMe): dense vectors are resident in contiguous `Float32Array` buffers with precomputed
 * L2 norms (halving memory footprint, eliminating per-candidate norm math and GC allocations), sparse query weights are indexed
 * once per search, and multi-point writes commit in a single SQLite WAL transaction.
 */
import type Database from 'better-sqlite3';
import { getDbDir, openDatabase } from '../../../utils/sqlite_file.js';
import { recordMnemoryStorageError } from './error_counters.js';
import {
  approxCosineInt8,
  deleteFts5Row,
  ensureFts5Table,
  fuseRrf,
  quantizeInt8,
  searchFts5,
  upsertFts5Row,
  type QuantizedVec,
} from './hybrid_index.js';

interface LocalPoint {
  id: string;
  payload: Record<string, any>;
  denseVec: Float32Array | null;
  denseNorm: number;
  denseQ8: QuantizedVec | null;
  sparse: { indices: number[]; values: number[] } | null;
}

type Condition = Record<string, any>;

const isEmptyValue = (v: unknown): boolean => v === undefined || v === null || (Array.isArray(v) && v.length === 0) || v === '';

function valueAt(payload: Record<string, any>, key: string): unknown {
  let cur: any = payload;
  for (const part of key.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function matchesMatchSpec(value: unknown, match: Record<string, any>): boolean {
  const candidates = Array.isArray(value) ? value : [value];
  if ('value' in match) return candidates.some((c) => c === match.value);
  if ('any' in match) return candidates.some((c) => (match.any as unknown[]).includes(c));
  if ('except' in match) return candidates.every((c) => !(match.except as unknown[]).includes(c));
  return false;
}

function matchesRangeSpec(value: unknown, range: Record<string, any>): boolean {
  if (value === undefined || value === null) return false;
  const { gt, gte, lt, lte } = range;
  return (gt === undefined || value > gt) && (gte === undefined || value >= gte) && (lt === undefined || value < lt) && (lte === undefined || value <= lte);
}

/** Whether a payload satisfies a Qdrant filter (`must` / `should` / `must_not`, nested), `match`, `range` and `is_empty` conditions. */
export function matchesFilter(payload: Record<string, any>, filter: Condition | undefined | null): boolean {
  if (!filter) return true;

  if (filter.key !== undefined) {
    const value = valueAt(payload, filter.key);
    if (filter.match) return matchesMatchSpec(value, filter.match);
    if (filter.range) return matchesRangeSpec(value, filter.range);
    return true;
  }
  if (filter.is_empty) return isEmptyValue(valueAt(payload, filter.is_empty.key));
  if (filter.is_null) return valueAt(payload, filter.is_null.key) === null;

  const must: Condition[] = filter.must ?? [];
  const should: Condition[] = filter.should ?? [];
  const mustNot: Condition[] = filter.must_not ?? [];
  return must.every((c) => matchesFilter(payload, c)) && (should.length === 0 || should.some((c) => matchesFilter(payload, c))) && mustNot.every((c) => !matchesFilter(payload, c));
}

function packDense(values: number[] | null): { vec: Float32Array | null; norm: number } {
  if (!values || values.length === 0) return { vec: null, norm: 0 };
  const vec = Float32Array.from(values);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  return { vec, norm: sumSq > 0 ? Math.sqrt(sumSq) : 0 };
}

function cosinePacked(queryVec: Float32Array, queryNorm: number, pointVec: Float32Array, pointNorm: number): number {
  if (queryNorm === 0 || pointNorm === 0) return 0;
  const n = Math.min(queryVec.length, pointVec.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += queryVec[i] * pointVec[i];
  return dot / (queryNorm * pointNorm);
}

function buildSparseQueryWeights(q: { indices: number[]; values: number[] }): Map<number, number> {
  const weights = new Map<number, number>();
  for (let i = 0; i < q.indices.length; i++) weights.set(q.indices[i], q.values[i]);
  return weights;
}

function sparseDotWithMap(queryWeights: Map<number, number>, b: { indices: number[]; values: number[] }): number {
  let dot = 0;
  for (let i = 0; i < b.indices.length; i++) {
    const w = queryWeights.get(b.indices[i]);
    if (w !== undefined) dot += w * b.values[i];
  }
  return dot;
}

const isSparse = (q: unknown): q is { indices: number[]; values: number[] } => typeof q === 'object' && q !== null && !Array.isArray(q) && 'indices' in q;

/** Where the vectors live: `PIPELINE_VECTOR_DB`, else `db/vectors.db`; in memory under tests or when `PIPELINE_MEMORY_DB=off`. */
export function localVectorPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PIPELINE_VECTOR_DB?.trim();
  if (explicit) return explicit;
  if (env.VITEST || /^(off|0|false|no)$/i.test(env.PIPELINE_MEMORY_DB?.trim() ?? '')) return ':memory:';
  return `${getDbDir(env)}/vectors.db`;
}

export class LocalVectorClient {
  private conn: Database.Database | null = null;
  private collections = new Map<string, Map<string, LocalPoint>>();

  constructor(private readonly dbPath: string = localVectorPath()) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`CREATE TABLE IF NOT EXISTS vector_points (
        collection TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, dense TEXT, sparse TEXT, PRIMARY KEY (collection, id)
      );`);
      ensureFts5Table(this.conn);
      const rows = this.conn.prepare('SELECT collection, id, payload, dense, sparse FROM vector_points').all() as Array<Record<string, string | null>>;
      const ftsCount = (this.conn.prepare('SELECT count(*) as c FROM vector_points_fts').get() as { c: number }).c;
      const needsFtsBackfill = rows.length > 0 && ftsCount === 0;
      for (const row of rows) {
        try {
          const dense: number[] | null = row.dense ? JSON.parse(row.dense) : null;
          const packed = packDense(dense);
          const payload = JSON.parse(row.payload as string);
          this.points(row.collection as string).set(row.id as string, {
            id: row.id as string,
            payload,
            denseVec: packed.vec,
            denseNorm: packed.norm,
            denseQ8: quantizeInt8(packed.vec),
            sparse: row.sparse ? JSON.parse(row.sparse) : null,
          });
          if (needsFtsBackfill) upsertFts5Row(this.conn, row.collection as string, row.id as string, payload);
        } catch (err) {
          recordMnemoryStorageError('local_vector', 'loadRow', err);
        }
      }
    }
    return this.conn;
  }

  private points(collection: string): Map<string, LocalPoint> {
    let m = this.collections.get(collection);
    if (!m) this.collections.set(collection, (m = new Map()));
    return m;
  }

  private col(collection: string): Map<string, LocalPoint> {
    void this.db; // loads the file on first use
    return this.points(collection);
  }

  private persist(collection: string, p: LocalPoint): void {
    this.db
      .prepare('INSERT INTO vector_points (collection, id, payload, dense, sparse) VALUES (?, ?, ?, ?, ?) ON CONFLICT (collection, id) DO UPDATE SET payload = excluded.payload, dense = excluded.dense, sparse = excluded.sparse')
      .run(collection, p.id, JSON.stringify(p.payload), p.denseVec ? JSON.stringify(Array.from(p.denseVec)) : null, p.sparse ? JSON.stringify(p.sparse) : null);
    upsertFts5Row(this.db, collection, p.id, p.payload);
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
    this.collections.clear();
  }

  // ---- the Qdrant surface VectorStore / MigrationRunner use ----

  async getCollections() {
    void this.db;
    return { collections: [...this.collections.keys()].map((name) => ({ name })) };
  }

  async createCollection(name: string, _config?: unknown): Promise<boolean> {
    this.col(name);
    return true;
  }

  async createPayloadIndex(_name: string, _config?: unknown): Promise<{ status: string }> {
    return { status: 'completed' };
  }

  async upsert(collection: string, args: { points: Array<{ id: string | number; vector?: any; payload?: Record<string, any> }> }) {
    const m = this.col(collection);
    const commitBatch = this.db.transaction((items: Array<{ id: string | number; vector?: any; payload?: Record<string, any> }>) => {
      for (const p of items) {
        const id = String(p.id);
        const v = p.vector;
        const dense: number[] | null = Array.isArray(v) ? v : Array.isArray(v?.['']) ? v[''] : null;
        const packed = packDense(dense);
        const sparse = v && !Array.isArray(v) && isSparse(v.bm25) ? v.bm25 : null;
        const point: LocalPoint = {
          id,
          payload: { ...(p.payload ?? {}) },
          denseVec: packed.vec,
          denseNorm: packed.norm,
          denseQ8: quantizeInt8(packed.vec),
          sparse,
        };
        m.set(id, point);
        this.persist(collection, point);
      }
    });
    commitBatch(args.points);
    return { status: 'completed' };
  }

  async retrieve(collection: string, args: { ids: Array<string | number>; with_payload?: boolean; with_vector?: boolean }) {
    const m = this.col(collection);
    const out: Array<{ id: string; payload?: Record<string, any>; vector?: number[] | null }> = [];
    for (const id of args.ids) {
      const p = m.get(String(id));
      if (p) out.push({ id: p.id, payload: args.with_payload === false ? undefined : { ...p.payload }, vector: args.with_vector ? (p.denseVec ? Array.from(p.denseVec) : null) : undefined });
    }
    return out;
  }

  async scroll(collection: string, args: { filter?: Condition; limit?: number; offset?: string | number | null; with_payload?: boolean }) {
    const all = [...this.col(collection).values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let start = 0;
    if (args.offset !== undefined && args.offset !== null) {
      const offsetStr = String(args.offset);
      const idx = all.findIndex((p) => p.id >= offsetStr);
      start = idx === -1 ? all.length : idx;
    }
    const limit = args.limit ?? 10;
    const hits: LocalPoint[] = [];
    let next: string | null = null;
    for (let i = start; i < all.length; i++) {
      if (!matchesFilter(all[i].payload, args.filter)) continue;
      if (hits.length === limit) {
        next = all[i].id;
        break;
      }
      hits.push(all[i]);
    }
    return { points: hits.map((p) => ({ id: p.id, payload: { ...p.payload } })), next_page_offset: next };
  }

  async count(collection: string, args: { filter?: Condition; exact?: boolean } = {}) {
    let n = 0;
    for (const p of this.col(collection).values()) if (matchesFilter(p.payload, args.filter)) n++;
    return { count: n };
  }

  async setPayload(collection: string, args: { points?: Array<string | number>; payload: Record<string, any> }) {
    const m = this.col(collection);
    const ids = args.points ?? [];
    const commitBatch = this.db.transaction(() => {
      for (const id of ids) {
        const p = m.get(String(id));
        if (!p) continue;
        p.payload = { ...p.payload, ...args.payload };
        this.persist(collection, p);
      }
    });
    commitBatch();
    return { status: 'completed' };
  }

  async deletePayload(collection: string, args: { points?: Array<string | number>; keys: string[] }) {
    const m = this.col(collection);
    const ids = args.points ?? [];
    const commitBatch = this.db.transaction(() => {
      for (const id of ids) {
        const p = m.get(String(id));
        if (!p) continue;
        for (const k of args.keys) delete p.payload[k];
        this.persist(collection, p);
      }
    });
    commitBatch();
    return { status: 'completed' };
  }

  async delete(collection: string, args: { points?: Array<string | number>; filter?: Condition }) {
    const m = this.col(collection);
    const doomed = args.points ? args.points.map(String) : [...m.values()].filter((p) => matchesFilter(p.payload, args.filter)).map((p) => p.id);
    const delStmt = this.db.prepare('DELETE FROM vector_points WHERE collection = ? AND id = ?');
    const commitBatch = this.db.transaction(() => {
      for (const id of doomed) {
        m.delete(id);
        delStmt.run(collection, id);
        deleteFts5Row(this.db, collection, id);
      }
    });
    commitBatch();
    return { status: 'completed' };
  }

  /** Dense, sparse (`using: 'bm25'`) or fused (`prefetch` + `{ fusion: 'rrf' }`) search. */
  async query(
    collection: string,
    args: { query?: any; using?: string; filter?: Condition; limit?: number; prefetch?: any[]; with_payload?: boolean }
  ): Promise<{ points: Array<{ id: string; score: number; payload?: Record<string, any> }> }> {
    const m = this.col(collection);
    const limit = args.limit ?? 10;
    const withPayload = args.with_payload !== false;
    const shape = (p: LocalPoint, score: number) => ({ id: p.id, score, ...(withPayload && { payload: { ...p.payload } }) });

    const rank = (spec: { query: any; using?: string; filter?: Condition; limit?: number }): Array<{ p: LocalPoint; score: number }> => {
      const topK = spec.limit ?? limit;
      if (spec.using === 'fts5' && typeof spec.query === 'string') {
        const ftsHits = searchFts5(this.db, collection, spec.query, Math.max(topK * 3, 20));
        const out: Array<{ p: LocalPoint; score: number }> = [];
        for (const hit of ftsHits) {
          const p = m.get(hit.id);
          if (!p || !matchesFilter(p.payload, spec.filter)) continue;
          out.push({ p, score: hit.score });
          if (out.length >= topK) break;
        }
        return out;
      }

      const scored: Array<{ p: LocalPoint; score: number }> = [];
      const sparseWeights = isSparse(spec.query) ? buildSparseQueryWeights(spec.query) : null;
      const densePacked = Array.isArray(spec.query) ? packDense(spec.query) : null;
      const denseQ8 = densePacked?.vec && m.size >= 512 ? quantizeInt8(densePacked.vec) : null;

      for (const p of m.values()) {
        if (!matchesFilter(p.payload, spec.filter)) continue;
        if (sparseWeights) {
          if (!p.sparse) continue;
          const s = sparseDotWithMap(sparseWeights, p.sparse);
          if (s > 0) scored.push({ p, score: s });
        } else if (densePacked?.vec) {
          if (!p.denseVec) continue;
          const s = denseQ8 && p.denseQ8
            ? approxCosineInt8(denseQ8, densePacked.norm, p.denseQ8, p.denseNorm)
            : cosinePacked(densePacked.vec, densePacked.norm, p.denseVec, p.denseNorm);
          scored.push({ p, score: s });
        }
      }
      const candidates = scored.sort((a, b) => b.score - a.score).slice(0, denseQ8 ? Math.max(topK * 4, 32) : topK);
      if (denseQ8 && densePacked?.vec) {
        return candidates
          .map(({ p }) => ({ p, score: cosinePacked(densePacked.vec!, densePacked.norm, p.denseVec!, p.denseNorm) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
      }
      return candidates;
    };

    if (args.prefetch && args.query?.fusion === 'rrf') {
      const lists: Array<Array<{ id: string; p: LocalPoint }>> = [];
      for (let sIdx = 0; sIdx < args.prefetch.length; sIdx++) {
        if (sIdx > 0 && m.size >= 1024) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        lists.push(rank(args.prefetch[sIdx]).map(({ p }) => ({ id: p.id, p })));
      }
      return { points: fuseRrf(lists, limit).map(({ item, score }) => shape(item.p, score)) };
    }

    return { points: rank({ query: args.query, using: args.using, filter: args.filter, limit }).slice(0, limit).map(({ p, score }) => shape(p, score)) };
  }

  /** Convenience hybrid search fusing FTS5 BM25 lexical recall with dense vector cosine via RRF. */
  async hybridSearch(
    collection: string,
    args: { text?: string; vector?: number[]; filter?: Condition; limit?: number; with_payload?: boolean }
  ): Promise<{ points: Array<{ id: string; score: number; payload?: Record<string, any> }> }> {
    const limit = args.limit ?? 10;
    const prefetch: any[] = [];
    if (args.text?.trim()) prefetch.push({ query: args.text, using: 'fts5', filter: args.filter, limit: limit * 2 });
    if (args.vector?.length) prefetch.push({ query: args.vector, filter: args.filter, limit: limit * 2 });
    if (prefetch.length === 0) return { points: [] };
    if (prefetch.length === 1) {
      return this.query(collection, { ...prefetch[0], limit, with_payload: args.with_payload });
    }
    return this.query(collection, { prefetch, query: { fusion: 'rrf' }, limit, with_payload: args.with_payload });
  }
}
