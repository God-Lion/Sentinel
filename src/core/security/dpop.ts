/**
 * Ed25519 Device-Bound Identity & RFC 9449 DPoP (Demonstrating Proof-of-Possession).
 *
 * Replaces static bearer API tokens with Ed25519 device keypairs and short-lived
 * DPoP-bound JWTs (`cnf.jkt`). Every RPC/HTTP call must present a fresh DPoP proof
 * signed by the device's private key, bound to HTTP method, URL, access token hash (`ath`),
 * and single-use `jti` replay protection — making stolen tokens useless.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
  SignJWT,
  type CryptoKey,
  type JWK,
} from 'jose';
import type { KeyObject } from 'node:crypto';

export type DpopKey = CryptoKey | KeyObject;

export interface DeviceKeyPair {
  deviceId: string;
  jkt: string;
  publicJwk: JWK;
  privateKey: DpopKey;
  publicKey: DpopKey;
}

export interface DpopProofParams {
  htm: string;
  htu: string;
  accessToken?: string;
  nonce?: string;
  jti?: string;
  nowSec?: number;
}

export interface DeviceAccessTokenClaims {
  sub: string;
  deviceJkt: string;
  scopes: string[];
  ttlSec?: number;
  issuer?: string;
  audience?: string;
}

export interface DpopVerifyOptions {
  authorization?: string;
  dpopProof?: string;
  method: string;
  url: string;
  issuerPublicKey: DpopKey;
  issuer?: string;
  audience?: string;
  replayCache?: DpopReplayCache;
  maxSkewSec?: number;
  nowSec?: number;
}

export type DpopVerifyResult =
  | {
      ok: true;
      sub: string;
      deviceJkt: string;
      scopes: string[];
      jti: string;
    }
  | {
      ok: false;
      code:
        | 'MISSING_TOKEN'
        | 'MISSING_DPOP'
        | 'INVALID_DPOP'
        | 'INVALID_TOKEN'
        | 'HTM_MISMATCH'
        | 'HTU_MISMATCH'
        | 'ATH_MISMATCH'
        | 'JKT_MISMATCH'
        | 'REPLAY_DETECTED'
        | 'STALE_PROOF';
      error: string;
    };

/** Bounded single-use `jti` replay cache with TTL eviction. */
export class DpopReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  consume(jti: string, nowSec: number, ttlSec = 300): boolean {
    const existing = this.seen.get(jti);
    if (existing !== undefined && existing > nowSec) return false;
    if (this.seen.size >= this.maxEntries) {
      for (const [k, exp] of this.seen) {
        if (exp <= nowSec) this.seen.delete(k);
        if (this.seen.size < this.maxEntries) break;
      }
      if (this.seen.size >= this.maxEntries) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    this.seen.set(jti, nowSec + ttlSec);
    return true;
  }
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

function normalizeHtu(rawUrl: string): string {
  const u = new URL(rawUrl);
  u.search = '';
  u.hash = '';
  return u.toString();
}

/** Generates a new Ed25519 device keypair and derives its RFC 7638 JWK thumbprint (`jkt`). */
export async function generateDeviceKeyPair(): Promise<DeviceKeyPair> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const publicJwk = await exportJWK(publicKey);
  const jkt = await calculateJwkThumbprint(publicJwk, 'sha256');
  return {
    deviceId: `dev_${jkt.slice(0, 16)}`,
    jkt,
    publicJwk,
    privateKey,
    publicKey,
  };
}

/** Signs an RFC 9449 DPoP proof JWT bound to HTTP method, URL, and optional access token hash. */
export async function signDpopProof(
  device: Pick<DeviceKeyPair, 'privateKey' | 'publicJwk'>,
  params: DpopProofParams
): Promise<string> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    jti: params.jti ?? randomBytes(16).toString('hex'),
    htm: params.htm.toUpperCase(),
    htu: normalizeHtu(params.htu),
    iat: nowSec,
  };
  if (params.accessToken) payload.ath = sha256Base64Url(params.accessToken);
  if (params.nonce) payload.nonce = params.nonce;

  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk: device.publicJwk })
    .sign(device.privateKey);
}

/** Issues a short-lived DPoP-bound access JWT (`cnf.jkt`) signed by the server/issuer Ed25519 key. */
export async function issueDeviceAccessToken(
  issuerPrivateKey: DpopKey,
  claims: DeviceAccessTokenClaims
): Promise<string> {
  const ttlSec = Math.min(Math.max(10, claims.ttlSec ?? 300), 900);
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({
    scopes: [...claims.scopes].sort(),
    cnf: { jkt: claims.deviceJkt },
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
    .setSubject(claims.sub)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSec)
    .setJti(randomBytes(12).toString('hex'));

  if (claims.issuer) jwt.setIssuer(claims.issuer);
  if (claims.audience) jwt.setAudience(claims.audience);
  return jwt.sign(issuerPrivateKey);
}

async function verifyDpopProofOnly(
  dpopProof: string,
  accessToken: string,
  opts: Pick<DpopVerifyOptions, 'method' | 'url' | 'replayCache' | 'maxSkewSec' | 'nowSec'>
): Promise<{ ok: true; proofJkt: string; jti: string } | Exclude<DpopVerifyResult, { ok: true }>> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = opts.maxSkewSec ?? 60;

  let proofJkt: string;
  let proofPayload: Record<string, unknown>;
  try {
    const header = JSON.parse(Buffer.from(dpopProof.split('.')[0], 'base64url').toString('utf8')) as {
      typ?: string;
      alg?: string;
      jwk?: JWK;
    };
    if (header.typ !== 'dpop+jwt' || header.alg !== 'EdDSA' || !header.jwk || header.jwk.kty !== 'OKP') {
      return { ok: false, code: 'INVALID_DPOP', error: 'DPoP proof must use EdDSA Ed25519 with typ=dpop+jwt' };
    }
    const pubKey = await importJWK(header.jwk, 'EdDSA');
    const verified = await jwtVerify(dpopProof, pubKey, { algorithms: ['EdDSA'], typ: 'dpop+jwt' });
    proofPayload = verified.payload as Record<string, unknown>;
    proofJkt = await calculateJwkThumbprint(header.jwk, 'sha256');
  } catch (err: any) {
    return { ok: false, code: 'INVALID_DPOP', error: `Invalid DPoP proof: ${err?.message ?? err}` };
  }

  if (String(proofPayload.htm ?? '').toUpperCase() !== opts.method.toUpperCase()) {
    return { ok: false, code: 'HTM_MISMATCH', error: 'DPoP htm does not match HTTP method' };
  }
  if (String(proofPayload.htu ?? '') !== normalizeHtu(opts.url)) {
    return { ok: false, code: 'HTU_MISMATCH', error: 'DPoP htu does not match target URL' };
  }
  const iat = Number(proofPayload.iat ?? 0);
  if (!Number.isFinite(iat) || Math.abs(nowSec - iat) > maxSkewSec) {
    return { ok: false, code: 'STALE_PROOF', error: 'DPoP proof iat is outside allowed clock skew' };
  }
  if (proofPayload.ath !== sha256Base64Url(accessToken)) {
    return { ok: false, code: 'ATH_MISMATCH', error: 'DPoP ath does not match access token hash' };
  }
  const jti = String(proofPayload.jti ?? '');
  if (!jti || (opts.replayCache && !opts.replayCache.consume(jti, nowSec, maxSkewSec * 2))) {
    return { ok: false, code: 'REPLAY_DETECTED', error: 'DPoP proof jti missing or already replayed' };
  }
  return { ok: true, proofJkt, jti };
}

/**
 * Verifies a DPoP-bound request end-to-end:
 * 1. Parses `Authorization: DPoP <token>` and `DPoP: <proof>`.
 * 2. Verifies the DPoP proof signature, `htm`, `htu`, `iat`, `ath`, and `jti` replay cache.
 * 3. Verifies the access token signature and confirms `cnf.jkt === proofJkt`.
 */
export async function verifyDpopRequest(opts: DpopVerifyOptions): Promise<DpopVerifyResult> {
  const auth = opts.authorization?.trim() ?? '';
  if (!auth.startsWith('DPoP ')) {
    return { ok: false, code: 'MISSING_TOKEN', error: 'Missing Authorization: DPoP <token> header' };
  }
  const accessToken = auth.slice(5).trim();
  if (!accessToken) {
    return { ok: false, code: 'MISSING_TOKEN', error: 'Empty DPoP access token' };
  }
  const dpopProof = opts.dpopProof?.trim();
  if (!dpopProof) {
    return { ok: false, code: 'MISSING_DPOP', error: 'Missing DPoP proof header' };
  }

  const proofCheck = await verifyDpopProofOnly(dpopProof, accessToken, opts);
  if (!proofCheck.ok) return proofCheck;

  try {
    const { payload } = await jwtVerify(accessToken, opts.issuerPublicKey, {
      algorithms: ['EdDSA'],
      typ: 'at+jwt',
      ...(opts.issuer ? { issuer: opts.issuer } : {}),
      ...(opts.audience ? { audience: opts.audience } : {}),
    });
    const cnfJkt = (payload.cnf as { jkt?: string } | undefined)?.jkt;
    if (!cnfJkt || cnfJkt !== proofCheck.proofJkt) {
      return { ok: false, code: 'JKT_MISMATCH', error: 'Access token cnf.jkt does not match DPoP key thumbprint' };
    }
    return {
      ok: true,
      sub: String(payload.sub ?? ''),
      deviceJkt: proofCheck.proofJkt,
      scopes: Array.isArray(payload.scopes) ? payload.scopes.map(String) : [],
      jti: proofCheck.jti,
    };
  } catch (err: any) {
    return { ok: false, code: 'INVALID_TOKEN', error: `Invalid DPoP access token: ${err?.message ?? err}` };
  }
}
