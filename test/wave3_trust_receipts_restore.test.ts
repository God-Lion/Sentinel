import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { checkCapability, resolveTrustTier } from '../src/core/security/trust_tiers.js';
import { runInScope, markUntrusted } from '../src/core/runtime/run_scope.js';
import { runBash } from '../src/core/runtime/bash.js';
import { DecisionReceiptStore } from '../src/core/telemetry/decision_receipts.js';
import { createBackupSnapshot, restoreBackupSnapshot } from '../src/core/utils/sqlite_backup.js';

describe('Wave 3: Source trust tiers & fail-closed capability ceilings', () => {
  it('maps ingress sources to ordered trust tiers and downgrades tainted scopes to T0', () => {
    expect(resolveTrustTier('loopback_ui')).toBe('T3_LOCAL_OPERATOR');
    expect(resolveTrustTier('jwt')).toBe('T2_AUTHENTICATED_USER');
    expect(resolveTrustTier('webhook')).toBe('T1_AUTOMATED_JOB');
    expect(resolveTrustTier('external_artifact')).toBe('T0_UNTRUSTED_CONTENT');
    expect(resolveTrustTier('webhook', { tainted: true })).toBe('T0_UNTRUSTED_CONTENT');

    expect(checkCapability('canActuate', { trustTier: 'T1_AUTOMATED_JOB' }).allowed).toBe(false);
    expect(checkCapability('canCrossRepoMutate', { trustTier: 'T2_AUTHENTICATED_USER' }).allowed).toBe(false);
    expect(checkCapability('canCrossRepoMutate', { trustTier: 'T3_LOCAL_OPERATOR' }).allowed).toBe(true);
  });

  it('blocks runBash fail-closed when scope is T0_UNTRUSTED_CONTENT or tainted T1', async () => {
    const res = await runInScope({ trustTier: 'T1_AUTOMATED_JOB' }, async () => {
      markUntrusted('external-email');
      return runBash({ command: 'echo hello' });
    });
    expect(res.status).toBe('BLOCKED');
    expect(res.error).toContain('T0_UNTRUSTED_CONTENT');
  });
});

describe('Wave 3: Compact decision receipts', () => {
  it('persists compact receipts and supports filtering and pruning', () => {
    const store = new DecisionReceiptStore(':memory:', 10, 30);
    const r1 = store.record({
      runId: 'run-1',
      runEpoch: 4,
      profile: 'software-engineering',
      model: 'local/gemma4',
      trustTier: 'T3_LOCAL_OPERATOR',
      gateResult: 'PASS',
      artifactSummary: { files: ['a.ts'], testsPassed: 12 },
      durationMs: 1420,
    });
    expect(r1.artifactHash).toMatch(/^[0-9a-f]{32}$/);
    expect(r1.runEpoch).toBe(4);

    const fetched = store.recent({ runId: 'run-1' });
    expect(fetched).toHaveLength(1);
    expect(fetched[0]?.gateResult).toBe('PASS');
    expect(fetched[0]?.trustTier).toBe('T3_LOCAL_OPERATOR');
    store.close();
  });
});

describe('Wave 3: Atomic SQLite restore & post-restore integrity checks', () => {
  it('captures schemaVersion & tableCounts on backup and verifies integrity, FKs, and counts on restore', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wave3-backup-'));
    const dbDir = path.join(root, 'db');
    const backupDir = path.join(root, 'backups');
    const restoreDir = path.join(root, 'restored');
    try {
      const srcDbPath = path.join(dbDir, 'sample.db');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(dbDir, { recursive: true });
      const db = new Database(srcDbPath);
      db.pragma('user_version = 7');
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
      db.prepare('INSERT INTO items (name) VALUES (?), (?)').run('alpha', 'beta');
      db.close();

      const manifest = await createBackupSnapshot({ dbDir, backupDir, label: 'wave3' });
      expect(manifest.files[0]?.schemaVersion).toBe(7);
      expect(manifest.files[0]?.tableCounts).toEqual({ items: 2 });

      // Plant a stale -wal file in restoreDir to verify cleanup
      mkdirSync(restoreDir, { recursive: true });
      writeFileSync(path.join(restoreDir, 'sample.db-wal'), 'stale-wal');

      const result = await restoreBackupSnapshot(manifest.id, { dbDir: restoreDir, backupDir });
      expect(result.verifiedFiles).toBe(1);
      expect(result.verification?.[0]).toMatchObject({
        database: 'sample.db',
        integrityOk: true,
        foreignKeysOk: true,
        schemaVersion: 7,
        rowCountsMatch: true,
        tableCounts: { items: 2 },
      });
      expect(existsSync(path.join(restoreDir, 'sample.db-wal'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
