/**
 * Automated online SQLite backup, integrity verification, point-in-time restore,
 * AES-256-GCM encryption, and optional S3-compatible remote sync.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DB_DIR, getDbDir } from './sqlite_file.js';

export const DEFAULT_BACKUP_DIR = path.join(DB_DIR, 'backups');
const ENC_MAGIC = Buffer.from('AGYB1', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SNAPSHOT_ID_RE = /^[A-Za-z0-9_.-]+$/;

export interface BackupFileEntry {
  database: string;
  file: string;
  bytes: number;
  sha256: string;
  encrypted: boolean;
  schemaVersion?: number;
  tableCounts?: Record<string, number>;
}

export interface BackupManifest {
  id: string;
  createdAt: string;
  label?: string;
  encrypted: boolean;
  files: BackupFileEntry[];
}

export interface DatabaseVerification {
  database: string;
  integrityOk: boolean;
  foreignKeysOk: boolean;
  schemaVersion: number;
  rowCountsMatch: boolean;
  tableCounts: Record<string, number>;
}

export interface RestoreResult {
  snapshotId: string;
  dryRun: boolean;
  verifiedFiles: number;
  restoredDatabases: string[];
  verification?: DatabaseVerification[];
}

export interface S3BackupConfig {
  bucket: string;
  prefix?: string;
  region?: string;
  endpoint?: string;
  allowUnencrypted?: boolean;
}

export type S3Uploader = (key: string, body: Buffer, contentType: string) => Promise<void>;

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/** Encrypts a buffer using scrypt + AES-256-GCM (`AGYB1 | salt | iv | tag | ciphertext`). */
export function encryptBuffer(plain: Buffer, passphrase: string): Buffer {
  if (!passphrase) throw new Error('Encryption passphrase must not be empty');
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENC_MAGIC, salt, iv, tag, encrypted]);
}

/** Decrypts a buffer produced by `encryptBuffer`, verifying its GCM authentication tag. */
export function decryptBuffer(payload: Buffer, passphrase: string): Buffer {
  const minLen = ENC_MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (payload.length < minLen || !payload.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new Error('Invalid encrypted backup header');
  }
  if (!passphrase) throw new Error('Decryption passphrase is required');
  let offset = ENC_MAGIC.length;
  const salt = payload.subarray(offset, offset + SALT_BYTES);
  offset += SALT_BYTES;
  const iv = payload.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const tag = payload.subarray(offset, offset + TAG_BYTES);
  offset += TAG_BYTES;
  const ciphertext = payload.subarray(offset);

  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Lists sorted `*.db` filenames inside `dbDir`. */
export function discoverSqliteDatabases(dbDir = getDbDir()): string[] {
  if (!existsSync(dbDir)) return [];
  return readdirSync(dbDir)
    .filter((f) => f.endsWith('.db') && !f.endsWith('-wal') && !f.endsWith('-shm'))
    .sort();
}

export function resolveBackupDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_BACKUP_DIR?.trim() || path.join(getDbDir(env), 'backups');
}

export function resolveEncryptionKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.PIPELINE_BACKUP_ENCRYPTION_KEY?.trim();
  return raw || undefined;
}

export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): S3BackupConfig | undefined {
  const bucket = env.PIPELINE_BACKUP_S3_BUCKET?.trim();
  if (!bucket) return undefined;
  return {
    bucket,
    prefix: env.PIPELINE_BACKUP_S3_PREFIX?.trim() || 'agent-pipline-backups',
    region: env.PIPELINE_BACKUP_S3_REGION?.trim() || 'us-east-1',
    endpoint: env.PIPELINE_BACKUP_S3_ENDPOINT?.trim() || undefined,
  };
}

function makeSnapshotId(nowMs: number, label?: string): string {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const cleanLabel = label ? `-${label.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32)}` : '';
  return `snap-${stamp}${cleanLabel}`;
}

function inspectSqliteFile(filePath: string): {
  integrityOk: boolean;
  foreignKeysOk: boolean;
  schemaVersion: number;
  tableCounts: Record<string, number>;
} {
  const db = new Database(filePath, { readonly: true });
  try {
    const integrityRows = db.pragma('integrity_check') as Array<{ integrity_check?: string }>;
    const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    const fkRows = db.pragma('foreign_key_check') as unknown[];
    const foreignKeysOk = fkRows.length === 0;
    const schemaVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    const tableCounts: Record<string, number> = {};
    for (const { name } of tables) {
      const escaped = name.replace(/"/g, '""');
      const row = db.prepare(`SELECT COUNT(*) AS n FROM "${escaped}"`).get() as { n: number };
      tableCounts[name] = row.n;
    }
    return { integrityOk, foreignKeysOk, schemaVersion, tableCounts };
  } finally {
    db.close();
  }
}

/** Creates an atomic WAL-safe online backup snapshot of all SQLite databases in `dbDir`. */
export async function createBackupSnapshot(opts: {
  dbDir?: string;
  backupDir?: string;
  encryptKey?: string;
  label?: string;
  now?: () => number;
  keepCount?: number;
} = {}): Promise<BackupManifest> {
  const dbDir = opts.dbDir ?? getDbDir();
  const backupDir = opts.backupDir ?? resolveBackupDir();
  const encryptKey = opts.encryptKey ?? resolveEncryptionKey();
  const nowMs = (opts.now ?? Date.now)();
  const dbs = discoverSqliteDatabases(dbDir);
  const id = makeSnapshotId(nowMs, opts.label);
  const snapDir = path.join(backupDir, id);
  mkdirSync(snapDir, { recursive: true });

  const files: BackupFileEntry[] = [];
  for (const dbName of dbs) {
    const srcPath = path.join(dbDir, dbName);
    const plainPath = path.join(snapDir, dbName);
    const db = new Database(srcPath, { readonly: true });
    try {
      await db.backup(plainPath);
    } finally {
      db.close();
    }
    const plainBytes = readFileSync(plainPath);
    const sha256 = sha256Hex(plainBytes);
    let schemaVersion: number | undefined;
    let tableCounts: Record<string, number> | undefined;
    try {
      const meta = inspectSqliteFile(plainPath);
      schemaVersion = meta.schemaVersion;
      tableCounts = meta.tableCounts;
    } catch {
      // Non-SQLite or unreadable metadata; SHA-256 still protects integrity
    }
    if (encryptKey) {
      const encName = `${dbName}.enc`;
      const encBytes = encryptBuffer(plainBytes, encryptKey);
      writeFileSync(path.join(snapDir, encName), encBytes);
      unlinkSync(plainPath);
      files.push({
        database: dbName,
        file: encName,
        bytes: encBytes.length,
        sha256,
        encrypted: true,
        ...(schemaVersion !== undefined && { schemaVersion }),
        ...(tableCounts !== undefined && { tableCounts }),
      });
    } else {
      files.push({
        database: dbName,
        file: dbName,
        bytes: plainBytes.length,
        sha256,
        encrypted: false,
        ...(schemaVersion !== undefined && { schemaVersion }),
        ...(tableCounts !== undefined && { tableCounts }),
      });
    }
  }

  const manifest: BackupManifest = {
    id,
    createdAt: new Date(nowMs).toISOString(),
    ...(opts.label && { label: opts.label }),
    encrypted: Boolean(encryptKey),
    files,
  };
  writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  if (opts.keepCount && opts.keepCount > 0) {
    pruneOldSnapshots(backupDir, opts.keepCount);
  }
  return manifest;
}

function pruneOldSnapshots(backupDir: string, keepCount: number): void {
  const all = listBackupSnapshots(backupDir);
  for (const old of all.slice(keepCount)) {
    try {
      rmSync(path.join(backupDir, old.id), { recursive: true, force: true });
    } catch {
      // Best-effort pruning
    }
  }
}

/** Lists backup manifests in `backupDir`, newest first. */
export function listBackupSnapshots(backupDir = resolveBackupDir()): BackupManifest[] {
  if (!existsSync(backupDir)) return [];
  const manifests: BackupManifest[] = [];
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(backupDir, entry.name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      manifests.push(JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest);
    } catch {
      // Skip unreadable manifests
    }
  }
  return manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Verifies every backed-up file's decryption and SHA-256 checksum before restoring into `dbDir`.
 * With `dryRun: true`, verifies integrity without writing any files.
 */
export async function restoreBackupSnapshot(
  snapshotId: string,
  opts: {
    dbDir?: string;
    backupDir?: string;
    encryptKey?: string;
    dryRun?: boolean;
    onlyDatabases?: string[];
  } = {}
): Promise<RestoreResult> {
  if (!SNAPSHOT_ID_RE.test(snapshotId)) throw new Error(`Invalid snapshot id '${snapshotId}'`);
  const backupDir = opts.backupDir ?? resolveBackupDir();
  const dbDir = opts.dbDir ?? getDbDir();
  const encryptKey = opts.encryptKey ?? resolveEncryptionKey();
  const snapDir = path.join(backupDir, snapshotId);
  const manifestPath = path.join(snapDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`Snapshot '${snapshotId}' not found`);

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  const filter = opts.onlyDatabases?.length ? new Set(opts.onlyDatabases) : null;
  const selected = manifest.files.filter((f) => !filter || filter.has(f.database));

  const verified: Array<{ entry: BackupFileEntry; bytes: Buffer }> = [];
  for (const entry of selected) {
    const filePath = path.join(snapDir, entry.file);
    if (!existsSync(filePath)) throw new Error(`Missing backup file '${entry.file}' in snapshot '${snapshotId}'`);
    const raw = readFileSync(filePath);
    const plain = entry.encrypted ? decryptBuffer(raw, encryptKey ?? '') : raw;
    const actualHash = sha256Hex(plain);
    if (actualHash !== entry.sha256) {
      throw new Error(`Checksum mismatch for '${entry.database}' in snapshot '${snapshotId}'`);
    }
    verified.push({ entry, bytes: plain });
  }

  const verification: DatabaseVerification[] = [];
  if (!opts.dryRun) {
    mkdirSync(dbDir, { recursive: true });
    for (const { entry, bytes } of verified) {
      const targetPath = path.join(dbDir, entry.database);
      const tmpPath = `${targetPath}.restore.tmp`;
      writeFileSync(tmpPath, bytes);
      try {
        const check = inspectSqliteFile(tmpPath);
        if (!check.integrityOk) {
          throw new Error(`Post-restore PRAGMA integrity_check failed for '${entry.database}'`);
        }
        if (!check.foreignKeysOk) {
          throw new Error(`Post-restore PRAGMA foreign_key_check failed for '${entry.database}'`);
        }
        if (entry.schemaVersion !== undefined && check.schemaVersion !== entry.schemaVersion) {
          throw new Error(
            `Post-restore schema version mismatch for '${entry.database}': expected ${entry.schemaVersion}, got ${check.schemaVersion}`
          );
        }
        let rowCountsMatch = true;
        if (entry.tableCounts) {
          for (const [table, expectedCount] of Object.entries(entry.tableCounts)) {
            if (check.tableCounts[table] !== expectedCount) {
              rowCountsMatch = false;
              throw new Error(
                `Post-restore row count mismatch for '${entry.database}.${table}': expected ${expectedCount}, got ${check.tableCounts[table]}`
              );
            }
          }
        }
        // Remove stale WAL/SHM sidecars before atomically swapping the verified database into place
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = `${targetPath}${suffix}`;
          if (existsSync(sidecar)) {
            try {
              unlinkSync(sidecar);
            } catch {
              // Best-effort cleanup
            }
          }
        }
        renameSync(tmpPath, targetPath);
        verification.push({
          database: entry.database,
          integrityOk: check.integrityOk,
          foreignKeysOk: check.foreignKeysOk,
          schemaVersion: check.schemaVersion,
          rowCountsMatch,
          tableCounts: check.tableCounts,
        });
      } catch (err) {
        if (existsSync(tmpPath)) {
          try {
            unlinkSync(tmpPath);
          } catch {
            // Best-effort cleanup
          }
        }
        throw err;
      }
    }
  }

  return {
    snapshotId,
    dryRun: opts.dryRun === true,
    verifiedFiles: verified.length,
    restoredDatabases: verified.map((v) => v.entry.database),
    ...(verification.length > 0 && { verification }),
  };
}

/** Uploads an encrypted snapshot directory (and manifest) to S3 or compatible object storage (e.g. R2). */
export async function syncSnapshotToS3(
  snapshotDir: string,
  manifest: BackupManifest,
  config: S3BackupConfig,
  uploader?: S3Uploader
): Promise<{ uploaded: string[] }> {
  if (!manifest.encrypted && !config.allowUnencrypted) {
    throw new Error('Refusing to upload unencrypted backup snapshot to remote storage');
  }
  const send = uploader ?? createDefaultS3Uploader(config);
  const prefix = (config.prefix ?? 'agent-pipline-backups').replace(/^\/+|\/+$/g, '');
  const baseKey = prefix ? `${prefix}/${manifest.id}` : manifest.id;
  const uploaded: string[] = [];

  for (const entry of manifest.files) {
    const key = `${baseKey}/${entry.file}`;
    await send(key, readFileSync(path.join(snapshotDir, entry.file)), 'application/octet-stream');
    uploaded.push(key);
  }
  const manifestKey = `${baseKey}/manifest.json`;
  await send(manifestKey, readFileSync(path.join(snapshotDir, 'manifest.json')), 'application/json');
  uploaded.push(manifestKey);
  return { uploaded };
}

function createDefaultS3Uploader(config: S3BackupConfig): S3Uploader {
  const client = new S3Client({
    region: config.region ?? 'us-east-1',
    ...(config.endpoint && { endpoint: config.endpoint, forcePathStyle: true }),
  });
  return async (key, body, contentType) => {
    await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: contentType }));
  };
}

/** Optional periodic backup scheduler that creates snapshots (and syncs to S3 if configured). */
export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly opts: {
      intervalHours: number;
      dbDir?: string;
      backupDir?: string;
      encryptKey?: string;
      keepCount?: number;
      s3?: S3BackupConfig;
      log?: (level: 'info' | 'warn', message: string) => void;
    }
  ) {}

  start(): void {
    if (this.timer || !(this.opts.intervalHours > 0)) return;
    const ms = Math.max(60_000, this.opts.intervalHours * 3_600_000);
    this.timer = setInterval(() => void this.runOnce(), ms);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<BackupManifest | undefined> {
    const log = this.opts.log ?? ((lvl, msg) => (lvl === 'warn' ? console.warn : console.log)(`[Backup] ${msg}`));
    try {
      const backupDir = this.opts.backupDir ?? resolveBackupDir();
      const manifest = await createBackupSnapshot({
        dbDir: this.opts.dbDir,
        backupDir,
        encryptKey: this.opts.encryptKey,
        keepCount: this.opts.keepCount,
      });
      if (this.opts.s3 && manifest.encrypted) {
        await syncSnapshotToS3(path.join(backupDir, manifest.id), manifest, this.opts.s3);
      }
      log('info', `Created backup snapshot ${manifest.id} (${manifest.files.length} database(s))`);
      return manifest;
    } catch (err: any) {
      log('warn', `Backup snapshot failed: ${err?.message ?? err}`);
      return undefined;
    }
  }
}
