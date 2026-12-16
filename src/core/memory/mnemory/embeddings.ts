/**
 * Embedding client wrapper for mnemory-ts.
 *
 * Provides a cached OpenAI-compatible embedding client with
 * batch support for efficient multi-text embedding.
 */

import { OpenAI } from 'openai';
import type { EmbedConfig } from './config.js';

/** Stable 32-bit FNV-1a hash of a token. */
function fnv1a(token: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Embeds text with no model or network: words, word pairs and character trigrams are hashed into `dims` buckets and the
 * vector is normalised. Texts that share vocabulary land close together, which is what recall needs when no embeddings
 * provider is configured.
 */
export function localEmbed(text: string, dims: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const add = (token: string, weight: number) => {
    const h = fnv1a(token);
    vec[h % dims] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  words.forEach((w, i) => {
    add(w, 1);
    if (i > 0) add(`${words[i - 1]} ${w}`, 0.5);
    if (w.length > 3) for (let j = 0; j <= w.length - 3; j++) add(`#${w.slice(j, j + 3)}`, 0.25);
  });
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0));
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

export class EmbeddingClient {
  private local: boolean;
  private client: OpenAI;
  private model: string;
  private _dims: number;

  constructor(config: EmbedConfig) {
    this.client = new OpenAI({
      apiKey: config.api_key || 'not-set',
      baseURL: config.base_url,
    });
    this.model = config.model;
    this._dims = config.dims;
    // Without an embeddings key (or with EMBED_PROVIDER=local) nothing leaves the process
    this.local = !config.api_key || /^local$/i.test(process.env.EMBED_PROVIDER ?? '');
  }

  get isLocal(): boolean {
    return this.local;
  }

  get dims(): number {
    return this._dims;
  }

  async embed(text: string): Promise<number[]> {
    if (this.local) return localEmbed(text, this._dims);
    const cleaned = text.replaceAll('\n', ' ');
    const res = await this.client.embeddings.create({
      input: [cleaned],
      model: this.model,
      dimensions: this._dims,
    });
    return res.data[0].embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!texts || texts.length === 0) {
      return [];
    }

    if (this.local) return texts.map((t) => localEmbed(t, this._dims));
    const cleaned = texts.map((t) => t.replaceAll('\n', ' '));
    const res = await this.client.embeddings.create({
      input: cleaned,
      model: this.model,
      dimensions: this._dims,
    });

    return res.data.map((d) => d.embedding);
  }
}

