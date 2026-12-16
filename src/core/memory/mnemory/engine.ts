/**
 * In-process Mnemory engine bridge.
 *
 * Gives the rest of the project one lazily-built `MemoryService`, running fully in-process: with no `QDRANT_HOST` the
 * vectors live in a SQLite file, and with no embeddings key text is embedded locally. Setting `QDRANT_HOST` and/or
 * `LLM_API_KEY` / `OPENAI_API_KEY` upgrades either part. `MNEMORY_ENGINE=off` turns the engine off (`getMnemoryEngine()`
 * then resolves to `null`). Loaded dynamically so nothing heavy is imported until memory is used.
 */
import type { MemoryService } from './memory.js';

/** The single user the project's memories are filed under. */
export const MNEMORY_ENGINE_USER = 'corporate-matrix';

let enginePromise: Promise<MemoryService | null> | undefined;
let ready: MemoryService | null = null;

export function isMnemoryEngineConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(off|0|false|no)$/i.test(env.MNEMORY_ENGINE?.trim() ?? '')) return false;
  return true;
}

export function getMnemoryEngine(): Promise<MemoryService | null> {
  if (!enginePromise) {
    enginePromise = (async () => {
      if (!isMnemoryEngineConfigured()) return null;
      try {
        const [{ MemoryService }, { loadConfig }] = await Promise.all([import('./memory.js'), import('./config.js')]);
        const config = loadConfig();
        const service = new MemoryService(config);
        await service.initialize();
        ready = service;
        return service;
      } catch (err) {
        console.warn(`[Mnemory] engine unavailable, using the local store: ${(err as Error)?.message ?? err}`);
        return null;
      }
    })();
  }
  return enginePromise;
}

/**
 * The engine if it is already built, else `null` (and it starts building). For callers on a latency budget that must not
 * wait for the first-use cost (loading the vector, embedding and S3 modules): they use the local store until it is ready.
 */
export function peekMnemoryEngine(): MemoryService | null {
  if (!enginePromise) void getMnemoryEngine();
  return ready;
}

/** Forgets the built engine (tests, or after the environment changed). */
export function resetMnemoryEngine(): void {
  enginePromise = undefined;
  ready = null;
}

