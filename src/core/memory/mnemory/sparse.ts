/**
 * BM25 sparse embedding client for hybrid search with Qdrant.
 *
 * Generates BM25 sparse vectors containing token indices and weights.
 * Used alongside dense embeddings for Qdrant hybrid search with RRF fusion.
 */

import type { SparseVector } from './types.js';

/**
 * 32-bit MurmurHash3 implementation for deterministic token-to-index mapping.
 */
function murmurHash3(key: string, seed = 0): number {
  let h1 = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  const bytes = Buffer.from(key, 'utf-8');
  const nblocks = Math.floor(bytes.length / 4);

  for (let i = 0; i < nblocks; i++) {
    const k1 =
      (bytes[i * 4] & 0xff) |
      ((bytes[i * 4 + 1] & 0xff) << 8) |
      ((bytes[i * 4 + 2] & 0xff) << 16) |
      ((bytes[i * 4 + 3] & 0xff) << 24);

    let k1c = Math.imul(k1, c1);
    k1c = (k1c << 15) | (k1c >>> 17);
    k1c = Math.imul(k1c, c2);

    h1 ^= k1c;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = Math.imul(h1, 5) + 0xe6546b64;
  }

  let k1 = 0;
  const tail = bytes.length % 4;
  const tailStart = nblocks * 4;

  if (tail === 3) k1 ^= (bytes[tailStart + 2] & 0xff) << 16;
  if (tail >= 2) k1 ^= (bytes[tailStart + 1] & 0xff) << 8;
  if (tail >= 1) {
    k1 ^= bytes[tailStart] & 0xff;
    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);
    h1 ^= k1;
  }

  h1 ^= bytes.length;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  // Ensure positive 31-bit integer
  return (h1 >>> 1) || 1;
}

export class SparseEmbeddingClient {
  private modelName: string;

  constructor(modelName = 'Qdrant/bm25') {
    this.modelName = modelName;
  }

  get available(): boolean {
    return true;
  }

  /**
   * Tokenize text into lowercased terms.
   */
  private tokenize(text: string): string[] {
    return (
      text
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .match(/\b[a-zA-Z0-9_-]{2,}\b/g) || []
    );
  }

  /**
   * Generate a BM25 sparse vector for a single text.
   */
  embed(text: string): SparseVector | null {
    const tokens = this.tokenize(text);
    if (tokens.length === 0) {
      return null;
    }

    const termFreqs = new Map<number, number>();
    const totalTerms = tokens.length;

    for (const token of tokens) {
      const idx = murmurHash3(token);
      termFreqs.set(idx, (termFreqs.get(idx) || 0) + 1);
    }

    // Sort by indices for Qdrant compatibility
    const sortedEntries = Array.from(termFreqs.entries()).sort((a, b) => a[0] - b[0]);
    const indices: number[] = [];
    const values: number[] = [];

    // Sublinear term frequency calculation with length normalization
    const k1 = 1.2;
    const b = 0.75;
    const avgLen = 25; // heuristic avg document length

    for (const [idx, tf] of sortedEntries) {
      indices.push(idx);
      // BM25 TF component: (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (totalTerms / avgLen)))
      const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (totalTerms / avgLen)));
      values.push(parseFloat(tfNorm.toFixed(4)));
    }

    return { indices, values };
  }

  /**
   * Generate BM25 sparse vectors for multiple texts.
   */
  embedBatch(texts: string[]): SparseVector[] | null {
    if (!texts || texts.length === 0) {
      return null;
    }

    return texts.map((t) => this.embed(t) || { indices: [], values: [] });
  }
}

