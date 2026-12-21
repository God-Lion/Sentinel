import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  ALL_BRICKS,
  BRICK_MAP,
  composeKernel,
  computeBootPlan,
  DEFAULT_LEGO_KITS,
  loadAgentpProfile,
  type LegoKitName,
} from '../index.js';

const PROFILE_PATH = resolve(process.cwd(), 'agentp.profile.json');
const KIT_NAMES: LegoKitName[] = ['lean-colab', 'local-powerstation', 'distributed'];

describe('Brick Parity & Fail-Closed Boot (Phase 1)', () => {
  it('registers every brick ID declared in DEFAULT_LEGO_KITS inside BRICK_MAP', () => {
    const missing: string[] = [];
    for (const [kit, bricks] of Object.entries(DEFAULT_LEGO_KITS)) {
      for (const id of bricks) {
        if (!BRICK_MAP.has(id)) {
          missing.push(`${kit}:${id}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('registers every brick ID declared in agentp.profile.json inside BRICK_MAP', () => {
    const profileRaw = JSON.parse(readFileSync(PROFILE_PATH, 'utf8')) as {
      kits: Record<string, { bricks: string[] }>;
    };
    const missing: string[] = [];
    for (const [kit, spec] of Object.entries(profileRaw.kits)) {
      for (const id of spec.bricks) {
        if (!BRICK_MAP.has(id)) {
          missing.push(`${kit}:${id}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('has valid dependency edges across BRICK_MAP and produces a cycle-free DAG', () => {
    for (const brick of ALL_BRICKS) {
      for (const dep of brick.requires ?? []) {
        expect(BRICK_MAP.has(dep), `Brick "${brick.id}" requires missing brick "${dep}"`).toBe(true);
      }
      for (const opt of brick.optionalRequires ?? []) {
        expect(BRICK_MAP.has(opt), `Brick "${brick.id}" optionally requires missing brick "${opt}"`).toBe(true);
      }
    }

    const plan = computeBootPlan(
      ALL_BRICKS.map((b) => ({
        id: b.id,
        requires: b.requires,
        optionalRequires: b.optionalRequires,
      }))
    );
    expect(plan.order.length).toBe(ALL_BRICKS.length);
  });

  it.each(KIT_NAMES)('boots profile "%s" in strict mode with zero skipped entries', async (kitName) => {
    const profile = loadAgentpProfile(PROFILE_PATH, { AGENTP_KIT: kitName });
    const { kernel, registered, skipped } = composeKernel(profile.bricks, { strict: true });

    expect(skipped).toEqual([]);
    expect(registered.length).toBe(new Set(profile.bricks).size);

    const boot = await kernel.boot();
    expect(boot.waves.length).toBeGreaterThan(0);
    await kernel.shutdown();
  });

  it('fails closed in strict mode when an unknown brick ID is requested', () => {
    expect(() =>
      composeKernel(['core:runtime', 'nonexistent:brick'], { strict: true })
    ).toThrow(/Strict kernel composition failed: unknown brick ID\(s\): nonexistent:brick/);
  });

  it('activates lazy lean-colab bricks without loading cloud/frontier transports when LLM_PROVIDER=local', async () => {
    const prevProvider = process.env.LLM_PROVIDER;
    const prevFrontier = process.env.FRONTIER_MODELS_ENABLED;
    process.env.LLM_PROVIDER = 'local';
    process.env.FRONTIER_MODELS_ENABLED = 'false';

    try {
      const profile = loadAgentpProfile(PROFILE_PATH, { AGENTP_KIT: 'lean-colab' });
      const { kernel, skipped } = composeKernel(profile.bricks, { strict: true });
      expect(skipped).toEqual([]);
      await kernel.boot();

      const llm = await kernel.getCapability<{ provider: string; frontierEnabled: boolean }>('llm:transport');
      expect(llm.provider).toBe('local');
      expect(llm.frontierEnabled).toBe(false);

      const guard = await kernel.getCapability<Record<string, unknown>>('sec:guard');
      expect(guard.assertBrickPermission).toBeTypeOf('function');

      await kernel.shutdown();
    } finally {
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevFrontier === undefined) delete process.env.FRONTIER_MODELS_ENABLED;
      else process.env.FRONTIER_MODELS_ENABLED = prevFrontier;
    }
  });
});
