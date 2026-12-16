/**
 * A real API server with the Task Board turned on, for the suites that drive the UI's board store: the store keeps no
 * tasks of its own, so it needs the server that does. Only the LLM is stubbed (by the service the caller passes).
 */
import type { AddressInfo } from 'node:net';
import { createServer, type ServerServices } from '../../src/core/server/index.js';
import { BoardStore } from '../../src/core/board/store.js';
import type { BoardSettings } from '../../src/core/board/types.js';
import { useTaskBoardStore } from '../../src/ui/hooks/useTaskBoardStore.js';
import { setApiBase } from '../../src/ui/services/agentPipelineBridge.js';

type Target = Parameters<typeof createServer>[0];

export interface BoardServer {
  server: ReturnType<typeof createServer>;
  /** The board's own database, to look at what the server holds. */
  store: BoardStore;
  /** `http://127.0.0.1:<port>`: the API lives under `/api`. */
  origin: string;
  apiBase: string;
  close: () => Promise<void>;
}

/** Starts the server and points the UI at it. */
export async function startBoardServer(target: Target, services: ServerServices = {}, settings: Partial<BoardSettings> = {}): Promise<BoardServer> {
  const store = new BoardStore(':memory:');
  // The planner is an extra agent turn after every run; suites that count turns switch it off, and the ones about it switch it on
  store.saveSettings({ autoDerive: false, ...settings });
  const server = createServer(target, { ...services, board: { store } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setApiBase(`${origin}/api`);
  resetBoardView();
  return {
    server,
    store,
    origin,
    apiBase: `${origin}/api`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

/** Forgets what the browser's store has read, so the next read is the whole board of whichever server it now talks to. */
export function resetBoardView(): void {
  useTaskBoardStore.setState({ tasks: [], revision: 0, syncState: 'idle', error: null, openTaskId: null, reviewTaskId: null });
}
