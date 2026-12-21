import { describe, expect, it } from 'vitest';
import {
  appendTelemetryFrame,
  extractTelemetryFrame,
  type LiveTelemetryFrame,
  type LiveTelemetrySnapshot,
} from '../src/ui/hooks/useLiveTelemetryStream.js';

describe('live telemetry ring buffer', () => {
  const frame = (ts: number, vramMb = 15_000): LiveTelemetryFrame => ({
    timestamp: ts,
    totalVramMb: vramMb,
    budgetMb: 22_000,
    pressure: 'normal',
    primaryInflight: 1,
    secondaryInflight: 0,
    totalQueueDepth: 0,
    maxTtftMs: 742,
  });

  it('deduplicates identical timestamps and bounds buffer to maxSize', () => {
    let buf: LiveTelemetryFrame[] = [];
    buf = appendTelemetryFrame(buf, frame(100), 3);
    buf = appendTelemetryFrame(buf, frame(100), 3);
    expect(buf).toHaveLength(1);
    buf = appendTelemetryFrame(buf, frame(200), 3);
    buf = appendTelemetryFrame(buf, frame(300), 3);
    buf = appendTelemetryFrame(buf, frame(400), 3);
    expect(buf.map((f) => f.timestamp)).toEqual([200, 300, 400]);
  });

  it('extracts VRAM, lane occupancy, and latest TTFT from a snapshot', () => {
    const snap = {
      timestamp: 500,
      kvCacheType: 'q8_0',
      vram: { pressure: 'elevated', models: [], totalVramMb: 15_414, budgetMb: 22_000, partialOffload: false, activeVoiceSessions: 1, sampledAt: 500 },
      slmLanes: {
        models: {
          primary: { id: 'primary', model: 'gemma4:12b', baseUrl: '', state: 'running', inflight: 1, slots: 1, queueDepth: 2, activeLanes: ['decision'], seq: 1, updatedAt: 500 },
          secondary: { id: 'secondary', model: 'qwen3:8b', baseUrl: '', state: 'idle', inflight: 0, slots: 2, queueDepth: 1, activeLanes: [], seq: 1, updatedAt: 500 },
        },
      },
      traces: [],
      diagnostics: [{ traceId: 'abc', initiativeId: 'r1', signature: 'ok', reason: 'ok', laneWaitMs: 0, maxTtftMs: 319, unexplainedMs: 0, promptFingerprintChanged: false }],
    } as unknown as LiveTelemetrySnapshot;

    expect(extractTelemetryFrame(snap)).toEqual({
      timestamp: 500,
      totalVramMb: 15_414,
      budgetMb: 22_000,
      pressure: 'elevated',
      primaryInflight: 1,
      secondaryInflight: 0,
      totalQueueDepth: 3,
      maxTtftMs: 319,
    });
  });
});
