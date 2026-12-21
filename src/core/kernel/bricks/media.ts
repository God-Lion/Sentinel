/**
 * Lazy LegoBrick for `media:ingest` — bounded streaming media extraction with
 * magic-byte MIME sniffing, SHA-256 content addressing, and `media` step registration.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export interface MediaIngestBrickConfig {
  maxBytes: number;
  chunkChars: number;
  maxChunks: number;
  tempDir?: string;
}

export const mediaIngestBrick: LazyBrickDescriptor<MediaIngestBrickConfig> = {
  id: 'media:ingest',
  version: '1.0.0',
  provides: ['media', 'media:ingest'],
  activation: 'lazy',
  permissions: [{ kind: 'fs', mode: 'write', globs: ['temp-media/**'] }],
  envKeys: ['AGENTP_MEDIA_TEMP_DIR'],
  load: async (): Promise<LegoBrick<MediaIngestBrickConfig>> => {
    const { ingestMediaBuffer, createMediaStepHandler, sniffMimeFromBytes } = await import(
      '../../media/ingest/index.js'
    );
    return {
      id: 'media:ingest',
      version: '1.0.0',
      provides: ['media', 'media:ingest'],
      activation: 'lazy',
      permissions: [{ kind: 'fs', mode: 'write', globs: ['temp-media/**'] }],
      envKeys: ['AGENTP_MEDIA_TEMP_DIR'],
      configSchema: z
        .object({
          maxBytes: z.number().int().positive().default(10 * 1024 * 1024),
          chunkChars: z.number().int().positive().default(4_000),
          maxChunks: z.number().int().positive().default(32),
          tempDir: z.string().optional(),
        })
        .default({ maxBytes: 10 * 1024 * 1024, chunkChars: 4_000, maxChunks: 32 }),
      async mount(ctx) {
        const opts = {
          maxBytes: ctx.config.maxBytes,
          chunkChars: ctx.config.chunkChars,
          maxChunks: ctx.config.maxChunks,
          tempDir: ctx.config.tempDir ?? process.env.AGENTP_MEDIA_TEMP_DIR,
        };
        ctx.registerStepHandler(createMediaStepHandler(opts));
        ctx.registerTool('media_ingest', {
          name: 'media_ingest',
          execute: async ({ data }: { data: string | Buffer }) => ingestMediaBuffer(data, opts),
        });
        const api = {
          ingest: (input: Buffer | Uint8Array | string) => ingestMediaBuffer(input, opts),
          sniffMimeFromBytes,
        };
        return {
          exports: { media: api, 'media:ingest': api },
          health: () => ({ status: 'ok', detail: `maxBytes=${opts.maxBytes}` }),
          dispose: () => {},
        };
      },
    };
  },
};
