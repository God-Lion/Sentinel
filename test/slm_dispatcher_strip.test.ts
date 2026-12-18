import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SlmScheduler } from '../src/core/models/slm_lanes.js';
import { applySlmModelEvent, appendSlmDispatch, type SlmModelTelemetry } from '../src/ui/hooks/useSlmTelemetry.js';

const readUi = (rel: string) => readFileSync(join(process.cwd(), 'src', 'ui', rel), 'utf8');

describe('SlmScheduler normalized dual-model telemetry & throttled WS events', () => {
  it('exposes primary/secondary model states, inflight counts, degradation errors, and throttled dispatch events', async () => {
    let now = 10_000;
    const scheduler = new SlmScheduler({
      enabled: true,
      slots: { primary: 1, secondary: 2 },
      now: () => now,
    });

    const events: Array<{ kind: string; [k: string]: unknown }> = [];
    const unsub = scheduler.subscribeTelemetry((ev) => events.push(ev as any));

    const env = {
      PRIMARY_SLM_MODEL: 'gemma4:12b',
      PRIMARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
      SECONDARY_SLM_MODEL: 'qwen3:8b',
      SECONDARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
    } as NodeJS.ProcessEnv;

    expect(scheduler.modelTelemetry(env).models.primary).toMatchObject({
      id: 'primary',
      model: 'gemma4:12b',
      state: 'idle',
      inflight: 0,
    });

    const adm = await scheduler.acquire('primary', 'agent');
    expect(adm.ok).toBe(true);
    if (!adm.ok) return;

    expect(scheduler.modelTelemetry(env).models.primary).toMatchObject({
      state: 'running',
      inflight: 1,
      activeLanes: ['agent'],
    });
    expect(events.some((e) => e.kind === 'slm.dispatch' && e.target === 'primary' && e.lane === 'agent')).toBe(true);

    now += 420;
    adm.lease.release();
    expect(scheduler.modelTelemetry(env).models.primary).toMatchObject({
      state: 'idle',
      inflight: 0,
      lastLatencyMs: 420,
    });

    // Degraded state + fallback recording
    now += 500;
    scheduler.recordEngineOutcome('primary', { errorCode: 'ctx-400' });
    scheduler.recordEngineOutcome('secondary', { fallbackFrom: 'primary', lane: 'decision', latencyMs: 310 });
    const snap = scheduler.modelTelemetry(env);
    expect(snap.models.primary.state).toBe('degraded');
    expect(snap.models.primary.lastError).toBe('ctx-400');
    expect(snap.recentDispatches.some((d) => d.target === 'secondary' && d.fallbackFrom === 'primary')).toBe(true);

    unsub();
  });

  it('separates unreachable (stopped) from reachable/VRAM-warm (idle) via setEngineHealth', () => {
    let now = 20_000;
    const scheduler = new SlmScheduler({ enabled: true, slots: { primary: 1, secondary: 2 }, now: () => now });
    const env = {
      PRIMARY_SLM_MODEL: 'gemma4:12b',
      SECONDARY_SLM_MODEL: 'qwen3:8b',
    } as NodeJS.ProcessEnv;

    scheduler.setEngineHealth('secondary', { reachable: false, loadedInVram: false, checkedAt: now });
    expect(scheduler.modelTelemetry(env).models.secondary).toMatchObject({
      state: 'stopped',
      reachable: false,
      loadedInVram: false,
    });

    now += 1000;
    scheduler.setEngineHealth('secondary', { reachable: true, loadedInVram: true, checkedAt: now });
    expect(scheduler.modelTelemetry(env).models.secondary).toMatchObject({
      state: 'idle',
      reachable: true,
      loadedInVram: true,
    });
  });
});

describe('useSlmTelemetry pure monotonic guards & stop grace', () => {
  const base: SlmModelTelemetry = {
    id: 'primary',
    model: 'gemma4:12b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    state: 'running',
    inflight: 1,
    slots: 1,
    queueDepth: 0,
    activeLanes: ['agent'],
    seq: 5,
    updatedAt: 10_000,
  };

  it('drops stale out-of-order WS frames', () => {
    const next = applySlmModelEvent(base, {
      modelId: 'primary',
      state: 'idle',
      inflight: 0,
      seq: 4,
      updatedAt: 9_500,
    }, 10_500);
    expect(next).toBe(base);
  });

  it('applies a stop-grace window before flipping an active model to stopped', () => {
    // Within 2.5s stop grace: keeps current live state instead of thrashing to stopped
    const withinGrace = applySlmModelEvent(base, {
      modelId: 'primary',
      state: 'stopped',
      inflight: 0,
      updatedAt: 11_000,
    }, 11_000);
    expect(withinGrace.state).toBe('running');

    // After 2.5s stop grace: transitions cleanly to stopped
    const afterGrace = applySlmModelEvent(base, {
      modelId: 'primary',
      state: 'stopped',
      inflight: 0,
      updatedAt: 13_000,
    }, 13_000);
    expect(afterGrace.state).toBe('stopped');
  });

  it('deduplicates and caps recent dispatch records', () => {
    const first = appendSlmDispatch([], { id: 'd1', lane: 'agent', target: 'primary', ts: 1 });
    const dup = appendSlmDispatch(first, { id: 'd1', lane: 'agent', target: 'primary', ts: 1 });
    expect(dup).toHaveLength(1);
  });
});

describe('ModelDispatcherStrip UI & eye-comfort contracts', () => {
  it('renders dual P/S capsules, calm breathing motion, micro-router, popover, and stays out of top navbar', () => {
    const strip = readUi('components/ModelDispatcherStrip.tsx');
    const board = readUi('screens/BoardScreen.tsx');
    const mc = readUi('screens/MissionControlScreen.tsx');
    const app = readUi('App.tsx');

    expect(strip).toContain("data-testid='model-dispatcher-strip'");
    expect(strip).toContain("data-testid='slm-micro-router'");
    expect(strip).toContain('slmBreathe 2.4s ease-in-out infinite');
    expect(strip).toContain('@media (prefers-reduced-motion: reduce)');
    expect(strip).toContain("data-testid='slm-ws-reconnecting'");
    expect(strip).toContain("data-slm-vram=");
    expect(strip).toContain('Ready · Warm');
    expect(strip).toContain('<Popover');

    expect(board).toContain('<ModelDispatcherStrip');
    expect(mc).toContain('<ModelDispatcherStrip');
    expect(app).not.toContain('ModelDispatcherStrip');
  });
});
