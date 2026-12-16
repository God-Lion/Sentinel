import { useEffect } from 'react';
import { create } from 'zustand';
import type { WorkspaceIdentity } from '../../core/workspace/types.js';
import { WorkspaceApi } from '../services/workspaceApi.js';
import { ApiError } from '../services/apiClient.js';
import { sameFolder } from './useSavedFoldersStore.js';
import { useAgentPipelineStore } from './useAgentPipelineStore.js';

interface WorkspaceStore {
  /** The identity of the workspace the app is working on: the connected folder, or else the server's own. */
  identity: WorkspaceIdentity | null;
  /** The server keeps no workspaces (answered 404), so nothing that needs an identity is shown. */
  unavailable: boolean;
  setIdentity: (identity: WorkspaceIdentity) => void;
  setUnavailable: () => void;
}

export const useWorkspaceStore = create<WorkspaceStore>()((set) => ({
  identity: null,
  unavailable: false,
  setIdentity: (identity) => set({ identity, unavailable: false }),
  setUnavailable: () => set({ identity: null, unavailable: true }),
}));

let asking: Promise<void> | null = null;
let askedFor = '';

/**
 * Makes sure the store holds the identity of the folder the app is working on. Connecting a folder already sets it (the
 * answer of `/connect` carries it); this covers the server's own workspace, a folder restored after a reload, and a server
 * that was restarted. `target` is that folder, or empty when it is not known yet (the server then opens its own). One
 * request at a time, and none when the identity already is the right one.
 */
export function resolveWorkspace(target: string): Promise<void> {
  const { identity, unavailable } = useWorkspaceStore.getState();
  if (unavailable) return Promise.resolve();
  if (identity && (!target || sameFolder(identity.root, target))) return Promise.resolve();
  if (asking && askedFor === target) return asking;
  askedFor = target;
  const request = WorkspaceApi.open(target || undefined)
    .then((found) => useWorkspaceStore.getState().setIdentity(found))
    .catch((err) => {
      if (err instanceof ApiError && err.status === 404) useWorkspaceStore.getState().setUnavailable();
      // Any other failure (backend down) is retried the next time the screen asks
    })
    .finally(() => {
      if (askedFor === target) asking = null;
    });
  asking = request;
  return request;
}

/** The identity of the workspace in use, fetched when the connected folder changes. Null until known, and when the server keeps none. */
export function useWorkspace(): WorkspaceIdentity | null {
  const connected = useAgentPipelineStore((s) => s.connectedProjectFolder);
  const serverRoot = useAgentPipelineStore((s) => s.catalog?.workspaceRoot ?? '');
  const identity = useWorkspaceStore((s) => s.identity);
  const target = connected || serverRoot;
  useEffect(() => {
    void resolveWorkspace(target);
  }, [target]);
  // An identity for another folder is not this workspace's, even for the moment before the right one arrives
  return identity && (!target || sameFolder(identity.root, target)) ? identity : null;
}
