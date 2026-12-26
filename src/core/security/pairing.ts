/**
 * Ed25519 Device Pairing Handshake (`sec:pairing`).
 *
 * Built directly on `dpop.ts` (`sec:identity`) with zero parallel crypto:
 * 1. Host issues short-lived single-use CSPRNG challenge (60-120s TTL) + join code.
 * 2. Remote device generates Ed25519 keypair, signs challenge + metadata, submits public JWK.
 * 3. Host verifies EdDSA signature, pins `jkt` thumbprint to `paired_devices` with least-privilege scopes,
 *    and issues a DPoP-bound access token.
 * 4. Instant revocation marks the device revoked and records an audit event.
 */
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { calculateJwkThumbprint, importJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import { openDatabase } from '../utils/sqlite_file.js';
import {
  DpopReplayCache,
  generateDeviceKeyPair,
  issueDeviceAccessToken,
  verifyDpopRequest,
  type DeviceKeyPair,
  type DpopVerifyResult,
} from './dpop.js';

export interface PairingChallenge {
  challengeId: string;
  nonce: string;
  joinCode: string;
  scopes: string[];
  expiresAt: number;
}

export interface PairedDeviceRecord {
  deviceId: string;
  jkt: string;
  label: string;
  scopes: string[];
  publicJwk: JWK;
  pairedAt: number;
  revokedAt: number | null;
}

export interface PairingAuditEvent {
  action: 'challenge_created' | 'device_paired' | 'device_revoked';
  deviceId?: string;
  jkt?: string;
  scopes?: string[];
  timestamp: string;
}

export interface PairingServiceOptions {
  dbPath?: string;
  issuerKeyPair?: DeviceKeyPair;
  onAudit?: (event: PairingAuditEvent) => void;
  now?: () => number;
}

export async function signPairingChallenge(
  device: Pick<DeviceKeyPair, 'privateKey' | 'publicJwk'>,
  params: { challengeId: string; nonce: string; deviceLabel?: string }
): Promise<string> {
  return new SignJWT({
    challengeId: params.challengeId,
    nonce: params.nonce,
    deviceLabel: params.deviceLabel ?? 'remote-device',
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'pairing+jwt', jwk: device.publicJwk })
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(device.privateKey);
}

export class DevicePairingService {
  private readonly db: Database.Database;
  private readonly challenges = new Map<string, PairingChallenge>();
  private readonly replayCache = new DpopReplayCache();
  private issuerKeys: DeviceKeyPair | null;
  private readonly onAudit?: (event: PairingAuditEvent) => void;
  private readonly now: () => number;

  constructor(options: PairingServiceOptions = {}) {
    this.db = openDatabase(options.dbPath ?? ':memory:');
    this.issuerKeys = options.issuerKeyPair ?? null;
    this.onAudit = options.onAudit;
    this.now = options.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paired_devices (
        device_id TEXT PRIMARY KEY,
        jkt TEXT UNIQUE NOT NULL,
        label TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        public_jwk TEXT NOT NULL,
        paired_at INTEGER NOT NULL,
        revoked_at INTEGER
      )
    `);
  }

  private async ensureIssuer(): Promise<DeviceKeyPair> {
    if (!this.issuerKeys) {
      this.issuerKeys = await generateDeviceKeyPair();
    }
    return this.issuerKeys;
  }

  createChallenge(options: { ttlSec?: number; scopes?: string[] } = {}): PairingChallenge {
    const now = this.now();
    for (const [key, entry] of this.challenges) {
      if (now > entry.expiresAt) this.challenges.delete(key);
    }
    if (this.challenges.size >= 1000) {
      const oldest = this.challenges.keys().next().value;
      if (oldest !== undefined) this.challenges.delete(oldest);
    }
    const ttlSec = Math.min(Math.max(60, options.ttlSec ?? 90), 120);
    const challengeId = `pair_${randomBytes(8).toString('hex')}`;
    const nonce = randomBytes(32).toString('hex');
    const codeHex = randomBytes(4).toString('hex').toUpperCase();
    const joinCode = `${codeHex.slice(0, 4)}-${codeHex.slice(4, 8)}`;
    const scopes = [...new Set(options.scopes ?? ['rpc:read'])].sort();
    const challenge: PairingChallenge = {
      challengeId,
      nonce,
      joinCode,
      scopes,
      expiresAt: this.now() + ttlSec * 1000,
    };
    this.challenges.set(challengeId, challenge);
    this.onAudit?.({
      action: 'challenge_created',
      scopes,
      timestamp: new Date(this.now()).toISOString(),
    });
    return challenge;
  }

  async completePairing(submission: {
    challengeId: string;
    nonce: string;
    publicJwk: JWK;
    signedChallengeJwt: string;
    deviceLabel?: string;
  }): Promise<{ device: PairedDeviceRecord; accessToken: string }> {
    const challenge = this.challenges.get(submission.challengeId);
    // Single-use: consume immediately
    this.challenges.delete(submission.challengeId);

    if (!challenge) {
      throw new Error('Pairing challenge not found or already used');
    }
    if (this.now() > challenge.expiresAt) {
      throw new Error('Pairing challenge expired');
    }
    if (challenge.nonce !== submission.nonce) {
      throw new Error('Pairing challenge nonce mismatch');
    }

    const pubKey = await importJWK(submission.publicJwk, 'EdDSA');
    const { payload } = await jwtVerify(submission.signedChallengeJwt, pubKey, {
      algorithms: ['EdDSA'],
      typ: 'pairing+jwt',
    });

    if (payload.challengeId !== challenge.challengeId || payload.nonce !== challenge.nonce) {
      throw new Error('Signed challenge payload does not match issued challenge');
    }

    const jkt = await calculateJwkThumbprint(submission.publicJwk, 'sha256');
    const deviceId = `dev_${jkt.slice(0, 16)}`;
    const label = submission.deviceLabel ?? String(payload.deviceLabel ?? 'remote-device');
    const pairedAt = this.now();

    this.db
      .prepare(
        `INSERT INTO paired_devices (device_id, jkt, label, scopes_json, public_jwk, paired_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(device_id) DO UPDATE SET
           label = excluded.label,
           scopes_json = excluded.scopes_json,
           public_jwk = excluded.public_jwk,
           paired_at = excluded.paired_at,
           revoked_at = NULL`
      )
      .run(deviceId, jkt, label, JSON.stringify(challenge.scopes), JSON.stringify(submission.publicJwk), pairedAt);

    const issuer = await this.ensureIssuer();
    const accessToken = await issueDeviceAccessToken(issuer.privateKey, {
      sub: deviceId,
      deviceJkt: jkt,
      scopes: challenge.scopes,
      ttlSec: 300,
    });

    const device: PairedDeviceRecord = {
      deviceId,
      jkt,
      label,
      scopes: challenge.scopes,
      publicJwk: submission.publicJwk,
      pairedAt,
      revokedAt: null,
    };

    this.onAudit?.({
      action: 'device_paired',
      deviceId,
      jkt,
      scopes: challenge.scopes,
      timestamp: new Date(pairedAt).toISOString(),
    });

    return { device, accessToken };
  }

  async verifyDeviceRequest(opts: {
    authorization?: string;
    dpopProof?: string;
    method: string;
    url: string;
  }): Promise<DpopVerifyResult> {
    const issuer = await this.ensureIssuer();
    const res = await verifyDpopRequest({
      authorization: opts.authorization,
      dpopProof: opts.dpopProof,
      method: opts.method,
      url: opts.url,
      issuerPublicKey: issuer.publicKey,
      replayCache: this.replayCache,
      nowSec: Math.floor(this.now() / 1000),
    });
    if (!res.ok) return res;

    const row = this.db
      .prepare('SELECT revoked_at FROM paired_devices WHERE jkt = ?')
      .get(res.deviceJkt) as { revoked_at: number | null } | undefined;
    if (!row || row.revoked_at !== null) {
      return { ok: false, code: 'INVALID_TOKEN', error: 'Paired device is unknown or has been revoked' };
    }
    return res;
  }

  revokeDevice(deviceId: string): boolean {
    const now = this.now();
    const info = this.db
      .prepare('UPDATE paired_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL')
      .run(now, deviceId);
    if (info.changes > 0) {
      this.onAudit?.({
        action: 'device_revoked',
        deviceId,
        timestamp: new Date(now).toISOString(),
      });
      return true;
    }
    return false;
  }

  listDevices(): PairedDeviceRecord[] {
    const rows = this.db
      .prepare('SELECT device_id, jkt, label, scopes_json, public_jwk, paired_at, revoked_at FROM paired_devices')
      .all() as Array<{
      device_id: string;
      jkt: string;
      label: string;
      scopes_json: string;
      public_jwk: string;
      paired_at: number;
      revoked_at: number | null;
    }>;
    return rows.map((r) => ({
      deviceId: r.device_id,
      jkt: r.jkt,
      label: r.label,
      scopes: JSON.parse(r.scopes_json) as string[],
      publicJwk: JSON.parse(r.public_jwk) as JWK,
      pairedAt: r.paired_at,
      revokedAt: r.revoked_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
