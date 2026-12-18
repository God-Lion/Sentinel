import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  clampSnapshotBudget,
  evaluateVramPressure,
  getVramSnapshot,
  isChannelIdle,
  isVoicePinned,
  pinVoiceSession,
  pinnedVoiceEngine,
  recordVramSample,
  refreshVramSample,
  registerActivitySource,
  resetVramPolicy,
  setVramProbe,
  shouldDeferBackgroundWork,
  unpinVoiceSession,
} from '../src/core/models/vram_policy.js';
import { SlmScheduler } from '../src/core/models/slm_lanes.js';
import { localTargetForRole } from '../src/core/models/router.js';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { dispatchPrompt, resetSlmDispatcherForTesting } from '../src/core/channels/slm_dispatcher.js';
import { snapshotBudget } from '../src/core/channels/system_snapshot.js';
import { isTranscriptNoise } from '../src/core/voice/speech.js';
import { ChannelGateway, WebAdapter, type IntentClassifier } from '../src/core/channels/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { FakeLauncher } from './support/fake_launcher.js';

const GB = 1024 * 1024 * 1024;

describe('VRAM-aware SLM scheduler & warm-slot pinning', () => {
  beforeEach(() => {
    resetVramPolicy();
  });

  afterEach(() => {
    resetVramPolicy();
    vi.unstubAllEnvs();
  });

  it('evaluates VRAM pressure from loaded models, GPU budget, offload ratio, and voice pin', () => {
    const twoModels = [
      { name: 'gemma4:12b', sizeBytes: 10 * GB, sizeVramBytes: 10 * GB },
      { name: 'qwen3:8b', sizeBytes: 6 * GB, sizeVramBytes: 6 * GB },
    ];
    // 16 GiB / 22 GiB (~74%) -> elevated
    expect(evaluateVramPressure(twoModels, { budgetMb: 22_000 }).pressure).toBe('elevated');
    // 16 GiB / 18 GiB (~91%) -> high
    expect(evaluateVramPressure(twoModels, { budgetMb: 18_000 }).pressure).toBe('high');
    // Partial CPU offload with 2 models and no explicit budget -> high
    const offloaded = [
      { name: 'gemma4:12b', sizeBytes: 10 * GB, sizeVramBytes: 7 * GB },
      { name: 'qwen3:8b', sizeBytes: 6 * GB, sizeVramBytes: 6 * GB },
    ];
    expect(evaluateVramPressure(offloaded).pressure).toBe('high');
    // Single resident model well inside budget -> normal
    expect(evaluateVramPressure([twoModels[1]], { budgetMb: 22_000 }).pressure).toBe('normal');
  });

  it('pins the conversational engine during live voice, preempts background work, and sheds new background calls', async () => {
    const scheduler = new SlmScheduler({ slots: { primary: 1, secondary: 2 }, reserve: { primary: 0, secondary: 1 } });

    // Start a background call on primary before voice connects
    const bgBefore = await scheduler.acquire('primary', 'background');
    expect(bgBefore.ok).toBe(true);
    if (!bgBefore.ok) return;

    pinVoiceSession(1, 'primary');
    expect(isVoicePinned()).toBe(true);
    expect(pinnedVoiceEngine()).toBe('primary');
    expect(shouldDeferBackgroundWork().defer).toBe(true);

    // Preempting background immediately aborts the in-flight background lease
    expect(scheduler.preemptBackgroundOn('primary')).toBe(true);
    expect(bgBefore.lease.signal.aborted).toBe(true);
    bgBefore.lease.release();

    // New background work is immediately shed while voice is pinned
    const bgDuring = await scheduler.acquire('primary', 'background');
    expect(bgDuring).toEqual({ ok: false, reason: 'shed' });

    // Decision lane (voice/chat) still acquires freely
    const dec = await scheduler.acquire('primary', 'decision');
    expect(dec.ok).toBe(true);
    if (dec.ok) dec.lease.release();

    // Releasing the pin re-enables background scheduling
    unpinVoiceSession(1);
    expect(isVoicePinned()).toBe(false);
    expect(shouldDeferBackgroundWork().defer).toBe(false);
    const bgAfter = await scheduler.acquire('primary', 'background');
    expect(bgAfter.ok).toBe(true);
    if (bgAfter.ok) bgAfter.lease.release();
  });

  it('clamps local snapshot budgets under VRAM pressure without clamping frontier or normal mode', async () => {
    vi.stubEnv('PIPELINE_VRAM_BUDGET_MB', '20000');
    expect(snapshotBudget('primary')).toBe(12_000);
    expect(snapshotBudget('frontier')).toBe(40_000);

    // Elevated pressure (~77% of 20,000 MiB)
    recordVramSample([
      { name: 'gemma4:12b', sizeBytes: 10 * GB, sizeVramBytes: 10 * GB },
      { name: 'qwen3:8b', sizeBytes: 5 * GB, sizeVramBytes: 5 * GB },
    ]);
    expect(getVramSnapshot().pressure).toBe('elevated');
    expect(snapshotBudget('primary')).toBe(7_800);
    expect(snapshotBudget('frontier')).toBe(40_000);

    // High pressure (~92% of 20,000 MiB)
    setVramProbe(async () => [
      { name: 'gemma4:12b', sizeBytes: 12 * GB, sizeVramBytes: 12 * GB },
      { name: 'qwen3:8b', sizeBytes: 6 * GB, sizeVramBytes: 6 * GB },
    ]);
    const refreshed = await refreshVramSample(Date.now() + 10_000);
    expect(refreshed.pressure).toBe('high');
    expect(snapshotBudget('primary')).toBe(5_400);
    expect(snapshotBudget('voice')).toBe(800);
    expect(clampSnapshotBudget(12_000, 'primary', { PIPELINE_VRAM_POLICY: '0' })).toBe(12_000);
  });

  it('tracks channel idleness with voice-disconnect cooldown and relaxes secondary reserve only when idle + normal VRAM', async () => {
    let now = 1_000_000;
    const watcher = new ActivityWatcher(() => now);
    vi.stubEnv('SLM_IDLE_QUIET_MS', '30000');

    // Conservative default before any activity source is registered
    expect(isChannelIdle()).toBe(false);

    registerActivitySource(watcher);
    // Freshly started watcher with 0 ms elapsed is not yet idle
    expect(isChannelIdle()).toBe(false);

    // Advance past quiet window -> idle
    now += 35_000;
    expect(isChannelIdle()).toBe(true);

    // Voice connect pins session and touches activity -> not idle
    pinVoiceSession(1, 'secondary');
    watcher.touch('voice');
    now += 40_000;
    expect(isChannelIdle()).toBe(false);

    // Voice disconnect unpins and touches activity -> cooldown begins
    unpinVoiceSession(1);
    watcher.touch('voice');
    now += 15_000;
    expect(isChannelIdle()).toBe(false);

    const scheduler = new SlmScheduler({ slots: { primary: 1, secondary: 2 }, reserve: { primary: 0, secondary: 1 } });

    // During cooldown, secondary reserve stays strictly protected
    const bg1 = await scheduler.acquire('secondary', 'background');
    expect(bg1.ok).toBe(true);
    const bg2Active = await scheduler.acquire('secondary', 'background', { maxWaitMs: 15 });
    expect(bg2Active).toEqual({ ok: false, reason: 'timeout' });
    if (bg1.ok) bg1.lease.release();

    // After cooldown elapses with normal VRAM, reserve relaxes for background work
    now += 20_000;
    expect(isChannelIdle()).toBe(true);
    const idleBg1 = await scheduler.acquire('secondary', 'background');
    const idleBg2 = await scheduler.acquire('secondary', 'background', { maxWaitMs: 15 });
    expect(idleBg1.ok).toBe(true);
    expect(idleBg2.ok).toBe(true);
    if (idleBg1.ok) idleBg1.lease.release();
    if (idleBg2.ok) idleBg2.lease.release();

    // Under elevated VRAM pressure, secondary reserve stays enforced even when idle
    vi.stubEnv('PIPELINE_VRAM_BUDGET_MB', '20000');
    recordVramSample([
      { name: 'gemma4:12b', sizeBytes: 10 * GB, sizeVramBytes: 10 * GB },
      { name: 'qwen3:8b', sizeBytes: 5 * GB, sizeVramBytes: 5 * GB },
    ]);
    expect(getVramSnapshot().pressure).toBe('elevated');
    const elevBg1 = await scheduler.acquire('secondary', 'background');
    expect(elevBg1.ok).toBe(true);
    const elevBg2 = await scheduler.acquire('secondary', 'background', { maxWaitMs: 15 });
    expect(elevBg2).toEqual({ ok: false, reason: 'timeout' });
    if (elevBg1.ok) elevBg1.lease.release();

    // Under high VRAM pressure, background work is shed immediately
    recordVramSample([
      { name: 'gemma4:12b', sizeBytes: 12 * GB, sizeVramBytes: 12 * GB },
      { name: 'qwen3:8b', sizeBytes: 6 * GB, sizeVramBytes: 6 * GB },
    ]);
    expect(getVramSnapshot().pressure).toBe('high');
    const highBg = await scheduler.acquire('secondary', 'background');
    expect(highBg).toEqual({ ok: false, reason: 'shed' });
  });

  it('guards localTargetForRole and dispatchPrompt secondary spillover during active chat, voice pin, or high VRAM', async () => {
    let now = 2_000_000;
    const watcher = new ActivityWatcher(() => now);
    registerActivitySource(watcher);
    vi.stubEnv('SLM_IDLE_QUIET_MS', '30000');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma4:12b');
    vi.stubEnv('LOCAL_LLM_MODEL', 'gemma4:12b');
    vi.stubEnv('SECONDARY_SLM_MODEL', 'qwen3:8b');
    vi.stubEnv('PRIMARY_SLM_BASE_URL', 'http://127.0.0.1:1234/v1');
    vi.stubEnv('SECONDARY_SLM_BASE_URL', 'http://127.0.0.1:11434/v1');

    // Recently active chat -> secondary-eligible role stays on primary
    watcher.touch('web');
    expect(localTargetForRole('TaskPlannerAgent').model).toBe('gemma4:12b');

    // Once idle -> routes to secondary
    now += 35_000;
    expect(localTargetForRole('TaskPlannerAgent').model).toBe('qwen3:8b');

    // Voice pinned on secondary -> non-interactive role stays on primary
    pinVoiceSession(7, 'secondary');
    expect(localTargetForRole('TaskPlannerAgent').model).toBe('gemma4:12b');
    unpinVoiceSession(7);

    // High VRAM pressure -> stays on primary even when idle
    vi.stubEnv('PIPELINE_VRAM_BUDGET_MB', '18000');
    recordVramSample([
      { name: 'gemma4:12b', sizeBytes: 10 * GB, sizeVramBytes: 10 * GB },
      { name: 'qwen3:8b', sizeBytes: 6 * GB, sizeVramBytes: 6 * GB },
    ]);
    expect(localTargetForRole('TaskPlannerAgent').model).toBe('gemma4:12b');

    // Verify dispatchPrompt blocks background secondary spillover while chat is active
    resetSlmDispatcherForTesting();
    recordVramSample([]);
    watcher.touch('web');
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }), { status: 200 });
      }
      if (s.startsWith('http://127.0.0.1:1234/')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'primary-ok' } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'secondary-ok' } }] }), { status: 200 });
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const res = await dispatchPrompt('groom backlog', { lane: 'background', preferSecondary: true });
      expect(res.routedToSecondary).toBe(false);
      expect(res.content).toBe('primary-ok');

      // Once idle, background preferSecondary routes to secondary
      now += 35_000;
      const idleRes = await dispatchPrompt('groom backlog', { lane: 'background', preferSecondary: true });
      expect(idleRes.routedToSecondary).toBe(true);
      expect(idleRes.content).toBe('secondary-ok');
    } finally {
      globalThis.fetch = origFetch;
      resetSlmDispatcherForTesting();
    }
  });
});

describe('Voice transcript noise filter & route telemetry', () => {
  it('filters sub-threshold VAD noise, acoustic tags, low confidence, and unprompted backchannels', () => {
    for (const noise of ['', ' ', 'I', 'Mm', 'So', 'Um.', 'Uh...', 'Well,', '[noise]', '(cough)', '  mhm  ', 'yeah']) {
      expect(isTranscriptNoise(noise), `expected "${noise}" to be noise`).toBe(true);
    }
    expect(isTranscriptNoise('check the build', { confidence: 0.05, minConfidence: 0.12 })).toBe(true);
    expect(isTranscriptNoise('yeah', { allowBackchannel: true })).toBe(false);
    expect(isTranscriptNoise('Mm', { allowBackchannel: true })).toBe(true);
    expect(isTranscriptNoise('What failed in the last run?', { confidence: 0.9, minConfidence: 0.12 })).toBe(false);
  });

  it('suppresses stray voice noise before ChannelGateway invokes intentClassifier or creates board tasks', async () => {
    const boardStore = new BoardStore(':memory:');
    const board = new BoardService({ store: boardStore, launcher: new FakeLauncher(), artifactsOf: async () => [], log: () => {} });
    const classify = vi.fn(async () => ({ intent: 'chat' as const }));
    const classifier: IntentClassifier = { classify };
    const web = new WebAdapter({ timeoutMs: 200 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher: new FakeLauncher(), intentClassifier: classifier, log: () => {} });
    await gateway.start();

    // A voice-flagged stray "Mm" turn is suppressed cleanly before intentClassifier or board creation
    await web.dispatch('Mm', 'owner', { threadId: 'voice-t2', voice: true }).catch(() => null);

    expect(boardStore.list()).toHaveLength(0);
    expect(classify).not.toHaveBeenCalled();

    await gateway.stop();
    boardStore.close();
  });
});
