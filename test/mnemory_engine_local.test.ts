import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import { getMnemoryEngine, resetMnemoryEngine, MNEMORY_ENGINE_USER } from '../src/core/memory/mnemory/engine.js';
import { LocalVectorClient, matchesFilter } from '../src/core/memory/mnemory/storage/local_vector.js';
import { localEmbed } from '../src/core/memory/mnemory/embeddings.js';

describe('Mnemory engine, fully in-process (no Qdrant, no embeddings key)', () => {
  beforeEach(() => {
    delete process.env.QDRANT_HOST;
    delete process.env.MNEMORY_ENGINE;
    resetMnemoryEngine();
  });
  afterEach(() => {
    delete process.env.MNEMORY_ENGINE;
    resetMnemoryEngine();
  });

  it('builds the engine with no server configured', async () => {
    const engine = await getMnemoryEngine();
    expect(engine).not.toBeNull();
    expect(engine!.vector.embedding.dims).toBeGreaterThan(0);
  });

  it('can be turned off', async () => {
    process.env.MNEMORY_ENGINE = 'off';
    expect(await getMnemoryEngine()).toBeNull();
  });

  it('local embeddings put texts that share words closer together', () => {
    const a = localEmbed('database connection pool limit', 256);
    const b = localEmbed('the connection pool limit of the database', 256);
    const c = localEmbed('quarterly marketing banner colours', 256);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  });

  it('filters like Qdrant: must / should / must_not, match, range, is_empty', () => {
    const p = { user_id: 'u', tags: ['x', 'y'], expires_at: '2030-01-01', labels: { k: 'v' } };
    expect(matchesFilter(p, { must: [{ key: 'tags', match: { any: ['y'] } }, { key: 'labels.k', match: { value: 'v' } }] })).toBe(true);
    expect(matchesFilter(p, { must: [{ should: [{ is_empty: { key: 'nope' } }, { key: 'expires_at', range: { gt: '2031-01-01' } }] }] })).toBe(true);
    expect(matchesFilter(p, { must_not: [{ key: 'user_id', match: { value: 'u' } }] })).toBe(false);
  });

  it('LocalVectorClient stores, searches (dense, hybrid), and survives a reopen', async () => {
    const file = `${process.env.TEMP ?? '.'}/mnemory-test-${Date.now()}.db`;
    const c1 = new LocalVectorClient(file);
    await c1.createCollection('m');
    await c1.upsert('m', { points: [
      { id: 'a', vector: { '': [1, 0], bm25: { indices: [1], values: [1] } }, payload: { user_id: 'u', data: 'a' } },
      { id: 'b', vector: { '': [0, 1], bm25: { indices: [2], values: [1] } }, payload: { user_id: 'u', data: 'b' } },
    ] });
    const dense = await c1.query('m', { query: [1, 0], limit: 2 });
    expect(dense.points[0].id).toBe('a');
    const hybrid = await c1.query('m', { prefetch: [{ query: [0, 1], limit: 2 }, { query: { indices: [2], values: [1] }, using: 'bm25', limit: 2 }], query: { fusion: 'rrf' }, limit: 2 });
    expect(hybrid.points[0].id).toBe('b');
    c1.close();
    const c2 = new LocalVectorClient(file);
    expect((await c2.count('m', {})).count).toBe(2);
    c2.close();
  });

  it('remember → recall finds the memory through the engine, and backfill copies only what is missing', async () => {
    const client = new MnemoryClient();

    // Written while the engine was off: held by the client only
    process.env.MNEMORY_ENGINE = 'off';
    resetMnemoryEngine();
    await client.remember({ content: 'Database connection pool limit is fifty connections', category: 'system_fact', agentId: 'cto' });
    await client.remember({ content: 'Deploys need dual executive sign-off', category: 'business_rule', agentId: 'ceo' });

    // Engine on: nothing is in it yet, a backfill copies both, a second one copies nothing
    delete process.env.MNEMORY_ENGINE;
    resetMnemoryEngine();
    const first = await client.backfillEngine();
    expect(first).toMatchObject({ engine: true, total: 2, copied: 2, failed: 0 });
    const second = await client.backfillEngine();
    expect(second).toMatchObject({ copied: 0, failed: 0 });

    const engine = (await getMnemoryEngine())!;
    expect(await engine.vector.count({ must: [{ key: 'user_id', match: { value: MNEMORY_ENGINE_USER } }] })).toBe(2);

    // A fuzzy query the keyword matcher cannot satisfy on its own still reaches the memory through the engine
    const res = await client.recall({ query: 'connection pooling', limit: 5 });
    expect(res.memories.some((m) => m.content.includes('connection pool'))).toBe(true);
  });
});

