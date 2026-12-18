import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dedupeIdeationCard, ideationBacklogCard } from '../src/core/entity/ideation.js';
import { handlePriorCrashRecovery } from '../src/core/server/index.js';

describe('Wave 3 resilience & ideation dedup', () => {
  it('deduplicates ideation cards by hash or Jaccard overlap and caps open backlog stubs', () => {
    const first = ideationBacklogCard('1. Add KV-cache prefix stability in chat_prompt.ts.\n2. Route triage to qwen3:8b.', new Date('2026-12-18T06:00:00Z'));
    const existing: any[] = [
      { id: 'TASK-1', ...first, createdBy: 'agent:ideation', createdAt: '2026-12-18T06:00:00Z' },
    ];

    // Exact same summary -> duplicate
    const dupExact = dedupeIdeationCard('1. Add KV-cache prefix stability in chat_prompt.ts.\n2. Route triage to qwen3:8b.', existing);
    expect(dupExact.duplicateOf?.id).toBe('TASK-1');

    // Near-duplicate wording -> Jaccard match
    const dupSimilar = dedupeIdeationCard('Add KV-cache prefix stability in chat_prompt.ts and route triage to qwen3:8b', existing);
    expect(dupSimilar.duplicateOf?.id).toBe('TASK-1');

    // 3 distinct backlog ideation stubs -> 4th triggers archival of oldest
    const threeDistinct: any[] = [
      { id: 'TASK-A', title: 'Ideation proposals 2026-12-18 01:00', description: 'alpha beta gamma delta epsilon', status: 'backlog', createdBy: 'agent:ideation', createdAt: '2026-12-18T01:00:00Z' },
      { id: 'TASK-B', title: 'Ideation proposals 2026-12-18 02:00', description: 'zeta eta theta iota kappa', status: 'backlog', createdBy: 'agent:ideation', createdAt: '2026-12-18T02:00:00Z' },
      { id: 'TASK-C', title: 'Ideation proposals 2026-12-18 03:00', description: 'lambda mu nu xi omicron', status: 'backlog', createdBy: 'agent:ideation', createdAt: '2026-12-18T03:00:00Z' },
    ];
    const fourth = dedupeIdeationCard('pi rho sigma tau upsilon', threeDistinct, { maxOpenIdeation: 3 });
    expect(fourth.duplicateOf).toBeUndefined();
    expect(fourth.staleToArchive.map((t) => t.id)).toEqual(['TASK-A']);
  });

  it('halts autopilot in handlePriorCrashRecovery when crashCount >= 2', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'crash-test-'));
    try {
      const crashFile = path.join(dir, 'last_crash.json');
      writeFileSync(crashFile, JSON.stringify({ exitCode: 1, signal: null, timestamp: Date.now(), crashCount: 3 }));
      const halted: string[] = [];
      const fakeDirectory = { get: () => { throw new Error('no improver'); } } as any;
      handlePriorCrashRecovery(crashFile, fakeDirectory, undefined, { halt: (reason) => halted.push(reason) });
      expect(halted).toHaveLength(1);
      expect(halted[0]).toMatch(/3 rapid server crashes/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
