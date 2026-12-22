/**
 * Bounded ring-buffer telemetry stream hook (`useLiveTelemetryStream`) backed by:
 *   1. `/api/presence/ws` (real-time `slm.model_state` & `slm.dispatch` push events)
 *   2. `/api/observability/snapshot` (hydration on connect, reconnect, visibility change, and polling fallback)
 *
 * Strictly uses `import type` from `src/core/` to honor UI boundary rules.
 */
import { useCallback, useEffect, useState } from 'react';
import { apiJson, apiUrl } from '../services/apiClient.js';
import type { SlmEngine, SlmModelTelemetry } from '../../core/models/slm_lanes.js';
import type { VramSnapshot } from '../../core/models/vram_policy.js';
import type { RunTrace, TraceDiagnostic } from '../../core/telemetry/trace_store.js';

export const LIVE_TELEMETRY_RING_SIZE = 60;
const RECONNECT_MS = 4_000;
const POLL_FALLBACK_MS = 6_000;

export interface LiveTraceDiagnostic extends TraceDiagnostic {
  traceId: string;
  initiativeId: string;
}

export interface LiveTelemetrySnapshot {
  timestamp: number;
  kvCacheType: string;
  vram: VramSnapshot;
  slmLanes: {
    models: Record<SlmEngine, SlmModelTelemetry>;
  };
  traces: RunTrace[];
  diagnostics: LiveTraceDiagnostic[];
}

export interface LiveTelemetryFrame {
  timestamp: number;
  totalVramMb: number;
  budgetMb?: number;
  pressure: VramSnapshot['pressure'];
  primaryInflight: number;
  secondaryInflight: number;
  totalQueueDepth: number;
  maxTtftMs: number;
}

export function extractTelemetryFrame(snapshot: LiveTelemetrySnapshot): LiveTelemetryFrame {
  const primary = snapshot.slmLanes?.models?.primary;
  const secondary = snapshot.slmLanes?.models?.secondary;
  const latestDiag = snapshot.diagnostics?.[0];
  return {
    timestamp: snapshot.timestamp,
    totalVramMb: snapshot.vram?.totalVramMb ?? 0,
    ...(snapshot.vram?.budgetMb ? { budgetMb: snapshot.vram.budgetMb } : {}),
    pressure: snapshot.vram?.pressure ?? 'normal',
    primaryInflight: primary?.inflight ?? 0,
    secondaryInflight: secondary?.inflight ?? 0,
    totalQueueDepth: (primary?.queueDepth ?? 0) + (secondary?.queueDepth ?? 0),
    maxTtftMs: latestDiag?.maxTtftMs ?? 0,
  };
}

/** Pure bounded ring-buffer append helper (keeps at most `maxSize` newest frames). */
export function appendTelemetryFrame(
  buffer: readonly LiveTelemetryFrame[],
  frame: LiveTelemetryFrame,
  maxSize = LIVE_TELEMETRY_RING_SIZE
): LiveTelemetryFrame[] {
  const last = buffer[buffer.length - 1];
  if (last && last.timestamp === frame.timestamp) return buffer as LiveTelemetryFrame[];
  const next = [...buffer, frame];
  return next.length > maxSize ? next.slice(next.length - maxSize) : next;
}

function presenceWsUrl(): string {
  const url = new URL(apiUrl('/presence/ws'), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return reduced;
}

export interface LiveTelemetryStreamState {
  snapshot: LiveTelemetrySnapshot | null;
  frames: LiveTelemetryFrame[];
  activeFrame: LiveTelemetryFrame | null;
  wsState: 'connecting' | 'connected' | 'reconnecting' | 'polling';
  paused: boolean;
  setPaused: (next: boolean) => void;
  cursor: number | null;
  setCursor: (next: number | null) => void;
  reducedMotion: boolean;
}

export function useLiveTelemetryStream(): LiveTelemetryStreamState {
  const [snapshot, setSnapshot] = useState<LiveTelemetrySnapshot | null>(null);
  const [frames, setFrames] = useState<LiveTelemetryFrame[]>([]);
  const [wsState, setWsState] = useState<LiveTelemetryStreamState['wsState']>('connecting');
  const [paused, setPaused] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    let closed = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let hadOpen = false;
    let pendingHydrate: ReturnType<typeof setTimeout> | undefined;

    const hydrate = async () => {
      try {
        const res = await apiJson<LiveTelemetrySnapshot>('/observability/snapshot?limit=10', undefined, 'GET');
        if (closed || !res) return;
        setSnapshot((prev) => (prev && prev.timestamp === res.timestamp ? prev : res));
        setFrames((prev) => appendTelemetryFrame(prev, extractTelemetryFrame(res)));
      } catch {
        // Keep last-known telemetry state across transient errors / tunnel blips
      }
    };

    const scheduleHydrate = () => {
      if (closed || pendingHydrate) return;
      // Coalesce bursty WS frames into a single snapshot read (200 ms)
      pendingHydrate = setTimeout(() => {
        pendingHydrate = undefined;
        void hydrate();
      }, 200);
    };

    const connectWs = () => {
      if (closed || typeof WebSocket === 'undefined') {
        setWsState('polling');
        return;
      }
      try {
        socket = new WebSocket(presenceWsUrl());
      } catch {
        setWsState('polling');
        return;
      }
      socket.onopen = () => {
        if (closed) return;
        const reconnected = hadOpen;
        hadOpen = true;
        setWsState('connected');
        socket?.send(JSON.stringify({ type: 'subscribe', kinds: ['slm.model_state', 'slm.dispatch'], notices: false }));
        if (reconnected) void hydrate();
      };
      socket.onmessage = () => {
        if (!closed) scheduleHydrate();
      };
      socket.onclose = () => {
        if (closed) return;
        setWsState(hadOpen ? 'reconnecting' : 'polling');
        reconnectTimer = setTimeout(connectWs, RECONNECT_MS);
      };
      socket.onerror = () => undefined;
    };

    void hydrate();
    connectWs();
    pollTimer = setInterval(() => {
      if (!closed && (typeof document === 'undefined' || !document.hidden)) void hydrate();
    }, POLL_FALLBACK_MS);

    return () => {
      closed = true;
      if (pendingHydrate) clearTimeout(pendingHydrate);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        socket?.close();
      } catch {
        // Ignore close errors
      }
    };
  }, []);

  const liveFrame = frames.length > 0 ? frames[frames.length - 1]! : null;
  const activeFrame =
    cursor !== null && cursor >= 0 && cursor < frames.length ? frames[cursor]! : paused ? (liveFrame ?? null) : liveFrame;

  const handleSetPaused = useCallback((next: boolean) => {
    setPaused(next);
    if (!next) setCursor(null);
  }, []);

  return {
    snapshot,
    frames,
    activeFrame,
    wsState,
    paused,
    setPaused: handleSetPaused,
    cursor,
    setCursor,
    reducedMotion,
  };
}
