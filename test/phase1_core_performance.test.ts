import { describe, it, expect } from 'vitest';
import { LocalVectorClient } from '../src/core/memory/mnemory/storage/local_vector.js';
import { localEmbed } from '../src/core/memory/mnemory/embeddings.js';
import { selectLobesWithEmbeddings } from '../src/core/memory/hippocampus.js';
import {
  IncrementalJsonBuffer,
  StreamingDirectiveExtractor,
  StreamingToolCallAccumulator,
} from '../src/core/utils/streaming_json_parser.js';
import { ReverseAdjacencyCache } from '../src/core/tools/graphify/blast_cache.js';
import { TurnBus } from '../src/core/channels/turn_bus.js';

describe('Sprint 2 (Phase 1): O(n)/O(log n) Core & Turn Bus', () => {
  describe('LocalVectorClient FTS5 + Quantized Vector + RRF Hybrid Search', () => {
    it('indexes payloads into SQLite FTS5 and fuses BM25 + dense cosine via RRF', async () => {
      const store = new LocalVectorClient(':memory:');
      try {
        await store.upsert('memories', {
          points: [
            {
              id: 'm1',
              vector: localEmbed('PostgreSQL 16 row level security tenant isolation', 64),
              payload: { title: 'Postgres RLS', content: 'PostgreSQL 16 row level security enforces tenant isolation' },
            },
            {
              id: 'm2',
              vector: localEmbed('SQLite FTS5 BM25 hybrid reciprocal rank fusion', 64),
              payload: { title: 'Hybrid Search', content: 'SQLite FTS5 BM25 lexical search fused with vector embeddings via RRF' },
            },
            {
              id: 'm3',
              vector: localEmbed('Chocolate cake recipe baking oven', 64),
              payload: { title: 'Baking', content: 'Bake chocolate cake at 350F for 30 minutes' },
            },
          ],
        });

        // Direct FTS5 lexical query
        const ftsRes = await store.query('memories', {
          query: 'FTS5 BM25 fusion!',
          using: 'fts5',
          limit: 2,
        });
        expect(ftsRes.points.length).toBeGreaterThanOrEqual(1);
        expect(ftsRes.points[0].id).toBe('m2');

        // Hybrid RRF query fusing FTS5 + dense vector
        const hybridRes = await store.hybridSearch('memories', {
          text: 'tenant isolation PostgreSQL',
          vector: localEmbed('tenant isolation PostgreSQL', 64),
          limit: 2,
        });
        expect(hybridRes.points[0].id).toBe('m1');

        // Deleting removes from FTS5 as well
        await store.delete('memories', { points: ['m2'] });
        const afterDelete = await store.query('memories', { query: 'FTS5 BM25', using: 'fts5', limit: 5 });
        expect(afterDelete.points.some((p) => p.id === 'm2')).toBe(false);
      } finally {
        store.close();
      }
    });
  });

  describe('Hippocampus selectLobesWithEmbeddings', () => {
    it('selects semantic lobes using embeddings while preserving deterministic signals', async () => {
      // Query about architecture specs / deliverables without a TASK- ID should activate artifacts
      const lobes = await selectLobesWithEmbeddings('Show me the architecture specs and document deliverables');
      expect(lobes).toContain('artifacts');
      expect(lobes).toContain('preferences');

      // Explicit task ID still guarantees tasks + artifacts
      const taskLobes = await selectLobesWithEmbeddings('Check status of TASK-42');
      expect(taskLobes).toContain('tasks');
      expect(taskLobes).toContain('artifacts');
    });
  });

  describe('Single-Pass O(n) Streaming JSON & Tool-Call Parser', () => {
    it('repairs truncated local-SLM JSON tool-call deltas without O(n^2) rescans', () => {
      const acc = new StreamingToolCallAccumulator();
      acc.pushDeltas([{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path": "src/app.ts", ' } }]);
      acc.pushDeltas([{ index: 0, function: { arguments: '"offset": 0, "note": "unterminated' } }]);

      const [call] = acc.finalize();
      expect(call.function.name).toBe('read_file');
      expect(call.repaired).toBe(true);
      const parsed = JSON.parse(call.function.arguments);
      expect(parsed.path).toBe('src/app.ts');
      expect(parsed.offset).toBe(0);
      expect(parsed.note).toBe('unterminated');
    });

    it('keeps valid balanced JSON untouched (repaired: false)', () => {
      const buf = new IncrementalJsonBuffer();
      buf.push('{"a": 1, ');
      buf.push('"b": [2, 3]}');
      expect(buf.isCompleted).toBe(true);
      const res = buf.finalize();
      expect(res.repaired).toBe(false);
      expect(JSON.parse(res.text)).toEqual({ a: 1, b: [2, 3] });
    });

    it('extracts inline <tool_call> blocks across arbitrary chunk boundaries in single pass', () => {
      const ext = new StreamingDirectiveExtractor('tool_call');
      expect(ext.push('Hello <tool_')).toEqual([]);
      expect(ext.push('call>{"name":"ping"}</tool')).toEqual([]);
      expect(ext.push('_call> world')).toEqual(['{"name":"ping"}']);
      expect(ext.getBlocks()).toEqual(['{"name":"ping"}']);
    });
  });

  describe('ReverseAdjacencyCache Incremental Blast Radius', () => {
    it('performs bounded O(V_local + E_local) traversal and incremental per-file hash invalidation', () => {
      const cache = new ReverseAdjacencyCache();
      cache.syncFromGraph({
        directed: true,
        multigraph: false,
        graph: {},
        nodes: [
          { id: 'n_core', label: 'core', source_file: 'src/core.ts', community: 0 },
          { id: 'n_svc', label: 'svc', source_file: 'src/svc.ts', community: 0 },
          { id: 'n_ui', label: 'ui', source_file: 'src/ui.ts', community: 0 },
        ],
        links: [
          { source: 'n_svc', target: 'n_core', relation: 'imports' },
          { source: 'n_ui', target: 'n_svc', relation: 'imports' },
        ],
      });

      const res = cache.traverseLocal(['n_core'], { maxDepth: 2, maxNodes: 10 });
      expect(res.visitedIds).toContain('n_core');
      expect(res.visitedIds).toContain('n_svc');
      expect(res.inboundCounts.get('n_core')).toBe(1);

      // Same file hash is O(1) no-op; changed hash invalidates
      expect(cache.invalidateOnFileChange('src/svc.ts', 'v1')).toBe(true);
      expect(cache.invalidateOnFileChange('src/svc.ts', 'v1')).toBe(false);
      expect(cache.invalidateOnFileChange('src/svc.ts', 'v2')).toBe(true);
    });
  });

  describe('Canonical TurnBus', () => {
    it('validates envelopes, assigns monotonic seq IDs, and enforces backpressure & deadlines', async () => {
      const bus = new TurnBus({ maxInflight: 1, defaultDeadlineMs: 100 });
      bus.registerHandler(async (env) => {
        if (env.text === 'slow') {
          await new Promise((r) => setTimeout(r, 250));
        }
        return { replyText: `echo:${env.text}` };
      });

      const env1 = bus.toEnvelope({
        channel: 'slack',
        threadId: 'T1',
        userId: 'U1',
        text: 'hello',
        kind: 'text',
        timestamp: Date.now(),
      });
      const r1 = await bus.dispatch(env1);
      expect(r1.ok).toBe(true);
      expect(r1.seq).toBe(1);
      expect(r1.replyText).toBe('echo:hello');

      const slowEnv = bus.toEnvelope({
        channel: 'web',
        threadId: 'T2',
        userId: 'U2',
        text: 'slow',
        kind: 'text',
        timestamp: Date.now(),
      }, { deadlineMs: 50 });

      const pSlow = bus.dispatch(slowEnv);
      const backpressureEnv = bus.toEnvelope({
        channel: 'discord' as any,
        threadId: 'T3',
        userId: 'U3',
        text: 'fast',
        kind: 'text',
        timestamp: Date.now(),
      });
      const rBackpressure = await bus.dispatch(backpressureEnv);
      expect(rBackpressure.ok).toBe(false);
      expect(rBackpressure.errorCode).toBe('BACKPRESSURE');

      const rSlow = await pSlow;
      expect(rSlow.ok).toBe(false);
      expect(rSlow.errorCode).toBe('TIMEOUT');
    });
  });
});
