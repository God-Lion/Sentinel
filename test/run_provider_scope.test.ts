import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { resolveProvider } from '../src/core/config/env.js';
import { godlion } from './support/apps.js';
import { replyFor } from './support/replies.js';

/**
 * The model provider a run is routed to (frontier for an audit, the configured one for routine work) belongs to that run alone:
 * it lives in the run's scope, never in the process environment, so runs that overlap cannot take each other's provider and
 * the operator's own LLM_PROVIDER_OVERRIDE is never overwritten or deleted.
 */

const KEYS = ['LLM_PROVIDER', 'LLM_PROVIDER_OVERRIDE', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY'] as const;
let saved: Record<string, string | undefined>;
let dirs: string[];

const workspace = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-scope-'));
  dirs.push(dir);
  return dir;
};

const ask = (initiativeId: string, title: string, workspaceRoot: string) =>
  ({ initiativeId, title, description: title, requestedBy: 'tester', isHighImpact: false, targetDirectory: 'src', workspaceRoot }) as any;

const AUDIT = 'Security audit of the login flow';
const ROUTINE = 'Fix typo in README';

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  // Routine work runs on DeepSeek; a frontier-routed run goes to Gemini, the provider that has a key
  process.env.LLM_PROVIDER = 'deepseek';
  process.env.GEMINI_API_KEY = 'test-key';
  dirs = [];
  const root = await workspace();
  setWorkspaceRoot(root);
  setRepoPath(root);
});

afterEach(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** A service whose agents record the provider they would be served by, and the env override they could see, then hold until `release`. */
function recordingService(seen: Map<string, { provider: string; envOverride: string | undefined }>, gate?: Promise<void>) {
  return godlion.createInitiativeService({
    runAgent: async (agent: any) => {
      const id = (await import('../src/core/runtime/run_scope.js')).getRunScope()?.initiativeId ?? '?';
      if (!seen.has(id)) seen.set(id, { provider: resolveProvider(agent.name), envOverride: process.env.LLM_PROVIDER_OVERRIDE });
      if (gate) await gate;
      return replyFor(agent.name, `[${agent.name}]`);
    },
  });
}

describe('the provider of a run lives in its scope', () => {
  it('gives each of two overlapping runs its own provider and never touches the environment', async () => {
    const seen = new Map<string, { provider: string; envOverride: string | undefined }>();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const service = recordingService(seen, gate);

    const a = service.submit(ask('run-audit', AUDIT, await workspace()), () => {});
    const b = service.submit(ask('run-routine', ROUTINE, await workspace()), () => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(service.runningCount).toBe(2);
    release();
    await Promise.all([a, b]);

    expect(seen.get('run-audit')?.provider).toBe('gemini');
    expect(seen.get('run-routine')?.provider).toBe('deepseek');
    expect(seen.get('run-audit')?.envOverride).toBeUndefined();
    expect(seen.get('run-routine')?.envOverride).toBeUndefined();
    expect(process.env.LLM_PROVIDER_OVERRIDE).toBeUndefined();
  });

  it('leaves the environment alone when a frontier run fails', async () => {
    const service = godlion.createInitiativeService({
      runAgent: async () => {
        throw new Error('model down');
      },
    });
    await service.submit(ask('run-fails', AUDIT, await workspace()), () => {}).catch(() => undefined);
    expect(process.env.LLM_PROVIDER_OVERRIDE).toBeUndefined();
  });

  it('keeps the operator’s own LLM_PROVIDER_OVERRIDE after a frontier run, and the run still goes to its own provider', async () => {
    process.env.LLM_PROVIDER_OVERRIDE = 'deepseek';
    const seen = new Map<string, { provider: string; envOverride: string | undefined }>();
    await recordingService(seen).submit(ask('run-operator', AUDIT, await workspace()), () => {});

    expect(process.env.LLM_PROVIDER_OVERRIDE).toBe('deepseek');
    expect(seen.get('run-operator')?.provider).toBe('gemini');
  });

  it('honours the operator’s override for a run that is not routed to the frontier', async () => {
    process.env.LLM_PROVIDER_OVERRIDE = 'gemini';
    const seen = new Map<string, { provider: string; envOverride: string | undefined }>();
    await recordingService(seen).submit(ask('run-plain', ROUTINE, await workspace()), () => {});

    expect(seen.get('run-plain')?.provider).toBe('gemini');
    expect(process.env.LLM_PROVIDER_OVERRIDE).toBe('gemini');
  });
});
