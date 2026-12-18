import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  clampSnapshotBudget,
  evaluateVramPressure,
  getVramSnapshot,
  isVoicePinned,
  pinVoiceSession,
  pinnedVoiceEngine,
  recordVramSample,
  refreshVramSample,
  resetVramPolicy,
  setVramProbe,
  shouldDeferBackgroundWork,
  unpinVoiceSession,
} from '../src/core/models/vram_policy.js';
import { SlmScheduler } from '../src/core/models/slm_lanes.js';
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
    const web = new WebAdapter({ timeoutMs: 2000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher: new FakeLauncher(), intentClassifier: classifier, log: () => {} });
    await gateway.start();

    const statuses: Array<{ stage: string; text: string }> = [];
    // Simulate a voice turn with stray "Mm" reaching the gateway directly
    const msgPromise = gateway.handleMessage({
      id: 'v-noise-1',
      channel: 'web',
      userId: 'owner',
      threadId: 'voice-t1',
      text: 'Mm',
      timestamp: Date.now(),
      replyTo: 'turn-noise',
    });
    // Directly verify gateway ignores voice noise when turnOpts.voice=true
    const voiceDispatch = web.dispatch('Mm', 'owner', { threadId: 'voice-t2', voice: true, onStatus: (s) => statuses.push(s) }).catch(() => null);
    await msgPromise;
    await new Promise((r) => setTimeout(r, 30));

    expect(boardStore.list()).toHaveLength(0);
    // The voice-flagged "Mm" turn did not invoke the SLM classifier
    expect(classify).not.toHaveBeenCalledWith('Mm', expect.anything());

    await gateway.stop();
    boardStore.close();
    await voiceDispatch;
  });
});
