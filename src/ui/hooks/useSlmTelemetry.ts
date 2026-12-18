import { useEffect, useRef, useState } from 'react';
import { apiJson, apiUrl } from '../services/apiClient.js';
import type { SlmDispatchRecord, SlmEngine, SlmLane, SlmModelState, SlmModelTelemetry } from '../../core/models/slm_lanes.js';

export type { SlmDispatchRecord, SlmEngine, SlmLane, SlmModelState, SlmModelTelemetry };

export interface SlmTelemetrySnapshot {
  models: Record<SlmEngine, SlmModelTelemetry>;
  recentDispatches: SlmDispatchRecord[];
  activePulse: SlmDispatchRecord | null;
  wsState: 'connecting' | 'connected' | 'reconnecting' | 'polling';
  hydrated: boolean;
}

const STOP_GRACE_MS = 2500;
const PULSE_DURATION_MS = 650;
const PULSE_COALESCE_MS = 350;
const RECONNECT_MS = 4000;
const POLL_FALLBACK_MS = 6000;

const emptyModel = (id: SlmEngine): SlmModelTelemetry => ({
  id,
  model: id === 'primary' ? 'primary' : 'secondary',
  baseUrl: '',
  state: 'stopped',
  inflight: 0,
  slots: id === 'primary' ? 1 : 2,
  queueDepth: 0,
  activeLanes: [],
  seq: 0,
  updatedAt: 0,
});

export interface IncomingModelStateEvent {
  modelId: SlmEngine;
  model?: string;
  state: SlmModelState;
  inflight: number;
  queueDepth?: number;
  activeLanes?: SlmLane[];
  reachable?: boolean;
  loadedInVram?: boolean;
  latencyMs?: number;
  errorCode?: string;
  seq?: number;
  updatedAt: number;
}

/**
 * Pure monotonic state updater for a single model:
 * - Drops stale/out-of-order frames (`updatedAt` older than current, or `seq` older when both exist)
 * - Enforces a short stop-grace window (`STOP_GRACE_MS`) before marking an active/idle model `stopped`
 */
export function applySlmModelEvent(
  current: SlmModelTelemetry,
  incoming: IncomingModelStateEvent,
  now = Date.now()
): SlmModelTelemetry {
  if (incoming.updatedAt < current.updatedAt) return current;
  if (incoming.seq !== undefined && current.seq > 0 && incoming.seq < current.seq && incoming.updatedAt <= current.updatedAt) {
    return current;
  }

  let nextState = incoming.state;
  if (
    nextState === 'stopped' &&
    (current.state === 'idle' || current.state === 'running') &&
    current.updatedAt > 0 &&
    now - current.updatedAt < STOP_GRACE_MS
  ) {
    nextState = current.state;
  }

  return {
    ...current,
    model: incoming.model || current.model,
    state: nextState,
    inflight: incoming.inflight,
    queueDepth: incoming.queueDepth ?? current.queueDepth,
    activeLanes: incoming.activeLanes ?? current.activeLanes,
    ...(incoming.reachable !== undefined ? { reachable: incoming.reachable } : {}),
    ...(incoming.loadedInVram !== undefined ? { loadedInVram: incoming.loadedInVram } : {}),
    ...(incoming.latencyMs !== undefined ? { lastLatencyMs: incoming.latencyMs } : {}),
    lastError: incoming.errorCode,
    seq: incoming.seq ?? current.seq + 1,
    updatedAt: incoming.updatedAt,
  };
}

/** Appends a dispatch event to the recent ring buffer (deduplicated by `id`). */
export function appendSlmDispatch(list: SlmDispatchRecord[], incoming: SlmDispatchRecord): SlmDispatchRecord[] {
  if (list.some((d) => d.id === incoming.id)) return list;
  return [...list.slice(-9), incoming];
}

function presenceWsUrl(): string {
  const url = new URL(apiUrl('/presence/ws'), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

interface SlmLanesApiResponse {
  models?: Record<SlmEngine, SlmModelTelemetry>;
  recentDispatches?: SlmDispatchRecord[];
}

export function useSlmTelemetry(): SlmTelemetrySnapshot {
  const [models, setModels] = useState<Record<SlmEngine, SlmModelTelemetry>>({
    primary: emptyModel('primary'),
    secondary: emptyModel('secondary'),
  });
  const [recentDispatches, setRecentDispatches] = useState<SlmDispatchRecord[]>([]);
  const [activePulse, setActivePulse] = useState<SlmDispatchRecord | null>(null);
  const [wsState, setWsState] = useState<SlmTelemetrySnapshot['wsState']>('connecting');
  const [hydrated, setHydrated] = useState(false);

  const lastPulseAt = useRef(0);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let closed = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let hadSocketOpen = false;

    const triggerPulse = (dispatch: SlmDispatchRecord) => {
      const now = Date.now();
      if (now - lastPulseAt.current < PULSE_COALESCE_MS) return;
      lastPulseAt.current = now;
      setActivePulse(dispatch);
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
      pulseTimer.current = setTimeout(() => {
        if (!closed) setActivePulse(null);
      }, PULSE_DURATION_MS);
    };

    const hydrate = async () => {
      try {
        const res = await apiJson<SlmLanesApiResponse>('/slm-lanes', undefined, 'GET');
        if (closed) return;
        if (res.models) {
          setModels((prev) => ({
            primary: res.models!.primary.updatedAt >= prev.primary.updatedAt ? res.models!.primary : prev.primary,
            secondary: res.models!.secondary.updatedAt >= prev.secondary.updatedAt ? res.models!.secondary : prev.secondary,
          }));
        }
        if (Array.isArray(res.recentDispatches)) {
          setRecentDispatches(res.recentDispatches.slice(-10));
        }
        setHydrated(true);
      } catch {
        // Keep last-known model states on transient fetch failure
      }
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
        const wasReconnect = hadSocketOpen;
        hadSocketOpen = true;
        setWsState('connected');
        socket?.send(JSON.stringify({ type: 'subscribe', kinds: ['slm.model_state', 'slm.dispatch'], notices: false }));
        if (wasReconnect) void hydrate();
      };

      socket.onmessage = (msg) => {
        if (closed) return;
        try {
          const frame = JSON.parse(String(msg.data));
          const ev = frame?.type === 'event' ? frame.event : frame;
          if (!ev || typeof ev !== 'object') return;
          if (ev.kind === 'slm.model_state' && (ev.modelId === 'primary' || ev.modelId === 'secondary')) {
            setModels((prev) => ({
              ...prev,
              [ev.modelId]: applySlmModelEvent(prev[ev.modelId as SlmEngine], {
                modelId: ev.modelId,
                model: ev.model,
                state: ev.state,
                inflight: Number(ev.inflight ?? 0),
                queueDepth: ev.queueDepth !== undefined ? Number(ev.queueDepth) : undefined,
                activeLanes: Array.isArray(ev.activeLanes) ? ev.activeLanes : undefined,
                reachable: typeof ev.reachable === 'boolean' ? ev.reachable : undefined,
                loadedInVram: typeof ev.loadedInVram === 'boolean' ? ev.loadedInVram : undefined,
                latencyMs: ev.latencyMs !== undefined ? Number(ev.latencyMs) : undefined,
                errorCode: typeof ev.errorCode === 'string' ? ev.errorCode : undefined,
                seq: typeof ev.seq === 'number' ? ev.seq : undefined,
                updatedAt: typeof ev.updatedAt === 'number' ? ev.updatedAt : Date.now(),
              }),
            }));
          } else if (ev.kind === 'slm.dispatch' && (ev.target === 'primary' || ev.target === 'secondary')) {
            const record: SlmDispatchRecord = {
              id: String(ev.id ?? `ws-${Date.now()}`),
              lane: ev.lane,
              target: ev.target,
              ...(ev.fallbackFrom ? { fallbackFrom: ev.fallbackFrom } : {}),
              ts: typeof ev.ts === 'number' ? ev.ts : Date.now(),
            };
            setRecentDispatches((prev) => appendSlmDispatch(prev, record));
            triggerPulse(record);
          }
        } catch {
          // Ignore malformed WS frames
        }
      };

      socket.onclose = () => {
        if (closed) return;
        setWsState(hadSocketOpen ? 'reconnecting' : 'polling');
        reconnectTimer = setTimeout(connectWs, RECONNECT_MS);
      };

      socket.onerror = () => undefined;
    };

    const onVisibilityOrFocus = () => {
      if (closed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void hydrate();
    };

    void hydrate();
    connectWs();
    pollTimer = setInterval(() => {
      if (!closed && (typeof document === 'undefined' || !document.hidden)) void hydrate();
    }, POLL_FALLBACK_MS);

    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityOrFocus);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onVisibilityOrFocus);
      window.addEventListener('online', onVisibilityOrFocus);
    }

    return () => {
      closed = true;
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        socket?.close();
      } catch {
        // Already closed
      }
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onVisibilityOrFocus);
        window.removeEventListener('online', onVisibilityOrFocus);
      }
    };
  }, []);

  return { models, recentDispatches, activePulse, wsState, hydrated };
}
