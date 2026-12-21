/**
 * Lightweight inverted token index for MnemoryClient deduplication (`remember`)
 * and sub-quadratic batch compaction (`compact`).
 */
import type { MnemoryEntry } from './types.js';

export function tokenizeMemoryText(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/\s+/).filter(Boolean));
}

export class MemoryTokenIndex {
  private readonly postingsByBucket = new Map<string, Map<string, Set<string>>>();
  private readonly entryMeta = new Map<string, { bucket: string; tokens: Set<string> }>();

  private bucketKey(agentId: string, category: string): string {
    return `${agentId}\0${category}`;
  }

  index(entry: MnemoryEntry): void {
    this.remove(entry.id);
    const bucket = this.bucketKey(entry.agentId, entry.category);
    const tokens = tokenizeMemoryText(entry.content);
    this.entryMeta.set(entry.id, { bucket, tokens });
    let postings = this.postingsByBucket.get(bucket);
    if (!postings) {
      postings = new Map();
      this.postingsByBucket.set(bucket, postings);
    }
    for (const tok of tokens) {
      let ids = postings.get(tok);
      if (!ids) {
        ids = new Set();
        postings.set(tok, ids);
      }
      ids.add(entry.id);
    }
  }

  remove(id: string): void {
    const prev = this.entryMeta.get(id);
    if (!prev) return;
    const postings = this.postingsByBucket.get(prev.bucket);
    if (postings) {
      for (const tok of prev.tokens) {
        const ids = postings.get(tok);
        if (ids) {
          ids.delete(id);
          if (ids.size === 0) postings.delete(tok);
        }
      }
      if (postings.size === 0) this.postingsByBucket.delete(prev.bucket);
    }
    this.entryMeta.delete(id);
  }

  clear(): void {
    this.postingsByBucket.clear();
    this.entryMeta.clear();
  }

  rebuild(entries: Iterable<MnemoryEntry>): void {
    this.clear();
    for (const entry of entries) this.index(entry);
  }

  /** Finds the first entry in `(agentId, category)` whose word overlap with `content` exceeds `threshold`. */
  findOverlappingId(
    agentId: string,
    category: string,
    content: string,
    threshold: number
  ): string | undefined {
    const wordsA = tokenizeMemoryText(content);
    if (wordsA.size === 0) return undefined;
    const postings = this.postingsByBucket.get(this.bucketKey(agentId, category));
    if (!postings) return undefined;

    const hitCounts = new Map<string, number>();
    for (const w of wordsA) {
      const ids = postings.get(w);
      if (!ids) continue;
      for (const id of ids) hitCounts.set(id, (hitCounts.get(id) ?? 0) + 1);
    }
    for (const [id, intersection] of hitCounts) {
      const sizeB = this.entryMeta.get(id)?.tokens.size ?? 0;
      if (sizeB > 0 && intersection / Math.max(wordsA.size, sizeB) > threshold) {
        return id;
      }
    }
    return undefined;
  }
}

/** Builds a per-category inverted index over a compaction batch and yields candidate `(i, j)` pairs meeting `similarity`. */
export function findCompactionMergePairs(
  entries: readonly MnemoryEntry[],
  similarity: number,
  signal?: AbortSignal
): Array<[number, number]> {
  const tokensList = entries.map((e) => tokenizeMemoryText(e.content));
  const byCategory = new Map<string, Map<string, number[]>>();

  for (let idx = 0; idx < entries.length; idx++) {
    const cat = entries[idx].category;
    let catMap = byCategory.get(cat);
    if (!catMap) {
      catMap = new Map();
      byCategory.set(cat, catMap);
    }
    for (const tok of tokensList[idx]) {
      let list = catMap.get(tok);
      if (!list) {
        list = [];
        catMap.set(tok, list);
      }
      list.push(idx);
    }
  }

  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < entries.length; i++) {
    if (signal?.aborted) break;
    const tokensA = tokensList[i];
    if (tokensA.size === 0) continue;
    const catMap = byCategory.get(entries[i].category);
    if (!catMap) continue;

    const sharedCounts = new Map<number, number>();
    for (const tok of tokensA) {
      const list = catMap.get(tok);
      if (!list) continue;
      for (const j of list) {
        if (j > i) sharedCounts.set(j, (sharedCounts.get(j) ?? 0) + 1);
      }
    }
    const candidates = [...sharedCounts.entries()].sort((a, b) => a[0] - b[0]);
    for (const [j, shared] of candidates) {
      const denom = Math.max(tokensA.size, tokensList[j].size);
      if (denom > 0 && shared / denom >= similarity) {
        pairs.push([i, j]);
      }
    }
  }
  return pairs;
}
