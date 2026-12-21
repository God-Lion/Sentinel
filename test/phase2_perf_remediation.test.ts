import { describe, it, expect, vi } from 'vitest';
import { LocalVectorClient } from '../src/core/memory/mnemory/storage/local_vector.js';
import { DelegationManager } from '../src/core/delegation/delegation_protocol.js';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';

describe('Phase 2: Performance, Memory & Resource Leak Remediation', () => {
  it('LocalVectorClient drops dense number[] residency yet reconstructs vector on retrieve(with_vector)', async () => {
    const client = new LocalVectorClient(':memory:');
    try {
      await client.upsert('c', {
        points: [{ id: 'p1', vector: [0.25, 0.5, 0.75], payload: { content: 'hello' } }],
      });
      const res = await client.retrieve('c', { ids: ['p1'], with_vector: true });
      expect(res).toHaveLength(1);
      expect(res[0].vector).toHaveLength(3);
      expect(res[0].vector![0]).toBeCloseTo(0.25, 5);
      expect(res[0].vector![1]).toBeCloseTo(0.5, 5);
      expect(res[0].vector![2]).toBeCloseTo(0.75, 5);

      const noVec = await client.retrieve('c', { ids: ['p1'], with_vector: false });
      expect(noVec[0].vector).toBeUndefined();
    } finally {
      client.close();
    }
  });

  it('DelegationManager clears timeout timer immediately when subtask resolves fast', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const mgr = new DelegationManager({
        defaultTimeoutMs: 30_000,
        agentExecutor: async () => ({ ok: true }),
      });
      const res = await mgr.delegateTask({
        fromAgent: 'planner',
        toAgent: 'engineer',
        task: 'fast task',
      });
      expect(res.success).toBe(true);
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('MnemoryClient deduplicates on remember() and merges on compact() via inverted token index', async () => {
    const client = new MnemoryClient();
    const first = await client.remember({
      agentId: 'a1',
      category: 'architecture',
      content: 'Always use SQLite WAL mode for local persistence',
    });
    const dup = await client.remember({
      agentId: 'a1',
      category: 'architecture',
      content: 'Always use SQLite WAL mode for local persistence!',
    });
    expect(dup.id).toBe(first.id);
    expect(dup.confidence).toBeGreaterThan(0.9);

    const oldTs = new Date(Date.now() - 48 * 3600_000).toISOString();
    client.putMemoryEntry({
      id: 'old-1',
      content: 'deploy pipeline uses docker compose for local testing',
      category: 'ops',
      agentId: 'a1',
      memoryLayer: 'raw',
      confidence: 0.9,
      metadata: {},
      createdAt: oldTs,
      updatedAt: oldTs,
    });
    client.putMemoryEntry({
      id: 'old-2',
      content: 'deploy pipeline uses docker compose for local testing daily',
      category: 'ops',
      agentId: 'a2',
      memoryLayer: 'raw',
      confidence: 0.7,
      metadata: {},
      createdAt: oldTs,
      updatedAt: oldTs,
    });
    const compacted = client.compact({ olderThanMs: 3600_000, similarity: 0.6 });
    expect(compacted.merged).toBe(1);
  });
});
