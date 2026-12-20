import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { writeWorkspaceFile } from '../src/core/runtime/tools.js';
import {
  LEASE_TABLE_SQL,
  StaleEpochError,
  acquireSqlLeaseFenced,
  assertSqlLeaseEpoch,
} from '../src/core/utils/lease.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { repairToolCallArgs } from '../src/core/utils/tool_call_repair.js';
import { MemorySnapshotService } from '../src/core/server/memory_snapshot_service.js';
import type { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import type { MnemoryArtifact, MnemoryEntry } from '../src/profiles/shared/mnemory_types.js';

describe('Hardening: Trust tier enforcement on writeWorkspaceFile', () => {
  it('denies canWriteRepo for T0_UNTRUSTED_CONTENT and canCrossRepoMutate for T2_AUTHENTICATED_USER', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'trust-write-'));
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    try {
      await expect(
        runInScope({ trustTier: 'T0_UNTRUSTED_CONTENT', workspaceRoot: repoA }, () =>
          writeWorkspaceFile('a.txt', 'hello', repoA)
        )
      ).rejects.toThrow(/canWriteRepo.*T0_UNTRUSTED_CONTENT/);

      await expect(
        runInScope({ trustTier: 'T2_AUTHENTICATED_USER', workspaceRoot: repoA }, () =>
          writeWorkspaceFile('b.txt', 'hello', repoB)
        )
      ).rejects.toThrow(/canCrossRepoMutate.*T2_AUTHENTICATED_USER/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Hardening: SQLite multi-connection lease contention & AuditStore TTL + VACUUM', () => {
  it('fences stale writer across two independent SQLite connections on the same file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lease-contention-'));
    const dbFile = path.join(dir, 'board.db');
    const c1 = new Database(dbFile);
    const c2 = new Database(dbFile);
    try {
      c1.pragma('journal_mode = WAL');
      c1.pragma('busy_timeout = 2000');
      c2.pragma('busy_timeout = 2000');
      c1.exec(LEASE_TABLE_SQL);

      const l1 = acquireSqlLeaseFenced(c1, 'autopilot', 'node-1', 500, 1000);
      expect(l1.acquired).toBe(true);
      expect(l1.epoch).toBe(1);

      // Competing connection cannot steal before expiry
      const l2Early = acquireSqlLeaseFenced(c2, 'autopilot', 'node-2', 500, 1200);
      expect(l2Early.acquired).toBe(false);
      expect(l2Early.epoch).toBe(1);

      // After expiry, node-2 takes over with epoch 2; node-1 is fenced
      const l2 = acquireSqlLeaseFenced(c2, 'autopilot', 'node-2', 500, 2000);
      expect(l2.acquired).toBe(true);
      expect(l2.epoch).toBe(2);
      expect(() => assertSqlLeaseEpoch(c1, 'autopilot', l1.epoch)).toThrow(StaleEpochError);
      expect(() => assertSqlLeaseEpoch(c2, 'autopilot', l2.epoch)).not.toThrow();
    } finally {
      c1.close();
      c2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AuditStore chain-anchor verify() remains valid after TTL pruning and VACUUM on disk', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'audit-vacuum-'));
    const dbFile = path.join(dir, 'audit.db');
    const dayMs = 24 * 60 * 60 * 1000;
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const store = new AuditStore(dbFile, 10_000, { maxAgeDays: 7, now: () => nowMs });
    try {
      for (let i = 0; i < 4; i++) {
        store.append({
          runId: `old-${i}`,
          tenantId: 't1',
          workflowName: 'wf',
          taskTree: {},
          tokenCount: 5,
          durationMs: 1,
          actorId: 'a',
          timestamp: new Date(nowMs - (15 - i) * dayMs).toISOString(),
        });
      }
      for (let i = 0; i < 3; i++) {
        store.append({
          runId: `new-${i}`,
          tenantId: 't1',
          workflowName: 'wf',
          taskTree: {},
          tokenCount: 5,
          durationMs: 1,
          actorId: 'a',
          timestamp: new Date(nowMs - (3 - i) * dayMs).toISOString(),
        });
      }
      expect(store.prune(nowMs)).toBe(4);
      store.close();

      // Run VACUUM externally and reopen to verify anchor + hash chain survive compaction
      const raw = new Database(dbFile);
      raw.exec('VACUUM');
      raw.close();

      const reopened = new AuditStore(dbFile, 10_000, { maxAgeDays: 7, now: () => nowMs });
      expect(reopened.verify()).toEqual({ ok: true, checked: 3 });
      expect(reopened.chainAnchor()?.id).toBe(4);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Hardening: MemorySnapshotService syncEpoch & post-import count assertions', () => {
  it('rejects stale preview tokens after an intervening commit and verifies post-import counts', async () => {
    const memories: MnemoryEntry[] = [];
    const artifacts: MnemoryArtifact[] = [];
    const fakeMnemory = {
      listMemories: async () => [...memories],
      listArtifacts: async () => [...artifacts],
      clearAll: () => {
        memories.length = 0;
        artifacts.length = 0;
      },
      putMemoryEntry: (m: MnemoryEntry) => {
        const idx = memories.findIndex((x) => x.id === m.id);
        if (idx >= 0) memories[idx] = m;
        else memories.push(m);
      },
      putArtifactEntry: (a: MnemoryArtifact) => {
        const idx = artifacts.findIndex((x) => x.artifactId === a.artifactId);
        if (idx >= 0) artifacts[idx] = a;
        else artifacts.push(a);
      },
    } as unknown as MnemoryClient;

    const svc = new MemorySnapshotService({
      mnemory: fakeMnemory,
      createPreImportBackup: async () => 'snap-test',
    });

    const snap1 = await svc.exportSnapshot({ profile: 'default' });
    const p1 = await svc.previewImport(snap1, JSON.stringify(snap1).length, 'default');
    const p2 = await svc.previewImport(snap1, JSON.stringify(snap1).length, 'default');

    const c1 = await svc.commitImport({ dryRunToken: p1.dryRunToken, mode: 'merge' });
    expect(c1.syncEpoch).toBe(1);
    expect(c1.verifiedCounts).toEqual({ memories: 0, artifacts: 0, matched: true });

    // Second preview was generated at epoch 0 and must be rejected as stale (409)
    await expect(
      svc.commitImport({ dryRunToken: p2.dryRunToken, mode: 'merge' })
    ).rejects.toThrow(/Stale import preview/);
  });
});

describe('Hardening: tool_call_repair false-positive guards', () => {
  it('does not silently truncate fractional strings for integer fields or coerce ambiguous hex/boolean', () => {
    const schema = {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        flag: { type: 'boolean' },
      },
      required: ['count'],
    };
    const res = repairToolCallArgs('{"count": "3.7", "flag": "1"}', schema);
    expect(res.args.count).toBe('3.7');
    expect(res.args.flag).toBe('1');
  });

  it('refuses ambiguous alias mapping when two schema properties normalize identically', () => {
    const schema = {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        file_path: { type: 'string' },
      },
    };
    const res = repairToolCallArgs('{"FILEPATH": "a.ts"}', schema);
    expect(res.args).toEqual({ FILEPATH: 'a.ts' });
  });
});
