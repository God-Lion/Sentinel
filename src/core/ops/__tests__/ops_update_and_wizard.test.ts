import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  applyUpdateWithRollback,
  dryRunUpdate,
  signReleaseManifest,
  UpdateRollbackError,
  verifySignedManifest,
  type ReleaseManifest,
} from '../update.js';
import { buildValidatedProfile, checkLocalOllama, writeValidatedProfile } from '../wizard.js';
import { composeKernel } from '../../kernel/bricks/index.js';

describe('ops:update + ui:wizard (Phase 4d)', () => {
  it('verifies Ed25519 signed release manifests, rejects tampering, and rolls back on failed health check', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const artifactBytes = Buffer.from('release-tarball-payload-v1.1.0', 'utf8');
    const manifest: ReleaseManifest = {
      version: '1.1.0',
      tag: 'v1.1.0',
      sha256: createHash('sha256').update(artifactBytes).digest('hex'),
      releasedAt: '2026-12-20T00:00:00Z',
      files: ['src/core/kernel/registry.ts'],
    };
    const sig = signReleaseManifest(manifest, privateKey);

    expect(verifySignedManifest(manifest, sig, publicKey, artifactBytes).ok).toBe(true);
    expect(verifySignedManifest(manifest, sig, publicKey, Buffer.from('tampered')).ok).toBe(false);

    // Tampered artifact or invalid signature must fail closed BEFORE backup or apply runs
    const backupSpy = vi.fn(async () => '/tmp/should-not-run');
    const applySpy = vi.fn(async () => {});
    const healthSpy = vi.fn(async () => true);
    const noopRollback = vi.fn(async () => {});
    await expect(
      applyUpdateWithRollback({
        currentVersion: '1.0.0',
        manifest,
        signatureBase64: sig,
        publicKey,
        artifactBytes: Buffer.from('tampered'),
        createBackup: backupSpy,
        apply: applySpy,
        healthCheck: healthSpy,
        rollback: noopRollback,
      })
    ).rejects.toThrow(/Update refused \(fail-closed\)/);
    expect(backupSpy).not.toHaveBeenCalled();
    expect(applySpy).not.toHaveBeenCalled();
    expect(healthSpy).not.toHaveBeenCalled();
    expect(noopRollback).not.toHaveBeenCalled();

    const diff = dryRunUpdate('1.0.0', manifest);
    expect(diff.upgradeAvailable).toBe(true);
    expect(diff.changedFiles).toEqual(['src/core/kernel/registry.ts']);

    const rollbackSpy = vi.fn(async () => {});
    await expect(
      applyUpdateWithRollback({
        currentVersion: '1.0.0',
        manifest,
        signatureBase64: sig,
        publicKey,
        artifactBytes,
        createBackup: async () => '/tmp/backup-123',
        apply: async () => {},
        healthCheck: async () => false,
        rollback: rollbackSpy,
      })
    ).rejects.toThrow(UpdateRollbackError);

    expect(rollbackSpy).toHaveBeenCalledWith('/tmp/backup-123');
  });

  it('builds and writes a validated agentp.profile.json and checks local Ollama models via ui:wizard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-wizard-'));
    try {
      const { profile, registeredCount } = buildValidatedProfile({
        activeKit: 'lean-colab',
        extraBricks: ['media:ingest'],
      });
      expect(profile.activeKit).toBe('lean-colab');
      expect(registeredCount).toBeGreaterThanOrEqual(18);

      const outPath = join(dir, 'agentp.profile.json');
      writeValidatedProfile(outPath, profile);
      const saved = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(saved.activeKit).toBe('lean-colab');

      const mockFetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ models: [{ name: 'gemma4:12b' }, { name: 'qwen3:8b' }] }), { status: 200 })
      );
      const ollama = await checkLocalOllama({
        baseUrl: 'http://127.0.0.1:11434',
        requiredModels: ['gemma4:12b', 'qwen3:8b'],
        fetch: mockFetch as unknown as typeof fetch,
      });
      expect(ollama.reachable).toBe(true);
      expect(ollama.missingModels).toEqual([]);

      // Verify lazy boot through BRICK_MAP
      const { kernel } = composeKernel(['ops:update', 'ui:wizard'], {
        strict: true,
        upstreamFetch: mockFetch as unknown as typeof fetch,
      });
      await kernel.boot();
      expect(kernel.isMounted('ops:update')).toBe(false);
      expect(kernel.isMounted('ui:wizard')).toBe(false);

      const wizard = await kernel.getCapability<{ checkLocalOllama: () => Promise<any> }>('ui:wizard');
      const liveCheck = await wizard.checkLocalOllama();
      expect(liveCheck.reachable).toBe(true);
      await kernel.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
