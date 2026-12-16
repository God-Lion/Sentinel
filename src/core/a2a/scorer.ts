/**
 * How a request is compared with what each profile can do. A scorer turns a request and a list of descriptions into one
 * similarity per description, between 0 and 1; the router decides what to do with the numbers.
 *
 *   - `LexicalScorer`    word overlap weighted by how rare each word is (TF-IDF cosine). Needs nothing, always available, and is
 *                        what routing falls back to.
 *   - `EmbeddingScorer`  cosine of embeddings from an OpenAI-compatible `/embeddings` endpoint (LM Studio). Understands that
 *                        "settle the invoices" and "reconciliation" are close. Needs the embedding model loaded.
 *   - `FallbackScorer`   tries the first and uses the second when it fails, and says so, so a routing decision made on the weaker
 *                        scorer is recorded as such.
 */

export interface ScoreResult {
  /** One similarity in [0, 1] per document, in the order given. */
  scores: number[];
  /** Which scorer produced them. */
  scorer: string;
  /** True when a better scorer was wanted and failed. */
  degraded: boolean;
}

export interface RouteScorer {
  readonly name: string;
  score(request: string, documents: readonly string[]): Promise<ScoreResult>;
}

// ---- lexical ----

const STOPWORDS = new Set(
  ('a an and are as at be but by can could do for from has have how i if in into is it its me my of on or our please should so that the their ' +
    'them then there these they this to up us was we what when where which who will with would you your about need want make get').split(' '),
);

/** Lowercase words, without stopwords, with the common English endings cut so "invoices" and "invoicing" meet at "invoic". */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .map(stem);
}

function stem(word: string): string {
  let out = word;
  for (const suffix of ['ations', 'ation', 'ings', 'ing', 'ers', 'er', 'ies', 'ied', 'ed', 'es', 's']) {
    if (out.length - suffix.length >= 4 && out.endsWith(suffix)) {
      out = out.slice(0, -suffix.length);
      break;
    }
  }
  // "reconcile", "reconciling" and "reconciled" all end up at "reconcil"
  return out.length > 4 && out.endsWith('e') ? out.slice(0, -1) : out;
}

const counts = (tokens: readonly string[]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const t of tokens) out.set(t, (out.get(t) ?? 0) + 1);
  return out;
};

export class LexicalScorer implements RouteScorer {
  readonly name = 'lexical';

  async score(request: string, documents: readonly string[]): Promise<ScoreResult> {
    const docTokens = documents.map((d) => counts(tokenize(d)));
    const requestTokens = counts(tokenize(request));
    // How many documents a word appears in: a word every profile uses ("agent", "task") says nothing about which one fits
    const df = new Map<string, number>();
    for (const tokens of docTokens) for (const word of tokens.keys()) df.set(word, (df.get(word) ?? 0) + 1);
    const idf = (word: string) => Math.log(1 + documents.length / (df.get(word) ?? 0.5));
    const vector = (tokens: Map<string, number>) => new Map([...tokens].map(([word, n]) => [word, (1 + Math.log(n)) * idf(word)]));

    const query = vector(requestTokens);
    const scores = docTokens.map((tokens) => cosine(query, vector(tokens)));
    return { scores, scorer: this.name, degraded: false };
  }
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  for (const [word, weight] of a) dot += weight * (b.get(word) ?? 0);
  if (dot === 0) return 0;
  const norm = (v: Map<string, number>) => Math.sqrt([...v.values()].reduce((sum, x) => sum + x * x, 0));
  return Math.min(1, dot / (norm(a) * norm(b)));
}

// ---- embeddings ----

export interface EmbeddingScorerOptions {
  /** OpenAI-compatible base URL, e.g. `http://localhost:1234/v1` (LM Studio). */
  baseUrl: string;
  /** Embedding model id as the server knows it, e.g. `text-embedding-nomic-embed-text-v1.5`. */
  model: string;
  /** Give up after this long (default 5000 ms): routing must not wait on a stuck server. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const cosineVec = (a: readonly number[], b: readonly number[]): number => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

export class EmbeddingScorer implements RouteScorer {
  readonly name = 'embedding';
  /** The registry's descriptions change rarely, so each is embedded once. */
  private readonly cache = new Map<string, number[]>();

  constructor(private readonly options: EmbeddingScorerOptions) {}

  private async embed(texts: readonly string[]): Promise<number[][]> {
    const doFetch = this.options.fetch ?? fetch;
    const res = await doFetch(`${this.options.baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.options.model, input: texts }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
    });
    if (!res.ok) throw new Error(`embedding server answered ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
    const rows = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== texts.length || rows.some((r) => !Array.isArray(r.embedding) || r.embedding.length === 0)) {
      throw new Error('embedding server returned an unexpected shape');
    }
    return rows.map((r) => r.embedding as number[]);
  }

  async score(request: string, documents: readonly string[]): Promise<ScoreResult> {
    const missing = [...new Set(documents.filter((d) => !this.cache.has(d)))];
    const [requestVector, ...fresh] = await this.embed([request, ...missing]);
    missing.forEach((text, i) => this.cache.set(text, fresh[i]));
    // Negative similarity means "unrelated"; for routing it is the same as none
    const scores = documents.map((d) => Math.max(0, cosineVec(requestVector, this.cache.get(d) as number[])));
    return { scores, scorer: this.name, degraded: false };
  }
}

// ---- fallback ----

export class FallbackScorer implements RouteScorer {
  constructor(
    private readonly primary: RouteScorer,
    private readonly fallback: RouteScorer,
    private readonly onFallback: (err: unknown) => void = () => {},
  ) {}

  get name(): string {
    return `${this.primary.name}>${this.fallback.name}`;
  }

  async score(request: string, documents: readonly string[]): Promise<ScoreResult> {
    try {
      return await this.primary.score(request, documents);
    } catch (err) {
      this.onFallback(err);
      return { ...(await this.fallback.score(request, documents)), degraded: true };
    }
  }
}

/**
 * The scorer the environment asks for: embeddings when `PIPELINE_A2A_EMBEDDING_MODEL` is set (against `LOCAL_LLM_BASE_URL`, or
 * `PIPELINE_A2A_EMBEDDING_URL`), with lexical scoring as the fallback; lexical alone otherwise.
 */
export function routeScorerFromEnv(env: NodeJS.ProcessEnv = process.env, onFallback?: (err: unknown) => void): RouteScorer {
  const lexical = new LexicalScorer();
  const model = env.PIPELINE_A2A_EMBEDDING_MODEL?.trim();
  if (!model) return lexical;
  const baseUrl = env.PIPELINE_A2A_EMBEDDING_URL?.trim() || env.LOCAL_LLM_BASE_URL?.trim() || 'http://localhost:1234/v1';
  return new FallbackScorer(new EmbeddingScorer({ baseUrl, model }), lexical, onFallback);
}
