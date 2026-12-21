import { describe, it, expect, beforeEach } from 'vitest';
import { TemporalKnowledgeGraph } from '../src/core/memory/temporal_graph.js';
import {
  getMnemoryStorageErrorStats,
  recordMnemoryStorageError,
  resetMnemoryStorageErrors,
} from '../src/core/memory/mnemory/storage/error_counters.js';

describe('Track C: Temporal Knowledge Graph & Mnemory Error Hygiene', () => {
  describe('TemporalKnowledgeGraph', () => {
    it('detects contradictions, supersedes prior facts atomically, supports point-in-time queries, and isolates tenants', () => {
      const graph = new TemporalKnowledgeGraph(':memory:');
      try {
        // t = 1000: initial fact
        const r1 = graph.assertFact({
          tenantId: 'tenant-1',
          subject: 'agent_pipline',
          predicate: 'primary_slm',
          object: 'qwen3:8b',
          validFrom: 1000,
          sourceTraceId: 'trace-1',
        });
        expect(r1.status).toBe('inserted');
        expect(r1.contradicted).toEqual([]);

        // Idempotent re-assertion
        const rSame = graph.assertFact({
          tenantId: 'tenant-1',
          subject: 'agent_pipline',
          predicate: 'primary_slm',
          object: 'qwen3:8b',
          validFrom: 1500,
        });
        expect(rSame.status).toBe('unchanged');

        // t = 2000: contradictory fact supersedes prior fact
        const r2 = graph.assertFact({
          tenantId: 'tenant-1',
          subject: 'agent_pipline',
          predicate: 'primary_slm',
          object: 'gemma4:12b',
          validFrom: 2000,
          sourceTraceId: 'trace-2',
        });
        expect(r2.status).toBe('superseded');
        expect(r2.contradicted).toHaveLength(1);
        expect(r2.contradicted[0].object).toBe('qwen3:8b');
        expect(r2.contradicted[0].validTo).toBe(2000);
        expect(r2.contradicted[0].supersededBy).toBe(r2.fact.id);

        // Current active query returns only gemma4:12b
        const active = graph.queryAt({ tenantId: 'tenant-1', subject: 'agent_pipline', predicate: 'primary_slm' });
        expect(active).toHaveLength(1);
        expect(active[0].object).toBe('gemma4:12b');
        expect(active[0].sourceTraceId).toBe('trace-2');

        // Point-in-time query at t = 1500 returns qwen3:8b
        const past = graph.queryAt({ tenantId: 'tenant-1', subject: 'agent_pipline', asOf: 1500 });
        expect(past).toHaveLength(1);
        expect(past[0].object).toBe('qwen3:8b');

        // Full chronological history has both facts
        const hist = graph.history('tenant-1', 'agent_pipline', 'primary_slm');
        expect(hist.map((h) => h.object)).toEqual(['qwen3:8b', 'gemma4:12b']);

        // Tenant isolation: tenant-2 sees nothing
        expect(graph.queryAt({ tenantId: 'tenant-2', subject: 'agent_pipline' })).toEqual([]);
      } finally {
        graph.close();
      }
    });
  });

  describe('MnemoryErrorRegistry', () => {
    beforeEach(() => resetMnemoryStorageErrors());

    it('tracks per-component error counts and caps recent error ring at 25', () => {
      for (let i = 0; i < 30; i++) {
        recordMnemoryStorageError('session', 'parse', new Error(`corrupt row #${i}`));
      }
      recordMnemoryStorageError('vector', 'createPayloadIndex', 'already exists');

      const stats = getMnemoryStorageErrorStats();
      expect(stats.total).toBe(31);
      expect(stats.byComponent['session:parse']).toBe(30);
      expect(stats.byComponent['vector:createPayloadIndex']).toBe(1);
      expect(stats.recent).toHaveLength(25);
      expect(stats.recent.at(-1)?.component).toBe('vector');
    });
  });
});
