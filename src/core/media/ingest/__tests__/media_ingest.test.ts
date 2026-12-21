import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { ingestMediaBuffer, sniffMimeFromBytes } from '../index.js';
import { composeKernel } from '../../../kernel/bricks/index.js';
import { StepRegistry } from '../../../pipelines/step_registry.js';

describe('media:ingest brick (Phase 4a)', () => {
  it('sniffs MIME types from magic bytes (ignoring extensions)', () => {
    expect(sniffMimeFromBytes(Buffer.from('%PDF-1.7\n(Hello World)'))).toBe('application/pdf');
    expect(sniffMimeFromBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffMimeFromBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffMimeFromBytes(Buffer.from('{"a":1}', 'utf8'))).toBe('application/json');
    expect(sniffMimeFromBytes(Buffer.from('plain text note', 'utf8'))).toBe('text/plain');
  });

  it('enforces maxBytes cap, chunks text, computes deterministic SHA-256, and writes to temp storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-media-test-'));
    try {
      const payload = 'A'.repeat(250);
      const env1 = await ingestMediaBuffer(payload, { chunkChars: 100, maxChunks: 2, tempDir: dir });
      const env2 = await ingestMediaBuffer(payload, { chunkChars: 100, maxChunks: 2, tempDir: dir });

      expect(env1.sourceHash).toBe(env2.sourceHash);
      expect(env1.mime).toBe('text/plain');
      expect(env1.bytes).toBe(250);
      expect(env1.chunks).toHaveLength(2);
      expect(env1.truncated).toBe(true);
      expect(env1.storedPath && existsSync(env1.storedPath)).toBe(true);

      await expect(ingestMediaBuffer('B'.repeat(500), { maxBytes: 100, tempDir: dir })).rejects.toThrow(
        /exceeds maxBytes/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('boots lazily via BRICK_MAP, registers the media step handler & tool, and cleans up on shutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-media-brick-'));
    const stepRegistry = new StepRegistry();
    try {
      const { kernel } = composeKernel(['media:ingest'], {
        strict: true,
        stepRegistry,
        configs: { 'media:ingest': { tempDir: dir } },
      });
      await kernel.boot();
      expect(kernel.isMounted('media:ingest')).toBe(false);
      expect(stepRegistry.has('media')).toBe(false);

      const media = await kernel.getCapability<{ ingest: (d: Buffer) => Promise<any> }>('media:ingest');
      expect(stepRegistry.has('media')).toBe(true);
      expect(kernel.getTool('media_ingest')).toBeDefined();

      const res = await media.ingest(Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> (Quarterly Report)'));
      expect(res.mime).toBe('application/pdf');
      expect(res.extractedText).toContain('Quarterly Report');

      await kernel.shutdown();
      expect(stepRegistry.has('media')).toBe(false);
      expect(kernel.getTool('media_ingest')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
