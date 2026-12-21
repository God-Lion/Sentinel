import { describe, it, expect } from 'vitest';
import { generateDeviceKeyPair, signDpopProof } from '../dpop.js';
import { DevicePairingService, signPairingChallenge, type PairingAuditEvent } from '../pairing.js';
import { composeKernel } from '../../kernel/bricks/index.js';

describe('sec:pairing Ed25519 Device Handshake (Phase 4c)', () => {
  it('completes Ed25519 challenge-response pairing, verifies DPoP calls, and revokes instantly', async () => {
    const audits: PairingAuditEvent[] = [];
    const pairing = new DevicePairingService({ onAudit: (e) => audits.push(e) });

    try {
      const challenge = pairing.createChallenge({ ttlSec: 90, scopes: ['rpc:read', 'board:view'] });
      expect(challenge.joinCode).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);

      const clientDevice = await generateDeviceKeyPair();
      const signedChallengeJwt = await signPairingChallenge(clientDevice, {
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        deviceLabel: 'pixel-9-pro',
      });

      const { device, accessToken } = await pairing.completePairing({
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        publicJwk: clientDevice.publicJwk,
        signedChallengeJwt,
        deviceLabel: 'pixel-9-pro',
      });

      expect(device.jkt).toBe(clientDevice.jkt);
      expect(device.scopes).toEqual(['board:view', 'rpc:read']);

      // Replaying the same single-use challenge must fail
      await expect(
        pairing.completePairing({
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          publicJwk: clientDevice.publicJwk,
          signedChallengeJwt,
        })
      ).rejects.toThrow(/not found or already used/);

      // Verified DPoP call succeeds while paired
      const url = 'https://host.local/api/board';
      const proof1 = await signDpopProof(clientDevice, { htm: 'GET', htu: url, accessToken });
      const ok = await pairing.verifyDeviceRequest({
        authorization: `DPoP ${accessToken}`,
        dpopProof: proof1,
        method: 'GET',
        url,
      });
      expect(ok.ok).toBe(true);

      // Instant revocation blocks subsequent DPoP calls
      expect(pairing.revokeDevice(device.deviceId)).toBe(true);
      const proof2 = await signDpopProof(clientDevice, { htm: 'GET', htu: url, accessToken });
      const revoked = await pairing.verifyDeviceRequest({
        authorization: `DPoP ${accessToken}`,
        dpopProof: proof2,
        method: 'GET',
        url,
      });
      expect(revoked.ok).toBe(false);

      expect(audits.map((a) => a.action)).toEqual(['challenge_created', 'device_paired', 'device_revoked']);
    } finally {
      pairing.close();
    }
  });

  it('lazily mounts sec:pairing via BRICK_MAP and auto-mounts its sec:identity dependency', async () => {
    const { kernel } = composeKernel(['sec:identity', 'sec:pairing'], { strict: true });
    await kernel.boot();
    expect(kernel.isMounted('sec:pairing')).toBe(false);

    const svc = await kernel.getCapability<DevicePairingService>('sec:pairing');
    expect(kernel.isMounted('sec:identity')).toBe(true);
    expect(svc.listDevices()).toEqual([]);

    await kernel.shutdown();
  });
});
