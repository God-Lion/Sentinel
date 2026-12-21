/**
 * Encrypted Out-of-Repo Storage Adapter & AES-256-GCM Vault.
 *
 * Resolves OS-standard app-data directories outside the git repository
 * (`%LOCALAPPDATA%\agent_pipline\db`, `~/.local/share/agent_pipline/db`, etc.),
 * provides AES-256-GCM authenticated encryption for local secrets/blobs, and
 * enforces SQLCipher PRAGMA key verification when `PIPELINE_DB_REQUIRE_ENCRYPTION=1`.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';

export interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Resolves an OS-appropriate data directory outside the repository working tree. */
export function resolveOutOfRepoDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const explicit = env.PIPELINE_DB_DIR?.trim();
  if (explicit) return explicit;

  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(base, 'agent_pipline', 'db');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'agent_pipline', 'db');
  }
  const xdg = env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share');
  return join(xdg, 'agent_pipline', 'db');
}

function deriveKey(masterKey: string | Buffer, salt: Buffer): Buffer {
  if (Buffer.isBuffer(masterKey) && masterKey.length === 32) return masterKey;
  return scryptSync(masterKey, salt, 32);
}

/** Encrypts UTF-8 plaintext into an authenticated AES-256-GCM envelope. */
export function encryptAtRest(plaintext: string, masterKey: string | Buffer): EncryptedEnvelope {
  if (!masterKey || (typeof masterKey === 'string' && masterKey.length === 0)) {
    throw new Error('Master key is required for encryption at rest');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(masterKey, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/** Decrypts and authenticates an AES-256-GCM envelope (throws on wrong key or tampering). */
export function decryptAtRest(envelope: EncryptedEnvelope, masterKey: string | Buffer): string {
  if (envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error(`Unsupported encrypted envelope format: v=${envelope.v} alg=${envelope.alg}`);
  }
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const key = deriveKey(masterKey, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Applies SQLCipher `PRAGMA key` when `PIPELINE_DB_KEY` is configured.
 * If `PIPELINE_DB_REQUIRE_ENCRYPTION=1`, verifies `PRAGMA cipher_version` is non-empty and
 * fails closed if running against an unencrypted SQLite build.
 */
export function applyDatabaseEncryption(
  db: Database.Database,
  file: string,
  env: NodeJS.ProcessEnv = process.env
): { encrypted: boolean; cipherVersion?: string } {
  const isMemory = file === ':memory:' || file.startsWith('file::memory:');
  const requireEnc = env.PIPELINE_DB_REQUIRE_ENCRYPTION === '1' || env.PIPELINE_DB_REQUIRE_ENCRYPTION === 'true';
  const dbKey = env.PIPELINE_DB_KEY?.trim();

  if (!dbKey && !requireEnc) return { encrypted: false };
  if (requireEnc && !dbKey) {
    throw new Error('PIPELINE_DB_REQUIRE_ENCRYPTION is enabled but PIPELINE_DB_KEY is not set');
  }
  if (isMemory) return { encrypted: false };

  const escapedKey = dbKey!.replace(/'/g, "''");
  try {
    db.pragma(`key = '${escapedKey}'`);
  } catch {
    // Non-SQLCipher SQLite ignores or rejects PRAGMA key
  }

  let cipherVersion: string | undefined;
  try {
    const rows = db.pragma('cipher_version') as Array<{ cipher_version?: string }>;
    cipherVersion = rows?.[0]?.cipher_version || undefined;
  } catch {
    cipherVersion = undefined;
  }

  if (requireEnc && !cipherVersion) {
    throw new Error(
      'PIPELINE_DB_REQUIRE_ENCRYPTION is enabled, but the active SQLite driver does not support SQLCipher (PRAGMA cipher_version is empty)'
    );
  }
  return { encrypted: Boolean(cipherVersion), cipherVersion };
}
