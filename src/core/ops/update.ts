/**
 * Signed Release Update Service (`ops:update`).
 *
 * - Verifies Ed25519 detached signature over canonical release manifest + SHA-256 artifact hash.
 * - Supports read-only dry-run diff (never silently mutates Git worktrees).
 * - Takes an automatic pre-upgrade DB backup snapshot before applying an update.
 * - Rolls back cleanly if the post-upgrade health check fails.
 */
import { createHash, sign as edSign, verify as edVerify, type KeyLike } from 'node:crypto';
import { createBackupSnapshot } from '../utils/sqlite_backup.js';

export interface ReleaseManifest {
  version: string;
  tag: string;
  sha256: string;
  releasedAt: string;
  notes?: string;
  files?: string[];
}

export interface UpdateDryRunDiff {
  currentVersion: string;
  targetVersion: string;
  tag: string;
  upgradeAvailable: boolean;
  changedFiles: string[];
}

export interface ApplyUpdateOptions {
  currentVersion: string;
  manifest: ReleaseManifest;
  signatureBase64: string;
  publicKey: KeyLike;
  artifactBytes: Buffer;
  /** Optional backup hook (defaults to `createBackupSnapshot` from `sqlite_backup.ts`). */
  createBackup?: () => Promise<string | null>;
  /** Applies the verified release artifact. */
  apply: (artifactBytes: Buffer, manifest: ReleaseManifest) => Promise<void>;
  /** Post-upgrade health probe; returning false or throwing triggers rollback. */
  healthCheck: () => Promise<boolean>;
  /** Restores state using the backup path if `healthCheck` fails. */
  rollback: (backupPath: string | null) => Promise<void>;
}

export class UpdateRollbackError extends Error {
  override readonly name = 'UpdateRollbackError';
  constructor(
    message: string,
    readonly backupPath: string | null,
    readonly rolledBack: boolean
  ) {
    super(message);
  }
}

export function canonicalizeManifest(manifest: ReleaseManifest): Buffer {
  const canonical = {
    version: manifest.version,
    tag: manifest.tag,
    sha256: manifest.sha256.toLowerCase(),
    releasedAt: manifest.releasedAt,
    notes: manifest.notes ?? '',
    files: [...(manifest.files ?? [])].sort(),
  };
  return Buffer.from(JSON.stringify(canonical), 'utf8');
}

export function signReleaseManifest(manifest: ReleaseManifest, privateKey: KeyLike): string {
  const payload = canonicalizeManifest(manifest);
  return edSign(null, payload, privateKey).toString('base64');
}

export function verifySignedManifest(
  manifest: ReleaseManifest,
  signatureBase64: string,
  publicKey: KeyLike,
  artifactBytes?: Buffer
): { ok: boolean; reason?: string } {
  const payload = canonicalizeManifest(manifest);
  const sigBuf = Buffer.from(signatureBase64, 'base64');
  const sigOk = edVerify(null, payload, publicKey, sigBuf);
  if (!sigOk) {
    return { ok: false, reason: 'Ed25519 detached signature verification failed' };
  }
  if (artifactBytes) {
    const actualHash = createHash('sha256').update(artifactBytes).digest('hex');
    if (actualHash.toLowerCase() !== manifest.sha256.toLowerCase()) {
      return { ok: false, reason: `Artifact SHA-256 mismatch (expected ${manifest.sha256}, got ${actualHash})` };
    }
  }
  return { ok: true };
}

export function dryRunUpdate(currentVersion: string, manifest: ReleaseManifest): UpdateDryRunDiff {
  return {
    currentVersion,
    targetVersion: manifest.version,
    tag: manifest.tag,
    upgradeAvailable: currentVersion !== manifest.version,
    changedFiles: [...(manifest.files ?? [])].sort(),
  };
}

export async function applyUpdateWithRollback(options: ApplyUpdateOptions): Promise<{
  applied: true;
  version: string;
  backupPath: string | null;
}> {
  const verification = verifySignedManifest(
    options.manifest,
    options.signatureBase64,
    options.publicKey,
    options.artifactBytes
  );
  if (!verification.ok) {
    throw new Error(`Update refused (fail-closed): ${verification.reason}`);
  }

  const backupPath = options.createBackup
    ? await options.createBackup()
    : (await Promise.resolve(createBackupSnapshot())).id;

  await options.apply(options.artifactBytes, options.manifest);

  let healthy = false;
  try {
    healthy = await options.healthCheck();
  } catch {
    healthy = false;
  }

  if (!healthy) {
    await options.rollback(backupPath);
    throw new UpdateRollbackError(
      `Post-upgrade health check failed for ${options.manifest.version}; rolled back to backup`,
      backupPath,
      true
    );
  }

  return { applied: true, version: options.manifest.version, backupPath };
}
