import type Database from 'better-sqlite3';

export interface QuantizedVec {
  int8: Int8Array;
  scale: number;
}

/**
 * Quantizes a normalized or unnormalized Float32Array into symmetric int8 [-127, 127].
 * Reduces memory footprint by 4x and enables fast integer dot-product prefiltering.
 */
export function quantizeInt8(vec: Float32Array | null): QuantizedVec | null {
  if (!vec || vec.length === 0) return null;
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const int8 = new Int8Array(vec.length);
  if (maxAbs === 0) return { int8, scale: 1 };
  const scale = maxAbs / 127;
  const inv = 127 / maxAbs;
  for (let i = 0; i < vec.length; i++) {
    int8[i] = Math.max(-127, Math.min(127, Math.round(vec[i] * inv)));
  }
  return { int8, scale };
}

/** Fast approximate cosine similarity using int8 quantized vectors + precomputed L2 norms. */
export function approxCosineInt8(
  q: QuantizedVec,
  qNorm: number,
  p: QuantizedVec,
  pNorm: number
): number {
  if (qNorm === 0 || pNorm === 0) return 0;
  const n = Math.min(q.int8.length, p.int8.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += q.int8[i] * p.int8[i];
  return (dot * q.scale * p.scale) / (qNorm * pNorm);
}

/** Extracts indexable text from a vector point payload for SQLite FTS5 BM25 indexing. */
export function extractIndexableText(payload: Record<string, any> | undefined): string {
  if (!payload || typeof payload !== 'object') return '';
  const parts: string[] = [];
  for (const key of ['title', 'content', 'text', 'summary', 'memory', 'description', 'category']) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  }
  if (Array.isArray(payload.tags)) {
    const tags = payload.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
    if (tags.length) parts.push(tags.join(' '));
  }
  return parts.join(' ').slice(0, 16_000);
}

/** Ensures the FTS5 virtual table exists on the SQLite connection. */
export function ensureFts5Table(db: Database.Database): void {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vector_points_fts USING fts5(
    collection UNINDEXED,
    id UNINDEXED,
    body,
    tokenize = 'unicode61'
  );`);
}

/** Upserts a single point's searchable text into the FTS5 index (call inside a transaction). */
export function upsertFts5Row(db: Database.Database, collection: string, id: string, payload: Record<string, any>): void {
  db.prepare('DELETE FROM vector_points_fts WHERE collection = ? AND id = ?').run(collection, id);
  const body = extractIndexableText(payload);
  if (body) {
    db.prepare('INSERT INTO vector_points_fts (collection, id, body) VALUES (?, ?, ?)').run(collection, id, body);
  }
}

/** Removes a point from the FTS5 index. */
export function deleteFts5Row(db: Database.Database, collection: string, id: string): void {
  db.prepare('DELETE FROM vector_points_fts WHERE collection = ? AND id = ?').run(collection, id);
}

/** Converts arbitrary user query text into a safe FTS5 OR query (no syntax errors on punctuation). */
export function toSafeFts5Query(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length >= 2)
    .slice(0, 16);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

/** Runs an O(log n) FTS5 BM25 lexical search for a collection. */
export function searchFts5(
  db: Database.Database,
  collection: string,
  queryText: string,
  limit: number
): Array<{ id: string; score: number }> {
  const ftsQuery = toSafeFts5Query(queryText);
  if (!ftsQuery || limit <= 0) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id, -bm25(vector_points_fts) AS score
         FROM vector_points_fts
         WHERE collection = ? AND vector_points_fts MATCH ?
         ORDER BY bm25(vector_points_fts)
         LIMIT ?`
      )
      .all(collection, ftsQuery, limit) as Array<{ id: string; score: number }>;
    return rows.map((r) => ({ id: r.id, score: Number.isFinite(r.score) ? r.score : 0 }));
  } catch {
    return [];
  }
}

/** Reciprocal Rank Fusion (RRF) over K ranked candidate lists in O(m log m). */
export function fuseRrf<T extends { id: string }>(
  lists: ReadonlyArray<ReadonlyArray<T>>,
  limit: number,
  k = 60
): Array<{ item: T; score: number }> {
  const fused = new Map<string, { item: T; score: number }>();
  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const existing = fused.get(item.id) ?? { item, score: 0 };
      existing.score += 1 / (k + rank + 1);
      fused.set(item.id, existing);
    }
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
