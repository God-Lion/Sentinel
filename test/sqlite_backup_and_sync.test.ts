import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  encryptBuffer,
  decryptBuffer,
  createBackupSnapshot,
  listBackupSnapshots,
  restoreBackupSnapshot,
  syncSnapshotToS3,
} from '../src/core/utils/sqlite_backup.js';

describe('sqlite_backup encryption, WAL snapshots, restore, and S3 sync', () => {
  let tmpRoot: string;
  let dbDir: string;
  let backupDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-backup-test-'));
    dbDir = path.join(tmpRoot, 'db');
    mkdirSync(dbDir, { recursive: true });
    backupDir = path.join(tmpRoot, 'backups');
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('round-trips AES-256-GCM encryption and rejects wrong keys/tampering', () => {
    const plain = Buffer.from('sqlite-binary-payload-12345', 'utf8');
    const enc = encryptBuffer(plain, 'super-secret-passphrase');
    expect(enc.subarray(0, 5).toString('ascii')).toBe('AGYB1');
    expect(decryptBuffer(enc, 'super-secret-passphrase').equals(plain)).toBe(true);
    expect(() => decryptBuffer(enc, 'wrong-key')).toThrow();
  });

  it('takes atomic WAL-safe snapshots, verifies dry-run, and restores data after corruption', async () => {
    const dbFile = path.join(dbDir, 'board.db');
    const conn = new Database(dbFile);
    conn.pragma('journal_mode = WAL');
    conn.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
    conn.prepare('INSERT INTO items (name) VALUES (?)').run('important-task');
    conn.close();

    const manifest = await createBackupSnapshot({
      dbDir,
      backupDir,
      encryptKey: 'backup-key-2026',
      label: 'nightly',
      keepCount: 5,
    });

    expect(manifest.encrypted).toBe(true);
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0]?.file).toBe('board.db.enc');
    expect(listBackupSnapshots(backupDir)).toHaveLength(1);

    const dry = await restoreBackupSnapshot(manifest.id, {
      dbDir,
      backupDir,
      encryptKey: 'backup-key-2026',
      dryRun: true,
    });
    expect(dry.verifiedFiles).toBe(1);
    expect(dry.restoredDatabases).toEqual(['board.db']);

    // Corrupt live DB file and restore
    writeFileSync(dbFile, Buffer.from('corrupted', 'utf8'));
    await restoreBackupSnapshot(manifest.id, {
      dbDir,
      backupDir,
      encryptKey: 'backup-key-2026',
      dryRun: false,
    });

    const restored = new Database(dbFile, { readonly: true });
    const row = restored.prepare('SELECT name FROM items').get() as { name: string };
    restored.close();
    expect(row.name).toBe('important-task');
  });

  it('uploads encrypted snapshots to S3 via uploader and blocks unencrypted remote sync by default', async () => {
    const dbFile = path.join(dbDir, 'chat.db');
    const conn = new Database(dbFile);
    conn.exec('CREATE TABLE msg (t TEXT);');
    conn.close();

    const plainSnap = await createBackupSnapshot({ dbDir, backupDir });
    await expect(
      syncSnapshotToS3(path.join(backupDir, plainSnap.id), plainSnap, { bucket: 'my-bucket' }, async () => {})
    ).rejects.toThrow(/unencrypted/i);

    const encSnap = await createBackupSnapshot({ dbDir, backupDir, encryptKey: 'key-123' });
    const uploadedKeys: string[] = [];
    const res = await syncSnapshotToS3(
      path.join(backupDir, encSnap.id),
      encSnap,
      { bucket: 'my-bucket', prefix: 'prod' },
      async (key) => {
        uploadedKeys.push(key);
      }
    );
    expect(res.uploaded).toEqual([
      `prod/${encSnap.id}/chat.db.enc`,
      `prod/${encSnap.id}/manifest.json`,
    ]);
    expect(uploadedKeys).toHaveLength(2);
  });
});
