import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DurableMap, MnemoryClient } from '../src/core/memory/mnemory/client.js';
import { MnemoryStore, mnemoryStoreFromEnv } from '../src/core/memory/mnemory/store.js';

/**
 * What the client remembers used to live in the process only, so the entity's orientation of the workspace and its consolidated
 * directives were gone at every restart. Now they are written through to a file and read back.
 */
describe('memories that outlive the process', () => {
  let dir: string;
  let file: string;
  const stores: MnemoryStore[] = [];
  const open = () => {
    const store = new MnemoryStore(file);
    stores.push(store);
    return store;
  };
  /** A client as the server starts it: a fresh process reading the file. */
  const start = () => {
    const client = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    client.usePersistence(open());
    return client;
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mnemory-'));
    file = path.join(dir, 'nested', 'memory.db');
  });
  afterEach(async () => {
    for (const s of stores.splice(0)) s.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('remembers across a restart', async () => {
    const first = start();
    await first.remember({ content: 'The workspace is an identity provider built on AdonisJS', category: 'architectural_decision', agentId: 'entity' });
    for (const s of stores.splice(0)) s.close();

    const second = start();
    const found = await second.recall({ query: 'identity provider AdonisJS' });
    expect(found.memories).toHaveLength(1);
    expect(found.memories[0].content).toContain('AdonisJS');
    expect(second.status()).toMatchObject({ durable: true, memories: 1 });
  });

  it('saves a memory that was updated in place (the same fact said again), not just new ones', async () => {
    const first = start();
    await first.remember({ content: 'deploy uses the blue green strategy on the main cluster', category: 'codebase_convention', agentId: 'a' });
    await first.remember({ content: 'deploy uses the blue green strategy on the main cluster now', category: 'codebase_convention', agentId: 'a', metadata: { source: 'second' } });
    for (const s of stores.splice(0)) s.close();

    const second = start();
    const all = await second.listMemories();
    expect(all).toHaveLength(1);
    expect(all[0].content).toMatch(/cluster now$/);
    expect(all[0].metadata).toMatchObject({ source: 'second' });
    expect(all[0].confidence).toBeGreaterThan(0.9);
  });

  it('keeps what compaction merged and evicted', async () => {
    const first = start();
    // Different agents, so remember() keeps them apart; compaction folds the near-duplicate into the other
    const x = await first.remember({ content: 'retry the payment webhook three times before alerting the owner', category: 'general', agentId: 'agent-x' });
    const y = await first.remember({ content: 'retry the payment webhook three times before alerting the owner', category: 'general', agentId: 'agent-y' });
    const unrelated = await first.remember({ content: 'prefer small commits with a message that says why', category: 'preference', agentId: 'agent-x' });
    expect(first.status().memories).toBe(3);

    const result = first.compact({ olderThanMs: 0, now: Date.now() + 1000 });
    expect(result.merged).toBe(1);
    expect(first.status().memories).toBe(2);
    for (const s of stores.splice(0)) s.close();

    const second = start();
    const all = await second.listMemories();
    expect(all).toHaveLength(2);
    const kept = all.find((m) => m.memoryLayer === 'consolidated')!;
    expect([x.id, y.id]).toContain(kept.id);
    // the in-place change (layer and what it absorbed) was saved, not only the delete of the other
    expect((kept.metadata.absorbed as string[]).length).toBe(1);
    expect(all.some((m) => m.id === unrelated.id)).toBe(true);
  });

  it('forgets what was deleted or cleared, and artifacts too', async () => {
    const first = start();
    const a = await first.remember({ content: 'keep this one', agentId: 'a' });
    const b = await first.remember({ content: 'drop this other thing entirely', category: 'preference', agentId: 'a' });
    await first.deleteMemory(b.id);
    await first.storeArtifact({ title: 'PRD: widget', content: 'Acceptance: it widgets', tags: ['prd'], agentId: 'pm' } as any);
    for (const s of stores.splice(0)) s.close();

    const second = start();
    expect((await second.listMemories()).map((m) => m.id)).toEqual([a.id]);
    expect(second.status().artifacts).toBe(1);

    second.clearAll();
    for (const s of stores.splice(0)) s.close();
    const third = start();
    expect(third.status()).toMatchObject({ memories: 0, artifacts: 0 });
  });

  it('says honestly that the Mnemory server is only probed, and that without a file memory lasts as long as the process', async () => {
    const volatile = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    expect(volatile.status()).toEqual({ durable: false, serverReachable: false, memories: 0, artifacts: 0 });
    await volatile.remember({ content: 'only in memory', agentId: 'a' });
    expect(volatile.status().memories).toBe(1);
  });

  it('writes what the client already held when a file is attached late', async () => {
    const client = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    await client.remember({ content: 'remembered before the file was attached', agentId: 'a' });
    client.usePersistence(open());
    for (const s of stores.splice(0)) s.close();
    expect((await start().listMemories()).map((m) => m.content)).toEqual(['remembered before the file was attached']);
  });

  it('never fails a memory because the file could not be written, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const map = new DurableMap<{ n: number }>();
    map.attach({ put: () => { throw new Error('disk full'); }, remove: () => { throw new Error('disk full'); }, clear: () => { throw new Error('disk full'); } }, []);
    expect(() => map.set('a', { n: 1 })).not.toThrow();
    map.set('b', { n: 2 });
    map.delete('a');
    map.clear();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('skips a row it cannot read instead of failing to start', async () => {
    const store = open();
    store.entrySink().put('good', { id: 'good', content: 'fine', category: 'general', agentId: 'a', memoryLayer: 'raw', confidence: 1, metadata: {}, createdAt: 'x', updatedAt: 'x' } as any);
    (store as any).db.prepare("INSERT INTO mnemory_entries (id, json) VALUES ('bad', '{not json')").run();
    expect(store.loadEntries().map(([id]) => id)).toEqual(['good']);
  });

  it('is chosen by PIPELINE_MEMORY_DB, and can be switched off', () => {
    expect(mnemoryStoreFromEnv({ PIPELINE_MEMORY_DB: 'off' } as any)).toBeUndefined();
    expect(mnemoryStoreFromEnv({ PIPELINE_MEMORY_DB: path.join(dir, 'x.db') } as any)).toBeInstanceOf(MnemoryStore);
  });
});
