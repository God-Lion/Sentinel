import { apiHeaders, apiJson, apiUrl } from './apiClient.js';
import { parseSseFrame } from './chatApi.js';
import type { Notice } from '../../core/presence/notifier.js';

export type { Notice };

export interface PresenceState {
  enabled: boolean;
  notices: Notice[];
  unread: number;
}

export const getPresence = (): Promise<PresenceState> => apiJson<PresenceState>('/presence', undefined, 'GET');

/** Marks the given notices read (all of them without ids). */
export const markNoticesRead = (ids?: number[]): Promise<{ changed: number; unread: number }> => apiJson('/presence/read', ids ? { ids } : {}, 'POST');

/** Tells notices apart across server restarts, which number them from 1 again. */
export const noticeKey = (notice: Pick<Notice, 'id' | 'at'>): string => `${notice.id}:${notice.at}`;

const RECONNECT_MS = 5000;

/** The socket's address: the API's, with the scheme a WebSocket needs. */
function socketUrl(): string {
  const url = new URL(apiUrl('/presence/ws'), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/**
 * One connection to the live channel (`/api/presence/ws`). Calls `onNotice` for each notice (unread ones first) and resolves when the
 * connection ends: `opened` says whether it ever got through, so the caller can tell a dropped connection from one that never worked.
 */
function viaSocket(onNotice: (notice: Notice) => void, signal: AbortSignal): Promise<{ opened: boolean }> {
  return new Promise((resolve) => {
    let opened = false;
    let socket: WebSocket;
    try {
      socket = new WebSocket(socketUrl());
    } catch {
      return resolve({ opened });
    }
    const finish = () => {
      signal.removeEventListener('abort', finish);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve({ opened });
    };
    signal.addEventListener('abort', finish, { once: true });
    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = (message) => {
      try {
        const data = JSON.parse(String(message.data));
        if (data?.type === 'notice' && data.notice) onNotice(data.notice as Notice);
      } catch {
        // a frame this page does not understand is not worth more than being skipped
      }
    };
    socket.onclose = finish;
    socket.onerror = () => undefined; // `onclose` follows
  });
}

/** The same notices over Server-Sent Events, read with fetch (EventSource cannot send the client header). Resolves when the stream ends. */
async function viaStream(onNotice: (notice: Notice) => void, signal: AbortSignal): Promise<{ available: boolean }> {
  try {
    const path = '/presence/stream';
    const res = await fetch(apiUrl(path), { headers: { ...apiHeaders(path), accept: 'text/event-stream' }, signal });
    // Off on this server (404) or refused: nothing to follow
    if (!res.ok || !res.body) return { available: false };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      const frames = pending.split('\n\n');
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        const parsed = parseSseFrame(frame);
        if (parsed?.event === 'notice') onNotice(parsed.data as Notice);
      }
    }
  } catch {
    // the connection dropped
  }
  return { available: true };
}

/**
 * Follows the notices Seraph raises unprompted, calling `onNotice` for each. Every (re)connection starts with the unread ones, so the
 * caller drops what it already has (`noticeKey`). Uses the live WebSocket and, if that never opens (a proxy that does not pass
 * upgrades), the SSE stream instead. Reconnects after a dropped connection until `signal` is aborted, and gives up when the server
 * has the presence layer off.
 */
export async function followNotices(onNotice: (notice: Notice) => void, signal: AbortSignal): Promise<void> {
  let socketWorks = typeof WebSocket !== 'undefined';
  while (!signal.aborted) {
    if (socketWorks) {
      const { opened } = await viaSocket(onNotice, signal);
      // Never opened: no upgrade, or the layer is off. The stream settles which
      if (!opened) socketWorks = false;
    }
    if (!socketWorks) {
      const { available } = await viaStream(onNotice, signal);
      if (!available) return;
    }
    if (signal.aborted) return;
    // The server went away or restarted: try again in a while
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
  }
}
