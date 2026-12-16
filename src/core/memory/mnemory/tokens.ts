/**
 * Stateless HMAC-signed download tokens for artifact raw access.
 *
 * Tokens are short-lived, scoped to a specific artifact, and verified
 * without any server-side storage.
 *
 * Token format: base64url(json_payload).base64url(hmac_sha256_sig)
 */

import crypto from 'node:crypto';

const EXPIRY_GRACE_SECONDS = 5;

export function deriveSigningKey(
  apiKey = '',
  apiKeys?: Record<string, string>
): Buffer {
  let material = '';
  if (apiKeys && Object.keys(apiKeys).length > 0) {
    material = Object.keys(apiKeys).sort().join('|');
  } else if (apiKey) {
    material = apiKey;
  } else {
    return crypto.randomBytes(32);
  }

  return crypto
    .createHmac('sha256', Buffer.from(material, 'utf-8'))
    .update('mnemory-download-token')
    .digest();
}

export function generateDownloadToken(
  signingKey: Buffer,
  userId: string,
  memoryId: string,
  artifactId: string,
  ttlSeconds = 3600,
  ownerId?: string | null,
  agentId?: string | null
): string {
  const payload = JSON.stringify({
    u: userId,
    m: memoryId,
    a: artifactId,
    o: ownerId || userId,
    g: agentId || null,
    e: Math.floor(Date.now() / 1000) + ttlSeconds,
  });

  const payloadB64 = Buffer.from(payload, 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64)
    .digest();
  const sigB64 = sig.toString('base64url');

  return `${payloadB64}.${sigB64}`;
}

export function validateDownloadTokenClaims(
  signingKey: Buffer,
  token: string,
  memoryId: string,
  artifactId: string
): { u: string; m: string; a: string; o?: string | null; g?: string | null; e: number } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) {
      return null;
    }
    const [payloadB64, sigB64] = parts;

    const expectedSig = crypto
      .createHmac('sha256', signingKey)
      .update(payloadB64)
      .digest();
    const actualSig = Buffer.from(sigB64, 'base64url');

    if (
      expectedSig.length !== actualSig.length ||
      !crypto.timingSafeEqual(expectedSig, actualSig)
    ) {
      return null;
    }

    const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf-8');
    const data = JSON.parse(jsonStr);

    if (data.m !== memoryId || data.a !== artifactId) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    if (now > (data.e || 0) + EXPIRY_GRACE_SECONDS) {
      return null;
    }

    return data;
  } catch {
    return null;
  }
}

export function validateDownloadToken(
  signingKey: Buffer,
  token: string,
  memoryId: string,
  artifactId: string
): string | null {
  const claims = validateDownloadTokenClaims(signingKey, token, memoryId, artifactId);
  return claims ? claims.u : null;
}

